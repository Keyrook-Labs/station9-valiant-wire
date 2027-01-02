# Station 9: Valiant Wire

*A 1987 North Sea Maritime Mystery over Twilio ConversationRelay*

You call Station 9, a North Sea radio switchboard, in November 1987. MV Valiant is missing. Four extensions, one live phone call: patch between witnesses with DTMF, follow a radio archivist into French mid-call, then barge in on the suspect and cross-examine him with what you actually heard. Break him and the tape vault opens. A barge-in takes back everything you cut off before it reached you, clues and vault digits included.

[![Track 2](https://img.shields.io/badge/Twilio%20Voice%20AI%20Hackathon-Track%202%3A%20Voice--First%20NPC-E59A32?style=flat-square)](https://twilio.devpost.com/)
[![Twilio ConversationRelay](https://img.shields.io/badge/Twilio-ConversationRelay%20%2B%20Voice%20SDK-D94848?style=flat-square)](docs/ARCHITECTURE.md)
[![Tests](https://img.shields.io/badge/Tests-336%20Passing-4EA876?style=flat-square)](#running-tests)
[![Version](https://img.shields.io/badge/Station%209%3A%20Valiant%20Wire-v2.6.0-8C5A2B?style=flat-square)](#station-9-valiant-wire)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=flat-square)](LICENSE)

**Repository:** [github.com/Keyrook-Labs/station9-valiant-wire](https://github.com/Keyrook-Labs/station9-valiant-wire)

![Station 9 v2.6.0 Protocol Inspector verifying canonical SHA-256 case audit export client-side via WebCrypto (SHA-256 … ✓) alongside offline Verify Seal and live Twilio Preflight at 1280×800](docs/screenshot-audit-seal-v24.png)

| Standby: the switchboard before the first call | Solved: the `?demo=1` guided replay, with lock proof D1 picked |
| --- | --- |
| ![Station 9 console on standby: patch bay, reel-to-reel deck, four sealed lock proofs, the case beat rail, blank teleprinter paper and an empty Admiralty chart](docs/screenshot-standby.png) | ![Station 9 console after the guided replay: the cross-examination panel reads Broken, Viktor Admitted, Tape Released on EX-04 and EX-05, lock proofs D1 to D4 lit, the French cable inked on the wire intercept and the vault open](docs/screenshot-solved.png) |

| Weak accusation: one exhibit, the tape stays sealed | Cross-examination: two heard exhibits break him |
| --- | --- |
| ![Viktor rebuts an accusation that cites only the 21:22 wipe and names the missing link; the panel reads Rebuttal, Cite 2 heard exhibits, and the black bar on the wire shows where the caller cut in](docs/screenshot-rebuttal.png) | ![Viktor admits he was never on Pier Two, gives the reel digits and releases the tape; the panel reads Cross-Examination Broken](docs/screenshot-crossexam.png) |

![Case Dossier: a typed 1987 Royal Navy and HM Coastguard incident report on manila paper, stamped DECLASSIFIED // STATION 9, with the verified 8-minute timeline contradiction, four digit proofs with their intercept quotes, the two exhibits that broke Viktor Lind with his admission, and ConversationRelay telemetry](docs/screenshot-dossier.png)

![Station 9 Protocol Inspector after clicking Test Line Glitch: inbound Twilio ConversationRelay error frame 64101 redacted, Maren Solberg North Sea static recovery spoken, and waterfall showing 1 recovered](docs/screenshot-glitch-recovery.png)

*The Case Dossier after the same replay.* All captures are 1280×800 from the mock-provider simulator (`LLM_PROVIDER=mock`), with no keys configured.

---

## Why Valiant Wire?

Most phone NPCs are a single chatbot pretending to answer a phone. **Station 9: Valiant Wire** turns the telephone itself — keypad tones, switchboard patch clicks, bilingual coastal radio cables, and mid-sentence interruptions — into the game.

1. **Barge in and break the suspect.** Cut Viktor Lind off and accuse him in your own words. Cite one exhibit, or one you never heard, and he rebuts it and names the missing link. Put the 21:22 wipe from his own terminal (`EX-04`) against his alibi of Pier 2 until 21:30 (`EX-05`), both actually heard, and he cracks: he admits it, gives up the reel digits and releases the tape. The verdict is the server's, never the model's.
2. **Nothing you did not hear.** Every clue is checked against Twilio's `utteranceUntilInterrupt`. Cut a line off before its fact and the clue, its digits and its proof are taken back; the unheard words never reach the console, the case API or an export. Ask again and hear it out to earn it.
3. **Four Live Switchboard Extensions over One Phone Call (DTMF Routing):**
   - **Ext `0` — Maren Solberg** *(Night Switchboard Operator)*: Guards the radar logbook gap (`21:14`) and the unlisted 4-ton Bergen crate.
   - **Ext `1` — Dr. Henri Moreau** *(Bilingual Maritime Radio Archivist)*: Switches live between **`en-US` and `fr-FR`** mid-call via Twilio ConversationRelay `{type: "language"}` frames when reading intercepted French coastguard cables and Tape 4's erasure.
   - **Ext `2` — Viktor Lind** *(Harbor Chief Engineer)*: Says he was at Pier 2 until `21:30`. Cross-examine him.
   - **Ext `3` — Automated Tape Vault**: Opens only with clearance: the radar log, the cable code, the reel digits and a broken alibi, all heard. Dial the four digits your lock proofs show. Without clearance every code gets the same lockout.
4. **Cross-Call Persistent Memory:**
   - Caller state (`callCount`, unlocked clues, trust/suspicion, the cross-examination, previous call summary) persists in SQLite WAL keyed by a salted SHA-256 hash of the caller's E.164 phone number. Spoken numbers, Twilio SIDs and keys are redacted before anything is written. Hang up and call back: Maren remembers where you left off.
5. **Companion 1987 Intercept Console & Zero-Friction Testing:**
   - **PSTN Phone Call / Twilio Voice JS SDK:** Dial the live Twilio number or press **Via Twilio** for a WebRTC call (`@twilio/voice-sdk`). While the console follows a live call, the tape deck tracks it from the relay frames on `/ws/console`: the deck rings on the `ring.wav` cue, the reels run while Twilio voices the streamed `text` tokens (timed from the reply length at 15 characters a second, plus 1.2 s), and every `rollback` jolts the reels backwards for 0.35 s with the VU needle pegged in the red.
   - **Built-in ConversationRelay Browser Simulator:** Speaks the exact same JSON frame protocol as `/ws/relay` (`setup`, `prompt`, `dtmf`, `interrupt`, `text`, `play`, `language`) on its own socket, `/ws/sim`, with real ITU-T Web Audio DTMF tones, procedural `.wav` cues, a reel-to-reel tape deck with VU meter, and a real-time Protocol Inspector drawer — works immediately even with zero paid API keys (`LLM_PROVIDER=mock`).

### Watch a live phone call

Open the console and press **Watch call** beside the number (or **Protocol Inspector → Watch Twilio calls → Watch**). No key is needed. The feed carries real phone calls only, never browser simulator or Voice SDK ones, read-only and masked: an opaque `live-…` id stands in for the caller, and CallSids and numbers are redacted. The first call to attach is pinned (**Pinned to Call 3F9A**), so another visitor's Guided Replay or call cannot take over your screen. **Switch** moves between live calls, **Unpin** returns to your own case, and **Copy link** gives a `?session=…` link to the pinned call. Set `PUBLIC_LIVE_VIEW=false` to turn keyless viewing off.

### What's new in v2.6

- **Live Voice Production Hardening (Wave 38).** Production `Dockerfile` forwards reverse-proxy TLS headers (`--proxy-headers --forwarded-allow-ips='*'`) for accurate `X-Twilio-Signature` validation; streaming LLM chunks pass through `clean_spoken_chunk` so markdown syntax is never spoken over the switchboard while preserving reel digits (`7419#`), timestamps (`21:14`, `21:22`), and French accents; and `TTS_PROVIDER` / `TRANSCRIPTION_PROVIDER` / `SPEECH_MODEL` + per-character voice IDs stay synchronized across both `/twiml/voice` and dynamic WebSocket `language` switch frames (`336/336` tests PASS: `176` pytest + `160` Vitest).
- **Twilio ConversationRelay `events="speaker-events"` Live Playback Synchronization.** `/twiml/voice` now subscribes to Twilio speaker events (`agentSpeaking` / `clientSpeaking`) alongside `partialPrompts="true"` and `partialPromptOnHangup="false"`. On live signed Twilio calls (`/ws/relay`), silence check-ins pause while either speaker is active and `agentSpeaking="off"` resynchronizes `audio_clock` to real playback completion instead of relying solely on character-rate estimation.

### What's new in v2.3

- **Multi-Provider LLM Parity (`anthropic`, `openai`, `gemini`, `LLM_PROVIDER=auto`).** Supports Anthropic, OpenAI, and **Google Gemini (`gemini-2.5-flash` via `GEMINI_API_KEY`, including thinking-part filtering)** with automatic key detection (`LLM_PROVIDER=auto`), zero-key deterministic `mock` fallback, and full `AIza...` / Bearer / Twilio SID redaction.
- **Bespoke 1987 Maritime Switchboard Architecture Diagram & `Hide tokens` Filter.** Committed `1600×900` architecture diagram (`docs/architecture-diagram.png`) and 1-click `Hide tokens` frame filter inside Protocol Inspector.

### What's new in v2.2

- **Live Twilio Preflight Card (`#preflight-card`) in Protocol Inspector.** Opening **Protocol Inspector** fetches `GET /api/preflight` directly with a 1-click **Re-check** button (`#preflight-refresh`), displaying `LIVE READY` / `DEMO MODE`, Twilio HMAC enforcement, `/ws/relay`, SQLite WAL write health, LLM provider mode, Voice SDK browser token status, and all `5/5 WAV` procedural cues — zero secrets exposed.
- **1-Click `Test Live Caption` Redaction Drill (`#sim-partial-caption`).** Inside **Protocol Inspector**, send a real ConversationRelay interim speech frame (`{"type":"prompt","last":false}`) containing synthetic E.164 phone and email patterns without a microphone: the server scrubs both into `[phone]` and `[email]` before broadcasting to the live wire teletype status line and the inline `LIVE WIRE CAPTION` strip, while keeping interim text completely out of SQLite and evidence.

![Station 9 v2.2.0 Protocol Inspector with live Twilio Preflight readiness card and 1-click Test Live Caption redaction drill showing scrubbed phone and email](docs/screenshot-preflight-caption-v220.png)

### What's new in v2.1

- **Live wire teletype.** Interim speech streams in the intercept status line with phone numbers, email addresses, URLs, and credentials masked. The preview stays out of SQLite, the transcript, and evidence.
- **In-character silence check-ins.** The active extension checks in after 16 seconds of silence following playback, with a limit of two until the caller speaks, dials, or cuts in. Set `SWITCHBOARD_SILENCE_REPROMPT_SEC=0` to disable automatic check-ins. In a simulated call, use **Protocol Inspector → Test Silence Nudge** between turns. The waterfall and the wire audit report the check-in count.

![Station 9 v2.1.0 Protocol Inspector after clicking Test Silence Nudge: Maren Solberg in-character North Sea silence check-in printed on wire intercept with 1 check-in in Voice link waterfall](docs/screenshot-silence-nudge.png)

### What's new in v2.0

- **Graceful North Sea ConversationRelay Error-Frame Recovery & `Test Line Glitch` Drill.** Inbound Twilio ConversationRelay `{"type": "error"}` frames (such as mid-call STT/TTS static dropouts) are scrubbed of URLs/phone numbers/Twilio SIDs before logging, and immediately trigger an in-character recovery line on the active extension (Maren Solberg EXT 0, Dr. Henri Moreau EXT 1 in `en-US` or `fr-FR`, Viktor Lind EXT 2, or Tape Vault EXT 3) with a 3-second anti-storm cooldown (capped at 3 consecutive recoveries). Recovery totals flow into `VoiceLatencyTracker`, the Protocol Inspector waterfall (`· N recovered`), and `station9.audit/v1` exports, with a 1-click **Test Line Glitch** button (`#sim-line-glitch`) inside the Protocol Inspector (`312` tests passing: `159` pytest + `153` Vitest).

### What's new in v1.9

- **Voice link latency & barge-in cutover waterfall.** Server-side `VoiceLatencyTracker` measures rolling `p50`/`p95` TTFT, full turn duration, and barge-in cutover latency on `/ws/relay` and `/ws/sim`, rendered directly in the **Protocol Inspector** waterfall gauge (`TTFT` / `TURN` / `CUT`), included in `station9.audit/v1` wire exports, and stamped into Section 4 of the A4 **Case Dossier** and Markdown **Case Brief**.
- **Secret-free `/api/preflight` & `JUDGE.md`.** `GET /api/preflight` checks Twilio HMAC enforcement, HTTPS `/ws/relay`, Voice JS SDK token readiness, outbound guard, LLM provider, non-polluting SQLite WAL writeability, and all 5 procedural `.wav` cues without ever returning secrets or phone numbers. See [`JUDGE.md`](JUDGE.md) for the 30-second judge verification guide.

### What was new in v1.8

- **Heard-only provenance.** A barge-in withholds every clue and vault digit cut off before it was spoken, on the server and in every view and export. Lines queued behind the cut one are treated as never played. On a phone call, key presses and hang-ups, which Twilio does not report as interrupts, are timed.
- **Cross-examine Viktor.** Accuse him in your own words. Weak or unheard evidence earns a specific rebuttal; the two heard exhibits that contradict him earn an admission. The console's **Cross-Exam** strip shows the verdict and the dossier records the two exhibits. In the browser, pick exhibit chips and press **Accuse**.
- **The page keeps pace with the voice.** In the browser the wire prints as each line is spoken, and a clue, its digits, the confession or the verdict appear only once their words are out.
- **The vault demands the work.** A code entered cold gets `Insufficient clearance — obtain the operator log and cross-examine the discrepancy first.`
- **Redaction before storage.** U.S. domestic numbers (ten digit, seven digit, spaced or spelled out), email addresses and Twilio SIDs are masked before SQLite, the case API and live feeds, not only in exports.
- **Live-call isolation.** The phone feed ignores the simulator and pins the console to one call, keyless and read-only.

### What was new in v1.7

- **Redaction sees through invisible characters.** A zero-width space, soft hyphen, byte-order mark, word joiner or variation selector inside a phone number, Twilio SID, LLM key or configured secret no longer hides it from the server, and neither do full-width characters. Only the match is masked, so the rest of an English or French line stays character for character as it was sent.
- **Spaced numbers are masked whole.** `+4712 345 678` used to be stored as `[phone] 345 678`. It is now `[phone]`.
- **Standby gives nothing away.** The radar field note no longer prints 21:14, and the Lighthouse Signal tooltip no longer names Beacon 74.

### What the console adds in v1.6

- **Keyboard deck.** During a call `0` to `3` patch the cord, sending the same digits as a click on the jack (from the vault: `*`, `#`, then the extension). `I` hits **CUT IN** while it is armed, `M` mutes the console's own sounds (keypad tones, relay cues and hardware foley), `?` shows the Operator Keycard and `Esc` closes it. Keys are left alone while a text field or button has focus, and with Ctrl, ⌘ or Alt held. A mouse click no longer parks focus on a button, so the next key still works.
- **Operator Keycard.** A brass-and-card reference plate, opened from the `?` key in the header. It is not modal, so the keys work while you read it.
- **Case brief export.** **Case Dossier → Export Case Brief (.md)** saves `station9-brief-case-….md`: the exhibits on file, D1 to D4 (`SEALED` until earned), the Moreau cable in French and English, the timeline contradiction and the wire figures. It states nothing you have not found. Phone numbers and Twilio and LLM token shapes are masked, Markdown and HTML in quoted text are made inert, and it carries the wire log's case reference, never the session id.
- **Simulator isolation.** The browser simulator has its own socket, `/ws/sim`. A connection without a verified Twilio signature, there or on `/ws/relay`, may only send ids that are empty or start with `SIM-`. Anything else, such as a real `CA…` CallSid, closes with `1008` before a call is opened.

### What the console adds in v1.5

- **Lock proofs wait for the line.** `D3` and `D4` stay sealed until Viktor's "one nine" is on the wire intercept. Every lit cell has an intercept line, a ledger card and a chart pin to light. On a live call the text reaches the console ahead of Twilio's voice, so the cells light as the line prints.
- **Wire log export.** **Protocol Inspector → Export Wire Log (.json)** downloads `GET /api/cases/{case_id}/audit`, schema `station9.audit/v1`: the `setup`, `prompt`, `interrupt`, `language`, `dtmf` and `end` frames, the order clues were unlocked with the line behind each, the contradiction proof and every channel patch. Phone numbers, Twilio credentials and LLM keys are masked, and the session id is replaced by a case reference.
- **Fits a phone.** At 390px nothing scrolls sideways: the header takes two rows, the vault tubes shrink to fit, and the Inspector's readouts go two to a row.

### What the console adds in v1.4

- **Lock proofs for the safe code.** Four cells above the keypad (`D1` to `D4`) start sealed. The French cable lights `D1` and `D2` with exhibit `EX-03`, and Viktor's reel digits light `D3` and `D4` with `EX-06` once he has said them. Click a lit cell to pick that clue: its ledger card, chart pin and intercept line light up together. A safe opened without the intercepts shows **NO PROOF**.
- **Case Dossier.** The button in the case ledger opens a typed 1987 Royal Navy / HM Coastguard incident report, stamped **IN PROGRESS** until the safe opens and **DECLASSIFIED // STATION 9** after. It sets out the 21:22 versus 21:30 contradiction, each digit's source channel and intercept quote, and the ConversationRelay figures: channels patched, barge-ins handled, DTMF digits, total wire time and whether Twilio signed the call. **Print A4 Dossier** puts it on one page, and **Copy Case Report** copies it as plain text. It shows only what the case has unlocked.
- **Case beat rail.** Keys under the intercept head jump to **Standby**, **Harbour Check**, **Lighthouse Signal**, **Rebuttal**, **Cross-Exam** or **Vault Opened** (which names the code only once the safe is open). A jump opens a throwaway case and winds it on over the real simulator socket in a few seconds, then leaves the call open for you to take over. Your own case is not touched; **Exit Replay** returns to it.

### What the console adds in v1.3

- **Evidence cross-links.** Click a recovered clue in the case ledger: its numbered pin pulses on the chart, and the wire intercept scrolls to the line that revealed it and inks it in brass. Clicking a pin on the chart does the same. `Esc` clears the selection.
- **Timeline conflict strip.** The **CONTRADICTION** stamp opens a slip comparing Moreau's 21:22 terminal wipe with Viktor's "Pier 2 until 21:30". An account you have not recovered yet shows as *not yet on file*.
- **Relay telemetry in the Protocol Inspector.** Last and average time to first token, barge-in rollbacks with the characters cut, language switches, DTMF keys, and a signature badge: **HMAC verified** for a Twilio call whose WebSocket signature checked out, **HMAC off · simulator** for the browser.

### What the console adds in v1.2

- **Hardware foley, Web Audio only.** A brass jack click when the cord seats in a new extension, a teleprinter tick as each intercept line prints, and a solenoid thump when you hit **CUT IN**. All three are synthesized (no samples). Nothing sounds until your first click or key press, and the browser's OS speech stays off unless you press **OS Voice**.
- **A chart that plots the case.** The Admiralty sheet carries MV Valiant's dead-reckoning track out of Bergen. Each clue drops a numbered pin (`01` to `07`) with a short callout: the 21:14 to 21:20 radar gap in vermilion, the Bergen crate, Pier 2, the coastguard bearing to Beacon 74, the Tape 4 wipe, the reel digits, and finally the diversion course. A green radar sweep turns around Station 9 while a call is on (static under `prefers-reduced-motion`).
- **Guided replay for judges.** Open [`/?demo=1`](#guided-replay) and the console plays the whole case on a fresh, unsaved session over the real relay protocol.

---

## Architecture

![Station 9: Valiant Wire 1987 Maritime Switchboard Architecture](docs/architecture-diagram.png)

Full protocol walkthrough, Twilio security hardening (`X-Twilio-Signature` HMAC-SHA1 on both HTTP webhooks and WebSocket handshakes, per-IP & per-destination outbound rate limiting), and state-machine details are documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Quick Start (Zero Keys Required)

```bash
git clone https://github.com/Keyrook-Labs/station9-valiant-wire.git && cd station9-valiant-wire
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

cd web && npm install && npm run build && cd ..

LLM_PROVIDER=mock .venv/bin/uvicorn server.app:app --host 127.0.0.1 --port 8091
# Open http://127.0.0.1:8091
```

### Guided Replay

Press **Guided Replay** in the header, or open `http://127.0.0.1:8091/?demo=1`. The console sends the same relay frames your clicks would, in under a minute:

1. Picks up. Maren Solberg gives the radar blackout and the Bergen manifest (`logbook_gap`, `manifest_weight`).
2. Patches EXT 1 and speaks French to Dr. Moreau. The server switches the line from `en-US` to `fr-FR` and he answers in French (`french_cable`, `tape4_erasure`).
3. Patches EXT 2 and cuts Viktor off just after "until twenty-one thirty" (`viktor_alibi`), then accuses him with the wipe alone. He rebuts it: the tape stays sealed.
4. Barges in over the rebuttal with both exhibits. Viktor admits it, gives the reel digits and releases the tape (`vault_suffix`, `viktor_timeline`).
5. Patches EXT 3 and dials the code. The ledger closes the case at 7/7.

To skip to one moment, press its key on the **case beat rail** instead. After **Rebuttal** the line stays open with the exhibit chips ready, so you can try your own accusation. The rail works with or without `?demo=1`.

The replay and the beat jumps use their own `demo-…` session ids, kept out of `localStorage`, so they never touch the case in progress on that browser. Click anywhere during the replay to enable the hardware sounds; browsers block audio until a user gesture.

### Connecting Live Twilio PSTN & Voice JS SDK

1. Copy `.env.example` to `.env` and fill in your `PUBLIC_BASE_URL` (HTTPS tunnel or host), `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and an LLM key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`).
2. Configure your Twilio phone number's Voice webhook (`POST`) to the URL below. `TWILIO_AUTH_TOKEN` must be set, because an unsigned connection is treated as the browser simulator and a real call's `CA…` id is refused.
   ```
   https://<your-public-domain>/twiml/voice
   ```
3. *(Optional WebRTC browser calling)* Add `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, and `TWILIO_TWIML_APP_SID` pointing to `/twiml/voice` to enable the **Via Twilio** button on the console handset.
4. Start the server (single ASGI worker so in-process `/ws/console` live fan-out stays synchronized):
   ```bash
   .venv/bin/uvicorn server.app:app --host 127.0.0.1 --port 8091 --workers 1
   ```

---

## Deploy for Live Twilio Calls

The repository ships a `Dockerfile`, `fly.toml` (Fly.io) and `render.yaml` (Render Blueprint) for a single HTTPS/WSS instance with a persistent disk. ConversationRelay needs an upgraded (non-trial) Twilio account.

Follow [`docs/DEPLOY_TWILIO.md`](docs/DEPLOY_TWILIO.md) for the number, webhook, TwiML App, signature checks, spend alerts and live call test. After first-time setup, a Fly.io release is `fly deploy --ha=false`.

---

## Running Tests

```bash
# Backend
.venv/bin/pytest -q

# Frontend
cd web && npm run typecheck && npm test && npm run build && npm audit --omit=dev
```

---

## License

Released under the [MIT License](LICENSE). All audio cues in `audio/` are procedurally synthesized WAV assets generated specifically for this project (zero copyrighted material).
