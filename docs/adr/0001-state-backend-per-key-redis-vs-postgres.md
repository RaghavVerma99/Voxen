# ADR 0001 — State backend: per-key Redis vs. Postgres

| Field | Value |
| --- | --- |
| Status | Accepted |
| Date | 2026-12-10 |
| Supersedes | — |
| Related | [Roadmap 2.1 / 2.6](../roadmap.md), [audit P1-1 / P1-3](../audits/2026-12-05-project-audit.md) |

## Context

`STATE_BACKEND=redis` is the production recommendation for multi-instance
deployments. The current adapter stores the entire `StateDocument` as **one
JSON value** under `REDIS_STATE_KEY`, serializes mutations with a Redis lock
(token-checked release + TTL renewal), and exposes named `withLock()` keys for
session turns and workflow mutations. Memory and file adapters implement the
same `StateBackend` contract so the unit suite is hermetic.

Roadmap 2.1 asked for a decision on the next state-layer shape, and 2.6 is
conditional: a Postgres backend is only in scope if this ADR selects it. The
decision must be made before further scale work so we do not build a migration
twice.

Pressure points to consider:

- **Locking:** two replicas must not interleave a session's turns or book the
  same slot. This is already guaranteed by Redis locks, not process memory.
- **Writes:** every mutation rewrites the whole document. Bounded histories,
  caps, and session counts keep it small today, but cost grows with traffic.
- **Queries:** appointments by slot, shares by session, and usage by billing
  period are currently scans over one document. There is no ad-hoc query need
  yet, but it is plausible once CRM/telephony channels land.
- **Operations:** Redis is already required by the deploy runbook. Adding a
  second stateful service is a real cost in a small deployment.

## Options considered

| Dimension | Per-key Redis | Postgres |
| --- | --- | --- |
| Locking | `SET NX PX` + Lua token release, one lock per key/session/slot; cross-instance today. No transactional guarantees across different keys. | `SELECT … FOR UPDATE` and row-level locks inside one transaction; uniqueness enforced by constraints, not application checks. |
| Query | Key lookups are cheap; anything relational (slot conflicts, session shares, billing periods) needs secondary-index keys or Lua scans kept in sync on every write. | Native SQL, indexes, and joins. Appointment-by-slot and usage-by-period become trivial and correct under concurrency. |
| Migration | Requires a dual-read/backfill swap from the single JSON key; split keys are hard to roll back once traffic writes to them. No schema versioning today. | Needs real migrations, a schema version table, connection pooling, and a contract-parity suite against memory/file/Redis/Postgres (roadmap 2.6 is XL). |
| Cost & ops | No new dependency; reuses Redis, its health check, and the existing runbook. Whole-document rewrite remains until a split is implemented. | New service, backups, credentials, readiness checks, and on-call surface roughly double for a small deployment. |
| Failure mode | Lock TTL reclaims crashed workers; corrupt document fails closed. A split layout adds partial-write and stale-index risks. | Durable transactions and constraints, but a DB outage takes down all stateful routes, not just state. |

A third option — keep the single JSON key and accept the whole-document rewrite
— was also considered. It is the current state and is explicitly **not** a new
decision; it is the baseline the two options above are compared against.

## Decision

**Keep one Redis-backed `StateDocument` and per-name Redis locks. Do not add a
Postgres `StateBackend` in this release (roadmap 2.6 is deferred).**

Rationale:

1. The correctness risk in the audit was *lock scope*, not storage engine.
   Redis locks already provide cross-instance mutual exclusion; the
   [two-replica concurrency suite](../roadmap.md#phase-2--distributed-state-and-multi-instance-correctness)
   is the gate that proves it.
2. Per-key Redis would trade a known, bounded write cost for a distributed
   consistency problem we do not yet need: atomic updates across keys and
   secondary indexes. That is a worse failure mode than a slightly larger
   JSON blob.
3. Postgres is the right long-term home for relational queries and hard
   uniqueness constraints, but its cost (new service, migrations, parity
   suite) is not justified until queries or write volume actually hurt.

Booking uniqueness therefore stays enforced inside the existing locked
mutation (`bookInState` rejects a confirmed slot and generates a unique code
under the `workflow` lock), and the whole-document rewrite is an accepted,
documented trade-off for the MVP scale.

## Consequences

- Roadmap 2.6 (Postgres backend) is **not started** and requires a new ADR to
  reopen; this decision does not close the door permanently.
- Phase 2 is closed by proving the current adapter under two concurrent
  instances, not by changing the storage layout. New tests live in
  `tests/redis-integration.test.ts` and run in the `npm run test:redis` CI job.
- Operators should keep session/history/telemetry caps enabled and monitor
  state document size and write latency. A per-key split or Postgres becomes
  attractive if the document grows past a few MB or p95 write latency rises.

## Revisit triggers

Reopen this ADR when any of the following is observed:

- The shared document grows beyond a few MB or state writes dominate turn
  latency (measured via `/api/metrics` stage percentiles).
- A new channel (telephony, CRM) requires relational queries or hard
  uniqueness constraints that application-level locked checks cannot provide.
- Multi-region or durability requirements make a transactional database
  cheaper than the operational complexity it adds.
