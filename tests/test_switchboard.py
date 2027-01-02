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
from server import crossexam, llm, redaction, story
from server import app as api
from server import db as database
from server import relay as relaying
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
        "OUTBOUND_RATE_LIMIT_PER_HOUR", "SWITCHBOARD_CALLER_SALT", "PUBLIC_LIVE_VIEW",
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


# The winning cross-examination: the wipe from his terminal against his own account of Pier Two.
CROSS_EXAMINATION = ("You said you were on Pier Two until twenty-one thirty, "
                     "but Tape Four was wiped from your terminal at 21:22.")
CLEARANCE_STEPS = ("radar", "cable", "cross")


def hear(socket, text, lang="en-US"):
    prompt(socket, text, lang)
    return speech(socket)[0]


def patch(socket, extension):
    dial(socket, extension)
    return speech(socket)[0]


def earn_clearance(socket, *, without=()):
    """Gets what the vault demands, hearing each line out. Starts on extension 0 and ends on Viktor's."""
    if "radar" not in without:
        hear(socket, "What happened during the radar blackout?")
    patch(socket, "1")
    if "cable" not in without:
        hear(socket, "Read the cable, in English.")
    hear(socket, "Who wiped Tape 4? English please.")
    patch(socket, "2")
    if "cross" not in without:
        assert "one nine" in hear(socket, CROSS_EXAMINATION)


@pytest.fixture
def unpaced(monkeypatch):
    """The scripted provider without its per-token delay, for tests that send dozens of lines."""
    regular = llm.stream_response

    async def instant(reply, history, **kwargs):
        async with aclosing(regular(reply, history, **(kwargs | {"mock_delay": 0}))) as stream:
            async for item in stream:
                yield item

    monkeypatch.setattr(llm, "stream_response", instant)


def leave_vault(socket, extension):
    """Inside the vault a digit is part of a code: pound on an empty buffer, then the extension."""
    dial(socket, f"#{extension}")
    return speech(socket)[0]


def cut(socket, heard):
    socket.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 900})


def test_health_and_cors(client):
    response = client.get("/api/health", headers={"Origin": "http://localhost:5173"})
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Access-Control-Allow-Origin"] == "http://localhost:5173"
    assert response.json() == dict(status="ok", twilioConfigured=False, voiceSdkConfigured=False,
                                   outboundEnabled=False, phoneNumber=None, llmProvider="mock",
                                   activeCalls=0, version="2.6.0", liveView=True)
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
    assert relay.attrib["partialPrompts"] == "true"
    assert relay.attrib["partialPromptOnHangup"] == "false"
    assert relay.attrib["events"] == "speaker-events"
    assert relay.attrib["welcomeGreeting"] == ""
    assert relay.attrib["voice"] == "en-US-Neural2-F"
    assert {element.attrib["code"] for element in relay.findall("Language")} == {"en-US", "fr-FR"}
    assert {"Pier Two", "Tape Four", "Harbor Engineering"} <= set(relay.attrib["hints"].split(", "))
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


def closed_by_policy(client, path, **options):
    """True when the socket is accepted and then closed with 1008, which a browser can tell from a drop."""
    with client.websocket_connect(path, **options) as socket, pytest.raises(WebSocketDisconnect) as closed:
        socket.receive_json()
    return closed.value.code == 1008


def test_live_feed_needs_no_key_but_refuses_a_wrong_one(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-token")
    with client.websocket_connect("/ws/console/live"):
        pass
    assert closed_by_policy(client, "/ws/console/live", subprotocols=["auth.wrong"])
    monkeypatch.setenv("PUBLIC_LIVE_VIEW", "false")
    assert client.get("/api/health").json()["liveView"] is False
    assert closed_by_policy(client, "/ws/console/live")
    with client.websocket_connect("/ws/console/live", subprotocols=["auth.fixture-console-token"]):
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
        if reply.text.startswith("Where was I?"):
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
            patch(relay, "2")
            prompt(relay, "Where were you?")
            assert relay.receive_json() == {"type": "text", "token": started_prompt, "last": False}
            relay.send_json({"type": "interrupt", "utteranceUntilInterrupt": supplied_prefix,
                             "durationUntilInterruptMs": 480})
            event = expect_console(console, lambda item: item["type"] == "rollback")
            assert cancelled.is_set()
            tail = started_prompt[len(supplied_prefix):]
            assert event["rollback"]["spokenPrefix"] == supplied_prefix
            assert event["rollback"]["unheardChars"] == len(tail)
            assert "interruptedTail" not in event["rollback"] and "thirty" not in json.dumps(event)
            saved = state(client)
            assert saved["transcripts"][-1] | {"text": supplied_prefix, "cut": True, "unheard_chars": len(tail)} \
                == saved["transcripts"][-1]
            assert "interrupted_tail" not in saved["transcripts"][-1]
            assert saved["state"]["interruptionCount"] == 1
            assert saved["state"]["suspicion"] > 0
            # Cutting him off is pressure, not proof: nothing is established until he is cross-examined.
            assert saved["state"]["contradictions"] == []
            assert "vault_suffix" not in saved["state"]["unlockedClues"]
            prompt(relay, "What was that?")
            heard, _ = speech(relay)
            assert heard.startswith("You cut me off.") and "one nine" not in heard
            rollback = next(turn for turn in observed_history[-1] if turn["id"] == event["rollback"]["turnId"])
            assert rollback["text"] == supplied_prefix
            assert rollback["interrupted_tail"] == tail


def test_late_interrupt_rolls_back_a_finished_reply(client):
    with client.websocket_connect("/ws/console/investigator") as console:
        console.receive_json()
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            alibi = patch(relay, "2")
            prefix = alibi.split(" checking", 1)[0]
            cut(relay, prefix)
            event = expect_console(console, lambda msg: msg["type"] == "rollback")
            assert event["rollback"]["unheardChars"] == len(alibi) - len(prefix)
            saved = state(client)
            assert saved["transcripts"][-1]["text"] == prefix
            # "Until twenty-one thirty" was said before the cut, so the alibi stays on file.
            assert saved["state"]["unlockedClues"] == ["viktor_alibi"]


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


def test_viktor_rebuts_weak_accusations_and_names_the_missing_link(client):
    weak = [
        ("You're lying!", "Shouting isn't evidence", []),
        # Nobody has told this caller about the wipe yet: an unverified claim.
        ("You wiped Tape 4 at 21:22!", "Who told you that?", []),
        ("The radar blackout was your doing, liar.", "A radar blackout? None of that has my name on it.",
         ["logbook_gap"]),
        ("Tape Four was wiped from your terminal at 21:22.", "Put my own account against your clock",
         ["tape4_erasure"]),
        ("You said you were on Pier Two. You liar.", "nothing you've said puts me near any terminal",
         ["viktor_alibi"]),
    ]
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        patch(socket, "2")
        for attempt, (accusation, rebuttal, exhibits) in enumerate(weak, 1):
            if attempt == 3:
                patch(socket, "0")
                hear(socket, "radar")
                patch(socket, "2")
            if attempt == 4:
                patch(socket, "1")
                hear(socket, "Who wiped Tape 4? English please.")
                patch(socket, "2")
            heard = hear(socket, accusation)
            assert rebuttal in heard and "one nine" not in heard, heard
            exam = state(client)["state"]["crossExam"]
            assert (exam["status"], exam["attempts"], exam["cited"]) == ("rebuttal", attempt, exhibits)
        saved = state(client)["state"]
        assert saved["contradictions"] == [] and "vault_suffix" not in saved["unlockedClues"]

        heard = hear(socket, CROSS_EXAMINATION)
        assert "I was never on Pier Two" in heard and "It ends in one nine." in heard
        saved = state(client)["state"]
        assert saved["crossExam"]["status"] == "broken"
        assert saved["crossExam"]["cited"] == ["tape4_erasure", "viktor_alibi"]
        assert saved["contradictions"] == ["viktor_timeline"]
        assert "vault_suffix" in saved["unlockedClues"]
        assert hear(socket, "Say that again?").endswith("It ends in one nine.")  # the short reprise


@pytest.mark.parametrize("question", ["Where were you that night?", "What about the winch relays?",
                                      "Were you on Pier Two until 21:30?"])
def test_asking_viktor_about_his_night_is_not_an_accusation(client, question):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        patch(socket, "2")
        assert "I was at Pier Two until twenty-one thirty" in hear(socket, question)
    assert state(client)["state"]["crossExam"] == story.new_exam()


def test_viktor_only_complains_of_being_cut_off_when_he_was(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        alibi = patch(socket, "2")
        assert hear(socket, "What was that?").startswith("I'll say it once more. I was at Pier Two")
        cut(socket, alibi[:40])
        assert hear(socket, "Sorry, go on.").startswith("You cut me off. Let me finish.")


def test_an_alibi_cut_off_before_the_hour_cannot_be_cited_until_heard(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        patch(socket, "1")
        hear(socket, "Who wiped Tape 4? English please.")
        alibi = patch(socket, "2")
        cut(socket, alibi.split(" until", 1)[0])
        heard = hear(socket, CROSS_EXAMINATION)
        assert heard.startswith("Don't talk over me. You never heard me out.") and "one nine" not in heard
        saved = state(client)["state"]
        assert saved["crossExam"]["status"] == "rebuttal" and saved["crossExam"]["cited"] == ["tape4_erasure"]
        # He restated it and the caller heard him out, so now it counts.
        assert "viktor_alibi" in saved["unlockedClues"]
        assert "one nine" in hear(socket, CROSS_EXAMINATION)


@pytest.mark.parametrize("words,exhibits", [
    ("You were never on Pier 2 at 21:30", ("viktor_alibi",)),
    ("you said you were there till half past nine", ("viktor_alibi",)),
    ("you wiped it at nine twenty two", ("tape4_erasure",)),
    ("tape four, twenty one twenty two, your own key", ("tape4_erasure",)),
    ("the crate from Bergen and the radar", ("logbook_gap", "manifest_weight")),
    ("the coastguard cable, code 74", ("french_cable",)),
    ("The register says your terminal. Your alibi is a lie.", ("tape4_erasure", "viktor_alibi")),
    ("How are the pumps?", ()),
])
def test_cross_examination_reads_citations_in_the_callers_words(words, exhibits):
    assert crossexam.cited(words.casefold()) == exhibits


def test_vault_refuses_a_cold_pin_and_opens_only_after_a_real_deduction(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        patch(socket, "3")
        # Cold, on a fresh case: the right code and a wrong one get the same answer.
        for code in (story.PIN, "0000"):
            dial(socket, code)
            heard, frames = speech(socket)
            assert heard == story.LOCKOUT
            assert play_frames(frames) == ["/audio/vault_denied.wav"]
        saved = state(client)
        assert saved["state"]["caseSolved"] is False and saved["state"]["unlockedClues"] == []
        assert saved["clearance"] == dict(operatorLog=False, cableCode=False, reelNumber=False, crossExam=False)
        assert audit(client, "investigator")["case"]["solved"] is False
        dial(socket, "*#0")
        speech(socket)
        earn_clearance(socket)
        assert all(state(client)["clearance"].values())
        patch(socket, "3")
        dial(socket, "0000")
        heard, frames = speech(socket)
        assert "Access denied" in heard
        assert play_frames(frames) == ["/audio/vault_denied.wav"]
        assert state(client)["state"]["caseSolved"] is False
        dial(socket, story.PIN)
        heard, frames = speech(socket)
        assert play_frames(frames) == ["/audio/vault_unlock.wav"]
        assert "Case Solved!" in heard and "Viktor Lind" in heard
        saved = state(client)
        assert saved["state"]["caseSolved"] is True
        assert "blackbox_tape4" in saved["state"]["unlockedClues"]
        clue = next(clue for clue in saved["clues"] if clue["id"] == "blackbox_tape4")
        assert clue["unlocked"] and "21:22" in clue["description"]


@pytest.mark.parametrize("missing", CLEARANCE_STEPS)
def test_vault_stays_locked_while_any_prerequisite_is_missing(client, missing):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket, without=(missing,))
        patch(socket, "3")
        dial(socket, story.PIN)
        assert speech(socket)[0] == story.LOCKOUT
    assert state(client)["state"]["caseSolved"] is False


def test_a_vault_verdict_cut_off_before_the_finding_does_not_close_the_case(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket)
        patch(socket, "3")
        dial(socket, story.PIN)
        verdict = speech(socket)[0]
        cut(socket, verdict.split(" diverted", 1)[0])
        leave_vault(socket, "0")
        saved = state(client)
        assert saved["state"]["caseSolved"] is False
        assert "blackbox_tape4" not in saved["state"]["unlockedClues"]
        patch(socket, "3")
        dial(socket, story.PIN)
        speech(socket)
    assert state(client)["state"]["caseSolved"] is True


def test_vault_star_clears_hash_submits_partial_and_hash_routes_when_empty(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket)
        patch(socket, "3")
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


def test_error_description_is_redacted_before_logging_and_truncation(client, monkeypatch, caplog):
    key = "fixture-private-console-key"
    monkeypatch.setenv("CONSOLE_API_KEY", key)
    description = "Static near operator@example.test, +47 12 34 56 78".ljust(110) + key
    with client.websocket_connect("/ws/sim") as socket:
        open_call(socket)
        socket.send_json({"type": "error", "code": 64101, "description": description})
        assert "Maren here" in speech(socket)[0]
    assert "Conversation Relay" in caplog.text
    payload = next(event["payload"] for event in state(client)["protocolEvents"] if event["frame_type"] == "error")
    for surface in (caplog.text, stored_bytes(client), payload["description"]):
        assert "operator@" not in surface and "12 34 56" not in surface and key[:10] not in surface
    assert payload["description"].startswith("Static near [email], [phone]")
    assert len(payload["description"]) <= 120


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


def test_completed_model_reply_files_only_the_facts_it_spoke(client, monkeypatch):
    async def rephrase(client, provider, reply, history, language, character):
        if "four-ton" in reply.text and "radar" in reply.text:
            yield "The manifest omits a four-ton crate. "
            yield "I can't read the radar log."
        else:
            yield reply.text

    monkeypatch.setattr(llm, "select_provider", lambda: "openai")
    monkeypatch.setattr(llm, "remote_chunks", rephrase)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        assert "can't read" in hear(socket, "Check the radar and the manifest")
        saved = state(client)
        assert saved["clearance"]["operatorLog"] is False
        assert saved["state"]["unlockedClues"] == ["manifest_weight"]
        assert set(saved["transcripts"][-1]["establishes"]) == {"manifest_weight"}
        assert [step["clueId"] for step in audit(client, "investigator")["clueProgression"]] == ["manifest_weight"]
        assert "twenty-one fourteen" in hear(socket, "Read the radar log again")
        assert state(client)["clearance"]["operatorLog"] is True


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
    literal = r"'(?:[^'\\]|\\.)*'"
    lines = {key: "".join(part[1:-1] for part in re.findall(literal, value)).replace("\\'", "'")
             for key, value in re.findall(rf"(\w+): ((?:{literal}[\s+]*)+)", block)}
    assert set(lines) == {"maren", "cable", "tape", "bluff", "crossExam"}
    return lines


def demo_cut_ms(name):
    source = (api.ROOT / "web" / "src" / "demo.ts").read_text(encoding="utf-8")
    return int(re.search(rf"export const {name} = (\d+);", source)[1])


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
        prefix = alibi.split(" the winch", 1)[0]
        assert prefix.endswith("until twenty-one thirty, checking")
        # The replay cuts at 15 characters a second, late enough for the hour to have been said.
        assert story.heard("viktor_alibi", alibi[:int(demo_cut_ms("VIKTOR_CUT_MS") * 15 / 1000)])
        cut(socket, prefix)
        rebuttal = hear(socket, lines["bluff"])
        assert rebuttal.startswith("Don't talk over me.") and "one nine" not in rebuttal
        assert state(client, "demo-1a2b3c4d")["state"]["crossExam"]["status"] == "rebuttal"
        cut(socket, rebuttal.split(" was when", 1)[0])
        heard = hear(socket, lines["crossExam"])
        assert heard.startswith("Stop talking over me.") and "It ends in one nine." in heard
        exam = state(client, "demo-1a2b3c4d")["state"]["crossExam"]
        assert (exam["status"], exam["cited"], exam["bargeIn"]) == ("broken", ["tape4_erasure", "viktor_alibi"], True)

        dial(socket, "3")
        speech(socket)
        dial(socket, "7419")
        heard, _ = speech(socket)
        assert "Case Solved!" in heard
    saved = state(client, "demo-1a2b3c4d")
    assert saved["state"]["caseSolved"] is True
    assert saved["state"]["unlockedClues"] == list(story.CLUES)
    cuts = [turn for turn in saved["transcripts"] if turn["cut"]]
    assert [turn["text"] for turn in cuts][0] == prefix and len(cuts) == 2
    assert [turn["language"] for turn in saved["transcripts"] if turn["role"] == "assistant"].count("fr-FR") == 2


def clue_facts():
    """The patterns the console uses to find the wire entry that revealed a clue, read from its source."""
    source = (api.ROOT / "web" / "src" / "investigation.ts").read_text(encoding="utf-8")
    block = source.split("export const CLUE_FACTS", 1)[1].split("};", 1)[0]
    return {clue: re.compile(pattern, re.IGNORECASE) for clue, pattern in re.findall(r"(\w+): /(.+)/i,", block)}


def test_console_clue_patterns_match_every_line_that_unlocks_a_clue():
    facts = clue_facts()
    assert set(facts) == set(story.CLUES) == set(story.HEARD_FACTS)
    asked = {
        "0": ["What about the radar?", "What does the Bergen manifest say?"],
        "1": ["Read the cable, in English.", "Lisez le câble.", "Who wiped Tape 4? English please.",
              "Qui a effacé la bande quatre ?"],
        "2": ["Where were you that night?", "What was that?"],
    }
    replies = [(extension, story.mock_respond(text, story.new_state() | {"activeExtension": extension}))
               for extension, prompts in asked.items() for text in prompts]
    both = story.new_state() | {"activeExtension": "2", "unlockedClues": ["tape4_erasure", "viktor_alibi"]}
    solved = story.new_state() | {"caseSolved": True}
    replies += [("2", story.greeting("2")), ("2", story.mock_respond(CROSS_EXAMINATION, both)),
                ("3", story.vault_reply(story.PIN, solved))]
    unlocked = set()
    for extension, reply in replies:
        for action in reply.actions:
            if action.kind == "unlock_clue":
                assert story.CLUES[action.value][0] == extension
                assert facts[action.value].search(reply.text), (action.value, reply.text)
                assert story.heard(action.value, reply.text), (action.value, reply.text)
                unlocked.add(action.value)
    assert unlocked == set(story.CLUES)
    # Greetings only name topics. Viktor's is the exception: it states the alibi.
    for extension, line in story.GREETINGS.items():
        stated = [clue for clue, fact in facts.items() if story.CLUES[clue][0] == extension and fact.search(line)]
        assert stated == (["viktor_alibi"] if extension == "2" else [])


@pytest.mark.parametrize("clue,line,before", [
    ("logbook_gap", "The radar went dark at twenty-one fourteen, six minutes early.", " fourteen"),
    ("manifest_weight", "An unlisted four-ton crate went aboard.", "-ton"),
    ("french_cable", "The cable said code seventy-four. Divert.", "-four"),
    ("french_cable", "Code soixante-quatorze. Déroutez le Valiant.", "-quatorze"),
    ("tape4_erasure", "Wiped at twenty-one twenty-two from the Harbor Engineering terminal.", " Engineering"),
    ("viktor_alibi", "I was at Pier Two until twenty-one thirty, checking.", " thirty"),
    ("vault_suffix", "It ends in one nine.", " nine"),
    ("blackbox_tape4", "Lind deliberately diverted MV Valiant to the rocks.", " Valiant"),
])
def test_a_clue_is_heard_only_once_its_fact_has_been_said(clue, line, before):
    assert story.heard(clue, line)
    assert not story.heard(clue, line.split(before, 1)[0])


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
    alibi = patch(socket, "2")
    cut(socket, alibi.split(" the winch", 1)[0])
    rebuttal = hear(socket, lines["bluff"])
    yield "rebuttal"
    cut(socket, rebuttal.split(" was when", 1)[0])
    hear(socket, lines["crossExam"])
    yield "confession"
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
             "vault_suffix": [CROSS_EXAMINATION]}
    for clue, prompts in asked.items():
        extension = story.CLUES[clue][0]
        assert pairs[clue] in story.CLUES[clue][2]
        for text in prompts:
            heard = ["tape4_erasure", "viktor_alibi"]
            reply = story.mock_respond(text, story.new_state() | {"activeExtension": extension, "unlockedClues": heard})
            assert story.Action("unlock_clue", clue) in reply.actions
            assert statements[clue].search(reply.text), (clue, reply.text)
        # Picking up an extension never gives its digits away.
        assert not statements[clue].search(story.GREETINGS[extension])


def test_guided_script_puts_every_safe_digit_on_the_wire(client):
    digits, statements = safe_digits()
    with client.websocket_connect("/ws/relay") as socket:
        assert list(guided_beats(socket)) == ["harbour", "lighthouse", "rebuttal", "confession", "safe"]
    saved = state(client, "demo-beats")
    for slot, _, clue, extension in digits:
        assert clue in saved["state"]["unlockedClues"], slot
        assert any(turn["role"] == "assistant" and turn["extension"] == extension
                   and statements[clue].search(turn["text"]) for turn in saved["transcripts"]), slot


def test_each_beat_lands_on_evidence_that_can_be_cross_highlighted(client):
    beats = console_beats()
    assert [label for _, label, *_ in beats] == [
        "Standby", "Harbour Check", "Lighthouse Signal", "Rebuttal", "Cross-Exam", "Safe 7-4-1-9 Open"]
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
        assert solved["state"]["interruptionCount"] == 2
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
               and statements["vault_suffix"].search(turn["text"]) for turn in turns)


def test_cutting_viktor_off_before_his_digits_seals_them_until_he_says_them_again(client):
    """The barge-in regression: an unheard digit is not unlocked, shown, exported or usable."""
    states = []
    with client.websocket_connect("/ws/console/investigator") as console:
        console.receive_json()
        with client.websocket_connect("/ws/relay") as relay:
            open_call(relay)
            earn_clearance(relay, without=("cross",))
            admission = hear(relay, CROSS_EXAMINATION)
            heard = admission.split(" It ends", 1)[0]
            cut(relay, heard)
            rollback = expect_console(console, lambda msg: msg["type"] == "rollback", limit=2000)
            assert rollback["rollback"]["spokenPrefix"] == heard
            assert "one nine" not in json.dumps(rollback)

            saved = state(client)
            assert "vault_suffix" not in saved["state"]["unlockedClues"]
            assert saved["state"]["crossExam"]["status"] == "pending"
            assert saved["clearance"]["reelNumber"] is False and saved["clearance"]["crossExam"] is False
            # The caller's own argument stands. What Viktor had not yet said does not.
            assert saved["state"]["contradictions"] == ["viktor_timeline"]
            assert saved["transcripts"][-1]["text"] == heard and saved["transcripts"][-1]["cut"] is True
            assert not states_reel_digits(saved["transcripts"])
            tokens = "".join(event["payload"]["token"] for event in saved["protocolEvents"]
                             if event["frame_type"] == "text")
            assert "one nine" not in tokens and "one nine" not in json.dumps(saved)
            report = audit(client, "investigator")
            assert "one nine" not in json.dumps(report) and "rolledBack" not in json.dumps(report)
            assert "vault_suffix" not in [step["clueId"] for step in report["clueProgression"]]
            assert report["crossExamination"]["status"] == "pending"
            assert report["crossExamination"]["admission"] is None

            patch(relay, "3")
            dial(relay, story.PIN)
            assert speech(relay)[0] == story.LOCKOUT
            leave_vault(relay, "2")
            prompt(relay, "What was that?")
            assert "It ends in one nine." in speech(relay)[0]

            def filed(msg):
                if msg["type"] == "state":
                    states.append(msg["snapshot"])
                return msg["type"] == "state" and "vault_suffix" in msg["snapshot"]["state"]["unlockedClues"]

            expect_console(console, filed, limit=2000)
            patch(relay, "3")
            dial(relay, story.PIN)
            assert "Case Solved!" in speech(relay)[0]
    assert all(states_reel_digits(item["transcripts"]) for item in states
               if "vault_suffix" in item["state"]["unlockedClues"])
    saved = state(client)
    assert saved["state"]["crossExam"]["status"] == "broken" and saved["state"]["caseSolved"] is True
    assert states_reel_digits(saved["transcripts"])


def test_reply_cut_off_before_the_digits_files_nothing(client, monkeypatch):
    regular_stream = llm.stream_response

    async def controlled_stream(reply, history, **kwargs):
        if "one nine" in reply.text:
            yield "All right. All right, stop. "
            await asyncio.Event().wait()
        async with aclosing(regular_stream(reply, history, **kwargs)) as stream:
            async for item in stream:
                yield item

    monkeypatch.setattr(llm, "stream_response", controlled_stream)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket, without=("cross",))
        prompt(socket, CROSS_EXAMINATION)
        assert socket.receive_json()["token"] == "All right. All right, stop. "
        patch(socket, "0")
    saved = state(client)
    assert "vault_suffix" not in saved["state"]["unlockedClues"]
    assert saved["state"]["crossExam"]["status"] == "pending"


@pytest.mark.parametrize("request_line,fact,lang", [
    ("Read the cable, in English.", " seventy", "en-US"),
    ("Lisez le câble.", " soixante", "fr-FR"),
])
def test_cable_code_cut_before_it_is_said_stays_sealed_until_heard(client, request_line, fact, lang):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        patch(socket, "1")
        line = hear(socket, request_line, lang)
        cut(socket, line.split(fact, 1)[0])
        hear(socket, "Who wiped Tape 4?", lang)
        saved = state(client)
        assert "french_cable" not in saved["state"]["unlockedClues"]
        assert fact.strip() not in json.dumps([saved["transcripts"], saved["protocolEvents"]], ensure_ascii=False)
        assert fact.strip() not in json.dumps(audit(client, "investigator"), ensure_ascii=False)
        line = hear(socket, request_line, lang)
        # Cut after the code: it was heard, so it stays.
        cut(socket, line[:line.index(fact) + 25])
        hear(socket, "Who wiped Tape 4?", lang)
    assert "french_cable" in state(client)["state"]["unlockedClues"]


def test_lines_queued_behind_an_interrupted_one_were_never_heard(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        first = hear(socket, "radar")
        hear(socket, "the manifest")
        assert state(client)["state"]["unlockedClues"] == ["logbook_gap", "manifest_weight"]
        cut(socket, first[:14])
        hear(socket, "Sorry, carry on.")
    saved = state(client)
    assert saved["state"]["unlockedClues"] == []
    assert audit(client, "investigator")["clueProgression"] == []


def test_the_console_learns_where_each_line_establishes_its_clues(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket)
    saved = state(client)
    lines = {clue: (turn["text"], at) for turn in saved["transcripts"] for clue, at in turn["establishes"].items()}
    assert set(lines) == set(saved["state"]["unlockedClues"])
    for clue, (text, at) in lines.items():
        assert story.heard(clue, text[:at]) and not story.heard(clue, text[:at].rsplit(" ", 1)[0]), clue
    text, at = lines["vault_suffix"]
    assert text[:at].endswith("It ends in one nine.") and len(text) > at


def test_heard_position_survives_spacing_and_punctuation():
    line = "Station Nine, North Sea maritime watch. MV Valiant is missing."
    assert line[:relaying.heard_through(line, "Station Nine North Sea")] == "Station Nine, North Sea"
    assert relaying.heard_through(line, line) == len(line)
    assert relaying.heard_through(line, "something else") is None
    assert relaying.heard_through(line, "  ") is None
    assert relaying.words_within(line, 10) == len("Station")
    assert relaying.words_within(line, -5) == 0 and relaying.words_within(line, 999) == len(line)


def test_a_key_pressed_on_a_phone_right_after_the_confession_keeps_the_digits(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    clock = [1000.0]
    monkeypatch.setattr(relaying, "monotonic", lambda: clock[0])
    caller = client.app.state.db.identity(PHONE)
    with client.websocket_connect("/ws/relay", headers=twilio_headers()) as phone:
        open_call(phone, sid=CALL_SID, session=None, callerSession=caller)
        clock[0] += 60
        for extension, line in (("0", "radar"), ("1", "Read the cable, in English."), ("1", "Who wiped Tape 4?"),
                                ("2", CROSS_EXAMINATION)):
            if extension != state(client, caller)["state"]["activeExtension"]:
                patch(phone, extension)
                clock[0] += 60
            spoken = hear(phone, line)
            clock[0] += 60
        clock[0] -= 60
        # A voice a little faster than the estimate has just finished the confession.
        clock[0] += len(spoken) / 15.5
        patch(phone, "3")
    saved = state(client, caller)
    assert "vault_suffix" in saved["state"]["unlockedClues"]
    assert saved["clearance"] == dict(operatorLog=True, cableCode=True, reelNumber=True, crossExam=True)


@pytest.mark.parametrize("ending", ["key", "hang up"])
@pytest.mark.parametrize("listened", [False, True])
def test_phone_cuts_twilio_does_not_report_are_timed(client, monkeypatch, ending, listened):
    """A key press or hang-up sends no interrupt, so the server times what the voice can have said."""
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    clock = [1000.0]
    monkeypatch.setattr(relaying, "monotonic", lambda: clock[0])
    caller = client.app.state.db.identity(PHONE)
    with client.websocket_connect("/ws/relay", headers=twilio_headers()) as phone:
        open_call(phone, sid=CALL_SID, session=None, callerSession=caller)
        patch(phone, "1")
        hear(phone, "Read the cable, in English.")
        clock[0] += 60 if listened else 2
        if ending == "key":
            patch(phone, "2")
    saved = state(client, caller)
    assert ("french_cable" in saved["state"]["unlockedClues"]) is listened
    assert ("seventy-four" in json.dumps([saved["transcripts"], saved["protocolEvents"]])) is listened


def test_snapshot_keeps_the_line_that_filed_a_clue_in_a_long_case(client):
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        earn_clearance(socket)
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
        assert list(guided_beats(socket)) == ["harbour", "lighthouse", "rebuttal", "confession", "safe"]
    report = audit(client)
    assert list(report) == ["schema", "generatedAt", "service", "case", "redaction", "wire", "frames",
                            "clueProgression", "contradiction", "crossExamination", "channelPatches", "integrity"]
    assert report["integrity"]["algorithm"] == "SHA-256"
    assert len(report["integrity"]["canonicalSha256"]) == 64
    assert report["schema"] == "station9.audit/v1"
    assert report["service"] == {"title": story.TITLE, "version": "2.6.0"}
    assert report["case"] == {
        "ref": report["case"]["ref"], "solved": True, "active": False, "calls": 1, "activeExtension": "3",
        "language": "en-US", "trust": 50, "suspicion": 70, "interruptions": 2}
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
    # Every exhibit is backed by words the caller heard.
    assert all(facts[step["clueId"]].search(step["line"]["text"]) for step in steps)

    lines = demo_lines()
    proof = report["contradiction"]
    assert proof["trigger"] == "barge_in" and proof["verified"] is True and proof["overlapMinutes"] == 8
    assert proof["line"]["text"] == lines["crossExam"]
    assert [(item["witness"], item["time"], item["onFile"]) for item in proof["accounts"]] == [
        ("Moreau", "21:22", True), ("Viktor", "21:30", True)]

    exam = report["crossExamination"]
    assert (exam["status"], exam["attempts"], exam["bargeIn"], exam["exhibits"]) == (
        "broken", 2, True, ["EX-04", "EX-05"])
    assert exam["accusation"]["text"] == lines["crossExam"]
    assert "It ends in one nine." in exam["admission"]["text"]
    assert "rolledBack" not in json.dumps(report)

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
        patch(socket, "2")
        hear(socket, "You're lying.")
        prompt(socket, "Transfer me to Maren")
        speech(socket)
    assert audit(client)["contradiction"] is None
    assert audit(client)["channelPatches"][-1] | {"at": None} == {
        "at": None, "call": 1, "from": "2", "to": "0", "channel": "Maren Solberg", "via": "voice"}
    # A case saved before v1.8 could hold the contradiction with only one account on file.
    db = client.app.state.db
    caller = db.identity("demo-beats", "simulator")
    db.save_state(caller, db.load_state(caller) | {"contradictions": ["viktor_timeline"]})
    db.log_case(caller, 1, "contradiction", "viktor_timeline", "reply")
    proof = audit(client)["contradiction"]
    assert proof["trigger"] == "confrontation" and proof["verified"] is False and proof["overlapMinutes"] is None
    assert proof["accounts"][0] == {"witness": "Moreau", "clueId": "tape4_erasure", "onFile": False,
                                    "time": None, "account": None, "line": None}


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


def test_audit_masks_numbers_and_tokens_split_by_invisible_characters(client, monkeypatch, unpaced):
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
    # All of them are masked before they are stored, so the console never holds them either.
    saved = state(client, "demo-beats")
    heard = [turn["text"] for turn in saved["transcripts"] if turn["role"] == "user"]
    assert heard == [f"Note {masked} end." for masked in cases.values()]
    logged = [event["payload"]["voicePrompt"] for event in saved["protocolEvents"] if event["frame_type"] == "prompt"]
    assert logged == heard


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
    {"callSid": "SIM-ok", "customParameters": {"sessionId": "SIM-live-0123456789abcdef"}},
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


# Every way a U.S. number reaches the server from speech or a hostile client, and SIDs built at run time.
SPOKEN_NUMBERS = [
    "415-555-0199", "(415) 555-0199", "415 555 0199", "415.555.0199", "4155550199", "1-415-555-0199",
    "555-0199", "555 0199", "4 1 5 5 5 5 0 1 9 9", "4, 1, 5, 5, 5, 5, 0, 1, 9, 9", "415\u2013555\u20130199",
    "four one five five five five zero one nine nine", "four one five 555 0199", "+1 (415) 555-0199",
    "four one five double five five oh one nine niner", "415 dash 555 dash 0199",
    "four one five dot five five five dot zero one nine nine",
    "415\u200b555\u200b0199", "4\u200b1\u200b5\u200b5\u200b5\u200b5\u200b0\u200b1\u200b9\u200b9",
    "415\ufe0f555\ufe0f0199", "415\u3164555\u31640199", "415\U000e0020555\U000e00200199",
]
RUNTIME_SIDS = ["CA" + "5a" * 16, "AC" + "6b" * 16, "SK" + "7c" * 16, "AC" + "8d" * 8 + "\u200b" + "8d" * 8]


def leaked(text):
    """Phone digits or SID bodies still readable once hidden characters and grouping are removed."""
    read = redaction.visible(text)[0]
    squashed = re.sub(r"[\s().,\-\u2013]|dash|dot(?=\s)", "", read.lower())
    found = [marker for marker in ("5550199", "fivefivefive", "doublefivefive", "5a5a5a5a", "6b6b6b6b", "7c7c7c7c", "8d8d8d8d")
             if marker in squashed]
    return found


def stored_bytes(client):
    path = client.app.state.db.path
    files = [path, path.with_name(path.name + "-wal")]
    return "".join(item.read_bytes().decode("utf-8", "ignore") for item in files if item.exists())


def drain_until_hung_up(console):
    messages = []
    for _ in range(5000):
        messages.append(console.receive_json())
        if messages[-1]["type"] == "state" and messages[-1]["snapshot"]["active"] is False \
                and messages[-1]["snapshot"]["state"]["callCount"]:
            return messages
    pytest.fail("The call never ended")


def test_an_email_address_is_masked_and_ordinary_words_are_not():
    assert redaction.redact("write to lind.v+1987@harbor-eng.no now") == "write to [email] now"
    line = "Nought but two niner relays, a double gap and triple checks at 21:22."
    assert redaction.redact(line) == line


def test_leak_detector_reads_through_disguises():
    for raw in SPOKEN_NUMBERS + RUNTIME_SIDS:
        assert leaked(f"my line is {raw}."), raw
        assert not leaked(redaction.redact(f"my line is {raw}.")), raw


@pytest.mark.parametrize("phone_call", [False, True])
def test_spoken_numbers_and_sids_never_reach_storage_api_or_broadcast(client, monkeypatch, unpaced, phone_call):
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-token")
    headers = LOCAL
    if phone_call:
        monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
        headers = twilio_headers()
    case = client.app.state.db.identity(PHONE) if phone_call else "investigator"
    secrets_said = SPOKEN_NUMBERS + RUNTIME_SIDS
    with client.websocket_connect("/ws/console/live") as public, client.websocket_connect(
            "/ws/console/live?live_only=false", subprotocols=["auth.fixture-console-token"]) as operator, \
            client.websocket_connect(f"/ws/console/{case}") as own:
        own.receive_json()
        with client.websocket_connect("/ws/relay", headers=headers) as relay:
            frame = setup_frame(sid=CALL_SID, session=None, number="+14155550199", callerSession=case) \
                if phone_call else setup_frame()
            relay.send_json(frame)
            speech(relay)
            for value in secrets_said:
                prompt(relay, f"Call me on {value} about the radar.")
                speech(relay)
            relay.send_json({"type": "interrupt", "utteranceUntilInterrupt": " ".join(secrets_said)})
            relay.send_json({"type": "error", "description": " | ".join(secrets_said),
                             "accountSid": RUNTIME_SIDS[1], "from": "+14155550199", "number": 14155550199})
            relay.send_json({"type": "info", "name": "debug", "value": {secrets_said[0]: RUNTIME_SIDS}})
            relay.send_json({"type": "prompt", "voicePrompt": "partial " + secrets_said[1], "last": False,
                             "callSid": RUNTIME_SIDS[0]})
            patch(relay, "1")
        broadcasts = {"own": drain_until_hung_up(own), "operator": drain_until_hung_up(operator)}
        if phone_call:
            broadcasts["public"] = drain_until_hung_up(public)
    saved = state(client, case)
    assert saved["transcripts"] and saved["protocolEvents"]
    assert "[phone]" in json.dumps(saved) and "[redacted]" in json.dumps(saved)
    with client.app.state.db.connect() as conn:
        rows = [tuple(row) for table in ("transcripts", "protocol_events", "callers", "case_log")
                for row in conn.execute(f"SELECT * FROM {table}")]
    checked = {"rows": repr(rows), "file": stored_bytes(client),
               "api": json.dumps(saved, ensure_ascii=False),
               "audit": json.dumps(audit(client, case), ensure_ascii=False)}
    checked |= {name: json.dumps(messages, ensure_ascii=False) for name, messages in broadcasts.items()}
    for name, text in checked.items():
        assert not leaked(text), (name, leaked(text))
    assert CALL_SID not in checked["rows"] and CALL_SID not in checked["api"]


def test_a_number_a_model_splits_across_tokens_is_masked_in_the_wire_log(client, monkeypatch):
    regular_stream = llm.stream_response

    async def splitting_stream(reply, history, **kwargs):
        if "twenty-one fourteen" in reply.text:
            for token in ["Ring ", "415", "-", "55", "5-01", "99", " or ", "four ", "one ", "five ", "five ",
                          "five ", "five ", "zero ", "one ", "nine ", "nine ", "now."]:
                yield token
            yield reply.actions
            return
        async with aclosing(regular_stream(reply, history, **kwargs)) as stream:
            async for item in stream:
                yield item

    monkeypatch.setattr(llm, "stream_response", splitting_stream)
    with client.websocket_connect("/ws/relay") as socket:
        open_call(socket)
        prompt(socket, "radar")
        heard = speech(socket)[0]
    assert "415-555-0199" in heard  # the caller's own audio is not rewritten
    saved = state(client)
    logged = "".join(event["payload"]["token"] for event in saved["protocolEvents"] if event["frame_type"] == "text")
    assert not leaked(logged) and not leaked(stored_bytes(client)) and not leaked(json.dumps(saved))
    assert "Ring [phone] or [phone]" in logged


def test_live_feed_carries_phone_calls_only_masked_and_read_only(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-token")
    caller = client.app.state.db.identity(PHONE)
    with client.websocket_connect("/ws/console/live") as public, client.websocket_connect(
            "/ws/console/live", subprotocols=["auth.fixture-console-token"]) as operator:
        # A simulator visitor and a Voice SDK browser caller, both mid-call before the phone rings.
        with client.websocket_connect("/ws/sim", headers=LOCAL) as sim:
            open_call(sim, session="another-visitor")
            patch(sim, "1")
        with client.websocket_connect("/ws/relay", headers=twilio_headers()) as sdk:
            sdk.send_json({"type": "setup", "callSid": "CA" + "9" * 32, "from": "client:switchboard-abc", "to": ""})
            speech(sdk)
        with client.websocket_connect("/ws/relay", headers=twilio_headers()) as phone:
            open_call(phone, sid=CALL_SID, session=None, callerSession=caller)
            hear(phone, "radar")
            with client.websocket_connect("/ws/sim", headers=LOCAL) as sim:
                open_call(sim, session="hijacker")
                hear(sim, "radar")
        seen = drain_until_hung_up(public)
        keyed = drain_until_hung_up(operator)
    # Everything the public feed ever delivered is the one phone call, under one opaque name.
    views = {message["sessionId"] for message in seen}
    assert len(views) == 1
    view = views.pop()
    assert re.fullmatch(r"live-[0-9a-f]{16}", view)
    text = json.dumps(seen)
    for private in (caller, CALL_SID, PHONE, "SIM-", "another-visitor", "hijacker", "client:"):
        assert private not in text, private
    assert any("logbook_gap" in message["snapshot"]["state"]["unlockedClues"]
               for message in seen if message["type"] == "state")
    setup = next(message["event"] for message in seen
                 if message["type"] == "protocol" and message["event"]["frame_type"] == "setup")
    assert setup["payload"] == {"type": "setup", "callSid": "[redacted]", "sessionId": view,
                                "signatureVerified": True}
    # The keyed operator sees the same phone call only, unmasked.
    assert {message["sessionId"] for message in keyed} == {caller}

    shown = client.get(f"/api/state/{view}")
    assert shown.status_code == 200 and shown.json()["sessionId"] == view
    assert caller not in shown.text and CALL_SID not in shown.text
    report = client.get(f"/api/cases/{view}/audit")
    assert report.status_code == 200 and caller not in report.text
    assert client.post(f"/api/session/{view}/reset").status_code == 403
    assert state(client, caller)["state"]["callCount"] == 1
    with client.websocket_connect(f"/ws/console/{view}") as pinned:
        first = pinned.receive_json()
    assert first["sessionId"] == view == first["snapshot"]["sessionId"] and caller not in json.dumps(first)
    assert client.get("/api/state/live-0123456789abcdef").status_code == 404
    assert closed_by_policy(client, "/ws/console/live-0123456789abcdef")


def test_an_operator_may_widen_the_feed_to_simulator_calls_but_a_viewer_may_not(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "fixture-console-token")
    with client.websocket_connect("/ws/console/live?live_only=false") as viewer, client.websocket_connect(
            "/ws/console/live?live_only=false", subprotocols=["auth.fixture-console-token"]) as operator:
        with client.websocket_connect("/ws/sim", headers=LOCAL) as sim:
            open_call(sim)
        assert operator.receive_json()["sessionId"] == client.app.state.db.identity("investigator", "simulator")
        # Nothing from that simulator call reaches the keyless viewer, however it asks.
        assert client.app.state.hub.subscribers["live"]
        assert all(queue.empty() for queue in client.app.state.hub.subscribers["live"])
        assert viewer is not None
