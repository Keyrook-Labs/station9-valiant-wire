"""The interim wire and the switchboard's scripted check-ins."""

import asyncio
from time import monotonic

import pytest
from fastapi.testclient import TestClient

from server import app as api
from server import relay, story

CASE = "SIM-turn-taking"
STATE = f"/api/state/{CASE}"
AUDIT = f"/api/cases/{CASE}/audit"
CONSOLE = f"/ws/console/{CASE}"
DRILL = {"type": "info", "event": "silence_timeout"}


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "station9.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    monkeypatch.setenv("SWITCHBOARD_SILENCE_REPROMPT_SEC", "0")
    with TestClient(api.create_app()) as test_client:
        yield test_client


def receive_turn(socket):
    parts = []
    for _ in range(100):
        frame = socket.receive_json()
        if frame["type"] == "text":
            parts.append(frame["token"])
            if frame["last"]:
                return "".join(parts)
    pytest.fail("The relay sent no complete line")


def open_call(socket):
    socket.send_json({"type": "setup", "callSid": CASE, "customParameters": {"sessionId": CASE}})
    return receive_turn(socket)


def receive_partial(console):
    for _ in range(200):
        message = console.receive_json()
        if message["type"] == "partial":
            return message
    pytest.fail("The console received no partial update")


def prompt(socket, text, *, last=True, lang="en-US"):
    socket.send_json({"type": "prompt", "voicePrompt": text, "last": last, "lang": lang})


def assert_check_ins(client, count):
    state = client.get(STATE).json()
    assert state["latency"]["silenceReprompts"] == count
    assert state["state"]["unlockedClues"] == []
    assert state["state"]["crossExam"]["status"] == "sealed"
    assert state["state"]["crossExam"]["attempts"] == 0
    assert state["state"]["vaultBuffer"] == ""
    assert not state["state"]["caseSolved"]
    assert all(clue["description"] is None for clue in state["clues"])
    audit = client.get(AUDIT).json()
    assert audit["schema"] == "station9.audit/v1"
    assert audit["wire"]["latency"]["silenceReprompts"] == count
    assert audit["clueProgression"] == []
    return state


def test_partial_is_redacted_and_volatile_until_the_final_prompt(client, monkeypatch):
    responded = []
    mock_respond = story.mock_respond

    def spy(text, *args, **kwargs):
        responded.append(text)
        return mock_respond(text, *args, **kwargs)

    monkeypatch.setattr(story, "mock_respond", spy)
    sid = "AC" + "1a2b3c4d" * 4
    key = "sk-" + "a1B2c3D4" * 4
    raw = f"Radar and Bergen: +47 12 34 56 78, https://private.example/x?token={key} mara@station.example {sid} {key}"
    with client.websocket_connect(CONSOLE) as console, client.websocket_connect("/ws/sim") as socket:
        open_call(socket)
        before = client.get(STATE).json()
        prompt(socket, f"Account {sid[:12]}", last=False)
        assert receive_partial(console)["text"] == "Account [redacted]"
        prompt(socket, "My email is mara@station", last=False)
        assert receive_partial(console)["text"] == "My email is [email]"
        prompt(socket, raw, last=False)
        assert receive_partial(console) == {
            "type": "partial", "sessionId": before["sessionId"],
            "text": "Radar and Bergen: [phone], [redacted] [email] [redacted] [redacted]",
        }
        assert responded == []
        assert client.get(STATE).json() == before

        prompt(socket, "Good evening.")
        assert receive_partial(console)["text"] == ""
        receive_turn(socket)
        assert responded == ["Good evening."]
        checked = assert_check_ins(client, 0)
        assert [turn["text"] for turn in checked["transcripts"] if turn["role"] == "user"] == ["Good evening."]
        with client.app.state.db.connect() as conn:
            frames = [row["payload_json"] for row in conn.execute("SELECT payload_json FROM protocol_events")]
        assert all("Radar and Bergen" not in frame for frame in frames)


@pytest.mark.parametrize("boundary", ["dtmf", "interrupt", "disconnect"])
def test_partial_clears_at_other_turn_boundaries(client, boundary):
    with client.websocket_connect(CONSOLE) as console:
        with client.websocket_connect("/ws/sim") as socket:
            greeting = open_call(socket)
            prompt(socket, "Caller speaking", last=False)
            assert receive_partial(console)["text"] == "Caller speaking"
            if boundary == "dtmf":
                socket.send_json({"type": "dtmf", "digit": "1"})
                receive_turn(socket)
            elif boundary == "interrupt":
                socket.send_json({"type": "interrupt", "utteranceUntilInterrupt": greeting[:20]})
            if boundary != "disconnect":
                assert receive_partial(console)["text"] == ""
                return
        assert receive_partial(console)["text"] == ""


def test_silence_drill_caps_at_two_and_rearms_after_caller_input(client):
    with client.websocket_connect(CONSOLE) as console, client.websocket_connect("/ws/sim") as socket:
        open_call(socket)
        for _ in range(2):
            socket.send_json(DRILL)
            assert receive_turn(socket) == (
                "Station Nine—still on the line? Ask about the 21:14 radar gap or Bergen manifest, "
                "or press 1, 2, or 3 to patch an extension."
            )
        socket.send_json(DRILL)
        prompt(socket, "Still here", last=False)
        assert receive_partial(console)["text"] == "Still here"
        assert_check_ins(client, 2)

        socket.send_json(DRILL)
        prompt(socket, "Good evening.")
        assert receive_turn(socket).startswith("Maren here.")
        socket.send_json(DRILL)
        assert receive_turn(socket).startswith("Station Nine—still on the line?")
        assert_check_ins(client, 3)


def test_short_silence_timer_speaks_french_and_is_cancelled_on_hangup(client, monkeypatch):
    monkeypatch.setenv("SWITCHBOARD_SILENCE_REPROMPT_SEC", "0.15")
    # Speed up the playback clock so the test exercises the configured silence interval.
    monkeypatch.setattr(relay, "CUE_SECONDS", {})
    monkeypatch.setattr(relay, "SPEECH_RATE", 100_000)

    async def silence_tasks():
        return [task for task in asyncio.all_tasks() if task.get_name() == "station9-silence"]

    with client.websocket_connect(CONSOLE) as console, client.websocket_connect("/ws/sim") as socket:
        open_call(socket)
        socket.send_json({"type": "dtmf", "digit": "1"})
        receive_turn(socket)
        prompt(socket, "Bonjour.", lang="fr-FR")
        assert receive_turn(socket).startswith("Bonjour.")
        # Touch the clock from the caller side. The timer must wait out this fresh partial.
        started = monotonic()
        prompt(socket, "Allô, Moreau", last=False)
        assert receive_partial(console)["text"] == "Allô, Moreau"
        line = receive_turn(socket)
        assert monotonic() - started >= 0.14
        assert line == (
            "Allô ? Ici Moreau aux archives—vous êtes toujours sur la ligne ? "
            "Demandez le câble français ou le registre de la bande quatre."
        )
        assert receive_turn(socket) == line
        assert len(client.portal.call(silence_tasks)) == 1
        state = assert_check_ins(client, 2)
        assert state["state"]["currentLanguage"] == "fr-FR"
        assert state["transcripts"][-1]["language"] == "fr-FR"
    assert client.portal.call(silence_tasks) == []


def test_live_speaker_events_pause_silence_and_sync_audio_clock(tmp_path, monkeypatch):
    from server.twilio_security import compute_twilio_signature

    secret = "test-twilio-auth-token-speaker-events"
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "station9-live.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", secret)
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://switchboard.example")
    monkeypatch.setenv("SWITCHBOARD_SILENCE_REPROMPT_SEC", "0.15")
    monkeypatch.setattr(relay, "CUE_SECONDS", {})
    monkeypatch.setattr(relay, "SPEECH_RATE", 100_000)

    sig = compute_twilio_signature(secret, "wss://switchboard.example/ws/relay", {})
    with TestClient(api.create_app()) as live_client:
        with live_client.websocket_connect("/ws/relay", headers={"X-Twilio-Signature": sig}) as socket:
            socket.send_json({"type": "setup", "callSid": "CA" + "c9" * 16, "from": "+14155550177"})
            receive_turn(socket)
            # While Twilio reports agentSpeaking/clientSpeaking="on", silence check-in must pause.
            socket.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
            socket.send_json({"type": "info", "name": "clientSpeaking", "value": "on"})
            import time
            time.sleep(0.22)
            socket.send_json({"type": "info", "name": "agentSpeaking", "value": "off"})
            time.sleep(0.22)
            # Once both speakers are off, the silence window resumes cleanly and fires on schedule.
            started = monotonic()
            socket.send_json({"type": "info", "name": "clientSpeaking", "value": "off"})
            line = receive_turn(socket)
            assert monotonic() - started >= 0.13
            assert "Station Nine—still on the line?" in line


def test_malformed_info_frames_are_allowlisted_and_patch_clears_stale_agent_speaker(tmp_path, monkeypatch):
    from server.twilio_security import compute_twilio_signature

    secret = "test-twilio-auth-token-info-allowlist"
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "station9-info.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", secret)
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://switchboard.example")
    monkeypatch.setenv("SWITCHBOARD_SILENCE_REPROMPT_SEC", "0.15")
    monkeypatch.setattr(relay, "CUE_SECONDS", {})
    monkeypatch.setattr(relay, "SPEECH_RATE", 100_000)

    sig = compute_twilio_signature(secret, "wss://switchboard.example/ws/relay", {})
    with TestClient(api.create_app()) as live_client:
        with live_client.websocket_connect("/ws/relay", headers={"X-Twilio-Signature": sig}) as socket:
            socket.send_json({"type": "setup", "callSid": "CA" + "d8" * 16, "from": "+14155550188"})
            receive_turn(socket)
            # Malformed/unexpected info payloads must never leak arbitrary metadata into protocol_events
            socket.send_json({"type": "info", "name": "agentSpeaking", "value": {"raw": "secret-meta-991"}})
            socket.send_json({"type": "info", "name": "unknown", "value": "secret-meta-992"})
            # Stale agentSpeaking="on" cleared cleanly when caller patches to EXT 1
            socket.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
            socket.send_json({"type": "dtmf", "digit": "1"})
            receive_turn(socket)
            # Silence check-in on EXT 1 still fires without getting wedged by stale agentSpeaking="on"
            line = receive_turn(socket)
            assert "Moreau" in line
        with live_client.app.state.db.connect() as conn:
            raw_frames = "\n".join(row["payload_json"] for row in conn.execute("SELECT payload_json FROM protocol_events"))
        assert "secret-meta-991" not in raw_frames
        assert "secret-meta-992" not in raw_frames
        assert '"ignored": true' in raw_frames


