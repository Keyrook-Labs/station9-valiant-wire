"""SQLite persistence. Each operation owns a short-lived connection."""

import hashlib
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from .redaction import redact, redact_identifier, redact_payload
from .story import case_summary, heard_from, new_state

DEFAULT_PATH = Path(".cache/switchboard9.sqlite")
SCHEMA = """
CREATE TABLE IF NOT EXISTS callers (
    caller_hash TEXT PRIMARY KEY, call_count INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS transcripts (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_sid TEXT NOT NULL,
    turn_index INTEGER NOT NULL, role TEXT NOT NULL, extension TEXT NOT NULL,
    text TEXT NOT NULL, interrupted_tail TEXT, language TEXT NOT NULL,
    latency_ms INTEGER, created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS transcripts_caller ON transcripts(caller_hash, id);
CREATE TABLE IF NOT EXISTS protocol_events (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, direction TEXT NOT NULL,
    frame_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS protocol_caller ON protocol_events(caller_hash, id);
CREATE TABLE IF NOT EXISTS case_log (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_no INTEGER NOT NULL, kind TEXT NOT NULL,
    ref TEXT NOT NULL, via TEXT NOT NULL, previous TEXT, turn_id INTEGER, created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS case_log_caller ON case_log(caller_hash, id);
CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_window ON rate_limits(window_start);
CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


def hash_caller(number: str, salt: str) -> str:
    return hashlib.sha256(f"{salt}\0{number}".encode()).hexdigest()


def public_turn(row) -> dict:
    """A transcript row as the case API and console show it: only what the caller heard.

    The unheard tail of a cut line stays in SQLite. Readers get its length, never its words.
    """
    turn = dict(row)
    turn.pop("caller_hash", None)
    tail = turn.pop("interrupted_tail", None)
    turn.update(text=redact(turn["text"]), call_sid=redact_identifier(turn["call_sid"]),
                cut=tail is not None, unheard_chars=len(tail or ""))
    return turn


class Database:
    def __init__(self, path: str | Path | None = None, *, salt: str | None = None):
        self.path = Path(path or os.getenv("SWITCHBOARD_DB_PATH") or DEFAULT_PATH)
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            if salt is None:
                conn.execute("INSERT OR IGNORE INTO metadata VALUES ('caller_salt', ?)",
                             (secrets.token_hex(32),))
                salt = conn.execute("SELECT value FROM metadata WHERE key='caller_salt'").fetchone()[0]
        self.salt = salt

    @contextmanager
    def connect(self):
        conn = sqlite3.connect(self.path, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def identity(self, value: str, namespace: str = "phone") -> str:
        return hash_caller(f"{namespace}\0{value}", self.salt)

    @staticmethod
    def _load(conn, caller_hash: str) -> dict:
        row = conn.execute("SELECT state_json FROM callers WHERE caller_hash=?", (caller_hash,)).fetchone()
        return new_state() | (json.loads(row["state_json"]) if row else {})

    def load_state(self, caller_hash: str) -> dict:
        with self.connect() as conn:
            return self._load(conn, caller_hash)

    @staticmethod
    def _save(conn, caller_hash: str, state: dict) -> None:
        conn.execute("""
            INSERT INTO callers VALUES (?, ?, ?, ?)
            ON CONFLICT(caller_hash) DO UPDATE SET
                call_count=excluded.call_count, state_json=excluded.state_json, updated_at=excluded.updated_at
        """, (caller_hash, state["callCount"], json.dumps(state, ensure_ascii=False), time.time()))

    def start_call(self, caller_hash: str) -> dict:
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            state = self._load(conn, caller_hash)
            if state["callCount"]:
                state["previousCallSummary"] = case_summary(state)
            state.update(activeExtension="0", currentLanguage="en-US", vaultBuffer="")
            state["callCount"] += 1
            self._save(conn, caller_hash, state)
            return state

    def save_state(self, caller_hash: str, state: dict) -> None:
        with self.connect() as conn:
            self._save(conn, caller_hash, state)

    def append_turn(self, caller_hash: str, call_sid: str, turn_index: int, role: str,
                    extension: str, text: str, language: str, latency_ms: int | None = None) -> dict:
        with self.connect() as conn:
            row = conn.execute("""
                INSERT INTO transcripts
                    (caller_hash, call_sid, turn_index, role, extension, text, language, latency_ms, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
            """, (caller_hash, redact_identifier(call_sid), turn_index, role, extension, redact(text),
                  language, latency_ms, time.time())).fetchone()
            return dict(row)

    def update_turn(self, caller_hash: str, turn_id: int, text: str, tail: str | None = None) -> None:
        with self.connect() as conn:
            conn.execute("""
                UPDATE transcripts SET text=?, interrupted_tail=?
                WHERE id=? AND caller_hash=? AND role='assistant'
            """, (redact(text), redact(tail) if tail is not None else None, turn_id, caller_hash))

    def rewrite_tokens(self, caller_hash: str, tokens: dict[int, str]) -> list[dict]:
        """Cuts logged text frames back to what was heard. Returns the rewritten events."""
        events = []
        with self.connect() as conn:
            for event_id, token in tokens.items():
                row = conn.execute("""
                    SELECT * FROM protocol_events WHERE id=? AND caller_hash=? AND frame_type='text'
                """, (event_id, caller_hash)).fetchone()
                if not row:
                    continue
                payload = json.loads(row["payload_json"]) | {"token": redact(token), "unheard": True}
                conn.execute("UPDATE protocol_events SET payload_json=? WHERE id=?",
                             (json.dumps(payload, ensure_ascii=False), event_id))
                events.append(dict(id=row["id"], direction=row["direction"], frame_type="text",
                                   payload=payload, created_at=row["created_at"]))
        return events

    def log_frame(self, caller_hash: str, direction: str, frame: dict) -> dict:
        payload = redact_payload(frame)
        created_at = time.time()
        with self.connect() as conn:
            cursor = conn.execute("""
                INSERT INTO protocol_events (caller_hash, direction, frame_type, payload_json, created_at)
                VALUES (?, ?, ?, ?, ?)
            """, (caller_hash, direction, payload["type"], json.dumps(payload, ensure_ascii=False), created_at))
            return dict(id=cursor.lastrowid, direction=direction, frame_type=payload["type"],
                        payload=payload, created_at=created_at)

    def log_case(self, caller_hash: str, call_no: int, kind: str, ref: str, via: str, *,
                 previous: str | None = None, turn_id: int | None = None) -> None:
        """Files one patch, clue or contradiction, with the transcript row that carried it."""
        with self.connect() as conn:
            conn.execute("""
                INSERT INTO case_log (caller_hash, call_no, kind, ref, via, previous, turn_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (caller_hash, call_no, kind, ref, via, previous, turn_id, time.time()))

    def unfile_case(self, caller_hash: str, kind: str, ref: str, turn_id: int) -> None:
        """Takes back a clue the caller cut off before hearing."""
        with self.connect() as conn:
            conn.execute("DELETE FROM case_log WHERE caller_hash=? AND kind=? AND ref=? AND turn_id=?",
                         (caller_hash, kind, ref, turn_id))

    def audit_rows(self, caller_hash: str, frame_types: tuple[str, ...], limit: int):
        """Everything the audit export reads, from one consistent view of the case.

        Returns the state, the latest `limit` frames of the given types (oldest first, each with its call
        number), a count of every frame type, the case log and the transcript rows the log points to.
        """
        marks = ",".join("?" * len(frame_types))
        with self.connect() as conn:
            conn.execute("BEGIN")
            state = self._load(conn, caller_hash)
            frames = conn.execute(f"""
                SELECT * FROM (
                    SELECT id, direction, frame_type, payload_json, created_at,
                           SUM(frame_type = 'setup') OVER (ORDER BY id) AS call_no
                    FROM protocol_events WHERE caller_hash=?)
                WHERE frame_type IN ({marks}) ORDER BY id DESC LIMIT ?
            """, (caller_hash, *frame_types, limit)).fetchall()
            counts = conn.execute("""
                SELECT frame_type, COUNT(*) FROM protocol_events WHERE caller_hash=?
                GROUP BY frame_type ORDER BY frame_type
            """, (caller_hash,)).fetchall()
            log = conn.execute("SELECT * FROM case_log WHERE caller_hash=? ORDER BY id", (caller_hash,)).fetchall()
            exam = state["crossExam"]
            turns = conn.execute("""
                SELECT * FROM transcripts WHERE caller_hash=?
                    AND (id IN (SELECT turn_id FROM case_log WHERE caller_hash=?) OR id IN (?, ?))
            """, (caller_hash, caller_hash, exam["accusationTurn"], exam["admissionTurn"])).fetchall()
        return (state, [dict(row) for row in reversed(frames)], {row[0]: row[1] for row in counts},
                [dict(row) for row in log], {row["id"]: dict(row) for row in turns})

    def snapshot(self, caller_hash: str) -> tuple[dict, list[dict], list[dict]]:
        with self.connect() as conn:
            conn.execute("BEGIN")
            state = self._load(conn, caller_hash)
            # The latest 100 turns, plus any older line that filed a clue, so a lit proof keeps its line.
            turns = [public_turn(row) for row in conn.execute("""
                SELECT * FROM transcripts
                WHERE id IN (SELECT id FROM transcripts WHERE caller_hash=? ORDER BY id DESC LIMIT 100)
                   OR id IN (SELECT turn_id FROM case_log WHERE caller_hash=?)
                ORDER BY id
            """, (caller_hash, caller_hash)).fetchall()]
            filed = conn.execute("""
                SELECT turn_id, ref FROM case_log WHERE caller_hash=? AND kind='clue' AND turn_id IS NOT NULL
            """, (caller_hash,)).fetchall()
            # Text tokens would push setup, keys and language frames out of a plain "latest 100",
            # so the latest control frames are kept too. The inspector's telemetry reads them.
            events = [dict(row) for row in conn.execute("""
                SELECT id, direction, frame_type, payload_json, created_at FROM protocol_events
                WHERE id IN (SELECT id FROM protocol_events WHERE caller_hash=? ORDER BY id DESC LIMIT 100)
                   OR id IN (SELECT id FROM protocol_events WHERE caller_hash=? AND frame_type != 'text'
                             ORDER BY id DESC LIMIT 200)
                ORDER BY id
            """, (caller_hash, caller_hash)).fetchall()]
        # Where in its line each clue is first stated, so a console can show it no sooner than it is heard.
        for turn in turns:
            turn["establishes"] = {row["ref"]: heard_from(row["ref"], turn["text"])
                                   for row in filed if row["turn_id"] == turn["id"]}
        for event in events:
            event["payload"] = redact_payload(json.loads(event.pop("payload_json")))
        return state, turns, events

    def wire_stats(self, caller_hash: str, *, live: bool = False, now: float | None = None) -> dict:
        """Call figures over the whole case, not the capped snapshot window.

        A call runs from its setup frame to its last frame (the disconnect), or to `now` while live.
        """
        with self.connect() as conn:
            conn.execute("BEGIN")
            calls = conn.execute("""
                SELECT MIN(created_at) AS started, MAX(created_at) AS ended,
                       MAX(frame_type = 'setup' AND json_extract(payload_json, '$.signatureVerified') IS 1) AS verified
                FROM (SELECT frame_type, payload_json, created_at,
                             SUM(frame_type = 'setup') OVER (ORDER BY id) AS call_no
                      FROM protocol_events WHERE caller_hash=?)
                WHERE call_no > 0 GROUP BY call_no ORDER BY call_no
            """, (caller_hash,)).fetchall()
            keys = conn.execute("""
                SELECT json_extract(payload_json, '$.digit') FROM protocol_events
                WHERE caller_hash=? AND frame_type='dtmf' AND direction='inbound' ORDER BY id
            """, (caller_hash,)).fetchall()
            extensions = conn.execute("""
                SELECT DISTINCT extension FROM transcripts
                WHERE caller_hash=? AND role='assistant' ORDER BY extension
            """, (caller_hash,)).fetchall()
        seconds = sum(call["ended"] - call["started"] for call in calls)
        if live and calls:
            seconds += (time.time() if now is None else now) - calls[-1]["ended"]
        return dict(calls=len(calls), verifiedCalls=sum(call["verified"] for call in calls),
                    seconds=round(max(0.0, seconds), 1), dtmfKeys="".join(row[0] for row in keys),
                    extensions=[row[0] for row in extensions])

    def reset_session(self, caller_hash: str) -> None:
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("DELETE FROM transcripts WHERE caller_hash=?", (caller_hash,))
            conn.execute("DELETE FROM protocol_events WHERE caller_hash=?", (caller_hash,))
            conn.execute("DELETE FROM case_log WHERE caller_hash=?", (caller_hash,))
            conn.execute("DELETE FROM callers WHERE caller_hash=?", (caller_hash,))

    def probe_write(self) -> dict:
        """Non-polluting write check against SQLite WAL for GET /api/preflight."""
        try:
            conn = sqlite3.connect(self.path, timeout=5)
            try:
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                conn.execute("BEGIN IMMEDIATE")
                conn.execute("CREATE TEMP TABLE IF NOT EXISTS _preflight_probe (ok INTEGER)")
                conn.execute("INSERT INTO _preflight_probe VALUES (1)")
                conn.execute("DROP TABLE _preflight_probe")
                conn.rollback()
                return {"journal_mode": str(mode).lower(), "writable": True, "ready": True}
            finally:
                conn.close()
        except sqlite3.Error:
            return {"journal_mode": "unknown", "writable": False, "ready": False}

    def check_rate_limits(self, limits: dict[str, int], *, seconds: int = 3600,
                          now: int | None = None) -> tuple[bool, int]:
        """Reserve all budgets together using a fixed UTC window."""
        now = int(time.time()) if now is None else now
        window = now - now % seconds
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            for key, limit in limits.items():
                row = conn.execute("SELECT count, window_start FROM rate_limits WHERE key=?", (key,)).fetchone()
                if limit <= 0 or (row and row["window_start"] == window and row["count"] >= limit):
                    return False, window + seconds - now
            conn.executemany("""
                INSERT INTO rate_limits VALUES (?, 1, ?)
                ON CONFLICT(key) DO UPDATE SET
                    count=CASE WHEN window_start=excluded.window_start THEN count+1 ELSE 1 END,
                    window_start=excluded.window_start
            """, [(key, window) for key in limits])
            conn.execute("DELETE FROM rate_limits WHERE window_start < ?", (window - seconds,))
            return True, 0
