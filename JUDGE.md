# Judge Fast-Path — Station 9: Valiant Wire (`v2.2.0`)

**Track:** Twilio Voice AI Hackathon — Track 2: The Voice-First NPC  
**Repository:** [github.com/Keyrook-Labs/station9-valiant-wire](https://github.com/Keyrook-Labs/station9-valiant-wire)  
**Zero-Key Local Mode:** Runs completely offline via `LLM_PROVIDER=mock` over the exact Twilio ConversationRelay frame protocol (`/ws/sim`), or live on any telephone / Twilio Voice JS SDK (`/twiml/voice` + `/ws/relay`).

---

## 30-Second Local Verification

```bash
LLM_PROVIDER=mock .venv/bin/uvicorn server.app:app --host 127.0.0.1 --port 8091
```

Open **`http://127.0.0.1:8091/?demo=1`** (or click **Guided Replay** in the top header):

1. **Multi-Extension Switchboard + Bilingual Live Switching:** Watch Maren Solberg (`EXT 0`) file the `21:14` radar gap and Bergen crate, DTMF `1` patch to Dr. Henri Moreau (`EXT 1`), and Twilio ConversationRelay `{type: "language"}` switch live `en-US` → `fr-FR` for the intercepted coastguard cable and Tape 4 wipe register (`21:22`).
2. **Heard-Only Provenance + Live Cross-Examination:** On `EXT 2`, barge in (`CUT IN`) mid-sentence on Viktor Lind's `21:30` Pier 2 alibi. Watch the reel-to-reel deck jolt backward, the wire transcript strike off unheard words, and any cut-off clue get withheld on the server. Accuse him with one exhibit → in-character **Rebuttal** naming the missing link; confront him with both actually-heard exhibits (`EX-04` + `EX-05`) → **Cross-Examination Broken** and backup reel digits released.
3. **Inspect Live Voice Latency & Barge-In Cutover:** Click **Protocol Inspector** to view:
   - `TTFT` (`Last`, `Avg`, `p50` / `p95`), full `TURN` duration, and `CUT` (server barge-in cutover latency) in the **Voice Link Waterfall** gauge.
   - Live raw ConversationRelay frames (`setup`, `prompt`, `interrupt`, `language`, `dtmf`, `text`, `play`) with HMAC signature verification badge.
   - **Export Wire Log (.json)** (`station9.audit/v1`, redacted, including the full `latency` breakdown, `errorRecoveries`, and `silenceReprompts`).
   - **Test Line Glitch:** Click **Test Line Glitch** inside the Protocol Inspector during a live simulated call to send an authentic Twilio `{"type":"error","code":64101}` frame and hear the active 1987 switchboard character (Maren / Dr. Moreau EN or FR / Viktor / Vault) deliver an in-character static recovery with anti-storm throttling.
   - **Live Preflight & Live Caption Drill:** Inspect the **Twilio Preflight (`/api/preflight`)** panel (`#preflight-card` + **Re-check**) directly inside the drawer (`DEMO MODE` / `LIVE READY`, HMAC, `/ws/relay`, SQLite WAL, Voice SDK, `5/5 WAV`). Click **Test Live Caption** (`#sim-partial-caption`) during a simulated call to fire an interim ConversationRelay frame (`last: false`) with synthetic phone/email text and watch `[phone]` / `[email]` appear live in the redacted caption bar while staying out of SQLite.
   - Click **Test Silence Nudge** between turns on a simulated call. The current extension checks in and the waterfall count advances.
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

- **Backend** ran `169` pytest tests, including volatile partial redaction, bilingual silence check-ins, heard-only rollback, strict `story.heard()` clue enforcement, and the wire audit.
- **Frontend** ran `160` Vitest tests (including fail-closed WebCrypto `auditSeal.ts`) and passed TypeScript and the Vite build. The production npm audit found zero vulnerabilities.
