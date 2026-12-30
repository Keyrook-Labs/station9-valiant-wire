"""station9.audit/v1: one case's wire log and findings, redacted so the file can be shared."""

import hashlib
import json
import math
import time
from datetime import datetime, timezone

from . import story
from .db import Database
from .redaction import PHONE, REDACTED, redact, redact_identifier
from .telemetry import VoiceLatencyTracker

SCHEMA = "station9.audit/v1"
FRAME_LIMIT = 2000
# The ConversationRelay control frames an export lists, and the only payload fields it carries for each.
# Text tokens and audio cues are counted but not listed. Any other field on a frame is left out.
FRAME_FIELDS = {
    "setup": ("callSid", "sessionId", "signatureVerified"),
    "prompt": ("voicePrompt", "lang", "last"),
    "interrupt": ("utteranceUntilInterrupt", "durationUntilInterruptMs"),
    "language": ("ttsLanguage", "transcriptionLanguage", "ttsProvider", "voice"),
    "dtmf": ("digit",),
    "end": (),
    # Station 9 sends no `end` message: a call ends when its WebSocket closes, logged as `disconnect`.
    "disconnect": (),
}


def scrub(text: str, *, free_text: bool = True) -> str:
    """The storage redactor, run again on the way out so rows from older versions are covered too.

    Machine identifiers pass `free_text=False`, because their digit runs are not phone numbers.
    """
    return redact(text) if free_text else redact_identifier(text)


def case_ref(caller_hash: str) -> str:
    """A stable name for the case that cannot open it. The caller hash itself would."""
    return "case-" + hashlib.sha256(f"station9.audit\0{caller_hash}".encode()).hexdigest()[:12]


def iso(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def minutes(clock: str) -> int:
    hours, rest = clock.split(":")
    return int(hours) * 60 + int(rest)


def _field(name: str, value):
    """One allowlisted payload value. A caller can put anything on a frame, so only plain scalars pass."""
    if isinstance(value, str):
        return scrub(value, free_text=name != "callSid")
    if isinstance(value, bool):
        return value
    if name == "durationUntilInterruptMs" and isinstance(value, (int, float)) and math.isfinite(value):
        return value
    return None


def _frame(seq: int, row: dict, ref: str) -> dict:
    kind = row["frame_type"]
    payload = json.loads(row["payload_json"])
    fields = {name: _field(name, payload[name]) for name in FRAME_FIELDS[kind] if name in payload}
    if "sessionId" in fields:
        fields["sessionId"] = ref
    entry = {"seq": seq, "at": iso(row["created_at"]), "call": row["call_no"], "direction": row["direction"],
             "type": "end" if kind == "disconnect" else kind, "payload": fields}
    if kind == "disconnect":
        entry["wireType"] = kind
    return entry


def build_audit(db: Database, caller_hash: str, *, active: bool, version: str,
                latency: dict | None = None) -> dict:
    """The export for one case. Like the console, it states only what the case has earned."""
    state, frames, counts, log, turns = db.audit_rows(caller_hash, tuple(FRAME_FIELDS), FRAME_LIMIT)
    if latency is None:
        _, snap_turns, _ = db.snapshot(caller_hash)
        fallback = [turn["latency_ms"] for turn in snap_turns if turn["latency_ms"] is not None]
        latency = VoiceLatencyTracker().summary(fallback_ttft=fallback)
    ref = case_ref(caller_hash)
    unlocked = [clue for clue in state["unlockedClues"] if clue in story.CLUES]
    first: dict[tuple[str, str], dict] = {}
    for entry in log:
        first.setdefault((entry["kind"], entry["ref"]), entry)

    def when(entry: dict) -> dict:
        return {"at": iso(entry["created_at"]) if entry else None, "call": entry.get("call_no")}

    def line(entry: dict) -> dict | None:
        turn = turns.get(entry.get("turn_id"))
        # Only what the caller heard. A cut line says that it was cut, never what was lost.
        return turn and {
            "turnId": turn["id"], "at": iso(turn["created_at"]), "extension": turn["extension"],
            "language": turn["language"], "text": scrub(turn["text"]),
            "cut": turn["interrupted_tail"] is not None,
        }

    def progression(step: int, clue: str) -> dict:
        extension, title, description = story.CLUES[clue]
        entry = first.get(("clue", clue), {})
        return {"step": step, "clueId": clue, "exhibit": exhibit(clue),
                "title": title, "extension": extension, "description": description,
                **when(entry), "via": entry.get("via"), "line": line(entry)}

    def exhibit(clue: str) -> str:
        return f"EX-{list(story.CLUES).index(clue) + 1:02}"

    def quoted(turn_id: int | None) -> dict | None:
        return line({"turn_id": turn_id}) if turn_id is not None else None

    def cross_examination() -> dict | None:
        exam = state["crossExam"]
        if not exam["attempts"]:
            return None
        return {
            "status": exam["status"], "attempts": exam["attempts"], "bargeIn": exam["bargeIn"],
            "exhibits": [exhibit(clue) for clue in exam["cited"] if clue in unlocked],
            "accusation": quoted(exam["accusationTurn"]), "admission": quoted(exam["admissionTurn"]),
        }

    def contradiction() -> dict | None:
        name = story.VICTOR_CONTRADICTION
        if name not in state["contradictions"]:
            return None
        entry = first.get(("contradiction", name), {})
        accounts = [{
            "witness": witness, "clueId": clue, "onFile": clue in unlocked,
            "time": at if clue in unlocked else None,
            "account": account if clue in unlocked else None,
            "line": line(first.get(("clue", clue), {})) if clue in unlocked else None,
        } for witness, clue, at, account in story.TESTIMONY]
        verified = all(account["onFile"] for account in accounts)
        wipe, alibi = accounts
        return {
            "id": name,
            # "reply" is how cases saved before v1.8 recorded a confrontation.
            "trigger": {"barge_in": "barge_in", "accusation": "confrontation", "reply": "confrontation"}.get(
                entry.get("via")),
            **when(entry), "line": line(entry), "accounts": accounts, "verified": verified,
            "overlapMinutes": minutes(alibi["time"]) - minutes(wipe["time"]) if verified else None,
        }

    listed = sum(count for kind, count in counts.items() if kind in FRAME_FIELDS)
    return seal_audit({
        "schema": SCHEMA,
        "generatedAt": iso(time.time()),
        "service": {"title": story.TITLE, "version": version},
        "case": {
            "ref": ref, "solved": state["caseSolved"], "active": active, "calls": state["callCount"],
            "activeExtension": state["activeExtension"], "language": state["currentLanguage"],
            "trust": state["trust"], "suspicion": state["suspicion"],
            "interruptions": state["interruptionCount"],
        },
        "redaction": {
            "phoneNumbers": PHONE, "credentials": REDACTED,
            "identifiers": "The session id and caller hash are replaced by case.ref.",
            "frames": "Control frames and known fields only. wire.frameCounts counts every frame type.",
        },
        "wire": {
            **db.wire_stats(caller_hash, live=active),
            "frameCounts": counts,
            "truncated": listed > len(frames),
            "latency": latency,
        },
        "frames": [_frame(seq, row, ref) for seq, row in enumerate(frames, 1)],
        "clueProgression": [progression(step, clue) for step, clue in enumerate(unlocked, 1)],
        "contradiction": contradiction(),
        "crossExamination": cross_examination(),
        "channelPatches": [
            {**when(entry), "from": entry["previous"], "to": entry["ref"],
             "channel": story.CHARACTERS[entry["ref"]]["name"], "via": entry["via"]}
            for entry in log if entry["kind"] == "patch"
        ],
    })


def _canonical_audit_bytes(document: dict) -> bytes:
    payload = {k: v for k, v in document.items() if k != "integrity"}
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def seal_audit(document: dict) -> dict:
    """Attach a canonical SHA-256 tamper-evident integrity digest to a redacted case audit."""
    digest = hashlib.sha256(_canonical_audit_bytes(document)).hexdigest()
    return {**document, "integrity": {"algorithm": "SHA-256", "canonicalSha256": digest}}


def verify_audit_integrity(document: dict) -> bool:
    """Return True iff the case audit matches its canonical SHA-256 digest."""
    integrity = document.get("integrity")
    if not isinstance(integrity, dict) or integrity.get("algorithm") != "SHA-256":
        return False
    expected = integrity.get("canonicalSha256")
    if not isinstance(expected, str) or len(expected) != 64:
        return False
    return hashlib.sha256(_canonical_audit_bytes(document)).hexdigest() == expected
