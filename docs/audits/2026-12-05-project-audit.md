# Voxen project audit — 2026-12-05

| Field | Value |
| --- | --- |
| Repository | Voxen |
| Commit | `ea8712f` (`test(state): verify Redis connection failures stay secret-free`) |
| Version | 1.1.0 |
| Audit type | Static code, test, CI, Docker, and documentation review |
| Runtime changes | None. This audit does not modify application behavior. |
| Next document | [Roadmap / next plan](../roadmap.md) |

> **Read first:** [Executive summary](#executive-summary) · [Scorecard](#scorecard) · [P0 findings](#findings) · [Roadmap](../roadmap.md)

## Verification status

The audit was performed by reading the application, library, test, CI, and
deployment files and tracing the security, state, streaming, workflow, and
Realtime paths.

A dependency install was attempted so the automated checks could be re-run:

```text
npm ci --no-audit --no-fund
npm ERR! code ERR_SOCKET_TIMEOUT
npm ERR! network Socket timeout
```

Because `node_modules` could not be installed, the following were **not**
executed against this checkout:

- `npm run typecheck`
- `npm test`
- `npm run test:redis`
- `npm run eval:gate`
- `npm run build`
- `npm run test:e2e`
- `npm audit`

A source-level count finds approximately 199 top-level Vitest cases across 25
test files and 8 Playwright scenarios, consistent with the README's stated
coverage. The absence of a fresh run is a verification gap, not a claim that
the suite is failing.

## Executive summary

Voxen is a thoughtfully built v1.1: the default SSE path is coherent, the
provider key stays server-side, the access gate fails closed in production,
API keys are HMAC-hashed, logs redact session identifiers, eval traces omit
prompts, and the Redis adapter has a real token-checked lock. The code is
readable, the README is unusually complete, and the test suite covers many
failure paths.

The main risk is **not a missing security header**. It is that several
identity and consistency assumptions are only true in a single-process
deployment:

1. **A session id is the tenant boundary, but it is accepted as a
   client-chosen string as short as one character.** A user who chooses
   `a` or `demo-session` can have their history, workflow, shares, and reset
   capability guessed by another caller. The browser normally generates a
   UUID, but the API does not require one.
2. **Appointment cancellation is not session-scoped in the tool path.** The
   store can scope cancellation, but `cancel_appointment` calls it without a
   session id. Confirmation codes are also only 24 bits and are not checked
   for uniqueness.
3. **Process-local locks do not protect multi-instance deployments.** The
   Redis state document is shared, but the per-session turn lock and the
   workflow store mutex are in-process only. Two replicas can interleave
   turns or book the same slot.
4. **Telemetry writes are fire-and-forget.** If the state backend fails,
   rejected promises can become unhandled rejections; Node's default
   behavior for those is to terminate the process.

Those four, plus the un-awaited reset route and the streaming cleanup leak,
form the recommended Phase 0 hardening sprint. Scale work (state-layer
redesign, distributed consistency, Realtime hardening) should follow before
new product surface is added.

## Scorecard

Ratings are relative to a small, security-conscious single-service app, not
to a large multi-tenant SaaS.

| Area | Rating | Summary |
| --- | --- | --- |
| Architecture | B+ | Clear SSE-first design, bounded tool loop, additive workflow event, optional Realtime isolated behind a flag. |
| Security | B | Strong fail-closed controls and secret handling; tenant/session boundary is too weak. |
| Correctness | B− | Good failure-path coverage; reset, cancellation scoping, and streaming cleanup have real bugs. |
| Scalability | C+ | Whole-document state writes, process-local locks, and synchronous file I/O limit horizontal scale. |
| Observability | B− | Structured logs, request ids, traces, and percentiles; no external tracing, alerting, or backend health in readiness. |
| Testing | B | Broad unit coverage plus mocked E2E; missing file/Redis route tests, failure-injection tests, and a11y. |
| Operations | B− | Docker/CI exist; no lint/SAST/coverage gate or Docker build smoke test, and default container write paths are fragile. |
| Documentation | A− | README is strong; this audit/roadmap and a security policy were the missing pieces. |

## What is already done well

- **Fail-closed production controls.** A missing or short access code returns
  `503 CONFIG_ERROR` before paid work starts; identity mode refuses to hash
  keys without a real secret; a short bootstrap admin key is rejected in
  production (`lib/config.ts`, `lib/guard.ts`, `lib/identity.ts`).
- **Secret handling.** The OpenAI key is server-only, browser Realtime uses an
  ephemeral client secret, API keys are returned once and stored as HMAC
  digests, and comparisons are constant-time.
- **Browser hardening.** Nonce-based CSP, no framing, strict referrer and
  permissions policies, HSTS in production, and Realtime origins only when
  the flag is on (`proxy.ts`, `lib/csp.ts`, `next.config.mjs`).
- **Cost and abuse bounds.** Request byte caps, audio byte/duration caps,
  per-route rate limits, a daily request budget, per-plan quotas, bounded
  tool rounds, bounded history, and bounded tracked Realtime sessions.
- **Streaming discipline.** The model reply is committed and `done` is sent
  before audio drains; a TTS failure degrades to text; heartbeats and a hard
  turn timeout protect the connection (`lib/streaming.ts`,
  `lib/sse-response.ts`).
- **State safety.** Corrupt file or Redis documents fail closed rather than
  silently resetting caps; Redis writes use a token-checked lock release and
  periodic renewal (`lib/state/*`).
- **Observability hygiene.** Session ids are hashed in logs, eval traces avoid
  prompt text, and traces include stage percentiles and stable error codes.
- **Deterministic eval gate.** Offline dataset, thresholds, committed
  baseline, and a CI gate are in place.
- **Clear documentation and tests.** The README explains the design, API,
  configuration, and deployment; 199 unit cases and 8 browser scenarios cover
  the main paths.

## Findings

Severity reflects impact on a production, multi-user deployment.

| ID | Severity | Area | Finding |
| --- | --- | --- | --- |
| P0-1 | High | Tenancy | Session ids are client-chosen and may be one character long. |
| P0-2 | High | Workflow | Tool-based cancellation is not session-scoped, and confirmation codes are weak/non-unique. |
| P0-3 | High | Correctness | `POST /api/reset` does not await the reset operation. |
| P0-4 | High | Reliability | Fire-and-forget telemetry writes can become unhandled rejections. |
| P0-5 | Medium-High | Streaming | A failed turn can leave queued TTS promises waiting on an audio gate forever. |
| P1-1 | High | Scale | Session and workflow locks are process-local only. |
| P1-2 | Medium-High | Operations | `/api/ready` does not check the configured state backend. |
| P1-3 | Medium-High | Performance | The file backend blocks the event loop and rewrites the whole document per request. |
| P1-4 | Medium | Product | Identity mode (`IDENTITY_REQUIRED=true`) breaks the shipped browser UI and Realtime. |
| P1-5 | Medium | Security | `/api/realtime/tool` is not bound to an active Realtime session or budget. |
| P1-6 | Medium | Realtime | `REALTIME_MAX_AUDIO_SECONDS` is only enforced from client-reported usage. |
| P1-7 | Medium | Cost/latency | Sentence-level TTS opens a new Realtime WebSocket per sentence. |
| P2-1 | Medium | Evals | The offline dataset references a tool name the app does not expose. |
| P2-2 | Medium | Availability | Numeric environment values are not validated or clamped. |
| P2-3 | Medium | Billing | Billing aggregates all usage rows across dates but applies the monthly base once. |
| P2-4 | Medium | Quality | Test/CI gaps leave the P0 bugs and multi-instance behavior unverified. |
| P2-5 | Medium | Deployment | The default container may not be able to create `/app/.data`. |
| P2-6 | Low | Disclosure | Global workflow/session counts are visible to any access-code holder. |
| P2-7 | Low | Maintainability | `VoiceAgent.tsx` is a 1,301-line component; no lint/format/SECURITY docs. |

## P0 findings in detail

### P0-1 — Session ids are too weak to be the tenant boundary

**Evidence:** `lib/validate.ts` accepts `^[A-Za-z0-9_-]{1,128}$`. The browser
creates a UUID (`app/components/VoiceAgent.tsx:80-92`), but any API caller can
send `a`, `test`, or the README's `demo-session`. Every data route trusts that
value: history, reset, workflow, summary/share, Realtime tool/turn, and the
SSE routes.

**Impact:** If a user or integration chooses a short/common id, another caller
can enumerate it and read history, inspect or mutate workflow state, create or
revoke shares, cancel appointments, or reset the conversation. The README calls
session ids "bearer secrets"; the API does not enforce secret-grade entropy.

**Recommendation:** Prefer a server-issued session token that is either (a)
opaque and high-entropy, or (b) an HMAC-signed value bound to the account when
identity is enabled. At minimum, reject ids shorter than ~22 characters unless
they carry a valid signature. Update the README quick start to use a generated
id, not `demo-session`, for anything beyond a local smoke test.

**Acceptance:** A one-character id is rejected; a cross-session read/reset
returns `401`/`404`; tests cover short, guessed, and signed ids.

### P0-2 — Cancellation is not session-scoped and confirmation codes are weak

**Evidence:** `lib/workflow-tools.ts:261-269` calls
`cancelAppointment(code, undefined, source)`. The store supports a session
scope (`lib/workflow-store.ts:400-428`) and its test explicitly verifies that
another session cannot cancel (`tests/workflow-store.test.ts:78-89`), but the
tool path bypasses it. The tool test even cancels without a session
(`tests/workflow-tools.test.ts:226-230`).

Confirmation codes are six hex characters from a UUID
(`lib/workflow-store.ts:177-179`), i.e. 24 bits, and are not checked for
uniqueness. `cancelAppointment` cancels the first confirmed appointment whose
code matches. At 1,000 appointments, a birthday collision is already a few
percent likely; at larger volumes it is effectively certain.

**Impact:** Anyone who can guess or collide a code can cancel another
conversation's appointment. Guessing is bounded by rate limits, but the search
space is small and duplicate codes make legitimate cancellations ambiguous.

**Recommendation:** Always pass the server-owned session id into
`cancelAppointment` and require it to match. Generate a longer code (for
example 10–12 characters from a Crockford/base32 alphabet), enforce uniqueness
inside the locked mutation, and reject ambiguous matches. Consider a
cancellation token distinct from the human-readable code.

**Acceptance:** Cross-session cancellation fails; duplicate-code creation is
impossible; a 1,000-appointment test asserts unique codes; regression tests
cover the tool path, not only the store.

### P0-3 — `POST /api/reset` does not await the reset

**Evidence:** `app/api/reset/route.ts:22` calls `reset(sessionId);` without
`await`. `reset()` is async (`lib/conversation.ts:119-123`). With the file and
Redis backends, the write may complete after the `200` response, and a failure
becomes an unhandled rejection. The unit test hides the bug because it uses the
memory backend and calls `reset(a)` without awaiting it
(`tests/units.test.ts:26`).

**Impact:** A user who starts a new session may leave the previous transcript
in place, which violates the privacy expectation of the reset action. In the
worst case, a state-backend failure after the response can crash the process
(see P0-4).

**Recommendation:** `await reset(sessionId)` before returning, and add a route
test with `STATE_BACKEND=file` and, in the opt-in suite, Redis. Also make the
unit test await `reset`.

### P0-4 — Fire-and-forget telemetry can become unhandled rejections

**Evidence:** `lib/telemetry.ts:154`, `:188`, and `:198-202` use `void
recordTiming(...)` / `void incrementCounter(...)` without `.catch()`.
`lib/streaming.ts:145` calls `incrementCounter("audio.sentences")` without
awaiting or catching. `app/api/realtime/turn/route.ts:129` does the same.
`recordTiming` and `incrementCounter` call `stateBackend().write(...)`, which
rejects when Redis/file storage is unavailable.

**Impact:** Node 22's default unhandled-rejection mode is `throw`. A Redis
outage during a turn can therefore terminate the server process, turning a
degraded dependency into a full outage. Even if the deployment overrides the
mode, the failure is silent.

**Recommendation:** Make all best-effort writes explicitly best-effort:
`void promise.catch((err) => logWarning(...))`, or await them inside a
`try/catch` where latency permits. Add a failure-injection test with a
rejecting state backend.

**Acceptance:** No `void stateBackend().write(...)` without a rejection
handler; a test proves a failing telemetry write does not reject the turn or
crash the process.

### P0-5 — Streaming turn failure can leak queued TTS work

**Evidence:** `lib/streaming.ts:124-126` creates `audioGate`; `queueAudio`
awaits it at `:138`. The gate is resolved only in the success path at `:192`.
If `streamResponse` or `appendTurn` throws before `done`, `runTurn` exits and
`streamTurn` has no `outcome` to unlock, so any TTS task already waiting on
`audioGate` never settles. The stream abort eventually stops new work, but the
pending promises and their audio buffers remain retained.

**Impact:** Repeated LLM/provider failures during speech can accumulate pending
promises and memory. It also weakens the claim that a failed turn leaves no
background work.

**Recommendation:** Put the unlock in a `finally`/failure path around the turn
body, or make `audioGate` reject/abort when the turn fails. Add a test that
fails the LLM after a sentence has been queued and asserts the TTS promise
settles and no audio is emitted.

## P1 findings in detail

### P1-1 — Locks are process-local, so multi-instance correctness is not guaranteed

**Evidence:** `lib/session-lock.ts` uses a module-level `Map`. The workflow
store uses a module-level `mutationTail` (`lib/workflow-store.ts:151-171`).
Redis shares the state document but does not share either lock. The README
supports `STATE_BACKEND=redis` across machines.

**Impact:** Two replicas can build a model request from the same history and
append turns out of order; two replicas can book the same slot because the
workflow store's read-modify-write is only serialized inside one process.
Workflow state also remains a separate local file even when Redis is selected.

**Recommendation:** Move bookings into the shared state layer with a unique
constraint on the start time, or use a Redis lock keyed by slot/session. Add a
distributed turn lock keyed by session id, or enforce serialization in a
database transaction. Keep the current in-process lock as a fast path.

**Acceptance:** Two backends pointing at the same Redis/store cannot double-book
a slot or interleave the same session's turns.

### P1-2 — Readiness does not check the state backend

**Evidence:** `app/api/ready/route.ts` checks only AI configuration and the
production access gate. `stateBackend()` is lazy; a Redis connection is not
opened until the first request.

**Impact:** An orchestrator can route traffic to a process whose Redis is
unreachable. `/api/ready` says `ready`, while every paid route fails. This is a
common outage mode because Redis is the shared dependency for caps, sessions,
and accounts.

**Recommendation:** Add a `ping()`/`health()` to the state contract and check it
in `/api/ready` with a short timeout. Return `503` with a stable reason code
when the backend is unavailable. Keep liveness (`/api/health`) independent.

### P1-3 — The file backend blocks the event loop

**Evidence:** `lib/state/file.ts` uses `Atomics.wait` for lock backoff
(`:19-24`, `:41-66`), `readFileSync`/`writeFileSync` (`:76-93`), and rewrites
the entire state document on every mutation (`:95-107`). Rate limiting,
conversation reads, commits, and telemetry all use this path.

**Impact:** Under contention, one request can block the Node event loop for up
to `STATE_LOCK_TIMEOUT_MS` (5s), delaying every other request. As sessions
accumulate, each write serializes the whole document. This is acceptable for a
local demo, not for production traffic.

**Recommendation:** Treat the file backend as a development/local-only adapter.
Make the production recommendation Redis/Postgres. If file must remain, switch
to async `fs/promises`, use a non-blocking wait, and store caps/sessions in
separate keys.

### P1-4 — Identity mode breaks the shipped UI and Realtime

**Evidence:** The browser sends only `x-access-code` for chat, voice, workflow,
history, Realtime token/tool/turn/usage, and admin is a separate page
(`app/components/VoiceAgent.tsx:241-245` and the fetch calls). When
`IDENTITY_REQUIRED=true`, `identityFromRequest` rejects requests without a
bearer/x-api-key before the access code is considered
(`lib/identity.ts:198-217`). The UI has no API-key input, and putting a
long-lived API key in the browser would be the wrong direction anyway.

**Impact:** Enabling the documented identity mode makes the main product
unusable; the admin page still works with an admin key. Realtime has the same
gap.

**Recommendation:** Choose one of two explicit models:

- **Browser session token:** after the access gate (or an account login), mint
  an HttpOnly, SameSite cookie bound to the account; use it for history,
  workflow, and Realtime token/turn/tool.
- **API-only identity:** document that `IDENTITY_REQUIRED=true` disables the
  browser UI and provide a separate API client path.

Do not store long-lived `vk_` keys in `localStorage`.

### P1-5 — Realtime tool execution is not bound to a live session

**Evidence:** `app/api/realtime/tool/route.ts` accepts `session_id` from the
request body, validates only its format, then runs the tool with that id
(`:21-23`, `:38`, `:72`). Unlike the token route, it does not require a
reserved Realtime session and does not consume budget. The comment says the
session id is "server-owned", but the server is using the browser-supplied
value.

**Impact:** Any access-code holder can invoke state-mutating workflow tools
directly, without the AI/token path. If a session id is known, they can mutate
that session's workflow. Rate limits apply, but the endpoint is a separate,
unmetered tool API.

**Recommendation:** Require a server-side Realtime reservation or a signed
session token before executing tools; bind the tool call to that reservation.
Consume or check budget for tool-only calls. Reject tool names not in the
active schema (already done) and add an idempotency key for `call_id`.

### P1-6 — Realtime audio cap is client-reported

**Evidence:** The token route sets `max_output_tokens` on the provider session
(`app/api/realtime/token/route.ts:95`) but does not set an audio-duration cap;
the provider session only receives the model/instructions/tools. The server
enforces `REALTIME_MAX_AUDIO_SECONDS` in `recordRealtimeUsage` from
`body.audio_seconds` (`lib/realtime-budget.ts:89-114`), and the browser derives
it from elapsed wall time (`app/components/voice-agent/realtime.ts:155-158`).

**Impact:** A modified client can underreport audio seconds. The cap is useful
accounting, not a hard provider-side guarantee. The README should say
"best-effort client metering with a server-side check" rather than implying a
hard cap.

**Recommendation:** Prefer provider usage events or a server-side Realtime
proxy for enforcement; otherwise document the limitation and add abuse
controls (short token TTL, per-IP session limits, anomaly detection).

### P1-7 — Sentence-level TTS opens a WebSocket per sentence

**Evidence:** `lib/tts.ts:39-42` routes the `realtime` provider to
`synthesizeSpeechRealtime`; `lib/realtime-tts.ts:50-53` constructs a new
`WebSocket` for every call. The SSE path calls `synthesizeSpeech` once per
sentence chunk (`lib/streaming.ts:128-158`).

**Impact:** Each sentence pays a TLS/WebSocket handshake and a new Realtime
session setup. This adds latency and provider overhead to the most
latency-sensitive path, and may be more expensive than the legacy Speech call
it replaces.

**Recommendation:** Reuse a persistent Realtime session per connection/turn,
or pool sessions. If reuse is not practical, keep the Speech adapter as the
primary sentence narrator until the migration is complete and measure p95
first-audio latency before/after.

## P2 findings in detail

### P2-1 — Eval dataset uses a tool name the app does not expose

**Evidence:** `evals/dataset.json` requires `schedule_appointment`
(`:109`, `:117`, `:129`, `:135`, `:141`). The app exposes
`find_appointment_slots`, `prepare_appointment`, and `confirm_appointment`
(`lib/workflow-tools.ts`). The dataset's attempts also use the stale name, so
the synthetic gate remains self-consistent and passes.

**Impact:** The eval gate does not validate the real scheduling contract. A
regression in `confirm_appointment` could ship with a green eval.

**Recommendation:** Rename the case/tool to `confirm_appointment` (and include
`prepare_appointment` where appropriate), add a real booking attempt, and add a
live-trace run with labeled `x-eval-case-id` headers. Regenerate the baseline
only after the intentional change.

### P2-2 — Numeric environment values are unvalidated

**Evidence:** `lib/config.ts:1-5` accepts any finite number. Examples:
`APPOINTMENT_MINUTES=0` makes the slot loop in
`lib/workflow-tools.ts:167` non-advancing; `SSE_HEARTBEAT_MS=0` creates a tight
timer; `TURN_TIMEOUT_MS=0` aborts immediately; negative lock/session values
produce surprising behavior.

**Impact:** A typo in deployment configuration can hang requests, spin CPU, or
disable a control. The app is otherwise fail-closed, so this is a notable
consistency gap.

**Recommendation:** Add a small config schema with integer/positive/min/max
validators and fail fast at startup or readiness with a clear reason code.
Clamp only where a documented fallback is safe; otherwise refuse to serve.

### P2-3 — Billing aggregation is not monthly

**Evidence:** `lib/billing.ts:252-300` sums every stored usage row regardless
of date, then adds one monthly base per account. Rates are explicitly
"illustrative" (`:6`).

**Impact:** If usage spans multiple months, the invoice undercounts the base
fee. The model is fine for a demo/admin view but not for real invoicing.

**Recommendation:** Define a billing period key, aggregate rows within the
period, and apply the base once per period. Replace illustrative rates with a
provider cost table and document the rounding policy. This belongs with the
payment-provider work, not before it.

### P2-4 — Test and CI gaps

**Evidence:** The reset bug is masked by the memory backend; the cancellation
bypass is asserted as success in the tool test; no test exercises
`/api/ready` with Redis down; no test fails the state backend during a turn;
Playwright runs Chromium only. CI has no lint, coverage threshold, SAST, or
Docker build.

**Impact:** The most important findings in this audit are not caught by the
current suite. The suite is broad but optimistic about the state backend and
the tool/session boundary.

**Recommendation:** Add route-level tests for file and Redis backends, a
failure-injection backend, a cancellation-ownership test, a streaming-failure
cleanup test, and an a11y/axe pass. Add lint/format, coverage thresholds,
CodeQL or Semgrep, and `docker build` to CI.

### P2-5 — Docker default paths may be unwritable

**Evidence:** The runner uses `USER nextjs` and `WORKDIR /app`, then copies the
standalone output with `--chown` (`Dockerfile:14-31`). The default workflow and
state paths are relative (`.data/...`). The README correctly tells operators to
mount `/data` and set `WORKFLOW_STORE_PATH`, but a container started without
those settings may not be able to create `/app/.data`.

**Impact:** First write fails with `EACCES` in an otherwise healthy container.
It is a deployment footgun rather than a code bug.

**Recommendation:** Create and chown the runtime data directory in the image
(`RUN mkdir -p /data && chown nextjs:nodejs /data`), default the paths to
`/data/...` in the container, and document the one required mount. Add a
`docker run` smoke test to CI.

### P2-6 — Global stats are visible to any access-code holder

**Evidence:** `/api/health?detail=1` returns global session count, budget, and
workflow stats (`app/api/health/route.ts:33-42`); `/api/workflow` returns
global `workflowStats()` to any caller (`app/api/workflow/route.ts:25-37`).

**Impact:** Low. It reveals aggregate usage and booking volume, not transcripts
or appointments. Still unnecessary for a normal client.

**Recommendation:** Keep global counts behind an admin check or a dedicated
operator token; return only the caller's session/workflow data on the public
route.

### P2-7 — Maintainability and documentation gaps

**Evidence:** `app/components/VoiceAgent.tsx` is 1,301 lines; there is no
ESLint/Prettier config, no `SECURITY.md`, and no `CONTRIBUTING.md`. The README
says 200 unit tests; a source count is ~199 (close enough, but worth keeping
exact).

**Impact:** Low today, but the main component will become harder to change as
identity, Realtime, and workflow grow. Security researchers and contributors
lack a reporting/contribution path.

**Recommendation:** Extract hooks (`useConversation`, `useWorkflow`,
`useLiveVoice`) from `VoiceAgent`, add lint/format scripts, add a
`SECURITY.md` with a private reporting address, and keep the README counts
generated or approximate.

## Recommended immediate actions

1. **Phase 0 hardening (P0-1…P0-5).** Fix the tenant boundary, cancellation
   scope, awaited reset, telemetry rejection handling, and streaming cleanup.
   Ship regression tests for each, including file/Redis backends.
2. **Add state readiness and config validation.** Make `/api/ready` depend on
   the selected backend and fail fast on nonsensical numeric config.
3. **Write the state-layer ADR.** Decide between a per-key Redis layout and
   Postgres, then implement distributed session/workflow consistency.
4. **Resolve the identity UX decision.** Either add a browser session cookie
   or explicitly declare identity mode API-only.
5. **Then** move to Realtime hardening, eval realism, and billing/payments.

See [roadmap.md](../roadmap.md) for sequencing, acceptance criteria, and
release mapping.
