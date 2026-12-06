# Docs / Delivery Changelog

Dated record of notable documentation and implementation milestones.  
(Separate from `package.json` versioning.)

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
