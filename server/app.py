"""FastAPI entry point. Start a single ASGI worker for in-process live fan-out."""

import hmac
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from xml.etree import ElementTree as ET

import httpx
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import AliasChoices, BaseModel, Field
from starlette.concurrency import run_in_threadpool
from twilio.base.exceptions import TwilioException
from twilio.http.http_client import TwilioHttpClient
from twilio.rest import Client
from requests import RequestException

from .audit import build_audit
from .db import Database
from .llm import select_provider
from .relay import (
    ALL_CHANNEL, ConsoleLiveHub, PSTN_CHANNEL, RelaySession, SESSION_ID, VIEW_PREFIX, public_snapshot,
    resolve_session, serve_console, snapshot,
)
from .story import CHARACTERS
from .telemetry import VoiceLatencyTracker
from .twilio_security import (
    check_outbound_limits, env_flag, is_e164, mint_voice_token, outbound_authorized,
    parse_twilio_form, signature_enforced, twilio_configured,
    verify_voice_webhook, verify_websocket, voice_sdk_configured,
)

LOG = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
VERSION = "2.6.0"
EXPECTED_AUDIO_CUES = (
    "ring.wav", "patch_click.wav", "radio_static.wav", "vault_unlock.wav", "vault_denied.wav",
)
LOCAL_ORIGIN = r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?"
MAX_FORM = 32_768
# Names and facts a caller is likely to say back, so speech-to-text writes them as the story does.
SPEECH_HINTS = ("Pier Two, Tape Four, Harbor Engineering, Viktor Lind, terminal, alibi, wiped, register, "
                "twenty-one twenty-two, twenty-one thirty, Maren, Moreau, MV Valiant, Bergen, Beacon Sector, coastguard")


class OutboundCall(BaseModel):
    to: str = Field(min_length=1, max_length=16, validation_alias=AliasChoices("to", "phoneNumber"))


def configured_base() -> str:
    return os.getenv("PUBLIC_BASE_URL", "").strip().rstrip("/")


def usable_https_base(value: str) -> bool:
    parts = urlsplit(value)
    return bool(parts.scheme == "https" and parts.hostname and not
                (parts.username or parts.password or parts.query or parts.fragment))


def origin_allowed(origin: str | None) -> bool:
    if not origin:
        return False
    base = urlsplit(configured_base())
    configured_origin = f"{base.scheme}://{base.netloc}" if base.netloc else ""
    return bool(origin == configured_origin or re.fullmatch(LOCAL_ORIGIN, origin))


def operator_token(socket: WebSocket) -> str:
    """The console key a socket offers, or empty. Offering none is allowed for the read-only live view."""
    supplied = socket.headers.get("authorization", "").removeprefix("Bearer ")
    return supplied or next((protocol.removeprefix("auth.") for protocol in socket.scope["subprotocols"]
                             if protocol.startswith("auth.")), "")


def operator_authorized(supplied: str) -> bool:
    expected = os.getenv("CONSOLE_API_KEY", "")
    return bool(expected and supplied and hmac.compare_digest(expected.encode(), supplied.encode()))


def public_live_view() -> bool:
    """Keyless, masked, read-only viewing of phone calls. On unless PUBLIC_LIVE_VIEW=false."""
    return os.getenv("PUBLIC_LIVE_VIEW", "").strip().lower() != "false"


def caller_from_form(db: Database, params: dict[str, list[str]]) -> str | None:
    def first(name: str) -> str:
        return params.get(name, [""])[0]

    origin = first("From")
    if first("Direction").startswith("outbound") and is_e164(first("To")):
        origin = first("To")
    if is_e164(origin):
        return db.identity(origin)
    if origin.startswith("client:") and SESSION_ID.fullmatch(origin.removeprefix("client:")):
        return db.identity(origin, "voice-sdk")
    sid = first("CallSid")
    return db.identity(sid, "twilio-call") if SESSION_ID.fullmatch(sid) else None


def voice_runtime_config() -> tuple[str, str, str]:
    return (
        os.getenv("TTS_PROVIDER", "").strip() or "Google",
        os.getenv("TRANSCRIPTION_PROVIDER", "").strip() or "Google",
        os.getenv("SPEECH_MODEL", "").strip() or "telephony",
    )


def twiml_response(relay_url: str, caller_hash: str | None) -> Response:
    tts_provider, stt_provider, speech_model = voice_runtime_config()
    voice_en = os.getenv("TTS_VOICE_0", "").strip() or os.getenv("TTS_VOICE_EN", "").strip() or CHARACTERS["0"]["voice"]
    voice_fr = os.getenv("TTS_VOICE_1_FR", "").strip() or os.getenv("TTS_VOICE_FR", "").strip() or CHARACTERS["1"]["alternateVoice"]
    root = ET.Element("Response")
    relay = ET.SubElement(ET.SubElement(root, "Connect"), "ConversationRelay", {
        "url": relay_url, "dtmfDetection": "true", "interruptible": "true",
        "reportInputDuringAgentSpeech": "any", "welcomeGreeting": "",
        "partialPrompts": "true", "partialPromptOnHangup": "false", "events": "speaker-events",
        "ttsProvider": tts_provider, "voice": voice_en, "ttsLanguage": "en-US",
        "transcriptionProvider": stt_provider, "transcriptionLanguage": "en-US", "hints": SPEECH_HINTS,
    })
    ET.SubElement(relay, "Language", code="en-US", ttsProvider=tts_provider,
                  voice=voice_en, transcriptionProvider=stt_provider, speechModel=speech_model)
    ET.SubElement(relay, "Language", code="fr-FR", ttsProvider=tts_provider,
                  voice=voice_fr, transcriptionProvider=stt_provider, speechModel=speech_model)
    if caller_hash:
        ET.SubElement(relay, "Parameter", name="callerSession", value=caller_hash)
    return Response(ET.tostring(root, encoding="utf-8", xml_declaration=True), media_type="application/xml")


def start_outbound_call(destination: str, base_url: str) -> str:
    client = Client(os.environ["TWILIO_ACCOUNT_SID"], os.environ["TWILIO_AUTH_TOKEN"],
                    http_client=TwilioHttpClient(timeout=10))
    call = client.calls.create(to=destination, from_=os.environ["TWILIO_PHONE_NUMBER"],
                               url=f"{base_url}/twiml/voice", method="POST")
    return call.sid


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.db = Database(salt=os.getenv("SWITCHBOARD_CALLER_SALT") or None)
    app.state.hub = ConsoleLiveHub()
    async with httpx.AsyncClient(timeout=httpx.Timeout(15, connect=5)) as client:
        app.state.http = client
        yield


def create_app() -> FastAPI:
    app = FastAPI(title="Station 9: Valiant Wire", version=VERSION, lifespan=lifespan)
    base = urlsplit(configured_base())
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[f"{base.scheme}://{base.netloc}"] if base.netloc else [],
        allow_origin_regex=LOCAL_ORIGIN, allow_methods=["GET", "POST"],
        allow_headers=["Content-Type", "Authorization", "X-Outbound-Key"],
    )

    @app.middleware("http")
    async def no_store(request: Request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/health")
    async def health():
        return {
            "status": "ok", "twilioConfigured": twilio_configured(), "voiceSdkConfigured": voice_sdk_configured(),
            "outboundEnabled": env_flag("OUTBOUND_CALL_ENABLED"),
            "phoneNumber": os.getenv("TWILIO_PHONE_NUMBER") or None,
            "llmProvider": select_provider(), "activeCalls": len(app.state.hub.active), "version": VERSION,
            "liveView": public_live_view(),
        }

    @app.get("/api/preflight")
    async def preflight():
        """Secret-free live-deploy & runtime readiness diagnostics for judges and operators."""
        base_url = configured_base()
        https_ready = usable_https_base(base_url)
        auth_token_set = bool(os.getenv("TWILIO_AUTH_TOKEN", "").strip())
        sig_enforced = signature_enforced()
        sig_ready = sig_enforced and auth_token_set
        relay_ready = https_ready and sig_ready
        sdk_ready = voice_sdk_configured()
        outbound_enabled = env_flag("OUTBOUND_CALL_ENABLED")
        outbound_creds = twilio_configured()
        outbound_key = bool(os.getenv("OUTBOUND_API_KEY", "").strip())
        outbound_ready = outbound_enabled and outbound_creds and outbound_key and https_ready
        provider = select_provider()
        llm_ready = provider != "mock"
        sqlite_check = app.state.db.probe_write()
        audio_dir = ROOT / "audio"
        present_cues = sum(1 for name in EXPECTED_AUDIO_CUES if (audio_dir / name).is_file())
        cues_ready = present_cues == len(EXPECTED_AUDIO_CUES)
        live_ready = sig_ready and relay_ready and sqlite_check["ready"] and cues_ready
        return {
            "service": "station9-valiant-wire",
            "version": VERSION,
            "status": "live-ready" if live_ready else "demo",
            "live_ready": live_ready,
            "checks": {
                "twilio_webhook_signature": {
                    "enforced": sig_enforced,
                    "auth_token_configured": auth_token_set,
                    "ready": sig_ready,
                },
                "conversation_relay_wss": {
                    "path": "/ws/relay",
                    "simulator": "/ws/sim",
                    "twiml_voice": "/twiml/voice",
                    "https_base_configured": https_ready,
                    "ready": relay_ready,
                },
                "voice_sdk_browser_token": {
                    "path": "/api/twilio/token",
                    "configured": sdk_ready,
                    "ready": sdk_ready,
                },
                "outbound_calling": {
                    "enabled": outbound_enabled,
                    "credentials_configured": outbound_creds,
                    "outbound_key_configured": outbound_key,
                    "ready": outbound_ready,
                },
                "live_view": {
                    "public_live_view": public_live_view(),
                    "operator_key_configured": bool(os.getenv("CONSOLE_API_KEY", "").strip()),
                },
                "llm_provider": {
                    "provider": provider,
                    "mode": "live" if llm_ready else "mock",
                    "ready": llm_ready,
                },
                "sqlite_write": sqlite_check,
                "audio_cues": {
                    "present": present_cues,
                    "expected": len(EXPECTED_AUDIO_CUES),
                    "ready": cues_ready,
                },
            },
        }

    @app.post("/twiml/voice")
    async def voice(request: Request):
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_FORM:
                raise HTTPException(413, "Voice webhook form is too large.")
            body.extend(chunk)
        try:
            params = parse_twilio_form(body)
        except (UnicodeError, ValueError):
            raise HTTPException(400, "Invalid voice webhook form.") from None
        authenticated = verify_voice_webhook(request, params)
        if signature_enforced() and not authenticated:
            raise HTTPException(403, "Invalid Twilio signature.")
        base_url = urlsplit(configured_base() or str(request.base_url))
        root = base_url.path.rstrip("/")
        relay_url = urlunsplit(("wss", base_url.netloc, root + "/ws/relay", "", ""))
        # Only a signed webhook can disclose a PSTN caller's console ID.
        caller_hash = caller_from_form(app.state.db, params) if authenticated else None
        return twiml_response(relay_url, caller_hash)

    @app.websocket("/ws/relay")
    async def relay(socket: WebSocket):
        origin = socket.headers.get("origin")
        verified = verify_websocket(socket)
        if (not verified and socket.headers.get("x-twilio-signature")) or (origin and not origin_allowed(origin) and not verified):
            await socket.close(code=1008)
            return
        if signature_enforced() and not (verified or origin_allowed(origin)):
            await socket.close(code=1008)
            return
        media_base = configured_base()
        if verified and not media_base:
            base = urlsplit(str(socket.base_url))
            media_base = urlunsplit(("https", base.netloc, base.path.rstrip("/"), "", ""))
        session = RelaySession(socket, app.state.db, app.state.hub, app.state.http,
                               twilio=verified, media_base=media_base if verified else "")
        await session.run()

    @app.websocket("/ws/sim")
    async def simulator(socket: WebSocket):
        """The browser simulator. It is never treated as Twilio, so every id it sends must be SIM-."""
        origin = socket.headers.get("origin")
        if (origin or signature_enforced()) and not origin_allowed(origin):
            await socket.close(code=1008)
            return
        session = RelaySession(socket, app.state.db, app.state.hub, app.state.http, twilio=False, media_base="")
        await session.run()

    def session_hash(session_id: str) -> str:
        if not SESSION_ID.fullmatch(session_id) or session_id == PSTN_CHANNEL:
            raise HTTPException(404, "Unknown session.")
        if session_id.startswith(VIEW_PREFIX):
            if session_id not in app.state.hub.views:
                raise HTTPException(404, "Unknown session.")
            return app.state.hub.views[session_id]
        if is_e164(session_id):
            return app.state.db.identity(session_id, "simulator-phone")
        return resolve_session(app.state.db, session_id)

    @app.websocket("/ws/console/{session_id}")
    async def console(socket: WebSocket, session_id: str, live_only: bool = True):
        origin = socket.headers.get("origin")
        if origin and not origin_allowed(origin):
            await socket.close(code=1008)
            return
        protocol = "switchboard-console" if "switchboard-console" in socket.scope["subprotocols"] else None
        db, hub = app.state.db, app.state.hub

        async def refuse():
            # Accepted first, so the browser receives 1008 and stops retrying.
            await socket.accept(subprotocol=protocol)
            await socket.close(code=1008)

        if session_id == PSTN_CHANNEL:
            # The live feed carries phone calls only. Without the console key it is masked and read-only,
            # and only an operator may widen it to simulator calls with live_only=false.
            token = operator_token(socket)
            operator = operator_authorized(token)
            if (token and not operator) or not (operator or public_live_view()):
                await refuse()
                return
            channel = ALL_CHANNEL if operator and not live_only else PSTN_CHANNEL
            await serve_console(socket, db, hub, channel, subprotocol=protocol, public=not operator)
            return
        try:
            caller_hash = session_hash(session_id)
        except HTTPException:
            await refuse()
            return
        view = session_id if session_id.startswith(VIEW_PREFIX) else None
        await serve_console(socket, db, hub, caller_hash, subprotocol=protocol, view=view)

    @app.get("/api/state/{session_id}")
    async def state(session_id: str):
        current = snapshot(app.state.db, app.state.hub, session_hash(session_id))
        return public_snapshot(current, session_id) if session_id.startswith(VIEW_PREFIX) else current

    @app.get("/api/cases/{case_id}/audit")
    async def audit(case_id: str):
        caller_hash = session_hash(case_id)
        tracker = app.state.hub.telemetry.get(caller_hash)
        _, snap_turns, _ = app.state.db.snapshot(caller_hash)
        fallback = [turn["latency_ms"] for turn in snap_turns if turn["latency_ms"] is not None]
        latency = (tracker.summary(fallback_ttft=fallback) if tracker is not None
                   else VoiceLatencyTracker().summary(fallback_ttft=fallback))
        return build_audit(app.state.db, caller_hash, active=caller_hash in app.state.hub.active,
                           version=VERSION, latency=latency)

    @app.post("/api/session/{session_id}/reset")
    async def reset(session_id: str, request: Request):
        if (origin := request.headers.get("origin")) and not origin_allowed(origin):
            raise HTTPException(403, "Origin not allowed.")
        if session_id.startswith(VIEW_PREFIX):
            raise HTTPException(403, "Live views are read-only.")
        caller_hash = session_hash(session_id)
        if caller_hash in app.state.hub.active:
            raise HTTPException(409, "End the active call before resetting the case.")
        app.state.db.reset_session(caller_hash)
        app.state.hub.telemetry.pop(caller_hash, None)
        current = snapshot(app.state.db, app.state.hub, caller_hash)
        app.state.hub.publish(caller_hash, "state", snapshot=current)
        return current

    @app.get("/api/twilio/token")
    async def token():
        return mint_voice_token()

    @app.post("/api/call/outbound", status_code=201)
    async def outbound(call: OutboundCall, request: Request):
        if not env_flag("OUTBOUND_CALL_ENABLED"):
            raise HTTPException(403, "Outbound calls are disabled.")
        if not is_e164(call.to):
            raise HTTPException(422, "Destination must be an E.164 telephone number.")
        if not outbound_authorized(request.headers.get("x-outbound-key")):
            raise HTTPException(403, "Outbound authorization is required.")
        base_url = configured_base()
        if not twilio_configured() or not usable_https_base(base_url):
            raise HTTPException(503, "Outbound calls require Twilio credentials and a public HTTPS URL.")
        ip = request.client.host if request.client else "unknown"
        allowed, retry = check_outbound_limits(app.state.db, ip, call.to)
        if not allowed:
            raise HTTPException(429, "Outbound call limit reached.", headers={"Retry-After": str(retry)})
        try:
            sid = await run_in_threadpool(start_outbound_call, call.to, base_url)
        except (TwilioException, RequestException, OSError) as exc:
            LOG.warning("Twilio outbound call failed (%s)", type(exc).__name__)
            raise HTTPException(502, "Twilio could not start the outbound call.") from None
        return JSONResponse({"callSid": sid, "sessionId": app.state.db.identity(call.to)}, status_code=201)

    app.mount("/audio", StaticFiles(directory=ROOT / "audio"), name="audio")
    if (ROOT / "web" / "dist").is_dir():
        app.mount("/", StaticFiles(directory=ROOT / "web" / "dist", html=True), name="web")
    return app


app = create_app()
