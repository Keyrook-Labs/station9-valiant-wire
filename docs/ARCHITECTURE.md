# Station 9: Valiant Wire · System Architecture

*A 1987 North Sea Maritime Mystery over Twilio ConversationRelay*

## 1. Twilio Voice Stack

Station 9: Valiant Wire uses **Twilio ConversationRelay** as the real-time voice transport, paired with optional **Twilio Voice JavaScript SDK** (WebRTC browser calls) and **Twilio REST API** (rate-limited outbound callback):

1. **Inbound Call / WebRTC Webhook (`POST /twiml/voice`):**
   - Validates `X-Twilio-Signature` using exact HMAC-SHA1 over URL + sorted POST form parameters (`hmac.compare_digest`).
   - Returns `<Response><Connect><ConversationRelay url="wss://.../ws/relay" dtmfDetection="true" interruptible="true" ...>` with both `en-US` and `fr-FR` `<Language>` profiles pre-registered and a salted SHA-256 `callerSession` parameter.
2. **Real-Time ConversationRelay WebSocket (`WS /ws/relay`):**
   - Validates WebSocket `X-Twilio-Signature` on Twilio connections. A connection without a verified signature is treated as a simulator and held to the `SIM-` rule in section 4.
   - **Inbound frames handled:** `setup`, `prompt`, `dtmf`, `interrupt`, `error`, `info`.
   - **Outbound frames emitted:**
     - `{ "type": "text", "token": "...", "last": false | true }` — low-latency streamed LLM/story chunks.
     - `{ "type": "play", "source": "https://.../audio/<cue>.wav", "loop": 1, "interruptible": true }` — procedural analog sound effects (`ring.wav`, `patch_click.wav`, `radio_static.wav`, `vault_unlock.wav`, `vault_denied.wav`).
     - `{ "type": "language", "ttsLanguage": "fr-FR" | "en-US", "transcriptionLanguage": "fr-FR" | "en-US", ... }` — live mid-call voice & STT language switching when Dr. Henri Moreau quotes French cables or responds in French.
3. **Browser Simulator WebSocket (`WS /ws/sim`):** the console's own calls. It runs the same `RelaySession` and frame protocol as `/ws/relay`, is admitted by origin, and is never treated as Twilio, even when a signature header is sent.

## 2. Barge-In Rollback and Heard-Only Provenance

When Twilio detects caller speech over NPC audio, it emits:
```json
{
  "type": "interrupt",
  "utteranceUntilInterrupt": "All right. All right, stop. I was never on Pier Two. I keyed that terminal",
  "durationUntilInterruptMs": 4933
}
```
The server (`RelaySession.interrupt` in `server/relay.py`):
1. Cancels the streaming reply (`stop_generation()`).
2. Finds where the heard words end in the line being played, matching letters and digits so punctuation does not matter. Lines queued behind it were never played, so they are cut whole. If the words cannot be found, nothing of the latest line counts as heard.
3. Cuts the turn in the model history and SQLite to the heard prefix. The unheard tail stays in SQLite and is never sent to any reader: the case API, live feeds and exports carry `cut` and `unheard_chars` only.
4. Takes back every clue that line filed unless its fact is in the heard prefix (`HEARD_FACTS` in `server/story.py`): the digits for the cable and the reel, both the hour and the terminal for the wipe, both the pier and 21:30 for the alibi, the finding itself for the vault verdict. An admission cut before the digits leaves the cross-examination `pending`.
5. Rewrites the logged `text` frames so the wire log holds only heard tokens, and publishes a `rollback` event so the console blacks out the rest.

In the browser simulator the page also keeps pace with the voice (`web/src/heard.ts`). Each transcript turn in a snapshot says how far into it each of its clues is stated (`establishes`), and a line being voiced is clipped to what has been heard, holding back the clue, digits, confession or verdict until their words are out. A followed phone call shows the server's record, which runs ahead of Twilio's voice until an interrupt or a timed cut rolls it back.

Twilio sends an `interrupt` when speech cuts it off, not for a key press or a hang-up. On a phone call the server times those two: each line starts after the cues queued before it and runs at 14 characters a second, a little under the Neural2 voices, so doubt goes against the unheard fact. The browser simulator sends its own `interrupt` before a key press or hang-up that cuts a voice.

## 3. Cross-Examination and Vault Clearance

`server/crossexam.py` reads which exhibits a caller's words cite (the radar, the crate, the cable, the wipe, the alibi) and judges them against what the caller has heard:

| Accusation | Viktor |
|---|---|
| No exhibit, or only exhibits that do not touch him | A rebuttal. The tape stays sealed |
| An exhibit the caller has not heard | Challenges it: "Who told you that?" |
| The wipe without the alibi, or the alibi without the wipe | Rebuts and names the missing half |
| The 21:22 wipe (`EX-04`) and his Pier 2 alibi (`EX-05`), both heard | Admits it, gives the reel digits and releases the tape |

The outcome is decided by the server from the caller's words, and these lines are scripted even when a model is configured. State is `crossExam: {status: sealed | rebuttal | pending | broken, attempts, cited, bargeIn, accusationTurn, admissionTurn}`.

The vault opens only with clearance: the operator's radar log, the cable code, Viktor's reel digits and a broken cross-examination, each heard. Without it, every code gets `Insufficient clearance — obtain the operator log and cross-examine the discrepancy first.`, so the lock never confirms a guess.

## 4. Console Tape Deck on Live Calls

Phone and WebRTC audio never passes through the console browser, so the tape deck reads the call from the frames on `WS /ws/console/{session_id}` (`nextRemoteDeck` in `web/src/useStation.ts`):

| Console message | Deck |
|---|---|
| `protocol`, outbound `play` of `ring.wav` | Ringing for 1.4 s. Speech that arrives meanwhile starts after the ring |
| `protocol`, outbound `text` with `last: false` | Reels run and the VU needle moves. Tokens arrive faster than Twilio speaks, so the run time comes from the reply length at 15 characters a second. A stream that sends no token for 6 s is treated as dropped |
| `protocol`, outbound `text` with `last: true` | Keeps running until the estimated end of the reply, plus 1.2 s |
| `rollback` | Reels jolt backwards for 0.35 s, the VU needle pegs in the red and the peak lamp lights. The caption holds for 1.4 s |
| `state` with `active: false` | Transport stopped |

Inbound frames do not move the deck. A browser simulator call drives the deck from its own audio instead.

The Protocol Inspector's telemetry reads the same feed (`web/src/telemetry.ts`). The server stamps each logged `setup` frame with `signatureVerified`, the result of the WebSocket HMAC check, and a console snapshot carries the latest 100 transcript turns plus any older line that filed a clue, and the latest 100 frames plus the latest 200 non-`text` frames, so call setup, keys and language switches survive a long token stream. Time to first token and rolled-back text come from the saved replies.

## 5. Live Phone Feed and Session Pinning

`WS /ws/console/live` carries **real phone calls only**: a signature-verified `/ws/relay` session whose `setup` is a PSTN call. Browser simulator, Voice SDK (`client:`) and SIP sessions never reach it.

- **Without a key** the feed is read-only and masked. Each case gets a random `live-…` id in place of the caller hash, CallSids and other call fields read `[redacted]`, and reset is refused with `403`. `PUBLIC_LIVE_VIEW=false` turns this off.
- **With the console key** (`auth.<key>` subprotocol or `Authorization: Bearer`) the feed is unmasked. `?live_only=false` widens it to every call, simulator included. A wrong key closes with `1008`.

The console pins the first call that attaches while it is free, then holds it: later calls only add a **Switch** key. **Unpin** returns to the browser's own case. A `?session=<id>` link opens the console pinned to that case, and **Copy link** on the badge makes one.

## 6. Data & Security Boundaries

- **Privacy-preserving persistence (`server/db.py`):** SQLite in WAL mode stores caller progression keyed only by salted SHA-256 hashes. Every transcript and protocol row passes `server/redaction.py` before it is written, and again when read back: E.164 and U.S. domestic numbers (ten digit, seven digit with separators), spaced or spelled-out digits, email addresses, Twilio `CA…`/`AC…`/`SK…` and other SIDs, LLM keys, bearer tokens and configured secrets, including ones split by zero-width, variation-selector, filler or tag characters. Live feeds publish only those stored rows. Outbound `text` frames are held while they end in digits, so a number a model splits across tokens is still masked. The caller's audio is not rewritten.
- **Anti-fraud outbound protection (`server/twilio_security.py`):** `POST /api/call/outbound` defaults to disabled (`OUTBOUND_CALL_ENABLED=false`), requires `X-Outbound-Key` (`OUTBOUND_API_KEY`), validates strict E.164 format, and enforces atomic SQLite per-IP, per-destination, and global hourly limits.
- **No-store API headers & loopback CORS:** All `/api/*` responses include `Cache-Control: no-store`.
- **Simulator isolation (`simulator_ids` in `server/relay.py`):** on `/ws/sim`, and on `/ws/relay` without a verified signature, the `setup` frame's `callSid`, `sessionId` and `customParameters.sessionId` must each be absent, empty or `SIM-…`. Anything else, such as a real `CA…` CallSid or a caller hash (with or without the prefix), closes the socket with `1008` before a case is opened or a row is written. A missing `callSid` is issued as `SIM-<16 hex>`. `SIM-x` and `x` name the same simulator case, so REST and `/ws/console` ids are unchanged. Simulator cases sit in their own hash namespace and cannot resolve to a phone caller's. Real calls therefore need `TWILIO_AUTH_TOKEN`. `Origin` can be forged outside a browser, so the simulator socket can still be used to spend LLM credit.

## 7. Wire Log Export (`station9.audit/v1`)

`GET /api/cases/{case_id}/audit` (`server/audit.py`) returns one case as JSON. The Protocol Inspector's **Export Wire Log (.json)** button downloads it. `case_id` is the same id `/api/state/{id}` takes, and access is the same: whoever holds the id can read the case.

| Section | Contents |
|---|---|
| `case`, `wire` | State of the case, call count, wire time, DTMF keys and a count of every frame type |
| `frames` | The latest 2,000 `setup`, `prompt`, `interrupt`, `language`, `dtmf` and `end` frames. Station 9 sends no `end` message, so `end` marks the socket close (`wireType: "disconnect"`). `text` and `play` frames are counted, not listed |
| `clueProgression` | Unlocked clues in order, with time, call number and the transcript line that filed each (heard words only) |
| `contradiction` | How it broke (`barge_in` or `confrontation`), both accounts once on file, and the 8-minute overlap |
| `crossExamination` | Status, attempts, whether it was put as a barge-in, the cited exhibits, and the accusation and admission lines |
| `channelPatches` | Every extension patch: from, to, and whether by setup, keypad or voice |

Clue, contradiction and patch times come from the `case_log` table, written as each happens. A case saved before v1.5 has no log, so its times are `null` and its patch list starts at the next call.

**Redaction.** Each frame type has an allowlist of payload fields, so anything else a client puts on a frame is left out. Strings are already redacted in storage and pass the same redactor again on the way out. The session id and caller hash, which would open the case, are replaced by a `case-…` reference. Pattern matching cannot catch every way of saying a number, so read a file before publishing it.

**Invisible characters (v1.7, `mask` in `server/redaction.py`).** Each pattern runs twice: on the text as sent, and on a normalized copy (NFKC, with format characters, variation selectors, fillers and non-space controls removed). A match in the copy is mapped back to the characters it came from, and only that span is masked. Ordinary English and French lines come through unchanged, narrow no-break spaces, ellipses and accents included. The second pass keeps the first one's finds: in `ref\u200b2025550112` the hidden character is all that separates the number from the word.

## 8. Keyboard Deck and Case Brief (v1.6)

- **Router (`web/src/shortcuts.ts`).** `routeShortcut` is a pure function from a key press and the console state to one action: patch (with the same `patchDigits` sequence as a jack click), cut in, mute, keycard or dismiss. It returns nothing when the target is a text field, select, button or `role="button"`, when Ctrl, ⌘ or Alt is held, on key repeat, and while a modal sheet is up. `Escape` is the exception, since it only closes things. Outside modal sheets, a pointer click releases focus from the button it hit, so the next key is not swallowed. Keyboard focus is left where it is.
- **Mute.** Keypad tones, relay cues and hardware foley play through one Web Audio gain node. Muting closes it, so cue timing, and with it barge-in offsets, does not change.
- **Case brief (`web/src/caseBrief.ts`).** Built in the browser from the same `buildDossier` result as the A4 dossier. A digit stays `SEALED` until proven, and a sealed digit is also struck from its exhibit's description. Each value is first normalized (NFKC) and stripped of invisible characters, so a number or token cannot hide from the patterns. It is then scrubbed of phone numbers and credential shapes and escaped, so no HTML, emphasis, link, table cell, block marker or autolink survives. The file name and body carry the wire log's `case-…` reference, derived by the same SHA-256, never the session id. Where the browser has no `SubtleCrypto` (plain HTTP from another host) the reference reads `case-unfiled`.

## 9. Verification

v1.8.0 has 306 automated tests: 155 pytest (`.venv/bin/pytest -q`) and 151 Vitest (`cd web && npm test`).
