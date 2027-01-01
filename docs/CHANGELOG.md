# Docs / Delivery Changelog

Dated record of notable documentation and implementation milestones.  
(Separate from `package.json` versioning.)

## 2027-01-01 — Phases 3–4 complete (v2.2.0)

**Focus:** browser identity, Realtime hardening, workflow depth, eval breadth, monetization, component split, and observability.

**Identity and Realtime**
- Browser identity cookie: signed `HttpOnly` `voxen_session` minted by `POST /api/auth/session` (API key exchanged once), probed by `GET`, cleared by `DELETE`; `identityFromRequest` accepts it after bearer/API-key; UI gate and auth effects added; `/api/health?verify=1` bypasses identity for the login gate.
- Realtime reservations: per-session and per-IP (`REALTIME_MAX_SESSIONS_PER_IP`) caps, reservation-bound tool tokens (`REALTIME_TOOL_TOKEN_TTL_MS`), tool route requires live reservation + token + budget, per-session lock and `call_id` idempotency with cached outputs, anomaly counters; client-metered usage limitation documented.
- TTS reuse: one pooled Realtime WebSocket per streamed turn (max 20 uses, 10 s idle close) instead of per sentence; released when the turn settles.
- Browser support: `detectRealtimeSupport` gates Live voice and falls back to SSE with a notice; browser matrix and latency measurement procedure documented in README (live p95 benchmark blocked by absent provider key in this environment).

**Workflow and evals**
- Atomic reschedule, leased/idempotent appointment reminders with optional signed webhook (`REMINDER_WEBHOOK_*`), queryable/resolvable handoff records; admin routes `/api/admin/reminders` and `/api/admin/handoffs`.
- Eval dataset uses `prepare_appointment`/`confirm_appointment`, adds `grounded-booking-flow` with `requiredTools`; baseline regenerated (`pass@1 0.56`, `pass@5 1.0`); live eval recorder + `eval:live:gate` wired into scheduled workflow.

**Monetization and scale**
- UTC `YYYY-MM` billing periods, base fee once per period, realtime overage rounded once per invoice line; versioned/sourced `RATE_TABLE` (`2027-01-01`) and admin rate/reconciliation view (`?period=`).
- Stripe REST checkout + signed webhook (HMAC-SHA256, 300 s tolerance, multiple `v1`), idempotent event processing under lock, subscription/invoice state, billing reconciliation; config validation errors for partial Stripe setup.
- `VoiceAgent` split into `useConversation`, `useWorkflow`, and `useLiveVoice` hooks with behavior and UI preserved.
- Observability: best-effort OTLP/HTTP JSON trace export per finished turn, alert evaluation/dispatch on error rate, p95 latency, and state backend health (5-minute cooldown), periodic evaluator from `instrumentation.ts`, and `/api/admin/alerts`.

**Dependencies/security**
- Removed `cheerio` in favor of a small purpose-built DuckDuckGo Lite extractor; upgraded `ws` to `^8.23.4`; `npm audit --omit=dev --audit-level=high` reports 0 vulnerabilities.
- Package version bumped to `2.2.0` (default `APP_VERSION`).

**Verification**
- `npm run typecheck`, `npm run lint` (0 errors), `npm test` (259 passed, 4 Redis tests skipped), `npm run test:coverage` (lib thresholds met: 84.12% statements / 76.18% branches / 89.59% functions / 87.36% lines), `npm run test:redis` against Redis 7 (4 passed), `npm run eval:gate` (pass@1 56%, pass@5 100%), `npm run build`, `npm run test:e2e` (9 Chromium scenarios), and `npm run audit` (0 vulnerabilities) all pass locally.
- Docs updated: README (all Phase 3/4 configuration, API, security, browser matrix, latency caveat), `.env.example`, roadmap status, deploy runbook.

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
