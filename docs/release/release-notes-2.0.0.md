# OpsGraph 2.0.0

OpsGraph is a single-operator PostgreSQL investigation workspace. Database reads
are bounded and read-only. The workspace keeps evidence and investigations
locally; using a hosted model remains a separate explicit choice.

## Changes

- Optional [local MCP](../local-mcp.md) alongside the dashboard. An authenticated
  client can discover approved sources and workflows, start bounded
  investigations and model-free export checks, and open saved results.
- A separate [REST API reference](../rest-api.md) with locally served Swagger
  assets and the existing `X-OpsGraph-Key` authentication.
- Guided private source setup, saved connection and readiness history, custom
  investigation workflows, and [reviewed export audits](../work-outcome-audits.md)
  with same-cohort rechecks.

## Upgrade and rollback

Stop the old backend and [back up its workspace](../maintenance.md#backup-and-restore).
Install the new package separately and restore to a new test directory. Verify
saved history, evidence and source setup before switching. MCP is disabled by
default. Remove `OPSGRAPH_MCP_ENABLED` and restart to disable it while keeping
existing runs. To roll back the release, use the previous package with the
original pre-upgrade backup.

The hosted setup choices share one PostgreSQL connector. They give setup
guidance and do not themselves certify every endpoint, topology, model or
managed provider. Check your selected route using synthetic data before
connecting an operational data source.
