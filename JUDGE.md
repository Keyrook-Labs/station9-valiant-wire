# Judge Fast-Path — Station 9: Valiant Wire (`v2.6.0`)

**Track:** Twilio Voice AI Hackathon — Track 2: The Voice-First NPC  
**Repository:** [github.com/Keyrook-Labs/station9-valiant-wire](https://github.com/Keyrook-Labs/station9-valiant-wire)  
**Verified Automated Suite:** `336/336` tests PASS (`176` pytest + `160` Vitest, `0` npm audit CVEs)  
**Zero-Key Local Mode:** Runs completely offline via `LLM_PROVIDER=mock` over the exact Twilio ConversationRelay frame protocol (`/ws/sim`), or live on any telephone / Twilio Voice JS SDK (`/twiml/voice` + `/ws/relay`) with `anthropic`, `openai`, or `gemini-2.5-flash` (`LLM_PROVIDER=auto`).

---

## 30-Second Local Verification

```bash
LLM_PROVIDER=mock .venv/bin/uvicorn server.app:app --host 127.0.0.1 --port 8091
```

Open **`http://127.0.0.1:8091/?demo=1`** (or click **Guided Replay** in the top header):

1. **Multi-Extension Switchboard + Bilingual Live Switching:** Watch Maren Solberg (`EXT 0`) file the `21:14` radar gap and Bergen crate, DTMF `1` patch to Dr. Henri Moreau (`EXT 1`), and Twilio ConversationRelay `{type: "language"}` switch live `en-US` → `fr-FR` for the intercepted coastguard cable and Tape 4 wipe register (`21:22`).
2. **Strict `story.heard()` Provenance + Live Cross-Examination:** On `EXT 2`, barge in (`CUT IN`) mid-sentence on Viktor Lind's `21:30` Pier 2 alibi. Watch the reel-to-reel deck jolt backward, the wire transcript strike off unheard words, and any cut-off clue get withheld on the server. Accuse him with one exhibit → in-character **Rebuttal** naming the missing link; confront him with both actually-heard exhibits (`EX-04` + `EX-05`) → **Cross-Examination Broken** and backup reel digits released.
3. **Inspect Live Voice Latency, `speaker-events`, & Offline `SHA-256` Seal:** Click **Protocol Inspector** to view:
   - `TTFT` (`Last`, `Avg`, `p50` / `p95`), full `TURN` duration, and `CUT` (server barge-in cutover latency) in the **Voice Link Waterfall** gauge.
   - Live raw ConversationRelay frames (`setup`, `prompt`, `interrupt`, `language`, `dtmf`, `text`, `play`) with HMAC signature verification badge and `Hide tokens` toggle.
   - **Export Wire Log (.json)** (`station9.audit/v1`, redacted, carrying `integrity.canonicalSha256` verified live in-browser via WebCrypto `SHA-256` as `SHA-256 … ✓`) plus offline **`Verify Seal`** to verify any downloaded or tampered `.json` file client-side.
   - **Test Line Glitch:** Click **Test Line Glitch** to send an authentic Twilio `{"type":"error","code":64101}` frame: diagnostics are redacted before 120-character truncation (including partial SIDs, URLs, phones, and credentials) and the active 1987 character speaks an in-character static recovery with anti-storm throttling.
   - **Live Preflight, Live Caption & `events="speaker-events"`:** Inspect the **Twilio Preflight (`/api/preflight`)** panel (`#preflight-card` + **Re-check**) directly inside the drawer (`DEMO MODE` / `LIVE READY`, HMAC, `/ws/relay`, SQLite WAL, Voice SDK, `5/5 WAV`, multi-provider LLM). Click **Test Live Caption** (`#sim-partial-caption`) to verify scrubbed `[phone]` / `[email]` live captions staying out of SQLite, and **Test Silence Nudge** for stage-aware check-ins. Live Twilio calls subscribe to `events="speaker-events"` so silence check-ins pause during active `agentSpeaking`/`clientSpeaking` and re-sync `audio_clock` on `agentSpeaking="off"`.
4. **Declassified Dossier & Spoiler-Safe Brief:** Click **Case Dossier** → **Print A4 Dossier** or **Export Case Brief (.md)**.
5. **Jump Directly to Any Moment:** Click **Rebuttal**, **Cross-Exam**, or **Vault Opened** on the case beat rail to wind a fresh session straight to that beat and take over live.

---

## Secret-Free Live Deploy Preflight

```bash
curl -s http://127.0.0.1:8091/api/preflight | python3 -m json.tool
```

Verifies Twilio HMAC-SHA1 signature enforcement, `/ws/relay` + `/twiml/voice` HTTPS readiness, Voice JS SDK token readiness (`/api/twilio/token`), outbound protection, live-view isolation, LLM provider mode, non-polluting SQLite WAL write check, and all 5 procedural `.wav` cues — exposing **zero secrets, tokens, or phone numbers**.

---

## Automated Verification Suite

```bash
.venv/bin/pytest -q
cd web && npm run typecheck && npm test && npm run build && npm audit --omit=dev
```

- **Backend:** `176/176` pytest tests PASS (including `events="speaker-events"` live silence gating & `audio_clock` sync, allowlisted `info` frame handling, streaming markdown sanitization & TTS/STT override tests, volatile partial redaction, bilingual silence check-ins, heard-only rollback, strict `story.heard()` clue enforcement, pre-truncation error redaction, and `station9.audit/v1` seal).
- **Frontend:** `160/160` Vitest tests PASS (including fail-closed WebCrypto `auditSeal.ts`), TypeScript + Vite build PASS, `0` production npm audit vulnerabilities.
