# Voxen Docs

> Planning, operations, and review notes for the Voxen voice receptionist MVP.

## Quick map

| Document | What it's for | Read when |
|---|---|---|
| [Deploy runbook](./deploy.md) | Production-shaped deploy, health checks, backup, rollback | You are launching or operating the app |
| [Roadmap](./roadmap.md) | Priorities, acceptance criteria, KPIs, MVP status (Phases 0–4 delivered in v2.2.0) | You are deciding what to build next |
| [Project audit](./audits/2026-12-05-project-audit.md) | Security/correctness/scale findings and evidence | You need the "why" behind hardening work |
| [ADR 0001](./adr/0001-state-backend-per-key-redis-vs-postgres.md) | Why Redis stays the state backend and Postgres is deferred | You are changing state layout or scaling the app |
| [Changelog](./CHANGELOG.md) | Dated doc + implementation notes | You want a quick history |
| [Verification limitations](./verification-limitations.md) | Mock-tested vs live-verified boundaries, residual risks, lint debt, git state | You need accurate production-readiness evidence |

## Recommended reading paths

<details>
<summary><strong>Operator / deployer</strong></summary>

1. [Deploy runbook](./deploy.md) — configure, boot, verify.
2. Root [README](../README.md) — full env/config reference.
3. [Roadmap](./roadmap.md) — known next steps after MVP.

</details>

<details>
<summary><strong>Contributor / maintainer</strong></summary>

1. [Audit](./audits/2026-12-05-project-audit.md) — P0/P1 risks first.
2. [Roadmap](./roadmap.md) — phased plan and acceptance criteria.
3. [Changelog](./CHANGELOG.md) — what already landed.

</details>

## Source of truth

- **Runtime behavior / API / config:** root [`README.md`](../README.md)
- **Why / what next:** this `docs/` directory
