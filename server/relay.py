"""Conversation Relay session engine and live console fan-out."""

import asyncio
import json
import logging
import re
import secrets
from collections import defaultdict
from contextlib import aclosing, suppress
from dataclasses import dataclass
from time import perf_counter

import anyio
import httpx
from fastapi import WebSocket, WebSocketDisconnect

from . import llm, story
from .db import Database, redact
from .twilio_security import is_e164

LOG = logging.getLogger(__name__)
SESSION_ID = re.compile(r"[A-Za-z0-9_+\-]{1,128}\Z")
CALLER_HASH = re.compile(r"[a-f0-9]{64}\Z")
SIM_PREFIX = "SIM-"
SIM_ID = re.compile(r"SIM-[A-Za-z0-9_+\-]{1,124}\Z")
MAX_FRAME_BYTES = 32_768
MAX_PROMPT_CHARS = 4_000


class ConsoleLiveHub:
    def __init__(self):
        self.subscribers: dict[str, set[asyncio.Queue]] = defaultdict(set)
        self.active: set[str] = set()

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
        for key in (session_id, "live"):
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
    if bare == "live" or CALLER_HASH.fullmatch(bare):
        return None
    return call_sid or SIM_PREFIX + secrets.token_hex(8), alias


def snapshot(db: Database, hub: ConsoleLiveHub, caller_hash: str) -> dict:
    state, turns, events = db.snapshot(caller_hash)
    latencies = [turn["latency_ms"] for turn in turns if turn["latency_ms"] is not None]
    return {
        "sessionId": caller_hash,
        "title": story.TITLE,
        "active": caller_hash in hub.active,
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
        "latency": {
            "samples": len(latencies),
            "lastTtftMs": latencies[-1] if latencies else None,
            "averageTtftMs": round(sum(latencies) / len(latencies), 1) if latencies else None,
        },
    }


async def serve_console(socket: WebSocket, db: Database, hub: ConsoleLiveHub, session_id: str,
                        *, subprotocol: str | None = None) -> None:
    await socket.accept(subprotocol=subprotocol)
    queue = hub.subscribe(session_id)

    async def send_updates():
        if session_id == "live":
            for active_id in sorted(hub.active):
                await socket.send_json(dict(type="state", sessionId=active_id,
                                            snapshot=snapshot(db, hub, active_id)))
        else:
            await socket.send_json(dict(type="state", sessionId=session_id,
                                        snapshot=snapshot(db, hub, session_id)))
        while True:
            message = await queue.get()
            if message["type"] == "resync":
                caller_hash = message["sessionId"]
                message = dict(type="state", sessionId=caller_hash, snapshot=snapshot(db, hub, caller_hash))
            await socket.send_json(message)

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
        hub.unsubscribe(session_id, queue)
        for task in tasks:
            task.cancel()
        with anyio.CancelScope(shield=True):
            await asyncio.gather(*tasks, return_exceptions=True)


@dataclass
class AssistantTurn:
    extension: str
    language: str
    text: str = ""
    tail: str | None = None
    row_id: int | None = None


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

    def broadcast(self) -> None:
        self.hub.publish(self.caller_hash, "state", snapshot=snapshot(self.db, self.hub, self.caller_hash))

    def log_frame(self, direction: str, frame: dict) -> None:
        event = self.db.log_frame(self.caller_hash, direction, frame)
        self.hub.publish(self.caller_hash, "protocol", event=event)

    async def send(self, frame: dict) -> None:
        await self.socket.send_json(frame)
        self.log_frame("outbound", frame)

    def persist_state(self) -> None:
        self.db.save_state(self.caller_hash, self.state)

    def file(self, actions: tuple[story.Action, ...], *, via: str, turn_id: int | None = None) -> None:
        """Applies story actions and logs each clue or contradiction they add, for the audit export."""
        clues, contradictions = set(self.state["unlockedClues"]), set(self.state["contradictions"])
        story.apply_actions(self.state, actions)
        added = ([("clue", ref) for ref in self.state["unlockedClues"] if ref not in clues]
                 + [("contradiction", ref) for ref in self.state["contradictions"] if ref not in contradictions])
        for kind, ref in added:
            self.db.log_case(self.caller_hash, self.state["callCount"], kind, ref, via, turn_id=turn_id)
        self.persist_state()

    def append_turn(self, role: str, extension: str, text: str, language: str, ttft: int | None = None) -> dict:
        self.turn_index += 1
        row = self.db.append_turn(self.caller_hash, self.call_sid, self.turn_index, role,
                                  extension, text, language, ttft)
        self.history.append(row)
        if len(self.history) > 100:
            self.history.pop(0)
        return row

    async def play(self, source: str) -> None:
        await self.send({"type": "play", "source": self.media_base + source,
                         "loop": 1 if self.twilio else False, "interruptible": True})

    async def language(self, target: str, *, refresh_voice: bool = False) -> None:
        changed = self.state["currentLanguage"] != target
        if not changed and not (self.twilio and refresh_voice):
            return
        frame = {"type": "language", "ttsLanguage": target, "transcriptionLanguage": target}
        if self.twilio:
            character = story.CHARACTERS[self.state["activeExtension"]]
            frame.update(ttsProvider="Google", voice=character["alternateVoice"] if target == "fr-FR" else character["voice"])
        await self.send(frame)
        story.apply_actions(self.state, (story.Action("switch_language", target),))
        self.persist_state()

    async def speak(self, reply: story.Reply, *, prompted: bool = False, started: float | None = None) -> None:
        started = perf_counter() if started is None else started
        for action in reply.actions:
            if action.kind == "switch_language":
                await self.language(str(action.value))
            elif action.kind == "play_audio":
                await self.play(str(action.value))
        extension = self.state["activeExtension"]
        language = self.state["currentLanguage"]
        turn = AssistantTurn(extension, language)
        self.assistant_turns.append(turn)
        if len(self.assistant_turns) > 20:
            self.assistant_turns.pop(0)
        ttft = None
        actions = ()
        completed = False
        try:
            async with aclosing(llm.stream_response(
                reply, self.history, client=self.client, language=language,
                character=story.CHARACTERS[extension]["name"],
                provider=None if prompted else "mock", mock_delay=0.018 if prompted else 0,
            )) as stream:
                async for item in stream:
                    if isinstance(item, tuple):
                        actions = item
                        continue
                    if prompted and ttft is None:
                        ttft = round((perf_counter() - started) * 1000)
                    await self.send({"type": "text", "token": item, "last": False})
                    turn.text += item
            completed = True
        finally:
            if turn.text:
                row = self.append_turn("assistant", extension, turn.text, language, ttft)
                turn.row_id = row["id"]
            # A clue is filed once its line is on the transcript, and before the end marker goes out
            # so readers can immediately fetch final state. A cancelled reply files nothing.
            if completed:
                self.file(actions, via="reply", turn_id=turn.row_id)
            self.broadcast()
        await self.send({"type": "text", "token": "", "last": True})

    def start_generation(self, coroutine) -> None:
        self.generation = asyncio.create_task(coroutine)

    async def stop_generation(self) -> None:
        task, self.generation = self.generation, None
        if task:
            task.cancel()
            with suppress(asyncio.CancelledError, WebSocketDisconnect, OSError):
                await task

    async def patch(self, extension: str, *, via: str) -> None:
        self.transfer_armed = False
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
        # The handshake result is stamped on the logged frame so the inspector reports it from the wire.
        self.log_frame("inbound", {"type": "setup", "callSid": call_sid, "sessionId": caller_hash,
                                   "signatureVerified": self.twilio})
        self.db.log_case(caller_hash, self.state["callCount"], "patch", "0", "setup")
        self.broadcast()
        self.start_generation(self.open_call())
        return True

    async def open_call(self) -> None:
        await self.play("/audio/ring.wav")
        await self.speak(story.welcome(self.state))

    async def interrupt(self, frame: dict) -> None:
        await self.stop_generation()
        self.log_frame("inbound", frame)
        spoken = frame.get("utteranceUntilInterrupt", "")
        spoken = spoken if isinstance(spoken, str) else ""
        recent = [turn for turn in reversed(self.assistant_turns) if turn.row_id]
        target = next((turn for turn in recent if spoken and turn.text.startswith(spoken)), None)
        if target is None and recent:
            target = recent[0]
        self.state["interruptionCount"] += 1
        rollback = None
        if target and target.tail is None:
            matching = target.text.startswith(spoken)
            tail = target.text[len(spoken):] if matching else target.text
            target.text, target.tail = spoken, tail
            self.db.update_turn(self.caller_hash, target.row_id, spoken, tail)
            for row in self.history:
                if row["id"] == target.row_id:
                    row.update(text=redact(spoken), interrupted_tail=redact(tail))
                    break
            if target.extension == "2":
                self.viktor_interrupted = True
                self.file(story.viktor_contradiction(interrupted=True), via="barge_in", turn_id=target.row_id)
            rollback = dict(turnId=target.row_id, spokenPrefix=redact(spoken), interruptedTail=redact(tail))
        self.persist_state()
        self.hub.publish(self.caller_hash, "rollback", rollback=rollback,
                         interruptionCount=self.state["interruptionCount"])
        self.broadcast()

    async def submit_vault(self) -> None:
        await self.stop_generation()
        code = self.state["vaultBuffer"]
        self.state["vaultBuffer"] = ""
        reply = story.vault_reply(code)
        # A keypad submission is an immediate game action, even if audio is interrupted.
        self.file(reply.actions, via="dtmf")
        self.start_generation(self.speak(reply))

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
        if kind == "interrupt":
            await self.interrupt(frame)
            return True
        if kind == "prompt":
            prompt = frame.get("voicePrompt")
            if frame.get("last") is not False and isinstance(prompt, str) and prompt.strip():
                started = perf_counter()
                await self.stop_generation()
                lang = frame.get("lang", "")
                lang = {"en": "en-US", "fr": "fr-FR"}.get(lang, lang) if isinstance(lang, str) else ""
                lang = lang if lang in ("en-US", "fr-FR") else ""
                prompt = prompt[:MAX_PROMPT_CHARS]
                self.log_frame("inbound", {"type": kind, "voicePrompt": prompt, "lang": lang, "last": True})
                extension = self.state["activeExtension"]
                self.append_turn("user", extension, prompt, lang or self.state["currentLanguage"])
                target = story.transfer_target(prompt)
                if target is not None:
                    await self.patch(target, via="voice")
                else:
                    reply = story.mock_respond(prompt, self.state, language=lang,
                                               interrupted=extension == "2" and self.viktor_interrupted)
                    if extension == "2":
                        self.viktor_interrupted = False
                    self.start_generation(self.speak(reply, prompted=True, started=started))
                self.broadcast()
            else:
                self.log_frame("inbound", frame)
        elif kind == "dtmf":
            digit = frame.get("digit")
            if isinstance(digit, str) and len(digit) == 1 and digit in "0123456789*#":
                vault_digit = self.state["activeExtension"] == "3" and digit.isdigit() and not self.transfer_armed
                if not vault_digit:
                    await self.stop_generation()
                self.log_frame("inbound", {"type": kind, "digit": digit})
                await self.dtmf(digit)
        elif kind in ("error", "info"):
            self.log_frame("inbound", frame)
            if kind == "error":
                LOG.warning("Conversation Relay reported an error frame")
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
                    await self.stop_generation()
            finally:
                if self.caller_hash is not None:
                    self.hub.active.discard(self.caller_hash)
                    # The socket close is the only hang-up signal, and it ends the call's wire time.
                    self.log_frame("inbound", {"type": "disconnect"})
                    self.broadcast()
