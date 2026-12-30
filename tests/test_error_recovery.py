"""Wave 13: Graceful ConversationRelay error-frame recovery on Station 9 extensions."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from server import app as api


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SWITCHBOARD_DB_PATH", str(tmp_path / "station9_err.sqlite"))
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    with TestClient(api.create_app()) as test_client:
        yield test_client


def _drain(ws) -> str:
    parts: list[str] = []
    while True:
        frame = ws.receive_json()
        if frame.get("type") == "text":
            parts.append(str(frame.get("token", "")))
            if frame.get("last"):
                return "".join(parts)


def test_station9_error_frame_speaks_in_character_recovery_redacts_and_throttles(client):
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({
            "type": "setup",
            "callSid": "SIM-err-s9",
            "sessionId": "SIM-err-s9",
            "customParameters": {"sessionId": "SIM-err-s9"},
        })
        _drain(ws)

        # Fire an authentic ConversationRelay error frame carrying sensitive URL/phone
        ws.send_json({
            "type": "error",
            "code": 64101,
            "description": "North Sea static on +4712345678 https://secret.example/x",
        })
        spoken = _drain(ws)
        assert "maren here" in spoken.lower()
        assert "patch an extension" in spoken.lower()

        # Immediate duplicate inside 3s cooldown is suppressed (no TTS storm)
        ws.send_json({"type": "error", "code": 64101, "description": "repeat storm"})

    snap = client.get("/api/state/SIM-err-s9").json()
    assert snap["latency"]["errorRecoveries"] == 1
    assert "4712345678" not in str(snap)
    assert "secret.example" not in str(snap)
    audit = client.get("/api/cases/SIM-err-s9/audit").json()
    assert "4712345678" not in str(audit)
    assert "secret.example" not in str(audit)
