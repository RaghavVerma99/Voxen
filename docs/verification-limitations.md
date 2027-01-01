# Verification Limitations and Residual Risks

> Status as of 2027-01-01 (commit `18e90f8`). This document distinguishes verified behavior from mock-tested behavior, unverified live integrations, documented architectural limitations, and pre-existing technical debt. It makes no claim of live production-provider verification where execution evidence is unavailable.

## 1. External Integration Verification Matrix

| Integration | Verification performed | Status | Not verified live | Required for live validation |
|---|---|---|---|---|
| OpenAI Chat Completions / streaming (`/api/chat`, `/api/chat/stream`) | Unit tests mock OpenAI client/streaming; local runtime smoke validated guard/validation paths; E2E mocks `/api/chat/stream`. | **Mock-tested / partially runtime-verified (non-provider paths)** | Real OpenAI request/response, model behavior, tool calling, latency, rate limits, error shapes. | `OPENAI_API_KEY` (valid), reachable OpenAI API, run `npm run dev`/`start` and exercise text + streaming turns; record request IDs and `/api/metrics` output. |
| OpenAI Realtime (WebRTC client secret, live tool calls, turn commit) | Unit tests cover token/tool/usage routes and reservation/idempotency; E2E covers browser realtime flow with mocked signaling/OpenAI boundary. | **Mock-tested** | Real `/v1/realtime/client_secrets`, WebRTC SDP/media path against OpenAI, real transcription/voice behavior, real barge-in timing. | `OPENAI_API_KEY`, `REALTIME_ENABLED=true`, HTTPS/browser WebRTC environment, real microphone session; validate token mint, tool call, turn commit, `/api/realtime/usage`. |
| OpenAI TTS / Realtime narration | Unit tests verify provider chain, sentence queueing, turn-pooled websocket reuse, `tts.first_audio` milestone (`tests/ai.test.ts`, `tests/streaming.test.ts`). | **Mock-tested** | Real provider audio latency/quality, p95 first-audio before/after, websocket reuse under provider conditions. | `OPENAI_API_KEY`, run a multi-sentence `speak:true` turn, capture `/api/metrics` stage percentiles and turn traces/OTLP spans before/after comparison. |
| Stripe Checkout | Unit/route tests mock Stripe REST and verify checkout payload/auth/config errors (`tests/payments.test.ts`). | **Mock-tested** | Real Checkout Session creation, redirect URLs, customer/payment UX, Price IDs. | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ENTERPRISE`, test-mode Stripe account; call `POST /api/billing/checkout` as authenticated account and complete/cancel Checkout. |
| Stripe webhook delivery | Unit/route tests verify raw-body HMAC-SHA256 signature (`t=,v1=`, 300s tolerance), idempotent event processing, subscription/invoice reconciliation. | **Mock-tested** | Real Stripe webhook delivery/retry behavior, signature headers from Stripe, event ordering/duplicates in production. | Stripe CLI or dashboard webhook to `/api/billing/webhook`; send `checkout.session.completed`, subscription updated/deleted, invoice finalized/paid/failed/voided; confirm idempotent duplicate delivery and admin reconciliation. |
| OTLP collector delivery | Unit tests verify OTLP/HTTP JSON payload shape and export behavior; export is best-effort and non-blocking. | **Mock-tested** | Real collector ingestion, auth/TLS/network behavior, span visibility in backend UI. | `OTEL_EXPORTER_OTLP_ENDPOINT` pointing to OTLP/HTTP collector, run turns, confirm `ExportTraceServiceRequest` spans received and no turn-path failure on collector outage. |
| Alert webhook delivery | Unit tests verify evaluation/dispatch/cooldown; admin route tested. | **Mock-tested** | Real webhook endpoint availability, retries/alert fatigue policy, operator runbook. | `ALERT_WEBHOOK_URL`, force `POST /api/admin/alerts` and/or induce threshold condition; confirm received payload and cooldown behavior. |

**Rule:** Mocked or unit/E2E-covered behavior is not live-provider verification. Production integration claims require execution evidence with real credentials/services.

## 2. Realtime Usage Enforcement (Documented Architectural Limitation)

Realtime audio/token caps are enforced from **client-reported** usage (`POST /api/realtime/usage`) and session reservation state. This is a documented limitation, not a proven defect.

**Current safeguards (preserve):**
- Server-side session reservation before token mint; per-session and per-IP reservation caps.
- Reservation-bound realtime tool token (`REALTIME_TOKEN_*` errors on missing/invalid/expired token).
- Tool allowlist and budget checks before tool execution.
- Per-session lock and `call_id` idempotency cache for tool calls (duplicate provider deliveries replay cached output, no side effects).
- Reservation release on usage report/end path; anomaly counters/logging (`realtime.anomaly.*`).
- Guard/access control/rate limits on realtime routes.

**Known gaps / manipulation surface:**
- A malicious/modified client can under-report or omit audio seconds/output tokens, delaying or avoiding client-reported cap enforcement.
- Browser/network failure can drop final usage report; reservation release/cleanup depends on implemented path behavior.
- Provider-side audio duration is not independently metered by Voxen.

**Stronger server-side options (requires design/implementation plan):**
- Provider-side usage reconciliation (if API exposes authoritative session usage) after session end.
- Server-side session duration ceiling independent of client report.
- Signed/attested usage reports are not sufficient alone (client-controlled); prefer provider or server-observed metrics.
- Periodic stale-reservation sweeper with conservative accounting.
- Billing/abuse alerts on missing usage reports, anomalous session lengths, or high tool-call volume.

**No enforcement-architecture change made.** Any change should be justified by a measured abuse/accuracy requirement and covered by tests.

## 3. Outstanding Lint Warnings (Pre-existing)

`npm run lint` (`oxlint@1.96.0`) reports **0 errors, 4 warnings**:

| File | Line | Rule | Category | Status |
|---|---:|---|---|---|
| `lib/eval-trace.ts` | 70 | `eslint(no-control-regex)` | Intentional control-character sanitization in regex | Pre-existing; not introduced by recent changes. Suppression/removal needs review to avoid weakening trace sanitization. |
| `tests/ai.test.ts` | 41 | `unicorn(no-useless-spread)` | Test readability/style | Pre-existing. |
| `tests/ai.test.ts` | 47 | `unicorn(no-useless-spread)` | Test readability/style | Pre-existing. |
| `tests/realtime-session.test.ts` | 93 | `typescript(no-this-alias)` | Test mock style (`const self = this`) | Pre-existing. |

No warning suppression was added. Cleanup is low-risk but should be done as isolated test/refactor changes with test runs.

## 4. Git Repository State / Synchronization

Observed during this cycle:
- After local commits, `main` was ahead of `origin/main` by 29 commits, then by 2 commits while `origin/main` advanced to `e809c36`; finally local `HEAD` and `origin/main` both pointed to `18e90f8`.
- **No `git push`, `git reset`, `git rebase`, `git force-push`, or remote-history modification was performed by the agent.**

Current inspected state:
- Branch: `main` (`origin/main`, up to date)
- HEAD: `18e90f8`
- `origin/main`: `18e90f8`
- `origin/HEAD`: `origin/main`
- Working tree: clean

**Action taken:** inspection only. Preserve local and remote history; do not rewrite or force-push without explicit authorization.

## 5. Recommended Follow-up Actions

1. Run live OpenAI chat/stream/realtime/TTS validation with real credentials; record p95 first-audio and turn metrics.
2. Run Stripe test-mode checkout + webhook CLI delivery/retry/idempotency validation.
3. Validate OTLP collector ingestion and alert webhook delivery against real endpoints.
4. Decide whether realtime usage enforcement needs server-observed/provider-reconciled accounting; if yes, implement with tests and migration notes.
5. Clean the 4 pre-existing lint warnings in isolated commits after confirming no behavior change.
