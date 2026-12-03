# Changelog

## 2.1.0

- Enable [local MCP](docs/local-mcp.md) from Settings and copy the Claude Code setup.
- Follow a setup checklist in Investigations and inspect cited evidence beside
  the finding.
- Keep open evidence stable during saved replay and load Audit after connecting.

See the [2.1.0 release notes](docs/release/release-notes-2.1.0.md).

## 2.0.1

- The dashboard badge shows the installed major and minor version.

## 2.0.0

- Optional [local MCP](docs/local-mcp.md) for approved sources, bounded
  investigations, model-free export audits and saved evidence.
- Offline [REST API reference](docs/rest-api.md) with workspace-key authentication.
- Private source connections with guided readiness, custom investigation
  workflows, and [reviewed export audits](docs/work-outcome-audits.md).
- Selecting a saved export audit on a narrow layout reveals and focuses its
  matching result.

See the [2.0.0 release notes](docs/release/release-notes-2.0.0.md) for upgrade
and rollback instructions.

## 1.0.0 — first stable release

- Separate no-code setup with practice data, interactive terminal guidance and
  readable table discovery before explicit source approval.
- Persistent investigation conversations with multiple turns, inspectable retry
  attempts and bounded follow-up planning from current captured results.
- Simpler getting-started instructions and a full-page capture of a live-tested
  investigation using synthetic Supabase data.
- Guided first-run checks for workspace access, exact PostgreSQL scope, a real
  model probe, and an operator-approved bounded database readiness read.
- Hosting guidance for local, self-hosted, Supabase, Neon, RDS, Cloud SQL,
  Azure, and DigitalOcean PostgreSQL, with safe actionable connection diagnostics.
- Reviewed Markdown incident reports from saved snapshots, selectable sensitive
  sections, readable previews, and visible partial evidence after failed attempts.
- Least-privilege PostgreSQL role guidance, remote certificate verification,
  effective privilege checks, read-only repeatable-read execution, and schema
  revision binding.
- Durable investigation state with explicit recovery, terminal-state and audit
  failures, plus linked follow-ups, fresh retries, cancellation, and export.
- Backend-held provider configuration for local and hosted adapters, with exact
  model, endpoint, profile, reasoning, timeout, output-token, and egress control.
- Tag-bound release gates for a connected PostgreSQL control path, native
  Linux/macOS/Windows bundles, matching source material, and multiarchitecture
  Linux container images.

See [1.0 release notes](docs/release/release-notes-1.0.0.md), the
[support matrix](docs/release/support-matrix.md), and the
[stable distribution contract](docs/release/distribution.md).

## 0.1.0b1 — 2026-09-13 (beta prerelease)

- Investigation workspace documentation with a real full-page screenshot,
  native setup for Linux/macOS/Windows and a step-by-step Docker path.

- Guided local installation and backend-held source/provider configuration,
  explicit PostgreSQL scope inspection and a structured model compatibility probe.
- Durable investigations with backend progress, cited SQL and records, export,
  fresh retry, linked follow-up, cancellation and preserved partial evidence.
- Local Ollama, OpenAI-compatible and Anthropic adapters with actionable errors;
  no automatic provider switching or external fallback.
- Bounded plan correction for explicit join/count contradictions and clarification
  for unsupported measurement-unit assumptions, without relaxing SQL permissions,
  citation validation or evidence-integrity checks.
- Offline installer lifecycle checks and documented backup, restore and uninstall.
- Public documentation curated for users and contributors. Installer and source
  archives include only explicitly approved documentation and required notices.

See the [Beta 1 release](https://github.com/Arittra-Bag/opsgraph/releases/tag/v0.1.0b1) and the
[support matrix](docs/release/support-matrix.md) for tested capabilities and limits.
Own source remains Apache-2.0; bundled dependencies retain their own licenses.
