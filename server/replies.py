"""What a character says back, and the server-owned story changes it carries."""

import re
from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class Action:
    kind: Literal["unlock_clue", "adjust_trust", "adjust_suspicion", "record_contradiction", "switch_language",
                  "play_audio", "solve_case", "accuse", "admit"]
    value: object = ""


@dataclass(frozen=True)
class Reply:
    text: str
    # Applied once the whole line has been delivered. A barge-in before a fact takes that fact back.
    actions: tuple[Action, ...] = ()
    # Applied as soon as the caller's words are judged, whatever happens to the reply.
    verdict: tuple[Action, ...] = ()
    # Spoken exactly as written, never reworded by a model.
    scripted: bool = False

    @property
    def tokens(self) -> list[str]:
        return tokens(self.text)


def tokens(text: str) -> list[str]:
    """Preserve whitespace so joining chunks reproduces the exact reply."""
    return re.findall(r"\S+\s*|\s+", text)
