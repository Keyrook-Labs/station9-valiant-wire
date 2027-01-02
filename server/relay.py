"""Conversation Relay session engine and live console fan-out."""

import asyncio
import json
import logging
import os
import re
import secrets
import unicodedata
from collections import defaultdict
from contextlib import aclosing, suppress
from dataclasses import dataclass, field
from math import isfinite
from time import monotonic, perf_counter

import anyio
import httpx
from fastapi import WebSocket, WebSocketDisconnect

from . import llm, story
from .audit import case_ref
from .db import Database
from .redaction import REDACTED, NumberHold, redact, redact_partial
from .telemetry import VoiceLatencyTracker
from .twilio_security import is_e164

LOG = logging.getLogger(__name__)
SESSION_ID = re.compile(r"[A-Za-z0-9_+\-]{1,128}\Z")
CALLER_HASH = re.compile(r"[a-f0-9]{64}\Z")
SIM_PREFIX = "SIM-"
SIM_ID = re.compile(r"SIM-[A-Za-z0-9_+\-]{1,124}\Z")
MAX_FRAME_BYTES = 32_768
MAX_PROMPT_CHARS = 4_000
DEFAULT_SILENCE_REPROMPT_SEC = 16.0
MAX_SILENCE_REPROMPTS = 2
SILENCE_CHECK_INS = {
    "0": "Station Nine—still on the line? Ask about the 21:14 radar gap or Bergen manifest, or press 1, 2, or 3 to patch an extension.",
    "1": "Moreau here in the archive—are you still on the line? Ask for the French cable or the Tape Four register.",
    "2": "Lind here—if you have a question about Pier Two, ask it. I have engines to watch.",
    "3": "Station Nine tape vault standing by. Key the four-digit clearance code, or press pound then an extension.",
}
MOREAU_CHECK_IN_FR = (
    "Allô ? Ici Moreau aux archives—vous êtes toujours sur la ligne ? "
    "Demandez le câble français ou le registre de la bande quatre."
)
# Console feeds: real phone calls, and (for an operator) every call, the browser simulator included.
PSTN_CHANNEL = "live"
ALL_CHANNEL = "live:all"
# Opaque read-only ids for watching a phone case without learning its caller hash.
VIEW_PREFIX = "live-"
VIEWS_KEPT = 500
# Twilio reports what it played when speech cuts it off, but not when a key press or hang-up does.
# Those are timed at a little under the Neural2 voices' pace, so doubt goes against the unheard fact.
SPEECH_RATE = 14.0
CUE_SECONDS = {"ring": 1.4, "patch_click": 0.35, "radio_static": 0.6, "vault_unlock": 0.9, "vault_denied": 0.45}
# How long after a line should have finished an interrupt may still be about it.
CUT_GRACE_SECONDS = 10.0
# Payload fields a public viewer never sees, whatever frame carries them.
PRIVATE_FIELDS = ("callSid", "accountSid", "parentCallSid", "from", "to", "forwardedFrom", "callerName",
                  "callerSession", "customParameters")


class ConsoleLiveHub:
    def __init__(self):
        self.subscribers: dict[str, set[asyncio.Queue]] = defaultdict(set)
        self.active: set[str] = set()
        # Cases whose current call is a real phone call: the only ones the live feed carries.
        self.pstn: set[str] = set()
        self.views: dict[str, str] = {}
        self._view_ids: dict[str, str] = {}
        self.telemetry: dict[str, VoiceLatencyTracker] = defaultdict(VoiceLatencyTracker)

    def view_id(self, caller_hash: str) -> str:
        """The read-only public name of a case, made on first use and kept while the server runs."""
        view = self._view_ids.get(caller_hash)
        if view is None:
            view = self._view_ids[caller_hash] = VIEW_PREFIX + secrets.token_hex(8)
            self.views[view] = caller_hash
            while len(self.views) > VIEWS_KEPT:
                oldest = next(iter(self.views))
                self._view_ids.pop(self.views.pop(oldest), None)
        return view

    def subscribe(self, session_id: str) -> asyncio.Queue:
        queue = asyncio.Queue(maxsize=256)
        self.subscribers[session_id].add(queue)
        return queue

    def unsubscribe(self, session_id: str, queue: asyncio.Queue) -> None:
        subscribers = self.subscribers[session_id]
        subscribers.discard(queue)
        if not subscribers:
            del self.subscribers[session_id]

    def publish(self, session_id: str, kind: str, **payload) -> None:
        message = dict(type=kind, sessionId=session_id, **payload)
        channels = (session_id, ALL_CHANNEL, PSTN_CHANNEL) if session_id in self.pstn else (session_id, ALL_CHANNEL)
        for key in channels:
            for queue in self.subscribers.get(key, ()):
                if queue.full():
                    while not queue.empty():
                        queue.get_nowait()
                    queue.put_nowait(dict(type="resync", sessionId=session_id))
                queue.put_nowait(message)


def resolve_session(db: Database, session_id: str) -> str:
    if CALLER_HASH.fullmatch(session_id):
        return session_id
    # `SIM-x` on the wire and `x` in the console are one simulator case. The hash test above must stay first:
    # a prefixed hash is only ever a simulator alias, never the case that hash names.
    return db.identity(session_id.removeprefix(SIM_PREFIX), "simulator")


def simulator_ids(frame: dict, params: dict) -> tuple[str, str | None] | None:
    """The call id and case alias a simulator's setup frame may claim, or None to refuse it.

    A simulator is any connection without a verified Twilio signature. Every id it names must be empty or
    start with SIM-, so it can never present a real CallSid or any other Twilio identifier.
    """
    claimed = [frame.get("callSid"), frame.get("sessionId"), params.get("sessionId")]
    if any(value not in (None, "") and not (isinstance(value, str) and SIM_ID.fullmatch(value)) for value in claimed):
        return None
    call_sid, relay_session, case_alias = claimed
    alias = case_alias or relay_session or None
    bare = alias.removeprefix(SIM_PREFIX) if alias else ""
    if bare == PSTN_CHANNEL or bare.startswith(VIEW_PREFIX) or CALLER_HASH.fullmatch(bare):
        return None
    return call_sid or SIM_PREFIX + secrets.token_hex(8), alias


def snapshot(db: Database, hub: ConsoleLiveHub, caller_hash: str) -> dict:
    state, turns, events = db.snapshot(caller_hash)
    latencies = [turn["latency_ms"] for turn in turns if turn["latency_ms"] is not None]
    tracker = hub.telemetry.get(caller_hash)
    latency_summary = (tracker.summary(fallback_ttft=latencies) if tracker is not None
                       else VoiceLatencyTracker().summary(fallback_ttft=latencies))
    return {
        "sessionId": caller_hash,
        "caseRef": case_ref(caller_hash),
        "title": story.TITLE,
        "active": caller_hash in hub.active,
        "pstn": caller_hash in hub.pstn,
        "clearance": story.clearance(state),
        "wire": db.wire_stats(caller_hash, live=caller_hash in hub.active),
        "state": state,
        "characters": story.CHARACTERS,
        "clues": [
            {"id": clue_id, "extension": extension, "title": title,
             "status": "unlocked" if clue_id in state["unlockedClues"] else "locked",
             "unlocked": clue_id in state["unlockedClues"],
             "description": description if clue_id in state["unlockedClues"] else None}
            for clue_id, (extension, title, description) in story.CLUES.items()
        ],
        "transcripts": turns,
        "protocolEvents": events,
        "latency": latency_summary,
    }


def public_event(event: dict, view: str) -> dict:
    payload = {key: REDACTED if key in PRIVATE_FIELDS else value for key, value in event["payload"].items()}
    if "sessionId" in payload:
        payload["sessionId"] = view
    return event | {"payload": payload}


def public_snapshot(current: dict, view: str) -> dict:
    """A case for a read-only viewer: named by `view`, with no caller hash, CallSid or number in it."""
    return current | {
        "sessionId": view,
        "transcripts": [turn | {"call_sid": ""} for turn in current["transcripts"]],
        "protocolEvents": [public_event(event, view) for event in current["protocolEvents"]],
    }


def public_message(message: dict, view: str) -> dict:
    shown = message | {"sessionId": view}
    if "snapshot" in shown:
        shown["snapshot"] = public_snapshot(shown["snapshot"], view)
    if "event" in shown:
        shown["event"] = public_event(shown["event"], view)
    if shown.get("rollback"):
        frames = [public_event(event, view) for event in shown["rollback"]["frames"]]
        shown["rollback"] = shown["rollback"] | {"frames": frames}
    return shown


async def serve_console(socket: WebSocket, db: Database, hub: ConsoleLiveHub, channel: str,
                        *, subprotocol: str | None = None, view: str | None = None, public: bool = False) -> None:
    """Streams one case (`channel` is its caller hash) or a live feed. `view` or `public` masks it."""
    await socket.accept(subprotocol=subprotocol)
    queue = hub.subscribe(channel)

    def state_message(caller_hash: str) -> dict:
        return dict(type="state", sessionId=caller_hash, snapshot=snapshot(db, hub, caller_hash))

    async def send(message: dict) -> None:
        name = view or (hub.view_id(message["sessionId"]) if public else None)
        await socket.send_json(public_message(message, name) if name else message)

    async def send_updates():
        if channel == PSTN_CHANNEL:
            initial = sorted(hub.active & hub.pstn)
        else:
            initial = sorted(hub.active) if channel == ALL_CHANNEL else [channel]
        for caller_hash in initial:
            await send(state_message(caller_hash))
        while True:
            message = await queue.get()
            if message["type"] == "resync":
                await send(dict(type="partial", sessionId=message["sessionId"], text=""))
                message = state_message(message["sessionId"])
            await send(message)

    async def read_until_disconnect():
        while (await socket.receive())["type"] != "websocket.disconnect":
            pass

    tasks = [asyncio.create_task(send_updates()), asyncio.create_task(read_until_disconnect())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, OSError):
        pass
    finally:
        hub.unsubscribe(channel, queue)
        for task in tasks:
            task.cancel()
        with anyio.CancelScope(shield=True):
            await asyncio.gather(*tasks, return_exceptions=True)


def heard_through(text: str, spoken: str) -> int | None:
    """Where in `text` the words Twilio reports as played end, or None if they are not in it."""
    if not spoken.strip():
        return None
    if text.startswith(spoken):
        return len(spoken)
    letters = [(folded, index) for index, char in enumerate(text)
               for folded in unicodedata.normalize("NFKC", char).casefold() if folded.isalnum()]
    wanted = "".join(char for char in unicodedata.normalize("NFKC", spoken).casefold() if char.isalnum())
    at = "".join(char for char, _ in letters).find(wanted) if wanted else -1
    return None if at < 0 else letters[at + len(wanted) - 1][1] + 1


def words_within(text: str, chars: int) -> int:
    """The end of the last whole word that fits in the first `chars` characters."""
    if chars >= len(text):
        return len(text)
    return max(text.rfind(" ", 0, max(chars, 0) + 1), 0)


@dataclass(eq=False)
class AssistantTurn:
    extension: str
    language: str
    text: str = ""
    tail: str | None = None
    row_id: int | None = None
    # (protocol event id, token) for every text frame, so a cut can be applied to the wire log too.
    tokens: list[tuple[int, str]] = field(default_factory=list)
    # What this line put on the case, which a cut before the fact takes back.
    filed: list[tuple[str, str]] = field(default_factory=list)
    admitted: bool = False
    silence_reprompt: bool = False
    # When the voice should start and finish this line, for cuts Twilio does not report.
    starts: float = 0.0
    ends: float = 0.0


class RelaySession:
    def __init__(self, socket: WebSocket, db: Database, hub: ConsoleLiveHub,
                 client: httpx.AsyncClient, *, twilio: bool, media_base: str):
        self.socket = socket
        self.db = db
        self.hub = hub
        self.client = client
        self.twilio = twilio
        self.media_base = media_base
        self.caller_hash: str | None = None
        self.call_sid = ""
        self.state = story.new_state()
        self.turn_index = 0
        self.history: list[dict] = []
        self.assistant_turns: list[AssistantTurn] = []
        self.generation: asyncio.Task | None = None
        self.transfer_armed = False
        self.viktor_interrupted = False
        self.audio_clock = 0.0
        self.last_error_recovery_at = -1e9
        self.consecutive_error_recoveries = 0
        self.partial_on_wire = False
        self.last_caller_activity = monotonic()
        self.consecutive_silence_reprompts = 0
        self.active_speakers: set[str] = set()
        self.silence_changed = asyncio.Event()
        self.silence_task: asyncio.Task | None = None
        try:
            interval = float(os.getenv("SWITCHBOARD_SILENCE_REPROMPT_SEC", str(DEFAULT_SILENCE_REPROMPT_SEC)))
        except ValueError:
            interval = DEFAULT_SILENCE_REPROMPT_SEC
        self.silence_interval = interval if isfinite(interval) and interval >= 0 else DEFAULT_SILENCE_REPROMPT_SEC

    def broadcast(self) -> None:
        self.hub.publish(self.caller_hash, "state", snapshot=snapshot(self.db, self.hub, self.caller_hash))

    def log_frame(self, direction: str, frame: dict) -> dict:
        event = self.db.log_frame(self.caller_hash, direction, frame)
        self.hub.publish(self.caller_hash, "protocol", event=event)
        return event

    async def send(self, frame: dict) -> dict:
        await self.socket.send_json(frame)
        return self.log_frame("outbound", frame)

    def persist_state(self) -> None:
        self.db.save_state(self.caller_hash, self.state)

    def file(self, actions: tuple[story.Action, ...], *, via: str,
             turn_id: int | None = None) -> list[tuple[str, str]]:
        """Applies story actions and logs each clue or contradiction they add, for the audit export."""
        clues, contradictions = set(self.state["unlockedClues"]), set(self.state["contradictions"])
        story.apply_actions(self.state, actions)
        added = ([("clue", ref) for ref in self.state["unlockedClues"] if ref not in clues]
                 + [("contradiction", ref) for ref in self.state["contradictions"] if ref not in contradictions])
        for kind, ref in added:
            self.db.log_case(self.caller_hash, self.state["callCount"], kind, ref, via, turn_id=turn_id)
        self.persist_state()
        return added

    def append_turn(self, role: str, extension: str, text: str, language: str, ttft: int | None = None) -> dict:
        self.turn_index += 1
        row = self.db.append_turn(self.caller_hash, self.call_sid, self.turn_index, role,
                                  extension, text, language, ttft)
        self.history.append(row)
        if len(self.history) > 100:
            self.history.pop(0)
        return row

    async def play(self, source: str) -> None:
        cue = source.rsplit("/", 1)[-1].removesuffix(".wav")
        self.audio_clock = max(monotonic(), self.audio_clock) + CUE_SECONDS.get(cue, 0.0)
        await self.send({"type": "play", "source": self.media_base + source,
                         "loop": 1 if self.twilio else False, "interruptible": True})

    async def language(self, target: str, *, refresh_voice: bool = False) -> None:
        changed = self.state["currentLanguage"] != target
        if not changed and not (self.twilio and refresh_voice):
            return
        frame = {"type": "language", "ttsLanguage": target, "transcriptionLanguage": target}
        if self.twilio:
            ext = self.state["activeExtension"]
            character = story.CHARACTERS[ext]
            tts_provider = os.getenv("TTS_PROVIDER", "").strip() or "Google"
            if target == "fr-FR":
                voice = (os.getenv(f"TTS_VOICE_{ext}_FR", "").strip()
                         or os.getenv("TTS_VOICE_FR", "").strip()
                         or character["alternateVoice"])
            else:
                voice = (os.getenv(f"TTS_VOICE_{ext}", "").strip()
                         or os.getenv("TTS_VOICE_EN", "").strip()
                         or character["voice"])
            frame.update(ttsProvider=tts_provider, voice=voice)
        await self.send(frame)
        story.apply_actions(self.state, (story.Action("switch_language", target),))
        self.persist_state()

    async def say_token(self, turn: AssistantTurn, chunk: str) -> None:
        if not turn.text:
            turn.starts = max(monotonic(), self.audio_clock)
        event = await self.send({"type": "text", "token": chunk, "last": False})
        if turn.silence_reprompt and not turn.tokens:
            self.hub.telemetry[self.caller_hash].record_silence_reprompt()
        turn.tokens.append((event["id"], chunk))
        turn.text += chunk
        turn.ends = self.audio_clock = turn.starts + len(turn.text) / SPEECH_RATE

    async def speak(self, reply: story.Reply, *, prompted: bool = False, started: float | None = None,
                    via: str = "reply") -> None:
        started = perf_counter() if started is None else started
        for action in reply.actions:
            if action.kind == "switch_language":
                await self.language(str(action.value))
            elif action.kind == "play_audio":
                await self.play(str(action.value))
        extension = self.state["activeExtension"]
        language = self.state["currentLanguage"]
        turn = AssistantTurn(extension, language, silence_reprompt=via == "idle_reprompt")
        self.assistant_turns.append(turn)
        if len(self.assistant_turns) > 20:
            self.assistant_turns.pop(0)
        ttft = None
        actions = ()
        completed = False
        modelled = prompted and not reply.scripted
        hold = NumberHold()
        try:
            async with aclosing(llm.stream_response(
                reply, self.history, client=self.client, language=language,
                character=story.CHARACTERS[extension]["name"],
                provider=None if modelled else "mock", mock_delay=0.018 if prompted else 0,
            )) as stream:
                async for item in stream:
                    if isinstance(item, tuple):
                        actions = item
                        continue
                    if modelled and ttft is None:
                        ttft_ms = (perf_counter() - started) * 1000
                        ttft = round(ttft_ms)
                        self.hub.telemetry[self.caller_hash].record_ttft(ttft_ms)
                    if chunk := hold.push(item):
                        await self.say_token(turn, chunk)
            if chunk := hold.flush():
                await self.say_token(turn, chunk)
            completed = True
        finally:
            if turn.text:
                row = self.append_turn("assistant", extension, turn.text, language, ttft)
                turn.row_id = row["id"]
            if modelled and completed:
                self.hub.telemetry[self.caller_hash].record_turn((perf_counter() - started) * 1000)
            # A clue is filed once its line is on the transcript, and before the end marker goes out
            # so readers can immediately fetch final state. A cancelled reply files nothing.
            if completed:
                # A model can omit a fact even on a clean stream finish. Use the same
                # evidence threshold as a barge-in, independently for each clue.
                if modelled:
                    actions = tuple(action for action in actions
                                    if action.kind != "unlock_clue" or story.heard(action.value, turn.text))
                turn.filed = self.file(actions, via=via, turn_id=turn.row_id)
                if any(action.kind == "admit" for action in actions):
                    turn.admitted = True
                    self.state["crossExam"]["admissionTurn"] = turn.row_id
                    self.persist_state()
            self.broadcast()
        await self.send({"type": "text", "token": "", "last": True})
        self.audio_clock = max(self.audio_clock, monotonic())

    def start_generation(self, coroutine) -> None:
        self.generation = asyncio.create_task(coroutine)
        self.silence_changed.set()
        self.generation.add_done_callback(lambda _: self.silence_changed.set())

    async def stop_generation(self) -> None:
        task, self.generation = self.generation, None
        if task:
            task.cancel()
            with suppress(asyncio.CancelledError, WebSocketDisconnect, OSError):
                await task

    def clear_partial(self) -> None:
        if self.partial_on_wire:
            self.partial_on_wire = False
            self.hub.publish(self.caller_hash, "partial", text="")

    def caller_activity(self, *, finalized: bool) -> None:
        self.last_caller_activity = monotonic()
        if finalized:
            self.consecutive_silence_reprompts = 0
            self.clear_partial()
        self.silence_changed.set()

    def generating(self) -> bool:
        return self.generation is not None and not self.generation.done()

    def idle_reprompt(self) -> None:
        if self.generating() or self.consecutive_silence_reprompts >= MAX_SILENCE_REPROMPTS:
            return
        extension = self.state["activeExtension"]
        line = (MOREAU_CHECK_IN_FR if extension == "1" and self.state["currentLanguage"] == "fr-FR"
                else SILENCE_CHECK_INS[extension])
        self.consecutive_silence_reprompts += 1
        self.start_generation(self.speak(story.Reply(line, scripted=True), via="idle_reprompt"))

    async def watch_silence(self) -> None:
        while True:
            self.silence_changed.clear()
            if self.generating() or self.active_speakers or self.consecutive_silence_reprompts >= MAX_SILENCE_REPROMPTS:
                await self.silence_changed.wait()
                continue
            # TTS is queued ahead of playback. Give the caller the full interval after it ends.
            deadline = max(self.last_caller_activity, self.audio_clock) + self.silence_interval
            try:
                async with asyncio.timeout(max(0.0, deadline - monotonic())):
                    await self.silence_changed.wait()
            except TimeoutError:
                current_deadline = max(self.last_caller_activity, self.audio_clock) + self.silence_interval
                if not self.silence_changed.is_set() and monotonic() >= current_deadline - 0.005:
                    self.idle_reprompt()

    def withhold(self, turn: AssistantTurn) -> None:
        """Takes back whatever this line filed that its heard words do not state."""
        for kind, ref in list(turn.filed):
            if kind == "clue" and not story.heard(ref, turn.text):
                self.state["unlockedClues"].remove(ref)
                self.db.unfile_case(self.caller_hash, kind, ref, turn.row_id)
                turn.filed.remove((kind, ref))
                if ref == "blackbox_tape4":
                    self.state["caseSolved"] = False
        # An admission cut off before the reel number releases nothing: he has to say it again.
        if turn.admitted and "vault_suffix" not in self.state["unlockedClues"]:
            turn.admitted = False
            self.state["crossExam"].update(status="pending", admissionTurn=None)

    def cut(self, turn: AssistantTurn, heard_end: int) -> list[dict]:
        """Rolls a line back to what was heard: transcript, model history, case and wire log."""
        full = turn.text
        turn.text, turn.tail = full[:heard_end], full[heard_end:]
        self.db.update_turn(self.caller_hash, turn.row_id, turn.text, turn.tail)
        for row in self.history:
            if row["id"] == turn.row_id:
                row.update(text=redact(turn.text), interrupted_tail=redact(turn.tail))
                break
        self.withhold(turn)
        offset, rewrites = 0, {}
        for event_id, token in turn.tokens:
            if offset + len(token) > heard_end:
                rewrites[event_id] = token[:max(0, heard_end - offset)]
            offset += len(token)
        return self.db.rewrite_tokens(self.caller_hash, rewrites)

    def cut_unplayed(self) -> tuple[AssistantTurn | None, list[dict]]:
        """For a key press or hang-up on a phone call: cuts whatever the voice had not reached yet."""
        now, first, frames = monotonic(), None, []
        for turn in self.assistant_turns:
            if turn.row_id and turn.tail is None and turn.ends > now:
                reached = words_within(turn.text, int((now - turn.starts) * SPEECH_RATE))
                frames += self.cut(turn, reached)
                first = first or turn
        self.audio_clock = now
        return first, frames

    def publish_rollback(self, turn: AssistantTurn | None, frames: list[dict], *,
                         cutover_ms: float | None = None) -> None:
        rollback = turn and dict(turnId=turn.row_id, spokenPrefix=redact(turn.text),
                                 unheardChars=len(turn.tail or ""), frames=frames,
                                 **({"cutoverMs": cutover_ms} if cutover_ms is not None else {}))
        self.hub.publish(self.caller_hash, "rollback", rollback=rollback,
                         interruptionCount=self.state["interruptionCount"])

    async def patch(self, extension: str, *, via: str) -> None:
        self.transfer_armed = False
        self.viktor_interrupted = False
        self.active_speakers.discard("agentSpeaking")
        previous = self.state["activeExtension"]
        self.state.update(activeExtension=extension, vaultBuffer="")
        self.persist_state()
        self.db.log_case(self.caller_hash, self.state["callCount"], "patch", extension, via, previous=previous)
        await self.play("/audio/patch_click.wav")
        await self.language("en-US", refresh_voice=True)
        self.start_generation(self.speak(story.greeting(extension)))

    async def setup(self, frame: dict) -> bool:
        params = frame.get("customParameters")
        params = params if isinstance(params, dict) else {}
        number = frame.get("from")
        number = number if isinstance(number, str) and is_e164(number) else None
        if self.twilio:
            call_sid = frame.get("callSid")
            if not isinstance(call_sid, str) or not SESSION_ID.fullmatch(call_sid):
                return False
            supplied = params.get("callerSession")
            caller_hash = (supplied if isinstance(supplied, str) and CALLER_HASH.fullmatch(supplied)
                           else self.db.identity(number, "phone") if number
                           else self.db.identity(call_sid, "twilio-call"))
        else:
            claimed = simulator_ids(frame, params)
            if claimed is None:
                return False
            call_sid, alias = claimed
            if alias:
                caller_hash = resolve_session(self.db, alias)
            elif number:
                caller_hash = self.db.identity(number, "simulator-phone")
            else:
                caller_hash = resolve_session(self.db, call_sid)
        if caller_hash in self.hub.active:
            return False
        self.call_sid = call_sid
        self.state = self.db.start_call(caller_hash)
        self.caller_hash = caller_hash
        self.hub.active.add(caller_hash)
        # A Twilio call over the phone network, not the Voice SDK or SIP. Only these reach the live feed.
        if self.twilio and str(frame.get("callType") or "PSTN").upper() == "PSTN" and not any(
                str(frame.get(key) or "").startswith(("client:", "sip:")) for key in ("from", "to")):
            self.hub.pstn.add(caller_hash)
        else:
            self.hub.pstn.discard(caller_hash)
        # The handshake result is stamped on the logged frame so the inspector reports it from the wire.
        self.log_frame("inbound", {"type": "setup", "callSid": call_sid, "sessionId": caller_hash,
                                   "signatureVerified": self.twilio})
        self.db.log_case(caller_hash, self.state["callCount"], "patch", "0", "setup")
        self.broadcast()
        self.start_generation(self.open_call())
        if self.silence_interval:
            self.silence_task = asyncio.create_task(self.watch_silence(), name="station9-silence")
        return True

    async def open_call(self) -> None:
        await self.play("/audio/ring.wav")
        await self.speak(story.welcome(self.state))

    async def interrupt(self, frame: dict) -> None:
        cut_started = perf_counter()
        await self.stop_generation()
        self.log_frame("inbound", frame)
        spoken = frame.get("utteranceUntilInterrupt", "")
        spoken = spoken if isinstance(spoken, str) else ""
        now = monotonic()
        lines = [turn for turn in self.assistant_turns if turn.row_id]
        playing = [turn for turn in lines if turn.ends + CUT_GRACE_SECONDS > now] or lines[-1:]
        target, heard_end = next(
            ((turn, end) for turn in reversed(playing)
             if (end := heard_through(turn.text + (turn.tail or ""), spoken)) is not None),
            (lines[-1] if lines else None, 0))
        self.state["interruptionCount"] += 1
        frames: list[dict] = []
        if target and target.tail is None:
            frames = self.cut(target, heard_end)
            # Anything queued behind the interrupted line was never played at all.
            for turn in lines[lines.index(target) + 1:]:
                if turn.tail is None:
                    frames += self.cut(turn, 0)
            if target.extension == "2" and not target.silence_reprompt:
                self.viktor_interrupted = True
                self.file((story.Action("adjust_suspicion", 20),), via="barge_in", turn_id=target.row_id)
        else:
            target = None
        self.audio_clock = now
        self.persist_state()
        cutover_ms = self.hub.telemetry[self.caller_hash].record_barge_in_cutover((perf_counter() - cut_started) * 1000)
        self.publish_rollback(target, frames, cutover_ms=cutover_ms)
        self.broadcast()

    async def submit_vault(self) -> None:
        await self.stop_generation()
        code = self.state["vaultBuffer"]
        self.state["vaultBuffer"] = ""
        self.persist_state()
        # Like any other line, the verdict counts once it is delivered, and a cut takes it back.
        self.start_generation(self.speak(story.vault_reply(code, self.state), via="dtmf"))

    def judge(self, verdict: tuple[story.Action, ...], turn_id: int, *, barged: bool) -> None:
        """Records what an accusation established the moment it is made."""
        self.file(verdict, via="barge_in" if barged else "accusation", turn_id=turn_id)
        self.state["crossExam"]["accusationTurn"] = turn_id
        self.persist_state()

    async def dtmf(self, digit: str) -> None:
        if self.transfer_armed:
            self.transfer_armed = False
            if digit in story.CHARACTERS:
                await self.patch(digit, via="dtmf")
                return
        if self.state["activeExtension"] != "3":
            if digit in story.CHARACTERS:
                await self.patch(digit, via="dtmf")
            elif digit == "#":
                self.transfer_armed = True
            return
        if digit == "*":
            self.state["vaultBuffer"] = ""
        elif digit == "#":
            if self.state["vaultBuffer"]:
                await self.submit_vault()
            else:
                self.transfer_armed = True
        elif digit in "0123456789":
            self.state["vaultBuffer"] += digit
            if len(self.state["vaultBuffer"]) == 4:
                await self.submit_vault()
        self.persist_state()
        self.broadcast()

    async def dispatch(self, frame: dict) -> bool:
        kind = frame["type"]
        if self.caller_hash is None:
            return kind == "setup" and await self.setup(frame)
        if kind in ("dtmf", "interrupt") or (kind == "prompt" and frame.get("last") is not False):
            self.caller_activity(finalized=True)
        if kind == "interrupt":
            await self.interrupt(frame)
            return True
        if kind == "prompt":
            prompt = frame.get("voicePrompt")
            if frame.get("last") is False:
                if isinstance(prompt, str):
                    self.caller_activity(finalized=False)
                    safe_text = redact_partial(prompt)[:MAX_PROMPT_CHARS].strip()
                    self.partial_on_wire = bool(safe_text)
                    self.hub.publish(self.caller_hash, "partial", text=safe_text)
                return True
            if isinstance(prompt, str) and prompt.strip():
                self.consecutive_error_recoveries = 0
                started = perf_counter()
                await self.stop_generation()
                lang = frame.get("lang", "")
                lang = {"en": "en-US", "fr": "fr-FR"}.get(lang, lang) if isinstance(lang, str) else ""
                lang = lang if lang in ("en-US", "fr-FR") else ""
                safe_prompt = redact(prompt)[:MAX_PROMPT_CHARS]
                prompt = prompt[:MAX_PROMPT_CHARS]
                self.log_frame("inbound", {"type": kind, "voicePrompt": safe_prompt, "lang": lang, "last": True})
                extension = self.state["activeExtension"]
                said = self.append_turn("user", extension, safe_prompt, lang or self.state["currentLanguage"])
                target = story.transfer_target(prompt)
                if target is not None:
                    await self.patch(target, via="voice")
                else:
                    barged = extension == "2" and self.viktor_interrupted
                    reply = story.mock_respond(prompt, self.state, language=lang, interrupted=barged)
                    if extension == "2":
                        self.viktor_interrupted = False
                    if reply.verdict:
                        self.judge(reply.verdict, said["id"], barged=barged)
                    self.start_generation(self.speak(reply, prompted=True, started=started))
                self.broadcast()
            else:
                self.log_frame("inbound", frame)
        elif kind == "dtmf":
            digit = frame.get("digit")
            if isinstance(digit, str) and len(digit) == 1 and digit in "0123456789*#":
                self.consecutive_error_recoveries = 0
                vault_digit = self.state["activeExtension"] == "3" and digit.isdigit() and not self.transfer_armed
                if not vault_digit:
                    await self.stop_generation()
                self.log_frame("inbound", {"type": kind, "digit": digit})
                # A key press stops Twilio's voice but sends no interrupt. The simulator sends its own.
                if self.twilio:
                    turn, frames = self.cut_unplayed()
                    if turn:
                        self.persist_state()
                        self.publish_rollback(turn, frames)
                await self.dtmf(digit)
        elif kind in ("error", "info"):
            if kind == "error":
                # Mask the full description before clipping it, including partial SIDs
                # and digit runs embedded in provider diagnostics.
                description = redact(str(frame.get("description") or "line static"))
                safe_desc = re.sub(r"https?://\S+|\+?[0-9]{7,15}|(?:AC|CA|VX|SK)[0-9a-fA-F]{24,}",
                                   REDACTED, description)[:120]
                safe_code = frame.get("code") if isinstance(frame.get("code"), int) else None
                self.log_frame("inbound", {"type": "error", "code": safe_code, "description": safe_desc})
                LOG.warning("Conversation Relay reported an error frame")
                now_mono = monotonic()
                can_recover = (
                    (now_mono - self.last_error_recovery_at) >= 3.0
                    and self.consecutive_error_recoveries < 3
                )
                if can_recover:
                    self.last_error_recovery_at = now_mono
                    self.consecutive_error_recoveries += 1
                    self.hub.telemetry[self.caller_hash].record_error_recovery()
                    await self.stop_generation()
                    ext = self.state["activeExtension"]
                    lang = self.state["currentLanguage"]
                    if ext == "1" and lang == "fr-FR":
                        line = "Ici Moreau—la ligne a grésillé sur le poste d'archives. Veuillez répéter, s'il vous plaît."
                    elif ext == "1":
                        line = "Moreau here—your voice faded out on the archive line. Please repeat that."
                    elif ext == "2":
                        line = "Lind here—bad connection down in engineering. Say that again, and make it quick."
                    elif ext == "3":
                        line = "Station Nine tape vault. Line static detected. Key the four-digit vault code, or press pound then an extension."
                    else:
                        line = "Station Nine, Maren here—sea static broke you up on the trunk. Repeat that, or press 1, 2, or 3 to patch an extension."
                    self.start_generation(self.speak(story.Reply(line, scripted=True), via="error_recovery"))
                    self.broadcast()
            elif (self.socket.scope["path"] != "/ws/sim"
                  and frame.get("name") in ("agentSpeaking", "clientSpeaking")
                  and frame.get("value") in ("on", "off")):
                speaker, value = frame["name"], frame["value"]
                if value == "on":
                    self.active_speakers.add(speaker)
                else:
                    self.active_speakers.discard(speaker)
                    now = monotonic()
                    if speaker == "agentSpeaking":
                        if not self.generating():
                            self.audio_clock = now
                    else:
                        self.last_caller_activity = now
                self.silence_changed.set()
                self.log_frame("inbound", {"type": "info", "name": speaker, "value": value})
            elif frame.get("event") == "silence_timeout":
                if self.socket.scope["path"] == "/ws/sim":
                    self.idle_reprompt()
            else:
                self.log_frame("inbound", {"type": "info", "ignored": True})
        return True

    async def run(self) -> None:
        await self.socket.accept()
        try:
            while True:
                async def receive():
                    message = await self.socket.receive()
                    if message["type"] == "websocket.disconnect":
                        raise WebSocketDisconnect(message.get("code", 1000))
                    return message.get("text") if message.get("text") is not None else message.get("bytes", b"")

                raw = await asyncio.wait_for(receive(), 10) if self.caller_hash is None else await receive()
                if len(raw) > MAX_FRAME_BYTES:
                    await self.socket.close(code=1009)
                    break
                try:
                    frame = json.loads(raw)
                except (ValueError, RecursionError):
                    await self.socket.close(code=1007)
                    break
                if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
                    await self.socket.close(code=1007)
                    break
                if not await self.dispatch(frame):
                    await self.socket.close(code=1008)
                    break
        except TimeoutError:
            await self.socket.close(code=1008)
        except (WebSocketDisconnect, OSError):
            pass
        finally:
            try:
                with anyio.CancelScope(shield=True):
                    if self.silence_task:
                        self.silence_task.cancel()
                        with suppress(asyncio.CancelledError):
                            await self.silence_task
                    await self.stop_generation()
            finally:
                if self.caller_hash is not None:
                    self.clear_partial()
                    # A hang-up mid-sentence: the rest of the line was never heard.
                    if self.twilio and self.cut_unplayed()[0]:
                        self.persist_state()
                    self.hub.active.discard(self.caller_hash)
                    # The socket close is the only hang-up signal, and it ends the call's wire time.
                    self.log_frame("inbound", {"type": "disconnect"})
                    self.broadcast()
                    self.hub.pstn.discard(self.caller_hash)
