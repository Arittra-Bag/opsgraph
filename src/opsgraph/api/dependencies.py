import secrets
from typing import Annotated

from fastapi import Depends, HTTPException, Security
from fastapi.security import APIKeyHeader

from opsgraph.config import Settings, get_settings
from opsgraph.domain import Principal

WORKSPACE_KEY_HEADER = "X-OpsGraph-Key"
workspace_key = APIKeyHeader(
    name=WORKSPACE_KEY_HEADER,
    scheme_name="OpsGraphWorkspaceKey",
    description="Private local workspace key. Enter the value only.",
    auto_error=False,
)


def authenticate_workspace(settings: Settings, key: str | None) -> str:
    """Authenticate the one trusted operator for this private workspace."""

    try:
        valid = bool(key) and secrets.compare_digest(
            key.encode("utf-8"), settings.api_key.encode("utf-8")
        )
    except UnicodeError:
        valid = False
    if not valid:
        raise HTTPException(status_code=401, detail="Valid workspace API key required")
    return settings.workspace_id


def require_workspace(
    settings: Annotated[Settings, Depends(get_settings)],
    x_opsgraph_key: Annotated[str | None, Security(workspace_key)] = None,
) -> str:
    return authenticate_workspace(settings, x_opsgraph_key)


def workspace_principal(workspace_id: str) -> Principal:
    return Principal(
        subject="local-operator",
        workspace_id=workspace_id,
        roles=frozenset({"analyst"}),
    )


def require_principal(
    workspace_id: Annotated[str, Depends(require_workspace)],
) -> Principal:
    return workspace_principal(workspace_id)
