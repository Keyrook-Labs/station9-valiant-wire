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

A 1987 maritime mystery you solve on a real phone call: patch between witnesses with your keypad, switch one into French, then barge in on the suspect and break his alibi with evidence you actually heard.

## About the project (paste into the description)

## Inspiration

Most phone characters are one chatbot holding a handset. We wanted the telephone itself to be the game: the keypad is a switchboard, interrupting is an interrogation technique, and hanging up does not erase what happened.

## What it does

You call Station 9, a North Sea radio switchboard, in November 1987. MV Valiant is missing.

- **Press 0** for Maren Solberg, the night operator, who has the radar log and the Bergen manifest.
- **Press 1** for Dr. Henri Moreau, a radio archivist who switches between English and French during the call.
- **Press 2** for Viktor Lind, the harbor chief engineer. Barge in and accuse him in your own words. A weak or unheard claim gets a rebuttal that names the missing link. Two heard exhibits that contradict him break him: he confesses, gives up the reel digits and releases the tape.
- **Press 3** for the tape vault. It opens only once you have earned clearance: the radar log, the cable code, the reel digits and the cross-examination.

Every clue is only yours if you heard it. Cut a line off before its fact and the clue, its digits and its proof are withheld. Call back and the station remembers your case. A companion web console shows the patch bay, a reel-to-reel tape deck that follows the live call, the cross-examination strip, the intercept log, sea chart, evidence ledger and raw protocol frames. Four hardware cells prove the safe code digit by digit, and the Case Dossier files the whole inquiry as a typed 1987 incident report you can print or export as a Markdown brief. **Watch call** follows your own phone call on screen, masked and pinned so nobody else's call can take it over.

It is for people who like detective games and audio drama, and needs nothing but a phone.

## How it uses Twilio

- **Programmable Voice + ConversationRelay:** `/twiml/voice` returns `<Connect><ConversationRelay>` with `en-US` and `fr-FR` language profiles. The server speaks the relay protocol on `/ws/relay`.
- **Inbound frames:** `setup`, `prompt`, `dtmf`, `interrupt`, `error`, `info`.
- **Barge-in as game logic:** `utteranceUntilInterrupt` decides which clues were heard, and the caller's barge-in carries the accusation.
- **Outbound frames:** streamed `text`, `play` for ring, patch, static and vault cues, and `language` to change voice and transcription mid-call.
- **DTMF:** extension routing and the vault code.
- **Voice JavaScript SDK:** optional browser calling through a TwiML App.
- **REST API:** optional outbound callback, disabled by default.
- **Isolation:** the browser simulator speaks the same protocol on a separate socket, `/ws/sim`, and may only use `SIM-` ids. The live console feed carries PSTN calls only.

## How we built it

Python and FastAPI for the webhook and both WebSockets, SQLite in WAL mode for case state, React and TypeScript for the console. The server owns the story: which clue unlocks, what an accusation is worth, and whether the vault opens. An LLM (OpenAI, Anthropic or Gemini) is asked to voice an authorized line without adding facts; the cross-examination verdicts are always scripted, and a scripted provider takes over if the model fails before its first token or if no key is set.

## Challenges we ran into

**Interruptions that must not leak evidence.** Twilio receives a whole line before it has spoken it, so the server cannot count a fact as known when it sends it. On `interrupt` it matches `utteranceUntilInterrupt` against the line, takes back every clue whose fact is not in the heard part, treats queued lines as never played, and rewrites the wire log. Twilio sends no `interrupt` for a key press or a hang-up, so the server times those against the voice and errs toward unheard.

**Letting callers accuse in their own words.** The server reads which exhibits a sentence cites, in the ways speech-to-text writes them, and checks each against what that caller heard. Only the wipe from Lind's terminal together with his Pier 2 alibi breaks him.

**Keeping the model out of the plot.** Clues and verdicts come from server-side story actions, never from parsing model output.

## Accomplishments we're proud of

- Barge-in is the climax of the game: cut the suspect off and put two exhibits to him.
- A clue you did not hear does not exist, on screen, in the case API, in exports or at the vault.
- The full case can be played with no LLM key, including in a browser simulator that speaks the same relay frame protocol.
- The console's tape deck follows a real phone call from the relay frames: reels run while Twilio speaks, and a barge-in jolts them backwards, pegs the VU meter and blacks out the unheard words on the wire paper.
- **Live-call isolation (v1.8).** Watch your own call with no key. The feed is phone calls only, masked and read-only, and pins to yours.
- **Redaction before storage (v1.8).** U.S. domestic and international numbers, spoken or spelled, Twilio SIDs and LLM keys are masked before SQLite, the case API or a live feed sees them, including ones split by zero-width characters.
- The sea chart plots the case as you solve it: MV Valiant's dead-reckoning track, the 21:14 radar gap in vermilion, and a numbered pin for each of the seven clues.
- The switchboard has mechanical sound: jack clicks, teleprinter ticks and a solenoid on CUT IN, all synthesized in Web Audio and silent until the first click.
- Evidence is cross-linked: click a clue, chart pin or lock proof digit and the intercept scrolls to the line that revealed it.
- **Declassified case dossier.** A typed Royal Navy / HM Coastguard report with the 8-minute timeline contradiction, all four digit proofs, the two exhibits that broke Lind with his admission, and ConversationRelay figures. It prints on A4 or copies as text, and shows nothing the player has not earned.
- **Case beat rail.** Judges can jump to any milestone, including Viktor's rebuttal with the line still open. Each jump replays real relay frames on a throwaway case.
- **Wire log export.** The call's ConversationRelay control frames, clue order, contradiction, cross-examination and channel patches as `station9.audit/v1` JSON, redacted.
- `?demo=1` plays the whole case on a throwaway session, for judges without a phone.
- 306 automated tests (155 backend, 151 frontend) cover heard-only provenance, the cross-examination, vault clearance, redaction at storage and broadcast, live-feed isolation, signatures, rollback, language frames, DTMF, persistence, outbound limits and the console.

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

**Screenshots:** upload `docs/screenshot-crossexam.png` first (Viktor broken), `docs/screenshot-solved.png` second, `docs/screenshot-dossier.png` third, then `docs/screenshot-rebuttal.png` and `docs/screenshot-standby.png`. All are 1280×800.

**Architecture (optional):** upload `docs/architecture.svg` (export to PNG if the form rejects SVG) and link `docs/ARCHITECTURE.md`.

**Phone number for judges:** `<+1XXXXXXXXXX>`

**Live web console:** `https://<host>/`

**Twilio products used:** Programmable Voice, ConversationRelay, Phone Numbers, TwiML. `<Add "Voice JavaScript SDK, TwiML Apps" only if you configured them.>` Add "Programmable Voice REST API (outbound calls)" only if the form counts disabled-by-default features; it is off in the deployment.

**Was the project new or existing?** `<New. The first commit is dated 2026-12-28, inside the submission period. Confirm this is true of the work itself.>`

**Testing instructions** (paste):

> **1. Phone (recommended).** Call `<+1XXXXXXXXXX>`. US number; international rates may apply. About 4 minutes. To see the case on screen, open `https://<host>/` first and press **Watch call**.
> Let each character finish before pressing a key: whatever you cut off before hearing is not yours.
> 1. **The operator log.** Ask: "What happened during the radar blackout?"
> 2. **The archive.** Press 1. Say: "Bonjour, read me the coastguard cable." Moreau reads it in French. Note the two-digit code.
> 3. Still on Moreau: "En anglais. Qui a effacé la bande quatre ?" Note when the tape was wiped, and whose key did it.
> 4. **The suspect.** Press 2. Let Viktor say where he was and until when.
> 5. **Barge in and accuse him.** Try one fact first and hear his rebuttal. Then talk over him with both: where he says he was, and when the tape was wiped from his terminal. Stay quiet until he finishes: he gives you the other two digits.
> 6. **The vault.** Press 3 and key the four digits you collected, the cable's first. Star clears. If it says "Insufficient clearance", one of the steps above was not heard.
> 7. Hang up and call again: the station remembers you.
>
> To leave the vault: press star, then pound, then the extension.
>
> **2. Browser, through Twilio (Voice JS SDK).** `<Delete this block if not configured.>` Open `https://<host>/`, press **Via Twilio**, allow the microphone, and use the on-screen keypad. **Watch call** does not show browser calls (phone calls only), and each browser call starts a new case.
>
> **3. Guided replay (no phone, no typing).** Open `https://<host>/?demo=1`. The console plays the full case on a fresh session: French switch, a cut-in on Viktor, a weak accusation he rebuts, the two-exhibit cross-examination that breaks him, and the vault. Click anywhere to hear the switchboard sounds. Press `?` for the keyboard shortcuts. Then click any clue, chart pin or lock proof digit to jump to the line that revealed it, **Case Dossier** for the printable report, and **Protocol Inspector → Export Wire Log (.json)** for the redacted evidence file.
>
> **4. Try your own cross-examination (no phone).** On the case beat rail, press **Rebuttal**. A throwaway case stops at Viktor's rebuttal with the line open. Pick exhibit chips in the **Cross-Exam** strip and press **Cut In & Accuse**, or type your own accusation.
>
> **5. Browser simulator (no phone).** Open `https://<host>/`, press **Pick Up**, then type, use **Hold to Talk** (where the browser supports speech recognition), or click the **Field notes** lines. **CUT IN** interrupts a character. **Protocol Inspector** shows every frame. This path does not use Twilio.

**Security and anti-fraud notes** (paste):

> - `X-Twilio-Signature` (HMAC-SHA1) is verified on the voice webhook and on Twilio's WebSocket handshake, with enforcement on in the deployment. The browser simulator has its own socket (`/ws/sim`), admitted by origin check. A connection without a verified signature may only send `SIM-` ids, so it cannot present a real CallSid or attach to a phone caller's case.
> - Phone numbers are stored only as salted SHA-256 hashes. Spoken numbers (U.S. and international), Twilio SIDs and keys are redacted before anything is written to SQLite, returned by the case API or broadcast to a console. Speech is processed by Twilio and, if a model is configured, the LLM provider.
> - Outbound calling is disabled by default. When enabled it requires a secret key, strict E.164 input, and SQLite-backed per-IP, per-destination and global hourly limits.
> - Live phone calls can be watched read-only without a key, with numbers, CallSids and caller ids masked; names a caller says are not detected. `PUBLIC_LIVE_VIEW=false` turns this off. The unmasked operator view requires a separate console key.
> - The wire log export masks phone numbers and Twilio and LLM credentials, including ones split by zero-width or other invisible characters, carries only known fields of control frames, and replaces the session id with a case reference. It is readable by whoever holds the case's session id, like the console itself.
> - Twilio and LLM keys are host secrets, not in the repository or image.
> - Known limits: origin headers can be forged outside a browser, so the simulator socket and the unauthenticated Voice SDK token endpoint can be used to consume credit. We bound this with `<LLM spending limit>` and a Twilio usage alert.

Delete any sentence above that is not true of your deployment, including the last one if you have not set both limits.

**Login needed:** No.
