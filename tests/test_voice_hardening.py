"""Wave 38: Voice production hardening (streaming markdown sanitization, TTS/STT env overrides, proxy headers)."""

import asyncio
from pathlib import Path
from xml.etree import ElementTree as ET

import httpx

from server import app as api
from server.llm import clean_spoken_chunk, stream_response
from server.story import Reply


def test_clean_spoken_chunk_strips_markdown_and_preserves_french_and_digits():
    chunks = [
        "**",
        "Station 9:",
        " ",
        "`Tape 4`",
        " wiped at *21:22*. Dial ",
        "7419",
        "# ",
        "now — câble français prêt à 21:14.",
    ]
    out = "".join(clean_spoken_chunk(c) for c in chunks)
    assert "**" not in out
    assert "*" not in out
    assert "`" not in out
    assert "Station 9: Tape 4 wiped at 21:22." in out
    assert "7419# now" in out
    assert "câble français prêt à 21:14." in out


def test_stream_response_strips_markdown_from_remote_provider(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "openai")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    sse_body = (
        'data: {"choices":[{"delta":{"content":"**"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"Radar"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":" failed at `21:14` *sharp*."},"finish_reason":"stop"}]}\n\n'
        "data: [DONE]\n\n"
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=sse_body, headers={"content-type": "text/event-stream"})

    async def collect():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            reply = Reply("Radar failed at 21:14 sharp.", ())
            items = [
                item async for item in stream_response(
                    reply,
                    [{"role": "user", "text": "What happened to the radar?"}],
                    language="en-US",
                    character="Maren Solberg",
                    client=client,
                    provider="openai",
                )
            ]
            return "".join(x for x in items if isinstance(x, str))

    out = asyncio.run(collect())
    assert "**" not in out
    assert "*" not in out
    assert "`" not in out
    assert out == "Radar failed at 21:14 sharp."


def test_twiml_respects_tts_and_stt_env_overrides(monkeypatch):
    monkeypatch.setenv("TTS_PROVIDER", "ElevenLabs")
    monkeypatch.setenv("TRANSCRIPTION_PROVIDER", "Deepgram")
    monkeypatch.setenv("SPEECH_MODEL", "nova-3-general")
    monkeypatch.setenv("TTS_VOICE_0", "UgBBYS2sOqTuMpoF3BR0-1.0_0.5_0.8")
    monkeypatch.setenv("TTS_VOICE_1_FR", "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8")

    resp = api.twiml_response("wss://station9.example/ws/relay", None)
    root = ET.fromstring(resp.body.decode("utf-8"))
    relay = root.find(".//ConversationRelay")
    assert relay is not None
    assert relay.attrib["ttsProvider"] == "ElevenLabs"
    assert relay.attrib["voice"] == "UgBBYS2sOqTuMpoF3BR0-1.0_0.5_0.8"
    assert relay.attrib["transcriptionProvider"] == "Deepgram"

    langs = {el.attrib["code"]: el.attrib for el in relay.findall("Language")}
    assert langs["en-US"]["ttsProvider"] == "ElevenLabs"
    assert langs["en-US"]["speechModel"] == "nova-3-general"
    assert langs["fr-FR"]["voice"] == "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8"
    assert langs["fr-FR"]["transcriptionProvider"] == "Deepgram"


def test_dockerfile_forwards_proxy_headers():
    dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text(encoding="utf-8")
    assert "--proxy-headers" in dockerfile
    assert "--forwarded-allow-ips" in dockerfile


def test_relay_language_frame_uses_configured_tts_provider(tmp_path, monkeypatch):
    from server.db import Database
    from server.relay import ConsoleLiveHub, RelaySession

    monkeypatch.setenv("TTS_PROVIDER", "ElevenLabs")
    monkeypatch.setenv("TTS_VOICE_1_FR", "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8")

    sent = []

    class FakeSocket:
        async def send_json(self, frame):
            sent.append(frame)

    db = Database(path=tmp_path / "lang.sqlite")
    session = RelaySession(FakeSocket(), db, ConsoleLiveHub(), client=None, twilio=True, media_base="https://s9.example")
    session.caller_hash = "caller-hash"
    session.state["activeExtension"] = "1"
    asyncio.run(session.language("fr-FR"))

    assert sent == [{
        "type": "language",
        "ttsLanguage": "fr-FR",
        "transcriptionLanguage": "fr-FR",
        "ttsProvider": "ElevenLabs",
        "voice": "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8",
    }]

