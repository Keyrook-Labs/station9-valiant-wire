"""station9.audit/v1: one case's wire log and findings, redacted so the file can be shared."""

import hashlib
import json
import math
import os
import re
import time
from datetime import datetime, timezone

from . import story
from .db import PHONE_IN_TEXT, Database, mask

SCHEMA = "station9.audit/v1"
FRAME_LIMIT = 2000
REDACTED = "[redacted]"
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
SECRET_ENV = (
    "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET",
    "TWILIO_TWIML_APP_SID", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
    "OUTBOUND_API_KEY", "CONSOLE_API_KEY", "SWITCHBOARD_CALLER_SALT",
)
KEYS = re.compile(
    r"\bsk-[\w\-]{16,}"                   # OpenAI and Anthropic keys
    r"|\bAIza[\w\-]{30,}"                 # Google keys
    r"|\beyJ[\w\-]+\.[\w\-]+\.[\w\-]+"    # JWTs, such as a Voice SDK token
    r"|(?<![A-Za-z0-9])[A-Za-z0-9]{32,}(?![A-Za-z0-9])"   # Twilio SIDs, auth tokens, key secrets, hashes
)
AUTHORIZATION = re.compile(r"\b(bearer|basic)\s+(?=[\w.~+/=\-]*\d)[\w.~+/=\-]{12,}", re.IGNORECASE)
URL_LOGIN = re.compile(r"(?<=://)[^/\s:@]+:[^/\s@]+(?=@)")
# Speech-to-text writes numbers spaced, dashed or as words, not only in E.164.
DIGIT_WORD = (r"(?:zero|oh|one|two|three|four|five|six|seven|eight|nine"
              r"|zéro|un|deux|trois|quatre|cinq|sept|huit|neuf)")
PHONES = re.compile(
    r"(?<![\w+])(?:\+|\(\s?)?\d(?:[\s().\-]{0,2}\d){6,14}(?!\d)"
    rf"|\b{DIGIT_WORD}(?:[\s,.\-]+{DIGIT_WORD}){{6,}}\b", re.IGNORECASE)


def scrub(text: str, *, free_text: bool = True) -> str:
    """Masks configured secrets, anything shaped like a Twilio or LLM credential, and phone numbers.

    Each is found even when invisible characters split it or look-alike ones spell it (`db.mask`).
    Machine identifiers pass `free_text=False`, because their digit runs are not phone numbers.
    """
    rules = [(re.compile(re.escape(value)), REDACTED)
             for value in (os.getenv(name, "").strip() for name in SECRET_ENV) if len(value) >= 6]
    rules += [(URL_LOGIN, REDACTED), (AUTHORIZATION, rf"\1 {REDACTED}"), (KEYS, REDACTED), (PHONE_IN_TEXT, "[phone]")]
    if free_text:
        rules.append((PHONES, "[phone]"))
    return mask(text, *rules)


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


def build_audit(db: Database, caller_hash: str, *, active: bool, version: str) -> dict:
    """The export for one case. Like the console, it states only what the case has earned."""
    state, frames, counts, log, turns = db.audit_rows(caller_hash, tuple(FRAME_FIELDS), FRAME_LIMIT)
    ref = case_ref(caller_hash)
    unlocked = [clue for clue in state["unlockedClues"] if clue in story.CLUES]
    first: dict[tuple[str, str], dict] = {}
    for entry in log:
        first.setdefault((entry["kind"], entry["ref"]), entry)

    def when(entry: dict) -> dict:
        return {"at": iso(entry["created_at"]) if entry else None, "call": entry.get("call_no")}

    def line(entry: dict) -> dict | None:
        turn = turns.get(entry.get("turn_id"))
        return turn and {
            "turnId": turn["id"], "at": iso(turn["created_at"]), "extension": turn["extension"],
            "language": turn["language"], "text": scrub(turn["text"]),
            "rolledBack": scrub(turn["interrupted_tail"]) if turn["interrupted_tail"] else None,
        }

    def progression(step: int, clue: str) -> dict:
        extension, title, description = story.CLUES[clue]
        entry = first.get(("clue", clue), {})
        return {"step": step, "clueId": clue, "exhibit": f"EX-{list(story.CLUES).index(clue) + 1:02}",
                "title": title, "extension": extension, "description": description,
                **when(entry), "via": entry.get("via"), "line": line(entry)}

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
            "id": name, "trigger": {"barge_in": "barge_in", "reply": "confrontation"}.get(entry.get("via")),
            **when(entry), "line": line(entry), "accounts": accounts, "verified": verified,
            "overlapMinutes": minutes(alibi["time"]) - minutes(wipe["time"]) if verified else None,
        }

    listed = sum(count for kind, count in counts.items() if kind in FRAME_FIELDS)
    return {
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
            "phoneNumbers": "[phone]", "credentials": REDACTED,
            "identifiers": "The session id and caller hash are replaced by case.ref.",
            "frames": "Control frames and known fields only. wire.frameCounts counts every frame type.",
        },
        "wire": {**db.wire_stats(caller_hash, live=active), "frameCounts": counts, "truncated": listed > len(frames)},
        "frames": [_frame(seq, row, ref) for seq, row in enumerate(frames, 1)],
        "clueProgression": [progression(step, clue) for step, clue in enumerate(unlocked, 1)],
        "contradiction": contradiction(),
        "channelPatches": [
            {**when(entry), "from": entry["previous"], "to": entry["ref"],
             "channel": story.CHARACTERS[entry["ref"]]["name"], "via": entry["via"]}
            for entry in log if entry["kind"] == "patch"
        ],
    }
