# Deploy Runbook (MVP)

> Production-shaped deployment for the Voxen voice receptionist / booking vertical.

## At a glance

| Item | Value |
|---|---|
| Runtime | Next.js app (Node 22) |
| Recommended state | `STATE_BACKEND=redis` |
| Required secrets | `OPENAI_API_KEY`, `ACCESS_CODE` (prod) |
| Health | `GET /api/health` (live), `GET /api/ready` (ready) |
| Admin | `/admin` + `GET /api/admin/operations` (`x-admin-key`) |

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
- Long `ACCESS_CODE` (or an explicit controlled-demo decision: `ACCESS_CODE_DISABLED=true`)

## 2) Configure

Copy `.env.example` to your deployment env (`.env.local` for local Compose) and set secrets.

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
<summary><strong>Config notes</strong></summary>

- `ACCESS_CODE` is required in production unless `ACCESS_CODE_DISABLED=true`.
- Use a unique `REDIS_STATE_KEY` per environment/deployment.
- `WORKFLOW_STORE_PATH` is a **legacy import source** only. New workflow/appointments/shares live in `STATE_BACKEND`.
- For `STATE_BACKEND=file`, mount writable `/data` and set `STATE_STORE_PATH=/data/voxen-state.json`.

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
| `GET /api/health` | Process is up | `200` |
| `GET /api/ready` | AI/config/access/state ready | `200` when ready, `503` with reason when not |
| `GET /api/metrics` | Prometheus metrics | `200` (protect at edge) |

### MVP smoke test (manual)

- [ ] Open `/` and start a conversation.
- [ ] Book an appointment (voice or text).
- [ ] Confirm it appears in `/admin` → Operations / appointments.
- [ ] Reschedule or cancel the appointment from the UI.
- [ ] Confirm the change is reflected in `/admin`.

## 5) Operate

| Surface | Purpose |
|---|---|
| `/admin` | Accounts/billing + operations (readiness, handoffs, recent appointments) |
| `GET /api/admin/operations` | Machine-readable operations snapshot (admin key required) |
| `GET /api/workflow?session_id=...` | Session workflow/appointments (access-guarded) |

## 6) Backup & restore

<details>
<summary><strong>Redis (recommended)</strong></summary>

- Compose enables AOF (`--appendonly yes`).
- Back up the Redis volume/snapshot per your platform.
- Restore the Redis data volume before starting the app.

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
| `/api/ready` returns 503 | Missing/invalid env, access-code misconfig, or Redis/state backend unhealthy |
| 401 from UI/API | `ACCESS_CODE` required; pass `x-access-code` / complete gate |
| Admin dashboard empty | Verify `x-admin-key` / `ADMIN_KEY`; check `/api/admin/operations` response |
| Appointments missing after migration | Confirm `WORKFLOW_STORE_PATH` points to legacy file and state backend was empty on first import |
