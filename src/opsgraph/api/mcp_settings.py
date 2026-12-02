"""Dashboard-managed MCP preference for local OpsGraph deployments."""

import sqlite3
from ipaddress import IPv4Address
from pathlib import Path
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, StrictBool
from starlette.requests import HTTPConnection

if TYPE_CHECKING:
    from opsgraph.runtime import Runtime

MCP_PREFERENCE = "integration:mcp"


class MCPIntegrationStatus(BaseModel):
    enabled: bool
    url: str | None
    can_manage: bool = False


class MCPPreference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool


def docker_bridge_gateway() -> str | None:
    try:
        for line in Path("/proc/net/route").read_text(encoding="ascii").splitlines()[1:]:
            _, destination, gateway, flags, *_ = line.split()
            if destination == "00000000" and int(flags, 16) & 2:
                return str(IPv4Address(bytes.fromhex(gateway)[::-1]))
    except (OSError, ValueError):
        return None
    return None


def mcp_settings_available(runtime: "Runtime", request: HTTPConnection) -> bool:
    peer = request.client
    if runtime.settings.mcp_enabled is not None or peer is None:
        return False
    server = request.scope.get("server")
    if peer.host == "127.0.0.1" and server and server[0] == "127.0.0.1":
        return True
    # Published loopback traffic arrives via the bridge gateway. Other peers are denied.
    return runtime.settings.mcp_docker_loopback and peer.host == docker_bridge_gateway()


def mcp_is_enabled(runtime: "Runtime", request: HTTPConnection) -> bool:
    override = runtime.settings.mcp_enabled
    if override is not None:
        return override
    if not mcp_settings_available(runtime, request):
        return False
    try:
        record = runtime.store.get(
            workspace_id=runtime.settings.workspace_id, record_id=MCP_PREFERENCE
        )
        return MCPPreference.model_validate(record.value).enabled
    except KeyError:
        return False
    except (sqlite3.Error, ValueError):
        raise HTTPException(503, "Could not read the local MCP preference.") from None
