"""Idempotent path-based merge for Trackio SQLite databases and sibling `media/` trees.

Merges one or more standalone Trackio SQLite database files (for example,
databases written by parallel jobs or copied from remote machines) into one
target SQLite database file, together with any sibling ``media/`` files.

Unlike ``SQLiteStorage.bulk_log``, ``fragments.import_records``,
``import_from_parquet``, and ``trackio sync`` — each of which is keyed by
project name and bound to ``TRACKIO_DIR`` at import time — ``merge_databases``
operates directly on arbitrary database file paths while enforcing Trackio's
own ``SCHEMA_VERSION`` and primary/unique row identities (``configs.run_id``,
``metrics.log_id``, ``system_metrics.log_id``, ``traces.id``, and
``alerts.alert_id``).
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import shutil
import sqlite3
import time
import uuid
from collections.abc import Callable, Generator, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from trackio import sqlite_storage

SqlValue = str | bytes | int | float | None
SqlRow = tuple[SqlValue, ...]

SQLITE_HEADER = b"SQLite format 3\x00"
MEDIA_DIRECTORY_NAME = "media"
PROGRESS_ROW_INTERVAL = 5000
_FETCH_BATCH_SIZE = 1000
_HASH_CHUNK_BYTES = 65536


@dataclass(frozen=True, slots=True)
class MergeProgress:
    """Progress snapshot emitted during a Trackio SQLite database merge."""

    phase: str
    completed: int
    total: int
    rate_per_second: float
    detail: str


@dataclass(frozen=True, slots=True)
class MergeSummary:
    """Counts and destination produced by one Trackio SQLite database merge."""

    source_count: int
    configs_added: int
    configs_skipped: int
    metrics_added: int
    metrics_skipped: int
    system_metrics_added: int
    system_metrics_skipped: int
    traces_added: int
    traces_skipped: int
    alerts_added: int
    alerts_skipped: int
    media_files_copied: int
    target_db_path: Path

    def to_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["target_db_path"] = str(self.target_db_path)
        return payload


@dataclass(frozen=True, slots=True)
class _TableSpec:
    name: str
    columns: tuple[str, ...]
    key_column: str
    has_autoincrement_id: bool

    @property
    def key_index(self) -> int:
        return self.columns.index(self.key_column)

    @property
    def all_columns(self) -> frozenset[str]:
        base = frozenset(self.columns)
        return base | {"id"} if self.has_autoincrement_id else base

    @property
    def quoted_columns(self) -> str:
        return ", ".join(f'"{column}"' for column in self.columns)

    @property
    def select_sql(self) -> str:
        return f'SELECT {self.quoted_columns} FROM "{self.name}" ORDER BY rowid'

    @property
    def insert_sql(self) -> str:
        placeholders = ", ".join("?" for _ in self.columns)
        return (
            f'INSERT INTO "{self.name}" ({self.quoted_columns}) VALUES ({placeholders})'
        )


@dataclass(slots=True)
class _TableDelta:
    added: int = 0
    skipped: int = 0


MERGE_TABLES: tuple[_TableSpec, ...] = (
    _TableSpec(
        "configs", ("run_id", "run_name", "config", "created_at"), "run_id", True
    ),
    _TableSpec(
        "metrics",
        ("run_id", "timestamp", "run_name", "step", "metrics", "log_id", "space_id"),
        "log_id",
        True,
    ),
    _TableSpec(
        "system_metrics",
        ("run_id", "timestamp", "run_name", "metrics", "log_id", "space_id"),
        "log_id",
        True,
    ),
    _TableSpec(
        "traces",
        (
            "id",
            "run_id",
            "timestamp",
            "run_name",
            "step",
            "key",
            "trace_index",
            "messages",
            "metadata",
            "search_text",
            "log_id",
            "space_id",
            "spans",
        ),
        "id",
        False,
    ),
    _TableSpec(
        "alerts",
        (
            "run_id",
            "timestamp",
            "run_name",
            "title",
            "text",
            "level",
            "step",
            "alert_id",
        ),
        "alert_id",
        True,
    ),
)

_REQUIRED_TABLES = frozenset(spec.name for spec in MERGE_TABLES)


def _emit_progress(
    callback: Callable[[MergeProgress], None] | None,
    phase: str,
    completed: int,
    total: int,
    started_at: float,
    detail: str,
) -> None:
    if callback is not None:
        rate = completed / max(time.monotonic() - started_at, 1e-6)
        callback(
            MergeProgress(
                phase=phase,
                completed=completed,
                total=total,
                rate_per_second=rate,
                detail=detail,
            )
        )


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(_HASH_CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def _fsync_directory(directory: Path) -> None:
    if hasattr(os, "O_DIRECTORY"):
        descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


@contextlib.contextmanager
def _replaced_atomically(destination: Path) -> Generator[Path, None, None]:
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = (
        destination.parent
        / f".{destination.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.partial"
    )
    try:
        yield partial
        with partial.open("r+b") as handle:
            os.fsync(handle.fileno())
        os.replace(partial, destination)
        _fsync_directory(destination.parent)
    except BaseException:
        for suffix in ("", "-wal", "-shm", "-journal"):
            Path(f"{partial}{suffix}").unlink(missing_ok=True)
        raise


def _open_readonly(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro&immutable=1", uri=True)


def _check_no_active_wal(path: Path, role: str) -> None:
    wal_path = Path(f"{path}-wal")
    if wal_path.exists():
        raise ValueError(
            f"{wal_path}: active SQLite WAL file exists for {role} database {path}; "
            "close any running Trackio dashboard or process writing to it before merging."
        )


def _verify_integrity(connection: sqlite3.Connection, path: Path, role: str) -> None:
    rows: list[SqlRow] = connection.execute("PRAGMA integrity_check").fetchall()
    if rows != [("ok",)]:
        detail = "; ".join(str(row[0]) for row in rows)
        raise ValueError(f"{path}: {role} SQLite integrity check failed: {detail}")


def _verify_schema_version(
    connection: sqlite3.Connection, path: Path, role: str
) -> None:
    found = int(connection.execute("PRAGMA user_version").fetchone()[0])
    expected = sqlite_storage.SCHEMA_VERSION
    if found != expected:
        raise ValueError(
            f"{path}: unsupported {role} schema version {found}, expected {expected}"
        )


def _validate_database(path: Path, role: str) -> None:
    _check_no_active_wal(path, role)
    if not path.is_file():
        raise FileNotFoundError(f"{path}: missing {role} Trackio SQLite database")
    with path.open("rb") as handle:
        if handle.read(len(SQLITE_HEADER)) != SQLITE_HEADER:
            raise ValueError(f"{path}: corrupt or non-SQLite {role} database")
    try:
        with contextlib.closing(_open_readonly(path)) as connection:
            _verify_integrity(connection, path, role)
            _verify_schema_version(connection, path, role)
            tables = frozenset(
                str(row[0])
                for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            )
            missing_tables = sorted(_REQUIRED_TABLES - tables)
            if missing_tables:
                raise ValueError(
                    f"{path}: {role} database missing required Trackio tables {missing_tables}"
                )
            for spec in MERGE_TABLES:
                actual = frozenset(
                    str(row[1])
                    for row in connection.execute(f'PRAGMA table_info("{spec.name}")')
                )
                if missing := sorted(spec.all_columns - actual):
                    raise ValueError(
                        f"{path} ({spec.name}): missing required column(s) {missing}"
                    )
                if unexpected := sorted(actual - spec.all_columns):
                    raise ValueError(
                        f"{path} ({spec.name}): unexpected column(s) {unexpected}"
                    )
    except sqlite3.DatabaseError as error:
        raise ValueError(
            f"{path}: unreadable {role} SQLite database: {error}"
        ) from error


def _extract_row_key(row: SqlRow, spec: _TableSpec, location: str) -> str:
    raw_key = row[spec.key_index]
    if raw_key is None or not str(raw_key):
        kind = "NULL" if raw_key is None else "empty"
        raise ValueError(
            f"{location} ({spec.name}): row has {kind} {spec.key_column!r}; "
            "cannot deduplicate safely"
        )
    return str(raw_key)


def _scan_table_rows(
    reader: sqlite3.Connection,
    origin: Path,
    spec: _TableSpec,
    seen: dict[str, SqlRow],
    detail: str,
    callback: Callable[[MergeProgress], None] | None,
    writer: sqlite3.Connection | None = None,
) -> _TableDelta:
    started_at = time.monotonic()
    total = int(reader.execute(f'SELECT COUNT(*) FROM "{spec.name}"').fetchone()[0])
    delta = _TableDelta()
    cursor = reader.execute(spec.select_sql)
    processed = 0
    while batch := cursor.fetchmany(_FETCH_BATCH_SIZE):
        to_insert: list[SqlRow] = []
        for row in batch:
            key = _extract_row_key(row, spec, str(origin))
            existing = seen.get(key)
            if existing is not None:
                if existing != row:
                    raise ValueError(
                        f"{origin} ({spec.name}): conflicting content for "
                        f"{spec.key_column}={key!r}"
                    )
                delta.skipped += 1
                continue
            seen[key] = row
            if writer is not None:
                to_insert.append(row)
            delta.added += 1
        if writer is not None and to_insert:
            writer.executemany(spec.insert_sql, to_insert)
        processed += len(batch)
        if processed % PROGRESS_ROW_INTERVAL == 0:
            _emit_progress(callback, spec.name, processed, total, started_at, detail)
    if total > 0 and processed % PROGRESS_ROW_INTERVAL != 0:
        _emit_progress(callback, spec.name, processed, total, started_at, detail)
    return delta


def _files_identical(first: Path, second: Path) -> bool:
    return first.resolve() == second.resolve() or (
        first.stat().st_size == second.stat().st_size
        and _file_sha256(first) == _file_sha256(second)
    )


def _plan_media_copies(
    source_db_paths: Sequence[Path], target_db_path: Path
) -> tuple[tuple[Path, Path], ...]:
    target_media_root = target_db_path.parent / MEDIA_DIRECTORY_NAME
    planned: dict[Path, Path] = {}
    for source_db_path in source_db_paths:
        source_media_root = source_db_path.parent / MEDIA_DIRECTORY_NAME
        if not source_media_root.is_dir():
            continue
        for source_file in sorted(
            path for path in source_media_root.rglob("*") if path.is_file()
        ):
            destination = target_media_root / source_file.relative_to(source_media_root)
            existing = (
                destination if destination.is_file() else planned.get(destination)
            )
            if existing is not None:
                if not _files_identical(source_file, existing):
                    raise ValueError(
                        f"{destination}: conflicting media {existing} and {source_file}"
                    )
                continue
            planned[destination] = source_file
    return tuple(
        (source, destination) for destination, source in sorted(planned.items())
    )


def _execute_media_copies(
    copies: Sequence[tuple[Path, Path]],
    callback: Callable[[MergeProgress], None] | None,
) -> None:
    if not copies:
        return
    started_at = time.monotonic()
    total = len(copies)
    for index, (source_path, destination_path) in enumerate(copies, start=1):
        with _replaced_atomically(destination_path) as partial_path:
            shutil.copyfile(source_path, partial_path)
        _emit_progress(
            callback, "media", index, total, started_at, destination_path.name
        )


def _merge_into_staged(
    target_db_path: Path,
    staged_db_path: Path,
    source_db_paths: Sequence[Path],
    media_copied: int,
    callback: Callable[[MergeProgress], None] | None,
) -> MergeSummary:
    has_existing_target = target_db_path.is_file()
    bootstrap_path = target_db_path if has_existing_target else source_db_paths[0]
    source_count = len(source_db_paths)
    seen_by_table: dict[str, dict[str, SqlRow]] = {
        spec.name: {} for spec in MERGE_TABLES
    }
    deltas: dict[str, _TableDelta] = {spec.name: _TableDelta() for spec in MERGE_TABLES}
    bootstrap_detail = (
        f"target ({bootstrap_path.name})"
        if has_existing_target
        else f"source 1/{source_count} ({bootstrap_path.name})"
    )
    with contextlib.closing(sqlite3.connect(staged_db_path)) as staged:
        with contextlib.closing(_open_readonly(bootstrap_path)) as seed_connection:
            seed_connection.backup(staged)
        staged.execute("PRAGMA journal_mode=DELETE")
        for spec in MERGE_TABLES:
            seed_delta = _scan_table_rows(
                staged,
                bootstrap_path,
                spec,
                seen_by_table[spec.name],
                bootstrap_detail,
                callback,
            )
            if not has_existing_target:
                deltas[spec.name].added += seed_delta.added
        start_index = 0 if has_existing_target else 1
        with staged:
            for offset, source_path in enumerate(
                source_db_paths[start_index:], start=start_index + 1
            ):
                detail = f"source {offset}/{source_count} ({source_path.name})"
                with contextlib.closing(_open_readonly(source_path)) as source:
                    for spec in MERGE_TABLES:
                        part = _scan_table_rows(
                            source,
                            source_path,
                            spec,
                            seen_by_table[spec.name],
                            detail,
                            callback,
                            writer=staged,
                        )
                        deltas[spec.name].added += part.added
                        deltas[spec.name].skipped += part.skipped
        _verify_integrity(staged, staged_db_path, "staged")
        _verify_schema_version(staged, staged_db_path, "staged")
    return MergeSummary(
        source_count=source_count,
        configs_added=deltas["configs"].added,
        configs_skipped=deltas["configs"].skipped,
        metrics_added=deltas["metrics"].added,
        metrics_skipped=deltas["metrics"].skipped,
        system_metrics_added=deltas["system_metrics"].added,
        system_metrics_skipped=deltas["system_metrics"].skipped,
        traces_added=deltas["traces"].added,
        traces_skipped=deltas["traces"].skipped,
        alerts_added=deltas["alerts"].added,
        alerts_skipped=deltas["alerts"].skipped,
        media_files_copied=media_copied,
        target_db_path=target_db_path,
    )


def merge_databases(
    target_db_path: Path | str,
    source_db_paths: Sequence[Path | str],
    *,
    progress_callback: Callable[[MergeProgress], None] | None = None,
) -> MergeSummary:
    """Merge Trackio SQLite databases and sibling `media/` trees into `target_db_path`."""
    target = Path(target_db_path)
    sources = tuple(Path(path) for path in source_db_paths)
    if not sources:
        raise ValueError("At least one source Trackio SQLite database is required.")
    _check_no_active_wal(target, "target")
    for source_path in sources:
        _validate_database(source_path, "source")
    if target.exists():
        _validate_database(target, "target")
    planned_media = _plan_media_copies(sources, target)
    with _replaced_atomically(target) as staged_db_path:
        summary = _merge_into_staged(
            target, staged_db_path, sources, len(planned_media), progress_callback
        )
        _execute_media_copies(planned_media, progress_callback)
    return summary
