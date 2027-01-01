# Voxen

**Voice-first AI receptionist** — streamed answers, spoken replies, appointment booking, admin operations, browser identity, payments, tracing, and production-shaped guardrails in one Next.js app.

<p>
  <a href="#quick-start">Quick start</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#api">API</a> ·
  <a href="docs/deploy.md">Deploy runbook</a> ·
  <a href="docs/roadmap.md">Roadmap</a> ·
  <a href="docs/audits/2026-12-05-project-audit.md">Audit</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

> **Status:** v2.2.0 — Phases 0–4 of the roadmap implemented. SSE is the default path; Realtime/WebRTC is opt-in. Built with Node.js 22+, Next.js 16, React 19, and strict TypeScript.

## What it does

| Capability | Details |
|---|---|
| **Talk or type** | Push-to-talk or text input, streamed assistant text, sentence-by-sentence audio. |
| **Book appointments** | Prepare → explicit confirm → cancel/reschedule, conflict checks, handoff records, reminders, shareable summary. |
| **Run safely** | Access gate, signed browser session cookie, account API keys, rate limits, daily budget, byte caps, session locks, nonce CSP, hashed session IDs. |
| **Operate** | `/api/health`, `/api/ready`, Prometheus-style metrics, admin dashboard for accounts/billing/operations, reminder/handoff queues, alerting. |
| **Monetize** | UTC billing periods, versioned sourced rate card, Stripe Checkout + signed idempotent webhooks, invoice reconciliation. |
| **Realtime (optional)** | Full-duplex WebRTC with server VAD, barge-in, reservation-bound tools with `call_id` idempotency, SSE fallback. |
| **Observe** | Best-effort OTLP/HTTP JSON trace export per finished turn and webhook alerts on error rate, p95 latency, and state backend health. |

## Architecture

```mermaid
flowchart LR
  U[Browser UI] -->|text/voice| A[Next.js API]
  A --> G[Guard + limits + access + identity]
  G --> S[STT / LLM / Tools]
  S --> T[TTS chain]
  S --> W[Workflow state]
  W --> DB[(Redis / file state)]
  A --> P[Stripe payments]
  A --> O[OTLP traces / alerts]
  T --> U
  A --> M[Metrics / Ready / Admin]
```

<details>
<summary><strong>SSE event order (default path)</strong></summary>

```text
input → guard → STT → streaming LLM + tools → sentence chunker → TTS chain → ordered audio
                         └─ commit history → done → workflow state
```

SSE order: `session → transcript? → delta… → done → workflow? → audio…`.
Text commits before audio drains, so narration failure never loses the answer.
Within one streamed turn, Realtime TTS reuses one WebSocket across sentences
(up to 20 responses, 10 s idle close) and releases it when the turn settles.

</details>

<details>
<summary><strong>Realtime path (opt-in)</strong></summary>

The browser requests a short-lived client secret from `/api/realtime/token`, which also reserves the session (per-session and per-IP caps) and mints a tool token. The browser connects to OpenAI over WebRTC, and executes advertised tools through `/api/realtime/tool`. Tool calls require a live reservation, a valid tool token, remaining budget, and a `call_id`; execution is serialized per session under a state lock and cached by `call_id` so duplicate provider deliveries cannot repeat side effects. Final turns are committed via `/api/realtime/turn`; usage is reported to `/api/realtime/usage`. Setup failures fall back to SSE. The OpenAI key stays server-side.

**Usage enforcement limitation:** Realtime audio/token usage is reported by the browser on session end, so `/api/realtime/usage` enforces caps on what the client reports rather than provider-side audio metering. Per-session reservations, per-IP session limits, tool-call budget checks, and anomaly logging (`realtime.anomaly.*`) bound abuse; they are not a hard provider-side audio cap.

</details>

## Quick start

```bash
npm ci
printf 'OPENAI_API_KEY=sk-your-key\n' > .env.local
npm run dev
```

<details>
<summary>PowerShell</summary>

```powershell
[IO.File]::WriteAllText('.env.local', 'OPENAI_API_KEY=sk-your-key')
```

</details>

Open <http://localhost:3000>, then smoke test:

```bash
curl -s http://localhost:3000/api/health
curl -s http://localhost:3000/api/ready
curl -sN -X POST http://localhost:3000/api/chat/stream \
  -H 'Content-Type: application/json' \
  -d '{"session_id":"demo-session-0000000000","message":"Hi there!","speak":false}'
```

> Tip: add `REALTIME_ENABLED=true`, restart, and select **Live voice** to try WebRTC.

## Configuration

All configuration comes from the environment. Next.js loads `.env.local` for `dev`, `build`, and `start`; no secrets are sent to the browser. `.env.example` lists every supported variable.

### Models and TTS

| Variable | Default | Notes |
| --- | --- | --- |
| `OPENAI_API_KEY` | — | Required. Server-side key for STT, LLM, narration, and Realtime. |
| `STT_MODEL` | `gpt-transcribe` | JSON response; the app reads `.text`. |
| `LLM_MODEL` | `gpt-6-luna` | Chat Completions + tools. |
| `LLM_REASONING_EFFORT` | `none` | Required for tools on `gpt-6-luna`; use `default`, `off`, or empty to omit. |
| `TTS_PROVIDER` | `realtime` | Primary narrator: `realtime` or legacy `speech`. |
| `TTS_FALLBACK_PROVIDER` | `speech` | Second adapter; `none`/`off` stops after the primary. |
| `REALTIME_TTS_MODEL` | `gpt-realtime-2.1-mini` | Realtime narrator model. |
| `REALTIME_TTS_VOICE` | `marin` | Realtime narrator voice. |
| `REALTIME_TTS_INSTRUCTIONS` | see `lib/config.ts` | Narration style. |
| `TTS_MODEL` | `gpt-4o-mini-tts` | Legacy Speech model. |
| `TTS_VOICE` | `alloy` | Legacy Speech voice. |
| `MAX_TOOL_ROUNDS` | `4` | Bounded tool loop. |
| `MAX_REPLY_TOKENS` | `600` | Sent as `max_completion_tokens`. |
| `OPENAI_TIMEOUT_MS` | `30000` | Provider timeout. |
| `OPENAI_MAX_RETRIES` | `2` | Provider retries. |

`/api/ready` reports the effective TTS chain. The legacy Speech API is time-boxed; set `TTS_FALLBACK_PROVIDER=none` after retiring it.

### Search

| Variable | Default | Notes |
| --- | --- | --- |
| `SEARCH_PROVIDER` | `auto` | `auto`, `tavily`, or `duckduckgo`. |
| `TAVILY_API_KEY` | — | Recommended for production. |
| `SEARCH_TIMEOUT_MS` | `8000` | Per-search timeout. |

`auto` uses Tavily when configured, otherwise keyless DuckDuckGo; Tavily failures fall back to DuckDuckGo. DuckDuckGo Lite HTML is parsed with a small purpose-built extractor (no general-purpose HTML parser dependency). Search text is treated as untrusted third-party content.

### Limits and streaming

| Variable | Default | Notes |
| --- | --- | --- |
| `MAX_HISTORY_MESSAGES` | `20` | Messages kept after the system prompt. |
| `SESSION_TTL_MS` | `1800000` | Session inactivity TTL. |
| `MAX_SESSIONS` | `1000` | LRU eviction threshold. |
| `MIN_SESSION_ID_LENGTH` | `22` | Minimum entropy for unsigned session IDs. |
| `MAX_AUDIO_BYTES` | `4194304` | Decoded audio cap. |
| `MAX_AUDIO_SECONDS` | `60` | Client-reported duration; `audio_duration` is required. |
| `MAX_MESSAGE_CHARS` | `4000` | Text input cap. |
| `MAX_CHAT_REQUEST_BYTES` | `65536` | JSON request cap. |
| `MAX_VOICE_REQUEST_BYTES` | `4718592` | Multipart request cap. |
| `RATE_LIMIT_REQUESTS` | `20` | Per client/account, per route group, per window. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window. |
| `DAILY_REQUEST_BUDGET` | `1000` | Shared AI request cap per UTC day. |
| `TURN_TIMEOUT_MS` | `90000` | Hard cap for one streamed turn. |
| `SSE_HEARTBEAT_MS` | `15000` | Keep-alive cadence. |

### Access and identity

| Variable | Default | Notes |
| --- | --- | --- |
| `TRUST_PROXY_HOPS` | auto | `1` on Vercel/Render/Fly, otherwise `0`; set explicitly behind other proxies. |
| `ACCESS_CODE` | — | Shared secret sent as `x-access-code`; required in production. |
| `MIN_ACCESS_CODE_LENGTH` | `16` | Production minimum. |
| `REQUIRE_ACCESS_CODE` | `true` | Set `false` only for a deliberately public production deploy. |
| `IDENTITY_SECRET` | — | HMAC secret for API-key hashes and browser session cookies; required when identity mode is enabled. |
| `MIN_IDENTITY_SECRET_LENGTH` | `16` | Production minimum. |
| `IDENTITY_REQUIRED` | `false` | Set `true` to require an account session or API key. |
| `BROWSER_SESSION_TTL_MS` | `43200000` | Lifetime of the signed `voxen_session` cookie (12 h). |
| `ADMIN_API_KEY` | — | Bootstrap admin key for `/admin` and `/api/admin/*`; also valid when identity is required. |
| `MIN_ADMIN_KEY_LENGTH` | `16` | Production minimum. |
| `APP_VERSION` | `2.2.0` | Reported by `/api/health`, OTLP resource attributes, and logs. |

Production fails closed when the access gate or required identity secret is missing/short. Identity is opt-in: API keys are `vk_…` bearer tokens, returned once and stored only as HMAC hashes. Plans are `free` (50/day), `pro` (1,000/day), and `enterprise` (20,000/day); rates come from the versioned `RATE_TABLE` in `lib/billing.ts`.

**Browser identity model:** the UI exchanges an API key (plus the preview access code when configured) once at `POST /api/auth/session` for an `HttpOnly`, `SameSite=Lax`, signed `voxen_session` cookie (secure in production). `GET /api/auth/session` probes the session and `DELETE` clears it. Cookie sessions resolve against live account state on every request, so disabling an account locks the browser out immediately. API keys may still be sent as `Authorization: Bearer` or `x-api-key`.

### State and workflow

| Variable | Default | Notes |
| --- | --- | --- |
| `STATE_BACKEND` | `memory` | `memory` is per process; `file` shares one document on a mounted volume; `redis` shares it across machines. |
| `STATE_STORE_PATH` | `.data/voxen-state.json` | State file for the `file` backend. |
| `STATE_LOCK_TIMEOUT_MS` | `5000` | Max wait for the file lock. |
| `STATE_LOCK_STALE_MS` | `10000` | Age at which an abandoned file lock may be reclaimed. |
| `STATE_HEALTH_CHECK_MS` | `2000` | Readiness timeout for state health checks. |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection URL for the `redis` backend. |
| `REDIS_STATE_KEY` | `voxen:state` | Single JSON document key; `:lock` holds the distributed write lock. |
| `REDIS_LOCK_TTL_MS` | `10000` | Lock expiry; renewed during long writes and reclaimed if a worker dies. |
| `REDIS_LOCK_TIMEOUT_MS` | `5000` | Max wait to acquire the Redis write lock. |
| `WORKFLOW_ENABLED` | `true` | `false` removes scheduling tools and the `workflow` event. |
| `WORKFLOW_STORE_PATH` | `.data/voxen-workflow.json` | Legacy workflow JSON import source. New workflow data is stored in `STATE_BACKEND`. |
| `APPOINTMENT_MINUTES` | `30` | Slot length and alignment. |
| `CONFIRMATION_TTL_MS` | `600000` | Lifetime of a prepared appointment. |
| `SHARE_TTL_MS` | `86400000` | Lifetime of a shareable transcript token. |
| `REMINDER_LEAD_MS` | `86400000` | How far before an appointment a reminder becomes due. |
| `REMINDER_LEASE_MS` | `300000` | Lease on a claimed reminder so concurrent workers do not double-send. |
| `REMINDER_WEBHOOK_URL` | — | Optional outbound webhook for due reminders. Without it, dispatches are logged. |
| `REMINDER_WEBHOOK_SECRET` | — | Signs reminder payloads with `x-voxen-signature: sha256=…`; required (≥16 chars) when the URL is set. |
| `BUSINESS_NAME` | `Voxen Demo Business` | Business profile shown in workflow summaries. |
| `BUSINESS_TIMEZONE` | `UTC` | Business timezone label. |
| `BUSINESS_SERVICES` | `consultation,demo,support` | Comma-separated service list. |

Slots are future weekdays, 09:00–17:00 UTC. `STATE_BACKEND=file` shares state on one host; `STATE_BACKEND=redis` shares one JSON document across machines. Set `REDIS_URL` (credentials belong in the URL, which is never logged) and a unique `REDIS_STATE_KEY` per deployment. Writes take a lock with a token-checked release and periodic renewal; a worker that dies is reclaimed when the TTL expires. Reads only touch Redis when selected, and connection or JSON errors fail closed instead of returning empty state. A corrupt state file or document fails closed.

Appointments can be rescheduled atomically, cancelled with a session-scoped token, and summarized with an expiring share link. `handoff_to_human` writes a queryable handoff record (session hash, reason, status). Reminders are claimed under a lease and marked sent/failed in the shared store, so `POST /api/admin/reminders` is idempotent and safe to run from cron or a manual admin action.

### Realtime and eval tracing

| Variable | Default | Notes |
| --- | --- | --- |
| `REALTIME_ENABLED` | `false` | Must be exactly `true` to expose the transport. |
| `REALTIME_MODEL` | `gpt-realtime-2.1-mini` | Full-duplex model. |
| `REALTIME_VOICE` | `marin` | Live voice. |
| `REALTIME_INSTRUCTIONS` | see `lib/config.ts` | Server-side session policy. |
| `REALTIME_MAX_SESSIONS` | `3` | Concurrent reservations per session id. |
| `REALTIME_MAX_SESSIONS_PER_IP` | `10` | Concurrent reservations per trusted client address. |
| `REALTIME_MAX_AUDIO_SECONDS` | `180` | Audio cap per session (client-metered; see limitation above). |
| `REALTIME_MAX_OUTPUT_TOKENS` | `4000` | Output-token cap per session. |
| `REALTIME_TOOL_TOKEN_TTL_MS` | `300000` | Lifetime of the per-reservation tool token (reservation TTL is at least 1 h). |
| `EVAL_TRACE_ENABLED` | `false` | Opt in only on an isolated eval deployment. |
| `EVAL_TRACE_PATH` | `.data/eval-traces.jsonl` | Append-only JSONL trace file. |
| `EVAL_TRACE_MAX_BYTES` | `5242880` | Trims oldest lines above this size. |
| `EVAL_TRACE_MAX_ROWS` | `2000` | Maximum retained traces. |
| `EVAL_TRACE_MAX_ANSWER_CHARS` | `4000` | Assistant answer cap; no prompt text is stored. |

Live traces are sanitized: raw session ids and user text are excluded. Labels come only from `x-eval-case-id`, `x-eval-attempt-id`, and `x-eval-dimension` headers.

### Payments (Stripe)

| Variable | Default | Notes |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | — | Enables checkout; all four Stripe values must be set together. |
| `STRIPE_WEBHOOK_SECRET` | — | Verifies `Stripe-Signature` (`t=…,v1=…`; 300 s tolerance). |
| `STRIPE_PRICE_PRO` | — | Stripe Price ID for the Pro subscription. |
| `STRIPE_PRICE_ENTERPRISE` | — | Stripe Price ID for the Enterprise subscription. |
| `BILLING_SUCCESS_URL` | `http://localhost:3000/?billing=success` | Checkout success redirect. |
| `BILLING_CANCEL_URL` | `http://localhost:3000/?billing=cancelled` | Checkout cancel redirect. |

`POST /api/billing/checkout` starts a subscription Checkout session via the Stripe REST API using the caller's account id as `client_reference_id` and metadata. `POST /api/billing/webhook` verifies the raw-body signature, rate-limits by IP, and processes `checkout.session.completed`, subscription create/update/delete, and invoice finalize/paid/failed/void events idempotently under a per-event lock (`paymentEvents` in shared state). Checkout returns `503 PAYMENT_NOT_CONFIGURED` until Stripe is configured; invalid signature returns `400 PAYMENT_SIGNATURE_INVALID`. Provider failures return `502 PAYMENT_PROVIDER_ERROR`. No Stripe SDK is required.

**Billing periods and rates:** usage is aggregated per account and UTC month (`YYYY-MM`, `BILLING_PERIOD_PATTERN`). The monthly base fee is applied once per period; realtime overage rounds once per invoice line to the nearest micro-USD, while per-write metering rounds each write. `RATE_TABLE` carries `version` (`2027-01-01`), currency (`USD`), rounding policy, sourced provider list prices with URLs/retrieved dates, and retail plan rates. `GET /api/admin/billing?period=YYYY-MM` returns the rate card, reconciliation (`expected` vs `invoiced` per account), invoices, subscriptions, and lines.

### Observability

| Variable | Default | Notes |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | Enables best-effort OTLP/HTTP JSON trace export per finished turn (`/v1/traces` appended if missing). |
| `OTEL_SERVICE_NAME` | `voxen` | `service.name` resource attribute. |
| `OTEL_EXPORTER_OTLP_TIMEOUT_MS` | `5000` | Trace export timeout. |
| `ALERT_WEBHOOK_URL` | — | Enables alert dispatch; `instrumentation.ts` evaluates alerts every 60 s. |
| `ALERT_ERROR_RATE` | `0.05` | Alert when error rate ≥ threshold (after `ALERT_MIN_TURNS`). |
| `ALERT_P95_MS` | `1500` | Alert when turn total p95 ≥ threshold. |
| `ALERT_MIN_TURNS` | `20` | Minimum turns before error-rate/latency alerts fire. |
| `ALERT_WEBHOOK_TIMEOUT_MS` | `5000` | Alert webhook timeout. |

Traces contain timing/status metadata (turn status, total ms, transport, error code, stage/milestone timings, service name/version) and never transcript text. Alerts are deduplicated per code for five minutes and can be inspected or forced via `GET`/`POST /api/admin/alerts`. State backend health is checked on every evaluation; alerts cover `error_rate`, `p95_latency`, and `state_backend`.

## API

All JSON responses set `cache-control: no-store` and `x-request-id`. Guarded routes also return `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`.

### Conversation

| Route | Request | Response |
| --- | --- | --- |
| `POST /api/chat` | `{ session_id?, message, speak? }` | Blocking `{ session_id, reply, audio, history }`. |
| `POST /api/chat/stream` | Same body | `text/event-stream`. |
| `POST /api/voice` | multipart: `audio`, `session_id`, `audio_duration`, `speak` | Blocking chat response plus `transcript`. |
| `POST /api/voice/stream` | Same multipart fields | `text/event-stream`. |
| `GET /api/history` | `x-session-id` header or `?session_id=` | `{ session_id, history }`. |
| `POST /api/reset` | `{ session_id }` | `{ status: "ok", session_id }`. |
| `POST /api/session` | none | `{ session_id }` minted by the server (rate-limited/access-guarded). |

An invalid `audio_duration` fails before STT or budget reservation. Blocking routes exist for clients that cannot consume SSE.

### Workflow, accounts, and Realtime

| Route | Notes |
| --- | --- |
| `GET /api/workflow` | Persisted workflow state, appointments, business profile, and admin-only stats. |
| `GET/POST /api/appointments` | List, cancel, or atomically reschedule the current session's appointments. |
| `POST /api/workflow/summary` | Deterministic summary plus a share token and URL. |
| `POST /api/workflow/share/revoke` | Owner-only share revocation. |
| `GET /api/transcript/{token}` | Expiring shared transcript; omits the session id. |
| `GET /api/auth/session` | Probes the caller's cookie/API identity (`authenticated`, `browser_session`, `account`). |
| `POST /api/auth/session` | Exchanges `{ api_key }` for a signed `HttpOnly` `voxen_session` cookie (201). |
| `DELETE /api/auth/session` | Clears the browser session cookie. |
| `GET /api/account` | Caller's account, quota, and usage. |
| `POST /api/billing/checkout` | `{ plan: "pro" \| "enterprise" }`; returns a Stripe Checkout URL for the caller's account. |
| `POST /api/billing/webhook` | Stripe webhook; raw-body signature verified, event idempotent. |
| `GET /api/admin/accounts` | List accounts without key hashes. |
| `POST /api/admin/accounts` | Create an account; returns its one-time `api_key`. |
| `PATCH /api/admin/accounts` | Update plan, status, or role. |
| `GET /api/admin/usage` | Usage rows and totals. |
| `GET /api/admin/billing` | `?period=YYYY-MM`; period lines/totals, rate card, reconciliation, invoices, subscriptions. |
| `GET /api/admin/operations` | Readiness, recent appointments, handoffs, and reminder summary for operators. |
| `GET/POST /api/admin/reminders` | Reminder queue summary; POST processes due reminders (`{ limit }`, ≤100). |
| `GET/PATCH /api/admin/handoffs` | Query handoff records (`?status=open\|resolved&limit=50`) or mark one resolved. |
| `GET/POST /api/admin/alerts` | Inspect current alert evaluation or force-dispatch alerts. |
| `POST /api/realtime/token` | Reserves a session (session + IP caps) and returns a short-lived client secret, tool token, and active tool schemas. |
| `POST /api/realtime/tool` | Reservation + token + budget guarded tool execution; per-session lock, `call_id` idempotency. |
| `POST /api/realtime/turn` | Commit the final live turn and refresh workflow state. |
| `POST /api/realtime/usage` | Enforce caps on reported usage, record metering, and release the reservation. |

Admin routes require `x-admin-key` or an admin-role account. The `/admin` page keeps the key in `sessionStorage`, supports a billing period filter, and shows generated keys once.

### Observability

| Route | Notes |
| --- | --- |
| `GET /api/health` | Public liveness and flags (`access_required`, `identity_required`, `realtime_enabled`, version). `?verify=1` checks the access code (identity bypassed so the login gate works); `?detail=1` adds config, budget, and admin-only session/workflow stats. |
| `GET /api/ready` | Readiness; fails when AI is missing, production access is misconfigured, numeric config is invalid, or state is unhealthy. |
| `GET /api/metrics` | Guarded counters, stage percentiles, and turn traces; no transcript content. |

### Streaming events

| Event | Payload | Meaning |
| --- | --- | --- |
| `session` | `{ session_id }` | Session resolved or created. |
| `transcript` | `{ transcript }` | Voice routes only: STT result. |
| `delta` | `{ text }` | Incremental model text. |
| `audio` | `{ index, audio }` | Base64 WAV for one sentence; play in index order. |
| `done` | `{ session_id, reply, history, spoken }` | Turn committed; may arrive before remaining audio. |
| `workflow` | `{ workflow, appointments }` | Additive persisted-state refresh after a successful commit. |
| `error` | `{ error_code, message, request_id }` | Failure after the stream opened; turn is not committed. |

Lines beginning with `:` are keep-alives. Failures before the first byte use normal JSON errors.

### Errors

Failures return `{ "detail": { "error_code", "message", "request_id" } }`.

| HTTP | Codes |
| --- | --- |
| 400 | `INVALID_BODY`, `EMPTY_MESSAGE`, `INVALID_SESSION`, `MISSING_SESSION`, `EMPTY_AUDIO`, `INVALID_AUDIO_DURATION`, `NOTHING_HEARD`, `INVALID_NAME`, `INVALID_PLAN`, `INVALID_ROLE`, `INVALID_STATUS`, `PAYMENT_SIGNATURE_INVALID` |
| 401 | `ACCESS_DENIED`, `AUTH_REQUIRED`, `AUTH_INVALID`, `REALTIME_TOKEN_REQUIRED`, `REALTIME_TOKEN_INVALID` |
| 403 | `ADMIN_REQUIRED` |
| 404 | `NOT_FOUND`, `ACCOUNT_NOT_FOUND` |
| 413 | `PAYLOAD_TOO_LARGE`, `MESSAGE_TOO_LONG`, `AUDIO_TOO_LARGE`, `AUDIO_TOO_LONG` |
| 429 | `RATE_LIMITED`, `BUDGET_EXHAUSTED`, `QUOTA_EXHAUSTED` |
| 500 | `INTERNAL` |
| 502 | `STT_FAILED`, `LLM_FAILED`, `TTS_FAILED`, `REALTIME_FAILED`, `PAYMENT_PROVIDER_ERROR` |
| 503 | `CONFIG_ERROR`, `PAYMENT_NOT_CONFIGURED` |

Open streams report `TURN_TIMEOUT` in an `error` event. Production 5xx messages are generic.

## Realtime browser matrix and latency

`detectRealtimeSupport()` gates the **Live voice** control and explains why it is unavailable; unsupported browsers and contexts fall back to SSE without error.

| Environment | Capability | Status |
| --- | --- | --- |
| Chromium/Chrome/Edge desktop (HTTPS or localhost) with `RTCPeerConnection`, `RTCDataChannel`, `getUserMedia` | Live voice | **Verified** in Playwright Chromium E2E (mock signaling; real browser client). |
| Firefox desktop with WebRTC/data channel/getUserMedia | Live voice | Expected supported; not browser-verified in this environment. |
| Safari desktop / iOS Safari with WebRTC/data channel/getUserMedia | Live voice | Expected supported subject to autoplay/user-gesture audio rules; not browser-verified. |
| HTTP on a non-localhost origin | SSE only | Detected (`window.isSecureContext === false`) with notice; microphone/WebRTC requires HTTPS. |
| Browser/webview without WebRTC, data channel, or microphone capture | SSE only | Detected with specific notice; standard voice mode remains available. |

**Latency measurement:** `/api/metrics` exposes stage percentiles (including SSE stage timings and `tts.first_audio` / `turn.total` milestones in turn traces); finished turns also export OTLP spans when configured. The Realtime TTS change reuses one WebSocket per streamed turn instead of opening a connection per sentence; unit tests assert one connection serves two sentences in a turn and that `tts.first_audio` is recorded. **Live provider p95 before/after numbers are not recorded in this checkout** because no live `OPENAI_API_KEY` was available in the implementation environment. To measure: deploy with a key, send a multi-sentence turn (`speak: true`), read `GET /api/metrics` (or inspect OTLP spans) for the `tts` stage and `tts.first_audio`, and compare a one-connection-per-sentence baseline against the pooled build. Do not present mocked timings as provider latency.

See [`docs/verification-limitations.md`](docs/verification-limitations.md) for the full mock-vs-live verification matrix, realtime usage-enforcement limitation, lint debt, and git sync status.

## Security and cost controls

- Guard order: **rate limit → identity → production gate → access code → budget/quota**.
- Secrets stay server-side; Realtime browsers receive only an ephemeral secret and a reservation-bound tool token.
- Browser sessions are signed, `HttpOnly`, `SameSite=Lax` cookies (secure in production); API keys are accepted as bearer/x-api-key and stored only as HMAC hashes. Disabled accounts are rejected immediately.
- Access codes and API keys are constant-time compared; session cookies use timing-safe signature checks.
- Realtime tool execution requires a live server reservation, valid tool token, remaining budget, and an allowlisted tool; execution is locked per session and cached by `call_id`.
- Realtime audio/token caps are enforced on client-reported usage; per-IP/session reservations and anomaly logging reduce abuse (documented limitation, not provider-side metering).
- Stripe webhooks verify the signed raw body with a 300 s timestamp tolerance and process events idempotently under a lock.
- Requests are rate-limited by account id or trusted client address; quota and budget reservations are atomic.
- Body bytes, audio duration, turns, history, telemetry, and tracked Realtime sessions are bounded.
- Session ids and share tokens are bearer secrets; logs hash session ids and payloads omit them.
- Appointment confirmations use hashed, expiring, single-use tokens with audit fields; reschedules are atomic; reminders are leased and idempotent.
- Nonce-based CSP, production HSTS, strict frame/origin policies, and Realtime origins only under the flag.
- Failed turns refund their reservation; client aborts intentionally keep it.
- OTLP spans and eval traces exclude prompt/transcript text; alert payloads carry codes, metrics, and thresholds only.
- Errors expose stable codes and request ids without stack traces.

## Development

```bash
npm run check          # typecheck + unit tests
npm test               # Vitest, no network or API key (259 passed, 4 Redis tests skipped)
npm run test:redis     # opt-in Redis integration (4 tests; requires REDIS_INTEGRATION=1)
npm run test:coverage  # unit tests + lib/ coverage thresholds
npm run test:e2e       # Playwright browser E2E (9 scenarios)
npm run test:e2e:install
npm run audit          # production dependency audit
npm run build          # standalone Next.js build
npm run eval           # offline eval dataset
npm run eval:gate      # thresholds + committed-baseline check
npm run eval:live      # score labeled live traces
npm run eval:live:record # send labeled live requests to a running server
npm run eval:live:gate # gate live traces against thresholds (no baseline rewrite)
npm run eval:baseline  # regenerate evals/baseline.json
```

Unit tests need no API key or network. `npm run test:redis` skips unless `REDIS_INTEGRATION=1` and `REDIS_URL` are set; CI starts a Redis service and runs it. Playwright mocks the OpenAI/app routes and runs the real browser client on port 3100 with a placeholder key, Realtime enabled, and access codes disabled. CI runs `npm ci`, `npm run audit`, lint, typecheck, unit tests, coverage thresholds, the Redis integration check, `npm run eval:gate`, build, Playwright, and a Docker build smoke. On Windows PowerShell, use `npm.cmd`.

The bundled offline eval reports **pass@1 = 56%, pass@5 = 100%** (5 cases, including the grounded booking flow with required tools). `eval:gate` enforces `evals/thresholds.json` and `evals/baseline.json`; regenerate the baseline only after an intentional quality change. `.github/workflows/live-eval.yml` records labeled traces daily when `OPENAI_API_KEY` is configured, gates them with `eval:live:gate`, and uploads the artifact.

## Deployment

```bash
# Node
npm ci
npm run build
npm start

# Docker
docker build -t voxen .
docker run --env-file .env.local -p 3000:3000 voxen
```

Set production secrets before starting, especially `OPENAI_API_KEY` and either a long `ACCESS_CODE` or `REQUIRE_ACCESS_CODE=false`. For local multi-instance caps use `STATE_BACKEND=file` with `STATE_STORE_PATH=/data/voxen-state.json` on a writable `/data` volume (uid 1001). For multiple machines use `STATE_BACKEND=redis` with `REDIS_URL` and a deployment-specific `REDIS_STATE_KEY`. With Redis, workflow/appointments/shares live in Redis; keep `/data` mounted only if you need to import legacy `WORKFLOW_STORE_PATH` data or keep a file-state fallback. See [`docs/deploy.md`](docs/deploy.md) for the MVP runbook.

Production checklist:

- Use HTTPS so microphone access, WebRTC, and secure cookies are allowed.
- Set `TRUST_PROXY_HOPS` behind a proxy that supplies `X-Forwarded-For`.
- Confirm `/api/ready` reports `ready` and the expected TTS chain.
- Configure `IDENTITY_SECRET`, an admin key, and provision accounts before setting `IDENTITY_REQUIRED=true`.
- Configure Stripe only as a complete set and register the webhook endpoint for the signed events.
- Configure `REMINDER_WEBHOOK_URL`/`REMINDER_WEBHOOK_SECRET` and schedule `POST /api/admin/reminders` (or run it from your job runner).
- Optionally set `OTEL_EXPORTER_OTLP_ENDPOINT` and `ALERT_WEBHOOK_URL`; verify `GET /api/admin/alerts`.
- Watch `/api/metrics` for p95 latency, first-audio milestones, and provider failures.
- Keep `REALTIME_ENABLED=false` until tested against your browser matrix.
- Use `STATE_BACKEND=redis` with a reachable `REDIS_URL` before scaling across machines; keep workflow state on a shared volume.

## Project layout

```text
app/
  api/                 route handlers for conversation, workflow, auth, billing, realtime, admin, observability
  components/          VoiceAgent, AccessGate, AdminDashboard, voice-agent/* (hooks + realtime transport)
  admin/page.tsx       operator UI
lib/                   ai, streaming, workflow, state, identity, billing, payments, observability, realtime-*, reminders, guard, telemetry, evals
instrumentation.ts     periodic alert evaluation (when ALERT_WEBHOOK_URL is set)
proxy.ts               CSP nonce and document policy
evals/                 dataset, thresholds, and committed baseline
scripts/               eval runners (offline/live) and standalone launcher
tests/ e2e/            Vitest and Playwright suites
docs/                  audit, roadmap, deploy runbook, ADR, and documentation changelog
Dockerfile next.config.mjs vitest.config.mts playwright.config.ts
.github/workflows/ci.yml
```

## Roadmap

The detailed, prioritized plan — with acceptance criteria, release mapping, and KPIs — lives in [`docs/roadmap.md`](docs/roadmap.md). It is based on the [2026-12-05 project audit](docs/audits/2026-12-05-project-audit.md).

Phases 0–4 are implemented in v2.2.0: correctness/tenancy hardening, state readiness and CI gates, distributed state with Redis locks, browser identity + Realtime hardening + workflow depth + evals, and billing/payments/component split/observability. Remaining product next steps tracked in the roadmap include production auth beyond API keys and cookie sessions, telephony/SMS, and durable external calendar/CRM integrations.

See [`docs/`](docs/README.md) for the audit, plan, ADR, deploy runbook, and documentation changelog.
