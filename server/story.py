"""Canonical story, dialogue, and server-owned story mutations."""

import re

from . import crossexam
from .replies import Action, Reply, tokens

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
    "tape4_erasure": ("1", "The Tape 4 erasure",
                      "Tape 4 was wiped at 21:22 from the Harbor Engineering terminal, under Lind's own key."),
    "viktor_alibi": ("2", "Viktor's alibi", "Viktor claims he was at Pier 2 until 21:30."),
    "vault_suffix": ("2", "The backup reel digits", "Broken on the line, Viktor gave up the backup reel digits: 19."),
    "blackbox_tape4": ("3", "The Tape 4 backup",
                       "Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22."),
}
# What the caller must actually hear for each clue: every pattern, in the words delivered so far.
HEARD_FACTS = {clue: tuple(re.compile(pattern, re.IGNORECASE) for pattern in patterns) for clue, patterns in {
    "logbook_gap": (r"twenty[- ]one fourteen|\b21\s?[:h.]?\s?14\b|nine fourteen",),
    "manifest_weight": (r"\b(?:four|4)[- ]?ton|quatre tonnes",),
    "french_cable": (r"seventy[- ]four|soixante[- ]quatorze|\bseven[-, ]+four\b|\b7[- ]?4\b",),
    "tape4_erasure": (r"twenty[- ]one twenty[- ]two|vingt et une heures vingt[- ]deux|\b21\s?[:h.]?\s?22\b"
                      r"|nine twenty[- ]two", r"harbou?r engineering|terminal|service technique"),
    "viktor_alibi": (r"\bpier (?:two|2)\b|\bquai (?:deux|2)\b",
                     r"twenty[- ]one thirty|\b21\s?[:h.]?\s?30\b|nine[- ]thirty|half past nine"),
    "vault_suffix": (r"\b(?:one[-, ]+nine|nineteen|1[- ]?9)\b|\bun[-, ]+neuf\b|dix[- ]neuf",),
    "blackbox_tape4": (r"diverted (?:the )?(?:mv )?valiant",),
}.items()}
# Said by the vault to anyone who keys a code before the investigation has earned it.
LOCKOUT = "Insufficient clearance — obtain the operator log and cross-examine the discrepancy first."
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
TRANSFER = re.compile(r"\b(?:transfer(?: me)? to|patch(?: me)? (?:through )?to|switch to|dial|extension)\s+(?:extension\s+)?(zero|one|two|three|[0-3]|maren|henri|moreau|viktor|lind|(?:the )?(?:tape )?vault)\b")
DESTINATIONS = {
    "zero": "0", "maren": "0", "one": "1", "henri": "1", "moreau": "1",
    "two": "2", "viktor": "2", "lind": "2", "three": "3",
    "vault": "3", "tape vault": "3", "the vault": "3", "the tape vault": "3",
}


def new_state() -> dict:
    return dict(trust=50, suspicion=0, activeExtension="0", currentLanguage="en-US",
                vaultBuffer="", unlockedClues=[], contradictions=[], caseSolved=False,
                callCount=0, previousCallSummary="", interruptionCount=0, crossExam=new_exam())


def new_exam() -> dict:
    """Viktor's cross-examination. `sealed` until accused, then `rebuttal`, `pending` or `broken`."""
    return dict(status="sealed", attempts=0, cited=[], bargeIn=False, accusationTurn=None, admissionTurn=None)


def heard(clue: str, text: str) -> bool:
    """True when `text`, the words delivered to the caller, states the clue."""
    return all(pattern.search(text) for pattern in HEARD_FACTS.get(clue, ()))


def heard_from(clue: str, text: str) -> int:
    """How far into `text` a listener must get, in whole words, before it states `clue`."""
    return next((word.end() for word in re.finditer(r"\S+", text) if heard(clue, text[:word.end()])), len(text))


def clearance(state: dict) -> dict:
    """What the vault demands before it opens: each piece heard, and Viktor broken."""
    unlocked = state["unlockedClues"]
    return dict(operatorLog="logbook_gap" in unlocked, cableCode="french_cable" in unlocked,
                reelNumber="vault_suffix" in unlocked, crossExam=state["crossExam"]["status"] == "broken")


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
            line = ("La bande quatre a été effacée à vingt et une heures vingt-deux, depuis le terminal du service technique du port, avec la clé de Lind."
                    if french else "Tape Four was wiped at twenty-one twenty-two from the Harbor Engineering terminal, under Lind's own key. That timestamp is in the archive register.")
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
        return crossexam.respond(prompt, state, barged=interrupted)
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
        elif action.kind == "accuse":
            status, exhibits, barged = value
            exam = state["crossExam"]
            exam.update(status=status, attempts=exam["attempts"] + 1, cited=list(exhibits), bargeIn=barged)
        elif action.kind == "admit":
            state["crossExam"]["status"] = "broken"


def vault_reply(code: str, state: dict) -> Reply:
    # Without clearance every code gets the same answer, so the lock never confirms a guess.
    if not (state["caseSolved"] or all(clearance(state).values())):
        return Reply(LOCKOUT, (Action("play_audio", "/audio/vault_denied.wav"),))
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
