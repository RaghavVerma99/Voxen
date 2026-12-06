# Documentation changelog

Dated record of audits, plans, and material doc revisions. This is separate
from `package.json` versioning.

## 2026-12-05

- Added [project audit](./audits/2026-12-05-project-audit.md) for commit
  `ea8712f` (v1.1.0): static review of security, correctness, scale, testing,
  and operations. Records that automated checks could not be executed because
  dependency installation timed out.
- Added [next plan / roadmap](./roadmap.md): Phase 0 hardening through Phase 4
  monetization, with acceptance criteria, release mapping, KPIs, and risks.
- Added [docs index](./README.md).
- Linked the new audit and roadmap from the root `README.md` roadmap section.

## 2026-12-06 (deployable MVP)

- Guarded `POST /api/session` behind access/rate-limit checks and added route coverage.
- Added session-scoped `GET/POST /api/appointments` for operator-safe cancel/reschedule actions.
- Added admin operations API/UI for readiness, recent appointments, and handoff visibility.
- Updated the voice UI to mint server sessions and expose appointment details with cancel/reschedule controls.
- Added CI lint and Docker build smoke checks.
- Documented deploy/runbook steps and clarified shared-state vs legacy workflow import config.

## 2026-12-05 (implementation)

Implemented P0–P3 hardening from the audit/roadmap:

- **P0 tenancy/correctness:** minimum session-id entropy enforced (`MIN_SESSION_ID_LENGTH`, default 22); `/api/reset` awaited; appointment cancellation scoped to the owning session in the tool path; confirmation codes raised to 12-hex with uniqueness/ambiguity checks; telemetry writes made best-effort (`.catch` logging, no unhandled rejections); streaming turn failure releases queued TTS gate so pending audio work cannot leak.
- **P1/P2 reliability & operations:** state backends expose `health()` and distributed `withLock()`; `/api/ready` fails closed on invalid numeric config and unhealthy state backend; file state backend moved to async fs/promises (no event-loop-blocking waits/IO); Docker image creates `/data`; config validation added (`configErrors()`/guard/ready); global session/workflow counts restricted to admin detail responses.
- **P2/P3 product/security:** realtime tool execution requires a session-scoped realtime tool token minted by `/api/realtime/token`; eval dataset contract fixed (`confirm_appointment`) with a dataset-contract test; billing report aggregates by UTC month and applies monthly base once per period.
- **Tooling:** added `oxlint` (`npm run lint`); tests updated/added (211 passing, 2 skipped).
