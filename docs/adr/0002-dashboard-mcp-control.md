# Dashboard-managed local MCP

## Status

Accepted

## Context

Enabling the optional MCP transport previously required a backend restart.
The local operator needs the actual loopback endpoint and client setup in Settings.

## Decision

Use the existing workspace store for the MCP preference. Authenticated,
same-origin requests from the local dashboard can update it. Prime the
existing FastMCP lifespan at startup and check the persisted choice before
serving MCP. Maintain the existing workspace key and loopback HTTP checks.

Explicit deployment settings take precedence. With bundled Compose, the
control accepts host traffic through the loopback-published port and its
bridge gateway.

## Consequences

No database migration or backend restart is needed to change the preference.
The choice survives restart with the workspace data. Disabling stops further
MCP requests and leaves saved investigations available.
