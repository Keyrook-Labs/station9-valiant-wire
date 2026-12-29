import asyncio
import json
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import aclosing
from time import time
from types import SimpleNamespace
from urllib.parse import quote
from xml.etree import ElementTree as ET

import httpx
import jwt
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from twilio.request_validator import RequestValidator

from server import audit as audit_export
from server import llm, story
from server import app as api
from server import db as database
from server.db import Database
from server.twilio_security import compute_twilio_signature, is_e164, verify_twilio_signature

BASE = "https://switchboard.example"
PHONE = "+12025550112"
OTHER = "+12025550113"
SECRET = "fixture-twilio-auth-token-at-least-32-bytes"
ACCOUNT = "AC" + "1" * 32
API_KEY = "SK" + "2" * 32
APP_SID = "AP" + "3" * 32
OUTBOUND_HEADERS = {"X-Outbound-Key": "fixture-outbound-key"}


@pytest.fixture(autouse=True)
def settings(monkeypatch, tmp_path):
    for key in (
        "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "TWILIO_API_KEY_SID",
        "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID", "OUTBOUND_API_KEY", "CONSOLE_API_KEY",
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OUTBOUND_GLOBAL_RATE_LIMIT_PER_HOUR",
        "OUTBOUND_RATE_LIMIT_PER_HOUR", "SWITCHBOARD_CALLER_SALT",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "switchboard.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "auto")
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "false")
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)


@pytest.fixture
def client():
    with TestClient(api.create_app()) as test_client:
        yield test_client


def setup_frame(sid="SIM-fixture", session="investigator", number=PHONE, **params):
    """The browser simulator's setup frame by default: SIM- ids only. Twilio tests pass their own CallSid."""
    if session:
        params["sessionId"] = f"SIM-{session}"
    return {"type": "setup", "callSid": sid, "from": number, "to": OTHER,
            "customParameters": params}


def speech(socket):
    frames = []
    for _ in range(200):
        frame = socket.receive_json()
        frames.append(frame)
        if frame["type"] == "text" and frame["last"]:
            assert frame["token"] == ""
            return "".join(item["token"] for item in frames[:-1] if item["type"] == "text"), frames
    pytest.fail("No final text frame")


def open_call(socket, **kwargs):
    socket.send_json(setup_frame(**kwargs))
    return speech(socket)


def prompt(socket, text, lang="en-US", *, last=True):
    socket.send_json({"type": "prompt", "voicePrompt": text, "lang": lang, "last": last})


def dial(socket, digits):
    for digit in digits:
        socket.send_json({"type": "dtmf", "digit": digit})


def state(client, session="investigator"):
    response = client.get(f"/api/state/{session}")
    assert response.status_code == 200
    return response.json()


def play_frames(frames):
    return [item["source"] for item in frames if item["type"] == "play"]


def expect_console(socket, predicate, limit=150):
    for _ in range(limit):
        item = socket.receive_json()
        if predicate(item):
            return item
    pytest.fail("Expected console event did not arrive")


def test_health_and_cors(client):
    response = client.get("/api/health", headers={"Origin": "http://localhost:5173"})
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Access-Control-Allow-Origin"] == "http://localhost:5173"
    assert response.json() == dict(status="ok", twilioConfigured=False, voiceSdkConfigured=False,
                                   outboundEnabled=False, phoneNumber=None, llmProvider="mock",
                                   activeCalls=0, version="1.7.0")
    assert client.get("/api/health", headers={"Origin": BASE}).headers["Access-Control-Allow-Origin"] == BASE
    assert "Access-Control-Allow-Origin" not in client.get(
        "/api/health", headers={"Origin": "https://elsewhere.example"}).headers
    preflight = client.options("/api/call/outbound", headers={
        "Origin": BASE, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "X-Outbound-Key",
    })
    assert preflight.status_code == 200
    assert preflight.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize("cue", ["ring", "patch_click", "radio_static", "vault_unlock", "vault_denied"])
def test_serves_existing_wav(client, cue):
    response = client.get(f"/audio/{cue}.wav")
    assert response.status_code == 200
    assert response.content.startswith(b"RIFF")
    assert response.content[8:12] == b"WAVE"


def test_twiml_structure(client):
    response = client.post("/twiml/voice", data={"From": PHONE})
    assert response.status_code == 200
    assert response.headers["Content-Type"].startswith("application/xml")
    relay = ET.fromstring(response.content).find("./Connect/ConversationRelay")
    assert relay is not None
    assert relay.attrib["url"] == "wss://switchboard.example/ws/relay"
    assert relay.attrib["dtmfDetection"] == relay.attrib["interruptible"] == "true"
    assert relay.attrib["welcomeGreeting"] == ""
    assert relay.attrib["voice"] == "en-US-Neural2-F"
    assert {element.attrib["code"] for element in relay.findall("Language")} == {"en-US", "fr-FR"}
    assert relay.find("Parameter") is None
    assert PHONE not in response.text


def test_signature_matches_twilio_sdk_and_handles_duplicates():
    params = httpx.QueryParams([("Digits", "2"), ("From", PHONE), ("Digits", "1"), ("Digits", "2")])
    url = BASE + "/twiml/voice?foo=%2B"
    expected = RequestValidator(SECRET).compute_signature(url, params)
    assert compute_twilio_signature(SECRET, url, params) == expected
    assert verify_twilio_signature(SECRET, url, params, expected)
    assert not verify_twilio_signature(SECRET, url, params, "wrong")
    assert not verify_twilio_signature(SECRET, url, params, "💡")


def test_signed_twiml_accepts_original_and_rejects_tampering(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    params = {"From": PHONE, "To": OTHER, "Direction": "inbound"}
    url = "/twiml/voice?source=a%2Bb"
    headers = {"X-Twilio-Signature": RequestValidator(SECRET).compute_signature(BASE + url, params)}
    assert client.post(url, data=params, headers=headers).status_code == 200
    assert client.post(url, data=params | {"From": OTHER}, headers=headers).status_code == 403
    assert client.post(url, data=params).status_code == 403


def test_explicit_signature_mode_fails_closed_without_token(client, monkeypatch):
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "true")
    assert client.post("/twiml/voice", data={"From": PHONE}).status_code == 403


def test_signed_twilio_relay_broadcasts_pstn_call(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-token")
    form = {"From": OTHER, "To": PHONE, "Direction": "outbound-api", "CallSid": "CA-live"}
    signature = compute_twilio_signature(SECRET, BASE + "/twiml/voice", form)
    response = client.post("/twiml/voice", data=form, headers={"X-Twilio-Signature": signature})
    caller_hash = ET.fromstring(response.content).find(".//Parameter").attrib["value"]
    assert caller_hash == client.app.state.db.identity(PHONE)
    ws_signature = compute_twilio_signature(SECRET, "wss://switchboard.example/ws/relay/", {})
    with client.websocket_connect("/ws/console/live", subprotocols=[
        "switchboard-console", "auth.fixture-console-token",
    ]) as console:
        assert console.accepted_subprotocol == "switchboard-console"
        with client.websocket_connect("/ws/relay", headers={"X-Twilio-Signature": ws_signature}) as relay:
            _, frames = open_call(relay, sid="CA-live", session=None, number=OTHER, callerSession=caller_hash)
            assert frames[0] == {"type": "play", "source": BASE + "/audio/ring.wav",
                                 "loop": 1, "interruptible": True}
            event = expect_console(console, lambda item: item["type"] == "state")
            assert event["sessionId"] == caller_hash
            assert event["snapshot"]["state"]["callCount"] == 1
            assert state(client, caller_hash)["active"] is True
            logged = state(client, caller_hash)["protocolEvents"]
            assert next(item for item in logged if item["frame_type"] == "setup")["payload"]["signatureVerified"] is True


def test_unsigned_pstn_rejected_but_local_simulator_can_connect(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/relay"):
        pass
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/relay", headers={"Origin": "https://evil.example"}):
        pass
    with client.websocket_connect("/ws/relay", headers={"Origin": "http://localhost:5173"}) as socket:
        _, frames = open_call(socket, callerSession=client.app.state.db.identity(PHONE))
        assert frames[0]["loop"] is False
        assert state(client)["state"]["callCount"] == 1
        assert state(client, client.app.state.db.identity(PHONE))["state"]["callCount"] == 0


def test_operator_console_requires_key(client):
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/console/live"):
        pass


def test_setup_streams_exact_text_and_tracks_latency(client):
    with client.websocket_connect("/ws/relay") as socket:
        heard, frames = open_call(socket)
        assert "Station Nine" in heard
        assert play_frames(frames) == ["/audio/ring.wav"]
        assert client.get("/api/health").json()["activeCalls"] == 1
        prompt(socket, "Tell me about the radar blackout and the Bergen crate.")
        heard, frames = speech(socket)
        assert "twenty-one fourteen" in heard
        assert "four-ton" in heard
        assert all(not item["last"] for item in frames[:-1] if item["type"] == "text")
        saved = state(client)
        assert saved["transcripts"][-1]["text"] == heard
        assert saved["transcripts"][-1]["latency_ms"] >= 0
        assert saved["latency"]["samples"] == 1
        assert saved["state"]["unlockedClues"] == ["logbook_gap", "manifest_weight"]
    assert client.get("/api/health").json()["activeCalls"] == 0


def test_partial_prompt_does_not_create_turn(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        prompt(socket, "partial", last=False)
        prompt(socket, "the manifest")
        heard, _ = speech(socket)
        assert "four-ton" in heard
        assert [record["text"] for record in state(client)["transcripts"] if record["role"] == "user"] == ["the manifest"]


def test_returning_phone_caller_persists_across_app_instances():
    for number in (1, 2):
        with TestClient(api.create_app()) as client:
            with client.websocket_connect("/ws/relay") as socket:
                heard, _ = open_call(socket, sid=f"SIM-fixture-{number}", session=None)
                if number == 1:
                    prompt(socket, "radar")
                    speech(socket)
                else:
                    assert "Welcome back" in heard
                    assert "radar blackout" in heard
                saved = state(client, quote(PHONE, safe=""))
                assert saved["state"]["callCount"] == number
                assert "logbook_gap" in saved["state"]["unlockedClues"]


def test_e164_identifiers_are_redacted_and_db_uses_wal(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, customerPhone=PHONE)
        prompt(socket, f"My number is {PHONE}. Where is the log?")
        speech(socket)
    saved = state(client)
    assert PHONE not in json.dumps(saved)
    assert OTHER not in json.dumps(saved)
    assert "[phone]" in json.dumps(saved)
    with client.app.state.db.connect() as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert PHONE not in repr(conn.execute("SELECT payload_json FROM protocol_events").fetchall()[0][0])
    assert PHONE.encode() not in client.app.state.db.path.read_bytes()


def test_mid_sentence_interrupt_cancels_stream_and_rolls_back_history(client, monkeypatch):
    observed_history = []
    cancelled = asyncio.Event()
    regular_stream = llm.stream_response
    started_prompt = "I was at Pier Two until twenty-one thirty."
    supplied_prefix = "I was at Pier"

    async def controlled_stream(reply, history, **kwargs):
        if reply.text == story.GREETINGS["2"] and kwargs["provider"] is None:
            try:
                yield started_prompt
                await asyncio.Event().wait()
            finally:
                cancelled.set()
            return
        observed_history.append([dict(turn) for turn in history])
        async with aclosing(regular_stream(reply, history, **kwargs)) as stream:
            async for chunk in stream:
                yield chunk

    monkeypatch.setattr(llm, "stream_response", controlled_stream)
    with client.websocket_connect("/ws/console/investigator") as console:
        console.receive_json()
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            dial(relay, "2")
            speech(relay)
            prompt(relay, "Where were you?")
            assert relay.receive_json() == {"type": "text", "token": started_prompt, "last": False}
            relay.send_json({"type": "interrupt", "utteranceUntilInterrupt": supplied_prefix,
                             "durationUntilInterruptMs": 480})
            event = expect_console(console, lambda item: item["type"] == "rollback")
            assert cancelled.is_set()
            tail = started_prompt[len(supplied_prefix):]
            assert event["rollback"]["spokenPrefix"] == supplied_prefix
            assert event["rollback"]["interruptedTail"] == tail
            saved = state(client)
            assert saved["transcripts"][-1]["text"] == supplied_prefix
            assert saved["transcripts"][-1]["interrupted_tail"] == tail
            assert saved["state"]["interruptionCount"] == 1
            assert saved["state"]["suspicion"] > 0
            assert saved["state"]["contradictions"] == ["viktor_timeline"]
            # He has not said the reel digits yet, so they are not on file.
            assert "vault_suffix" not in saved["state"]["unlockedClues"]
            prompt(relay, "What was that?")
            heard, _ = speech(relay)
            assert heard.startswith("You cut me off.")
            assert "vault_suffix" in state(client)["state"]["unlockedClues"]
            rollback = next(turn for turn in observed_history[-1] if turn["id"] == event["rollback"]["turnId"])
            assert rollback["text"] == supplied_prefix
            assert rollback["interrupted_tail"] == tail


def test_late_interrupt_rolls_back_a_finished_reply(client):
    with client.websocket_connect("/ws/console/investigator") as console:
        console.receive_json()
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            dial(relay, "2")
            alibi, _ = speech(relay)
            prefix = alibi.split(" checking", 1)[0]
            relay.send_json({"type": "interrupt", "utteranceUntilInterrupt": prefix})
            event = expect_console(console, lambda msg: msg["type"] == "rollback")
            assert event["rollback"]["interruptedTail"] == alibi[len(prefix):]
            assert state(client)["transcripts"][-1]["text"] == prefix


def test_dtmf_routes_all_extensions_and_voice_transfer(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        for digit in "1203":
            dial(socket, digit)
            heard, frames = speech(socket)
            assert heard == story.GREETINGS[digit]
            assert play_frames(frames) == ["/audio/patch_click.wav"]
            assert state(client)["state"]["activeExtension"] == digit
        dial(socket, "#1")
        assert speech(socket)[0] == story.GREETINGS["1"]
        prompt(socket, "Transfer me to Maren")
        assert speech(socket)[0] == story.GREETINGS["0"]


def test_moreau_switches_languages_and_unlocks_archive_clues(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "1")
        speech(socket)
        prompt(socket, "Bonjour, lisez le câble", "fr-FR")
        heard, frames = speech(socket)
        assert "soixante-quatorze" in heard
        assert frames[0] == {"type": "language", "ttsLanguage": "fr-FR", "transcriptionLanguage": "fr-FR"}
        assert play_frames(frames) == ["/audio/radio_static.wav"]
        prompt(socket, "English please. Who wiped Tape 4?", "fr-FR")
        heard, frames = speech(socket)
        assert "Harbor Engineering" in heard
        assert frames[0] == {"type": "language", "ttsLanguage": "en-US", "transcriptionLanguage": "en-US"}
        assert state(client)["state"]["unlockedClues"] == ["french_cable", "tape4_erasure"]
        prompt(socket, "French please")
        speech(socket)
        dial(socket, "2")
        _, frames = speech(socket)
        assert any(item.get("ttsLanguage") == "en-US" for item in frames)
        assert state(client)["state"]["currentLanguage"] == "en-US"


def test_viktor_confrontation_unlocks_suffix(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "2")
        speech(socket)
        prompt(socket, "You're lying. Tape 4 was erased at 21:22.")
        heard, _ = speech(socket)
        assert "one nine" in heard
        saved = state(client)["state"]
        assert "viktor_timeline" in saved["contradictions"]
        assert "vault_suffix" in saved["unlockedClues"]
        assert saved["suspicion"] == 30


def test_vault_rejects_wrong_pin_and_solves_case_on_correct_pin(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "3")
        speech(socket)
        dial(socket, "0000")
        heard, frames = speech(socket)
        assert "Access denied" in heard
        assert play_frames(frames) == ["/audio/vault_denied.wav"]
        assert state(client)["state"]["caseSolved"] is False
        dial(socket, "7419")
        heard, frames = speech(socket)
        assert play_frames(frames) == ["/audio/vault_unlock.wav"]
        assert "Case Solved!" in heard and "Viktor Lind" in heard
        saved = state(client)
        assert saved["state"]["caseSolved"] is True
        assert "blackbox_tape4" in saved["state"]["unlockedClues"]
        clue = next(clue for clue in saved["clues"] if clue["id"] == "blackbox_tape4")
        assert clue["unlocked"] and "21:22" in clue["description"]


def test_vault_star_clears_hash_submits_partial_and_hash_routes_when_empty(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "3")
        speech(socket)
        dial(socket, "00*74#")
        assert play_frames(speech(socket)[1]) == ["/audio/vault_denied.wav"]
        dial(socket, "001*7419")
        assert play_frames(speech(socket)[1]) == ["/audio/vault_unlock.wav"]
        dial(socket, "#0")
        assert speech(socket)[0] == story.GREETINGS["0"]
        assert state(client)["state"]["vaultBuffer"] == ""


def test_console_receives_setup_protocol_and_state(client):
    with client.websocket_connect("/ws/console/investigator") as console:
        initial = console.receive_json()
        assert initial["snapshot"]["state"]["callCount"] == 0
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            setup = expect_console(console, lambda msg: msg["type"] == "protocol")
            assert setup["event"]["frame_type"] == "setup"
            assert setup["event"]["direction"] == "inbound"
            assert setup["event"]["payload"]["signatureVerified"] is False
            assert "from" not in setup["event"]["payload"]
            live = expect_console(console, lambda msg: msg["type"] == "state")
            assert live["snapshot"]["state"]["callCount"] == 1
            play = expect_console(console, lambda msg: msg.get("event", {}).get("frame_type") == "play")
            assert play["event"]["payload"]["source"] == "/audio/ring.wav"


def test_relay_error_frame_is_logged_without_closing_socket(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        socket.send_json({"type": "error", "description": "fixture error"})
        dial(socket, "1")
        speech(socket)
        assert any(event["frame_type"] == "error" for event in state(client)["protocolEvents"])


def test_reset_clears_state_transcripts_and_protocol_events(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        prompt(socket, "radar")
        speech(socket)
        assert client.post("/api/session/investigator/reset").status_code == 409
    response = client.post("/api/session/investigator/reset")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    reset = response.json()
    assert reset["state"] == story.new_state()
    assert reset["transcripts"] == reset["protocolEvents"] == []
    assert all(clue["status"] == "locked" and clue["description"] is None for clue in reset["clues"])
    with client.websocket_connect("/ws/relay") as socket:
        assert "Welcome back" not in open_call(socket)[0]


def test_voice_token_missing_and_configured(client, monkeypatch):
    assert client.get("/api/twilio/token").json()["configured"] is False
    for key, value in {"TWILIO_ACCOUNT_SID": ACCOUNT, "TWILIO_API_KEY_SID": API_KEY,
                       "TWILIO_API_KEY_SECRET": SECRET, "TWILIO_TWIML_APP_SID": APP_SID}.items():
        monkeypatch.setenv(key, value)
    response = client.get("/api/twilio/token")
    assert response.headers["Cache-Control"] == "no-store"
    data = response.json()
    assert data["configured"] is True
    claims = jwt.decode(data["token"], SECRET, algorithms=["HS256"])
    assert claims["sub"] == ACCOUNT
    assert claims["grants"]["identity"] == data["identity"]
    assert claims["grants"]["voice"]["outgoing"]["application_sid"] == APP_SID
    assert 595 <= claims["exp"] - int(time()) <= 600


def test_outbound_disabled_and_requires_authorization(client, monkeypatch):
    assert client.post("/api/call/outbound", json={"to": PHONE}).status_code == 403
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    assert client.post("/api/call/outbound", json={"to": PHONE}).status_code == 403
    monkeypatch.setenv("OUTBOUND_API_KEY", OUTBOUND_HEADERS["X-Outbound-Key"])
    assert client.post("/api/call/outbound", json={"to": PHONE}, headers=OUTBOUND_HEADERS).status_code == 503


@pytest.mark.parametrize("number", ["12025550112", "+02025550112", "+1 202 555 0112", "+１２３", "+1234567890123456"])
def test_outbound_rejects_invalid_e164(client, monkeypatch, number):
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    assert not is_e164(number)
    assert client.post("/api/call/outbound", json={"to": number}, headers=OUTBOUND_HEADERS).status_code == 422


def test_outbound_rate_limit_per_ip_and_destination(client, monkeypatch):
    for key, value in {
        "OUTBOUND_CALL_ENABLED": "true", "OUTBOUND_API_KEY": OUTBOUND_HEADERS["X-Outbound-Key"],
        "OUTBOUND_RATE_LIMIT_PER_HOUR": "1", "TWILIO_ACCOUNT_SID": ACCOUNT,
        "TWILIO_AUTH_TOKEN": SECRET, "TWILIO_PHONE_NUMBER": OTHER,
    }.items():
        monkeypatch.setenv(key, value)
    calls = []
    monkeypatch.setattr(api, "start_outbound_call", lambda to, base: calls.append((to, base)) or "CA-outbound")
    response = client.post("/api/call/outbound", json={"to": PHONE}, headers=OUTBOUND_HEADERS)
    assert response.status_code == 201
    assert response.json() == {"callSid": "CA-outbound", "sessionId": client.app.state.db.identity(PHONE)}
    limited = client.post("/api/call/outbound", json={"to": OTHER}, headers=OUTBOUND_HEADERS)
    assert limited.status_code == 429 and int(limited.headers["Retry-After"]) > 0
    # A different ASGI peer is still limited for the original destination.
    other_peer = TestClient(client.app, client=("192.0.2.1", 5000))
    assert other_peer.post("/api/call/outbound", json={"to": PHONE}, headers=OUTBOUND_HEADERS).status_code == 429
    assert other_peer.post("/api/call/outbound", json={"to": OTHER}, headers=OUTBOUND_HEADERS).status_code == 201
    assert calls == [(PHONE, BASE), (OTHER, BASE)]


def test_rate_limits_atomic_under_contention(tmp_path):
    db = Database(tmp_path / "limits.sqlite")
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: db.check_rate_limits({"IP": 3, "destination": 8}, now=3601), range(24)))
    assert sum(allowed for allowed, _ in results) == 3
    assert db.check_rate_limits({"destination": 4}, now=3601) == (True, 0)
    assert db.check_rate_limits({"IP": 3}, now=7200) == (True, 0)


def test_provider_auto_and_explicit_fallback(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "auto")
    assert llm.select_provider() == "mock"
    monkeypatch.setenv("GEMINI_API_KEY", "fixture")
    assert llm.select_provider() == "gemini"
    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    assert llm.select_provider() == "openai"
    monkeypatch.setenv("LLM_PROVIDER", "anthropic")
    assert llm.select_provider() == "mock"


@pytest.mark.asyncio
@pytest.mark.parametrize("provider,events", [
    ("openai", [{"choices": [{"delta": {"content": "Radio "}}]},
                {"choices": [{"delta": {"content": "check."}, "finish_reason": "stop"}]}]),
    ("anthropic", [{"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Radio "}},
                   {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "check."}},
                   {"type": "message_stop"}]),
    ("gemini", [{"candidates": [{"content": {"parts": [{"text": "think", "thought": True}, {"text": "Radio "}]}}]},
                {"candidates": [{"content": {"parts": [{"text": "check."}]}, "finishReason": "STOP"}]}]),
])
async def test_sse_provider_streams_chunks_and_server_actions(monkeypatch, provider, events):
    monkeypatch.setenv(llm.PROVIDERS[provider][0], "fixture")
    body = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
    transport = httpx.MockTransport(lambda request: httpx.Response(200, text=body))
    actions = (story.Action("unlock_clue", "logbook_gap"),)
    async with httpx.AsyncClient(transport=transport) as client:
        chunks = [chunk async for chunk in llm.stream_response(
            story.Reply("Fixture", actions), [], language="en-US", character="Maren",
            client=client, provider=provider,
        )]
    assert chunks == ["Radio ", "check.", actions]


@pytest.mark.asyncio
async def test_provider_falls_back_to_mock_before_first_token(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    transport = httpx.MockTransport(lambda request: httpx.Response(503))
    async with httpx.AsyncClient(transport=transport) as client:
        chunks = [chunk async for chunk in llm.stream_response(
            story.Reply("Station Nine."), [], language="en-US", character="Maren",
            client=client, mock_delay=0, provider="openai",
        )]
    assert chunks == ["Station ", "Nine.", ()]


def test_https_voice_signature_can_omit_explicit_port(client, monkeypatch):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE + ":443")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    form = {"From": PHONE}
    signature = compute_twilio_signature(SECRET, BASE + "/twiml/voice", form)
    response = client.post("/twiml/voice", data=form, headers={"X-Twilio-Signature": signature})
    assert response.status_code == 200
    assert ET.fromstring(response.content).find(".//Parameter") is not None


def test_unsigned_demo_webhook_does_not_share_configured_pstn_console(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "false")
    response = client.post("/twiml/voice", data={"From": PHONE})
    assert response.status_code == 200
    assert ET.fromstring(response.content).find(".//Parameter") is None


def test_new_prompt_replaces_in_flight_generation(client, monkeypatch):
    stopped = asyncio.Event()
    regular_stream = llm.stream_response

    async def controlled_stream(reply, history, **kwargs):
        if reply.actions and reply.actions[0] == story.Action("unlock_clue", "logbook_gap"):
            try:
                yield "Before the distress call, "
                await asyncio.Event().wait()
            finally:
                stopped.set()
            return
        async with aclosing(regular_stream(reply, history, **kwargs)) as stream:
            async for item in stream:
                yield item

    monkeypatch.setattr(llm, "stream_response", controlled_stream)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        prompt(socket, "Radar")
        assert socket.receive_json()["token"] == "Before the distress call, "
        prompt(socket, "Manifest")
        heard, _ = speech(socket)
        assert stopped.is_set()
        assert "four-ton crate" in heard
        assert state(client)["state"]["unlockedClues"] == ["manifest_weight"]


def test_outbound_rest_request_targets_the_voice_webhook(monkeypatch):
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", ACCOUNT)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    monkeypatch.setenv("TWILIO_PHONE_NUMBER", OTHER)
    requests = []

    class FakeTwilioClient:
        def __init__(self, account, token, *, http_client):
            assert (account, token) == (ACCOUNT, SECRET)
            self.calls = self

        def create(self, **payload):
            requests.append(payload)
            return type("Call", (), {"sid": "CA-fixture"})()

    monkeypatch.setattr(api, "Client", FakeTwilioClient)
    assert api.start_outbound_call(PHONE, BASE) == "CA-fixture"
    assert requests == [{"to": PHONE, "from_": OTHER, "url": BASE + "/twiml/voice", "method": "POST"}]


def demo_lines():
    """The scripted lines of the web console's `?demo=1` guided replay, read from its source."""
    source = (api.ROOT / "web" / "src" / "demo.ts").read_text(encoding="utf-8")
    block = source.split("export const DEMO_LINES = {", 1)[1].split("};", 1)[0]
    lines = {key: value.replace("\\'", "'") for key, value in
             re.findall(r"(\w+): '((?:[^'\\]|\\.)*)'", block)}
    assert set(lines) == {"maren", "cable", "tape", "confront"}
    return lines


def test_guided_demo_script_solves_the_case_over_the_relay(client):
    lines = demo_lines()
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-1a2b3c4d")
        prompt(socket, lines["maren"])
        speech(socket)
        assert state(client, "demo-1a2b3c4d")["state"]["unlockedClues"] == ["logbook_gap", "manifest_weight"]

        dial(socket, "1")
        speech(socket)
        prompt(socket, lines["cable"])
        heard, frames = speech(socket)
        assert frames[0] == {"type": "language", "ttsLanguage": "fr-FR", "transcriptionLanguage": "fr-FR"}
        assert "soixante-quatorze" in heard
        prompt(socket, lines["tape"], "fr-FR")
        heard, frames = speech(socket)
        assert "bande quatre" in heard and not any(item["type"] == "language" for item in frames)

        dial(socket, "2")
        alibi, _ = speech(socket)
        prefix = alibi.split(" until", 1)[0]
        assert prefix.endswith("I was at Pier Two")
        socket.send_json({"type": "interrupt", "utteranceUntilInterrupt": prefix, "durationUntilInterruptMs": 4400})
        prompt(socket, lines["confront"])
        heard, _ = speech(socket)
        assert heard.startswith("You cut me off.") and "one nine" in heard

        dial(socket, "3")
        speech(socket)
        dial(socket, "7419")
        heard, _ = speech(socket)
        assert "Case Solved!" in heard
    saved = state(client, "demo-1a2b3c4d")
    assert saved["state"]["caseSolved"] is True
    assert saved["state"]["unlockedClues"] == list(story.CLUES)
    cut = next(turn for turn in saved["transcripts"] if turn["interrupted_tail"])
    assert cut["text"] == prefix and cut["interrupted_tail"].startswith(" until twenty-one thirty")
    assert [turn["language"] for turn in saved["transcripts"] if turn["role"] == "assistant"].count("fr-FR") == 2


def clue_facts():
    """The patterns the console uses to find the wire entry that revealed a clue, read from its source."""
    source = (api.ROOT / "web" / "src" / "investigation.ts").read_text(encoding="utf-8")
    block = source.split("export const CLUE_FACTS", 1)[1].split("};", 1)[0]
    return {clue: re.compile(pattern, re.IGNORECASE) for clue, pattern in re.findall(r"(\w+): /(.+)/i,", block)}


def test_console_clue_patterns_match_every_line_that_unlocks_a_clue():
    facts = clue_facts()
    assert set(facts) == set(story.CLUES)
    asked = {
        "0": ["What about the radar?", "What does the Bergen manifest say?"],
        "1": ["Read the cable, in English.", "Lisez le câble.", "Who wiped Tape 4? English please.",
              "Qui a effacé la bande quatre ?"],
        "2": ["You're lying about 21:22."],
    }
    replies = [(extension, story.mock_respond(text, story.new_state() | {"activeExtension": extension}))
               for extension, prompts in asked.items() for text in prompts]
    replies += [("2", story.greeting("2")), ("3", story.vault_reply(story.PIN))]
    unlocked = set()
    for extension, reply in replies:
        for action in reply.actions:
            if action.kind == "unlock_clue":
                assert story.CLUES[action.value][0] == extension
                assert facts[action.value].search(reply.text), (action.value, reply.text)
                unlocked.add(action.value)
    assert unlocked == set(story.CLUES)
    # Greetings only name topics. Viktor's is the exception: it states the alibi.
    for extension, line in story.GREETINGS.items():
        stated = [clue for clue, fact in facts.items() if story.CLUES[clue][0] == extension and fact.search(line)]
        assert stated == (["viktor_alibi"] if extension == "2" else [])


def test_snapshot_keeps_control_frames_behind_a_long_token_stream(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        for digit in "1201":
            dial(socket, digit)
            speech(socket)
    events = state(client)["protocolEvents"]
    assert sum(event["frame_type"] == "text" for event in events) <= 100 < len(events)
    assert events[0]["frame_type"] == "setup"
    assert [event["payload"]["digit"] for event in events if event["frame_type"] == "dtmf"] == list("1201")
    assert [event["id"] for event in events] == sorted({event["id"] for event in events})


def safe_digits():
    """The console's digit provenance table and statement patterns, read from its source."""
    source = (api.ROOT / "web" / "src" / "provenance.ts").read_text(encoding="utf-8")
    table = source.split("export const SAFE_DIGITS = [", 1)[1].split("] as const;", 1)[0]
    digits = re.findall(r"slot: '(D\d)', digit: '(\d)', clue: '(\w+)', extension: '(\d)'", table)
    block = source.split("export const DIGIT_STATEMENTS", 1)[1].split("};", 1)[0]
    facts = clue_facts()
    statements = {clue: re.compile(literal, re.IGNORECASE) if literal else facts[reference]
                  for clue, literal, reference in re.findall(r"(\w+): (?:/(.+)/i|CLUE_FACTS\.(\w+)),", block)}
    return digits, statements


def console_beats():
    """The console's milestone table, read from its source."""
    source = (api.ROOT / "web" / "src" / "demo.ts").read_text(encoding="utf-8")
    block = source.split("export const BEATS: readonly Beat[] = [", 1)[1].split("\n];", 1)[0]
    pattern = r"id: '(\w+)', label: '([^']+)'.*?unlocks: \[([^\]]*)\], focus: (null|'\w+'), compare: (true|false)"
    return [(beat, label, re.findall(r"'(\w+)'", unlocks), None if focus == "null" else focus.strip("'"),
             compare == "true") for beat, label, unlocks, focus, compare in re.findall(pattern, block, re.DOTALL)]


def guided_beats(socket):
    """Plays the guided replay script over the relay, yielding each beat id once it is complete."""
    lines = demo_lines()
    open_call(socket, session="demo-beats")
    prompt(socket, lines["maren"])
    speech(socket)
    yield "harbour"
    dial(socket, "1")
    speech(socket)
    prompt(socket, lines["cable"])
    speech(socket)
    prompt(socket, lines["tape"], "fr-FR")
    speech(socket)
    yield "lighthouse"
    dial(socket, "2")
    alibi, _ = speech(socket)
    socket.send_json({"type": "interrupt", "utteranceUntilInterrupt": alibi.split(" until", 1)[0],
                      "durationUntilInterruptMs": 4400})
    prompt(socket, lines["confront"])
    speech(socket)
    yield "contradiction"
    dial(socket, "3")
    speech(socket)
    dial(socket, "7419")
    speech(socket)
    yield "safe"


def test_safe_digit_provenance_matches_the_story():
    digits, statements = safe_digits()
    assert [slot for slot, *_ in digits] == ["D1", "D2", "D3", "D4"]
    assert "".join(digit for _, digit, *_ in digits) == story.PIN
    pairs = {}
    for _, digit, clue, extension in digits:
        assert story.CLUES[clue][0] == extension
        pairs[clue] = pairs.get(clue, "") + digit
    assert pairs == {"french_cable": "74", "vault_suffix": "19"}
    assert set(statements) == set(pairs)
    asked = {"french_cable": ["Read the cable, in English.", "Lisez le câble."],
             "vault_suffix": ["You're lying about 21:22."]}
    for clue, prompts in asked.items():
        extension = story.CLUES[clue][0]
        assert pairs[clue] in story.CLUES[clue][2]
        for text in prompts:
            reply = story.mock_respond(text, story.new_state() | {"activeExtension": extension})
            assert story.Action("unlock_clue", clue) in reply.actions
            assert statements[clue].search(reply.text), (clue, reply.text)
        # Picking up an extension never gives its digits away.
        assert not statements[clue].search(story.GREETINGS[extension])


def test_guided_script_puts_every_safe_digit_on_the_wire(client):
    digits, statements = safe_digits()
    with client.websocket_connect("/ws/relay") as socket:
        assert list(guided_beats(socket)) == ["harbour", "lighthouse", "contradiction", "safe"]
    saved = state(client, "demo-beats")
    for slot, _, clue, extension in digits:
        assert clue in saved["state"]["unlockedClues"], slot
        assert any(turn["role"] == "assistant" and turn["extension"] == extension
                   and statements[clue].search(turn["text"]) for turn in saved["transcripts"]), slot


def test_each_beat_lands_on_evidence_that_can_be_cross_highlighted(client):
    beats = console_beats()
    assert [label for _, label, *_ in beats] == [
        "Standby", "Harbour Check", "Lighthouse Signal", "Contradiction Caught", "Safe 7-4-1-9 Open"]
    assert beats[0][2:] == ([], None, False)
    facts, expected = clue_facts(), []
    with client.websocket_connect("/ws/relay") as socket:
        for (beat, _, unlocks, focus, compare), played in zip(beats[1:], guided_beats(socket)):
            assert beat == played
            expected += unlocks
            saved = state(client, "demo-beats")
            assert sorted(saved["state"]["unlockedClues"]) == sorted(expected)
            assert focus in unlocks
            extension = story.CLUES[focus][0]
            assert any(turn["role"] == "assistant" and turn["extension"] == extension
                       and facts[focus].search(turn["text"]) for turn in saved["transcripts"]), beat
            # The timeline strip opens only where the contradiction and both accounts are on file.
            if compare:
                assert "viktor_timeline" in saved["state"]["contradictions"]
                assert {"tape4_erasure", "viktor_alibi"} <= set(saved["state"]["unlockedClues"])
    assert sorted(expected) == sorted(story.CLUES)


def test_dossier_figures_while_in_progress_and_once_solved(client):
    assert state(client, "demo-beats")["wire"] == {
        "calls": 0, "verifiedCalls": 0, "seconds": 0, "dtmfKeys": "", "extensions": []}
    with client.websocket_connect("/ws/relay") as socket:
        beats = guided_beats(socket)
        assert next(beats) == "harbour"
        midway = state(client, "demo-beats")
        assert midway["wire"] | {"seconds": 0} == {
            "calls": 1, "verifiedCalls": 0, "seconds": 0, "dtmfKeys": "", "extensions": ["0"]}
        assert midway["wire"]["seconds"] > 0
        # Nothing the caller has not earned reaches the report.
        assert midway["state"]["caseSolved"] is False
        assert [clue["id"] for clue in midway["clues"] if clue["description"]] == ["logbook_gap", "manifest_weight"]
        list(beats)
        solved = state(client, "demo-beats")
        assert solved["state"]["caseSolved"] is True
        assert solved["state"]["interruptionCount"] == 1
        assert solved["wire"]["dtmfKeys"] == "1237419"
        assert solved["wire"]["extensions"] == ["0", "1", "2", "3"]
        assert solved["wire"]["seconds"] >= midway["wire"]["seconds"]
    closed = state(client, "demo-beats")
    assert closed["protocolEvents"][-1]["payload"] == {"type": "disconnect"}
    assert closed["wire"]["seconds"] >= solved["wire"]["seconds"]
    # The clock stops with the call.
    assert state(client, "demo-beats")["wire"] == closed["wire"]


def test_wire_time_sums_calls_and_runs_to_now_only_while_live(tmp_path, monkeypatch):
    db = Database(tmp_path / "wire.sqlite")
    clock = [0.0]
    monkeypatch.setattr(database, "time", SimpleNamespace(time=lambda: clock[0]))

    def at(moment, frame, caller="caller"):
        clock[0] = moment
        db.log_frame(caller, "inbound", frame)

    at(100, {"type": "setup", "signatureVerified": True})
    at(102, {"type": "dtmf", "digit": "1"})
    at(130, {"type": "disconnect"})
    at(500, {"type": "setup", "signatureVerified": False})
    # A field a caller sends on its own frame must not count as a verified signature.
    at(505, {"type": "info", "signatureVerified": True})
    at(510, {"type": "dtmf", "digit": "7"})
    at(900, {"type": "setup", "signatureVerified": True}, caller="someone-else")
    assert db.wire_stats("caller") == {
        "calls": 2, "verifiedCalls": 1, "seconds": 40.0, "dtmfKeys": "17", "extensions": []}
    assert db.wire_stats("caller", live=True, now=560)["seconds"] == 90.0


def states_reel_digits(turns):
    _, statements = safe_digits()
    return any(turn["role"] == "assistant" and turn["extension"] == "2"
               and statements["vault_suffix"].search(turn["text"] + (turn["interrupted_tail"] or "")) for turn in turns)


def test_reel_digits_are_filed_only_once_viktor_has_said_them(client):
    """D3 and D4 follow `vault_suffix`, so no console state may hold it without the line that states it."""
    states = []
    with client.websocket_connect("/ws/console/investigator") as console:
        console.receive_json()
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            dial(relay, "2")
            alibi, _ = speech(relay)
            relay.send_json({"type": "interrupt", "utteranceUntilInterrupt": alibi.split(" until", 1)[0]})
            expect_console(console, lambda msg: msg["type"] == "rollback")
            cut = state(client)
            assert cut["state"]["contradictions"] == ["viktor_timeline"]
            assert cut["state"]["suspicion"] == 20
            assert "vault_suffix" not in cut["state"]["unlockedClues"]
            assert not states_reel_digits(cut["transcripts"])
            prompt(relay, "What was that?")
            speech(relay)

            def filed(msg):
                if msg["type"] == "state":
                    states.append(msg["snapshot"])
                return msg["type"] == "state" and "vault_suffix" in msg["snapshot"]["state"]["unlockedClues"]

            expect_console(console, filed)
    assert all(states_reel_digits(item["transcripts"]) for item in states
               if "vault_suffix" in item["state"]["unlockedClues"])
    saved = state(client)
    # The confrontation after a cut adds no second penalty.
    assert saved["state"]["suspicion"] == 20
    assert states_reel_digits(saved["transcripts"])


def test_reply_cut_off_before_the_digits_files_nothing(client, monkeypatch):
    regular_stream = llm.stream_response

    async def controlled_stream(reply, history, **kwargs):
        if "one nine" in reply.text:
            yield "Who gave you that timestamp? "
            await asyncio.Event().wait()
        async with aclosing(regular_stream(reply, history, **kwargs)) as stream:
            async for item in stream:
                yield item

    monkeypatch.setattr(llm, "stream_response", controlled_stream)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "2")
        speech(socket)
        prompt(socket, "You're lying about 21:22.")
        assert socket.receive_json()["token"] == "Who gave you that timestamp? "
        dial(socket, "0")
        speech(socket)
    saved = state(client)
    assert "vault_suffix" not in saved["state"]["unlockedClues"]
    assert saved["state"]["contradictions"] == []


def test_snapshot_keeps_the_line_that_filed_a_clue_in_a_long_case(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        dial(socket, "2")
        speech(socket)
        prompt(socket, "You're lying about 21:22.")
        speech(socket)
    db = client.app.state.db
    caller = db.identity("investigator", "simulator")
    for index in range(120):
        db.append_turn(caller, "CA-fixture", 100 + index, "user", "2", "Still there?", "en-US")
    turns = state(client)["transcripts"]
    assert len(turns) > 100 and states_reel_digits(turns)
    assert [turn["id"] for turn in turns] == sorted({turn["id"] for turn in turns})


def audit(client, case="demo-beats"):
    response = client.get(f"/api/cases/{case}/audit")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    return response.json()


def test_audit_schema_for_a_solved_case(client):
    with client.websocket_connect("/ws/relay") as socket:
        assert list(guided_beats(socket)) == ["harbour", "lighthouse", "contradiction", "safe"]
    report = audit(client)
    assert list(report) == ["schema", "generatedAt", "service", "case", "redaction", "wire", "frames",
                            "clueProgression", "contradiction", "channelPatches"]
    assert report["schema"] == "station9.audit/v1"
    assert report["service"] == {"title": story.TITLE, "version": "1.7.0"}
    assert report["case"] == {
        "ref": report["case"]["ref"], "solved": True, "active": False, "calls": 1, "activeExtension": "3",
        "language": "en-US", "trust": 50, "suspicion": 20, "interruptions": 1}
    assert re.fullmatch(r"case-[0-9a-f]{12}", report["case"]["ref"])

    frames = report["frames"]
    assert {frame["type"] for frame in frames} == {"setup", "prompt", "interrupt", "language", "dtmf", "end"}
    assert [frame["seq"] for frame in frames] == list(range(1, len(frames) + 1))
    assert {frame["call"] for frame in frames} == {1}
    assert frames[0]["type"] == "setup" and frames[0]["payload"]["sessionId"] == report["case"]["ref"]
    assert frames[-1] == frames[-1] | {"type": "end", "wireType": "disconnect", "payload": {}}
    assert [frame["payload"]["digit"] for frame in frames if frame["type"] == "dtmf"] == list("1237419")
    switches = [(frame["direction"], frame["payload"]["ttsLanguage"]) for frame in frames if frame["type"] == "language"]
    assert switches == [("outbound", "fr-FR"), ("outbound", "en-US")]
    assert report["wire"]["frameCounts"]["text"] > 100 and report["wire"]["frameCounts"]["play"] > 0
    assert report["wire"]["truncated"] is False

    steps = report["clueProgression"]
    assert [step["clueId"] for step in steps] == list(story.CLUES)
    assert [step["step"] for step in steps] == list(range(1, 8))
    assert [step["exhibit"] for step in steps] == [f"EX-0{number}" for number in range(1, 8)]
    assert [step["via"] for step in steps] == ["reply"] * 6 + ["dtmf"]
    assert all(step["at"] and step["call"] == 1 for step in steps)
    facts = clue_facts()
    assert all(facts[step["clueId"]].search(step["line"]["text"] + (step["line"]["rolledBack"] or ""))
               for step in steps[:-1])
    assert steps[-1]["line"] is None

    proof = report["contradiction"]
    assert proof["trigger"] == "barge_in" and proof["verified"] is True and proof["overlapMinutes"] == 8
    assert proof["line"]["text"].endswith("I was at Pier Two")
    assert proof["line"]["rolledBack"].startswith(" until twenty-one thirty")
    assert [(item["witness"], item["time"], item["onFile"]) for item in proof["accounts"]] == [
        ("Moreau", "21:22", True), ("Viktor", "21:30", True)]

    patches = report["channelPatches"]
    assert [(patch["from"], patch["to"], patch["via"]) for patch in patches] == [
        (None, "0", "setup"), ("0", "1", "dtmf"), ("1", "2", "dtmf"), ("2", "3", "dtmf")]
    assert patches[2]["channel"] == "Viktor Lind"


def test_audit_states_only_what_the_case_has_earned(client):
    empty = audit(client)
    assert (empty["frames"], empty["clueProgression"], empty["contradiction"], empty["channelPatches"]) == (
        [], [], None, [])
    with client.websocket_connect("/ws/relay") as socket:
        beats = guided_beats(socket)
        assert next(beats) == "harbour"
        midway = audit(client)
        assert midway["case"]["active"] is True
        assert [step["clueId"] for step in midway["clueProgression"]] == ["logbook_gap", "manifest_weight"]
        assert midway["contradiction"] is None
        for spoiler in ("one nine", "21:22", "7419", "blackbox", "Beacon", "Pier"):
            assert spoiler not in json.dumps(midway), spoiler


def test_audit_holds_an_account_back_until_its_clue_is_on_file(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-beats")
        dial(socket, "2")
        speech(socket)
        prompt(socket, "You're lying.")
        speech(socket)
        prompt(socket, "Transfer me to Maren")
        speech(socket)
    report = audit(client)
    proof = report["contradiction"]
    assert proof["trigger"] == "confrontation" and proof["verified"] is False and proof["overlapMinutes"] is None
    assert proof["accounts"][0] == {"witness": "Moreau", "clueId": "tape4_erasure", "onFile": False,
                                    "time": None, "account": None, "line": None}
    assert report["channelPatches"][-1] | {"at": None} == {
        "at": None, "call": 1, "from": "2", "to": "0", "channel": "Maren Solberg", "via": "voice"}


def test_audit_masks_phone_numbers_and_credentials(client, monkeypatch):
    configured = {
        "TWILIO_ACCOUNT_SID": ACCOUNT, "TWILIO_AUTH_TOKEN": SECRET, "TWILIO_API_KEY_SID": API_KEY,
        "TWILIO_API_KEY_SECRET": "fixture-api-secret", "TWILIO_TWIML_APP_SID": APP_SID,
        "OPENAI_API_KEY": "fixture-openai", "ANTHROPIC_API_KEY": "fixture-anthropic",
        "GEMINI_API_KEY": "fixture-gemini", "OUTBOUND_API_KEY": "fixture-outbound-key",
        "CONSOLE_API_KEY": "fixture-console-key", "SWITCHBOARD_CALLER_SALT": "fixture-caller-salt",
    }
    for name, value in configured.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "false")
    shaped = [
        "sk-proj-" + "a1B2" * 8, "sk-ant-api03-" + "c3D4_" * 6, "AIza" + "e5F6g" * 7,
        "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJmaXh0dXJlIn0.c2lnbmF0dXJl", "9f" * 16, "AC" + "8" * 32,
        "Bearer abcdef123456.ghijkl",
    ]
    numbers = [PHONE, "+1 (202) 555-0112", "202-555-0112", "(202) 555 0112", "2025550112", "+47 12 34 56 78",
               "two zero two five five five zero one one two"]
    fragments = ["0112", "56 78", "five five five", "a1B2a1B2", "c3D4_c3D4", "e5F6g", "c2lnbmF0dXJl", "9f9f9f",
                 "8888", "ghijkl", *configured.values()]
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-beats", apiKey=SECRET)
        for index, text in enumerate(numbers + shaped + list(configured.values())):
            prompt(socket, f"Note {index}: {text} and the tape was wiped at 21:22.")
            speech(socket)
        socket.send_json({"type": "interrupt", "utteranceUntilInterrupt": f"{PHONE} {shaped[0]}",
                          "durationUntilInterruptMs": 900, "authToken": SECRET, "accountSid": ACCOUNT})
        socket.send_json({"type": "prompt", "voicePrompt": {"token": SECRET}, "lang": SECRET, "last": False,
                          "from": PHONE})
        socket.send_json({"type": "error", "description": f"{SECRET} {PHONE}"})
        dial(socket, "1")
        speech(socket)
    report = audit(client)
    text = json.dumps(report, ensure_ascii=False)
    for fragment in fragments:
        assert fragment not in text, fragment
    assert "[phone]" in text and "[redacted]" in text
    # The evidence itself survives.
    assert "wiped at 21:22" in text
    prompts = [frame["payload"]["voicePrompt"] for frame in report["frames"] if frame["type"] == "prompt"]
    assert all(line.startswith(f"Note {index}: ") for index, line in enumerate(prompts[:len(numbers)]))
    assert all("[phone]" in line for line in prompts[:len(numbers)])
    interrupt = next(frame for frame in report["frames"] if frame["type"] == "interrupt")
    assert set(interrupt["payload"]) == {"utteranceUntilInterrupt", "durationUntilInterruptMs"}
    caller = client.app.state.db.identity("demo-beats", "simulator")
    assert caller not in text and "demo-beats" not in text


# A hidden character splits a number or token on the wire without changing what a reader sees.
# Each entry maps what the caller sends to what the export must say in its place.
SPLIT_NUMBERS = {
    "+1\u200b4155550112": "[phone]",
    "+1\u200b415\u200b555\u200b0112": "[phone]",
    "+47\u00ad12\u00ad34\u00ad56\u00ad78": "[phone]",   # soft hyphens
    "+4712\u200b345678": "[phone]",
    "+1\u2060415555 0112": "[phone]",                   # word joiner, then a spoken space
    "+47\ufe0f12\ufe0f34\ufe0f56\ufe0f78": "[phone]",   # variation selectors
    "\uff0b\uff11\uff14\uff11\uff15\uff15\uff15\uff10\uff11\uff11\uff12": "[phone]",   # full-width
    "+4712 345 678": "[phone]",                         # no hidden character: write-time masking stopped at +4712
}
SPLIT_AT_EXPORT = {
    "202\ufeff555\ufeff0112": "[phone]",
    "t\u200bwo zero two five five five zero one one two": "[phone]",
    "ref\u200b2025550112": "ref\u200b[phone]",          # the hidden character is all that parts word and number
    "AC\u200b" + "8" * 32: "[redacted]",
    "AC" + "8" * 16 + "\ufeff" + "8" * 16: "[redacted]",
    "sk-proj-a1B2a1B2\u2060a1B2a1B2": "[redacted]",
    "eyJhbGciOiJIUzI1NiJ9.eyJpc3Mi\u200bOiJmaXh0dXJlIn0.c2lnbmF0dXJl": "[redacted]",
    "Bearer abc\u200bdef123456.ghijkl": "Bearer [redacted]",
    "fixture-\u00adconsole-key": "[redacted]",
}


def test_audit_masks_numbers_and_tokens_split_by_invisible_characters(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-key")
    cases = SPLIT_NUMBERS | SPLIT_AT_EXPORT
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-beats")
        for value in cases:
            prompt(socket, f"Note {value} end.")
            speech(socket)
        socket.send_json({"type": "interrupt",
                          "utteranceUntilInterrupt": "+1\u200b415\u200b555\u200b0112 AC\u200b" + "8" * 32})
        dial(socket, "1")
        speech(socket)
    frames = audit(client)["frames"]
    sent = [frame["payload"]["voicePrompt"] for frame in frames if frame["type"] == "prompt"]
    assert sent == [f"Note {masked} end." for masked in cases.values()]
    interrupt = next(frame for frame in frames if frame["type"] == "interrupt")
    assert interrupt["payload"]["utteranceUntilInterrupt"] == "[phone] [redacted]"
    # E.164-style numbers are masked before they are stored, so the console never holds them either.
    saved = state(client, "demo-beats")
    heard = [turn["text"] for turn in saved["transcripts"] if turn["role"] == "user"]
    assert heard[:len(SPLIT_NUMBERS)] == ["Note [phone] end."] * len(SPLIT_NUMBERS)
    logged = [event["payload"]["voicePrompt"] for event in saved["protocolEvents"] if event["frame_type"] == "prompt"]
    assert logged[:len(SPLIT_NUMBERS)] == heard[:len(SPLIT_NUMBERS)]


def test_audit_leaves_ordinary_english_and_french_exactly_as_sent(client):
    """Redaction reads a normalized copy of each line. None of that may show up in the line itself."""
    lines = [
        "The radar went dark at 21:14, six minutes before the distress call in 1987.",
        "Qui a effac\u00e9 la bande quatre\u202f? \u00c0 21\u00a0h\u00a022\u2026 n\u2019est-ce pas\u202f!",
        "\u00ab\u00a0Code soixante-quatorze. D\u00e9routez le Valiant vers la balise.\u00a0\u00bb \u2014 Moreau",
        "Un, deux, trois\u00a0: \ufb01le \u2116 7 lists 4 crates, 10\u2009000 crowns and an e\u0301quipage of 9\u00bd.",
        "A soft\u00adhyphen, a zero\u200bwidth space and \U0001f469\u200d\u2708\ufe0f stay as they came.",
    ]
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-beats")
        for line in lines:
            prompt(socket, line)
            speech(socket)
    frames = audit(client)["frames"]
    assert [frame["payload"]["voicePrompt"] for frame in frames if frame["type"] == "prompt"] == lines
    assert [turn["text"] for turn in state(client, "demo-beats")["transcripts"] if turn["role"] == "user"] == lines


def test_audit_masks_a_twilio_call_sid_and_keeps_simulator_ids(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    caller = client.app.state.db.identity("demo-beats", "simulator")
    with client.websocket_connect("/ws/relay", headers=twilio_headers()) as socket:
        open_call(socket, sid="CA" + "4" * 32, session=None, callerSession=caller)
    with client.websocket_connect("/ws/sim", headers=LOCAL) as socket:
        open_call(socket, sid="SIM-mj3k-12345678", session="demo-beats")
    report = audit(client)
    assert [frame["payload"]["callSid"] for frame in report["frames"] if frame["type"] == "setup"] == [
        "[redacted]", "SIM-mj3k-12345678"]
    assert [frame["call"] for frame in report["frames"] if frame["type"] == "setup"] == [1, 2]
    assert [patch["call"] for patch in report["channelPatches"]] == [1, 2]


def test_audit_caps_the_frame_list_and_says_so(client, monkeypatch):
    monkeypatch.setattr(audit_export, "FRAME_LIMIT", 3)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket, session="demo-beats")
        for digit in "1203":
            dial(socket, digit)
            speech(socket)
    report = audit(client)
    assert [frame["type"] for frame in report["frames"]] == ["dtmf", "dtmf", "end"]
    assert [frame["call"] for frame in report["frames"]] == [1, 1, 1]
    assert report["wire"]["truncated"] is True


@pytest.mark.parametrize("case", ["live", "no%20such%20case", "a" * 129])
def test_audit_rejects_bad_case_ids(client, case):
    assert client.get(f"/api/cases/{case}/audit").status_code == 404


def test_audit_is_empty_again_after_a_reset(client):
    with client.websocket_connect("/ws/relay") as socket:
        list(guided_beats(socket))
    assert audit(client)["channelPatches"]
    assert client.post("/api/session/demo-beats/reset").status_code == 200
    report = audit(client)
    assert (report["frames"], report["clueProgression"], report["channelPatches"]) == ([], [], [])


def test_audit_testimony_matches_the_console():
    source = (api.ROOT / "web" / "src" / "investigation.ts").read_text(encoding="utf-8")
    block = source.split("const TESTIMONY = [", 1)[1].split("] as const;", 1)[0]
    pattern = r"witness: '(\w+)', clue: '(\w+)', at: '([\d:]+)'"
    assert re.findall(pattern, block) == [(witness, clue, at) for witness, clue, at, _ in story.TESTIMONY]


LOCAL = {"Origin": "http://localhost:5173"}
CALL_SID = "CA" + "7" * 32


def twilio_headers():
    return {"X-Twilio-Signature": compute_twilio_signature(SECRET, "wss://switchboard.example/ws/relay", {})}


def refused(client, frame, path="/ws/sim", headers=None):
    """Sends one setup frame and returns the close code the server answers with."""
    with client.websocket_connect(path, headers=headers or {}) as socket:
        socket.send_json(frame)
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
    return closed.value.code


def stored_rows(client):
    with client.app.state.db.connect() as conn:
        return {table: conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in ("callers", "transcripts", "protocol_events", "case_log")}


@pytest.mark.parametrize("path", ["/ws/sim", "/ws/relay"])
@pytest.mark.parametrize("claim", [
    {"callSid": CALL_SID},
    {"callSid": "CA-fixture"},
    {"callSid": "sim-lowercase"},
    {"callSid": "SIM-"},
    {"callSid": "SIM-has space"},
    {"callSid": " SIM-padded"},
    {"callSid": "SIM-" + "a" * 125},
    {"callSid": 7},
    {"callSid": False},
    {"callSid": ["SIM-list"]},
    {"callSid": "SIM-ok", "sessionId": "VX" + "1" * 32},
    {"callSid": "SIM-ok", "customParameters": {"sessionId": CALL_SID}},
    {"callSid": "SIM-ok", "customParameters": {"sessionId": "station9-1a2b3c4d"}},
    {"callSid": "SIM-ok", "sessionId": CALL_SID, "customParameters": {"sessionId": "SIM-fine"}},
    {"callSid": "SIM-ok", "customParameters": {"sessionId": "SIM-live"}},
    {"callSid": "SIM-ok", "customParameters": {"sessionId": "SIM-" + "a" * 64}},
    {"callSid": "SIM-ok", "customParameters": {"sessionId": "a" * 64}},
], ids=lambda claim: json.dumps(claim)[:60])
def test_simulator_setup_refuses_every_id_without_the_sim_prefix(client, path, claim):
    assert refused(client, {"type": "setup"} | claim, path) == 1008
    assert client.get("/api/health").json()["activeCalls"] == 0
    assert stored_rows(client) == {"callers": 0, "transcripts": 0, "protocol_events": 0, "case_log": 0}


@pytest.mark.parametrize("blank", [{}, {"callSid": ""}, {"callSid": None, "sessionId": "",
                                                        "customParameters": {"sessionId": ""}}])
def test_simulator_setup_without_ids_is_given_a_sim_one(client, blank):
    calls = []
    for _ in range(2):
        with client.websocket_connect("/ws/sim") as socket:
            socket.send_json({"type": "setup"} | blank)
            speech(socket)
            with client.app.state.db.connect() as conn:
                row = conn.execute("SELECT payload_json FROM protocol_events WHERE frame_type='setup' "
                                   "ORDER BY id DESC LIMIT 1").fetchone()
            calls.append(json.loads(row[0])["callSid"])
    assert all(re.fullmatch(r"SIM-[0-9a-f]{16}", sid) for sid in calls) and calls[0] != calls[1]
    # With no case named either, the generated id names a fresh case that the console can read.
    for sid in calls:
        assert state(client, sid)["state"]["callCount"] == 1


def test_sim_prefixed_alias_is_the_case_the_console_reads(client):
    with client.websocket_connect("/ws/console/station9-1a2b3c4d") as console:
        console.receive_json()
        with client.websocket_connect("/ws/sim", headers=LOCAL) as socket:
            open_call(socket, session="station9-1a2b3c4d")
            live = expect_console(console, lambda msg: msg["type"] == "state")
            assert live["snapshot"]["state"]["callCount"] == 1
            prompt(socket, "radar")
            speech(socket)
    for name in ("station9-1a2b3c4d", "SIM-station9-1a2b3c4d"):
        assert state(client, name)["state"]["unlockedClues"] == ["logbook_gap"]


def test_simulator_socket_admits_only_allowed_origins_and_is_never_twilio(client, monkeypatch):
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(
            "/ws/sim", headers={"Origin": "https://evil.example"}):
        pass
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/sim"):
        pass
    # A signature, even a matching one, does not turn the simulator socket into a Twilio one.
    signed = LOCAL | {"X-Twilio-Signature": compute_twilio_signature(SECRET, "wss://switchboard.example/ws/sim", {})}
    assert refused(client, setup_frame(sid=CALL_SID), headers=signed) == 1008
    with client.websocket_connect("/ws/sim", headers=signed) as socket:
        _, frames = open_call(socket)
        assert frames[0]["source"] == "/audio/ring.wav"
        setup = next(item for item in state(client)["protocolEvents"] if item["frame_type"] == "setup")
        assert setup["payload"]["signatureVerified"] is False


def test_simulator_cannot_hijack_a_live_twilio_call(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    victim = client.app.state.db.identity(PHONE)
    with client.websocket_connect("/ws/relay", headers=twilio_headers()) as phone:
        open_call(phone, sid=CALL_SID, session=None, callerSession=victim)
        prompt(phone, "radar")
        speech(phone)
        before = state(client, victim)
        rows = stored_rows(client)

        for claim in (setup_frame(sid=CALL_SID, session=None), setup_frame(sid=CALL_SID),
                      {"type": "setup", "callSid": "SIM-x", "customParameters": {"sessionId": victim}},
                      {"type": "setup", "callSid": "SIM-x", "customParameters": {"sessionId": f"SIM-{victim}"}},
                      {"type": "setup", "callSid": "SIM-x", "sessionId": CALL_SID}):
            for path in ("/ws/sim", "/ws/relay"):
                assert refused(client, claim, path, LOCAL) == 1008, (path, claim)
        assert stored_rows(client) == rows
        assert client.get("/api/health").json()["activeCalls"] == 1

        # A well-formed simulator call that borrows the caller's number and session hash gets its own case.
        with client.websocket_connect("/ws/sim", headers=LOCAL) as socket:
            open_call(socket, sid="SIM-intruder", session=None, number=PHONE, callerSession=victim)
            dial(socket, "1")
            speech(socket)
        after = state(client, victim)
        assert after["state"] == before["state"] and after["transcripts"] == before["transcripts"]
        assert after["protocolEvents"] == before["protocolEvents"] and after["active"] is True

        prompt(phone, "the manifest")
        assert "four-ton" in speech(phone)[0]
        assert state(client, victim)["state"]["callCount"] == 1


def test_case_brief_shares_the_wire_log_case_reference():
    # web/src/shortcuts.test.ts holds the console to the same value.
    assert audit_export.case_ref("a" * 64) == "case-49d5df266eef"


def test_case_brief_cable_on_file_is_the_story_cable():
    source = (api.ROOT / "web" / "src" / "caseBrief.ts").read_text(encoding="utf-8")
    block = source.split("export const CABLE_ON_FILE", 1)[1].split("};", 1)[0]
    cable = dict(re.findall(r"'(fr-FR|en-US)': '((?:[^'\\]|\\.)*)'", block))
    archive = story.new_state() | {"activeExtension": "1"}
    french = story.mock_respond("Lisez le câble.", archive).text
    english = story.mock_respond("Read the cable, in English.", archive).text
    assert cable["fr-FR"] in french
    for fact in ("seventy-four", "Valiant", "Beacon Sector"):
        assert fact in cable["en-US"] and fact in english
