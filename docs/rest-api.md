# Local REST API

The OpsGraph backend serves Swagger UI at `/docs` and the OpenAPI document at
`/openapi.json`. Use the address printed by your launcher. For example, a local
backend on port 8000 serves `http://127.0.0.1:8000/docs`. Treat these as local
developer tools. The API is for the workspace's single trusted operator.

## Authentication

Protected REST operations use the `X-OpsGraph-Key` header. Use the workspace key
in your private launcher configuration, not a database password or a model API
key. Swagger's **Authorize** dialog holds the key for the current page only; a
reload clears it. The dashboard's browser session and Swagger authorization are
separate. Documentation and liveness do not require a workspace key.

Do not paste a real key or production records into examples. In a client, keep
the secret in a local environment or secret store. Requests go to the same
loopback backend; do not forward authentication across redirects.

## A saved investigation

1. `GET /api/sources` lists configured sources. Use a source you have already
   inspected and approved for bounded reads through **Sources**.
2. `POST /api/runs` accepts an investigation and returns HTTP `202` with its
   saved run ID. A retry of the same submission uses the same `request_id`.
   Reusing that ID for different input returns `409`.
3. `GET /api/runs/{run_id}` reads progress and the saved result. A `202` response
   is not a completed result. The terminal status can be `completed`, `failed`,
   `blocked`, `interrupted`, or `cancelled`. For live progress, use the separate
   authenticated `GET /api/runs/{run_id}/events` event stream.
4. `POST /api/runs/{run_id}/report` builds a Markdown preview from that saved
   snapshot. Request captured rows or SQL only when needed, and review before
   handing it off. `GET /api/runs/{run_id}/export` returns the full saved
   evidence and may contain sensitive source data.

Example `POST /api/runs` request using invented data:

```json
{
  "question": "Count failed payments by processor in the synthetic dataset.",
  "source_id": "practice-data",
  "skill_id": "generic-readonly",
  "request_id": "practice-payments-001"
}
```

This can create a durable OpsGraph run and invoke the configured model.
Database access is bounded and read-only. Source scope, deployment policy, the
chosen playbook, and model egress permissions still apply.

For a model-free export audit, supply a `work_outcome` scope referencing a
reviewed export contract. See [Export audits](work-outcome-audits.md) for the
contract, the acceptance window and same-cohort rechecks.

## Error handling

Missing or invalid authentication returns `401`; policy denial is `403`; an
unknown saved run in this workspace is `404`. Use `409` to identify conflicts
such as a reused request ID with different inputs. Invalid inputs typically
return `422`; inspect `detail` and correct the request. If submission status is
ambiguous after a disconnect, look for the saved run or resend the identical
request with the same request ID.

Local MCP has its own [client setup and tool catalog](local-mcp.md). Its
Streamable HTTP endpoint is independent of REST routes and dashboard events.
