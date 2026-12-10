# Contributing to Voxen

Thanks for helping harden and extend the voice receptionist MVP. Please read
the [audit](docs/audits/2026-12-05-project-audit.md) and
[roadmap](docs/roadmap.md) before picking up a task: the plan is
risk-reduction first, product surface second. Security issues should go
through [SECURITY.md](SECURITY.md), not a public issue.

## Prerequisites

- Node.js 22+ and npm (see `engines` in `package.json`)
- An OpenAI API key for live turns; unit tests and the eval gate do not need one
- A local Redis server only if you run the opt-in integration suite

## Setup

```bash
npm ci
cp .env.example .env.local      # set OPENAI_API_KEY and ACCESS_CODE (or disable the gate locally)
npm run dev
```

Never commit `.env*`, keys, or real customer data. The browser normally mints a
server-side session via `POST /api/session`; use a generated id, not
`demo-session`, outside local smoke tests.

## Checks

Run these before opening a pull request:

| Command | What it checks |
| --- | --- |
| `npm run check` | TypeScript + the full hermetic Vitest suite |
| `npm run lint` | Static lint (`oxlint`) |
| `npm run test:coverage` | Unit tests with enforced coverage thresholds on `lib/` |
| `npm run test:redis` | Opt-in Redis integration + two-replica concurrency suite |
| `npm run eval:gate` | Offline eval regression gate against the committed baseline |
| `npm run build` | Production build |
| `npm run test:e2e` | Playwright browser scenarios (install Chromium first with `npm run test:e2e:install`) |

For the Redis suite, start a local Redis and export the opt-in flag:

```bash
REDIS_INTEGRATION=1 REDIS_URL=redis://127.0.0.1:6379 npm run test:redis
```

CI runs all of the above plus a Docker build smoke check on every pull request.

## Change conventions

- One concern per pull request. When implementing a roadmap item, put its id
  (for example `2.3` or `P1-5`) in the commit message or PR title.
- Every acceptance criterion must be asserted by an automated test. Prefer a
  failure-injection test over an optimistic happy-path assertion for state and
  streaming work.
- Update the README whenever configuration or runtime behavior changes. Update
  the [roadmap status dashboard](docs/roadmap.md#status-dashboard) and the
  [changelog](docs/CHANGELOG.md) when a phase item closes.
- No new unhandled-rejection paths: best-effort state writes need a `.catch()`
  that logs. Do not add whole-document writes to the hot path.
- Keep the hermetic unit suite independent of external services; new
  cross-instance behavior belongs in the opt-in Redis integration suite.
- State-backend layout changes require a new ADR in `docs/adr/`; see
  [ADR 0001](docs/adr/0001-state-backend-per-key-redis-vs-postgres.md).

## Reviews

Expect review focus on tenancy boundaries (session scoping), lock correctness
under two instances, secret redaction, and regression coverage — not just code
style. Smaller, well-tested changes merge faster.
