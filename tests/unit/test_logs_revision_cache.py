import os
import sqlite3
import subprocess
import sys
import threading
from contextlib import contextmanager
from pathlib import Path

import orjson
import pytest
from starlette.testclient import TestClient

import trackio
import trackio.sqlite_storage as ss
from trackio import server
from trackio.sqlite_storage import SQLiteStorage


def _trace_metrics_scans(monkeypatch):
    """Wrap SQLiteStorage._get_connection to record every SQL query touching `metrics`."""
    queries: list[str] = []
    original = SQLiteStorage._get_connection

    @contextmanager
    def traced_connection(*args, **kwargs):
        with original(*args, **kwargs) as conn:

            def _cb(sql: str) -> None:
                if "FROM metrics" in sql:
                    queries.append(sql)

            conn.set_trace_callback(_cb)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(
        SQLiteStorage, "_get_connection", staticmethod(traced_connection)
    )
    return queries


@pytest.mark.parametrize("journal_mode", ["WAL", "DELETE"])
def test_multiprocess_append_invalidates_only_modified_run(
    temp_dir, monkeypatch, journal_mode
):
    monkeypatch.delenv("SYSTEM", raising=False)
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    monkeypatch.setenv("TRACKIO_SQLITE_JOURNAL_MODE", journal_mode)

    project = f"mp-proj-{journal_mode.lower()}"
    SQLiteStorage.bulk_log(
        project,
        "run-a",
        [{"loss": 1.0}, {"loss": 0.8}],
        steps=[0, 1],
        run_id="id-a",
    )
    SQLiteStorage.bulk_log(
        project,
        "run-b",
        [{"loss": 2.0}],
        steps=[0],
        run_id="id-b",
    )

    runs = [
        {"run": "run-a", "run_id": "id-a"},
        {"run": "run-b", "run_id": "id-b"},
    ]

    # Warm cache for both runs
    initial = SQLiteStorage.get_logs_batch(
        project, runs, max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in initial[0]["logs"]] == [1.0, 0.8]
    assert [r["loss"] for r in initial[1]["logs"]] == [2.0]

    # Confirm warm poll with no writes executes ZERO metrics scans
    queries = _trace_metrics_scans(monkeypatch)
    warm = SQLiteStorage.get_logs_batch(
        project, runs, max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in warm[0]["logs"]] == [1.0, 0.8]
    assert [r["loss"] for r in warm[1]["logs"]] == [2.0]
    assert queries == []

    # Append a row to run-b from a completely separate Python subprocess
    env = dict(os.environ)
    env["TRACKIO_SQLITE_JOURNAL_MODE"] = journal_mode
    repo_root = str(Path(ss.__file__).resolve().parent.parent)
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{repo_root}:{existing_pp}" if existing_pp else repo_root

    subprocess_code = (
        "from pathlib import Path\n"
        "import trackio.sqlite_storage as ss, trackio.utils as u\n"
        f"d = Path({str(temp_dir)!r})\n"
        "ss.TRACKIO_DIR = d\n"
        "u.TRACKIO_DIR = d\n"
        f"ss.SQLiteStorage.log({project!r}, 'run-b', {{'loss': 1.5}}, step=1, run_id='id-b')\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", subprocess_code],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    assert proc.returncode == 0

    # Next batch poll must scan ONLY run-b (1 metrics query), ZERO scans for run-a
    queries.clear()
    updated = SQLiteStorage.get_logs_batch(
        project, runs, max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in updated[0]["logs"]] == [1.0, 0.8]
    assert [r["loss"] for r in updated[1]["logs"]] == [2.0, 1.5]
    assert len(queries) == 1

    # Confirm single get_logs for run-a also hits cache with zero metrics scans
    queries.clear()
    cached_a = SQLiteStorage.get_logs(
        project, run_id="id-a", max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in cached_a] == [1.0, 0.8]
    assert queries == []


def test_rename_run_in_place_json_edit_invalidates_cache(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "rename-cache-proj"
    run_id = "run-rename-1"
    SQLiteStorage.log(
        project,
        "old-run",
        {
            "loss": 0.5,
            "sample": {
                "_type": "trackio.image",
                "file_path": f"{project}/old-run/step_0.png",
            },
        },
        step=0,
        run_id=run_id,
    )

    before = SQLiteStorage.get_logs(
        project, run_id=run_id, max_points=3000, scalar_only=False
    )
    assert before[0]["sample"]["file_path"] == f"{project}/old-run/step_0.png"

    SQLiteStorage.rename_run(project, "old-run", "new-run", run_id=run_id)

    after = SQLiteStorage.get_logs(
        project, run_id=run_id, max_points=3000, scalar_only=False
    )
    assert len(after) == 1
    assert after[0]["sample"]["file_path"] == f"{project}/new-run/step_0.png"


def test_update_metrics_run_id_invalidates_both_old_and_new_run_id(
    temp_dir, monkeypatch
):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "reassign-run-id-proj"
    SQLiteStorage.log(project, "r1", {"loss": 1.0}, step=0, run_id="old-id")
    SQLiteStorage.log(project, "r2", {"loss": 2.0}, step=0, run_id="new-id")

    # Warm both cache entries
    assert [r["loss"] for r in SQLiteStorage.get_logs(project, run_id="old-id")] == [
        1.0
    ]
    assert [r["loss"] for r in SQLiteStorage.get_logs(project, run_id="new-id")] == [
        2.0
    ]

    # Reassign old-id row to new-id directly via SQL UPDATE
    db_path = SQLiteStorage.get_project_db_path(project)
    with sqlite3.connect(db_path) as conn:
        conn.execute("UPDATE metrics SET run_id = 'new-id' WHERE run_id = 'old-id'")
        conn.commit()

    assert SQLiteStorage.get_logs(project, run_id="old-id") == []
    assert sorted(
        r["loss"] for r in SQLiteStorage.get_logs(project, run_id="new-id")
    ) == [1.0, 2.0]


def test_delete_run_and_recreate_same_run_id_invalidates_cache(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "delete-recreate-proj"
    run_id = "recycled-id"
    SQLiteStorage.log(project, "run1", {"loss": 9.9}, step=0, run_id=run_id)

    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [9.9]

    assert SQLiteStorage.delete_run(project, "run1", run_id=run_id) is True

    # Verify revision row is retained after deletion
    db_path = SQLiteStorage.get_project_db_path(project)
    with sqlite3.connect(db_path) as conn:
        rev_after_delete = conn.execute(
            "SELECT rev FROM run_revisions WHERE run_id = ?", (run_id,)
        ).fetchone()
    assert rev_after_delete is not None and rev_after_delete[0] >= 2

    # Reading after delete returns empty
    assert (
        SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
        == []
    )

    # Recreating with the exact same run_id and same row count invalidates cache
    SQLiteStorage.log(project, "run1", {"loss": 1.1}, step=0, run_id=run_id)
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [1.1]


def test_move_run_invalidates_source_and_target_caches(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    run_id = "moved-id"
    SQLiteStorage.bulk_log(
        "src-proj",
        "my-run",
        [{"loss": 0.4}, {"loss": 0.3}],
        steps=[0, 1],
        run_id=run_id,
    )
    SQLiteStorage.init_db("dst-proj")

    # Warm BOTH source (has rows) and target (empty, rev=0) caches
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            "src-proj", run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [0.4, 0.3]
    assert (
        SQLiteStorage.get_logs(
            "dst-proj", run_id=run_id, max_points=3000, scalar_only=True
        )
        == []
    )

    assert SQLiteStorage.move_run("src-proj", "my-run", "dst-proj", run_id=run_id)

    assert (
        SQLiteStorage.get_logs(
            "src-proj", run_id=run_id, max_points=3000, scalar_only=True
        )
        == []
    )
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            "dst-proj", run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [0.4, 0.3]


def test_rolled_back_write_transaction_does_not_bump_revision(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "rollback-proj"
    run_id = "rb-run"
    SQLiteStorage.log(project, "run1", {"loss": 0.7}, step=0, run_id=run_id)

    # Warm cache
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [0.7]

    db_path = SQLiteStorage.get_project_db_path(project)
    with sqlite3.connect(db_path) as conn:
        rev_before = conn.execute(
            "SELECT rev FROM run_revisions WHERE run_id = ?", (run_id,)
        ).fetchone()[0]

    conn = sqlite3.connect(db_path, isolation_level=None)
    try:
        conn.execute("BEGIN")
        conn.execute(
            "INSERT INTO metrics (timestamp, run_id, run_name, step, metrics) "
            "VALUES ('2026-01-01T00:00:01+00:00', ?, 'run1', 1, '{\"loss\": 0.1}')",
            (run_id,),
        )
        conn.execute("ROLLBACK")
        rev_after = conn.execute(
            "SELECT rev FROM run_revisions WHERE run_id = ?", (run_id,)
        ).fetchone()[0]
    finally:
        conn.close()

    assert rev_after == rev_before

    # Cache must STILL hit with zero metrics scans
    queries = _trace_metrics_scans(monkeypatch)
    logs = SQLiteStorage.get_logs(
        project, run_id=run_id, max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in logs] == [0.7]
    assert queries == []


def test_readonly_legacy_and_unmigrated_dbs_read_cleanly_without_writes(
    temp_dir, monkeypatch
):
    monkeypatch.delenv("SYSTEM", raising=False)
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)

    # 1. Legacy v1 DB (no run_id column, no run_revisions table), read-only file
    legacy_path = SQLiteStorage.get_project_db_path("ro-legacy")
    conn = sqlite3.connect(legacy_path)
    try:
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.execute(
            "CREATE TABLE metrics ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, "
            "run_name TEXT NOT NULL, step INTEGER NOT NULL, metrics TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO metrics (timestamp, run_name, step, metrics) "
            "VALUES ('2026-01-01T00:00:00', 'legacy-run', 0, '{\"loss\": 1.25}')"
        )
        conn.commit()
    finally:
        conn.close()

    os.chmod(legacy_path, 0o444)
    try:
        single = SQLiteStorage.get_logs("ro-legacy", run="legacy-run")
        batch = SQLiteStorage.get_logs_batch(
            "ro-legacy", [{"run": "legacy-run", "run_id": None}]
        )
        assert [r["loss"] for r in single] == [1.25]
        assert [r["loss"] for r in batch[0]["logs"]] == [1.25]
    finally:
        os.chmod(legacy_path, 0o644)

    # 2. Unmigrated v2 DB (has run_id, lacks run_revisions/triggers), read-only file
    unmigrated_path = SQLiteStorage.get_project_db_path("ro-unmigrated")
    conn = sqlite3.connect(unmigrated_path)
    try:
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.execute(
            "CREATE TABLE metrics ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, "
            "timestamp TEXT NOT NULL, run_name TEXT NOT NULL, "
            "step INTEGER NOT NULL, metrics TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO metrics (run_id, timestamp, run_name, step, metrics) "
            "VALUES ('rid-1', '2026-01-01T00:00:00', 'r1', 0, '{\"loss\": 2.5}')"
        )
        conn.commit()
    finally:
        conn.close()

    os.chmod(unmigrated_path, 0o444)
    try:
        queries = _trace_metrics_scans(monkeypatch)
        first = SQLiteStorage.get_logs("ro-unmigrated", run_id="rid-1")
        second = SQLiteStorage.get_logs("ro-unmigrated", run_id="rid-1")
        assert [r["loss"] for r in first] == [2.5]
        assert [r["loss"] for r in second] == [2.5]
        # Unmigrated DB falls back cleanly to uncached reads (both calls scan metrics)
        assert len(queries) == 2
    finally:
        os.chmod(unmigrated_path, 0o644)


def test_upload_db_to_space_replaces_db_with_identical_run_id_and_rev(
    temp_dir, monkeypatch, tmp_path
):
    monkeypatch.setenv("SYSTEM", "spaces")
    monkeypatch.setenv("SPACE_AUTHOR_NAME", "owner")
    monkeypatch.setenv("SPACE_REPO_NAME", "demo")
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    monkeypatch.setattr(
        server.HfApi, "whoami", lambda *a, **k: {"name": "owner", "orgs": []}
    )
    monkeypatch.setattr(server, "_oauth_write_cache", {})
    monkeypatch.setattr(server, "check_hf_token_has_write_access", lambda token: None)
    monkeypatch.setattr(server, "import_inbox_once", lambda: 0)
    monkeypatch.setattr(server, "start_inbox_poller", lambda: None)

    project = "uploaded-proj"
    run_id = "same-run-id"

    try:
        # Build DB #1 in project dir with (run_id='same-run-id', rev=1, loss=10.0)
        SQLiteStorage.log(project, "r", {"loss": 10.0}, step=0, run_id=run_id)
        db1_path = SQLiteStorage.get_project_db_path(project)
        with SQLiteStorage._get_connection(db1_path) as conn:
            rev1 = conn.execute(
                "SELECT rev FROM run_revisions WHERE run_id = ?", (run_id,)
            ).fetchone()[0]
        assert rev1 == 1

        # Warm the in-process cache on DB #1 (and open persistent connection on Spaces)
        before = SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
        assert [r["loss"] for r in before] == [10.0]

        # Build DB #2 in an external temp dir with IDENTICAL (run_id='same-run-id', rev=1)
        # but different metric value (loss=99.5)
        alt_dir = tmp_path / "alt-trackio"
        alt_dir.mkdir()
        orig_ss_dir = ss.TRACKIO_DIR
        orig_u_dir = trackio.utils.TRACKIO_DIR
        try:
            ss.TRACKIO_DIR = alt_dir
            trackio.utils.TRACKIO_DIR = alt_dir
            SQLiteStorage.log(project, "r", {"loss": 99.5}, step=0, run_id=run_id)
            db2_path = SQLiteStorage.get_project_db_path(project)
            ss._close_persistent_connection(db2_path)
            with sqlite3.connect(db2_path) as conn:
                rev2 = conn.execute(
                    "SELECT rev FROM run_revisions WHERE run_id = ?", (run_id,)
                ).fetchone()[0]
            assert rev2 == rev1 == 1
        finally:
            ss.TRACKIO_DIR = orig_ss_dir
            trackio.utils.TRACKIO_DIR = orig_u_dir

        # Upload DB #2 via server upload_db_to_space endpoint
        app, _ = server.build_starlette_app_only()
        client = TestClient(app)
        headers = {"Cookie": "trackio_hf_access_token=owner-oauth"}
        with open(db2_path, "rb") as fh:
            upload_resp = client.post(
                "/gradio_api/upload",
                files={"files": (f"{project}.db", fh, "application/octet-stream")},
                headers=headers,
            )
        assert upload_resp.status_code == 200
        uploaded_server_path = upload_resp.json()["paths"][0]

        replace_resp = client.post(
            "/api/upload_db_to_space",
            json={
                "project": project,
                "uploaded_db": {"path": uploaded_server_path},
                "hf_token": "hf_write_token",
            },
            headers={**headers, "Content-Type": "application/json"},
        )
        assert replace_resp.status_code == 200, replace_resp.text

        # Immediately reading must serve DB #2's loss=99.5, NEVER stale 10.0!
        after = SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
        assert [r["loss"] for r in after] == [99.5]
        after_batch = SQLiteStorage.get_logs_batch(
            project, [{"run": "r", "run_id": run_id}], max_points=3000, scalar_only=True
        )
        assert [r["loss"] for r in after_batch[0]["logs"]] == [99.5]
    finally:
        ss._close_all_persistent_connections()


def test_disable_logs_cache_env_var_bypasses_cache(temp_dir, monkeypatch):
    monkeypatch.setenv("TRACKIO_DISABLE_LOGS_CACHE", "1")
    project = "no-cache-proj"
    SQLiteStorage.log(project, "r", {"loss": 0.5}, step=0, run_id="rid")

    queries = _trace_metrics_scans(monkeypatch)
    SQLiteStorage.get_logs(project, run_id="rid", max_points=3000, scalar_only=True)
    SQLiteStorage.get_logs(project, run_id="rid", max_points=3000, scalar_only=True)
    assert len(queries) == 2


def test_delete_project_and_recreate_invalidates_cache(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "del-proj-recreate"
    run_id = "same-id"
    SQLiteStorage.log(project, "r", {"loss": 5.0}, step=0, run_id=run_id)
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [5.0]

    assert trackio.delete_project(project, force=True) is True
    SQLiteStorage.log(project, "r", {"loss": 7.0}, step=0, run_id=run_id)
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
    ] == [7.0]


def _make_adversarial_rows() -> list[tuple[str, int, bytes]]:
    """Construct diverse rows exercising mixed scalar/non-scalar types, histograms,
    reordered keys, sparse eval + dense train, non-scalar-only rows, and embedded
    timestamp/step keys."""
    rows: list[tuple[str, int, dict]] = []
    step = 0

    # Interleave dense train, sparse eval, mixed scalar/non-scalar on SAME key names,
    # non-scalar-only rows, reordered keys, booleans, None, histograms, and embedded step/timestamp.
    for i in range(120):
        ts = f"2026-01-01T00:{i // 60:02d}:{i % 60:02d}.000000+00:00"
        # Dense train group with alternating JSON key insertion order
        if i % 2 == 0:
            rows.append((ts, step, {"train/loss": float(i), "train/lr": 1e-4}))
        else:
            rows.append((ts, step, {"train/lr": 1e-4, "train/loss": float(i)}))
        step += 1

        # Same raw keys ("x", "y") with differing scalar vs None/bool/media types!
        if i % 5 == 0:
            rows.append((ts, step, {"x": float(i), "y": None}))
            step += 1
        elif i % 5 == 1:
            rows.append((ts, step, {"x": float(i), "y": float(i * 2)}))
            step += 1
        elif i % 5 == 2:
            rows.append((ts, step, {"x": True, "y": "text"}))
            step += 1
        elif i % 5 == 3:
            rows.append(
                (
                    ts,
                    step,
                    {
                        "x": float(i),
                        "y": {
                            "_type": "trackio.image",
                            "file_path": f"p/r/{i}.png",
                        },
                    },
                )
            )
            step += 1
        else:
            rows.append(
                (
                    ts,
                    step,
                    {
                        "x": float(i),
                        "y": {
                            "_type": "trackio.histogram",
                            "bins": [0.0, 1.0],
                            "values": [1],
                        },
                    },
                )
            )
            step += 1

        # Sparse eval group
        if i % 15 == 0:
            rows.append((ts, step, {"eval/acc": float(i) / 100.0, "step": "ignored"}))
            step += 1

        # Non-scalar-only table row
        if i % 7 == 0:
            rows.append(
                (
                    ts,
                    step,
                    {"table": {"_type": "trackio.table", "_value": [{"a": i}]}},
                )
            )
            step += 1

    # Add 25 singleton groups to exercise G > max_points when max_points is small
    for g in range(25):
        ts = f"2026-01-01T01:00:{g:02d}.000000+00:00"
        rows.append((ts, step, {f"rare/metric_{g}": float(g)}))
        step += 1

    return [(ts, st, orjson.dumps(m)) for ts, st, m in rows]


@pytest.mark.parametrize("max_points", [None, 0, 1, 2, 3, 5, 10, 25, 50, 200, 1000])
@pytest.mark.parametrize("scalar_only", [True, False])
def test_streaming_subsampler_bit_exact_with_reference(
    temp_dir, max_points, scalar_only
):
    db_path = SQLiteStorage.init_db("bitexact-proj")
    sample_rows = _make_adversarial_rows()
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO metrics (run_id, timestamp, run_name, step, metrics) "
            "VALUES ('r1', ?, 'run1', ?, ?)",
            sample_rows,
        )
        conn.commit()

        conn.row_factory = sqlite3.Row
        ref_cursor = conn.cursor()
        ref_cursor.execute(
            "SELECT timestamp, step, metrics FROM metrics WHERE run_id = 'r1' "
            "ORDER BY timestamp, id"
        )
        raw_rows = ref_cursor.fetchall()
        ref_subsampled = SQLiteStorage._subsample_metric_rows(
            raw_rows, max_points, scalar_only=scalar_only
        )
        expected = SQLiteStorage._metric_rows_to_log_dicts(
            ref_subsampled, scalar_only=scalar_only
        )

        # Streaming path with plain tuple cursor (row_factory=None)
        conn.row_factory = None
        stream_cursor = conn.cursor()
        actual = SQLiteStorage._fetch_metric_logs_with_cursor(
            stream_cursor, ("run_id", "r1"), max_points, scalar_only=scalar_only
        )

    assert actual == expected
    assert [list(d.keys()) for d in actual] == [list(d.keys()) for d in expected]


@pytest.mark.parametrize("row_count,max_points", [(5, 5), (5, 6), (6, 5), (10, 5)])
@pytest.mark.parametrize("scalar_only", [True, False])
def test_streaming_subsampler_boundary_counts_with_non_scalar_rows(
    temp_dir, row_count, max_points, scalar_only
):
    db_path = SQLiteStorage.init_db(f"boundary-{row_count}-{max_points}-{scalar_only}")
    rows = []
    for i in range(row_count):
        ts = f"2026-01-01T00:00:{i:02d}"
        if i % 2 == 0:
            payload = {"table": {"_type": "trackio.table", "_value": [{"k": i}]}}
        else:
            payload = {"loss": float(i)}
        rows.append((ts, i, orjson.dumps(payload)))

    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO metrics (run_id, timestamp, run_name, step, metrics) "
            "VALUES ('r1', ?, 'run1', ?, ?)",
            rows,
        )
        conn.commit()

        conn.row_factory = sqlite3.Row
        raw = conn.execute(
            "SELECT timestamp, step, metrics FROM metrics WHERE run_id = 'r1' "
            "ORDER BY timestamp, id"
        ).fetchall()
        expected = SQLiteStorage._metric_rows_to_log_dicts(
            SQLiteStorage._subsample_metric_rows(
                raw, max_points, scalar_only=scalar_only
            ),
            scalar_only=scalar_only,
        )

        conn.row_factory = None
        actual = SQLiteStorage._fetch_metric_logs_with_cursor(
            conn.cursor(), ("run_id", "r1"), max_points, scalar_only=scalar_only
        )

    assert actual == expected


def test_replace_project_db_quiesces_sidecars_before_replace_and_preserves_wal_on_error(
    temp_dir, tmp_path, monkeypatch
):
    project = "replace-sidecar-proj"
    SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
    db_path = SQLiteStorage.get_project_db_path(project)

    # Create a real uncheckpointed WAL containing a second committed row (loss=2.0)
    # that lives only in -wal and not yet in the main .db file.
    wal_path = Path(str(db_path) + "-wal")
    shm_path = Path(str(db_path) + "-shm")
    journal_path = Path(str(db_path) + "-journal")

    c = sqlite3.connect(db_path)
    c.execute("PRAGMA journal_mode = WAL")
    c.execute("PRAGMA wal_autocheckpoint = 0")
    c.execute(
        "INSERT INTO metrics (run_id, timestamp, run_name, step, metrics) "
        "VALUES ('id1', '2099-01-01T00:00:05+00:00', 'r', 1, ?)",
        (orjson.dumps({"loss": 2.0}).decode(),),
    )
    c.commit()
    db_bytes_before_ckpt = db_path.read_bytes()
    wal_bytes = wal_path.read_bytes()
    c.close()
    # Restore uncheckpointed main DB + WAL to simulate an uncheckpointed WAL on disk
    db_path.write_bytes(db_bytes_before_ckpt)
    wal_path.write_bytes(wal_bytes)
    assert wal_path.exists()

    # Build replacement DB
    alt_dir = tmp_path / "alt"
    alt_dir.mkdir()
    orig_ss_dir = ss.TRACKIO_DIR
    orig_u_dir = trackio.utils.TRACKIO_DIR
    try:
        ss.TRACKIO_DIR = alt_dir
        trackio.utils.TRACKIO_DIR = alt_dir
        SQLiteStorage.log(project, "r", {"loss": 42.0}, step=0, run_id="id1")
        src_db = SQLiteStorage.get_project_db_path(project)
    finally:
        ss.TRACKIO_DIR = orig_ss_dir
        trackio.utils.TRACKIO_DIR = orig_u_dir

    # 1. If os.replace fails after quiescing, existing WAL data must be preserved
    # intact inside db_path (checkpointed before replace, zero data loss).
    orig_replace = os.replace

    def fail_replace(src, dst):
        # Sidecars must already be gone before os.replace runs
        assert not wal_path.exists()
        assert not shm_path.exists()
        assert not journal_path.exists()
        raise OSError("simulated replace failure")

    monkeypatch.setattr(os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated replace failure"):
        SQLiteStorage.replace_project_db(project, src_db)
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
    ] == [1.0, 2.0]

    # 2. Plant a real hot rollback journal and verify sidecars are completely
    # cleared BEFORE os.replace publishes the new DB (so a crash immediately
    # after os.replace can never expose the new DB beside an old journal).
    c = sqlite3.connect(db_path)
    c.execute("PRAGMA journal_mode = DELETE")
    c.execute("PRAGMA cache_size = 2")
    c.execute("BEGIN IMMEDIATE")
    for step_i in range(200):
        c.execute(
            "INSERT INTO metrics (run_id, timestamp, run_name, step, metrics) "
            "VALUES ('id1', '2026-01-01T00:01:00+00:00', 'r', ?, ?)",
            (10 + step_i, orjson.dumps({"pad": "x" * 1000}).decode()),
        )
    hot_journal_bytes = journal_path.read_bytes()
    dirty_db_bytes = db_path.read_bytes()
    c.rollback()
    c.close()
    db_path.write_bytes(dirty_db_bytes)
    journal_path.write_bytes(hot_journal_bytes)
    assert journal_path.exists()

    sidecars_at_replace: dict[str, bool] = {}

    def checking_replace(src, dst):
        sidecars_at_replace["wal"] = wal_path.exists()
        sidecars_at_replace["shm"] = shm_path.exists()
        sidecars_at_replace["journal"] = journal_path.exists()
        orig_replace(src, dst)

    monkeypatch.setattr(os, "replace", checking_replace)
    SQLiteStorage.replace_project_db(project, src_db)
    assert sidecars_at_replace == {"wal": False, "shm": False, "journal": False}
    assert not journal_path.exists()
    assert not wal_path.exists()
    assert not shm_path.exists()
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
    ] == [42.0]


def test_replace_project_db_rejects_when_active_wal_reader_blocks_checkpoint(
    temp_dir, tmp_path, monkeypatch
):
    project = "replace-active-wal-reader"
    SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
    db_path = SQLiteStorage.get_project_db_path(project)

    alt_dir = tmp_path / "alt-busy"
    alt_dir.mkdir()
    orig_ss_dir = ss.TRACKIO_DIR
    orig_u_dir = trackio.utils.TRACKIO_DIR
    try:
        ss.TRACKIO_DIR = alt_dir
        trackio.utils.TRACKIO_DIR = alt_dir
        SQLiteStorage.log(project, "r", {"loss": 99.0}, step=0, run_id="id1")
        src_db = SQLiteStorage.get_project_db_path(project)
    finally:
        ss.TRACKIO_DIR = orig_ss_dir
        trackio.utils.TRACKIO_DIR = orig_u_dir

    orig_quiesce = SQLiteStorage._quiesce_db_for_replace
    monkeypatch.setattr(
        SQLiteStorage,
        "_quiesce_db_for_replace",
        staticmethod(lambda path, timeout=0.05: orig_quiesce(path, timeout=0.05)),
    )

    # Hold an active WAL read snapshot while another write sits in -wal
    reader = sqlite3.connect(db_path)
    try:
        reader.execute("PRAGMA journal_mode = WAL")
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM metrics").fetchall()
        SQLiteStorage.log(project, "r", {"loss": 2.0}, step=1, run_id="id1")

        # replace_project_db must refuse instead of unlinking live WAL or exposing mismatched files
        with pytest.raises(sqlite3.OperationalError):
            SQLiteStorage.replace_project_db(project, src_db)
    finally:
        reader.rollback()
        reader.close()

    # Old DB and its WAL row remain completely intact
    assert [
        r["loss"]
        for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
    ] == [1.0, 2.0]


def test_spaces_persistent_conn_recovers_from_toctou_rename_during_open(
    temp_dir, tmp_path, monkeypatch
):
    monkeypatch.setenv("SYSTEM", "spaces")
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "toctou-rename-spaces"
    try:
        SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
        db_path = SQLiteStorage.get_project_db_path(project)
        # Prime cache and then close persistent conn so the next read opens fresh
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [1.0]
        ss._close_persistent_connection(db_path)

        # Build replacement DB at a separate path
        alt_dir = tmp_path / "toctou-ext"
        alt_dir.mkdir()
        orig_ss_dir = ss.TRACKIO_DIR
        orig_u_dir = trackio.utils.TRACKIO_DIR
        try:
            ss.TRACKIO_DIR = alt_dir
            trackio.utils.TRACKIO_DIR = alt_dir
            SQLiteStorage.log(project, "r", {"loss": 77.0}, step=0, run_id="id1")
            src_db = SQLiteStorage.get_project_db_path(project)
            ss._close_persistent_connection(src_db)
        finally:
            ss.TRACKIO_DIR = orig_ss_dir
            trackio.utils.TRACKIO_DIR = orig_u_dir

        # Simulate external os.replace landing immediately AFTER sqlite3.connect
        # opens the old inode A, before _get_or_create_persistent_conn records
        # the pathname's file identity.
        orig_connect = sqlite3.connect
        replaced_once = {"done": False}

        def racing_connect(target, *args, **kwargs):
            conn = orig_connect(target, *args, **kwargs)
            if not replaced_once["done"] and db_path.name in str(target):
                replaced_once["done"] = True
                os.replace(src_db, db_path)
            return conn

        monkeypatch.setattr(sqlite3, "connect", racing_connect)

        # Must detect before/after inode mismatch, discard old inode A handle,
        # reopen inode B, and serve the new DB on both first and subsequent reads.
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [77.0]
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [77.0]
        assert replaced_once["done"] is True
    finally:
        ss._close_all_persistent_connections()


def test_queued_read_does_not_recreate_deleted_project_on_spaces(temp_dir, monkeypatch):
    monkeypatch.setenv("SYSTEM", "spaces")
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "queued-delete-spaces"
    try:
        SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
        SQLiteStorage.bulk_log_system(project, "r", [{"gpu/util": 50.0}], run_id="id1")
        db_path = SQLiteStorage.get_project_db_path(project)

        # Hold _get_db_access_lock to simulate delete_project_db_files in progress
        # while queued readers have already passed any pre-lock db_path.exists().
        access_lock = ss._get_db_access_lock(db_path)
        all_queued = threading.Event()
        queued_count = {"n": 0}
        count_lock = threading.Lock()
        orig_get_conn = SQLiteStorage._get_connection

        @contextmanager
        def signaling_get_conn(*args, **kwargs):
            with count_lock:
                queued_count["n"] += 1
                if queued_count["n"] == 4:
                    all_queued.set()
            with orig_get_conn(*args, **kwargs) as conn:
                yield conn

        monkeypatch.setattr(
            SQLiteStorage, "_get_connection", staticmethod(signaling_get_conn)
        )

        results: dict[str, object] = {}
        errors: list[BaseException] = []

        def read_logs():
            try:
                results["logs"] = SQLiteStorage.get_logs(
                    project, run_id="id1", scalar_only=True
                )
            except BaseException as exc:
                errors.append(exc)

        def read_batch():
            try:
                results["batch"] = SQLiteStorage.get_logs_batch(
                    project, [{"run": "r", "run_id": "id1"}], scalar_only=True
                )
            except BaseException as exc:
                errors.append(exc)

        def read_sys():
            try:
                results["sys"] = SQLiteStorage.get_system_logs(project, run_id="id1")
            except BaseException as exc:
                errors.append(exc)

        def read_sys_batch():
            try:
                results["sys_batch"] = SQLiteStorage.get_system_logs_batch(
                    project, [{"run": "r", "run_id": "id1"}]
                )
            except BaseException as exc:
                errors.append(exc)

        with access_lock:
            threads = [
                threading.Thread(target=read_logs),
                threading.Thread(target=read_batch),
                threading.Thread(target=read_sys),
                threading.Thread(target=read_sys_batch),
            ]
            for t in threads:
                t.start()
            assert all_queued.wait(timeout=5.0)
            # Perform deletion while readers are queued on access_lock
            ss._close_persistent_connection(db_path)
            db_path.unlink()
            SQLiteStorage._cleanup_db_sidecars(db_path)
            ss._invalidate_db_caches(db_path, project=project)

        for t in threads:
            t.join(timeout=5.0)
            assert not t.is_alive()

        assert errors == []
        assert results["logs"] == []
        assert results["batch"] == [{"run": "r", "run_id": "id1", "logs": []}]
        assert results["sys"] == []
        assert results["sys_batch"] == [{"run": "r", "run_id": "id1", "logs": []}]
        assert not db_path.exists()
    finally:
        ss._close_all_persistent_connections()


def test_concurrent_unlink_does_not_recreate_deleted_project_locally(
    temp_dir, monkeypatch
):
    monkeypatch.delenv("SYSTEM", raising=False)
    project = "local-unlink-race"
    SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
    db_path = SQLiteStorage.get_project_db_path(project)

    orig_get_conn = SQLiteStorage._get_connection

    @contextmanager
    def unlinking_get_conn(path, *args, **kwargs):
        if path == db_path and db_path.exists():
            db_path.unlink()
        with orig_get_conn(path, *args, **kwargs) as conn:
            yield conn

    monkeypatch.setattr(
        SQLiteStorage, "_get_connection", staticmethod(unlinking_get_conn)
    )

    assert SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True) == []
    assert not db_path.exists()


def test_spaces_persistent_conn_reopens_after_external_rename(
    temp_dir, tmp_path, monkeypatch
):
    monkeypatch.setenv("SYSTEM", "spaces")
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "ext-rename-spaces"
    try:
        SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="id1")
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [1.0]
        db_path = SQLiteStorage.get_project_db_path(project)

        # Build replacement DB at a separate path and swap externally via os.replace
        alt_dir = tmp_path / "ext"
        alt_dir.mkdir()
        orig_ss_dir = ss.TRACKIO_DIR
        orig_u_dir = trackio.utils.TRACKIO_DIR
        try:
            ss.TRACKIO_DIR = alt_dir
            trackio.utils.TRACKIO_DIR = alt_dir
            SQLiteStorage.log(project, "r", {"loss": 88.0}, step=0, run_id="id1")
            src_db = SQLiteStorage.get_project_db_path(project)
            ss._close_persistent_connection(src_db)
        finally:
            ss.TRACKIO_DIR = orig_ss_dir
            trackio.utils.TRACKIO_DIR = orig_u_dir

        os.replace(src_db, db_path)

        # Persistent connection must detect inode change, reopen, and return new data
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [88.0]
        assert [
            r["loss"]
            for r in SQLiteStorage.get_logs(project, run_id="id1", scalar_only=True)
        ] == [88.0]
    finally:
        ss._close_all_persistent_connections()


def test_numeric_run_id_in_batch_invalidates_correctly(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "numeric-rid-proj"
    SQLiteStorage.log(project, "r", {"loss": 1.0}, step=0, run_id="123")

    first = SQLiteStorage.get_logs_batch(
        project, [{"run": "r", "run_id": 123}], max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in first[0]["logs"]] == [1.0]

    SQLiteStorage.log(project, "r", {"loss": 0.5}, step=1, run_id="123")

    second = SQLiteStorage.get_logs_batch(
        project, [{"run": "r", "run_id": 123}], max_points=3000, scalar_only=True
    )
    assert [r["loss"] for r in second[0]["logs"]] == [1.0, 0.5]


def test_mutating_nested_returned_metrics_does_not_corrupt_cache(temp_dir, monkeypatch):
    monkeypatch.delenv("TRACKIO_DISABLE_LOGS_CACHE", raising=False)
    project = "nested-mutation-proj"
    SQLiteStorage.log(
        project,
        "r",
        {
            "hist": {
                "_type": "trackio.histogram",
                "bins": [0.0, 1.0],
                "values": [3],
            }
        },
        step=0,
        run_id="rid-h",
    )

    first = SQLiteStorage.get_logs(
        project, run_id="rid-h", max_points=3000, scalar_only=True
    )
    assert first[0]["hist"]["values"] == [3]
    first[0]["hist"]["values"][0] = 99

    second = SQLiteStorage.get_logs(
        project, run_id="rid-h", max_points=3000, scalar_only=True
    )
    assert second[0]["hist"]["values"] == [3]
