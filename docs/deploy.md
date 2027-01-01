# Deploy Runbook (MVP)

> Production-shaped deployment for the Voxen voice receptionist / booking vertical (v2.2.0).

## At a glance

| Item | Value |
|---|---|
| Runtime | Next.js app (Node 22) |
| Recommended state | `STATE_BACKEND=redis` |
| Required secrets | `OPENAI_API_KEY`, `ACCESS_CODE` (prod, unless `REQUIRE_ACCESS_CODE=false`) |
| Optional integrations | Identity API keys/cookies (`IDENTITY_SECRET`), Stripe payments, reminder webhook, OTLP/alerts |
| Health | `GET /api/health` (live), `GET /api/ready` (ready) |
| Admin | `/admin` + `/api/admin/*` (`x-admin-key` or admin-role account) |

## Deploy flow

```mermaid
flowchart LR
  A[Configure env] --> B[Start Redis + App]
  B --> C[/api/health OK/]
  C --> D[/api/ready OK/]
  D --> E[Open / and place test booking]
  E --> F[Verify in /admin Operations]
  F --> G[Enable monitoring / backups]
```

## 1) Prerequisites

- Node.js 22+ (local) or Docker
- OpenAI API key
- Redis 7+ (recommended for production/shared state)
- Long `ACCESS_CODE` (or an explicit controlled-demo decision: `REQUIRE_ACCESS_CODE=false`)
- Optional: account identities, Stripe webhook + prices, reminder webhook, OTLP collector/alert webhook

## 2) Configure

Copy `.env.example` to your deployment env (`.env.local` for local Compose) and set secrets. The full variable reference lives in [`README.md`](../README.md#configuration).

<details open>
<summary><strong>Minimum production config</strong></summary>

```env
OPENAI_API_KEY=...
ACCESS_CODE=...long-random-secret...
NODE_ENV=production
TRUST_PROXY_HOPS=1

STATE_BACKEND=redis
REDIS_URL=redis://redis:6379
REDIS_STATE_KEY=voxen:prod

WORKFLOW_ENABLED=true
BUSINESS_NAME=...
BUSINESS_TIMEZONE=UTC
BUSINESS_SERVICES=consultation,demo,support
```

</details>

<details>
<summary><strong>Optional identity, payments, reminders, observability</strong></summary>

```env
# Account identity + browser session cookie
IDENTITY_SECRET=...at-least-16-random-chars...
# IDENTITY_REQUIRED=true
# BROWSER_SESSION_TTL_MS=43200000
ADMIN_API_KEY=...at-least-16-random-chars...

# Stripe (all four required together once enabled)
# STRIPE_SECRET_KEY=sk_live_...
# STRIPE_WEBHOOK_SECRET=whsec_...
# STRIPE_PRICE_PRO=price_...
# STRIPE_PRICE_ENTERPRISE=price_...
# BILLING_SUCCESS_URL=https://app.example.com/?billing=success
# BILLING_CANCEL_URL=https://app.example.com/?billing=cancelled

# Appointment reminders (idempotent webhook delivery)
# REMINDER_WEBHOOK_URL=https://hooks.example.com/appointment-reminder
# REMINDER_WEBHOOK_SECRET=...at-least-16-random-chars...

# Optional Realtime
# REALTIME_ENABLED=true
# REALTIME_MAX_SESSIONS=3
# REALTIME_MAX_SESSIONS_PER_IP=10
# REALTIME_MAX_AUDIO_SECONDS=180
# REALTIME_MAX_OUTPUT_TOKENS=4000

# Observability
# OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.com
# OTEL_SERVICE_NAME=voxen
# ALERT_WEBHOOK_URL=https://hooks.example.com/voxen-alerts
# ALERT_ERROR_RATE=0.05
# ALERT_P95_MS=1500
# ALERT_MIN_TURNS=20
```

</details>

<details>
<summary><strong>Config notes</strong></summary>

- `ACCESS_CODE` is required in production unless `REQUIRE_ACCESS_CODE=false` is set deliberately for a controlled demo. There is no `ACCESS_CODE_DISABLED` switch.
- Use a unique `REDIS_STATE_KEY` per environment/deployment.
- `WORKFLOW_STORE_PATH` is a **legacy import source** only. New workflow/appointments/shares/handoffs/reminders/payments live in `STATE_BACKEND`.
- For `STATE_BACKEND=file`, mount writable `/data` and set `STATE_STORE_PATH=/data/voxen-state.json`.
- Identity mode requires `IDENTITY_SECRET` (≥16 chars) when `IDENTITY_REQUIRED=true`. Browser login exchanges an account API key for a signed `HttpOnly` cookie via `POST /api/auth/session`.
- Stripe is all-or-none: setting `STRIPE_SECRET_KEY` without webhook/prices (or vice versa) fails readiness with `invalid_config`.
- `REMINDER_WEBHOOK_URL` requires `REMINDER_WEBHOOK_SECRET` (≥16 chars) and is validated at readiness.
- `OTEL_EXPORTER_OTLP_ENDPOINT` and `ALERT_WEBHOOK_URL` must be `http(s)` URLs when set.
- `APP_VERSION` defaults to `2.2.0`; override it per release if your pipeline injects it.

</details>

## 3) Run (Docker Compose)

```bash
cp .env.example .env.local   # edit secrets
docker compose up --build
```

App: `http://localhost:3000`  
Redis persistence: `redis-data` volume (AOF enabled in compose).

## 4) Verify

### Health checks

```bash
curl -sS http://localhost:3000/api/health
curl -sS http://localhost:3000/api/ready
```

| Endpoint | Meaning | Expected |
|---|---|---|
| `GET /api/health` | Process is up; reports `access_required`, `identity_required`, `realtime_enabled`, version | `200` |
| `GET /api/health?verify=1` | Access-code verification (works pre-login in identity mode; send `x-access-code`) | `200` / `401` |
| `GET /api/ready` | AI/config/access/state ready; reports TTS chain | `200` when ready, `503` with reason when not |
| `GET /api/metrics` | Counters, stage percentiles, turn traces | `200` (protect at edge) |
| `GET /api/admin/alerts` | Current alert evaluation (admin auth) | `200` |

### MVP smoke test (manual)

- [ ] Open `/` and start a conversation.
- [ ] Book an appointment (voice or text).
- [ ] Confirm it appears in `/admin` → Operations / appointments.
- [ ] Reschedule or cancel the appointment from the UI.
- [ ] Confirm the change is reflected in `/admin`.
- [ ] Create a second appointment and verify it has a reminder entry (`GET /api/admin/reminders`).
- [ ] If identity mode is enabled, sign in with an account API key, confirm the `voxen_session` cookie is `HttpOnly`, and verify `/api/auth/session` probes `authenticated: true`.

### Payments (when Stripe is configured)

```bash
# Local webhook forwarding
stripe listen --forward-to localhost:3000/api/billing/webhook
# Complete a checkout via POST /api/billing/checkout with an account cookie/API key
curl -sS -X POST http://localhost:3000/api/billing/checkout \
  -H 'content-type: application/json' \
  -H 'x-access-code: ...' \
  -H 'authorization: Bearer vk_...' \
  -d '{"plan":"pro"}'
# Verify period report + reconciliation (UTC month)
curl -sS 'http://localhost:3000/api/admin/billing?period=2027-01' \
  -H 'x-admin-key: ...' | head -c 1000
```

Stripe signs the raw request body (`Stripe-Signature: t=…,v1=…`, 300 s tolerance). Verify duplicate deliveries return an idempotent response and do not duplicate invoices.

### Reminder job

Reminders are leased and idempotent, so the endpoint is safe to call from cron or your scheduler:

```bash
*/15 * * * * curl -fsS -X POST http://localhost:3000/api/admin/reminders \
  -H 'x-admin-key: ...' -H 'content-type: application/json' -d '{"limit":20}'
```

Without `REMINDER_WEBHOOK_URL`, dispatches are logged as `reminder.dispatched` and marked sent. With a URL, each delivery carries `x-voxen-idempotency-key: reminder:<id>` and `x-voxen-signature: sha256=<hmac>` over the raw JSON body.

## 5) Operate

| Surface | Purpose |
|---|---|
| `/admin` | Accounts/billing + operations (readiness, reminders, handoffs, recent appointments, billing period filter) |
| `GET /api/admin/operations` | Machine-readable operations snapshot (admin key required) |
| `GET/POST /api/admin/reminders` | Reminder summary and manual processing |
| `GET/PATCH /api/admin/handoffs` | Query (`?status=open\|resolved`) and resolve handoff records |
| `GET/POST /api/admin/alerts` | Inspect alert state or force-dispatch to `ALERT_WEBHOOK_URL` |
| `GET /api/admin/billing?period=YYYY-MM` | Billing lines, rate card version, reconciliation, invoices, subscriptions |
| `GET /api/workflow?session_id=...` | Session workflow/appointments (access-guarded) |

**Alerting:** when `ALERT_WEBHOOK_URL` is set, `instrumentation.ts` evaluates metrics and state backend health every 60 s and dispatches deduplicated alerts (5-minute cooldown per code). Alert payloads contain codes, observed values, and thresholds only.

**Tracing:** when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, each finished turn posts an OTLP/HTTP JSON span to `<endpoint>/v1/traces` (or the exact endpoint if it already ends with `/v1/traces`). Export is best-effort and never fails a turn; payloads exclude transcript text.

## 6) Backup & restore

<details>
<summary><strong>Redis (recommended)</strong></summary>

- Compose enables AOF (`--appendonly yes`).
- Back up the Redis volume/snapshot per your platform.
- Restore the Redis data volume before starting the app.

Appointments, workflow state, shares, handoffs, reminders, accounts, browser/payment metadata, and invoices all live in the single state document. Backing up Redis (or the state file) covers them together.

</details>

<details>
<summary><strong>File state backend</strong></summary>

- Back up `STATE_STORE_PATH` (and the same mounted volume).
- Restore the file before app start.

</details>

<details>
<summary><strong>Legacy workflow import</strong></summary>

- Place the old workflow JSON at `WORKFLOW_STORE_PATH`.
- Start against an empty/new state backend; first workflow read/write imports it.
- Keep the old file until appointments appear in `/admin`.

</details>

## 7) Rollback

1. Stop the new app container.
2. Start the previous image tag.
3. Keep the same `REDIS_STATE_KEY` / state volume.
4. Verify `/api/ready` and run one booking smoke test.

## Troubleshooting

| Symptom | Check |
|---|---|
| `/api/ready` returns 503 | Missing/invalid env (`details` lists numeric/URL/Stripe/reminder config errors), access-code misconfig, or Redis/state backend unhealthy |
| 401 from UI/API | `ACCESS_CODE` required (`x-access-code`); in identity mode sign in via `/api/auth/session` or send a valid API key |
| Browser gate loops in identity mode | `IDENTITY_REQUIRED=true` with missing/short `IDENTITY_SECRET` fails closed; check `/api/ready` and account status |
| Admin dashboard empty | Verify `x-admin-key` / `ADMIN_API_KEY` (≥16 chars in production); check `/api/admin/operations` response |
| Billing shows 503 or config error | Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ENTERPRISE` together |
| Webhook returns 400 `PAYMENT_SIGNATURE_INVALID` | Verify raw body forwarding, `STRIPE_WEBHOOK_SECRET`, and server clock tolerance (300 s) |
| Reminders not delivered | Confirm `REMINDER_WEBHOOK_URL`/secret, run `POST /api/admin/reminders`, inspect `GET /api/admin/reminders` failed count/logs |
| No alerts arriving | Confirm `ALERT_WEBHOOK_URL`, test with `POST /api/admin/alerts` (force bypasses cooldown), check `/api/metrics` thresholds |
| Appointments missing after migration | Confirm `WORKFLOW_STORE_PATH` points to legacy file and state backend was empty on first import |
