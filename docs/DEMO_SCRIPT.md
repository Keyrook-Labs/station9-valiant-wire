# Station 9: Valiant Wire · 2:40 demo video script

*A 1987 North Sea Maritime Mystery over Twilio ConversationRelay*

Hard limit: under 3 minutes. Target **2:40**, never above 2:45.
Rule for the edit: **a live phone call is audible between 0:00 and 0:15**, and the video builds to the barge-in cross-examination of Viktor. Cut setup, loading and dead air.

## Setup (off camera)

- Deployed and tested per [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md). With a real LLM key, ordinary replies are reworded each time, so cut on the facts. Greetings, vault lines and the cross-examination verdicts are always scripted, word for word as below.
- A real phone on speaker, keypad visible to a second camera (picture-in-picture, bottom right). Hide your own number.
- Console full screen at `https://<host>/`. Press **Watch call** beside the number (or **Protocol Inspector → Watch Twilio calls → Watch**) *before* dialing, so the console pins your call as it attaches. No key is needed.
- A fresh case for your number (reset steps in DEPLOY_TWILIO.md), so the call shows **Call #1**.
- Dry run twice. Record screen, phone camera and call audio together.
- **Wait for each line to finish before pressing a key.** A key press stops the voice, and whatever you had not heard is not delivered. The only deliberate interruptions are your two barge-ins on Viktor.
- The lines run longer than the slots below. Record the whole call, then trim each reply to the words marked **keep**. Never reorder lines or dub audio.

### What moves on screen during a phone call

Everything follows the pinned call: patch cord, transcript, status lamp, clues, chart, lock proofs, cross-exam strip, case beat rail, vault tubes, seals, the Case Dossier and the tape deck. The deck reads the relay frames the server sends to Twilio:

- The ring cue puts the deck in its ringing pattern for about 1.4 s.
- The reels spin and the VU needle moves while Twilio voices a reply. The run time is estimated from the reply length (15 characters a second, plus 1.2 s), because tokens arrive faster than Twilio speaks them.
- When you talk over a character, the server's rollback jolts the reels backwards for 0.35 s, pegs the VU needle in the red, lights the peak lamp, and the caption reads **Cut in, tail rolled back**. On the wire paper a black bar covers the words you never heard.

On a phone call the console prints ahead of Twilio's voice, so a proof or the cross-exam strip can light before you hear the words. Wait for the voice before you press or say anything. (In the browser simulator the page prints at the voice's pace.)

The keyboard does not steer a followed phone call. `?`, `M` and `Esc` work, but `0` to `3` and `I` drive only a call this browser is carrying.

## Script

VO is your voiceover. Keep it quiet or absent while characters speak.

### 0:00–0:15 · A live call, immediately

| Screen | Audio |
|---|---|
| Open on the phone already ringing through. Answer. The header plate reads **Pinned to Call …**, status **On call**, **Call #1**, jewel on EXT 0, reels turning, Maren's line printing on the wire. | Ring cue, then Maren. **Keep:** "Station Nine, North Sea maritime watch. November, nineteen eighty-seven… MV Valiant is missing." |

Caption: `LIVE PHONE CALL · Twilio ConversationRelay`

### 0:15–0:45 · Gather the evidence

| Time | Action on camera | Say on the call | Keep |
|---|---|---|---|
| 0:15 | Speak | "What happened during the radar blackout?" | "The radar went dark at twenty-one fourteen" |
| 0:22 | **Press `1`.** Cord swings to MOREAU | — | patch click, "Radio archive, Moreau speaking." |
| 0:27 | Speak | "Bonjour, read me the coastguard cable." | radio static, "Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise." Plate flips to **FR-FR**. Lock proofs **D1** and **D2** warm up, `EX-03` |
| 0:36 | Speak | "En anglais. Qui a effacé la bande quatre ?" | "Tape Four was wiped at twenty-one twenty-two from the Harbor Engineering terminal, under Lind's own key." |

VO at 0:42: "His key. Now let's hear where he says he was."

### 0:45–1:30 · Barge in and cross-examine Viktor

| Time | Action on camera | Say on the call | Keep |
|---|---|---|---|
| 0:45 | **Press `2`.** Cord swings to VIKTOR. The **Cross-Exam** strip appears with the heard exhibits | — | "I was at Pier Two until twenty-one thirty, checking—" |
| 0:54 | **Talk over him, after you hear "thirty"** | "You're lying! Tape Four was wiped at twenty-one twenty-two!" | Audio stops. Reels jolt back, VU pegs red, a black bar covers what you never heard |
| 0:58 | One exhibit is not enough | — | "Don't talk over me. So a machine was used at twenty-one twenty-two. You haven't said where I was when it was." Strip: **Rebuttal · Cite 2 heard exhibits** |
| 1:05 | **Talk over him again** | "You said you were on Pier Two until twenty-one thirty, but the tape was wiped from your terminal at twenty-one twenty-two!" | "Stop talking over me. All right. All right, stop. I was never on Pier Two. I keyed that terminal at twenty-one twenty-two and wiped Tape Four. The backup reel is still in your vault, and I'm releasing it. It ends in one nine. Take your tape, Station Nine. I'm finished." |
| 1:20 | **Stay quiet until he finishes.** Zoom on the strip and lock proofs | — | **CROSS-EXAMINATION BROKEN · Viktor Admitted — Tape Released**, `EX-04 + EX-05`. `D3` and `D4` warm up, **CONTRADICTION** stamp, reel pin on the chart |

VO at 0:56: "I cut him off, and I used one fact. He knows it isn't enough." At 1:22: "Two things I actually heard. That breaks him."

The admission must be heard to the end. Interrupt it before "one nine" and the digits stay sealed; ask "What was that?" and he repeats it.

### 1:30–1:52 · The vault

| Time | Action on camera | Keep |
|---|---|---|
| 1:30 | **Press `3`.** Cord swings to VAULT | "Station Nine tape vault. Enter the four digit code." Speaker plate: **CLEARANCE GRANTED** |
| 1:36 | Key the four digits the lock proofs show, one at a time, phone keypad in frame | keypad tones, each Nixie tube lights |
| 1:41 | **Press nothing while it plays** | vault unlock cue, "Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant…" |
| 1:45 | Hold on the chart and ledger | Crimson diversion course lights, **CASE CLOSED** |
| 1:48 | Click **Case Dossier** in the ledger head, hold, then `Esc` | **DECLASSIFIED // STATION 9**, the 8-minute contradiction, digit proofs, and section 3: broken on `EX-04` and `EX-05` with his admission |

### 1:52–2:12 · It remembers, and here is the wire

| Time | Action on camera | Say |
|---|---|---|
| 1:52 | Hang up. Redial at once (cut the ringing). The console stays pinned to your case | |
| 1:56 | Answer. Header shows **Call #2** | **Keep:** "Welcome back to Station Nine. Tape Four is open. We know who diverted the Valiant." |
| 2:02 | Open **Protocol Inspector**, tick **Hide text token frames**, scroll past `setup`, `play`, `dtmf`, `language`, `interrupt` | VO: "Real ConversationRelay frames. Every barge-in is here, and the log keeps only what I heard." |
| 2:08 | Point at **HMAC verified**, then **Export Wire Log (.json)**, then hang up | VO: "Signed by Twilio. It exports with numbers and SIDs masked." |

Do not show your phone number.

### 2:12–2:28 · No free clues (browser simulator)

Caption: `BROWSER SIMULATOR · CUT HIM OFF BEFORE THE DIGITS`. This take is not the phone call.

| Time | Click | On screen |
|---|---|---|
| 2:12 | Press the **Rebuttal** key on the beat rail | A fresh case winds on to Viktor's rebuttal, the line still open |
| 2:18 | Pick the chips `EX-04` and `EX-05`, press **Cut In & Accuse** | Viktor starts to admit it, printing as he speaks |
| 2:22 | Hit **CUT IN** (or press `I`) before "one nine" | Black bar. `D3` and `D4` stay **SEALED**. Strip: **Confession unfinished** |
| 2:25 | Press `3` on the keyboard, then click any four keys | "Insufficient clearance — obtain the operator log and cross-examine the discrepancy first." |

VO: "Cut him off before the digits and you don't get them, not on screen, not in an export, not at the vault."

The browser's OS voice stays off, so this take has hardware sounds and no character voices.

### 2:28–2:40 · Architecture and close

| Screen | VO |
|---|---|
| `docs/architecture.svg`, full frame | "Twilio ConversationRelay handles speech both ways over a signed WebSocket. The server owns the story and the verdict, the model only voices the testimony, and only what you heard counts." |
| End card: **Station 9: Valiant Wire**, phone number, repo URL, `Track 2 · The Voice-First NPC` | "Station Nine is on the line. Call it." |

## Extras for retakes and B-roll

- **Case beat rail** (under the intercept head): **Standby**, **Harbour Check**, **Lighthouse Signal**, **Rebuttal**, **Cross-Exam**, **Vault Opened**. A key winds a throwaway case to that moment in the browser simulator. It is handy for close-ups, but it is not your phone call, so do not present it as one.
- **Digit cells.** Click a lit `D1`–`D4` cell to light its ledger card, chart pin and intercept line in one shot.
- **Print A4 Dossier** gives a one-page prop for a desk shot.
- **Case Dossier → Export Case Brief (.md)** saves the report as Markdown. Exported before the safe opens, it shows **IN PROGRESS** and `SEALED` digits.
- **Copy link** on the pinned badge gives a `?session=…` link to the call, for a second screen.
- Test count, if you quote one: 306 automated tests (155 pytest, 151 Vitest).

## Pre-upload check

- [ ] Under 3:00, live phone call audible before 0:15
- [ ] The barge-in cross-examination is in the cut, with the admission heard to "one nine"
- [ ] Every claim in the VO is visible or audible in the footage
- [ ] "The model only voices the testimony" kept only if a real LLM was on; with `mock`, say "the story is scripted on the server"
- [ ] The simulator take is captioned as the browser simulator
- [ ] No secrets, console key or personal number on screen
- [ ] Uploaded to YouTube as **Public**, plays while logged out
