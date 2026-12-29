# Deploy Station 9: Valiant Wire for live Twilio calls

*A 1987 North Sea Maritime Mystery over Twilio ConversationRelay.* Internal names stay `switchboard9` (app, volume, `SWITCHBOARD_DB_PATH`), so existing deployments keep working.

The path: Twilio upgrade and promo code → US number → HTTPS host → Voice webhook → TwiML App → security checks → live call.

Console menu names change. Where one differs from this guide, use the Console search bar.

## 0. Before you start

- A Twilio account, the $25 promo code, and a payment method.
- A Fly.io or Render account. Both bill for an always-on machine and disk.
- Optional: one LLM key (OpenAI, Anthropic or Gemini). Without a key the app uses its scripted `mock` provider and the whole story still works.
- **One instance only.** Live console fan-out and active-call tracking live in process memory, and SQLite lives on one disk. Never add workers or machines.

## 1. Upgrade the account and redeem the code

1. Sign up or sign in at [twilio.com/console](https://www.twilio.com/console).
2. **Upgrade the account.** Trial accounts [block `<ConversationRelay>`](https://www.twilio.com/docs/usage/trials/try-out-voice#custom-twiml-during-trial), so this app cannot take calls on a trial.
3. In **Billing**, apply the $25 promo code and confirm the credit appears in the balance. Follow any terms that came with the code.
4. Go to **Voice → Settings** (Privacy & Security, or General in the legacy Console), accept the **Predictive and Generative AI/ML Features Addendum**, and save. ConversationRelay [requires it](https://www.twilio.com/docs/voice/conversationrelay/onboarding).

## 2. Buy a US phone number

1. **Phone Numbers → Manage → Buy a number**.
2. Country **United States**, capability **Voice**. A local number is enough.
3. Buy it and note it in E.164 form (`+1XXXXXXXXXX`).
4. Copy the **Account SID** and **Auth Token** from the Console dashboard.

## 3. Deploy

Run these from the repository root. Choose one host.

### Option A: Fly.io

`switchboard9` must be a free app name. If it is taken, change `app` in `fly.toml` and use your name below.

```bash
fly auth login
fly apps create switchboard9
fly volumes create switchboard9_data --app switchboard9 --region iad --size 1
```

Put the secrets in a file so they stay out of your shell history. `.cache/` is excluded by both `.gitignore` and `.dockerignore`.

```bash
mkdir -p .cache && touch .cache/env.fly && chmod 600 .cache/env.fly
```

Add these lines to `.cache/env.fly`:

```dotenv
PUBLIC_BASE_URL=https://switchboard9.fly.dev
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_PHONE_NUMBER=+1XXXXXXXXXX
CONSOLE_API_KEY=
SWITCHBOARD_CALLER_SALT=
OPENAI_API_KEY=
```

Generate `CONSOLE_API_KEY` and `SWITCHBOARD_CALLER_SALT` with `openssl rand -hex 32`, one each. The console key is sent as a WebSocket subprotocol, so use hex characters only. Watching live calls does not need it (section 7). The key adds the unmasked operator view, which you need to reset a caller's case between takes. Then:

```bash
fly secrets import --app switchboard9 < .cache/env.fly
fly deploy --ha=false
rm .cache/env.fly  # after saving the values in a password manager
```

Later releases are one command: `fly deploy --ha=false`. A deploy restarts the machine and drops active calls, so do not deploy while judges may be calling. Confirm `fly machines list --app switchboard9` shows exactly one machine.

### Option B: Render

1. Push the repository to GitHub, GitLab or Bitbucket.
2. In Render: **New → Blueprint**, pick the repository. Render reads `render.yaml`.
3. Enter the `sync: false` values when asked. Leave unused ones empty. Set `PUBLIC_BASE_URL` to `https://<service-name>.onrender.com`.
4. After the first deploy, check the real URL. If Render added a suffix, correct `PUBLIC_BASE_URL` and redeploy.
5. Copy the generated `CONSOLE_API_KEY` from **Environment**.

### Check the deployment

```bash
export HOST=switchboard9.fly.dev   # your host, no scheme
curl -s https://$HOST/api/health
```

Expect `"status":"ok"`, `"twilioConfigured":true`, your `phoneNumber`, and `llmProvider` naming your provider (or `mock`).

`PUBLIC_BASE_URL` must match the URL you give Twilio exactly. Signature checks and the `wss://` relay URL are built from it.

If you set `ANTHROPIC_MODEL`, use a current model name. The code default (leave it unset) is `claude-haiku-4-5`.

## 4. Point the number at the app

**Phone Numbers → Active numbers → your number → Voice configuration**:

- **A call comes in:** Webhook
- **URL:** `https://<host>/twiml/voice`
- **HTTP:** `POST`

Save. The app returns TwiML that connects the call to `wss://<host>/ws/relay`.

## 5. TwiML App for browser calls (Voice JavaScript SDK)

This enables the **Via Twilio** button in the console. Skip it if you only want phone calls.

1. **Voice → TwiML Apps → Create**. Set **Voice Request URL** to `https://<host>/twiml/voice`, method `POST`. Copy the `AP...` SID.
2. **Account → API keys & tokens → Create API key** (Standard, US1 region). Copy the `SK...` SID and the secret, which is shown once.
3. Set all of `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and `TWILIO_TWIML_APP_SID` on the host (`fly secrets import`, or Render **Environment**).
4. Reload the console. `/api/health` should report `"voiceSdkConfigured":true` and the **Via Twilio** button should appear. Allow microphone access.

`/api/twilio/token` has no login. Anyone who finds your site can get a 10-minute token and place calls into this app, which you pay for. See section 7.

## 6. Verify signature enforcement

Both host configs set `ENFORCE_TWILIO_SIGNATURE=true`.

An unsigned request must be refused:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://$HOST/twiml/voice -d From=%2B12025550112
# 403
```

A correctly signed one must pass. This prompts for the Auth Token without echoing it:

```bash
read -rs "TWILIO_AUTH_TOKEN?Auth Token: " && export TWILIO_AUTH_TOKEN
SIG=$(.venv/bin/python -c 'import os; from twilio.request_validator import RequestValidator as V; print(V(os.environ["TWILIO_AUTH_TOKEN"]).compute_signature("https://"+os.environ["HOST"]+"/twiml/voice", {"From":"+12025550112"}))')
curl -s -X POST https://$HOST/twiml/voice -H "X-Twilio-Signature: $SIG" --data-urlencode From=+12025550112
unset TWILIO_AUTH_TOKEN SIG
```

(`read -rs "VAR?prompt"` is zsh. In bash use `read -rsp 'Auth Token: ' TWILIO_AUTH_TOKEN`.)

Expect XML containing `<ConversationRelay url="wss://<host>/ws/relay"`. The WebSocket handshake is checked the same way, which the live call below exercises.

## 7. Anti-fraud and spend limits

In Twilio:

- **Usage trigger.** Sends a webhook when daily spend crosses a value. It notifies; it does **not** stop traffic. Use a callback URL you actually watch (the app has no endpoint for it):

  ```bash
  curl -X POST "https://api.twilio.com/2010-04-01/Accounts/$TWILIO_ACCOUNT_SID/Usage/Triggers.json" \
    --data-urlencode "FriendlyName=switchboard9 daily spend" \
    --data-urlencode "UsageCategory=totalprice" \
    --data-urlencode "TriggerBy=price" \
    --data-urlencode "TriggerValue=5" \
    --data-urlencode "Recurring=daily" \
    --data-urlencode "CallbackUrl=https://<your-alert-receiver>" \
    -u "$TWILIO_ACCOUNT_SID"
  ```

  `curl` prompts for the Auth Token.
- **Auto-recharge off** while testing, so the balance caps your loss. Watch the balance during judging: at zero, judges cannot call.
- **Voice geographic permissions:** disable outbound countries you do not need.

In the app:

- **Live call viewing is public by default.** Anyone who opens your site can watch phone calls in progress, read-only. Phone numbers, CallSids and keys are masked and callers get random ids, but names and anything else a caller says are shown. Set `PUBLIC_LIVE_VIEW=false` (`fly secrets set`, or Render **Environment**) to require the console key instead.
- Keep `OUTBOUND_CALL_ENABLED=false`. If you enable it, also set a long `OUTBOUND_API_KEY`. Behind Fly or Render the per-IP limit sees the proxy address, so treat the per-destination and global limits as the real protection.

Known exposure on a public host:

- `/ws/sim` (and `/ws/relay`, for an unsigned connection) admits the browser simulator by its `Origin` header. Such a session may only use `SIM-` ids, so it cannot reach a phone caller's case, but a script can fake the header and consume your LLM quota. **Set a hard spending limit at your LLM provider**, or run `LLM_PROVIDER=mock`.
- `/api/twilio/token` is unauthenticated. Leave the four Voice SDK variables unset if you do not need browser calls.

## 8. Run a live PSTN test

1. Open `https://<host>/` and press **Watch call** beside the number (or **Protocol Inspector → Watch Twilio calls → Watch**, then close the drawer). No key is needed. The header reads **Watching phone calls**. Do this before publishing the number.
2. Call your number. Expect a ring cue, then Maren's introduction. The header shows **Pinned to Call …** and **On call**, and the tape reels turn while she speaks. **Protocol Inspector** should read **HMAC verified**. Guided Replay in another tab, or another visitor's, must not move your screen.
3. Work through the case. **Wait for each line to finish before pressing a key.** A key press stops the voice, and the server delivers only what had been spoken.
4. Ask "What happened during the radar blackout?" You should hear twenty-one fourteen.
5. Press `1`. Say "Bonjour, read me the coastguard cable." The reply should be in French with code 74. Then say "En anglais. Qui a effacé la bande quatre ?" for the English answer with 21:22.
6. Press `2`. Let Viktor reach "until twenty-one thirty", then talk over him: "You're lying! Tape Four was wiped at twenty-one twenty-two." The audio should stop, the reels jolt backwards, a black bar cover the rest of his line, and he should rebut you: the strip reads **Rebuttal · Cite 2 heard exhibits**.
7. Talk over him again: "You said you were on Pier Two until twenty-one thirty, but the tape was wiped from your terminal at twenty-one twenty-two." Stay quiet until he finishes, past "one nine": on a phone call the console prints ahead of the voice. The strip reads **CROSS-EXAMINATION BROKEN · Viktor Admitted — Tape Released**.
8. Press `3`, wait, then key the four digits the lock proofs show. Expect the unlock sound and **CASE CLOSED**. Without the earlier steps the vault answers "Insufficient clearance".
9. Hang up and call again. Expect "Welcome back to Station Nine."

Also try pressing a key while a character is still talking. The TwiML sets `reportInputDuringAgentSpeech="any"` (`twiml_response` in `server/app.py`) because Twilio's [default has been `none`](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) since May 2025. The key should stop the audio and act at once. If the audio stops and nothing else happens, look for its `dtmf` frame in Protocol Inspector and check that the deployed build is current.

Barge-in check: cut Moreau off before "seventy-four" (talk, or press a key). `D1` and `D2` must stay sealed until you hear the code.

What the console shows for a followed phone call: patch cord, transcript, cross-exam strip, clues, chart, vault digits, protocol frames and the tape deck. The deck is driven by the relay frames (`play`, `text`, `rollback`), not by the call audio, and times each reply from its length, so the reels can stop a moment before or after Twilio's voice.

### Reset between takes

Enter `CONSOLE_API_KEY` under **Watch Twilio calls** and press **Watch**, place a call, open the Inspector, and copy the 64-character `sessionId` from the `setup` frame. After hanging up:

```bash
curl -X POST https://$HOST/api/session/<sessionId>/reset
```

The keyless view's `live-…` ids are read-only and cannot reset anything. **Reset Case** in the header resets only the browser's own session.

## Troubleshooting

Check **Monitor → Logs → Errors** in Twilio and `fly logs` (or Render **Logs**).

| Symptom | Check |
|---|---|
| "An application error has occurred" | Webhook URL and `POST`; `/api/health` reachable |
| `403` on `/twiml/voice` | `TWILIO_AUTH_TOKEN` and `PUBLIC_BASE_URL` match this account and URL |
| "ConversationRelay verb is not available" | Account is still on trial (step 1) |
| Call drops right after connecting | AI/ML addendum accepted; `TWILIO_AUTH_TOKEN` set (an unsigned call is taken for the simulator and refused with `1008`); WebSocket signature; app logs |
| Voice or language error | Open the error in Twilio and compare the voice names in `server/story.py` with Twilio's [voice list](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration) |
| Console never follows the call | **Watch** pressed before the call; `PUBLIC_LIVE_VIEW` not `false` (else enter the key); exactly one instance running. Voice SDK (**Via Twilio**) calls are not on the live feed by design |
