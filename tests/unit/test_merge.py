"""Unit tests for path-based Trackio SQLite merging (`trackio.merge` and `trackio merge`)."""

from __future__ import annotations

import contextlib
import json
import re
import shutil
import sqlite3
import uuid
from pathlib import Path

import numpy as np
import pytest

import trackio
from trackio import cli, context_vars, sqlite_storage
from trackio.merge import (
    MERGE_TABLES,
    MergeProgress,
    MergeSummary,
    merge_databases,
)
from trackio.sqlite_storage import SQLiteStorage

PROJECT_NAME = "audio-factors"


def _point_trackio_dir(monkeypatch: pytest.MonkeyPatch, root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    for module_name in (
        "trackio",
        "trackio.sqlite_storage",
        "trackio.utils",
        "trackio.registry_bucket",
        "trackio.bucket_storage",
    ):
        monkeypatch.setattr(f"{module_name}.TRACKIO_DIR", root)
    for module_name in ("trackio.media.media", "trackio.utils"):
        monkeypatch.setattr(f"{module_name}.MEDIA_DIR", root / "media")
    monkeypatch.setattr("trackio.utils.ARTIFACTS_DIR", root / "artifacts")
    context_vars.current_run.set(None)
    context_vars.current_project.set(None)
    context_vars.current_server.set(None)
    context_vars.current_space_id.set(None)


def _tone_pcm16(frequency_hz: float) -> np.ndarray:
    sample_rate = 16000
    t = np.linspace(0.0, 0.1, int(sample_rate * 0.1), endpoint=False)
    wave = 0.2 * np.sin(2.0 * np.pi * frequency_hz * t)
    return (np.clip(wave, -0.9999, 0.9999) * 32767.0).astype(np.int16)


def _table_counts(db_path: Path) -> tuple[int, int, int, int, int]:
    with contextlib.closing(sqlite3.connect(db_path)) as connection:
        assert connection.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert (
            int(connection.execute("PRAGMA user_version").fetchone()[0])
            == sqlite_storage.SCHEMA_VERSION
        )
        counts = tuple(
            int(connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0])
            for table in ("configs", "metrics", "system_metrics", "traces", "alerts")
        )
    return (counts[0], counts[1], counts[2], counts[3], counts[4])


def _write_real_overlapping_sources(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> tuple[Path, Path]:
    """Create two real Trackio SQLite databases with overlapping and disjoint rows.

    Source A logs `run-alpha` with 1 config, 3 metric events (steps 10, 20, and a second
    event at step 20 carrying a Trace and Audio), 1 system metric, 1 trace, 1 alert, and 1 WAV.
    Source B starts as a copy of Source A (simulating an earlier snapshot), appends 1 new
    step-30 metric to `run-alpha` under the same `run_id`, and logs a brand-new `run-beta`
    with 1 config, 1 metric carrying a Trace and Audio, 1 system metric, 1 trace, 1 alert,
    and 1 WAV.
    """
    source_a_dir = tmp_path / "source-a"
    _point_trackio_dir(monkeypatch, source_a_dir)
    run_alpha = trackio.init(
        project=PROJECT_NAME,
        name="run-alpha",
        config={"git_sha": "aaaa1111", "lr": 1e-3},
        resume="never",
        embed=False,
        auto_log_gpu=False,
        auto_log_cpu=False,
    )
    alpha_run_id = run_alpha.id
    trackio.log({"train/loss": 1.5}, step=10)
    trackio.log({"train/loss": 1.2}, step=20)
    trackio.log(
        {
            "eval/loss": 1.3,
            "audio/sample": trackio.Audio(
                _tone_pcm16(440.0), caption="alpha-20", sample_rate=16000, format="wav"
            ),
            "trace/step": trackio.Trace(
                messages=[
                    {"role": "user", "content": "step 20"},
                    {"role": "assistant", "content": "alpha ok"},
                ],
                metadata={"status": "ok"},
                spans=[],
            ),
        },
        step=20,
    )
    trackio.log_system({"gpu/util": 92.0})
    trackio.alert(title="alpha-warn", text="loss plateau")
    trackio.finish()

    source_b_dir = tmp_path / "source-b"
    shutil.copytree(source_a_dir, source_b_dir)
    _point_trackio_dir(monkeypatch, source_b_dir)
    SQLiteStorage.bulk_log(
        project=PROJECT_NAME,
        run="run-alpha",
        run_id=alpha_run_id,
        metrics_list=[{"train/loss": 0.9}],
        steps=[30],
        log_ids=[uuid.uuid4().hex],
    )
    trackio.init(
        project=PROJECT_NAME,
        name="run-beta",
        config={"git_sha": "bbbb2222", "lr": 5e-4},
        resume="never",
        embed=False,
        auto_log_gpu=False,
        auto_log_cpu=False,
    )
    trackio.log(
        {
            "train/loss": 2.1,
            "audio/sample": trackio.Audio(
                _tone_pcm16(880.0), caption="beta-10", sample_rate=16000, format="wav"
            ),
            "trace/step": trackio.Trace(
                messages=[
                    {"role": "user", "content": "step 10"},
                    {"role": "assistant", "content": "beta ok"},
                ],
                metadata={"status": "ok"},
                spans=[],
            ),
        },
        step=10,
    )
    trackio.log_system({"gpu/util": 88.0})
    trackio.alert(title="beta-warn", text="grad spike")
    trackio.finish()

    return (
        source_a_dir / f"{PROJECT_NAME}.db",
        source_b_dir / f"{PROJECT_NAME}.db",
    )


def test_merge_schema_matches_real_trackio_init_db(temp_dir: str) -> None:
    """Guard against upstream schema drift by checking SCHEMA_VERSION and every merged
    table's exact columns against a database created by SQLiteStorage.init_db()."""
    db_path = SQLiteStorage.init_db("schema_contract")
    assert sqlite_storage.SCHEMA_VERSION == 2
    with contextlib.closing(sqlite3.connect(db_path)) as connection:
        assert (
            int(connection.execute("PRAGMA user_version").fetchone()[0])
            == sqlite_storage.SCHEMA_VERSION
        )
        for spec in MERGE_TABLES:
            actual_columns = frozenset(
                str(row[1])
                for row in connection.execute(
                    f'PRAGMA table_info("{spec.name}")'
                ).fetchall()
            )
            assert actual_columns == spec.all_columns


def test_merging_two_real_trackio_dbs_deduplicates_overlaps_and_copies_media(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Merging two real Trackio SQLite databases deduplicates identical rows by primary/unique
    key, keeps all distinct multi-event steps and runs, copies sibling media files, and produces
    a database readable directly by SQLiteStorage.

    Hand-worked counts across Source A (1 config, 3 metrics, 1 system_metric, 1 trace, 1 alert,
    1 media) and Source B (2 configs, 5 metrics, 2 system_metrics, 2 traces, 2 alerts, 2 media):
    - configs: 1 + 2 = 3 rows -> 2 unique added, 1 duplicate skipped
    - metrics: 3 + 5 = 8 rows -> 5 unique added, 3 duplicates skipped
    - system_metrics: 1 + 2 = 3 rows -> 2 unique added, 1 duplicate skipped
    - traces: 1 + 2 = 3 rows -> 2 unique added, 1 duplicate skipped
    - alerts: 1 + 2 = 3 rows -> 2 unique added, 1 duplicate skipped
    - media: 2 unique WAV files copied (1 identical shared WAV skipped)
    """
    source_a, source_b = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_dir = tmp_path / "owned"
    target_db = target_dir / f"{PROJECT_NAME}.db"

    summary = merge_databases(target_db, [source_a, source_b])

    assert summary == MergeSummary(
        source_count=2,
        configs_added=2,
        configs_skipped=1,
        metrics_added=5,
        metrics_skipped=3,
        system_metrics_added=2,
        system_metrics_skipped=1,
        traces_added=2,
        traces_skipped=1,
        alerts_added=2,
        alerts_skipped=1,
        media_files_copied=2,
        target_db_path=target_db,
    )
    assert _table_counts(target_db) == (2, 5, 2, 2, 2)

    _point_trackio_dir(monkeypatch, target_dir)
    assert sorted(SQLiteStorage.get_runs(PROJECT_NAME)) == ["run-alpha", "run-beta"]
    assert len(SQLiteStorage.get_logs(PROJECT_NAME, "run-alpha")) == 4
    assert len(SQLiteStorage.get_logs(PROJECT_NAME, "run-beta")) == 1
    assert len(SQLiteStorage.get_system_logs(PROJECT_NAME, "run-alpha")) == 1
    assert len(SQLiteStorage.get_system_logs(PROJECT_NAME, "run-beta")) == 1
    assert len(SQLiteStorage.get_traces(PROJECT_NAME, "run-alpha")) == 1
    assert len(SQLiteStorage.get_traces(PROJECT_NAME, "run-beta")) == 1
    assert len(SQLiteStorage.get_alerts(PROJECT_NAME)) == 2

    media_files = sorted((target_dir / "media").rglob("*.wav"))
    assert len(media_files) == 2


def test_same_run_name_with_two_run_ids_and_same_payload_keeps_both_runs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Two distinct runs sharing one run_name with different run_ids, different git_sha configs,
    and identical step payloads must both be preserved intact under their own run_ids.

    Hand-worked counts:
    - configs: 1 (source A) + 1 (source B) = 2 added, 0 skipped
    - metrics: 1 (source A) + 1 (source B) = 2 added, 0 skipped
    """
    source_a_dir = tmp_path / "same-name-a"
    _point_trackio_dir(monkeypatch, source_a_dir)
    run_a = trackio.init(
        project=PROJECT_NAME,
        name="retry-launch-1",
        config={"git_sha": "aaaa1111"},
        resume="never",
        embed=False,
        auto_log_gpu=False,
        auto_log_cpu=False,
    )
    run_a_id = run_a.id
    trackio.log({"train/loss": 1.25}, step=10)
    trackio.finish()

    source_b_dir = tmp_path / "same-name-b"
    _point_trackio_dir(monkeypatch, source_b_dir)
    run_b = trackio.init(
        project=PROJECT_NAME,
        name="retry-launch-1",
        config={"git_sha": "bbbb2222"},
        resume="never",
        embed=False,
        auto_log_gpu=False,
        auto_log_cpu=False,
    )
    run_b_id = run_b.id
    trackio.log({"train/loss": 1.25}, step=10)
    trackio.finish()

    assert run_a_id != run_b_id
    target_db = tmp_path / "owned" / f"{PROJECT_NAME}.db"
    summary = merge_databases(
        target_db,
        [source_a_dir / f"{PROJECT_NAME}.db", source_b_dir / f"{PROJECT_NAME}.db"],
    )

    assert summary == MergeSummary(
        source_count=2,
        configs_added=2,
        configs_skipped=0,
        metrics_added=2,
        metrics_skipped=0,
        system_metrics_added=0,
        system_metrics_skipped=0,
        traces_added=0,
        traces_skipped=0,
        alerts_added=0,
        alerts_skipped=0,
        media_files_copied=0,
        target_db_path=target_db,
    )
    assert _table_counts(target_db) == (2, 2, 0, 0, 0)
    with contextlib.closing(sqlite3.connect(target_db)) as connection:
        config_rows = connection.execute(
            "SELECT run_id, run_name, config FROM configs ORDER BY id"
        ).fetchall()
        metric_run_ids = [
            row[0]
            for row in connection.execute(
                "SELECT run_id FROM metrics ORDER BY id"
            ).fetchall()
        ]
    assert {row[0] for row in config_rows} == {run_a_id, run_b_id}
    assert {row[1] for row in config_rows} == {"retry-launch-1"}
    git_shas = {json.loads(row[2])["git_sha"] for row in config_rows}
    assert git_shas == {"aaaa1111", "bbbb2222"}
    assert set(metric_run_ids) == {run_a_id, run_b_id}
    assert len(metric_run_ids) == 2


def test_remerging_same_sources_is_strictly_idempotent(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Running the merge a second time with the same sources adds zero rows, copies zero media,
    and skips every row from both sources.

    Hand-worked second-run arithmetic (every row from Source A + Source B is already present):
    - configs_skipped: 1 (Source A) + 2 (Source B) = 3
    - metrics_skipped: 3 (Source A) + 5 (Source B) = 8
    - system_metrics_skipped: 1 (Source A) + 2 (Source B) = 3
    - traces_skipped: 1 (Source A) + 2 (Source B) = 3
    - alerts_skipped: 1 (Source A) + 2 (Source B) = 3
    - final table counts remain (2, 5, 2, 2, 2)
    """
    source_a, source_b = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_db = tmp_path / "owned" / f"{PROJECT_NAME}.db"

    first = merge_databases(target_db, [source_a, source_b])
    second = merge_databases(target_db, [source_a, source_b])

    assert first.configs_added == 2
    assert second == MergeSummary(
        source_count=2,
        configs_added=0,
        configs_skipped=3,
        metrics_added=0,
        metrics_skipped=8,
        system_metrics_added=0,
        system_metrics_skipped=3,
        traces_added=0,
        traces_skipped=3,
        alerts_added=0,
        alerts_skipped=3,
        media_files_copied=0,
        target_db_path=target_db,
    )
    assert _table_counts(target_db) == (2, 5, 2, 2, 2)


def test_schema_version_mismatch_refuses_sources_and_leaves_target_unchanged(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Sources at schema version 3 or legacy version 0 (without run_id), and existing targets
    at schema version 3, are refused with ValueError naming path, found version, and expected
    version without mutating existing target bytes."""
    source_a, _ = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_db = tmp_path / "owned" / f"{PROJECT_NAME}.db"

    source_v3 = tmp_path / "source-v3" / f"{PROJECT_NAME}.db"
    source_v3.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_a, source_v3)
    with contextlib.closing(sqlite3.connect(source_v3)) as connection:
        connection.execute("PRAGMA user_version = 3")
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(source_v3))}.*version 3.*expected 2",
    ):
        merge_databases(target_db, [source_v3])
    assert not target_db.exists()

    legacy_v0 = tmp_path / "legacy-v0" / f"{PROJECT_NAME}.db"
    legacy_v0.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(legacy_v0)) as connection:
        connection.executescript(
            "CREATE TABLE configs (id INTEGER PRIMARY KEY, run_name TEXT, config TEXT, created_at TEXT);"
            "CREATE TABLE metrics (id INTEGER PRIMARY KEY, timestamp TEXT, run_name TEXT, step INTEGER, metrics TEXT);"
        )
        connection.execute("PRAGMA user_version = 0")
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(legacy_v0))}.*version 0.*expected 2",
    ):
        merge_databases(target_db, [legacy_v0])
    assert not target_db.exists()

    target_v3 = tmp_path / "target-v3" / f"{PROJECT_NAME}.db"
    target_v3.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_a, target_v3)
    with contextlib.closing(sqlite3.connect(target_v3)) as connection:
        connection.execute("PRAGMA user_version = 3")
    original_bytes = target_v3.read_bytes()
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(target_v3))}.*version 3.*expected 2",
    ):
        merge_databases(target_v3, [source_a])
    assert target_v3.read_bytes() == original_bytes

    extra_col_db = tmp_path / "extra-col" / f"{PROJECT_NAME}.db"
    extra_col_db.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_a, extra_col_db)
    with contextlib.closing(sqlite3.connect(extra_col_db)) as connection:
        connection.execute("ALTER TABLE metrics ADD COLUMN extra_field TEXT")
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(extra_col_db))}.*unexpected column.*extra_field",
    ):
        merge_databases(target_db, [extra_col_db])
    assert not target_db.exists()


@pytest.mark.parametrize(
    ("table", "mutation_sql", "expected_column"),
    [
        (
            "configs",
            "UPDATE configs SET config = X'7B226769745F736861223A2264696666227D'",
            "run_id",
        ),
        (
            "metrics",
            "UPDATE metrics SET metrics = X'7B22747261696E2F6C6F7373223A39392E307D'",
            "log_id",
        ),
        (
            "system_metrics",
            "UPDATE system_metrics SET metrics = X'7B226770752F7574696C223A312E307D'",
            "log_id",
        ),
        (
            "traces",
            "UPDATE traces SET metadata = X'7B22737461747573223A226661696C227D'",
            "id",
        ),
        (
            "alerts",
            "UPDATE alerts SET title = 'mutated-alert'",
            "alert_id",
        ),
    ],
)
def test_key_collision_with_different_content_fails_loudly_and_cleans_partial(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    table: str,
    mutation_sql: str,
    expected_column: str,
) -> None:
    """When two sources share a primary/unique key with differing column contents in any
    merged table, merge_databases raises ValueError, leaves no .partial files, and does not
    create or overwrite the target."""
    source_a, _ = _write_real_overlapping_sources(monkeypatch, tmp_path)
    mutated = tmp_path / f"mutated-{table}" / f"{PROJECT_NAME}.db"
    mutated.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_a, mutated)
    with contextlib.closing(sqlite3.connect(mutated)) as connection:
        with connection:
            connection.execute(mutation_sql)

    target_db = tmp_path / f"target-{table}" / f"{PROJECT_NAME}.db"
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(mutated))}.*\({table}\).*conflicting content.*{expected_column}=",
    ):
        merge_databases(target_db, [source_a, mutated])
    assert not target_db.exists()
    assert list(target_db.parent.glob("*.partial*")) == []


@pytest.mark.parametrize(
    ("table", "key_column"),
    [
        ("metrics", "log_id"),
        ("system_metrics", "log_id"),
        ("alerts", "alert_id"),
    ],
)
def test_null_dedupe_key_fails_loudly_in_first_or_later_source(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    table: str,
    key_column: str,
) -> None:
    """Rows with NULL log_id or alert_id are refused both when bootstrapping a brand-new target
    from source 1 and when merging into an existing target, with zero leftover .partial files."""
    source_a, _ = _write_real_overlapping_sources(monkeypatch, tmp_path)
    null_key_db = tmp_path / f"null-{table}" / f"{PROJECT_NAME}.db"
    null_key_db.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_a, null_key_db)
    with contextlib.closing(sqlite3.connect(null_key_db)) as connection:
        with connection:
            connection.execute(f'UPDATE "{table}" SET "{key_column}" = NULL')

    fresh_target = tmp_path / f"fresh-{table}" / f"{PROJECT_NAME}.db"
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(null_key_db))}.*\({table}\).*NULL '{key_column}'",
    ):
        merge_databases(fresh_target, [null_key_db])
    assert not fresh_target.exists()
    assert list(fresh_target.parent.glob("*.partial*")) == []

    existing_target = tmp_path / f"existing-{table}" / f"{PROJECT_NAME}.db"
    merge_databases(existing_target, [source_a])
    before_bytes = existing_target.read_bytes()
    with pytest.raises(
        ValueError,
        match=rf"{re.escape(str(null_key_db))}.*\({table}\).*NULL '{key_column}'",
    ):
        merge_databases(existing_target, [null_key_db])
    assert existing_target.read_bytes() == before_bytes
    assert list(existing_target.parent.glob("*.partial*")) == []


def test_missing_corrupt_active_wal_media_conflict_and_partial_cleanup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Missing, non-SQLite, corrupt, active-WAL, or media-conflicting inputs fail cleanly
    without altering existing files or leaving .partial temp files behind."""
    source_a, _ = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_db = tmp_path / "owned" / f"{PROJECT_NAME}.db"

    with pytest.raises(ValueError, match="At least one source"):
        merge_databases(target_db, [])

    missing_db = tmp_path / "does-not-exist.db"
    with pytest.raises(FileNotFoundError, match=re.escape(str(missing_db))):
        merge_databases(target_db, [missing_db])
    assert not target_db.exists()

    corrupt_db = tmp_path / "not-sqlite.db"
    corrupt_db.write_bytes(b"plain text, not sqlite")
    with pytest.raises(ValueError, match=re.escape(str(corrupt_db))):
        merge_databases(target_db, [corrupt_db])
    assert not target_db.exists()

    corrupt_target = tmp_path / "corrupt-target" / f"{PROJECT_NAME}.db"
    corrupt_target.parent.mkdir(parents=True, exist_ok=True)
    corrupt_target.write_bytes(b"corrupt target payload")
    with pytest.raises(ValueError, match=re.escape(str(corrupt_target))):
        merge_databases(corrupt_target, [source_a])
    assert corrupt_target.read_bytes() == b"corrupt target payload"

    wal_target = tmp_path / "wal-target" / f"{PROJECT_NAME}.db"
    merge_databases(wal_target, [source_a])
    wal_before = wal_target.read_bytes()
    wal_sidecar = Path(f"{wal_target}-wal")
    wal_sidecar.write_bytes(b"active-wal-marker")
    with pytest.raises(ValueError, match=re.escape(str(wal_sidecar))):
        merge_databases(wal_target, [source_a])
    assert wal_target.read_bytes() == wal_before
    assert wal_sidecar.read_bytes() == b"active-wal-marker"

    conflict_target = tmp_path / "conflict-media" / f"{PROJECT_NAME}.db"
    source_media_file = next((source_a.parent / "media").rglob("*.wav"))
    relative_media = source_media_file.relative_to(source_a.parent / "media")
    existing_media = conflict_target.parent / "media" / relative_media
    existing_media.parent.mkdir(parents=True, exist_ok=True)
    existing_media.write_bytes(b"DIFFERENT-AUDIO-BYTES")
    with pytest.raises(ValueError, match=re.escape(str(existing_media))):
        merge_databases(conflict_target, [source_a])
    assert not conflict_target.exists()
    assert existing_media.read_bytes() == b"DIFFERENT-AUDIO-BYTES"

    fail_media_target = tmp_path / "fail-media-copy" / f"{PROJECT_NAME}.db"

    def _fail_copy(copies: object, callback: object) -> None:
        raise OSError("simulated disk full during media copy")

    monkeypatch.setattr("trackio.merge._execute_media_copies", _fail_copy)
    with pytest.raises(OSError, match="simulated disk full"):
        merge_databases(fail_media_target, [source_a])
    assert not fail_media_target.exists()
    assert list(fail_media_target.parent.glob("*.partial*")) == []


def test_progress_callback_reports_phases_counts_and_rate(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """merge_databases emits MergeProgress updates with phase, counts, and non-negative rate."""
    source_a, source_b = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_db = tmp_path / "progress-owned" / f"{PROJECT_NAME}.db"
    events: list[MergeProgress] = []

    merge_databases(target_db, [source_a, source_b], progress_callback=events.append)

    phases = {event.phase for event in events}
    assert {"configs", "metrics", "system_metrics", "traces", "alerts", "media"} <= (
        phases
    )
    assert all(event.rate_per_second >= 0.0 for event in events)
    assert all(0 <= event.completed <= event.total for event in events)


def test_cli_merge_prints_full_summary_json_and_repeats_idempotently(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """`trackio merge <target> <source>...` prints every table count and media count, emits
    progress on stderr unless --quiet or --json is set, outputs structured JSON with --json,
    and exits non-zero on missing inputs."""
    source_a, source_b = _write_real_overlapping_sources(monkeypatch, tmp_path)
    target_db = tmp_path / "cli-owned" / f"{PROJECT_NAME}.db"

    monkeypatch.setattr(
        "sys.argv",
        ["trackio", "merge", str(target_db), str(source_a), str(source_b)],
    )
    cli.main()
    first = capsys.readouterr()
    assert "Merged 2 source(s)" in first.out
    assert "configs=+2/skip=1" in first.out
    assert "metrics=+5/skip=3" in first.out
    assert "system_metrics=+2/skip=1" in first.out
    assert "traces=+2/skip=1" in first.out
    assert "alerts=+2/skip=1" in first.out
    assert "media=2" in first.out
    assert "[merge]" in first.err
    assert _table_counts(target_db) == (2, 5, 2, 2, 2)

    monkeypatch.setattr(
        "sys.argv",
        ["trackio", "merge", str(target_db), str(source_a), str(source_b), "--json"],
    )
    cli.main()
    second = capsys.readouterr()
    assert second.err == ""
    payload = json.loads(second.out)
    assert payload == {
        "source_count": 2,
        "configs_added": 0,
        "configs_skipped": 3,
        "metrics_added": 0,
        "metrics_skipped": 8,
        "system_metrics_added": 0,
        "system_metrics_skipped": 3,
        "traces_added": 0,
        "traces_skipped": 3,
        "alerts_added": 0,
        "alerts_skipped": 3,
        "media_files_copied": 0,
        "target_db_path": str(target_db),
    }

    monkeypatch.setattr(
        "sys.argv",
        ["trackio", "merge", str(target_db), str(source_a), str(source_b), "--quiet"],
    )
    cli.main()
    quiet_run = capsys.readouterr()
    assert quiet_run.err == ""
    assert "configs=+0/skip=3" in quiet_run.out

    missing = tmp_path / "missing-cli.db"
    monkeypatch.setattr("sys.argv", ["trackio", "merge", str(target_db), str(missing)])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code != 0
    assert str(missing) in capsys.readouterr().err
