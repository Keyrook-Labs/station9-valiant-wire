# Station 9: Valiant Wire · 2:40 demo video script

*A 1987 North Sea Maritime Mystery over Twilio ConversationRelay*

Hard limit: under 3 minutes. Target **2:40**, never above 2:45.
Rule for the edit: a live call is working within the first 10–15 seconds. Cut setup, loading and dead air.

## Setup (off camera)

- Deployed and tested per [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md). Use a real LLM key so TTFT figures are meaningful.
- With a real LLM, replies to what you *say* are reworded each time. The **keep** quotes are the scripted versions; cut on the facts (21:14, 74, 21:22, one nine). Greetings and vault lines are always scripted.
- A real phone on speaker, keypad visible to a second camera (picture-in-picture, bottom right). Hide your own number.
- Console full screen at `https://<host>/`. **Protocol Inspector → Watch Twilio calls → Follow**, then close the drawer.
- A fresh case for your number (reset steps in DEPLOY_TWILIO.md), so the call shows **Call #1**.
- Dry run twice. Record screen, phone camera and call audio together.
- Wait for each line to finish before pressing a key. The only deliberate interruption is Viktor.
- The lines run longer than the slots below. Record the whole call, then trim each reply to the words marked **keep**. Never reorder lines or dub audio.

### What moves on screen during a phone call

Everything follows a PSTN call once **Follow** is on: patch cord, transcript, status lamp, clues, chart, lock proofs, case beat rail, vault tubes, seals, the Case Dossier and the tape deck. The deck reads the relay frames the server sends to Twilio:

- The ring cue puts the deck in its ringing pattern for about 1.4 s.
- The reels spin and the VU needle moves while Twilio voices a reply. The run time is estimated from the reply length (15 characters a second, plus 1.2 s), because tokens arrive faster than Twilio speaks them.
- When you talk over a character, the server's rollback jolts the reels backwards for 0.35 s, pegs the VU needle in the red, lights the peak lamp, and the caption reads **Cut in, tail rolled back**.

The deck follows the frames, not the audio itself, so the reels can stop a moment before or after Twilio's voice, depending on the voice's pace. Keep the deck in frame during Viktor's cut-in; it is the clearest shot of the interruption.

## Script

VO is your voiceover. Keep it quiet or absent while characters speak.

### 0:00–0:15 · A live call, immediately

| Screen | Audio |
|---|---|
| Open on the phone already ringing through. Answer. Console status **On call**, **Call #1**, jewel on EXT 0, reels turning, Maren's line printing in the intercept log. | Ring cue, then Maren. **Keep:** "Station Nine, North Sea maritime watch. November, nineteen eighty-seven… MV Valiant is missing." |

Caption: `LIVE PHONE CALL · Twilio ConversationRelay`

### 0:15–0:45 · Clue, patch, French

| Time | Action on camera | Say on the call | Keep |
|---|---|---|---|
| 0:15 | Speak | "What happened during the radar blackout?" | "The radar went dark at twenty-one fourteen" |
| 0:22 | **Press `1`.** Cord swings to MOREAU | — | patch click, "Radio archive, Moreau speaking." |
| 0:27 | Speak | "Bonjour, read me the coastguard cable." | radio static, "Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise." Plate flips to **FR-FR**. Lock proofs **D1** and **D2** warm up: 7, 4, `EX-03` |
| 0:36 | Speak | "En anglais. Qui a effacé la bande quatre ?" | "Tape Four was wiped at twenty-one twenty-two". Plate returns to **EN-US** |

VO at 0:40: "Seventy-four. Remember it."

### 0:45–1:25 · Cut him off

| Time | Action on camera | Say on the call | Keep |
|---|---|---|---|
| 0:45 | **Press `2`.** Cord swings to VIKTOR | — | "I was at Pier Two until twenty-one thirty, checking the winch relays, and—" |
| 0:54 | Talk over him | "You're lying! Tape Four was wiped at twenty-one twenty-two." | Audio stops mid-sentence. Reels jolt back, VU needle pegs red |
| 1:00 | Zoom on intercept log, then the lock proofs | — | Red strikethrough and **ROLLED BACK**. `D3` and `D4` stay **SEALED**: he has not said the digits yet |
| 1:05 | Let him answer. If silent, ask "What was that?" | | "You cut me off. Let me finish… The backup reel ends in one nine." `D3` and `D4` warm up as soon as his line prints, several seconds before the voice reaches the digits |
| 1:17 | Zoom on case ledger | — | **CONTRADICTION** `viktor_timeline`, chart label `REEL ··19`, lock proofs 4/4 (`D3`, `D4`: 1, 9, `EX-06`) |

VO at 1:00: "The server keeps only what I actually heard. He can't remember saying the rest."

### 1:25–1:55 · Tape vault

| Time | Action on camera | Keep |
|---|---|---|
| 1:25 | **Press `3`.** Cord swings to VAULT | "Station Nine tape vault. Enter the four digit code." |
| 1:32 | VO: "Seven-four from the cable. One-nine from Viktor." | |
| 1:36 | **Press `7` `4` `1` `9`** one at a time, phone keypad in frame. Each tube lights | keypad tones |
| 1:42 | | vault unlock cue, "Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant…" |
| 1:47 | Hold on the chart and ledger | Crimson diversion course lights, **CASE CLOSED** |
| 1:50 | Click **Case Dossier** in the ledger head, hold, then `Esc` | **DECLASSIFIED // STATION 9**, the 8-minute contradiction and four digit proofs with their quotes |

The chart shows 6/7 here because this route skips the Bergen manifest.

### 1:55–2:25 · It remembers, and here is the wire

| Time | Action on camera | Say |
|---|---|---|
| 1:55 | Hang up. Redial at once (cut the ringing) | |
| 2:00 | Answer. Header shows **Call #2** | **Keep:** "Welcome back to Station Nine. Tape Four is open. We know who diverted the Valiant." |
| 2:08 | Open **Protocol Inspector**, tick **Hide text token frames** | VO: "A new call. Same phone, same case, from SQLite. We store a salted hash, not the number." |
| 2:12 | Scroll slowly, pausing on `setup`, `play`, `dtmf`, `language`, `interrupt` | VO: "These are the real ConversationRelay frames: setup, language switch, interrupt, keypad, audio cue." |
| 2:20 | Point at **HMAC verified**, **Last TTFT** and **Avg TTFT** | VO: read the number on screen, as "server time to first token". |

The newest frames are at the top. The `setup` frame to show is the one from this second call. Check the other frames are still listed in your dry run.

Do not show the console key or your phone number. Blur the `sessionId` if you will reuse this deployment's case.

### 2:25–2:40 · Architecture and close

| Screen | VO |
|---|---|
| `docs/architecture.svg`, full frame | "One FastAPI process. Twilio ConversationRelay handles speech both ways over a signed WebSocket. The server owns the story, the model only voices it, and SQLite keeps the case." |
| End card: **Station 9: Valiant Wire**, phone number, repo URL, `Track 2 · The Voice-First NPC` | "Station Nine is on the line. Call it." |

## v1.5 extras for retakes and B-roll

- **Case beat rail** (under the intercept head): **Standby**, **Harbour Check**, **Lighthouse Signal**, **Contradiction Caught**, **Vault Opened**. A key winds a throwaway case to that moment in the browser simulator. It is handy for close-ups, but it is not your phone call, so do not present it as one.
- **Digit cells.** Click a lit `D1`–`D4` cell to light its ledger card, chart pin and intercept line in one shot.
- **Print A4 Dossier** gives a one-page prop for a desk shot.
- **Protocol Inspector → Export Wire Log (.json)** saves the case's relay frames, clue order, contradiction proof and channel patches, with phone numbers and keys masked. Scroll the file for a B-roll shot of the evidence behind the console.
- Test count, if you quote one: 238 automated tests (109 pytest, 129 Vitest).

## Pre-upload check

- [ ] Under 3:00, live call audible before 0:15
- [ ] Every claim in the VO is visible or audible in the footage
- [ ] "The model only voices it" kept only if a real LLM was on; with `mock`, say "the story is scripted on the server"
- [ ] No secrets, console key or personal number on screen
- [ ] Uploaded to YouTube as **Public**, plays while logged out
