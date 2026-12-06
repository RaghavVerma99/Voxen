# Deployable MVP runbook

This is the smallest production-shaped deployment for the voice receptionist vertical.

## Prerequisites

- Node.js 22+ (local) or Docker
- An OpenAI API key
- Redis 7+ (recommended for production/shared state)
- A long `ACCESS_CODE` (or an explicit controlled-demo decision to set `ACCESS_CODE_DISABLED=true`)

## Configure

Copy `.env.example` values into your deployment environment (or `.env.local` for local Docker Compose).

Minimum production config:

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

Notes:
- `ACCESS_CODE` is required in production unless `ACCESS_CODE_DISABLED=true`.
- `REDIS_STATE_KEY` should be unique per deployment/environment.
- `WORKFLOW_STORE_PATH` is only a legacy JSON import source. New workflow/appointments/shares are stored in `STATE_BACKEND`.
- If you run `STATE_BACKEND=file`, mount a writable `/data` volume and set `STATE_STORE_PATH=/data/voxen-state.json`.

## Run with Docker Compose

```bash
cp .env.example .env.local   # then edit secrets
docker compose up --build
```

The app listens on `http://localhost:3000`. Redis data is persisted in the `redis-data` volume.

## Health checks

- `GET /api/health` — liveness/process check.
- `GET /api/ready` — readiness (AI configured, access configured, config valid, state backend healthy). Returns 503 when not ready.
- `GET /api/metrics` — Prometheus metrics (protect this endpoint at the edge in public deployments).

## Operator checks

- Admin dashboard: `/admin` (requires `x-admin-key` / `ADMIN_KEY`).
- Admin operations API: `GET /api/admin/operations` (admin key required) shows readiness, recent appointments, and handoffs.
- Workflow state: `GET /api/workflow?session_id=...` (access-guarded).

## Backup / restore

### Redis (recommended)

- Enable AOF/persistence (Compose does this with `--appendonly yes`).
- Back up the Redis volume or use `redis-cli --rdb`/snapshot according to your platform.
- Restore by restoring the Redis data volume before starting the app.

### File state backend

- Back up the `STATE_STORE_PATH` JSON file and its `.lock` directory's parent volume.
- Restore by placing the JSON file on the mounted volume before start.

### Legacy workflow import

- If migrating from an old local workflow JSON file, place it at `WORKFLOW_STORE_PATH` and start with an empty/new state backend. The first workflow read/write imports it.
- Keep the legacy file as a backup until you confirm appointments appear in `/admin`.

## Rollback

1. Stop the new app container.
2. Start the previous image tag.
3. Keep the same `REDIS_STATE_KEY`/state volume so session/workflow state remains intact.
4. Verify `/api/ready` and a test booking flow.

## Smoke test after deploy

```bash
curl -sS http://localhost:3000/api/health
curl -sS http://localhost:3000/api/ready
```

Then open `/`, complete one booking conversation, confirm it appears in `/admin` Operations/appointments, and test cancel/reschedule.
