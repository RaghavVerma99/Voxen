# Voxen next plan / roadmap

| Field | Value |
| --- | --- |
| Status | Phases 0–4 delivered (v2.2.0); follow-ups listed under MVP status |
| Basis | [Project audit — 2026-12-05](./audits/2026-12-05-project-audit.md) |
| Starting commit | `ea8712f` (v1.1.0) |
| Planning horizon | Phases 0–4, roughly one quarter of focused work |
| Owner | Unassigned — assign per phase before starting |

This plan converts the audit findings into sequenced work. Order: **risk reduction first, product surface second**.

## Status dashboard

| Phase | Focus | Status |
|---|---|---|
| Phase 0 | Correctness & tenancy hardening | ✅ Core items implemented |
| Phase 1 | State readiness & operator safety | ✅ Implemented |
| Phase 2 | Distributed state / multi-instance correctness | ✅ Core items implemented (shared state + Redis locks + two-replica suite; Postgres deferred by ADR) |
| Phase 3 | Identity, Realtime hardening, product depth | ✅ Implemented (v2.0.0–v2.1.0 scope; see status notes) |
| Phase 4 | Monetization & scale follow-through | ✅ Implemented (v2.2.0) |
| MVP ops | Deployable receptionist MVP | ✅ Delivered (see [status](#deployable-mvp-status-2026-12-06)) |

<details>
<summary><strong>Effort sizes</strong></summary>

- **S** ≈ half a day
- **M** ≈ 1–2 days
- **L** ≈ 3–5 days
- **XL** ≈ 1–2 weeks

</details>

---

## Phase 0 — Correctness and tenancy hardening (start now)

**Goal:** close the vulnerabilities and bugs that are live in v1.1.0 without
changing the product shape.

| # | Task | Findings | Size | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 0.1 | Await the reset write and propagate errors | P0-3 | S | `/api/reset` awaits `reset()`; a failing backend returns an error, not `200`; route test covers file backend; `tests/units.test.ts` awaits `reset`. |
| 0.2 | Scope cancellation to the owning session | P0-2 | S | `cancel_appointment` passes the server session id; cross-session cancel fails; tool-level test added. |
| 0.3 | Strengthen confirmation codes | P0-2 | S | ≥ 10 chars from an unambiguous alphabet; uniqueness enforced inside the locked mutation; 1,000-appointment test asserts no collisions; ambiguous match rejected. |
| 0.4 | Enforce a minimum session-id entropy | P0-1 | M | IDs shorter than ~22 chars rejected unless signed; existing tests updated; README quick start uses a generated id; error code documented. |
| 0.5 | Make telemetry writes explicitly best-effort | P0-4 | S | Every fire-and-forget state write has a `.catch()` that logs; failure-injection test proves a rejecting backend cannot crash a turn or a route. |
| 0.6 | Release the streaming audio gate on failure | P0-5 | M | Gate is unlocked in a `finally`/failure path; test fails the LLM mid-turn and asserts queued TTS settles and emits no audio. |
| 0.7 | Regression tests in CI for all of the above | P2-4 | M | New tests run in `npm test` and the Redis integration job; CI stays green. |

**Exit criteria**

- All P0 findings are closed with a linked test.
- `npm run check`, `npm run test:redis`, `npm run eval:gate`, and `npm run build`
  pass (locally or in CI).
- No `void` state write without rejection handling (`grep` review).
- A short security note is added to `README.md` describing the session-id
  contract.

**Suggested sequencing:** 0.1 → 0.4 → 0.2 → 0.3 → 0.5 → 0.6 → 0.7. The first
four are independent and can be parallelized across two contributors.

---

## Phase 1 — State readiness and operator safety

**Goal:** make a misconfigured or degraded deployment fail visibly instead of
silently serving broken traffic.

**Status (2026-12-10):** 1.1–1.4 shipped earlier. 1.5 now enforced via
`npm run test:coverage` (Vitest `v8` thresholds on `lib/`) in CI alongside
`oxlint`. 1.6 added (`SECURITY.md`, `CONTRIBUTING.md`, linked from README).

| # | Task | Findings | Size | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 1.1 | Add `health()`/`ping()` to the state contract and check it in `/api/ready` | P1-2 | M | Ready returns `503` with a stable reason code when the selected backend is unreachable; liveness stays independent; test covers Redis down. |
| 1.2 | Validate numeric configuration at startup | P2-2 | M | Positive/integer/min/max schema; invalid values refuse to start or fail readiness with a clear message; `APPOINTMENT_MINUTES=0`, `SSE_HEARTBEAT_MS=0`, negative timeouts covered by tests. |
| 1.3 | Fix the container data path | P2-5 | S | Image creates and chowns `/data`; container defaults point at `/data`; `docker run` smoke test in CI; documented single mount. |
| 1.4 | Reduce unauthenticated data disclosure | P2-6 | S | Global stats require admin/operator access; public routes return only caller-scoped data. |
| 1.5 | Add lint, format, and coverage gates to CI | P2-4 | M | ESLint/Prettier (or Biome) configured; `npm run lint` in CI; coverage threshold enforced on `lib/`. |
| 1.6 | Add a `SECURITY.md` and `CONTRIBUTING.md` | P2-7 | S | Private reporting channel documented; contribution and test instructions linked from README. |

**Exit criteria:** an operator can tell from `/api/ready` and startup logs
whether the deployment can serve paid traffic, and CI rejects style/coverage
regressions.

---

## Phase 2 — Distributed state and multi-instance correctness

**Goal:** make `STATE_BACKEND=redis` genuinely safe across replicas. This is
the gate for any horizontal scaling.

| # | Task | Findings | Size | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 2.1 | Write a short ADR: per-key Redis vs. Postgres for state | P1-1, P1-3 | M | Document compares locking, query, migration, and cost trade-offs; decision recorded in `docs/adr/`. |
| 2.2 | Move workflow/appointments into the shared state layer | P1-1 | L | Booking is a single shared atomic mutation; workflow data is visible from every replica; file backend remains a local adapter. |
| 2.3 | Add distributed session and slot locks | P1-1 | L | Redis lock keyed by session id and by slot; two-replica test cannot interleave turns or double-book a slot. |
| 2.4 | Make the file backend async and non-blocking (or declare dev-only) | P1-3 | M | No `Atomics.wait`, `readFileSync`, or `writeFileSync` in the request path; README marks the backend as local-only; async lock with timeout. |
| 2.5 | Enforce booking uniqueness | P0-2 | S | Duplicate start time for the same resource rejected inside the transaction; covered by a concurrency test. |
| 2.6 | Add the Postgres state backend (if the ADR selects it) | P1-1 | XL | Contract parity tests run against memory, file, and Postgres; migrations shipped; readiness checks it. |

**Status (2026-12-10):** 2.1 accepted —
[ADR 0001](./adr/0001-state-backend-per-key-redis-vs-postgres.md) retains the
single Redis document with named locks and **defers Postgres (2.6)**. 2.2–2.5
are implemented. The two-replica suite now runs in
`tests/redis-integration.test.ts` via `npm run test:redis`: two instances on one
Redis cannot double-book a slot or interleave a session's turns.

**Exit criteria:** two application instances sharing one Redis (and, if chosen,
one Postgres) pass a concurrency suite: no lost turns, no double bookings, no
whole-document rewrite on the hot path. **Met for Redis** as of 2026-12-10;
the whole-document rewrite is an accepted, documented trade-off in ADR 0001.
Postgres is out of scope until that ADR is reopened.

**Sequencing note:** 2.1 first; 2.2 and 2.3 are the core. 2.4 and 2.5 can land
in parallel. 2.6 only if the ADR calls for Postgres.

---

## Phase 3 — Identity, Realtime, and product depth

**Goal:** resolve the identity model and harden the opt-in live path before
adding more customer-facing features.

| # | Task | Findings | Size | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 3.1 | Decide and implement the browser identity model | P1-4 | L | Either an HttpOnly session cookie minted after the access gate/account login, or identity mode is explicitly documented as API-only; the shipped UI works in the supported mode. |
| 3.2 | Bind Realtime tool execution to a live reservation | P1-5 | M | `/api/realtime/tool` requires a server-side Realtime reservation/signed token; budget is checked; `call_id` idempotency enforced; direct calls without a reservation rejected. |
| 3.3 | Harden Realtime usage enforcement | P1-6 | M | Either enforce audio duration provider-side/proxy-side, or document the client-metered limitation and add per-IP session limits plus anomaly logging. |
| 3.4 | Improve TTS connection reuse | P1-7 | L | Measure p95 first-audio before/after; reuse a Realtime session per turn/connection or keep the Speech adapter as primary until parity is proven. |
| 3.5 | Workflow depth: rescheduling, reminders, handoff records | README roadmap #3 | XL | Reschedule mutates the shared store atomically; reminders are idempotent and observable; handoff records are queryable. |
| 3.6 | Correct and broaden the eval dataset | P2-1 | M | `schedule_appointment` replaced with `confirm_appointment`/`prepare_appointment`; a real booking attempt is labeled; baseline regenerated intentionally; live traces run in a scheduled job. |
| 3.7 | Browser matrix for Realtime | README roadmap #4 | M | Documented support matrix; p95 latency targets measured and recorded; unsupported browsers fall back to SSE cleanly. |

**Status (2027-01-01):** 3.1–3.7 implemented.

- **3.1:** signed `HttpOnly` `voxen_session` cookie via `POST/GET/DELETE /api/auth/session`; `identityFromRequest` accepts the cookie after bearer/API-key; `AccessGate` supports identity login; UI gates bootstrap/history/streaming behind the session probe. Tests: `tests/auth-session-route.test.ts`, `tests/identity.test.ts`, E2E browser identity gate.
- **3.2:** `/api/realtime/tool` requires a live reservation, valid tool token, remaining budget, allowlisted tool name, and `call_id`; execution is serialized per session under `withLock("realtime-tool:<session>")`, cached by `call_id`, and replayed without side effects. Tests: `tests/realtime-bridge.test.ts`.
- **3.3:** per-session reservations and per-IP cap (`REALTIME_MAX_SESSIONS_PER_IP`), reservation-gated tool tokens, anomaly counters (`realtime.anomaly.*`), and the documented client-metered usage limitation. Tests: `tests/realtime-bridge.test.ts`, `tests/realtime-routes.test.ts`.
- **3.4:** Realtime TTS pooled per streamed turn (one WebSocket per turn, up to 20 uses, 10 s idle close), released in `lib/streaming.ts`; `tts.first_audio` milestone recorded. Unit test asserts connection reuse (`tests/ai.test.ts`). Live provider p95 before/after is **not recorded** because no live `OPENAI_API_KEY` was available; measurement procedure and limitation are documented in README.
- **3.5:** atomic reschedule, leased/idempotent reminder processing with signed webhook option, and queryable/resolvable handoff records (`lib/workflow-store.ts`, `lib/reminders.ts`, `/api/admin/reminders`, `/api/admin/handoffs`). Tests: `tests/reminders-handoffs.test.ts`.
- **3.6:** dataset uses `confirm_appointment`/`prepare_appointment`, adds the `grounded-booking-flow` case with `requiredTools`, baseline intentionally regenerated (`pass@1 = 0.56`, `pass@5 = 1.0`), and `.github/workflows/live-eval.yml` records and gates daily live traces via `eval:live:gate`. Tests: `tests/evals.test.ts`.
- **3.7:** `detectRealtimeSupport()` capability gating with SSE fallback and UI notice; browser matrix and latency measurement procedure documented in README. Test: `tests/realtime-support.test.ts`.

**Exit criteria:** identity mode is coherent end to end, live tool calls are
metered and scoped, and the eval gate exercises the real scheduling contract.
Met, with the live-provider latency measurement caveat noted for 3.4/3.7.

---

## Phase 4 — Monetization and scale follow-through

**Goal:** only after the platform is correct and observable.

| # | Task | Findings | Size | Acceptance criteria |
| --- | --- | --- | --- | --- |
| 4.1 | Define a billing period and fix monthly aggregation | P2-3 | M | Usage rows aggregated per billing period; base fee applied once per period; rounding documented. |
| 4.2 | Payment provider integration | README roadmap #2 | XL | Checkout, webhooks (signed/idempotent), invoice finalization, and reconciliation tests. |
| 4.3 | Replace illustrative rates with a provider cost table | P2-3 | M | Rates versioned and sourced; admin view shows the rate version used. |
| 4.4 | Extract `VoiceAgent` hooks and split the component | P2-7 | L | `useConversation`, `useWorkflow`, `useLiveVoice` extracted; no behavior change; tests still pass. |
| 4.5 | Add external tracing and alerting | Scorecard | M | Traces exported to an OTLP-compatible backend; alerts on error rate, p95, and backend health. |

**Status (2027-01-01):** 4.1–4.5 implemented in v2.2.0.

- **4.1:** UTC `YYYY-MM` billing periods, base fee once per period, realtime overage rounded once per invoice line after aggregation; rounding policy documented in `lib/billing.ts` and README. Tests: `tests/billing.test.ts`.
- **4.2:** Stripe Checkout via REST (no SDK) with account metadata/client reference id; raw-body HMAC-SHA256 webhook verification (`t=,v1=`, 300 s tolerance), idempotent event processing under a per-event lock, subscription/invoice state, and reconciliation. Tests: `tests/payments.test.ts`; admin payload/UI coverage in `tests/admin.test.ts` and E2E.
- **4.3:** versioned `RATE_TABLE` (`RATE_VERSION = "2027-01-01"`) with sourced provider list prices, URLs, retrieval dates, and retail plans; admin billing exposes the rate version and reconciliation. Tests: `tests/billing.test.ts`, `tests/admin.test.ts`.
- **4.4:** `useConversation`, `useWorkflow`, and `useLiveVoice` extracted from `VoiceAgent` with behavior preserved (bootstrap, health, identity, streaming, live voice). Typecheck + full Vitest + Playwright pass.
- **4.5:** OTLP/HTTP JSON trace export per finished turn (`OTEL_EXPORTER_OTLP_ENDPOINT`), alert evaluator and webhook dispatch on error rate/p95/state health (`ALERT_WEBHOOK_URL`, 5-minute per-code cooldown), 60 s evaluator started from `instrumentation.ts`, and `GET/POST /api/admin/alerts`. Tests: `tests/observability.test.ts`.

**Exit criteria:** invoices are period-correct and payment flows are
idempotent; operability no longer depends on reading logs by hand. Met.

---

## Release mapping

| Release | Contents | Gate |
| --- | --- | --- |
| **v1.1.1** (patch) | Phase 0.1–0.7 | P0 tests green in CI |
| **v1.2.0** (minor) | Phase 1 | Readiness + config validation + CI gates |
| **v1.3.0** (minor) | Phase 2.1–2.5 | Two-replica concurrency suite green |
| **v2.0.0** (major) | Phase 2.6 if chosen, Phase 3.1–3.3 | ✅ Shipped in v2.2.0 tree: identity contract + Realtime reservations/idempotency |
| **v2.1.0** | Phase 3.4–3.7 | ✅ Shipped in v2.2.0 tree: TTS reuse, workflow depth, eval breadth; live p95 measurement blocked by absent provider key |
| **v2.2.0** | Phase 4 | ✅ Current package version: billing period correct; payments reconciled; observability |

---

## KPIs and guardrails

Track these from the existing telemetry; add only what is missing.

| KPI | Target | Source |
| --- | --- | --- |
| p95 first-audio latency (SSE) | No regression vs. v1.1.0; then < 1.5 s | `/api/metrics` stage percentiles |
| p95 first-audio latency (Realtime) | Measured and documented per browser | Realtime turn metrics |
| Turn error rate | < 1% of turns | telemetry counters |
| Unhandled rejections | 0 | process logs + failure-injection test |
| Cross-tenant access attempts | 0 successes; all rejected and logged | new tenancy tests |
| Double bookings under 2 replicas | 0 | concurrency suite |
| Eval `pass@1` | ≥ current committed baseline (0.56) | `npm run eval:gate` |
| Readiness accuracy | `503` within 2 s of backend loss | `/api/ready` test |

---

## Risks and dependencies

| Risk | Mitigation |
| --- | --- |
| Tightening session-id validation breaks existing integrations or the demo. | Ship a deprecation window: warn, then reject; provide a `/api/session` mint endpoint. |
| Distributed locks add latency and new failure modes. | Keep in-process lock as a fast path; cap Redis lock wait; test expiry/renewal. |
| Identity-cookie work expands into a full auth system. | Timeboxed to exchanging an account API key for a signed access-gate cookie; password/SSO account login stays deferred. |
| Realtime provider limits prevent true audio enforcement. | Document the limitation and add IP/session abuse controls rather than claiming a hard cap. |
| Billing/payments pulled forward before state is correct. | Enforce the release gates above; do not start Phase 4 early. |

---

## Definition of done (every phase)

1. Code and tests merged with the finding id in the commit or PR.
2. The relevant acceptance criteria are asserted by an automated test.
3. `README.md` configuration/behavior updated if the contract changed.
4. This roadmap and the [docs changelog](./CHANGELOG.md) updated.
5. No new unhandled-rejection path and no new whole-document write on a hot
   path.

---

## Deployable MVP status (2026-12-06)

**Delivered (voice receptionist / booking vertical):**

- [x] Guarded session minting (`POST /api/session`) + server-session bootstrap in UI
- [x] Session-scoped appointment API (list/cancel/reschedule)
- [x] Admin operations (readiness, recent appointments, handoffs) in API + `/admin`
- [x] CI lint + Docker build smoke
- [x] Deploy runbook (Redis state, health checks, backup/restore, rollback)

**Next up:** (Phases 0–4 completed as of v2.2.0; see status notes above)

- [ ] Account login (password/SSO) beyond API-key-for-cookie exchange
- [ ] Real telephony/SMS channel and reminder delivery provider beyond webhooks
- [ ] Durable external calendar/CRM integration
