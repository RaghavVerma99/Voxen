# Docs / Delivery Changelog

Dated record of notable documentation and implementation milestones.  
(Separate from `package.json` versioning.)

## 2026-12-10 — Phase 2 closed; Phase 1 gates finished

**Focus:** prove multi-instance correctness on Redis and close remaining operator/quality gates.

- **ADR:** [0001 — State backend: per-key Redis vs. Postgres](./adr/0001-state-backend-per-key-redis-vs-postgres.md) accepted (keep single Redis document + named locks; defer Postgres/2.6).
- **Concurrency suite:** `tests/redis-integration.test.ts` now proves two replicas on one Redis cannot double-book a slot or interleave a session's turns (`npm run test:redis`).
- **Coverage gate:** Vitest `v8` coverage on `lib/` with enforced thresholds; `npm run test:coverage` added and wired into CI.
- **Policy/docs:** added `SECURITY.md` and `CONTRIBUTING.md`; linked from README and docs index; roadmap status updated.

## 2026-12-06 — Deployable MVP

**Focus:** make the receptionist vertical deployable and operable.

- **Session safety:** guarded `POST /api/session`; UI bootstraps server-minted session IDs.
- **Appointments:** session-scoped `GET/POST /api/appointments` for list/cancel/reschedule.
- **Operations:** admin operations API/UI (readiness, recent appointments, handoffs).
- **UI:** appointment details (service/contact/notes) + cancel/reschedule controls.
- **CI:** lint + Docker build smoke.
- **Docs:** deploy runbook, refreshed README/docs index/roadmap.

## 2026-12-05 — Audit & roadmap

- Added [project audit](./audits/2026-12-05-project-audit.md) (static review of commit `ea8712f`, v1.1.0).
- Added [roadmap](./roadmap.md) with phased priorities, acceptance criteria, KPIs, and risks.
- Added [docs index](./README.md) and linked docs from root README.

## 2026-12-05 — P0–P3 hardening implementation

**P0 correctness/tenancy**
- Enforced minimum session-id entropy (`MIN_SESSION_ID_LENGTH`, default 22).
- Awaited `/api/reset`; scoped cancellation to owning session.
- Stronger unique confirmation codes with ambiguity checks.
- Telemetry writes made best-effort (logged rejections).
- Streaming failure path releases queued TTS gate.

**P1/P2 reliability/ops**
- State backends expose `health()` / `withLock()`; readiness fails closed on invalid config/unhealthy state.
- Async file state backend; Docker `/data` path hardened.
- Config validation surfaced in guard/readiness.
- Admin-only global stats in detail responses.

**P2/P3 product/security**
- Realtime tool execution bound to session-scoped tool token.
- Eval dataset contract fixed (`confirm_appointment`) + dataset-contract test.
- Billing aggregated by UTC month (base once per period).

**Tooling**
- Added `oxlint` (`npm run lint`); tests updated/added.
