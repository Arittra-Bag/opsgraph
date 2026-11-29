# Local MCP

OpsGraph can serve a Model Context Protocol (MCP) endpoint alongside its
dashboard. It connects one trusted workspace operator's local client to the
same saved investigations and export audits as the dashboard.

## Enable and connect

MCP is disabled by default. Stop the backend and set
`OPSGRAPH_MCP_ENABLED=true` in the launcher's private workspace `.env`. Launch
against that workspace again:

```sh
opsgraph launch --directory '/absolute/private/workspace' --port 8000
```

For Docker Compose, set the same variable in its deployment environment and
keep the documented `127.0.0.1:8000:8000` host port mapping. Use a local
client on the same computer. Do not put this endpoint behind a public proxy
or expose the Docker port on other interfaces.

In a connected dashboard at `http://127.0.0.1:<port>`, open **Settings → Local
MCP integration**. Copy the URL and Python client example. The URL ends in
`/mcp` with no trailing slash and uses the actual backend port. Keep the
backend running while using the client.

Set `OPSGRAPH_API_KEY` privately in the client process to the same workspace key
you use in the dashboard. The client supplies `X-OpsGraph-Key`. The key
must not appear in the URL, saved tool arguments, reports or examples. This is
local workspace authentication; no OAuth login or public endpoint is provided.

The Python MCP SDK `1.30.0` with HTTPX `0.28.1` negotiated protocol
`2025-11-25`. The endpoint uses stateless Streamable HTTP with JSON responses.
There is no MCP GET stream, session ID, or stream resume. In the code below,
replace only the example base URL with the value from Settings.

```python
import asyncio
import os

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


async def main():
    headers = {"X-OpsGraph-Key": os.environ["OPSGRAPH_API_KEY"]}
    async with httpx.AsyncClient(headers=headers, trust_env=False) as http:
        async with streamable_http_client(
            "http://127.0.0.1:8000/mcp", http_client=http
        ) as (read, write, _):
            async with ClientSession(read, write) as client:
                await client.initialize()
                print([tool.name for tool in (await client.list_tools()).tools])


asyncio.run(main())
```

## What runs

A submission can create a durable OpsGraph run. An investigation can call the
workspace's existing model subject to application, source and playbook egress
controls. An export audit and its same-cohort recheck use a reviewed rule and
execute without a model. Database queries are bounded and read-only. Disabled,
unapproved, stale or out-of-policy sources cannot be made ready through MCP.

Use the saved run ID to reopen a result in **Investigations** or **Export
audits** after refreshing history. The dashboard and REST API read the same
state. Individual MCP operations return snapshots, with saved limitations.
The dashboard's authenticated event stream is separate.

## Tool catalog

Send typed arguments under `request` except for the first two tools, which take
no arguments. Inspect the catalog from `list_tools()` for each exact schema.

| Tool | Arguments inside `request` | Result |
| --- | --- | --- |
| `list_sources` | — | At most 50 approved sources with effective table scope and query bounds. |
| `list_playbooks` | — | At most 50 active published read-only playbooks with their revision and limits. |
| `start_investigation` | `source_id`, `question`, `request_id`; optional `skill_id` | Saves a bounded investigation and returns its run ID and current status. |
| `get_run_summary` | `run_id` | Saved status, capture hashes/counts, limitations and optional export audit totals. |
| `list_export_rules` | `source_id` | Current immutable reviewed rule IDs and versions. |
| `start_export_audit` | `source_id`, `scope`, `request_id` | Saves a model-free export audit. Scope contains the reviewed rule ID and version, tenant, acceptance period and UTC observation cutoff. |
| `recheck_export_audit` | `run_id`, later `as_of`, `request_id` | Saves a linked model-free recheck using the same rule, source, tenant and acceptance window. |
| `get_saved_report` | `run_id`; optional `options` | Saved Markdown with evidence references. Opt in to each sensitive section, including `include_sql` and `include_rows`. |

Use the same `request_id` and arguments if retrying a submission after a
transport failure. The saved ID survives backend restarts; use a new ID for
a deliberate new submission. A changed request using the same ID conflicts.
An accepted submission is not a completed result. Call `get_run_summary`
with its saved ID until a terminal state is available.

Source records and model prose can be sensitive even in a reviewed report.
Check the selected report before sharing. A matching saved hash identifies
captured evidence; it does not validate the model's conclusion or the original
source. A recheck uses the same acceptance criteria, but late or backdated
source records can change the matching population.

## Disable or roll back

Set `OPSGRAPH_MCP_ENABLED=false` or remove it and restart the backend. Previously
saved runs and evidence remain available through the usual dashboard and REST
routes. To roll back the package itself, retain the previous package and
[a verified pre-upgrade backup](maintenance.md#backup-and-restore).

For HTTP routes and authentication, see the separate [REST API guide](rest-api.md).
