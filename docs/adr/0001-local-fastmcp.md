# ADR 0001: Local OpsGraph MCP

**Status:** Accepted for the candidate, disabled by default.

## Decision

Use `fastmcp==3.4.4` with the locked MCP Python SDK `mcp==1.30.0`. The package
fits Python 3.11–3.13 and the repository's FastAPI, Starlette and Pydantic
versions. A newer FastMCP line requires MCP SDK v2; this decision uses the v1
client's Streamable HTTP behavior. Keep the runtime and provider export hashed
and update the candidate's source supplement and notices before release.

Register exactly `/mcp` on the application's existing HTTP listener; enter
FastMCP's lifespan alongside the run coordinator. Stateless Streamable HTTP
uses JSON responses and per-request authentication, with no transport session,
GET event stream or stream resume. Existing dashboard event routes and durable
run IDs are independent. Clients resume by polling a saved run; retrying a
submission with the same tool and request ID uses the existing workspace-scoped
run-store deduplication. Reuse the same arguments as well as the request ID.

Enable with `OPSGRAPH_MCP_ENABLED=true` in the private launch configuration.
Accept `X-OpsGraph-Key` using the same workspace authentication as REST. Require
an HTTP `127.0.0.1` Host, with the listener or published host port, and reject
any Origin other than its exact origin. The supported deployment binds or
publishes on loopback and does not proxy MCP. This is private key authentication
for a single operator, with no OAuth discovery or public deployment support.

The tool catalog is explicit. It shares the run coordinator, source and policy
admission, reviewed export rule validation, and saved report generation. A
database read is read-only; starting a tool can write local run state and an
investigation can call the configured model under existing egress policy.
Exports and rechecks are model-free. A recheck holds the reviewed rule version,
source, tenant and acceptance window fixed, with a later observation cutoff;
late or backdated data may change which records match the window. Report
responses include rows or SQL only when specifically selected.

The separate REST reference is served on loopback using locally bundled Apache
2.0 `swagger-ui-dist@5.36.0` assets and upstream notices. Its online validator,
saved authorization and credential-bearing request snippets are disabled.
The original archive integrity is
`sha512-Lt6/Kb0gXmLdiabLhvso4VdJP9V7qJWB0zh0gzeXUV3+CMOTzMmvpJRSXN7EAjfwixwmoi9ezDbLHiexC7lA9A==`.

## References

Reviewed 2026-11-29: [FastMCP ASGI integration](https://gofastmcp.com/docs/integrations/fastapi),
[FastMCP 3.x changes](https://gofastmcp.com/docs/v3/changelog),
[MCP 2025-11-25 Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[MCP SDK v1 client](https://py.sdk.modelcontextprotocol.io/v1/client),
and [FastAPI self-hosted documentation assets](https://fastapi.tiangolo.com/how-to/custom-docs-ui-assets/).
Use the installed versions' signatures and protocol tests to verify behavior.

## Rollback

Remove the setting or set it to `false`, then restart the application. The
MCP transport disappears. The REST workspace key, existing routes and saved runs
stay usable. No new workspace storage or schema migration is required.
