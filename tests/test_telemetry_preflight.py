"""Tests for Station 9 v1.9.0 voice link latency telemetry and secret-free /api/preflight."""

import json

import pytest
from fastapi.testclient import TestClient

from server import app as api
from server.telemetry import VoiceLatencyTracker, percentile_ms


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "station9.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    for key in (
        "PUBLIC_BASE_URL", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER",
        "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID",
        "OUTBOUND_CALL_ENABLED", "OUTBOUND_API_KEY", "CONSOLE_API_KEY", "ENFORCE_TWILIO_SIGNATURE",
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    with TestClient(api.create_app()) as test_client:
        yield test_client


def _drain_reply(ws) -> str:
    parts = []
    while True:
        frame = ws.receive_json()
        if frame["type"] == "text":
            parts.append(frame["token"])
            if frame.get("last"):
                return "".join(parts)


def test_voice_latency_tracker_percentiles_and_fallback():
    assert percentile_ms([], 50) is None
    assert percentile_ms([10.0, 20.0, 30.0, 40.0], 50) == 20.0
    assert percentile_ms([10.0, 20.0, 30.0, 40.0], 95) == 40.0

    tracker = VoiceLatencyTracker()
    for sample in (12.4, 18.2, 24.6, 30.0):
        tracker.record_ttft(sample)
    tracker.record_turn(88.3)
    tracker.record_barge_in_cutover(1.4)
    tracker.record_silence_reprompt()

    summary = tracker.summary()
    assert summary["samples"] == 4
    assert summary["lastTtftMs"] == 30.0
    assert summary["ttft"]["p50Ms"] == 18.2
    assert summary["ttft"]["p95Ms"] == 30.0
    assert summary["turn"]["lastMs"] == 88.3
    assert summary["bargeInCutover"]["count"] == 1
    assert summary["bargeInCutover"]["p50Ms"] == 1.4
    assert summary["silenceReprompts"] == 1

    cold = VoiceLatencyTracker().summary(fallback_ttft=[15, 25, 35])
    assert cold["samples"] == 3
    assert cold["ttft"]["p50Ms"] == 25.0
    assert cold["ttft"]["p95Ms"] == 35.0
    assert cold["silenceReprompts"] == 0


def test_preflight_demo_and_secret_free_live_readiness(client, monkeypatch):
    demo = client.get("/api/preflight")
    assert demo.status_code == 200
    assert demo.headers["Cache-Control"] == "no-store"
    body = demo.json()
    assert body["service"] == "station9-valiant-wire"
    assert body["version"] == api.VERSION == "2.1.0"
    assert body["status"] == "demo"
    assert body["live_ready"] is False
    assert body["checks"]["sqlite_write"] == {"journal_mode": "wal", "writable": True, "ready": True}
    assert body["checks"]["audio_cues"] == {"present": 5, "expected": 5, "ready": True}
    assert body["checks"]["llm_provider"] == {"provider": "mock", "mode": "mock", "ready": False}

    # Build synthetic credential shapes dynamically so secret scanners never flag fixtures.
    fake_sid = "AC" + "1a2b3c4d" * 4
    fake_tok = "tok-" + "9z8y7x6w" * 4
    fake_phone = "+14155550199"
    fake_api_key = "SK" + "4d3c2b1a" * 4
    fake_api_sec = "sec-" + "5f6e7d8c" * 4
    fake_app = "AP" + "7e8f9a0b" * 4
    fake_out_key = "outbound-guard-secret-991"
    fake_con_key = "console-guard-secret-773"

    monkeypatch.setenv("PUBLIC_BASE_URL", "https://station9.example")
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", fake_sid)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", fake_tok)
    monkeypatch.setenv("TWILIO_PHONE_NUMBER", fake_phone)
    monkeypatch.setenv("TWILIO_API_KEY_SID", fake_api_key)
    monkeypatch.setenv("TWILIO_API_KEY_SECRET", fake_api_sec)
    monkeypatch.setenv("TWILIO_TWIML_APP_SID", fake_app)
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    monkeypatch.setenv("OUTBOUND_API_KEY", fake_out_key)
    monkeypatch.setenv("CONSOLE_API_KEY", fake_con_key)

    live = client.get("/api/preflight")
    assert live.status_code == 200
    raw = live.text
    for secret in (fake_sid, fake_tok, fake_phone, fake_api_key, fake_api_sec, fake_app, fake_out_key, fake_con_key):
        assert secret not in raw
    live_body = live.json()
    assert live_body["status"] == "live-ready"
    assert live_body["live_ready"] is True
    assert live_body["checks"]["twilio_webhook_signature"]["ready"] is True
    assert live_body["checks"]["conversation_relay_wss"]["ready"] is True
    assert live_body["checks"]["voice_sdk_browser_token"]["ready"] is True
    assert live_body["checks"]["outbound_calling"]["ready"] is True
    assert live_body["checks"]["live_view"]["operator_key_configured"] is True


def test_ws_sim_tracks_ttft_turn_and_barge_in_cutover_across_snapshot_audit_and_reset(client):
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({"type": "setup", "callSid": "SIM-WF1", "customParameters": {"sessionId": "SIM-wfcase"}})
        _drain_reply(ws)
        ws.send_json({"type": "prompt", "voicePrompt": "What happened to the radar?", "lang": "en-US", "last": True})
        heard = _drain_reply(ws)
        assert "twenty-one fourteen" in heard
        ws.send_json({
            "type": "interrupt",
            "utteranceUntilInterrupt": heard[:24],
            "durationUntilInterruptMs": 420,
        })
        ws.send_json({"type": "prompt", "voicePrompt": "Tell me about the Bergen crate.", "lang": "en-US", "last": True})
        _drain_reply(ws)

    snap = client.get("/api/state/SIM-wfcase").json()
    lat = snap["latency"]
    assert lat["samples"] == 2
    assert lat["ttft"]["count"] == 2
    assert lat["ttft"]["p50Ms"] is not None and lat["ttft"]["p95Ms"] is not None
    assert lat["turn"]["count"] == 2
    assert lat["turn"]["p50Ms"] is not None and lat["turn"]["p50Ms"] >= 0
    assert lat["bargeInCutover"]["count"] == 1
    assert lat["bargeInCutover"]["lastMs"] is not None and lat["bargeInCutover"]["lastMs"] >= 0

    report = client.get("/api/cases/SIM-wfcase/audit").json()
    assert report["wire"]["latency"]["ttft"]["count"] == 2
    assert report["wire"]["latency"]["turn"]["count"] == 2
    assert report["wire"]["latency"]["bargeInCutover"]["count"] == 1
    assert json.dumps(report)

    reset = client.post("/api/session/SIM-wfcase/reset").json()
    assert reset["latency"]["samples"] == 0
    assert reset["latency"]["turn"]["count"] == 0
    assert reset["latency"]["bargeInCutover"]["count"] == 0
    assert reset["latency"]["silenceReprompts"] == 0
