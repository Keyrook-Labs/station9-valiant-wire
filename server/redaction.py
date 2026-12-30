"""The one redactor. It runs before anything is stored, returned by the case API or broadcast.

It masks phone numbers (E.164, U.S. domestic ten and seven digit, spaced single digits, spelled out),
email, spoken URLs, Twilio SIDs, LLM keys, bearer tokens and configured secrets, including ones
that invisible or look-alike characters split or spell.
"""

import os
import re
import unicodedata

PHONE = "[phone]"
EMAIL = "[email]"
REDACTED = "[redacted]"

SECRET_ENV = (
    "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET",
    "TWILIO_TWIML_APP_SID", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
    "OUTBOUND_API_KEY", "CONSOLE_API_KEY", "SWITCHBOARD_CALLER_SALT",
)
# Characters that show nothing but can part a number or token in two: format characters (category Cf),
# and these controls, blank marks and fillers. It covers INVISIBLE in web/src/caseBrief.ts and more.
BLANK = re.compile(r"[\x00-\x08\x0e-\x1f\x7f-\x9f\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164"
                   r"\ufe00-\ufe0f\uffa0\U000e0000-\U000e0fff]")

# Two capital letters and 32 hex digits: CallSid (CA), Account (AC), API key (SK) and every other SID.
TWILIO_SID = re.compile(r"(?<![A-Za-z0-9])[A-Z]{2}[0-9a-fA-F]{32}(?![A-Za-z0-9])")
KEYS = re.compile(
    r"\bsk-[\w\-]{16,}"                   # OpenAI and Anthropic keys
    r"|\bAIza[\w\-]{30,}"                 # Google keys
    r"|\beyJ[\w\-]+\.[\w\-]+\.[\w\-]+"    # JWTs, such as a Voice SDK token
    r"|(?<![A-Za-z0-9])[A-Za-z0-9]{32,}(?![A-Za-z0-9])"   # auth tokens, key secrets, hashes
)
AUTHORIZATION = re.compile(r"\b(bearer|basic)\s+(?=[\w.~+/=\-]*\d)[\w.~+/=\-]{12,}", re.IGNORECASE)
URL_LOGIN = re.compile(r"(?<=://)[^/\s:@]+:[^/\s@]+(?=@)")
SPOKEN_URL = re.compile(r"\b(?:(?:https?|wss?|ftp)://|www\.)[^\s<>\"']*", re.IGNORECASE)
# E.164: whole, or else spaced out, or else a short run. A spaced number is taken whole, so no tail is left.
E164_IN_TEXT = re.compile(
    r"(?<!\d)\+[1-9](?:[0-9]{7,14}(?!\d)|(?:[\s().\-]{0,2}[0-9]){6,14}(?!\d)|[0-9]{1,14}(?!\d))")
# Speech-to-text writes numbers grouped, one digit at a time, as words, or a mix of all three:
# 415-555-0199, (415) 555 0199, 555.0199, 4 1 5 5 5 5 0 1 9 9, four one five 555 0199.
DIGIT_WORD = (r"(?:zero|oh|nought|one|two|three|four|five|six|seven|eight|nine|niner"
              r"|zéro|un|deux|trois|quatre|cinq|sept|huit|neuf)")
ONE_DIGIT = rf"(?:(?:\b(?:double|triple)[\s\-]+)?(?:\d|\b{DIGIT_WORD}\b))"
# Spaces, brackets, dots, commas and every kind of dash.
SEPARATOR = r"[\s().,;\-\u2010-\u2015\u2212]"
# A caller may also say the punctuation: "four one five dash five five five".
BETWEEN = rf"(?:{SEPARATOR}|\b(?:dash|hyphen|dot)\b)"
# Seven or more digits with at most three separators between neighbours.
GROUPED = re.compile(
    rf"(?<![\w+])(?:\+|\(\s?)?{ONE_DIGIT}(?:{BETWEEN}{{0,3}}{ONE_DIGIT}){{6,}}(?!\d)", re.IGNORECASE)
ADDRESS = re.compile(r"[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+")
DRAFT_ADDRESS = re.compile(r"[\w.+\-]+@[\w.\-]*\Z")
DRAFT_CREDENTIAL = re.compile(r"\b(?:sk-[\w\-]*|AIza[\w\-]*|(?:AC|AP|CA|SK|VX)[0-9a-fA-F]{4,31})\Z")
# A ten digit North American number, for identifiers, whose other digit runs are not phone numbers.
NANP = re.compile(r"(?<![A-Za-z0-9])(?:\+?1[\s.\-]?)?\(?[2-9]\d{2}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}(?![A-Za-z0-9])")
# Fields the server or Twilio writes as identifiers or URLs, not as something a person said.
IDENTIFIER_FIELDS = frozenset({"callSid", "sessionId", "source"})
# The end of a stream that could still be the first half of a number.
UNFINISHED = re.compile(rf"(?:[\d+(](?:\d|{BETWEEN})*|\b{DIGIT_WORD}\b{BETWEEN}*)\Z", re.IGNORECASE)
HOLD_LIMIT = 160


def visible(text: str) -> tuple[str, list[tuple[int, int]]]:
    """The text as it reads (NFKC, hidden characters gone) and the span of `text` behind each character."""
    glyphs: list[list] = []
    for index, char in enumerate(text):
        if unicodedata.category(char) == "Cf" or BLANK.match(char):
            continue
        if glyphs and unicodedata.combining(char):
            glyphs[-1][0] += char
            glyphs[-1][2] = index + 1
        else:
            glyphs.append([char, index, index + 1])
    read, spans = [], []
    for chars, start, end in glyphs:
        folded = unicodedata.normalize("NFKC", chars)
        read.append(folded)
        spans += [(start, end)] * len(folded)
    return "".join(read), spans


def mask(text: str, *rules: tuple[re.Pattern[str], str]) -> str:
    """`pattern.sub` for each `(pattern, replacement)` in turn, also matching through hidden characters.

    Matches in the text as sent and as it reads are both masked. Every other character is left as it was.
    """
    seen = None
    for pattern, replacement in rules:
        found = [(match.start(), match.end(), match.expand(replacement)) for match in pattern.finditer(text)]
        if not text.isascii() or BLANK.search(text):
            seen = seen or visible(text)  # read once, and again only after a rule changes the text
            read, spans = seen
            found += [(spans[match.start()][0], spans[match.end() - 1][1], match.expand(replacement))
                      for match in pattern.finditer(read)]
        if not found:
            continue
        pieces, done = [], 0
        for start, end, value in sorted(found, key=lambda item: (item[0], -item[1])):
            if start >= done:
                pieces += (text[done:start], value)
            done = max(done, end)  # an overlapping match widens the mask before it
        text, seen = "".join(pieces) + text[done:], None
    return text


def _secrets() -> list[tuple[re.Pattern[str], str]]:
    values = (os.getenv(name, "").strip() for name in SECRET_ENV)
    return [(re.compile(re.escape(value)), REDACTED) for value in values if len(value) >= 6]


def redact(text: str) -> str:
    """Anything a person or model said, or any payload value that could carry it."""
    return mask(text, (SPOKEN_URL, REDACTED), *_secrets(), (AUTHORIZATION, rf"\1 {REDACTED}"),
                (TWILIO_SID, REDACTED), (KEYS, REDACTED), (ADDRESS, EMAIL), (E164_IN_TEXT, PHONE), (GROUPED, PHONE))


def redact_partial(text: str) -> str:
    """Also cover unfinished addresses and credential prefixes as the caller is speaking."""
    return mask(redact(text.rstrip()), (DRAFT_ADDRESS, EMAIL), (DRAFT_CREDENTIAL, REDACTED))


def redact_identifier(text: str) -> str:
    """A CallSid, session id or URL. Their digit runs are not phone numbers unless shaped like one."""
    return mask(text, *_secrets(), (URL_LOGIN, REDACTED), (TWILIO_SID, REDACTED),
                (E164_IN_TEXT, PHONE), (NANP, PHONE))


def redact_payload(value, field: str = ""):
    """A protocol frame or any JSON value, keys included."""
    if isinstance(value, str):
        return redact_identifier(value) if field in IDENTIFIER_FIELDS else redact(value)
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and abs(value) >= 10**9:
        return PHONE  # ten or more digits sent as a number
    if isinstance(value, dict):
        return {redact(key): redact_payload(item, key) for key, item in value.items()}
    if isinstance(value, list):
        return [redact_payload(item, field) for item in value]
    return value


class NumberHold:
    """Buffers a token stream so a number split across tokens is logged, and so masked, as one string."""

    def __init__(self):
        self.pending = ""

    def push(self, token: str) -> str:
        """The text that is safe to send now, possibly empty."""
        self.pending += token
        if len(self.pending) < HOLD_LIMIT and UNFINISHED.search(self.pending):
            return ""
        return self.flush()

    def flush(self) -> str:
        ready, self.pending = self.pending, ""
        return ready
