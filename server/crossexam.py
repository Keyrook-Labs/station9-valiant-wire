"""Viktor's cross-examination: which exhibits a caller's accusation cites, and how Viktor answers.

Only exhibits the caller has actually heard count, and the alibi cracks on one pair: the 21:22 wipe
from his terminal (EX-04) against his own account of Pier Two until 21:30 (EX-05). The server decides
the outcome from the caller's words. The verdict lines are scripted, so no model can confess early.
"""

import re

from .replies import Action, Reply

# The two exhibits that together put Viktor at the keyboard: the wipe, and his own contradicting account.
WINNING = ("tape4_erasure", "viktor_alibi")

# What a caller might say to cite each exhibit, as speech-to-text writes it.
CITATIONS = {name: re.compile(pattern, re.IGNORECASE) for name, pattern in {
    "logbook_gap": r"\bradar\b|\bblack[- ]?out\b|\blog ?book\b|\b(?:operator'?s?|radar) log\b|\bdistress\b"
                   r"|21\s?[:h.]?\s?14|twenty[- ]?one[- ]fourteen|nine[- ]fourteen",
    "manifest_weight": r"\bmanifest\b|\bcrate\b|\bbergen\b|\bcargo\b|\b(?:four|4)[- ]?ton",
    "french_cable": r"\bcable\b|\bcoast ?guard\b|\bbeacon\b|seventy[- ]four|\b74\b|\bdivert(?:ed|ing|s)?\b",
    "tape4_erasure": r"\btape ?(?:4|four)\b|\bwip(?:e|ed|es|ing)\b|\beras(?:e|ed|es|ing|ure)\b"
                     r"|\bdelet(?:e|ed|es|ing)\b|\bterminal\b|\bregister\b|\b(?:your|own) key\b|21\s?[:h.]?\s?22"
                     r"|twenty[- ]?one[- ]twenty[- ]?two|nine[- ]twenty[- ]?two|\b9[:.]22\b",
    "viktor_alibi": r"\bpier\b|\balibi\b|\bwinch(?:es)?\b|21\s?[:h.]?\s?30|twenty[- ]?one[- ]thirty"
                    r"|nine[- ]thirty|\b9[:.]30\b|half (?:past )?nine|\byour (?:story|timeline|shift)\b"
                    r"|\byou (?:said|told me|claim(?:ed)?) (?:that )?you (?:were|was)\b",
}.items()}
ACCUSATION = re.compile(
    r"\b(?:lying|liar|lie[ds]?|accus\w*|guilty|admit|confess\w*|explain|proof|prove\w?|evidence|contradict\w*"
    r"|cover(?:ing|ed)?[- ]?up|tamper\w*|sabotag\w*|smuggl\w*|menteur|mensonge|vous mentez)\b"
    r"|\b(?:it was you|you did(?: it| this)?|you(?:'re| are) the one|you (?:weren't|were not|can't have been)"
    r"|i know what you did|that(?:'s| is) (?:not true|impossible))\b", re.IGNORECASE)
WHEREABOUTS = re.compile(
    r"\b(?:where (?:were|was) you|where have you been|where did you go|what were you doing|your whereabouts"
    r"|what(?:'s| is) your alibi|were you (?:at|on) (?:the )?pier)\b", re.IGNORECASE)
REPEAT = re.compile(
    r"\b(?:what was that|say (?:that |it )?again|repeat(?: that| it)?|come again|pardon|go on|carry on|continue"
    r"|finish (?:it|that|what)|what did you (?:just )?say|didn'?t (?:hear|catch)|tell me again|you were saying)\b",
    re.IGNORECASE)

ALIBI = "I was at Pier Two until twenty-one thirty, checking the winch relays."
# The reel digits are not the last words: a key pressed on a phone right after them must not take them back.
ADMISSION = ("All right. All right, stop. I was never on Pier Two. I keyed that terminal at twenty-one twenty-two "
             "and wiped Tape Four. The backup reel is still in your vault, and I'm releasing it. It ends in one nine. "
             "Take your tape, Station Nine. I'm finished.")
REPRISE = "You've had my answer. The reel is released. It ends in one nine."
NOUNS = {"logbook_gap": "A radar blackout", "manifest_weight": "A crate out of Bergen",
         "french_cable": "A coastguard cable"}


def cited(query: str) -> tuple[str, ...]:
    """The exhibits the caller's words point at, in ledger order."""
    return tuple(name for name, pattern in CITATIONS.items() if pattern.search(query))


def admission(*, barged: bool) -> Reply:
    opening = "Stop talking over me. " if barged else ""
    return Reply(opening + ADMISSION,
                 (Action("unlock_clue", "vault_suffix"), Action("admit")), scripted=True)


def weak(text: str, exhibits: tuple[str, ...], *, barged: bool, restate: bool = False) -> Reply:
    """A rebuttal. It names the missing link and leaves the tape sealed."""
    opening = "Don't talk over me. " if barged else ""
    actions = (Action("unlock_clue", "viktor_alibi"),) if restate else ()
    return Reply(opening + text, actions, verdict=(Action("accuse", ("rebuttal", exhibits, barged)),), scripted=True)


def judge(exhibits: tuple[str, ...], state: dict, *, barged: bool) -> Reply:
    """Weighs one accusation against what the caller has heard."""
    heard = tuple(name for name in exhibits if name in state["unlockedClues"])
    unheard = tuple(name for name in exhibits if name not in state["unlockedClues"])
    if all(name in heard for name in WINNING):
        reply = admission(barged=barged)
        return Reply(reply.text, reply.actions, scripted=True, verdict=(
            Action("accuse", ("pending", WINNING, barged)),
            Action("record_contradiction", "viktor_timeline"), Action("adjust_suspicion", 30)))
    if "viktor_alibi" in unheard:
        return weak(f"You never heard me out. {ALIBI} Now what exactly do you think you've got?",
                    heard, barged=barged, restate=True)
    if unheard:
        return weak("Who told you that? Nobody on this line has. Get it on the record from your own witnesses "
                    "before you throw it at me.", heard, barged=barged)
    if "tape4_erasure" in heard:
        return weak("So a machine was used at twenty-one twenty-two. You haven't said where I was when it was. "
                    "Put my own account against your clock, or don't waste my time.", heard, barged=barged)
    if "viktor_alibi" in heard:
        return weak("Pier Two until twenty-one thirty. Yes. And nothing you've said puts me near any terminal. "
                    "Find your archive register before you call me a liar.", heard, barged=barged)
    if heard:
        nouns = " and ".join(NOUNS[name].lower() for name in heard if name in NOUNS)
        return weak(f"{nouns[:1].upper()}{nouns[1:]}? None of that has my name on it. Put me at a keyboard and "
                    "a clock, or get off my line.", heard, barged=barged)
    return weak("Shouting isn't evidence, Station Nine. Bring me a time and a place off your own log.",
                (), barged=barged)


def respond(prompt: str, state: dict, *, barged: bool) -> Reply:
    """Viktor's answer to one caller turn. `barged` is True when the caller cut him off to say it."""
    query = prompt.casefold()
    status = state["crossExam"]["status"]
    exhibits = cited(query)
    charged = bool(ACCUSATION.search(query))
    # A plain question that touches only his alibi ("What about the winches?") asks; it does not accuse.
    asking = bool(WHEREABOUTS.search(query)) or (
        exhibits == ("viktor_alibi",) and query.rstrip().endswith("?") and not charged)
    accusing = charged or any(name != "viktor_alibi" for name in exhibits) or (
        "viktor_alibi" in exhibits and not asking)
    repeating = bool(REPEAT.search(query))
    if state["caseSolved"]:
        return Reply("It's over. You have the tape. Leave me be.", scripted=True)
    if status == "broken":
        return Reply(REPRISE, (Action("unlock_clue", "vault_suffix"),), scripted=True)
    # A confession he has started is his to finish: the caller need not argue the case again.
    if status == "pending" and (accusing or repeating or barged):
        return admission(barged=barged)
    if accusing and (exhibits or not repeating):
        return judge(exhibits, state, barged=barged)
    if barged or repeating:
        opening = "You cut me off. Let me finish." if barged else "I'll say it once more."
        return Reply(f"{opening} {ALIBI}", (Action("unlock_clue", "viktor_alibi"),), scripted=True)
    if asking or re.search(r"\b(?:alibi|pier)\b", query):
        return Reply(f"Where was I? {ALIBI} Ask the night shift.", (Action("unlock_clue", "viktor_alibi"),))
    return Reply("Lind here. I have pumps to check. If this is about my shift, ask me where I was.")
