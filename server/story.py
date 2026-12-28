"""Canonical story, dialogue, and server-owned story mutations."""

import re
from dataclasses import dataclass
from typing import Literal

TITLE = "Station 9: Valiant Wire"
PIN = "7419"
VICTOR_CONTRADICTION = "viktor_timeline"
CHARACTERS = {
    "0": dict(name="Maren Solberg", role="Night Switchboard Operator, Station 9",
              voice="en-US-Neural2-F", ttsLanguage="en-US", transcriptionLanguage="en-US"),
    "1": dict(name="Dr. Henri Moreau", role="Bilingual Maritime Radio Archivist",
              voice="en-US-Neural2-D", ttsLanguage="en-US", transcriptionLanguage="en-US",
              alternateLanguage="fr-FR", alternateVoice="fr-FR-Neural2-B"),
    "2": dict(name="Viktor Lind", role="Harbor Chief Engineer",
              voice="en-US-Neural2-A", ttsLanguage="en-US", transcriptionLanguage="en-US"),
    "3": dict(name="Automated Tape Vault", role="Station 9 Evidence Storage",
              voice="en-US-Neural2-F", ttsLanguage="en-US", transcriptionLanguage="en-US"),
}
CLUES = {
    "logbook_gap": ("0", "The radar blackout", "Radar blacked out at 21:14, six minutes before the distress call."),
    "manifest_weight": ("0", "The unlisted crate", "An unlisted four-ton crate boarded MV Valiant at Bergen."),
    "french_cable": ("1", "The French cable", "A French coastguard cable mentioned code 74 and a diversion to Beacon Sector."),
    "tape4_erasure": ("1", "The Tape 4 erasure", "Tape 4 was wiped from the Harbor Engineering terminal at 21:22."),
    "viktor_alibi": ("2", "Viktor's alibi", "Viktor claims he was at Pier 2 until 21:30."),
    "vault_suffix": ("2", "The backup reel digits", "Viktor let slip that the backup reel digits are 19."),
    "blackbox_tape4": ("3", "The Tape 4 backup",
                       "Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22."),
}
# The two accounts behind VICTOR_CONTRADICTION: witness, the clue that puts it on file, its time and what it says.
TESTIMONY = (
    ("Moreau", "tape4_erasure", "21:22", "21:22 terminal wipe"),
    ("Viktor", "viktor_alibi", "21:30", "Pier 2 until 21:30"),
)
GREETINGS = {
    "0": "Maren Solberg, Station Nine. I can check the radar log or the Bergen manifest. Where do you want to start?",
    "1": "Radio archive, Moreau speaking. I have the French coastguard cable and the Tape Four register. Which would you like?",
    "2": "Harbor Engineering, Lind speaking. Make it quick. I was at Pier Two until twenty-one thirty, checking the winch relays, and anybody on the night shift can tell you that.",
    "3": "Station Nine tape vault. Enter the four digit code. Star clears. To leave the vault, press pound on an empty buffer, then the extension.",
}
FRENCH = re.compile(r"\b(bonjour|français|francais|câble|french|merci|salut|pouvez|parlez|je voudrais|s'il vous plaît)\b")
ENGLISH = re.compile(r"\b(english|anglais|back to english)\b")
TAPE = re.compile(r"\b(tape|bande|bobine|erasure|wiped|erase|deleted)\b|21[:h ]22|twenty.one twenty.two")
ALIBI = re.compile(r"\b(pier (?:2|two)|alibi|where were you)\b")
CONFRONTATION = re.compile(r"\b(tape (?:4|four)|lying|liar|lied|contradiction)\b|21[:h ]22|twenty.one twenty.two")
TRANSFER = re.compile(r"\b(?:transfer(?: me)? to|patch(?: me)? (?:through )?to|switch to|dial|extension)\s+(?:extension\s+)?(zero|one|two|three|[0-3]|maren|henri|moreau|viktor|lind|(?:the )?(?:tape )?vault)\b")
DESTINATIONS = {
    "zero": "0", "maren": "0", "one": "1", "henri": "1", "moreau": "1",
    "two": "2", "viktor": "2", "lind": "2", "three": "3",
    "vault": "3", "tape vault": "3", "the vault": "3", "the tape vault": "3",
}


@dataclass(frozen=True)
class Action:
    kind: Literal["unlock_clue", "adjust_trust", "adjust_suspicion", "record_contradiction", "switch_language", "play_audio", "solve_case"]
    value: str | int = ""


@dataclass(frozen=True)
class Reply:
    text: str
    actions: tuple[Action, ...] = ()

    @property
    def tokens(self) -> list[str]:
        return tokens(self.text)


def tokens(text: str) -> list[str]:
    """Preserve whitespace so joining chunks reproduces the exact reply."""
    return re.findall(r"\S+\s*|\s+", text)


def new_state() -> dict:
    return dict(trust=50, suspicion=0, activeExtension="0", currentLanguage="en-US",
                vaultBuffer="", unlockedClues=[], contradictions=[], caseSolved=False,
                callCount=0, previousCallSummary="", interruptionCount=0)


def transfer_target(prompt: str) -> str | None:
    match = TRANSFER.search(prompt.casefold())
    if match:
        target = match[1]
        return DESTINATIONS.get(target, target)
    return None


def greeting(extension: str) -> Reply:
    actions = (Action("unlock_clue", "viktor_alibi"),) if extension == "2" else ()
    return Reply(GREETINGS[extension], actions)


def welcome(state: dict) -> Reply:
    intro = "Station Nine, North Sea maritime watch. November, nineteen eighty-seven."
    if state["callCount"] > 1:
        intro = f"Welcome back to Station Nine. {state['previousCallSummary'] or 'Your investigation is still open.'}"
    return Reply(f"{intro} MV Valiant is missing. Press zero for the switchboard, one for the archive, two for engineering, or three for the tape vault.")


def viktor_contradiction(*, interrupted: bool = False) -> tuple[Action, ...]:
    """The alibi breaks. The reel digits are not filed here: only the line that says them files them."""
    return (Action("adjust_suspicion", 20 if interrupted else 30),
            Action("record_contradiction", VICTOR_CONTRADICTION))


def mock_respond(prompt: str, state: dict, *, language: str = "", interrupted: bool = False) -> Reply:
    query = prompt.casefold()
    extension = state["activeExtension"]
    if re.search(r"\b(last call|remember me|where were we|progress|catch me up)\b", query):
        summary = state["previousCallSummary"] if state["callCount"] > 1 else ""
        if summary and extension == "0":
            return Reply(f"I remember. {summary} Tell me which line you want patched through.")
    if re.search(r"\b(thank you|thanks|appreciate)\b", query) and extension in ("0", "2"):
        line = "You're welcome. Keep this on the night line." if extension == "0" else "Fine. Just keep my name off the report."
        return Reply(line, (Action("adjust_trust", 5),))
    if extension == "0":
        clues = []
        lines = []
        if re.search(r"radar|blackout|logbook|distress|21:14|missing|valiant|clue|happened", query):
            clues.append("logbook_gap")
            lines.append("I was on watch. The radar went dark at twenty-one fourteen, six minutes before the distress call. That gap was left blank in the log.")
        if re.search(r"manifest|crate|bergen|cargo|weight|smuggl", query):
            clues.append("manifest_weight")
            lines.append("The weigh sheet shows an unlisted four-ton crate went aboard at Bergen. Whoever signed the manifest left it off.")
        if clues:
            return Reply(" ".join(lines) + " Moreau might still have the radio traffic.",
                         tuple(Action("unlock_clue", clue) for clue in clues))
        return Reply("Maren here. The radar log and the Bergen manifest are both on my desk. Which one are you asking about?")
    if extension == "1":
        french = not ENGLISH.search(query) and (
            bool(FRENCH.search(query)) or language.casefold().startswith("fr")
            or (not language and state["currentLanguage"] == "fr-FR")
        )
        target = "fr-FR" if french else "en-US"
        actions = (Action("switch_language", target),)
        if TAPE.search(query):
            line = ("La bande quatre a été effacée à vingt et une heures vingt-deux, depuis le terminal du service technique du port."
                    if french else "Tape Four was wiped at twenty-one twenty-two from the Harbor Engineering terminal. That timestamp is in the archive register.")
            return Reply(line, actions + (Action("unlock_clue", "tape4_erasure"),))
        if re.search(r"cable|câble|coastguard|intercept|beacon|code|74|quote|message", query):
            if not ENGLISH.search(query):
                french = True
                actions = (Action("switch_language", "fr-FR"),)
            line = ("Voici le câble des garde-côtes. Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise. C'est la dernière transmission que j'ai."
                    if french else "The French coastguard cable said code seventy-four. It ordered the Valiant to Beacon Sector. That is the last transmission I have.")
            return Reply(line, actions + (Action("play_audio", "/audio/radio_static.wav"), Action("unlock_clue", "french_cable")))
        return Reply("Bonjour. Ici le docteur Moreau. Voulez-vous entendre le câble des garde-côtes ou consulter la bande quatre ?"
                     if french else "Moreau here. I can read the intercepted cable or check who accessed Tape Four.", actions)
    if extension == "2":
        if interrupted or CONFRONTATION.search(query) or (ALIBI.search(query) and "tape4_erasure" in state["unlockedClues"]):
            opening = "You cut me off. Let me finish." if interrupted else "Who gave you that timestamp?"
            actions = () if VICTOR_CONTRADICTION in state["contradictions"] else viktor_contradiction()
            return Reply(f"{opening} I said I was at the pier. That doesn't mean I touched the terminal. The backup reel ends in one nine. That's all I know.",
                         actions + (Action("unlock_clue", "vault_suffix"),))
        if ALIBI.search(query):
            return greeting("2")
        return Reply("Lind here. I have pumps to check. If this is about my shift, ask me where I was.")
    if state["caseSolved"]:
        return Reply("Tape Four is open. The recording is logged in your case file.")
    return Reply("Voice input is disabled for the lock. Enter the four digit code on your keypad.")


def apply_actions(state: dict, actions: tuple[Action, ...]) -> None:
    for action in actions:
        value = action.value
        if action.kind == "unlock_clue" and value not in state["unlockedClues"]:
            state["unlockedClues"].append(value)
        elif action.kind == "record_contradiction" and value not in state["contradictions"]:
            state["contradictions"].append(value)
        elif action.kind in ("adjust_trust", "adjust_suspicion"):
            field = action.kind.removeprefix("adjust_")
            state[field] = max(0, min(100, state[field] + int(value)))
        elif action.kind == "switch_language":
            state["currentLanguage"] = value
        elif action.kind == "solve_case":
            state["caseSolved"] = True


def vault_reply(code: str) -> Reply:
    if code == PIN:
        return Reply(CLUES["blackbox_tape4"][2], (
            Action("play_audio", "/audio/vault_unlock.wav"),
            Action("unlock_clue", "blackbox_tape4"), Action("solve_case"),
        ))
    return Reply("Access denied. The tape vault is still locked. Try again.", (
        Action("play_audio", "/audio/vault_denied.wav"),
    ))


def case_summary(state: dict) -> str:
    if state["caseSolved"]:
        return "Tape Four is open. We know who diverted the Valiant."
    count = len(state["unlockedClues"])
    if count:
        noun = "clue" if count == 1 else "clues"
        last_clue = CLUES[state["unlockedClues"][-1]][1]
        return f"We logged {count} {noun}. The latest was {last_clue.lower()}."
    return "We had just opened the Valiant file."
