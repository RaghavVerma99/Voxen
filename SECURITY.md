# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| `1.1.x` / `main` | ✅ Security fixes land on `main` and are released as patches |
| `< 1.1` | ❌ Please upgrade before reporting |

## Reporting a vulnerability

**Do not open a public issue for a security problem.** Use GitHub's private
vulnerability reporting for this repository:
[Report a vulnerability](https://github.com/RaghavVerma99/Voxen/security/advisories/new).

Include:

- affected version and relevant configuration flags (e.g. `STATE_BACKEND`,
  `IDENTITY_REQUIRED`, `REALTIME_ENABLED`),
- the impact and who can trigger it,
- minimal reproduction steps,
- logs or traces with keys, access codes, and session ids redacted.

You can expect an acknowledgement within 3 business days and an assessment
within 10 business days. We will coordinate a fix and disclosure window with
you before publishing an advisory. Please give us a reasonable chance to fix
the issue before public disclosure.

## In scope

- **Tenancy bypasses.** Session ids are bearer credentials; crossing the
  session boundary (history, workflow, appointments, shares, reset) is a
  security bug even if rate limits slow the attempt.
- **Authorization bypasses.** Access gate, API-key/identity mode, and admin
  endpoints (`ADMIN_API_KEY` / admin role).
- **Secret disclosure.** Provider keys, account keys, transcript share tokens,
  confirmation tokens, or credentials in logs/errors/responses.
- **Realtime abuse.** Tool calls without a valid scoped token, budget or
  reservation bypass, idempotency failures on `call_id`.
- **State-store correctness.** Locks that allow interleaved turns, double
  bookings, or cross-session mutation in a multi-instance deployment.
- **Availability.** Unhandled rejections or failure paths that let a degraded
  dependency terminate the process.

## Out of scope

- Attacks requiring a legitimate admin key or a compromised host/container.
- Prompt-injection content confined to one session that cannot cross the
  session boundary or trigger unauthorized tools.
- Provider-side limits and cost metering that the README explicitly documents
  as best-effort (for example client-reported Realtime audio seconds).
- Dependency advisories without a demonstrated path in this app; report those
  through the normal issue tracker so they can be triaged with `npm audit`.

## Handling

Fixes follow the [roadmap definition of done](docs/roadmap.md#definition-of-done-every-phase):
a regression test, updated configuration/behavior docs where relevant, and a
changelog entry. Security fixes are released as patches rather than batched
into a feature release.
