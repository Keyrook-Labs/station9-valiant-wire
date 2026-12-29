# Devpost submission kit · Station 9: Valiant Wire

Replace every `<...>` before submitting.

> **Check the form first.** The official pages (`twilio.devpost.com` and `/rules`) refused automated access when this was written. The field list below comes from a [third-party summary](https://earnkit.com/programs/twilio-voice-ai-hackathon-2026), so field names may differ and the form may ask for more. Confirm against the live form and rules. The summary gives the deadline as January 25, 2027, 5:00 pm PT.

## Before you submit

- [ ] Deployed, and the live PSTN test in [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md) passed end to end
- [ ] Repository public at https://github.com/Keyrook-Labs/station9-valiant-wire, with the MIT `LICENSE` detected
- [ ] Video made per [DEMO_SCRIPT.md](DEMO_SCRIPT.md), public on YouTube, under 3 minutes
- [ ] Number funded and answering, and kept that way until judging ends
- [ ] Testing instructions below match what you actually deployed (LLM provider, Voice SDK on or off)

## Project name

Station 9: Valiant Wire

## Tagline / subtitle

A 1987 North Sea Maritime Mystery over Twilio ConversationRelay

## Elevator pitch

A 1987 maritime mystery you solve on a real phone call: patch between witnesses with your keypad, switch one into French, cut off the suspect mid-sentence, and crack the tape vault.

## About the project (paste into the description)

## Inspiration

Most phone characters are one chatbot holding a handset. We wanted the telephone itself to be the game: the keypad is a switchboard, interrupting is an interrogation technique, and hanging up does not erase what happened.

## What it does

You call Station 9, a North Sea radio switchboard, in November 1987. MV Valiant is missing.

- **Press 0** for Maren Solberg, the night operator, who has the radar log and the Bergen manifest.
- **Press 1** for Dr. Henri Moreau, a radio archivist who switches between English and French during the call.
- **Press 2** for Viktor Lind, the harbor chief engineer, whose alibi breaks if you cut him off or confront him with the right timestamp.
- **Press 3** for the tape vault. Combine two clues into a four-digit code and enter it on your keypad.

Call back and the station remembers your clues and picks up where you left off. A companion web console shows the patch bay, a reel-to-reel tape deck that follows the live call, the intercept log, sea chart, evidence ledger and raw protocol frames. Four hardware cells prove the safe code digit by digit, and the Case Dossier files the whole inquiry as a typed 1987 incident report you can print or export as a Markdown brief. The Protocol Inspector exports the call as a redacted JSON wire log. At a keyboard, `0` to `3` patch the cord, `I` cuts in, `M` mutes and `?` shows the operator keycard.

It is for people who like detective games and audio drama, and needs nothing but a phone.

## How it uses Twilio

- **Programmable Voice + ConversationRelay:** `/twiml/voice` returns `<Connect><ConversationRelay>` with `en-US` and `fr-FR` language profiles. The server speaks the relay protocol on `/ws/relay`.
- **Inbound frames:** `setup`, `prompt`, `dtmf`, `interrupt`, `error`, `info`.
- **Outbound frames:** streamed `text`, `play` for ring, patch, static and vault cues, and `language` to change voice and transcription mid-call.
- **DTMF:** extension routing and the vault PIN.
- **Voice JavaScript SDK:** optional browser calling through a TwiML App.
- **REST API:** optional outbound callback, disabled by default.
- **Isolation:** the browser simulator speaks the same protocol on a separate socket, `/ws/sim`, and may only use `SIM-` ids.

## How we built it

Python and FastAPI for the webhook and both WebSockets, SQLite in WAL mode for case state, React and TypeScript for the console. The server owns the story: which clue unlocks, when a contradiction is recorded, and whether the PIN is right. An LLM (OpenAI, Anthropic or Gemini) is asked to voice an authorized line without adding facts, and a scripted provider takes over if the model fails before its first token or if no key is set.

## Challenges we ran into

**Interruptions.** When a caller cuts a character off, the model's history must not contain words the caller never heard. On Twilio's `interrupt` frame the server cancels generation, truncates that turn in memory and in SQLite to `utteranceUntilInterrupt`, stores the unheard tail separately, and strikes it through on the console. Cutting off Viktor also counts as evidence. The reel digits he lets slip are filed only by the line that says them, so the cut-in alone cannot light them.

**Keeping the model out of the plot.** Clues come from server-side story actions, never from parsing model output.

## Accomplishments we're proud of

- Interrupting is a game mechanic with visible consequences.
- The full case can be played with no LLM key, including in a browser simulator that speaks the same relay frame protocol.
- The console's tape deck follows a real phone call from the relay frames: reels run while Twilio speaks, and a barge-in jolts them backwards and pegs the VU meter.
- The sea chart plots the case as you solve it: MV Valiant's dead-reckoning track, the 21:14 radar gap in vermilion, and a numbered pin for each of the seven clues.
- The switchboard has mechanical sound: jack clicks, teleprinter ticks and a solenoid on CUT IN, all synthesized in Web Audio and silent until the first click.
- Evidence is cross-linked: click a clue and its chart pin pulses while the intercept scrolls to the line that revealed it. The contradiction stamp lays Viktor's 21:30 alibi beside the 21:22 wipe.
- The Protocol Inspector reads out time to first token, barge-in rollbacks, language switches, DTMF keys and whether the call's Twilio signature was verified.
- `?demo=1` plays the whole case in under 30 seconds on a throwaway session, for judges without a phone.
- **Lock proofs (v1.4, tightened in v1.5).** Each digit of the vault code lights only once a line on the wire intercept says it, and shows its exhibit number and source channel. Clicking a digit lights the matching clue card, chart pin and transcript line.
- **Declassified case dossier (v1.4).** A typed Royal Navy / HM Coastguard report with the 8-minute timeline contradiction, all four digit proofs with their quotes, and ConversationRelay figures (channels patched, barge-ins, DTMF digits, wire time, signature status). It prints on one A4 page or copies as text, and shows nothing the player has not unlocked.
- **Case beat rail (v1.4).** Judges can jump to any of five milestones. Each jump replays real relay frames on a throwaway case and leaves the call open to take over.
- **Wire log export (v1.5).** One button saves the call's ConversationRelay control frames, the order clues were unlocked, the contradiction proof and every channel patch as `station9.audit/v1` JSON, with phone numbers and Twilio and LLM credentials masked.
- **Fits a phone (v1.5).** The console has no sideways scroll at 390px.
- **Tactile keyboard deck (v1.6).** `0` to `3` patch the cord with the same keypad sequence as a jack click, `I` cuts in, `M` mutes and `?` opens a brass-and-card operator keycard. Keys are ignored in text fields, on focused buttons and with Ctrl, ⌘ or Alt.
- **Admiralty case brief (v1.6).** One click saves the dossier as Markdown: exhibits, D1 to D4, the French cable with its English, the 21:22 contradiction and the wire figures. Exported mid-case it shows `SEALED` digits and no spoilers, with phone numbers and token shapes masked.
- **Simulator isolation (v1.6).** A browser can never present a real CallSid: unsigned connections are limited to `SIM-` ids and closed with `1008` otherwise.
- **Redaction that sees through invisible characters (v1.7).** A zero-width space or soft hyphen inside a phone number or API key no longer gets it past the server's masking, and ordinary English and French lines are left exactly as sent.
- 240 automated tests (111 backend, 129 frontend) cover keyboard routing, the case brief's spoiler, redaction and Markdown rules, simulator isolation, signatures, rollback, language frames, DTMF, persistence, outbound limits, the live-call deck, chart label collisions, the guided replay script, evidence cross-links, inspector telemetry, digit provenance, the dossier, the beat jumps and the audit export's schema and redaction, including numbers and tokens split by invisible characters.

## What we learned

Phone design differs from chat design. Lines must be short, numbers must be easy to hear and retype, and every state change needs an audible cue.

## What's next

More cases on the same switchboard, shorter spoken lines, shared state for running more than one instance, and a login for the browser token endpoint.

## Built with

`twilio` · `conversationrelay` · `twilio-voice-sdk` · `python` · `fastapi` · `websockets` · `sqlite` · `typescript` · `react` · `vite` · `docker` · `<fly.io or render>` · `<LLM provider>`

---

## Submission fields

**Track:** Track 2, The Voice-First NPC

**Code repository:** https://github.com/Keyrook-Labs/station9-valiant-wire (MIT)

**Demo video:** `<YouTube URL>`

**Screenshots:** upload `docs/screenshot-solved.png` first (the solved case), `docs/screenshot-dossier.png` second (the declassified report) and `docs/screenshot-standby.png` third. All are 1280×800.

**Architecture (optional):** upload `docs/architecture.svg` (export to PNG if the form rejects SVG) and link `docs/ARCHITECTURE.md`.

**Phone number for judges:** `<+1XXXXXXXXXX>`

**Live web console:** `https://<host>/`

**Twilio products used:** Programmable Voice, ConversationRelay, Phone Numbers, TwiML. `<Add "Voice JavaScript SDK, TwiML Apps" only if you configured them.>` Add "Programmable Voice REST API (outbound calls)" only if the form counts disabled-by-default features; it is off in the deployment.

**Was the project new or existing?** `<New. The first commit is dated 2026-12-28, inside the submission period. Confirm this is true of the work itself.>`

**Testing instructions** (paste):

> **1. Phone (recommended).** Call `<+1XXXXXXXXXX>`. US number; international rates may apply. About 3 minutes.
> Let each character finish before pressing a key.
> 1. Ask: "What happened during the radar blackout?"
> 2. Press 1. Say: "Bonjour, read me the coastguard cable." (answer in French, note the code, 74)
> 3. Say: "En anglais. Qui a effacé la bande quatre ?" (answer in English, 21:22)
> 4. Press 2. While Viktor is talking, say "You're lying." If he stays quiet, ask "What was that?" (backup reel digits, 19)
> 5. Press 3, wait for the prompt, dial 7419. Case solved. Star clears the code.
> 6. Hang up and call again: the station remembers you.
>
> To leave the vault: press star, then pound, then the extension.
>
> **2. Browser, through Twilio (Voice JS SDK).** `<Delete this block if not configured.>` Open `https://<host>/`, press **Via Twilio**, allow the microphone, and use the on-screen keypad. The console does not follow this call without an operator key, and each browser call starts a new case.
>
> **3. Guided replay (no phone, no typing).** Open `https://<host>/?demo=1`. The console plays the full case on a fresh session in under 30 seconds: French switch, a CUT IN rollback on Viktor, and the vault code. Click anywhere to hear the switchboard sounds. Press `?` for the keyboard shortcuts. Then click any clue, chart pin or lock proof digit to jump to the line that revealed it, the CONTRADICTION stamp to compare the two timestamps, **Case Dossier** for the printable report and its **Export Case Brief (.md)**, and **Protocol Inspector → Export Wire Log (.json)** for the redacted evidence file.
> To see one moment only, press a key on the case beat rail under the intercept head (Standby, Harbour Check, Lighthouse Signal, Contradiction Caught, Vault Opened).
>
> **4. Browser simulator (no phone).** Open `https://<host>/`, press **Pick Up**, then type, use **Hold to Talk** (where the browser supports speech recognition), or click the **Field notes** lines. **CUT IN** interrupts a character. **Protocol Inspector** shows every frame. This path does not use Twilio.

**Security and anti-fraud notes** (paste):

> - `X-Twilio-Signature` (HMAC-SHA1) is verified on the voice webhook and on Twilio's WebSocket handshake, with enforcement on in the deployment. The browser simulator has its own socket (`/ws/sim`), admitted by origin check. A connection without a verified signature may only send `SIM-` ids, so it cannot present a real CallSid or attach to a phone caller's case.
> - Phone numbers are stored only as salted SHA-256 hashes and redacted from stored transcripts and protocol logs. Speech is processed by Twilio and, if a model is configured, the LLM provider.
> - Outbound calling is disabled by default. When enabled it requires a secret key, strict E.164 input, and SQLite-backed per-IP, per-destination and global hourly limits.
> - The operator view of live calls requires a separate console key.
> - The wire log export masks phone numbers and Twilio and LLM credentials, including ones split by zero-width or other invisible characters, carries only known fields of control frames, and replaces the session id with a case reference. It is readable by whoever holds the case's session id, like the console itself.
> - Twilio and LLM keys are host secrets, not in the repository or image.
> - Known limits: origin headers can be forged outside a browser, so the simulator socket and the unauthenticated Voice SDK token endpoint can be used to consume credit. We bound this with `<LLM spending limit>` and a Twilio usage alert.

Delete any sentence above that is not true of your deployment, including the last one if you have not set both limits.

**Login needed:** No.
