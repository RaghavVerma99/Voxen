# Voxen documentation

This directory holds planning and review material that is not part of the
runtime app.

## Current documents

- [Project audit — 2026-12-05](./audits/2026-12-05-project-audit.md) — static
  security, correctness, scale, testing, and operations review of commit
  `ea8712f` (v1.1.0).
- [Next plan / roadmap](./roadmap.md) — prioritized workstreams, release
  mapping, acceptance criteria, and KPIs derived from the audit.
- [Deployable MVP runbook](./deploy.md) — production-shaped deploy, health checks, backup, and rollback notes.
- [Docs changelog](./CHANGELOG.md) — dated record of documentation changes.

## How to use these docs

1. Read the audit's **executive summary** and **P0** findings first.
2. Use the roadmap's Phase 0 as the next sprint backlog.
3. Update the docs changelog whenever a plan or audit is added or materially
   revised.

The README remains the source of truth for configuration, API contracts, and
deployment. These docs describe what should change next and why.
