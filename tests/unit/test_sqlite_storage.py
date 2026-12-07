import math
import multiprocessing
import os
import platform
import random
import shutil
import sqlite3
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import orjson
import pytest

import trackio.sqlite_storage
import trackio.utils
from trackio.sqlite_storage import SQLiteStorage


def test_init_creates_metrics_table(temp_dir):
    db_path = SQLiteStorage.init_db("proj1")
    assert os.path.exists(db_path)
    with sqlite3.connect(db_path) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM metrics")


def _user_version(db_path):
    with sqlite3.connect(db_path) as conn:
        return conn.execute("PRAGMA user_version").fetchone()[0]


def _set_user_version(db_path, version):
    with sqlite3.connect(db_path) as conn:
        conn.execute(f"PRAGMA user_version = {version}")


def _register_migrations(monkeypatch, migrations):
    monkeypatch.setattr(trackio.sqlite_storage, "_SCHEMA_MIGRATIONS", migrations)
    monkeypatch.setattr(trackio.sqlite_storage, "SCHEMA_VERSION", 1 + len(migrations))


def test_schema_migrations_upgrade_legacy_database_once_in_order(temp_dir, monkeypatch):
    SQLiteStorage.bulk_log("proj", "run", [{"loss": 1.0}, {"loss": 0.5}])
    db_path = SQLiteStorage.get_project_db_path("proj")
    _set_user_version(db_path, 0)
    applied = []

    def add_loss_column(cursor):
        applied.append(2)
        cursor.execute("ALTER TABLE metrics ADD COLUMN loss REAL")

    def backfill_loss(cursor):
        applied.append(3)
        cursor.execute("UPDATE metrics SET loss = json_extract(metrics, '$.loss')")

    _register_migrations(monkeypatch, {2: add_loss_column, 3: backfill_loss})
    SQLiteStorage.init_db("proj")
    SQLiteStorage.init_db("proj")

    assert applied == [2, 3]
    assert _user_version(db_path) == 3
    with sqlite3.connect(db_path) as conn:
        losses = [
            row[0] for row in conn.execute("SELECT loss FROM metrics ORDER BY id")
        ]
    assert losses == [1.0, 0.5]


def test_failed_schema_migration_keeps_last_completed_version(temp_dir, monkeypatch):
    db_path = SQLiteStorage.init_db("proj")
    _set_user_version(db_path, 1)

    def create_kept(cursor):
        cursor.execute("CREATE TABLE kept (id INTEGER)")

    def create_then_fail(cursor):
        cursor.execute("CREATE TABLE discarded (id INTEGER)")
        raise RuntimeError("migration failed")

    _register_migrations(monkeypatch, {2: create_kept, 3: create_then_fail})
    with pytest.raises(RuntimeError, match="migration failed"):
        SQLiteStorage.init_db("proj")

    assert _user_version(db_path) == 2
    with sqlite3.connect(db_path) as conn:
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master")}
    assert "kept" in tables
    assert "discarded" not in tables


_TRACKIO_0_21_SCHEMA = """
CREATE TABLE metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
    run_name TEXT NOT NULL, step INTEGER NOT NULL, metrics TEXT NOT NULL
);
CREATE TABLE configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_name TEXT NOT NULL,
    config TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(run_name)
);
CREATE INDEX idx_metrics_run_step ON metrics(run_name, step);
CREATE INDEX idx_configs_run_name ON configs(run_name);
CREATE INDEX idx_metrics_run_timestamp ON metrics(run_name, timestamp);
CREATE TABLE system_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
    run_name TEXT NOT NULL, metrics TEXT NOT NULL
);
CREATE INDEX idx_system_metrics_run_timestamp ON system_metrics(run_name, timestamp);
CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pending_uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, run_name TEXT,
    step INTEGER, file_path TEXT NOT NULL, relative_path TEXT, created_at TEXT NOT NULL
);
CREATE TABLE alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
    run_name TEXT NOT NULL, title TEXT NOT NULL, text TEXT,
    level TEXT NOT NULL DEFAULT 'warn', step INTEGER, alert_id TEXT
);
CREATE INDEX idx_alerts_run ON alerts(run_name);
CREATE INDEX idx_alerts_timestamp ON alerts(timestamp);
CREATE UNIQUE INDEX idx_alerts_alert_id ON alerts(alert_id) WHERE alert_id IS NOT NULL;
"""


def _write_trackio_0_21_project(project):
    db_path = SQLiteStorage.get_project_db_path(project)
    with sqlite3.connect(db_path) as conn:
        conn.executescript(_TRACKIO_0_21_SCHEMA)
        for run, losses in (("run-a", [1.0, 0.5]), ("run-b", [0.9])):
            conn.execute(
                "INSERT INTO configs (run_name, config, created_at) VALUES (?, ?, ?)",
                (run, orjson.dumps({"lr": 0.1, "run": run}).decode(), "2025-01-01"),
            )
            for step, loss in enumerate(losses):
                conn.execute(
                    "INSERT INTO metrics (timestamp, run_name, step, metrics) "
                    "VALUES (?, ?, ?, ?)",
                    (f"2025-01-01T00:00:0{step}", run, step, f'{{"loss": {loss}}}'),
                )
        conn.execute(
            "INSERT INTO alerts (timestamp, run_name, title) VALUES (?, ?, ?)",
            ("2025-01-01T00:00:09", "run-b", "plateau"),
        )
        conn.execute(
            "INSERT INTO pending_uploads (space_id, run_name, file_path, created_at) "
            "VALUES (?, ?, ?, ?)",
            ("u/s", "run-a", "a.png", "2025-01-01"),
        )
    return db_path


def _schema_shape(db_path):
    with sqlite3.connect(db_path) as conn:
        tables = [
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        ]
        shape = {}
        for table in tables:
            columns = sorted(
                tuple(row[1:]) for row in conn.execute(f"PRAGMA table_info({table})")
            )
            indexes = sorted(
                (
                    row[1],
                    row[2],
                    row[4],
                    tuple(
                        info[2]
                        for info in conn.execute(f"PRAGMA index_info('{row[1]}')")
                    ),
                )
                for row in conn.execute(f"PRAGMA index_list({table})")
            )
            shape[table] = (columns, indexes)
        return shape


def test_trackio_0_21_database_migrates_to_current_schema(temp_dir):
    legacy_path = _write_trackio_0_21_project("legacy")
    SQLiteStorage.init_db("legacy")
    fresh_path = SQLiteStorage.init_db("fresh")

    assert _user_version(legacy_path) == trackio.sqlite_storage.SCHEMA_VERSION
    assert _schema_shape(legacy_path) == _schema_shape(fresh_path)


def test_trackio_0_21_runs_get_one_id_shared_across_tables(temp_dir):
    db_path = _write_trackio_0_21_project("legacy")
    SQLiteStorage.init_db("legacy")

    runs = SQLiteStorage.get_run_records("legacy")
    ids = {run["name"]: run["id"] for run in runs}
    assert sorted(ids) == ["run-a", "run-b"]
    assert len(set(ids.values())) == 2
    with sqlite3.connect(db_path) as conn:
        for table in ("metrics", "configs", "alerts", "pending_uploads"):
            pairs = set(conn.execute(f"SELECT run_name, run_id FROM {table}"))
            assert pairs <= set(ids.items()), table

    assert [log["loss"] for log in SQLiteStorage.get_logs("legacy", "run-a")] == [
        1.0,
        0.5,
    ]
    assert [a["title"] for a in SQLiteStorage.get_alerts("legacy")] == ["plateau"]
    configs = SQLiteStorage.get_all_run_configs("legacy")
    assert configs[ids["run-b"]]["lr"] == 0.1


def test_query_project_reads_but_cannot_set_schema_version(temp_dir):
    SQLiteStorage.init_db("proj")
    result = SQLiteStorage.query_project("proj", "PRAGMA user_version")
    assert result["rows"] == [{"user_version": trackio.sqlite_storage.SCHEMA_VERSION}]
    with pytest.raises(Exception):
        SQLiteStorage.query_project("proj", "PRAGMA user_version = 99")
    assert (
        _user_version(SQLiteStorage.get_project_db_path("proj"))
        == trackio.sqlite_storage.SCHEMA_VERSION
    )


def test_log_and_get_metrics(temp_dir):
    metrics = {"acc": 0.9}
    SQLiteStorage.log(project="proj1", run="run1", metrics=metrics)
    results = SQLiteStorage.get_logs(project="proj1", run="run1")
    assert len(results) == 1
    assert results[0]["acc"] == 0.9
    assert results[0]["step"] == 0
    assert "timestamp" in results[0]


def test_get_logs_scalar_only_excludes_heavy_values(temp_dir):
    metrics = {
        "acc": 0.9,
        "count": 3,
        "note": "not plotted",
        "table": {
            "_type": "trackio.table",
            "_value": [{"prompt": "x" * 10_000}],
        },
    }
    SQLiteStorage.log(project="proj1", run="run1", metrics=metrics)

    results = SQLiteStorage.get_logs(project="proj1", run="run1", scalar_only=True)

    assert results == [
        {
            "acc": 0.9,
            "count": 3,
            "timestamp": results[0]["timestamp"],
            "step": 0,
        }
    ]


def test_subsample_metric_rows_preserves_sparse_metrics(temp_dir):
    metrics = []
    steps = []
    for step in range(800):
        for metric_index in range(9):
            metrics.append({f"dense/metric_{metric_index}": 0.0})
            steps.append(step)
        if step % 10 == 0:
            metrics.append({"sparse/value": float(step)})
            steps.append(step)

    SQLiteStorage.bulk_log("proj1", "run1", metrics, steps=steps)

    logs = SQLiteStorage.get_logs("proj1", "run1", max_points=3000)
    sparse_steps = [row["step"] for row in logs if "sparse/value" in row]

    assert len(logs) <= 3000
    assert sparse_steps == list(range(0, 800, 10))


def test_subsample_metric_rows_is_stable_as_rows_are_appended(temp_dir):
    previous_metric_steps = None
    for step_count in range(800, 805):
        metrics = []
        steps = []
        for step in range(step_count):
            for metric_index in range(9):
                metrics.append({f"dense/metric_{metric_index}": 0.0})
                steps.append(step)
            if step % 10 == 0:
                metrics.append({"sparse/value": float(step)})
                steps.append(step)

        project = f"proj-{step_count}"
        SQLiteStorage.bulk_log(project, "run1", metrics, steps=steps)
        logs = SQLiteStorage.get_logs(project, "run1", max_points=3000)
        metric_steps = {
            metric: {row["step"] for row in logs if metric in row}
            for metric in [
                *(f"dense/metric_{index}" for index in range(9)),
                "sparse/value",
            ]
        }

        assert len(logs) <= 3000
        if previous_metric_steps is not None:
            for metric, current_steps in metric_steps.items():
                previous_steps = previous_metric_steps[metric]
                assert previous_steps - current_steps <= {max(previous_steps)}
        previous_metric_steps = metric_steps


def test_scalar_only_rows_do_not_spend_sampling_budget(temp_dir):
    metrics = [
        {
            "table": {
                "_type": "trackio.table",
                "_value": [{"value": index}],
            }
        }
        for index in range(100)
    ]
    metrics.extend({"loss": float(index)} for index in range(10))
    SQLiteStorage.bulk_log("proj1", "run1", metrics)

    logs = SQLiteStorage.get_logs("proj1", "run1", max_points=10, scalar_only=True)

    assert len(logs) == 10
    assert [row["loss"] for row in logs] == [float(index) for index in range(10)]


def test_metric_group_budgets_scale_with_group_size():
    budgets = SQLiteStorage._allocate_metric_group_budgets([100_000, 50, 50, 50], 3000)

    assert sum(budgets) <= 3000
    assert all(budget > 0 for budget in budgets)
    assert budgets[0] > sum(budgets[1:])


def test_metric_group_budgets_keep_every_group_when_budget_allows():
    budgets = SQLiteStorage._allocate_metric_group_budgets([500_000] + [5] * 999, 3000)

    assert sum(budgets) <= 3000
    assert all(budget > 0 for budget in budgets)


def test_dense_metric_survives_many_distinct_signatures(temp_dir):
    metrics = [{"train/loss": float(step)} for step in range(20_000)]
    steps = list(range(20_000))
    metrics.extend({f"eval/sample_{index}/score": 1.0} for index in range(4000))
    steps.extend(range(4000))

    SQLiteStorage.bulk_log("proj1", "run1", metrics, steps=steps)

    logs = SQLiteStorage.get_logs("proj1", "run1", max_points=3000)

    assert len(logs) <= 3000
    assert sum(1 for row in logs if "train/loss" in row) > 1000


def test_spaces_logs_cache_invalidated_by_writes_without_mtime_change(
    temp_dir, monkeypatch
):
    monkeypatch.setattr(trackio.sqlite_storage, "on_spaces", lambda: True)
    monkeypatch.setenv("TRACKIO_DISABLE_LOGS_CACHE", "0")
    project, run_id = "cache-proj", "run-1"
    runs = [{"run": "run", "run_id": run_id}]

    def logged_values():
        single = SQLiteStorage.get_logs(
            project, run_id=run_id, max_points=3000, scalar_only=True
        )
        batch = SQLiteStorage.get_logs_batch(
            project, runs, max_points=3000, scalar_only=True
        )[0]["logs"]
        system = SQLiteStorage.get_system_logs(project, run_id=run_id)
        system_batch = SQLiteStorage.get_system_logs_batch(project, runs)[0]["logs"]
        return (
            [row["step"] for row in single],
            [row["step"] for row in batch],
            [row["gpu"] for row in system],
            [row["gpu"] for row in system_batch],
        )

    try:
        SQLiteStorage.bulk_log(
            project, "run", [{"reward": 0.1}], steps=[0], run_id=run_id
        )
        SQLiteStorage.bulk_log_system(project, "run", [{"gpu": 1}], run_id=run_id)
        db_path = SQLiteStorage.get_project_db_path(project)
        stat = db_path.stat()
        assert logged_values() == ([0], [0], [1], [1])

        SQLiteStorage.bulk_log(
            project, "run", [{"reward": 0.2}], steps=[1], run_id=run_id
        )
        SQLiteStorage.bulk_log_system(project, "run", [{"gpu": 2}], run_id=run_id)
        os.utime(db_path, ns=(stat.st_atime_ns, stat.st_mtime_ns))

        assert logged_values() == ([0, 1], [0, 1], [1, 2], [1, 2])
    finally:
        trackio.sqlite_storage._close_all_persistent_connections()


def test_get_projects_and_runs(temp_dir):
    SQLiteStorage.log(project="proj1", run="run1", metrics={"a": 1})
    SQLiteStorage.log(project="proj2", run="run2", metrics={"b": 2})
    projects = set(SQLiteStorage.get_projects())
    assert {"proj1", "proj2"}.issubset(projects)
    runs = set(SQLiteStorage.get_runs("proj1"))
    assert "run1" in runs


def test_storage_connection_context_closes_connection(temp_dir):
    db_path = SQLiteStorage.init_db("proj1")
    with SQLiteStorage._get_connection(db_path) as conn:
        conn.execute("SELECT 1").fetchone()
    # Confirming that Trackio's _get_connection() closes the connection on exiting the context manager.
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        conn.execute("SELECT 1")


def test_delete_run(temp_dir):
    project = "test_project"
    run_name = "test_run"
    config = {"param1": "value1", "_Created": "2023-01-01T00:00:00"}
    metrics = [{"accuracy": 0.95, "loss": 0.1}]
    SQLiteStorage.bulk_log(project, run_name, metrics, config=config)

    assert SQLiteStorage.get_run_config(project, run_name) is not None
    assert len(SQLiteStorage.get_logs(project, run_name)) > 0

    SQLiteStorage.delete_run(project, run_name)
    assert SQLiteStorage.get_run_config(project, run_name) is None
    assert len(SQLiteStorage.get_logs(project, run_name)) == 0


def test_import_export(temp_dir):
    db_path_1 = SQLiteStorage.init_db("proj1")
    db_path_2 = SQLiteStorage.init_db("proj2")

    SQLiteStorage.log(project="proj1", run="run1", metrics={"a": 1})
    SQLiteStorage.log(project="proj2", run="run2", metrics={"b": 2})
    SQLiteStorage._dataset_import_attempted = True
    SQLiteStorage.export_to_parquet()

    metrics_before = {}
    for proj in SQLiteStorage.get_projects():
        if proj not in metrics_before:
            metrics_before[proj] = {}
        for run in SQLiteStorage.get_runs(proj):
            metrics_before[proj][run] = SQLiteStorage.get_logs(proj, run)
    os.unlink(db_path_1)
    os.unlink(db_path_2)

    SQLiteStorage.import_from_parquet()
    metrics_after = {}
    for proj in SQLiteStorage.get_projects():
        if proj not in metrics_after:
            metrics_after[proj] = {}
        for run in SQLiteStorage.get_runs(proj):
            metrics_after[proj][run] = SQLiteStorage.get_logs(proj, run)

    assert metrics_before == metrics_after


def _worker_using_sqlite_storage(
    project, worker_id, duration_seconds=2, sync_start_time=None, temp_dir=None
):
    """
    Worker that uses SQLiteStorage methods for database access.
    This will be protected by ProcessLock when available.
    """
    if temp_dir:
        os.environ["TRACKIO_DIR"] = temp_dir
        from pathlib import Path

        import trackio.sqlite_storage
        import trackio.utils

        trackio.utils.TRACKIO_DIR = Path(temp_dir)
        trackio.sqlite_storage.TRACKIO_DIR = Path(temp_dir)

    if sync_start_time:
        while time.time() < sync_start_time:
            time.sleep(0.001)

    run_name = f"worker_{worker_id}"
    db_locked_errors = 0

    start_time = time.time()
    while time.time() - start_time < duration_seconds:
        try:
            for _ in range(4):
                batch_size = random.randint(3, 8)
                metrics_list = [
                    {"batch": True, "worker": worker_id, "item": i}
                    for i in range(batch_size)
                ]
                SQLiteStorage.bulk_log(project, run_name, metrics_list)

        except sqlite3.OperationalError as e:
            error_msg = str(e).lower()
            if "database is locked" in error_msg or "database is busy" in error_msg:
                db_locked_errors += 1
                time.sleep(random.uniform(0.0001, 0.001))
        except Exception:
            pass

    return db_locked_errors


@pytest.mark.skipif(
    platform.system() == "Windows",
    reason="Windows multiprocessing has different behavior",
)
def test_concurrent_database_access_without_errors():
    """
    Test that concurrent database access doesn't produce 'database is locked' errors.
    """
    with tempfile.TemporaryDirectory() as temp_dir:
        os.environ["TRACKIO_DIR"] = str(temp_dir)
        trackio.utils.TRACKIO_DIR = Path(temp_dir)
        trackio.sqlite_storage.TRACKIO_DIR = Path(temp_dir)

        project = "concurrent_test"

        num_processes = 8
        duration = 2

        sync_start_time = time.time() + 0.5

        with multiprocessing.Pool(processes=num_processes) as pool:
            results = [
                pool.apply_async(
                    _worker_using_sqlite_storage,
                    (project, i, duration, sync_start_time, temp_dir),
                )
                for i in range(num_processes)
            ]

            total_db_locked_errors = 0

            for result in results:
                db_locked = result.get(timeout=duration + 10)
                total_db_locked_errors += db_locked

        print(f"Database locked errors: {total_db_locked_errors}")

        assert total_db_locked_errors == 0, (
            f"Got {total_db_locked_errors} 'database is locked' errors - ProcessLock fix failed"
        )

        runs = SQLiteStorage.get_runs(project)
        assert len(runs) > 0, "Should have created some runs"
        total_logs = 0
        for run in runs:
            logs = SQLiteStorage.get_logs(project, run)
            total_logs += len(logs)

        assert total_logs > 0, "Should have created some log entries"


def test_config_storage_in_database(temp_dir):
    config = {
        "epochs": 10,
        "_Username": "testuser",
        "_Created": "2024-01-01T00:00:00+00:00",
    }

    SQLiteStorage.bulk_log(
        project="test_project",
        run="test_run",
        metrics_list=[{"loss": 0.5}],
        config=config,
    )

    stored_config = SQLiteStorage.get_run_config("test_project", "test_run")
    assert stored_config["epochs"] == 10
    assert stored_config["_Username"] == "testuser"
    assert stored_config["_Created"] == "2024-01-01T00:00:00+00:00"


def test_old_database_without_configs_table(temp_dir):
    # To make sure that we can continue to work with projects created with older versions of Trackio.
    db_path = SQLiteStorage.get_project_db_path("test")
    db_path.parent.mkdir(parents=True, exist_ok=True)

    with sqlite3.connect(db_path) as conn:
        conn.execute("""
            CREATE TABLE metrics (
                id INTEGER PRIMARY KEY,
                timestamp TEXT,
                run_name TEXT,
                step INTEGER,
                metrics TEXT
            )
        """)
        conn.execute(
            "INSERT INTO metrics (timestamp, run_name, step, metrics) VALUES (?, ?, ?, ?)",
            ("2024-01-01", "test_run", 0, orjson.dumps({"loss": 0.5})),
        )

    config = SQLiteStorage.get_run_config("test", "test_run")
    assert config is None

    all_configs = SQLiteStorage.get_all_run_configs("test")
    assert all_configs == {}


def test_get_runs_returns_chronological_order(temp_dir):
    db_path = SQLiteStorage.get_project_db_path("proj")
    db_path.parent.mkdir(parents=True, exist_ok=True)

    with sqlite3.connect(db_path) as conn:
        conn.execute("""
            CREATE TABLE metrics (
                id INTEGER PRIMARY KEY,
                timestamp TEXT,
                run_name TEXT,
                step INTEGER,
                metrics TEXT
            )
        """)
        conn.execute(
            "INSERT INTO metrics (timestamp, run_name, step, metrics) VALUES (?, ?, ?, ?)",
            ("2024-01-01", "run-z", 0, orjson.dumps({"loss": 0.5})),
        )
        conn.execute(
            "INSERT INTO metrics (timestamp, run_name, step, metrics) VALUES (?, ?, ?, ?)",
            ("2024-01-02", "run-a", 0, orjson.dumps({"loss": 0.5})),
        )
        conn.execute(
            "INSERT INTO metrics (timestamp, run_name, step, metrics) VALUES (?, ?, ?, ?)",
            ("2024-01-03", "run-m", 0, orjson.dumps({"loss": 0.5})),
        )

    runs = SQLiteStorage.get_runs("proj")
    assert runs == ["run-z", "run-a", "run-m"]


def test_get_metric_values_respects_run_id_and_name_resolves_latest_run(temp_dir):
    project = "proj_metric_values"
    run_name = "dup-run"

    SQLiteStorage.bulk_log(
        project,
        run_name,
        [{"loss": 1.0}],
        run_id="run-id-1",
        timestamps=["2024-01-01T00:00:00+00:00"],
    )
    SQLiteStorage.bulk_log(
        project,
        run_name,
        [{"loss": 2.0}],
        run_id="run-id-2",
        timestamps=["2024-01-02T00:00:00+00:00"],
    )

    latest_by_name = SQLiteStorage.get_metric_values(project, run_name, "loss")
    first_by_id = SQLiteStorage.get_metric_values(
        project, run_name, "loss", run_id="run-id-1"
    )
    second_by_id = SQLiteStorage.get_metric_values(
        project, run_name, "loss", run_id="run-id-2"
    )

    assert [row["value"] for row in latest_by_name] == [2.0]
    assert [row["value"] for row in first_by_id] == [1.0]
    assert [row["value"] for row in second_by_id] == [2.0]


def test_rename_run(temp_dir):
    project = "test_project"
    old_name = "old_run"
    new_name = "new_run"

    config = {"param1": "value1", "_Created": "2023-01-01T00:00:00"}
    metrics = [{"accuracy": 0.95, "loss": 0.1}]
    SQLiteStorage.bulk_log(project, old_name, metrics, config=config)

    assert SQLiteStorage.get_run_config(project, old_name) is not None
    assert len(SQLiteStorage.get_logs(project, old_name)) > 0

    SQLiteStorage.rename_run(project, old_name, new_name)

    assert SQLiteStorage.get_run_config(project, old_name) is None
    assert len(SQLiteStorage.get_logs(project, old_name)) == 0

    assert SQLiteStorage.get_run_config(project, new_name) is not None
    assert len(SQLiteStorage.get_logs(project, new_name)) > 0

    new_logs = SQLiteStorage.get_logs(project, new_name)
    assert new_logs[0]["accuracy"] == 0.95
    assert new_logs[0]["loss"] == 0.1


def test_rename_run_allows_duplicate_name_in_new_schema(temp_dir):
    project = "test_project"
    run1 = "run1"
    run2 = "run2"

    SQLiteStorage.bulk_log(project, run1, [{"a": 1}])
    SQLiteStorage.bulk_log(project, run2, [{"b": 2}])

    SQLiteStorage.rename_run(project, run1, run2)

    records = SQLiteStorage.get_run_records(project)
    duplicate_names = [record for record in records if record["name"] == run2]
    assert len(duplicate_names) == 2


def test_rename_run_with_media(temp_dir):
    from trackio.utils import MEDIA_DIR

    project = "test_project"
    old_name = "old_run"
    new_name = "new_run"

    media_dir = MEDIA_DIR / project / old_name
    media_dir.mkdir(parents=True, exist_ok=True)
    test_file = media_dir / "test.txt"
    test_file.write_text("test content")

    metrics = [
        {
            "image": {
                "_type": "trackio.image",
                "file_path": f"{project}/{old_name}/test.txt",
                "caption": "test",
            }
        }
    ]
    SQLiteStorage.bulk_log(project, old_name, metrics)

    SQLiteStorage.rename_run(project, old_name, new_name)

    new_media_dir = MEDIA_DIR / project / new_name
    assert new_media_dir.exists()
    assert (new_media_dir / "test.txt").exists()

    old_media_dir = MEDIA_DIR / project / old_name
    assert not old_media_dir.exists()

    new_logs = SQLiteStorage.get_logs(project, new_name)
    assert len(new_logs) > 0
    assert "image" in new_logs[0]
    assert new_logs[0]["image"]["file_path"].startswith(f"{project}/{new_name}/")


def test_rename_run_nonexistent(temp_dir):
    project = "test_project"
    old_name = "nonexistent_run"
    new_name = "new_run"

    with pytest.raises(ValueError, match="does not exist"):
        SQLiteStorage.rename_run(project, old_name, new_name)


def test_rename_run_empty_name(temp_dir):
    project = "test_project"
    old_name = "old_run"

    SQLiteStorage.bulk_log(project, old_name, [{"a": 1}])

    with pytest.raises(ValueError, match="cannot be empty"):
        SQLiteStorage.rename_run(project, old_name, "")

    with pytest.raises(ValueError, match="cannot be empty"):
        SQLiteStorage.rename_run(project, old_name, "   ")

    assert len(SQLiteStorage.get_logs(project, old_name)) > 0


def test_rename_run_with_system_metrics(temp_dir):
    project = "test_project"
    old_name = "old_run"
    new_name = "new_run"

    metrics = [{"accuracy": 0.95}]
    SQLiteStorage.bulk_log(project, old_name, metrics)

    system_metrics = [{"gpu_usage": 80.5}]
    SQLiteStorage.bulk_log_system(project, old_name, system_metrics)

    SQLiteStorage.rename_run(project, old_name, new_name)

    assert len(SQLiteStorage.get_logs(project, new_name)) > 0
    assert len(SQLiteStorage.get_system_logs(project, new_name)) > 0
    assert len(SQLiteStorage.get_system_logs(project, old_name)) == 0

    new_system_logs = SQLiteStorage.get_system_logs(project, new_name)
    assert new_system_logs[0]["gpu_usage"] == 80.5


def test_bucket_upload_paths_match_mount_layout(temp_dir):
    project = "proj_bucket"
    SQLiteStorage.log(project=project, run="run1", metrics={"loss": 0.5})

    media_dir = Path(temp_dir) / "media" / project
    media_dir.mkdir(parents=True)
    (media_dir / "img.png").write_bytes(b"fake")

    db_path = SQLiteStorage.get_project_db_path(project)
    files_to_add = [(str(db_path), f"trackio/{db_path.name}")]
    for media_file in media_dir.rglob("*"):
        if media_file.is_file():
            rel = media_file.relative_to(Path(temp_dir))
            files_to_add.append((str(media_file), f"trackio/{rel}"))

    mount_point = Path("/data")
    trackio_dir = mount_point / "trackio"
    for local_path, remote_path in files_to_add:
        mounted = mount_point / remote_path
        assert str(mounted).startswith(str(trackio_dir)), (
            f"Bucket path {remote_path!r} would mount at {mounted}, "
            f"outside TRACKIO_DIR={trackio_dir}"
        )
        assert Path(local_path).exists()


def test_query_project_allows_select(temp_dir):
    SQLiteStorage.log(project="qproj", run="r1", metrics={"acc": 0.9})
    result = SQLiteStorage.query_project("qproj", "SELECT run_name FROM metrics")
    assert result["project"] == "qproj"
    assert result["columns"] == ["run_name"]
    assert result["row_count"] == 1
    assert result["rows"][0]["run_name"] == "r1"


def test_query_project_allows_with_and_safe_pragma(temp_dir):
    SQLiteStorage.log(project="qproj", run="r1", metrics={"acc": 0.9})
    cte = SQLiteStorage.query_project(
        "qproj", "WITH t AS (SELECT 1 AS x) SELECT x FROM t"
    )
    assert cte["rows"] == [{"x": 1}]
    pragma = SQLiteStorage.query_project("qproj", "PRAGMA table_info(metrics)")
    assert pragma["row_count"] > 0


def test_query_project_denies_writes(temp_dir):
    SQLiteStorage.log(project="qproj", run="r1", metrics={"acc": 0.9})
    for bad in [
        "INSERT INTO metrics (project_name, run_name, step, metrics, timestamp) VALUES ('x','y',0,'{}','t')",
        "UPDATE metrics SET run_name='x'",
        "DELETE FROM metrics",
        "DROP TABLE metrics",
        "PRAGMA journal_mode = DELETE",
    ]:
        with pytest.raises(ValueError):
            SQLiteStorage.query_project("qproj", bad)


def test_query_project_row_limit(temp_dir):
    for i in range(5):
        SQLiteStorage.log(project="qproj", run=f"r{i}", metrics={"a": i})
    with pytest.raises(ValueError, match="more than"):
        SQLiteStorage.query_project("qproj", "SELECT * FROM metrics", max_rows=2)


def test_query_project_normalizes_bytes(temp_dir):
    SQLiteStorage.log(project="qproj", run="r1", metrics={"a": 1})
    result = SQLiteStorage.query_project("qproj", "SELECT x'80FF8081' AS b")
    assert result["rows"][0]["b"] == "80ff8081"


def test_query_project_decodes_utf8_blobs(temp_dir):
    """JSON columns are stored as UTF-8 blobs and must come back readable."""
    SQLiteStorage.bulk_log(
        project="qproj",
        run="r1",
        metrics_list=[{"a": 1}],
        config={"lr": 0.01, "_Group": "sweep-1"},
    )
    result = SQLiteStorage.query_project(
        "qproj", "SELECT config FROM configs WHERE run_name = 'r1'"
    )
    config = result["rows"][0]["config"]
    assert isinstance(config, str)
    parsed = orjson.loads(config)
    assert parsed["lr"] == 0.01
    assert parsed["_Group"] == "sweep-1"


def test_query_project_missing_project(temp_dir):
    with pytest.raises(FileNotFoundError):
        SQLiteStorage.query_project("nonexistent", "SELECT 1")


def test_get_metric_values_max_points_keeps_ends_within_range(temp_dir):
    project = "proj_metric_values_max_points"
    SQLiteStorage.bulk_log(
        project,
        "run",
        [{"loss": float(i)} for i in range(1000)],
        steps=list(range(1000)),
    )

    rows = SQLiteStorage.get_metric_values(
        project, "run", "loss", around_step=500, window=100, max_points=11
    )

    assert len(rows) == 11
    assert rows[0]["step"] == 400
    assert rows[-1]["step"] == 600
    assert [row["step"] for row in rows] == sorted(row["step"] for row in rows)
    assert (
        len(SQLiteStorage.get_metric_values(project, "run", "loss", max_points=None))
        == 1000
    )


@pytest.mark.parametrize("use_index", [True, False])
def test_run_records_preserve_metric_only_runs_and_first_timestamps(
    temp_dir, use_index
):
    db_path = SQLiteStorage.init_db("records")
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO metrics (run_id, run_name, timestamp, step, metrics) "
            "VALUES (?, ?, ?, ?, '{}')",
            [
                ("b", "same name", "2026-01-03", 0),
                ("a", "same name", "2026-01-02", 0),
                ("a", "same name", "2026-01-01", 1),
                ("a", "other name", "2026-01-04", 2),
            ],
        )
        if not use_index:
            conn.execute("DROP INDEX idx_metrics_run_record")
    assert SQLiteStorage.get_run_records("records") == [
        {"id": "a", "name": "same name", "created_at": "2026-01-01"},
        {"id": "b", "name": "same name", "created_at": "2026-01-03"},
        {"id": "a", "name": "other name", "created_at": "2026-01-04"},
    ]


def test_run_records_query_work_does_not_grow_with_metric_count(temp_dir, monkeypatch):
    from contextlib import contextmanager

    db_path = SQLiteStorage.init_db("records")
    assert SQLiteStorage.get_run_records("records") == []
    original_connection = SQLiteStorage._get_connection
    instructions = 0

    def progress():
        nonlocal instructions
        instructions += 1
        return 0

    @contextmanager
    def measured_connection(*args, **kwargs):
        with original_connection(*args, **kwargs) as conn:
            conn.set_progress_handler(progress, 1)
            try:
                yield conn
            finally:
                conn.set_progress_handler(None, 0)

    monkeypatch.setattr(SQLiteStorage, "_get_connection", measured_connection)

    def add_metrics(start, stop):
        with sqlite3.connect(db_path) as conn:
            conn.executemany(
                "INSERT INTO metrics (run_id, run_name, timestamp, step, metrics) "
                "VALUES ('run-id', 'no-config', '2026-01-01', ?, '{}')",
                ((step,) for step in range(start, stop)),
            )

    add_metrics(0, 100)
    expected = SQLiteStorage.get_run_records("records")
    small_query_work = instructions
    add_metrics(100, 20000)
    instructions = 0
    assert SQLiteStorage.get_run_records("records") == expected
    # Count SQLite VM instructions rather than using a noisy wall-clock budget.
    assert instructions < small_query_work * 3


def _run_in_thread(target, timeout):
    results = {}

    def call():
        results["value"] = target()

    worker = threading.Thread(target=call, daemon=True)
    worker.start()
    worker.join(timeout=timeout)
    assert not worker.is_alive(), "move_run deadlocked"
    return results["value"]


@pytest.mark.parametrize("new_project", ["src", "s.r.c"])
def test_move_run_into_same_project_is_noop_on_spaces(
    temp_dir, monkeypatch, new_project
):
    monkeypatch.setenv("SYSTEM", "spaces")
    try:
        SQLiteStorage.bulk_log("src", "r1", [{"x": 1}], steps=[0], run_id="id1")

        moved = _run_in_thread(
            lambda: SQLiteStorage.move_run("src", "r1", new_project, run_id="id1"),
            timeout=5,
        )

        assert moved is False
        assert SQLiteStorage.get_runs("src") == ["r1"]
        assert len(SQLiteStorage.get_logs("src", "r1", run_id="id1")) == 1
    finally:
        trackio.sqlite_storage._close_all_persistent_connections()


def test_crossed_move_runs_do_not_deadlock_on_spaces(temp_dir, monkeypatch):
    monkeypatch.setenv("SYSTEM", "spaces")
    original = SQLiteStorage._get_process_lock
    barrier = threading.Barrier(2)
    held = threading.local()

    @contextmanager
    def rendezvous_before_nested_lock(project):
        depth = getattr(held, "depth", 0)
        if depth:
            try:
                barrier.wait(timeout=2)
            except threading.BrokenBarrierError:
                pass
        with original(project):
            held.depth = depth + 1
            try:
                yield
            finally:
                held.depth = depth

    try:
        SQLiteStorage.bulk_log("a", "from-a", [{"x": 1}], steps=[0], run_id="id-a")
        SQLiteStorage.bulk_log("b", "from-b", [{"x": 2}], steps=[0], run_id="id-b")
        monkeypatch.setattr(
            SQLiteStorage,
            "_get_process_lock",
            staticmethod(rendezvous_before_nested_lock),
        )

        results = {}
        movers = [
            threading.Thread(
                target=lambda: results.__setitem__(
                    "a", SQLiteStorage.move_run("a", "from-a", "b", run_id="id-a")
                ),
                daemon=True,
            ),
            threading.Thread(
                target=lambda: results.__setitem__(
                    "b", SQLiteStorage.move_run("b", "from-b", "a", run_id="id-b")
                ),
                daemon=True,
            ),
        ]
        for mover in movers:
            mover.start()
        for mover in movers:
            mover.join(timeout=15)
        assert not any(mover.is_alive() for mover in movers), "move_run deadlocked"
        assert results == {"a": True, "b": True}
        assert SQLiteStorage.get_runs("a") == ["from-b"]
        assert SQLiteStorage.get_runs("b") == ["from-a"]
    finally:
        trackio.sqlite_storage._close_all_persistent_connections()


def _log_timed_steps(project):
    SQLiteStorage.bulk_log(
        project,
        "run",
        [{"loss": float(i), "acc": float(i) / 10} for i in range(12)],
        steps=list(range(12)),
        timestamps=[
            f"2025-06-01T12:{i * 10 // 60:02d}:{i * 10 % 60:02d}.250000+00:00"
            for i in range(12)
        ],
    )


@pytest.mark.parametrize(
    "at_time",
    [
        "2025-06-01T12:01:00",
        "2025-06-01T14:01:00+02:00",
    ],
)
def test_get_metric_values_at_time_window(temp_dir, at_time):
    project = "proj_metric_values_at_time"
    _log_timed_steps(project)

    rows = SQLiteStorage.get_metric_values(
        project, "run", "loss", at_time=at_time, window=20
    )

    assert [row["step"] for row in rows] == [4, 5, 6, 7]


def test_at_time_window_keeps_rows_exactly_at_the_edges(temp_dir):
    project = "proj_at_time_edges"
    SQLiteStorage.bulk_log(
        project,
        "run",
        [{"loss": float(i)} for i in range(5)],
        steps=list(range(5)),
        timestamps=[f"2025-06-01T23:59:{58 + i:02d}+00:00" for i in range(2)]
        + [f"2025-06-02T00:00:{i:02d}+00:00" for i in range(3)],
    )

    rows = SQLiteStorage.get_metric_values(
        project, "run", "loss", at_time="2025-06-02T00:00:00Z", window=1
    )
    snapshot = SQLiteStorage.get_snapshot(
        project, "run", at_time="2025-06-02T02:00:00+02:00", window=1
    )

    assert [row["step"] for row in rows] == [1, 2, 3]
    assert [entry["step"] for entry in snapshot["loss"]] == [1, 2, 3]


def test_import_from_parquet_omits_sparse_nulls_and_preserves_falsy_and_nested_values(
    temp_dir, monkeypatch
):
    project = "proj_sparse_roundtrip"
    audio_with_caption = {
        "_type": "trackio.audio",
        "file_path": "proj_sparse_roundtrip/run_a/0/a.wav",
        "caption": "clip a",
    }
    audio_without_caption = {
        "_type": "trackio.audio",
        "file_path": "proj_sparse_roundtrip/run_b/0/b.wav",
        "caption": None,
    }

    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [
            {
                "train/loss": 0.5,
                "zero_int": 0,
                "zero_float": 0.0,
                "flag_false": False,
                "empty_str": "",
                "empty_list": [],
                "nan_val": float("nan"),
                "pos_inf": float("inf"),
                "neg_inf": float("-inf"),
                "audio/clip_a": audio_with_caption,
            },
            {"train/loss": 0.25},
        ],
        steps=[0, 1],
        config={"dropout": 0.0, "use_ema": False, "tag": "", "lr": 1e-3},
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log(
        project,
        "run_b",
        [
            {"eval/loss": 0.1, "audio/clip_b": audio_without_caption},
        ],
        steps=[0],
        config={"warmup_steps": 100, "lr": 3e-4},
        run_id="rid_b",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_a",
        [{"gpu/0/util": 0.0, "gpu/0/temp": 65.0}],
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_b",
        [{"cpu/0/util": 12.5}],
        run_id="rid_b",
    )

    metrics_a_before = SQLiteStorage.get_all_metrics_for_run(project, run="run_a")
    metrics_b_before = SQLiteStorage.get_all_metrics_for_run(project, run="run_b")
    eval_loss_a_before = SQLiteStorage.get_metric_values(project, "run_a", "eval/loss")
    eval_loss_b_before = SQLiteStorage.get_metric_values(project, "run_b", "eval/loss")
    train_loss_a_before = SQLiteStorage.get_metric_values(
        project, "run_a", "train/loss"
    )
    sys_metrics_a_before = SQLiteStorage.get_all_system_metrics_for_run(
        project, run="run_a"
    )
    sys_metrics_b_before = SQLiteStorage.get_all_system_metrics_for_run(
        project, run="run_b"
    )
    configs_before = SQLiteStorage.get_all_run_configs(project)

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)

    SQLiteStorage.import_from_parquet()

    with sqlite3.connect(db_path) as conn:
        for table, col in [
            ("metrics", "metrics"),
            ("system_metrics", "metrics"),
            ("configs", "config"),
        ]:
            for (raw_blob,) in conn.execute(f"SELECT {col} FROM {table}"):
                parsed = orjson.loads(raw_blob)
                assert all(value is not None for value in parsed.values())

    assert SQLiteStorage.get_all_metrics_for_run(project, run="run_a") == (
        metrics_a_before
    )
    assert SQLiteStorage.get_all_metrics_for_run(project, run="run_b") == (
        metrics_b_before
    )
    assert SQLiteStorage.get_metric_values(project, "run_a", "eval/loss") == (
        eval_loss_a_before
    )
    assert SQLiteStorage.get_metric_values(project, "run_b", "eval/loss") == (
        eval_loss_b_before
    )
    assert SQLiteStorage.get_metric_values(project, "run_a", "train/loss") == (
        train_loss_a_before
    )
    assert SQLiteStorage.get_all_system_metrics_for_run(project, run="run_a") == (
        sys_metrics_a_before
    )
    assert SQLiteStorage.get_all_system_metrics_for_run(project, run="run_b") == (
        sys_metrics_b_before
    )
    assert SQLiteStorage.get_all_run_configs(project) == configs_before

    logs_a = SQLiteStorage.get_logs(project, run="run_a")
    assert len(logs_a) == 2
    step0 = logs_a[0]
    assert step0["zero_int"] == 0 and type(step0["zero_int"]) is int
    assert step0["zero_float"] == 0.0 and type(step0["zero_float"]) is float
    assert step0["flag_false"] is False
    assert step0["empty_str"] == ""
    assert step0["empty_list"] == []
    assert math.isnan(step0["nan_val"])
    assert step0["pos_inf"] == float("inf")
    assert step0["neg_inf"] == float("-inf")
    assert step0["audio/clip_a"] == audio_with_caption
    assert "audio/clip_b" not in step0
    assert "eval/loss" not in step0

    step1 = logs_a[1]
    assert step1["train/loss"] == 0.25
    assert set(step1.keys()) == {"train/loss", "timestamp", "step"}

    logs_b = SQLiteStorage.get_logs(project, run="run_b")
    assert len(logs_b) == 1
    assert logs_b[0]["audio/clip_b"] == audio_without_caption
    assert "train/loss" not in logs_b[0]


def test_import_from_parquet_preserves_explicit_nulls_while_omitting_padding(
    temp_dir, monkeypatch
):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_explicit_nulls"
    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [{"loss": None}, {"loss": 0.5}],
        steps=[0, 1],
        config={"_Group": None, "schedule": None},
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log(
        project,
        "run_b",
        [{"other_metric": 1.0}],
        steps=[0],
        config={"_Group": "exp-1", "lr": 1e-3},
        run_id="rid_b",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_a",
        [{"gpu/0/temp": None}, {"gpu/0/temp": 62.0}],
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_b",
        [{"cpu/0/util": 25.0}],
        run_id="rid_b",
    )

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    static_dir = Path(temp_dir) / "static_export"
    SQLiteStorage.export_for_static_space(project, static_dir)
    for static_pq in [
        static_dir / "metrics.parquet",
        static_dir / "aux" / "system_metrics.parquet",
        static_dir / "aux" / "configs.parquet",
    ]:
        pf = pq.ParquetFile(static_pq)
        assert "__trackio_null_keys__" not in pf.schema_arrow.names
        metadata = pf.schema_arrow.metadata or {}
        assert b"trackio.parquet_format" not in metadata
        assert b"trackio.null_keys_column" not in metadata

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)

    SQLiteStorage.import_from_parquet()

    loss_values = SQLiteStorage.get_metric_values(project, "run_a", "loss")
    assert [(row["step"], row["value"]) for row in loss_values] == [
        (0, None),
        (1, 0.5),
    ]
    assert SQLiteStorage.get_metric_values(project, "run_a", "other_metric") == []
    assert SQLiteStorage.get_metric_values(project, "run_b", "loss") == []

    assert SQLiteStorage.get_run_config(project, "run_a") == {
        "_Group": None,
        "schedule": None,
    }
    assert SQLiteStorage.get_run_config(project, "run_b") == {
        "_Group": "exp-1",
        "lr": 1e-3,
    }

    sys_a = SQLiteStorage.get_system_logs(project, "run_a")
    assert len(sys_a) == 2
    assert sys_a[0]["gpu/0/temp"] is None
    assert "cpu/0/util" not in sys_a[0]
    assert sys_a[1]["gpu/0/temp"] == 62.0
    assert "cpu/0/util" not in sys_a[1]
    assert SQLiteStorage.get_all_system_metrics_for_run(project, run="run_a") == [
        "gpu/0/temp"
    ]
    assert SQLiteStorage.get_all_system_metrics_for_run(project, run="run_b") == [
        "cpu/0/util"
    ]

    legacy_project = "proj_legacy_flattened"
    legacy_parquet_path = Path(temp_dir) / f"{legacy_project}.parquet"
    table = pa.table(
        {
            "id": pa.array([1, 2], type=pa.int64()),
            "run_id": pa.array(["rid1", "rid1"], type=pa.string()),
            "timestamp": pa.array(
                ["2026-01-01T00:00:00+00:00", "2026-01-01T00:00:01+00:00"],
                type=pa.string(),
            ),
            "run_name": pa.array(["run1", "run1"], type=pa.string()),
            "step": pa.array([0, 1], type=pa.int64()),
            "loss": pa.array([0.5, 0.25], type=pa.float64()),
            "sparse_audio": pa.array(
                [None, {"_type": "trackio.audio", "caption": None}],
                type=pa.struct([("_type", pa.string()), ("caption", pa.string())]),
            ),
        }
    )
    pq.write_table(table, legacy_parquet_path)

    SQLiteStorage.import_from_parquet()

    logs = SQLiteStorage.get_logs(legacy_project, run="run1")
    assert len(logs) == 2
    assert set(logs[0].keys()) == {"loss", "timestamp", "step"}
    assert logs[1]["sparse_audio"] == {"_type": "trackio.audio", "caption": None}


def test_import_from_parquet_sparse_wide_table_stays_compact(temp_dir, monkeypatch):
    project = "proj_sparse_wide"
    metrics_list = []
    for step in range(120):
        row: dict[str, object] = {"train/loss": 1.0 / (step + 1)}
        if step < 60:
            row[f"audio/clip_{step:02d}"] = {
                "_type": "trackio.audio",
                "file_path": f"proj_sparse_wide/run_wide/{step}/clip.wav",
                "caption": f"clip {step}",
            }
        metrics_list.append(row)

    SQLiteStorage.bulk_log(
        project,
        "run_wide",
        metrics_list,
        steps=list(range(120)),
        run_id="rid_wide",
    )

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)

    SQLiteStorage.import_from_parquet()

    with sqlite3.connect(db_path) as conn:
        scalar_only_rows = conn.execute(
            "SELECT metrics FROM metrics WHERE step >= 60 ORDER BY step"
        ).fetchall()
        media_rows = conn.execute(
            "SELECT step, metrics FROM metrics WHERE step < 60 ORDER BY step"
        ).fetchall()

    assert len(scalar_only_rows) == 60
    for (raw_blob,) in scalar_only_rows:
        parsed = orjson.loads(raw_blob)
        assert list(parsed.keys()) == ["train/loss"]
        assert len(raw_blob) < 64

    assert len(media_rows) == 60
    for step, raw_blob in media_rows:
        parsed = orjson.loads(raw_blob)
        assert set(parsed.keys()) == {"train/loss", f"audio/clip_{step:02d}"}


def test_import_from_parquet_legacy_json_column_and_empty_table(temp_dir):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_legacy_json"
    parquet_path = Path(temp_dir) / f"{project}.parquet"
    table = pa.Table.from_pylist(
        [
            {
                "id": 1,
                "run_id": "rid1",
                "timestamp": "2026-01-01T00:00:00+00:00",
                "run_name": "run1",
                "step": 0,
                "metrics": '{"loss": 0.5}',
            },
            {
                "id": 2,
                "run_id": "rid1",
                "timestamp": "2026-01-01T00:00:01+00:00",
                "run_name": "run1",
                "step": 1,
                "metrics": None,
            },
        ]
    )
    pq.write_table(table, parquet_path)

    SQLiteStorage.import_from_parquet()

    logs = SQLiteStorage.get_logs(project, run="run1")
    assert len(logs) == 2
    assert logs[0]["loss"] == 0.5
    assert set(logs[1].keys()) == {"timestamp", "step"}

    empty_table = pa.table(
        {
            "id": pa.array([], type=pa.int64()),
            "run_id": pa.array([], type=pa.string()),
            "timestamp": pa.array([], type=pa.string()),
            "run_name": pa.array([], type=pa.string()),
            "step": pa.array([], type=pa.int64()),
            "loss": pa.array([], type=pa.float64()),
        }
    )
    pq.write_table(empty_table, parquet_path)

    SQLiteStorage.import_from_parquet()
    assert SQLiteStorage.get_logs(project, run="run1") == []


def test_import_from_parquet_handles_sparse_string_view_columns(temp_dir):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_string_view"
    parquet_path = Path(temp_dir) / f"{project}.parquet"
    table = pa.table(
        {
            "id": pa.array([1, 2], type=pa.int64()),
            "run_id": pa.array(["rid1", "rid1"], type=pa.string()),
            "timestamp": pa.array(
                ["2026-01-01T00:00:00+00:00", "2026-01-01T00:00:01+00:00"],
                type=pa.string(),
            ),
            "run_name": pa.array(["run1", "run1"], type=pa.string()),
            "step": pa.array([0, 1], type=pa.int64()),
            "sv_scalar": pa.array(["ok", None], type=pa.string_view()),
            "sv_list": pa.array([None, ["a", "b"]], type=pa.list_(pa.string_view())),
            "sv_struct": pa.array(
                [{"label": "hi"}, None],
                type=pa.struct([("label", pa.string_view())]),
            ),
        }
    )
    pq.write_table(table, parquet_path)

    SQLiteStorage.import_from_parquet()

    logs = SQLiteStorage.get_logs(project, run="run1")
    assert len(logs) == 2
    assert logs[0]["sv_scalar"] == "ok"
    assert logs[0]["sv_struct"] == {"label": "hi"}
    assert "sv_list" not in logs[0]
    assert logs[1]["sv_list"] == ["a", "b"]
    assert "sv_scalar" not in logs[1]
    assert "sv_struct" not in logs[1]


def test_import_from_parquet_rejects_duplicate_columns_and_preserves_existing_data(
    temp_dir,
):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_dup_cols"
    SQLiteStorage.bulk_log(
        project, "seed_run", [{"loss": 1.25}], steps=[0], run_id="seed_rid"
    )
    parquet_path = Path(temp_dir) / f"{project}.parquet"

    dup_table = pa.Table.from_arrays(
        [
            pa.array([1], type=pa.int64()),
            pa.array(["a"], type=pa.string()),
            pa.array(["b"], type=pa.string()),
            pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            pa.array(["r1"], type=pa.string()),
            pa.array([0], type=pa.int64()),
            pa.array([3.0], type=pa.float64()),
            pa.array([12.0], type=pa.float64()),
        ],
        names=[
            "id",
            "run_id",
            "run_id",
            "timestamp",
            "run_name",
            "step",
            "loss",
            "loss",
        ],
    )
    pq.write_table(dup_table, parquet_path)

    with pytest.raises(ValueError, match="Duplicate column names"):
        SQLiteStorage.import_from_parquet()

    seed_logs = SQLiteStorage.get_logs(project, run="seed_run")
    assert len(seed_logs) == 1
    assert seed_logs[0]["loss"] == 1.25

    empty_dup_table = pa.Table.from_arrays(
        [
            pa.array([], type=pa.int64()),
            pa.array([], type=pa.string()),
            pa.array([], type=pa.string()),
        ],
        names=["id", "loss", "loss"],
    )
    pq.write_table(empty_dup_table, parquet_path)

    with pytest.raises(ValueError, match="Duplicate column names"):
        SQLiteStorage.import_from_parquet()

    seed_logs_after_empty = SQLiteStorage.get_logs(project, run="seed_run")
    assert len(seed_logs_after_empty) == 1
    assert seed_logs_after_empty[0]["loss"] == 1.25

    dup_struct_table = pa.table(
        {
            "id": pa.array([1], type=pa.int64()),
            "run_id": pa.array(["r1"], type=pa.string()),
            "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            "run_name": pa.array(["run1"], type=pa.string()),
            "step": pa.array([0], type=pa.int64()),
            "metrics": pa.StructArray.from_arrays(
                [pa.array([1], type=pa.int64()), pa.array([2], type=pa.int64())],
                names=["loss", "loss"],
            ),
            "log_id": pa.array([None], type=pa.string()),
            "space_id": pa.array([None], type=pa.string()),
        }
    )
    pq.write_table(dup_struct_table, parquet_path)

    with pytest.raises(ValueError, match="Duplicate struct field names"):
        SQLiteStorage.import_from_parquet()

    seed_logs_after_dup_struct = SQLiteStorage.get_logs(project, run="seed_run")
    assert len(seed_logs_after_dup_struct) == 1
    assert seed_logs_after_dup_struct[0]["loss"] == 1.25


def test_import_parquet_json_table_multi_batch_and_rollback(temp_dir):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_multibatch"
    SQLiteStorage.bulk_log(
        project, "seed_run", [{"loss": 9.5}], steps=[0], run_id="seed_rid"
    )
    db_path = SQLiteStorage.get_project_db_path(project)
    parquet_path = Path(temp_dir) / f"{project}.parquet"

    good_table = pa.table(
        {
            "id": pa.array([1, 2, 3, 4, 5], type=pa.int64()),
            "run_id": pa.array(["r1"] * 5, type=pa.string()),
            "timestamp": pa.array(
                [f"2026-01-01T00:00:0{i}+00:00" for i in range(5)], type=pa.string()
            ),
            "run_name": pa.array(["run1"] * 5, type=pa.string()),
            "step": pa.array([0, 1, 2, 3, 4], type=pa.int64()),
            "loss": pa.array([1.0, 0.8, 0.6, 0.4, 0.2], type=pa.float64()),
            "eval_acc": pa.array([None, 0.5, None, None, 0.9], type=pa.float64()),
        }
    )
    pq.write_table(good_table, parquet_path)

    structural_cols = [
        "id",
        "run_id",
        "timestamp",
        "run_name",
        "step",
        "log_id",
        "space_id",
    ]
    columns = [
        "id",
        "run_id",
        "timestamp",
        "run_name",
        "step",
        "metrics",
        "log_id",
        "space_id",
    ]

    SQLiteStorage._import_parquet_json_table(
        parquet_path,
        db_path,
        project,
        "metrics",
        json_col="metrics",
        structural_cols=structural_cols,
        columns=columns,
        batch_size=2,
    )

    logs = SQLiteStorage.get_logs(project, run="run1")
    assert [row["step"] for row in logs] == [0, 1, 2, 3, 4]
    assert [row["loss"] for row in logs] == [1.0, 0.8, 0.6, 0.4, 0.2]
    assert [
        (row["step"], row["value"])
        for row in SQLiteStorage.get_metric_values(project, "run1", "eval_acc")
    ] == [(1, 0.5), (4, 0.9)]

    bad_table = pa.table(
        {
            "id": pa.array([1, 2, 3], type=pa.int64()),
            "run_id": pa.array(["r2", "r2", None], type=pa.string()),
            "timestamp": pa.array(
                [f"2026-01-01T00:01:0{i}+00:00" for i in range(3)], type=pa.string()
            ),
            "run_name": pa.array(["run2"] * 3, type=pa.string()),
            "step": pa.array([0, 1, 2], type=pa.int64()),
            "loss": pa.array([0.1, 0.2, 0.3], type=pa.float64()),
        }
    )
    pq.write_table(bad_table, parquet_path)

    with pytest.raises(sqlite3.IntegrityError):
        SQLiteStorage._import_parquet_json_table(
            parquet_path,
            db_path,
            project,
            "metrics",
            json_col="metrics",
            structural_cols=structural_cols,
            columns=columns,
            batch_size=2,
        )

    preserved_logs = SQLiteStorage.get_logs(project, run="run1")
    assert [row["step"] for row in preserved_logs] == [0, 1, 2, 3, 4]
    assert SQLiteStorage.get_logs(project, run="run2") == []


def test_import_from_parquet_preserves_uncheckpointed_wal_row_on_invalid_parquet(
    temp_dir, monkeypatch
):
    import pyarrow as pa
    import pyarrow.parquet as pq

    src_project = "proj_wal_src"
    SQLiteStorage.bulk_log(
        src_project, "seed_run", [{"loss": 1.0}], steps=[0], run_id="seed_rid"
    )
    src_db_path = SQLiteStorage.get_project_db_path(src_project)

    # Create a committed row that resides strictly in the uncheckpointed -wal file.
    conn_hold = sqlite3.connect(str(src_db_path))
    conn_writer = sqlite3.connect(str(src_db_path))
    try:
        conn_hold.execute("PRAGMA journal_mode = WAL")
        conn_hold.execute("SELECT COUNT(*) FROM metrics").fetchone()
        conn_writer.execute("PRAGMA wal_autocheckpoint = 0")
        conn_writer.execute(
            """
            INSERT INTO metrics (run_id, timestamp, run_name, step, metrics)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                "wal_rid",
                "2026-01-01T00:00:10+00:00",
                "wal_run",
                1,
                orjson.dumps({"loss": 2.5}),
            ),
        )
        conn_writer.commit()
        conn_writer.close()

        src_wal_path = Path(str(src_db_path) + "-wal")
        assert src_wal_path.exists() and src_wal_path.stat().st_size > 0

        # Copy db + wal into a target project with zero open connections.
        project = "proj_wal_target"
        db_path = SQLiteStorage.get_project_db_path(project)
        shutil.copy2(src_db_path, db_path)
        shutil.copy2(src_wal_path, Path(str(db_path) + "-wal"))

        # Prove the committed row is absent from the main .db file without -wal.
        db_only_path = Path(temp_dir) / "verify_db_only.db"
        shutil.copy2(src_db_path, db_only_path)
        with sqlite3.connect(str(db_only_path)) as verify_conn:
            wal_rows = verify_conn.execute(
                "SELECT step FROM metrics WHERE run_name = 'wal_run'"
            ).fetchall()
            assert wal_rows == []
    finally:
        conn_hold.close()

    parquet_path = Path(temp_dir) / f"{project}.parquet"
    dup_table = pa.Table.from_arrays(
        [
            pa.array([1], type=pa.int64()),
            pa.array(["r1"], type=pa.string()),
            pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            pa.array(["run1"], type=pa.string()),
            pa.array([0], type=pa.int64()),
            pa.array([0.5], type=pa.float64()),
            pa.array([0.6], type=pa.float64()),
        ],
        names=["id", "run_id", "timestamp", "run_name", "step", "loss", "loss"],
    )
    pq.write_table(dup_table, parquet_path)

    with pytest.raises(ValueError, match="Duplicate column names"):
        SQLiteStorage.import_from_parquet()

    # The committed WAL row must survive rejection of the invalid Parquet file.
    wal_logs = SQLiteStorage.get_logs(project, run="wal_run")
    assert len(wal_logs) == 1
    assert wal_logs[0]["step"] == 1
    assert wal_logs[0]["loss"] == 2.5

    # Also verify mid-import rollback via import_from_parquet() against a fresh
    # uncheckpointed WAL copy preserves the committed WAL row.
    rollback_project = "proj_wal_rollback"
    rollback_db_path = SQLiteStorage.get_project_db_path(rollback_project)
    shutil.copy2(src_db_path, rollback_db_path)
    # Recreate a fresh uncheckpointed WAL on rollback_db_path.
    conn_hold2 = sqlite3.connect(str(rollback_db_path))
    conn_writer2 = sqlite3.connect(str(rollback_db_path))
    try:
        conn_hold2.execute("PRAGMA journal_mode = WAL")
        conn_hold2.execute("SELECT COUNT(*) FROM metrics").fetchone()
        conn_writer2.execute("PRAGMA wal_autocheckpoint = 0")
        conn_writer2.execute(
            """
            INSERT INTO metrics (run_id, timestamp, run_name, step, metrics)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                "wal_rid_2",
                "2026-01-01T00:00:20+00:00",
                "wal_run_2",
                2,
                orjson.dumps({"loss": 3.5}),
            ),
        )
        conn_writer2.commit()
        conn_writer2.close()
        wal2_path = Path(str(rollback_db_path) + "-wal")
        assert wal2_path.exists() and wal2_path.stat().st_size > 0
        # Write a bad parquet file that fails mid-import with IntegrityError.
        rollback_parquet_path = Path(temp_dir) / f"{rollback_project}.parquet"
        bad_integrity_table = pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array([None], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["bad_run"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "loss": pa.array([0.1], type=pa.float64()),
            }
        )
        pq.write_table(bad_integrity_table, rollback_parquet_path)
        # Remove the earlier invalid parquet so import_from_parquet reaches rollback_project.
        os.unlink(parquet_path)
        with pytest.raises(sqlite3.IntegrityError):
            SQLiteStorage.import_from_parquet()
    finally:
        conn_hold2.close()

    wal_logs_after_rollback = SQLiteStorage.get_logs(rollback_project, run="wal_run_2")
    assert len(wal_logs_after_rollback) == 1
    assert wal_logs_after_rollback[0]["step"] == 2
    assert wal_logs_after_rollback[0]["loss"] == 3.5

    # Clean up rollback_parquet_path and verify fresh import with orphan -wal/-shm
    # sidecars (no main .db file) succeeds cleanly and reads back imported rows.
    os.unlink(rollback_parquet_path)
    orphan_project = "proj_orphan_sidecars"
    orphan_db_path = SQLiteStorage.get_project_db_path(orphan_project)
    assert not orphan_db_path.exists()
    Path(str(orphan_db_path) + "-wal").write_bytes(b"corrupt-orphan-wal")
    Path(str(orphan_db_path) + "-shm").write_bytes(b"corrupt-orphan-shm")
    orphan_parquet_path = Path(temp_dir) / f"{orphan_project}.parquet"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["orphan_rid"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["orphan_run"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "loss": pa.array([0.42], type=pa.float64()),
            }
        ),
        orphan_parquet_path,
    )

    lock_depth = 0
    cleanup_calls: list[tuple[Path, int]] = []
    orig_get_process_lock = SQLiteStorage._get_process_lock
    orig_cleanup = SQLiteStorage._cleanup_wal_sidecars

    @contextmanager
    def _tracked_lock(proj: str):
        nonlocal lock_depth
        with orig_get_process_lock(proj):
            lock_depth += 1
            try:
                yield
            finally:
                lock_depth -= 1

    def _tracked_cleanup(path: Path) -> None:
        cleanup_calls.append((path, lock_depth))
        orig_cleanup(path)

    monkeypatch.setattr(SQLiteStorage, "_get_process_lock", staticmethod(_tracked_lock))
    monkeypatch.setattr(
        SQLiteStorage, "_cleanup_wal_sidecars", staticmethod(_tracked_cleanup)
    )

    SQLiteStorage.import_from_parquet()

    assert cleanup_calls == [(orphan_db_path, 1)]
    orphan_logs = SQLiteStorage.get_logs(orphan_project, run="orphan_run")
    assert len(orphan_logs) == 1
    assert orphan_logs[0]["loss"] == 0.42

    # Once the .db file exists, init_db must skip WAL sidecar cleanup.
    cleanup_calls.clear()
    SQLiteStorage.init_db(orphan_project)
    assert cleanup_calls == []


def test_import_from_parquet_handles_user_metrics_and_config_column_collisions(
    temp_dir, monkeypatch
):
    import pyarrow as pa
    import pyarrow.parquet as pq

    project = "proj_col_collision"
    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [{"metrics": None, "loss": 0.5}, {"loss": 0.25}],
        steps=[0, 1],
        config={"config": None, "lr": 0.1},
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log(
        project,
        "run_b",
        [{"metrics": 0.9, "loss": 0.1}],
        steps=[0],
        config={"config": "v2", "lr": 0.01},
        run_id="rid_b",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_a",
        [{"metrics": None, "cpu": 40.0}, {"metrics": 12.5, "cpu": 50.0}],
        run_id="rid_a",
    )

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)

    SQLiteStorage.import_from_parquet()

    logs_a = SQLiteStorage.get_logs(project, run="run_a")
    assert [(row["step"], row["loss"]) for row in logs_a] == [(0, 0.5), (1, 0.25)]
    assert "metrics" in logs_a[0] and logs_a[0]["metrics"] is None
    assert "metrics" not in logs_a[1]

    logs_b = SQLiteStorage.get_logs(project, run="run_b")
    assert len(logs_b) == 1
    assert logs_b[0]["metrics"] == 0.9
    assert logs_b[0]["loss"] == 0.1

    assert SQLiteStorage.get_run_config(project, "run_a") == {
        "config": None,
        "lr": 0.1,
    }
    assert SQLiteStorage.get_run_config(project, "run_b") == {
        "config": "v2",
        "lr": 0.01,
    }

    sys_a = SQLiteStorage.get_system_logs(project, "run_a")
    assert len(sys_a) == 2
    assert sys_a[0]["cpu"] == 40.0
    assert "metrics" in sys_a[0] and sys_a[0]["metrics"] is None
    assert sys_a[1]["metrics"] == 12.5
    assert sys_a[1]["cpu"] == 50.0

    # Exact all-null "metrics" / "config" column alongside sibling payload columns
    # (Arrow null-typed column) must stay in the flattened branch and preserve siblings
    # and explicit nulls for marked exports (and siblings for unmarked legacy exports).
    all_null_collision_project = "proj_all_null_col_collision"
    SQLiteStorage.bulk_log(
        all_null_collision_project,
        "run_a",
        [{"metrics": None, "loss": 0.5}, {"loss": 0.25}],
        steps=[0, 1],
        config={"config": None, "lr": 0.1},
        run_id="rid_a",
    )
    SQLiteStorage.export_to_parquet()
    os.unlink(SQLiteStorage.get_project_db_path(all_null_collision_project))

    unmarked_all_null_project = "proj_unmarked_all_null_col_collision"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1, 2], type=pa.int64()),
                "run_id": pa.array(["rid_a", "rid_a"], type=pa.string()),
                "timestamp": pa.array(
                    ["2026-01-01T00:00:00+00:00", "2026-01-01T00:00:01+00:00"],
                    type=pa.string(),
                ),
                "run_name": pa.array(["run_a", "run_a"], type=pa.string()),
                "step": pa.array([0, 1], type=pa.int64()),
                "metrics": pa.array([None, None], type=pa.null()),
                "loss": pa.array([0.5, 0.25], type=pa.float64()),
            }
        ),
        Path(temp_dir) / f"{unmarked_all_null_project}.parquet",
    )

    SQLiteStorage.import_from_parquet()

    null_col_logs = SQLiteStorage.get_logs(all_null_collision_project, run="run_a")
    assert [(row["step"], row["loss"]) for row in null_col_logs] == [
        (0, 0.5),
        (1, 0.25),
    ]
    assert "metrics" in null_col_logs[0] and null_col_logs[0]["metrics"] is None
    assert "metrics" not in null_col_logs[1]
    assert SQLiteStorage.get_run_config(all_null_collision_project, "run_a") == {
        "config": None,
        "lr": 0.1,
    }
    unmarked_logs = SQLiteStorage.get_logs(unmarked_all_null_project, run="run_a")
    assert [(row["step"], row["loss"]) for row in unmarked_logs] == [
        (0, 0.5),
        (1, 0.25),
    ]
    assert "metrics" not in unmarked_logs[0]

    # Single user metric named "metrics" (numeric or plain string) and single
    # config key named "config" (plain string) without sibling columns must NOT
    # be misclassified as legacy unflattened JSON blobs.
    solo_num_project = "proj_solo_metrics_num"
    SQLiteStorage.bulk_log(
        solo_num_project,
        "run_1",
        [{"metrics": 1.5}],
        steps=[0],
        config={"config": 42},
        run_id="rid_1",
    )
    solo_str_project = "proj_solo_metrics_str"
    SQLiteStorage.bulk_log(
        solo_str_project,
        "run_1",
        [{"metrics": "accuracy"}],
        steps=[0],
        config={"config": "baseline"},
        run_id="rid_1",
    )
    solo_json_str_project = "proj_solo_metrics_json_str"
    SQLiteStorage.bulk_log(
        solo_json_str_project,
        "run_1",
        [{"metrics": '{"loss": 1}'}],
        steps=[0],
        config={"config": '{"lr": 1}'},
        run_id="rid_1",
    )
    SQLiteStorage.export_to_parquet()
    for p in (solo_num_project, solo_str_project, solo_json_str_project):
        os.unlink(SQLiteStorage.get_project_db_path(p))

    SQLiteStorage.import_from_parquet()

    assert SQLiteStorage.get_logs(solo_num_project, run="run_1")[0]["metrics"] == 1.5
    assert SQLiteStorage.get_run_config(solo_num_project, "run_1") == {"config": 42}
    assert (
        SQLiteStorage.get_logs(solo_str_project, run="run_1")[0]["metrics"]
        == "accuracy"
    )
    assert SQLiteStorage.get_run_config(solo_str_project, "run_1") == {
        "config": "baseline"
    }
    # Writer column order places flattened `metrics`/`config` after trailing
    # structural columns (`log_id`/`space_id`, `created_at`), so even JSON-looking
    # user strings round-trip without being unpacked into top-level keys.
    assert (
        SQLiteStorage.get_logs(solo_json_str_project, run="run_1")[0]["metrics"]
        == '{"loss": 1}'
    )
    assert SQLiteStorage.get_run_config(solo_json_str_project, "run_1") == {
        "config": '{"lr": 1}'
    }

    # True legacy unflattened JSON columns (bytes, fixed_size_binary, arrow.json,
    # and str JSON objects with no sibling payload columns and legacy column order)
    # still import properly for both metrics and configs.
    legacy_project = "proj_legacy_unflattened_bytes"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1, 2], type=pa.int64()),
                "run_id": pa.array(["rid_1", "rid_1"], type=pa.string()),
                "timestamp": pa.array(
                    ["2026-01-01T00:00:00+00:00", "2026-01-01T00:00:01+00:00"],
                    type=pa.string(),
                ),
                "run_name": pa.array(["run_1", "run_1"], type=pa.string()),
                "step": pa.array([0, 1], type=pa.int64()),
                "metrics": pa.array([b'{"loss": 0.25}', None], type=pa.binary()),
            }
        ),
        Path(temp_dir) / f"{legacy_project}.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "config": pa.array(['{"lr": 0.001}'], type=pa.string()),
                "created_at": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            }
        ),
        Path(temp_dir) / f"{legacy_project}_configs.parquet",
    )
    legacy_fixed_bin_project = "proj_legacy_fixed_binary"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "log_id": pa.array([None], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
                "metrics": pa.array([b'{"loss":7}'], type=pa.binary(10)),
            }
        ),
        Path(temp_dir) / f"{legacy_fixed_bin_project}.parquet",
    )
    legacy_arrow_json_project = "proj_legacy_arrow_json"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "log_id": pa.array([None], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
                "metrics": pa.array(['{"loss":7}'], type=pa.json_()),
            }
        ),
        Path(temp_dir) / f"{legacy_arrow_json_project}.parquet",
    )
    legacy_reordered_bin_project = "proj_legacy_reordered_binary"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "log_id": pa.array([None], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
                "metrics": pa.array([b'{"loss": 1}'], type=pa.binary()),
            }
        ),
        Path(temp_dir) / f"{legacy_reordered_bin_project}.parquet",
    )
    legacy_struct_project = "proj_legacy_struct"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1, 2, 3], type=pa.int64()),
                "run_id": pa.array(["rid_1", "rid_2", "rid_3"], type=pa.string()),
                "timestamp": pa.array(
                    [
                        "2026-01-01T00:00:00+00:00",
                        "2026-01-01T00:00:01+00:00",
                        "2026-01-01T00:00:02+00:00",
                    ],
                    type=pa.string(),
                ),
                "run_name": pa.array(["run_1", "run_2", "run_3"], type=pa.string()),
                "step": pa.array([0, 0, 0], type=pa.int64()),
                "metrics": pa.StructArray.from_arrays(
                    [
                        pa.array([0.5, None, 99.0], type=pa.float64()),
                        pa.array([None, 0.75, 88.0], type=pa.float64()),
                        pa.array(
                            [{"_type": "trackio.audio", "caption": None}, None, None],
                            type=pa.struct(
                                [
                                    ("_type", pa.string()),
                                    ("caption", pa.string()),
                                ]
                            ),
                        ),
                    ],
                    names=["loss", "acc", "audio"],
                    mask=pa.array([False, False, True], type=pa.bool_()),
                ),
                "log_id": pa.array([None, None, None], type=pa.string()),
                "space_id": pa.array([None, None, None], type=pa.string()),
            }
        ),
        Path(temp_dir) / f"{legacy_struct_project}.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1, 2], type=pa.int64()),
                "run_id": pa.array(["rid_1", "rid_2"], type=pa.string()),
                "run_name": pa.array(["run_1", "run_2"], type=pa.string()),
                "config": pa.array(
                    [{"lr": 0.01, "wd": None}, {"lr": None, "wd": 0.1}],
                    type=pa.struct([("lr", pa.float64()), ("wd", pa.float64())]),
                ),
                "created_at": pa.array(
                    ["2026-01-01T00:00:00+00:00", "2026-01-01T00:00:01+00:00"],
                    type=pa.string(),
                ),
            }
        ),
        Path(temp_dir) / f"{legacy_struct_project}_configs.parquet",
    )
    # Flattened writer order with a lone struct metric/config keeps the user key.
    flattened_struct_project = "proj_flattened_user_struct"
    SQLiteStorage.bulk_log(
        flattened_struct_project,
        "run_1",
        [{"metrics": {"loss": 0.5}}],
        steps=[0],
        config={"config": {"lr": 0.01}},
        run_id="rid_1",
    )
    SQLiteStorage.export_to_parquet()
    os.unlink(SQLiteStorage.get_project_db_path(flattened_struct_project))

    SQLiteStorage.import_from_parquet()

    legacy_logs = SQLiteStorage.get_logs(legacy_project, run="run_1")
    assert len(legacy_logs) == 2
    assert legacy_logs[0]["loss"] == 0.25
    assert set(legacy_logs[1].keys()) == {"timestamp", "step"}
    assert SQLiteStorage.get_run_config(legacy_project, "run_1") == {"lr": 0.001}
    assert SQLiteStorage.get_logs(legacy_fixed_bin_project, run="run_1")[0]["loss"] == 7
    assert (
        SQLiteStorage.get_logs(legacy_arrow_json_project, run="run_1")[0]["loss"] == 7
    )
    assert (
        SQLiteStorage.get_logs(legacy_reordered_bin_project, run="run_1")[0]["loss"]
        == 1
    )
    assert SQLiteStorage.get_logs(legacy_struct_project, run="run_1")[0] == {
        "loss": 0.5,
        "audio": {"_type": "trackio.audio", "caption": None},
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_logs(legacy_struct_project, run="run_2")[0] == {
        "acc": 0.75,
        "timestamp": "2026-01-01T00:00:01+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_logs(legacy_struct_project, run="run_3")[0] == {
        "timestamp": "2026-01-01T00:00:02+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_run_config(legacy_struct_project, "run_1") == {"lr": 0.01}
    assert SQLiteStorage.get_run_config(legacy_struct_project, "run_2") == {"wd": 0.1}
    assert SQLiteStorage.get_logs(flattened_struct_project, run="run_1")[0][
        "metrics"
    ] == {"loss": 0.5}
    assert SQLiteStorage.get_run_config(flattened_struct_project, "run_1") == {
        "config": {"lr": 0.01}
    }

    # Legacy column with a structural column still following it (`log_id, metrics,
    # space_id`) must NOT be misclassified as flattened writer order.
    interleaved_str_project = "proj_legacy_interleaved_str"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "log_id": pa.array([None], type=pa.string()),
                "metrics": pa.array(['{"loss":7}'], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
            }
        ),
        Path(temp_dir) / f"{interleaved_str_project}.parquet",
    )
    interleaved_struct_project = "proj_legacy_interleaved_struct"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "log_id": pa.array([None], type=pa.string()),
                "metrics": pa.array(
                    [{"loss": 7}], type=pa.struct([("loss", pa.int64())])
                ),
                "space_id": pa.array([None], type=pa.string()),
            }
        ),
        Path(temp_dir) / f"{interleaved_struct_project}.parquet",
    )

    # Pandas-declared index columns (`__index_level_0__`) do not count as user
    # sibling payload columns, while a genuine user sibling column still does.
    pandas_meta = {b"pandas": orjson.dumps({"index_columns": ["__index_level_0__"]})}
    pandas_bin_project = "proj_legacy_pandas_index_bin"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "metrics": pa.array([b'{"loss":7}'], type=pa.binary()),
                "__index_level_0__": pa.array([3], type=pa.int64()),
            }
        ).replace_schema_metadata(pandas_meta),
        Path(temp_dir) / f"{pandas_bin_project}.parquet",
    )
    pandas_json_project = "proj_legacy_pandas_index_json"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "metrics": pa.array(['{"loss":7}'], type=pa.json_()),
                "__index_level_0__": pa.array([3], type=pa.int64()),
            }
        ).replace_schema_metadata(pandas_meta),
        Path(temp_dir) / f"{pandas_json_project}.parquet",
    )
    pandas_sibling_control_project = "proj_pandas_index_with_sibling"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "metrics": pa.array(['{"loss":7}'], type=pa.string()),
                "acc": pa.array([0.9], type=pa.float64()),
                "__index_level_0__": pa.array([3], type=pa.int64()),
            }
        ).replace_schema_metadata(pandas_meta),
        Path(temp_dir) / f"{pandas_sibling_control_project}.parquet",
    )
    # A structural column appended at the end as a pandas index (`step`) must not
    # distort flattened column-order detection, while still populating SQLite's step.
    step_index_meta = {b"pandas": orjson.dumps({"index_columns": ["step"]})}
    pandas_step_index_str_project = "proj_pandas_step_index_str"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "log_id": pa.array([None], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
                "metrics": pa.array(['{"loss":7}'], type=pa.string()),
                "step": pa.array([4], type=pa.int64()),
            }
        ).replace_schema_metadata(step_index_meta),
        Path(temp_dir) / f"{pandas_step_index_str_project}.parquet",
    )
    pandas_step_index_struct_project = "proj_pandas_step_index_struct"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "log_id": pa.array([None], type=pa.string()),
                "space_id": pa.array([None], type=pa.string()),
                "metrics": pa.array(
                    [{"loss": 7}], type=pa.struct([("loss", pa.int64())])
                ),
                "step": pa.array([5], type=pa.int64()),
            }
        ).replace_schema_metadata(step_index_meta),
        Path(temp_dir) / f"{pandas_step_index_struct_project}.parquet",
    )

    # A pandas index column named `metrics` or `config` must never be treated as
    # a legacy JSON payload or imported as a phantom metric/config entry.
    pandas_metrics_idx_project = "proj_pandas_index_named_metrics"
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "step": pa.array([0], type=pa.int64()),
                "metrics": pa.array(['{"invented":17}'], type=pa.string()),
            }
        ).replace_schema_metadata(
            {b"pandas": orjson.dumps({"index_columns": ["metrics"]})}
        ),
        Path(temp_dir) / f"{pandas_metrics_idx_project}.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "id": pa.array([1], type=pa.int64()),
                "run_id": pa.array(["rid_1"], type=pa.string()),
                "run_name": pa.array(["run_1"], type=pa.string()),
                "config": pa.array(['{"invented":17}'], type=pa.string()),
                "created_at": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            }
        ).replace_schema_metadata(
            {b"pandas": orjson.dumps({"index_columns": ["config"]})}
        ),
        Path(temp_dir) / f"{pandas_metrics_idx_project}_configs.parquet",
    )

    # A pandas index declared in Parquet footer key-value metadata (not schema
    # metadata) must also be recognized so legacy string/binary payloads import cleanly.
    footer_pandas_meta = {b"pandas": orjson.dumps({"index_columns": ["sample_idx"]})}
    footer_str_project = "proj_legacy_footer_pandas_str"
    footer_str_table = pa.table(
        {
            "id": pa.array([1], type=pa.int64()),
            "run_id": pa.array(["rid_1"], type=pa.string()),
            "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            "run_name": pa.array(["run_1"], type=pa.string()),
            "step": pa.array([0], type=pa.int64()),
            "metrics": pa.array(['{"loss":7}'], type=pa.string()),
            "sample_idx": pa.array([42], type=pa.int64()),
        }
    )
    footer_str_path = Path(temp_dir) / f"{footer_str_project}.parquet"
    with pq.ParquetWriter(footer_str_path, footer_str_table.schema) as writer:
        writer.write_table(footer_str_table)
        writer.add_key_value_metadata(footer_pandas_meta)
    assert pq.ParquetFile(footer_str_path).schema_arrow.metadata is None

    footer_bin_project = "proj_legacy_footer_pandas_bin"
    footer_bin_table = pa.table(
        {
            "id": pa.array([1], type=pa.int64()),
            "run_id": pa.array(["rid_1"], type=pa.string()),
            "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            "run_name": pa.array(["run_1"], type=pa.string()),
            "step": pa.array([0], type=pa.int64()),
            "metrics": pa.array([b'{"loss":7}'], type=pa.binary()),
            "sample_idx": pa.array([42], type=pa.int64()),
        }
    )
    footer_bin_path = Path(temp_dir) / f"{footer_bin_project}.parquet"
    with pq.ParquetWriter(footer_bin_path, footer_bin_table.schema) as writer:
        writer.write_table(footer_bin_table)
        writer.add_key_value_metadata(footer_pandas_meta)
    assert pq.ParquetFile(footer_bin_path).schema_arrow.metadata is None

    # Schema metadata with an empty index_columns must NOT hide a footer-declared index.
    footer_shadow_project = "proj_legacy_footer_pandas_shadowed"
    footer_shadow_table = pa.table(
        {
            "id": pa.array([1], type=pa.int64()),
            "run_id": pa.array(["rid_1"], type=pa.string()),
            "timestamp": pa.array(["2026-01-01T00:00:00+00:00"], type=pa.string()),
            "run_name": pa.array(["run_1"], type=pa.string()),
            "step": pa.array([0], type=pa.int64()),
            "metrics": pa.array(['{"loss":7}'], type=pa.string()),
            "sample_idx": pa.array([42], type=pa.int64()),
        }
    ).replace_schema_metadata({b"pandas": orjson.dumps({"index_columns": []})})
    footer_shadow_path = Path(temp_dir) / f"{footer_shadow_project}.parquet"
    with pq.ParquetWriter(footer_shadow_path, footer_shadow_table.schema) as writer:
        writer.write_table(footer_shadow_table)
        writer.add_key_value_metadata(footer_pandas_meta)

    # Directly verify _struct_array_to_payloads respects a parent null mask even
    # when underlying child array slots remain non-null in memory.
    import pyarrow.compute as pc

    masked_struct_arr = pa.StructArray.from_arrays(
        [
            pa.array([0.5, None, 99.0], type=pa.float64()),
            pa.array([None, 0.75, 88.0], type=pa.float64()),
        ],
        names=["loss", "acc"],
        mask=pa.array([False, False, True], type=pa.bool_()),
    )
    assert masked_struct_arr.field(0)[2].as_py() == 99.0
    assert masked_struct_arr.field(1)[2].as_py() == 88.0
    assert SQLiteStorage._struct_array_to_payloads(masked_struct_arr, pa, pc) == [
        {"loss": 0.5},
        {"acc": 0.75},
        {},
    ]

    SQLiteStorage.import_from_parquet()

    assert SQLiteStorage.get_logs(interleaved_str_project, run="run_1")[0]["loss"] == 7
    assert (
        SQLiteStorage.get_logs(interleaved_struct_project, run="run_1")[0]["loss"] == 7
    )
    assert SQLiteStorage.get_logs(pandas_bin_project, run="run_1")[0]["loss"] == 7
    assert SQLiteStorage.get_logs(pandas_json_project, run="run_1")[0]["loss"] == 7
    assert SQLiteStorage.get_logs(footer_str_project, run="run_1")[0] == {
        "loss": 7,
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_logs(footer_bin_project, run="run_1")[0] == {
        "loss": 7,
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_logs(footer_shadow_project, run="run_1")[0] == {
        "loss": 7,
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    control_log = SQLiteStorage.get_logs(pandas_sibling_control_project, run="run_1")[0]
    assert control_log == {
        "metrics": '{"loss":7}',
        "acc": 0.9,
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    step_str_log = SQLiteStorage.get_logs(pandas_step_index_str_project, run="run_1")[0]
    assert step_str_log == {
        "metrics": '{"loss":7}',
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 4,
    }
    step_struct_log = SQLiteStorage.get_logs(
        pandas_step_index_struct_project, run="run_1"
    )[0]
    assert step_struct_log == {
        "metrics": {"loss": 7},
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 5,
    }
    assert SQLiteStorage.get_logs(pandas_metrics_idx_project, run="run_1")[0] == {
        "timestamp": "2026-01-01T00:00:00+00:00",
        "step": 0,
    }
    assert SQLiteStorage.get_run_config(pandas_metrics_idx_project, "run_1") == {}


def test_import_from_parquet_null_keys_metadata_avoids_user_key_collisions(
    temp_dir, monkeypatch
):
    import pyarrow.parquet as pq

    project = "proj_null_keys_collision"
    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [{"__trackio_null_keys__": None, "loss": 0.5}],
        steps=[0],
        config={"_Group": None, "lr": 0.01, "schedule": None},
        run_id="rid_a",
    )
    SQLiteStorage.bulk_log(
        project,
        "run_b",
        [{"loss": 0.2}],
        steps=[0],
        config={"config": None, "lr": 0.1},
        run_id="rid_b",
    )
    SQLiteStorage.bulk_log_system(
        project,
        "run_a",
        [{"__trackio_null_keys__": 7, "cpu": 30, "gpu": None}],
        run_id="rid_a",
    )

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    static_dir = Path(temp_dir) / "static_collision"
    SQLiteStorage.export_for_static_space(project, static_dir)
    static_sys = pq.read_table(
        static_dir / "aux" / "system_metrics.parquet"
    ).to_pylist()
    assert len(static_sys) == 1
    assert static_sys[0]["__trackio_null_keys__"] == 7
    assert static_sys[0]["cpu"] == 30
    assert (
        pq.ParquetFile(
            static_dir / "aux" / "system_metrics.parquet"
        ).schema_arrow.metadata
        or {}
    ).get(b"trackio.null_keys_column") is None

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)

    SQLiteStorage.import_from_parquet()

    logs_a = SQLiteStorage.get_logs(project, run="run_a")
    assert len(logs_a) == 1
    assert "__trackio_null_keys__" in logs_a[0]
    assert logs_a[0]["__trackio_null_keys__"] is None
    assert logs_a[0]["loss"] == 0.5

    sys_logs = SQLiteStorage.get_system_logs(project, "run_a")
    assert len(sys_logs) == 1
    assert sys_logs[0]["__trackio_null_keys__"] == 7
    assert sys_logs[0]["cpu"] == 30
    assert sys_logs[0]["gpu"] is None
    assert "gpu" in sys_logs[0]

    cfg_a = SQLiteStorage.get_run_config(project, "run_a")
    assert cfg_a == {"_Group": None, "lr": 0.01, "schedule": None}
    assert list(cfg_a.keys()) == ["_Group", "lr", "schedule"]

    cfg_b = SQLiteStorage.get_run_config(project, "run_b")
    assert cfg_b == {"config": None, "lr": 0.1}
    assert list(cfg_b.keys()) == ["lr", "config"]


def test_export_to_parquet_reexports_newer_unmarked_snapshot_to_preserve_explicit_nulls(
    temp_dir, monkeypatch
):
    import pyarrow.parquet as pq

    project = "proj_upgrade_cache_check"
    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [{"loss": None}, {"loss": 0.5}],
        steps=[0, 1],
        config={"_Group": None, "lr": 1e-3},
        run_id="rid_a",
    )
    db_path = SQLiteStorage.get_project_db_path(project)
    metrics_pq = Path(temp_dir) / f"{project}.parquet"
    configs_pq = Path(temp_dir) / f"{project}_configs.parquet"

    # Simulate pre-upgrade unmarked snapshots whose mtimes are newer than the DB.
    SQLiteStorage._write_parquet_rows(
        metrics_pq,
        SQLiteStorage._flatten_json_rows(
            SQLiteStorage._read_table_rows(db_path, "metrics"), "metrics"
        ),
    )
    SQLiteStorage._write_parquet_rows(
        configs_pq,
        SQLiteStorage._flatten_json_rows(
            SQLiteStorage._read_table_rows(db_path, "configs"), "config"
        ),
    )
    db_mtime = db_path.stat().st_mtime
    future_mtime = db_mtime + 60.0
    os.utime(metrics_pq, (future_mtime, future_mtime))
    os.utime(configs_pq, (future_mtime, future_mtime))

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    # Both snapshots must have been rewritten with the flattened format + null-keys
    # metadata despite having newer mtimes than the database.
    for pq_path in (metrics_pq, configs_pq):
        metadata = pq.ParquetFile(pq_path).schema_arrow.metadata or {}
        assert metadata.get(b"trackio.parquet_format") == b"flattened"
        assert metadata.get(b"trackio.null_keys_column") == b"__trackio_null_keys__"

    # Once marked and newer than the DB, a subsequent export must hit the cache.
    marked_future_mtime = db_mtime + 120.0
    os.utime(metrics_pq, (marked_future_mtime, marked_future_mtime))
    os.utime(configs_pq, (marked_future_mtime, marked_future_mtime))

    write_calls: list[Path] = []
    orig_write = SQLiteStorage._write_parquet_rows

    def _tracked_write(path: Path, rows: list[dict[str, object]], **kwargs):
        write_calls.append(path)
        orig_write(path, rows, **kwargs)

    monkeypatch.setattr(
        SQLiteStorage, "_write_parquet_rows", staticmethod(_tracked_write)
    )
    SQLiteStorage.export_to_parquet()
    assert write_calls == []

    # Restoring from the upgraded snapshots preserves explicit nulls.
    os.unlink(db_path)
    SQLiteStorage.import_from_parquet()
    assert [
        (row["step"], row["value"])
        for row in SQLiteStorage.get_metric_values(project, "run_a", "loss")
    ] == [(0, None), (1, 0.5)]
    assert SQLiteStorage.get_run_config(project, "run_a") == {
        "_Group": None,
        "lr": 1e-3,
    }


def test_import_from_parquet_does_not_resurrect_dropped_columns_from_null_keys(
    temp_dir, monkeypatch
):
    import pyarrow.parquet as pq

    project = "proj_dropped_column_null_keys"
    SQLiteStorage.bulk_log(
        project,
        "run_a",
        [{"loss": None, "acc": None, "lr": 0.01}],
        steps=[0],
        run_id="rid_a",
    )

    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()

    metrics_pq = Path(temp_dir) / f"{project}.parquet"
    table = pq.read_table(metrics_pq)
    assert "loss" in table.schema.names
    assert table.schema.metadata is not None
    assert table.schema.metadata.get(b"trackio.null_keys_column") == (
        b"__trackio_null_keys__"
    )

    # Drop `loss` while keeping schema metadata and `__trackio_null_keys__` intact.
    dropped_table = table.drop_columns(["loss"])
    assert "loss" not in dropped_table.schema.names
    assert dropped_table.schema.metadata == table.schema.metadata
    pq.write_table(dropped_table, metrics_pq)

    db_path = SQLiteStorage.get_project_db_path(project)
    os.unlink(db_path)
    SQLiteStorage.import_from_parquet()

    logs = SQLiteStorage.get_logs(project, run="run_a")
    assert len(logs) == 1
    assert "loss" not in logs[0]
    assert "acc" in logs[0] and logs[0]["acc"] is None
    assert logs[0]["lr"] == 0.01


def test_import_from_parquet_mixed_version_null_keys_compatibility(
    temp_dir, monkeypatch
):
    import pyarrow.parquet as pq

    # 1. Snapshots without explicit None values emit no helper column, so older
    #    readers see the exact same columns as before.
    no_null_project = "proj_mixed_no_explicit_nulls"
    SQLiteStorage.bulk_log(
        no_null_project, "run_a", [{"loss": 0.5}], steps=[0], run_id="rid_a"
    )
    monkeypatch.setattr(SQLiteStorage, "_dataset_import_attempted", True)
    SQLiteStorage.export_to_parquet()
    no_null_pf = pq.ParquetFile(Path(temp_dir) / f"{no_null_project}.parquet")
    assert "__trackio_null_keys__" not in no_null_pf.schema_arrow.names
    assert (no_null_pf.schema_arrow.metadata or {}).get(
        b"trackio.null_keys_column"
    ) is None

    # 2. Snapshots WITH explicit None values intentionally introduce a
    #    non-backwards-compatible helper column (`__trackio_null_keys__`).
    #    An older reader that ignores Trackio schema metadata imports the helper
    #    column as an ordinary metric key, and if it re-exports without metadata,
    #    the new reader treats that unmarked column as ordinary user data without
    #    resurrecting ghost null keys.
    mixed_project = "proj_mixed_explicit_nulls"
    SQLiteStorage.bulk_log(
        mixed_project,
        "run_a",
        [{"loss": None}, {"loss": 0.5}],
        steps=[0, 1],
        run_id="rid_a",
    )
    SQLiteStorage.export_to_parquet()

    new_pq = Path(temp_dir) / f"{mixed_project}.parquet"
    new_table = pq.read_table(new_pq)
    assert "__trackio_null_keys__" in new_table.schema.names

    # Simulate an older reader (ignoring schema metadata) followed by an unmarked
    # re-export written without `trackio.parquet_format` / `trackio.null_keys_column`.
    unmarked_project = "proj_mixed_reexported_unmarked"
    unmarked_table = new_table.replace_schema_metadata(None)
    pq.write_table(unmarked_table, Path(temp_dir) / f"{unmarked_project}.parquet")

    SQLiteStorage.import_from_parquet()

    unmarked_logs = SQLiteStorage.get_logs(unmarked_project, run="run_a")
    assert len(unmarked_logs) == 2
    assert unmarked_logs[0]["__trackio_null_keys__"] == ["loss"]
    assert "loss" not in unmarked_logs[0]
    assert unmarked_logs[1]["loss"] == 0.5
    assert "__trackio_null_keys__" not in unmarked_logs[1]
