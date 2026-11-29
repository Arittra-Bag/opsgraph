"""Validate the local authority without trusting forwarded headers."""

import re

from pydantic import BaseModel
from starlette.requests import HTTPConnection

MCP_PATH = "/mcp"
_HOST = re.compile(r"127\.0\.0\.1(?::([1-9]\d{0,4}))?", re.ASCII)


class MCPIntegrationStatus(BaseModel):
    enabled: bool
    url: str | None


def loopback_origin(connection: HTTPConnection) -> str | None:
    hosts = connection.headers.getlist("host")
    scheme = connection.scope["scheme"]
    if scheme != "http" or len(hosts) != 1:
        return None
    match = _HOST.fullmatch(hosts[0])
    if not match or (match[1] is not None and int(match[1]) > 65535):
        return None
    return f"{scheme}://{hosts[0]}"
