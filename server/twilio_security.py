"""Twilio request authentication and outbound call controls."""

import base64
import hmac
import os
import re
import secrets
from urllib.parse import parse_qs, urlsplit, urlunsplit

from twilio.jwt.access_token import AccessToken
from twilio.jwt.access_token.grants import VoiceGrant

E164 = re.compile(r"\+[1-9][0-9]{1,14}\Z")


def compute_twilio_signature(auth_token: str, url: str, params) -> str:
    pieces = [url]
    for name in sorted(set(params)):
        if hasattr(params, "getlist"):
            values = params.getlist(name)
        elif hasattr(params, "getall"):
            values = params.getall(name)
        else:
            value = params[name]
            values = value if isinstance(value, (list, tuple)) else [value]
        for value in sorted(set(values)):
            pieces.extend((name, value))
    digest = hmac.digest(auth_token.encode(), "".join(pieces).encode(), "sha1")
    return base64.b64encode(digest).decode("ascii")


def verify_twilio_signature(auth_token: str, url: str, params, signature: str | None) -> bool:
    if not auth_token or not signature or not signature.isascii():
        return False
    return hmac.compare_digest(compute_twilio_signature(auth_token, url, params), signature)


def signature_enforced() -> bool:
    flag = os.getenv("ENFORCE_TWILIO_SIGNATURE", "auto").strip().lower()
    return flag == "true" or (flag == "auto" and bool(os.getenv("TWILIO_AUTH_TOKEN", "").strip()))


def public_url(connection, *, websocket: bool = False) -> str:
    """Reconstruct Twilio's externally visible URL, including raw query bytes."""
    configured = os.getenv("PUBLIC_BASE_URL", "").strip().rstrip("/")
    base = urlsplit(configured or str(connection.base_url))
    secure = base.scheme in {"https", "wss"}
    scheme = ("wss" if secure else "ws") if websocket else ("https" if secure else "http")
    scope = connection.scope
    path = (scope.get("raw_path") or scope["path"].encode()).decode("ascii")
    if configured and base.path.strip("/") and not path.startswith(base.path.rstrip("/") + "/"):
        path = base.path.rstrip("/") + path
    return urlunsplit((scheme, base.netloc, path, scope["query_string"].decode("ascii"), ""))


def verify_voice_webhook(connection, params) -> bool:
    token = os.getenv("TWILIO_AUTH_TOKEN", "")
    signature = connection.headers.get("x-twilio-signature")
    url = public_url(connection)
    if verify_twilio_signature(token, url, params, signature):
        return True
    parts = urlsplit(url)
    # Twilio can omit the explicit port when signing HTTPS Voice callbacks.
    if parts.scheme == "https" and parts.port is not None:
        host = parts.hostname
        authority = f"[{host}]" if ":" in host else host
        return verify_twilio_signature(token, urlunsplit(parts._replace(netloc=authority)), params, signature)
    return False


def verify_websocket(connection) -> bool:
    signature = connection.headers.get("x-twilio-signature")
    url = public_url(connection, websocket=True)
    parts = urlsplit(url)
    trailing = urlunsplit(parts._replace(path=parts.path.rstrip("/") + "/"))
    return any(verify_twilio_signature(os.getenv("TWILIO_AUTH_TOKEN", ""), candidate, {}, signature)
               for candidate in (url, trailing))


def parse_twilio_form(body: bytes) -> dict[str, list[str]]:
    return parse_qs(body.decode("utf-8"), keep_blank_values=True, max_num_fields=128,
                    errors="strict")


def is_e164(number: str) -> bool:
    return bool(E164.fullmatch(number))


def env_flag(name: str) -> bool:
    return os.getenv(name, "").strip().lower() == "true"


VOICE_ENV = ("TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID")


def voice_sdk_configured() -> bool:
    return all(os.getenv(key, "").strip() for key in VOICE_ENV)


def twilio_configured() -> bool:
    return all(os.getenv(key, "").strip() for key in
               ("TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER"))


def mint_voice_token(identity: str | None = None) -> dict:
    if not voice_sdk_configured():
        return {"configured": False, "reason": "Twilio Voice SDK credentials are incomplete."}
    account, key, secret, app_sid = (os.environ[name].strip() for name in VOICE_ENV)
    identity = identity or f"switchboard-{secrets.token_hex(12)}"
    token = AccessToken(account, key, secret, identity=identity, ttl=600)
    token.add_grant(VoiceGrant(outgoing_application_sid=app_sid))
    return {"configured": True, "token": token.to_jwt(), "identity": identity, "expiresIn": 600}


def outbound_authorized(provided: str | None) -> bool:
    expected = os.getenv("OUTBOUND_API_KEY", "")
    return bool(expected and provided and hmac.compare_digest(expected.encode(), provided.encode()))


def check_outbound_limits(db, ip: str, destination: str) -> tuple[bool, int]:
    limit = max(1, int(os.getenv("OUTBOUND_RATE_LIMIT_PER_HOUR", "3")))
    global_limit = max(1, int(os.getenv("OUTBOUND_GLOBAL_RATE_LIMIT_PER_HOUR", "12")))
    return db.check_rate_limits({
        f"outbound:ip:{db.identity(ip, 'ip')}": limit,
        f"outbound:destination:{db.identity(destination)}": limit,
        "outbound:global": global_limit,
    })
