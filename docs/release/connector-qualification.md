# Connector qualification

Baseline: OpsGraph 1.0.0, `ccb2b860652f6137b6d90a9b3245c87bb1b8894c`, on
2026-11-29. This is evidence for that revision, not a sign-off on a later tip.
Official sources below were fetched on 2026-11-29 via TinyFish Search and Fetch.
Hosted product docs describe the current service unless a version is given.
No hosted route was tested live on this revision.

Current qualification issues: [Supabase](https://github.com/Arittra-Bag/opsgraph/issues/35),
[Anthropic](https://github.com/Arittra-Bag/opsgraph/issues/36), and
[remaining hosted/local-runtime routes](https://github.com/Arittra-Bag/opsgraph/issues/43).

## PostgreSQL routes

All choices use the same psycopg PostgreSQL connector. **Sources → Add source**
selects guidance, then `PUT /api/postgres/connections` validates and stores a
private connection, `POST /api/postgres/discover-tables?secret_ref=...` discovers
readable names, `POST /api/sources` records exact approved tables, and
`POST /api/sources/{id}/inspect` reads metadata. Approve one bounded query in
**Check and finish** (`POST /api/sources/{id}/readiness`) before investigating
through `POST /api/runs`. See the [setup guide](../hosted-postgresql.md).
The terminal alternative is `opsgraph launch --configure`.

Use a dedicated login separate from administrators and owners, with
[database CONNECT, schema USAGE, and exact-table SELECT](https://www.postgresql.org/docs/15/sql-grant.html).
Review inherited and `PUBLIC` grants. Remote endpoints require `verify-full`
by default: configure the CA and use the certificate's hostname. A supplied
PEM root, explicit backend file path and modern libpq `sslrootcert=system` are
different ways to supply trust. [PostgreSQL 15 TLS docs](https://www.postgresql.org/docs/15/libpq-ssl.html)
explain hostname checking; [libpq 18 connection options](https://www.postgresql.org/docs/18/libpq-connect.html)
cover system roots introduced in [libpq 16](https://www.postgresql.org/docs/16/release-16.html).
If the deployment has GSSAPI encryption, libpq can prefer it over TLS;
set `gssencmode=disable` to force the certificate-verified TLS route.

**Local pass** uses a real disposable PostgreSQL 15.19 server, Python 3.13.11,
psycopg 3.3.5, and binary libpq 18.6 on macOS arm64. **Protocol fixture pass**
uses that same server with synthetic service-shaped parameters, locally signed
certificates and explicit loopback addresses. It verifies OpsGraph's connection
and control path. A provider's actual TLS chain, DNS, networking, tenancy or
pooling remains unverified until a live pass. Named hosts below were mapped to
loopback by `hostaddr`; no provider host was contacted.

| Route and applicable product | Official prerequisite | Status and matching fixture case |
| --- | --- | --- |
| Local PostgreSQL 15 | Explicit TCP host and port or Unix socket accessible from the backend; [PostgreSQL 15 connection options](https://www.postgresql.org/docs/15/libpq-connect.html). | **Local pass**: `local-tcp`, `local-unix`. |
| Remote/self-hosted PostgreSQL | DNS, actual port, backend network path and matching certificate with trusted CA; [PostgreSQL 15 TLS](https://www.postgresql.org/docs/15/libpq-ssl.html). | **Protocol fixture pass**: `self-hosted`; no separately deployed non-loopback host. |
| Supabase direct IPv6 / direct IPv4 add-on | Copy the direct host from **Connect**, port 5432 and bare DB role. Direct DNS is IPv6 by default; the add-on replaces IPv6 with IPv4. Confirm [network restrictions](https://supabase.com/docs/guides/platform/network-restrictions) and use the [project CA](https://supabase.com/docs/guides/database/psql). See [managed connection routes](https://supabase.com/docs/guides/database/connecting-to-postgres). | **Protocol fixture pass**: `supabase-direct` and `supabase-ipv4-addon` with synthetic DNS names and both loopback address families. **Live blocked**: no approved project, verified route from the backend, project CA or SELECT-only credentials. |
| Supabase shared Supavisor session | Copy the exact IPv4 pooler host from **Connect**, port 5432. The custom pooler user is `ROLE.PROJECT-REF`; percent-encode reserved URI characters in the password. Use the [project CA and `verify-full`](https://supabase.com/docs/guides/database/psql). Use the PostgreSQL URI instead of the Data API project URL. | **Protocol fixture pass**: `supabase-session` exercises the dotted login shape, uploaded PEM, and reserved-character password. **Live blocked**: no approved project, actual pooler endpoint/CA or SELECT-only pooler credentials. |
| Supabase shared Supavisor transaction / dedicated PgBouncer | Port 6543 is transaction mode; host and login format depend on [the pooler](https://supabase.com/docs/guides/database/connecting-to-postgres#endpoints-and-ip-versions). Shared transaction mode does not support prepared statements or query pipelining. | **Blocked / unqualified**: requires its own authorized transaction endpoint and pooling tests; the session-shaped fixture did not run Supavisor or PgBouncer. |
| Neon direct | Choose the exact branch/database and direct hostname. [Neon identifies ISRG Root X1](https://neon.com/docs/connect/connect-securely); `verify-full` verifies the hostname. Check SNI, SCRAM channel binding, compute wake-up and any IP restrictions. For the separate [PgBouncer pooled endpoint](https://neon.com/docs/connect/connection-pooling), qualify transaction semantics and reconnect independently. | **Protocol fixture pass**: `neon-direct` used system roots and `channel_binding=require` with SCRAM. **Live blocked**: no approved branch/role, endpoint or allowed backend route. Neon routing, compute wake-up and pooler were not tested. |
| AWS RDS for PostgreSQL (instance) | Use [instance endpoint and actual port](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ConnectToPostgreSQLInstance.html), security group/VPC route and [current RDS CA bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html). RDS PostgreSQL 15+ enables `rds.force_ssl` by default; TLS 1.3 requires 16+. | **Protocol fixture pass**: `aws-rds`. **Live blocked**: no authorized instance, reachable VPC or public route, matching CA or role. IAM token renewal and Aurora are separate. |
| Google Cloud SQL for PostgreSQL, Auth Proxy v2 | [Auth Proxy v2.28.0 instructions](https://docs.cloud.google.com/sql/docs/postgres/connect-auth-proxy) cover backend loopback binding, Cloud SQL Client access and Admin API. [Proxy requirements](https://docs.cloud.google.com/sql/docs/postgres/sql-proxy) retain private VPC reachability and specify minimum proxy versions for different CA modes. The proxy secures the upstream hop; keep the app-to-proxy hop on backend loopback. | **Protocol fixture pass**: `google-loopback` tests the local PostgreSQL hop only. **Live blocked**: no approved instance, proxy credentials, network path or DB role. |
| Google Cloud SQL for PostgreSQL, direct | [Server identity and client certificates](https://docs.cloud.google.com/sql/docs/postgres/configure-ssl-instance#server-identity-verification) depend on the CA mode. A per-instance CA supports DNS identity verification only with Private Service Connect; a shared or customer-managed CA supports DNS identity on more routes. When the server requires client certificates, supply `sslrootcert`, `sslcert` and `sslkey` on the backend. | **Protocol fixture pass**: `google-direct` used a named certificate, explicit CA/client files and server-side mTLS. **Live blocked**: no approved instance or CA/DNS selection, client credentials, DB role or route. |
| Azure Database for PostgreSQL Flexible Server | Use the server FQDN and [current Azure roots with `verify-full`](https://learn.microsoft.com/en-us/azure/postgresql/security/security-tls-how-to-connect); check [firewall or VNet/private DNS](https://learn.microsoft.com/en-us/azure/postgresql/network/how-to-networking). Flexible Server documents TLS 1.2/1.3. | **Protocol fixture pass**: `azure`. **Live blocked**: no approved server, actual region/current roots, firewall/VNet route or read-only login. Entra token renewal is separate. |
| DigitalOcean Managed PostgreSQL, Standard / Advanced | Copy endpoint and its actual port from [Connection Details](https://docs.digitalocean.com/products/databases/postgresql/how-to/connect/), using a trusted source or reachable VPC route. Standard uses the downloaded cluster CA for `verify-full`. Advanced uses system roots; copy does not add `sslrootcert=system`. | **Protocol fixture pass**: `do-standard` with PEM and `do-advanced` with libpq system trust. **Live blocked**: no approved cluster of either edition, trusted source/VPC route or SELECT-only credentials. |

For a live receipt, test the actual certificate name and trust chain, connect
from the backend's network, inspect only the dedicated grant scope, run the
bounded check and investigation on synthetic data, then repeat after restart.
Capture the endpoint class and product/version, fixed diagnostics and evidence
hashes without collecting the URI, CA location or database password in receipts.

## Model routes

Use **Settings → Provider and model → Connection preset**, then **Test actual
model connection**.
`PUT /api/providers/configuration` attests private settings without a provider
call. `POST /api/providers/current/test` sends a bounded synthetic structured
request that contains no source schema, evidence or operator question. A
connected investigation uses additional planning and answer schemas. For hosted
inference, the deployment egress ceiling and explicit provider approval must
both allow it; investigation egress also depends on the data source, playbook
and policy. See `src/opsgraph/providers/adapters.py` and
`src/opsgraph/provider_settings.py`. Except for Anthropic Messages, model presets
use OpenAI-compatible **Chat Completions** with `response_format`, not Responses.

Protocol receipts used the locked [Anthropic SDK 0.122.0](https://github.com/anthropics/anthropic-sdk-python/tree/v0.122.0),
OpenAI SDK 2.54.0 and HTTPX 0.28.1. The hosted SDK wire fixture used a
transport that cannot reach the network. **Protocol fixture pass** for a probe
is evidence of request shape and application handling. Account entitlement,
model quality and live provider behavior remain to be verified.

| Preset | Official contract / version | Status and matching fixture case |
| --- | --- | --- |
| Anthropic | [Claude Sonnet 5](https://platform.claude.com/docs/en/models/sonnet-5/overview), application default `claude-sonnet-5`; [structured Messages output](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) via `output_config.format`, [low effort](https://platform.claude.com/docs/en/build-with-claude/effort); locked SDK uses [`anthropic-version: 2023-06-01`](https://platform.claude.com/docs/en/api/versioning). | **Protocol fixture pass**: `anthropic`, `anthropic-plan`, `anthropic-restarted`. **Live blocked**: needs an authorized Claude API key with access to that model, spend authorization, and test deployment/source egress. |
| OpenAI | [Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/index.md), [JSON Schema Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs). Choose an account-accessible schema-capable ID. | **Protocol fixture pass**: `openai`. **Reproducible contract mismatch**: `openai-documented-strict-plan-rejection`; the separately documented o-series parameter conflict is reproduced by `openai-documented-o-series-max-tokens-rejection`. **Live blocked**: no authorized key/model or spend approval. |
| OpenRouter | [Chat Completions `/api/v1/chat/completions`](https://openrouter.ai/docs/guides/features/structured-outputs); both selected model and upstream route need schema support. Docs recommend routing with `require_parameters: true` to enforce parameter support; baseline does not send that preference. | **Protocol fixture pass**: `openrouter`. **Live blocked**: no authorized key/credits, model or approved upstream routing. |
| Groq | [Chat Completions strict schema](https://console.groq.com/docs/structured-outputs.md), e.g. `openai/gpt-oss-20b` where entitled. Strict mode requires every property in `required`. | **Protocol fixture pass**: `groq`. **Reproducible contract mismatch**: `groq-documented-strict-plan-rejection`. **Live blocked**: no authorized key or approved model/usage. |
| Together | [Chat Completions `json_schema`](https://docs.together.ai/docs/inference/chat/structured-outputs) with an ID from the current schema-capable inference catalog; docs recommend including the schema in the prompt as well. | **Protocol fixture pass**: `together`. **Live blocked**: no authorized account/key, selected schema-capable model or approved usage. |
| Mistral | [Custom Structured Outputs](https://docs.mistral.ai/inference/conversations/structured-output/custom) on Chat Completions for a schema-capable model; JSON-object mode alone does not enforce this contract. | **Protocol fixture pass**: `mistral`. **Live blocked**: no authorized account/key, selected model or approved usage. |
| Ollama | [OpenAI-compatible Chat Completions](https://docs.ollama.com/api/openai-compatibility) and [structured outputs](https://docs.ollama.com/capabilities/structured-outputs); provision the selected local model. UI suggests `qwen3:8b`. OpsGraph's Ollama schema projection removes string-length constraints from the wire schema while preserving canonical validation. | **Protocol fixture pass**: `ollama`, `ollama-real-loopback-http`. **Actual inference blocked**: no isolated local Ollama runtime and model weights were provisioned in this run. |
| LM Studio | [OpenAI compatibility](https://lmstudio.ai/docs/developer/openai-compat/structured-output) uses `/v1/chat/completions`; load an installed model that supports schema-constrained output. | **Protocol fixture pass**: `lm_studio`, `lm_studio-real-loopback-http`. **Actual inference blocked**: no isolated LM Studio server/model or runtime version was supplied. |
| vLLM | [vLLM stable structured outputs](https://docs.vllm.ai/en/stable/features/structured_outputs/) documents `response_format` on its OpenAI-compatible server; schema behavior depends on configured backend/model. Legacy `guided_*` fields were removed in v0.12.0. | **Protocol fixture pass**: `vllm`, `vllm-real-loopback-http`. **Actual inference blocked**: no isolated vLLM server/model or runtime version was supplied. |
| Custom OpenAI-compatible | Explicit endpoint supporting the [Chat Completions API and schema parameters](https://developers.openai.com/api/reference/resources/chat/subresources/completions/index.md). Endpoint/version depend on the chosen server. Loopback is local; new remote settings must use HTTPS and approved egress. | **Protocol fixture pass**: `custom_openai`; also a real loopback HTTP fixture with a structured plan and answer during PostgreSQL runs. **Actual inference unqualified** until a specific server and model are selected. |
| Deterministic | Built-in offline test/replay adapter; there is no selectable provider preset or external endpoint. | **Local pass** for offline contract in `test_deterministic_provider_is_offline_and_satisfies_protocol`. Settings probe intentionally requires real configured inference. |

## Reproduced gaps

- [**Strict planning schema, OpenAI and Groq**](https://github.com/Arittra-Bag/opsgraph/issues/38): both document that every
  property in a strict schema must be listed in `required`. The baseline
  Chat Completions adapter sends `strict: true` and passes through the
  `InvestigationPlan` schema without a wire projection that makes
  `assistant_message` and `continue_after_results` required. The probe schema
  passes the same contract fixture; the plan fails it with HTTP 400. This is
  one shared adapter defect. Other strict implementations may have the same
  issue; require provider-specific evidence before assigning affected routes.
- [**OpenAI reasoning-model token parameter**](https://github.com/Arittra-Bag/opsgraph/issues/39): the baseline adapter always sends
  `max_tokens`, which OpenAI documents as incompatible with o-series.
  The SDK request capture and contract fixture reproduce the mismatch. This
  does not establish an error for all OpenAI models. Qualify a current,
  authorized target model and use the documented token parameter for its route.
- [**Browser CA paths with spaces**](https://github.com/Arittra-Bag/opsgraph/issues/37): editing the PostgreSQL URI with
  `URLSearchParams` in `source-setup.js` converts a space to `+`. libpq
  treats that plus literally in the certificate filename. Both a pasted
  percent-encoded `sslrootcert` and the separate CA path field led to
  `tls_configuration`; the same path with `%20` submitted directly passed
  inspection. Uploading the PEM or configuring the DSN on the backend avoids
  the browser serialization path.
- [**PostgreSQL with `SQL_ASCII` client encoding**](https://github.com/Arittra-Bag/opsgraph/issues/40): the real server confirmed
  `BEGIN READ ONLY` and `SHOW transaction_read_only` returned `b"on"` to
  psycopg. The connector compares `str(row[0]).lower()` with `"on"` and
  incorrectly reports an unsafe role. `client_encoding=UTF8` made the
  all-ASCII fixture pass; verify real source bytes before changing encodings.
  See the [PostgreSQL 15 encoding notes](https://www.postgresql.org/docs/15/multibyte.html)
  and [psycopg text adaptation](https://www.psycopg.org/psycopg3/docs/basic/adapt.html).
- [**Generic PostgreSQL diagnostics**](https://github.com/Arittra-Bag/opsgraph/issues/41): missing database `CONNECT` and missing
  mandatory client certificates correctly fail closed. On the tested
  psycopg/libpq combination both produce `connection_failed` even though
  PostgreSQL reports the specific prerequisite. The common test is to classify
  these two driver outcomes without exposing driver details.
- [**DigitalOcean Advanced Edition guidance**](https://github.com/Arittra-Bag/opsgraph/issues/42): this edition provides no
  downloadable cluster CA. The baseline browser and terminal guidance tells
  operators selecting DigitalOcean to download a CA without explaining the
  Advanced Edition path. `sslrootcert=system` worked with libpq 18.6 in the
  local fixture. The [setup guide](../hosted-postgresql.md) documents both paths.

## Baseline receipts

- **PostgreSQL:** 13 routes reached readiness and completed a bounded
  investigation using a local Chat Completions fixture. Each yielded the same
  three synthetic rows from the one approved table. Readiness kept no source
  values; the audited bounds were one row and 1,000 ms. All 13 routes passed
  fresh readiness and reopened identical exports after app and database
  restarts. The temporarily unavailable database returned
  `network_unavailable`; revoking SELECT invalidated the prior inspection.
  HTTPS project URL, weaker remote TLS mode, wrong CA/hostname/password,
  wrong dotted login, missing grants and unapproved scope were rejected.
- **Models:** all ten configured presets passed the synthetic probe using
  the corresponding pinned SDK. Anthropic's Messages fixture also exercised
  the actual planning schema projection, canonical validation, token
  truncation, timeout, redacted API errors, blocked redirect and restart.
  Denied hosted settings generated zero model calls. Ollama, LM Studio, vLLM,
  and Custom also used a real loopback HTTP fixture. A delayed response
  returned HTTP 504 in about 255–257 ms with a 250 ms request timeout and no retry.
- **Focused repository tests:** 190 passed in the seven Python connector
  suites below, one connected orchestration egress test passed, and 49 passed
  across the three frontend suites. Ruff check and format check passed.
  These results do not include the separate release CI gates.

## Matching repository tests

- `tests/frontend/source-setup.test.cjs` and `tests/frontend/source-state.test.cjs`
  cover the wizard and persisted state; `tests/frontend/provider-settings.test.cjs`
  covers model preset controls.
- `tests/integration/test_postgres_guidance_api.py` covers all hosting choices and
  credential-safe diagnostics. Its `test_hosting_catalog_covers_all_routes_without_network`
  checks metadata only. `tests/integration/test_source_connections_api.py`
  covers private saved connections, restart, and CA portability.
- `tests/security/test_postgres_connector.py` covers required TLS, effective
  role and table scope. `tests/unit/test_postgres_diagnostics.py` covers
  diagnostic classification. These fixtures do not substitute for real TLS.
- `tests/unit/test_providers.py`, `tests/unit/test_provider_probe.py` and
  `tests/unit/test_provider_settings.py` cover the SDK contracts, redaction,
  probe bounds, preset endpoints, deployment ceiling and audit-linked restart.
- `tests/integration/test_connected_graph.py::test_connected_graph_applies_skill_row_bound_and_egress_policy`
  covers the playbook egress gate and query bounds in connected orchestration.
- [`scripts/ci_connected_smoke.py`](../../scripts/ci_connected_smoke.py) exercises
  real local PostgreSQL plus a loopback Chat Completions fixture. It does not
  qualify Anthropic or any hosted data source.
- `tests/acceptance/test_real_workflow.py` requires a dedicated loopback
  `opsgraph_acceptance*` database and `openai_compatible` model. It cannot
  qualify a hosted PostgreSQL connection or Anthropic as written. Use the live
  route steps above in an authorized synthetic environment and retain a
  release-tip receipt for each required route.
