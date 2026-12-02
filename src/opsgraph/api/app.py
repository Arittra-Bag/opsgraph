import asyncio
import json
import os
import secrets
import sqlite3
import time
from html import escape
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError, field_validator

from opsgraph import __version__
from opsgraph.api.dependencies import require_principal, require_workspace
from opsgraph.api.loopback import MCP_PATH, loopback_origin
from opsgraph.api.mcp_settings import (
    MCP_PREFERENCE,
    MCPIntegrationStatus,
    MCPPreference,
    mcp_is_enabled,
    mcp_settings_available,
)
from opsgraph.api.postgres_errors import PostgresHTTPError, postgres_error_response
from opsgraph.api.reference import ApiError, install_rest_reference
from opsgraph.audit import AuditChain, AuditIntegrityError, SQLiteAuditChain
from opsgraph.brokers import (
    ConnectorUnavailable,
    PsycopgReadOnlyExecutor,
    SelectOnlyValidator,
    SourceSchemaChanged,
    UnsafeDatabaseRole,
    UnsafeQuery,
)
from opsgraph.brokers.query import intersect_obligations
from opsgraph.domain import EvidenceBinding, Obligation, Principal
from opsgraph.domain.models import stable_hash
from opsgraph.persistence import WorkspaceRecord
from opsgraph.persistence.runs import RUN_SCHEMA_VERSION, timestamp
from opsgraph.policy import ActionRequest
from opsgraph.postgres_guidance import build_postgres_role_guide, intersect_policy_tables
from opsgraph.postgres_hosting import HOSTING_GUIDES, PostgresHosting
from opsgraph.readiness import source_readiness_basis
from opsgraph.runtime import get_runtime
from opsgraph.schema_service import SchemaParseError, SchemaSnapshot
from opsgraph.setup import SetupError, write_private_config
from opsgraph.skills import SkillDefinition, SkillValidationError
from opsgraph.source_connections import (
    ConnectionRequest,
    approved_references,
    connection_directory,
    connection_path,
    connection_revision,
    credential_fingerprint,
    portable_connection,
    prepare_connection,
    public_connections,
    resolve_connection,
)

runtime = get_runtime()
WEB = runtime.settings.web_root

app = FastAPI(
    title="OpsGraph REST API",
    version=__version__,
    description=(
        "Private single-operator workspace API. Protected operations require "
        "`X-OpsGraph-Key`. Use the interactive reference on loopback. "
        "The optional MCP interface publishes its own separate tool catalog."
    ),
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
app.add_exception_handler(PostgresHTTPError, postgres_error_response)
install_rest_reference(app)


@app.exception_handler(SetupError)
def private_configuration_error(_request: Request, _error: SetupError):
    return JSONResponse(
        status_code=503,
        content={"detail": "Private source configuration needs attention. Save it again."},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/postgres/connections")
def source_connections(_: Annotated[str, Depends(require_workspace)]):
    return {"connections": public_connections(runtime)}


@app.put("/api/postgres/connections")
async def save_source_connection(
    request: Request, principal: Annotated[Principal, Depends(require_principal)]
):
    """Save private connection details without connecting or returning credentials."""
    if request.url.scheme != "https" and not (
        request.url.hostname in {"127.0.0.1", "::1", "localhost"}
        and request.client is not None
        and request.client.host in {"127.0.0.1", "::1"}
    ):
        raise HTTPException(
            403, "Private connection setup requires HTTPS or a loopback connection."
        )
    if request.headers.get("origin") != str(request.base_url).rstrip("/") or (
        request.headers.get("sec-fetch-site") not in (None, "same-origin")
    ):
        raise HTTPException(403, "Save source connections from this application's origin.")
    authorize(principal, "core.source.manage", "source-connection")
    raw = await request.body()
    if len(raw) > 100_000:
        raise HTTPException(413, "Connection configuration is too large.")
    try:
        body = ConnectionRequest.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(
            422, "Invalid source configuration. Check the connection and CA."
        ) from None
    reference = body.secret_ref or f"OPSGRAPH_GUI_{secrets.token_hex(12).upper()}_DSN"
    if body.secret_ref and reference not in approved_references(runtime):
        raise HTTPException(422, "This connection reference is not approved by the deployment.")
    if body.secret_ref and (
        reference in runtime.settings.allowed_postgres_secret_refs
        or reference == runtime.settings.postgres_secret_ref
    ):
        raise HTTPException(
            422,
            "Environment connections are operator-managed. Save a new private connection instead.",
        )
    with runtime.provider_lock:
        with sqlite3.connect(runtime.settings.state_path) as db:
            runs_exist = db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'"
            ).fetchone()
            if (
                runs_exist
                and db.execute(
                    "SELECT 1 FROM runs WHERE workspace_id=? AND status IN "
                    "('queued','running','cancelling') LIMIT 1",
                    (principal.workspace_id,),
                ).fetchone()
            ):
                raise HTTPException(
                    409, "Finish or cancel active investigations before changing connections."
                )
        try:
            path = connection_path(runtime.settings, reference)
            pending = path.with_suffix(".pending.env")
            dsn = prepare_connection(
                body.dsn.get_secret_value(),
                ca_pem=body.ca_pem,
                directory=connection_directory(runtime.settings) / "certificates",
            )
            dsn = portable_connection(dsn, supplied_ca=bool(body.ca_pem))
            revision, binding_key = secrets.token_hex(16), secrets.token_hex(32)
            write_private_config(
                pending,
                {
                    "DSN": dsn,
                    "REVISION": revision,
                    "BINDING_KEY": binding_key,
                    "HOSTING_PROFILE": body.hosting_profile,
                },
            )
            records = []
            for record in runtime.store.list(workspace_id=principal.workspace_id):
                if (
                    record.value.get("record_type") == "source"
                    and record.value.get("secret_ref") == reference
                ):
                    records.append(
                        WorkspaceRecord(
                            principal.workspace_id,
                            record.record_id,
                            {
                                **record.value,
                                "status": "configured",
                                "connection_revision": revision,
                                "readiness": {
                                    "status": "pending",
                                    "reason": "Connection changed. Inspect and review again.",
                                },
                            },
                        )
                    )
            try:
                save_audited_source(
                    records=tuple(records),
                    workspace_id=principal.workspace_id,
                    actor=principal.subject,
                    action="core.source.manage",
                    resource=reference,
                    outcome="allowed",
                    details={
                        "reason": "connection_saved",
                        "revision": revision,
                        "connection_fingerprint": credential_fingerprint(dsn, binding_key),
                    },
                )
                os.replace(pending, path)
            finally:
                pending.unlink(missing_ok=True)
        except SetupError as error:
            detail = str(error).replace(" Type ? for connection instructions.", "")
            raise HTTPException(422, detail) from None
        except (OSError, ValueError):
            raise HTTPException(
                503, "Connection could not be saved in private backend storage."
            ) from None
    return {"secret_ref": reference, "revision": revision, "configured": True}


@app.middleware("http")
async def prevent_api_response_caching(request: Request, call_next):
    """Keep workspace data out of browser and intermediary response caches."""

    response = await call_next(request)
    if request.url.path.startswith("/api/") or request.url.path in {MCP_PATH, f"{MCP_PATH}/"}:
        response.headers["Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
    return response


if WEB.exists():
    app.mount("/assets", StaticFiles(directory=WEB), name="assets")

query_validator = SelectOnlyValidator()


class InvestigationRequest(BaseModel):
    question: str = Field(min_length=8, max_length=800)


class ConnectedInvestigationRequest(InvestigationRequest):
    source_id: str = Field(pattern=r"^[a-z][a-z0-9-]{1,63}$")
    skill_id: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9.-]{0,127}$")


class SchemaRequest(BaseModel):
    ddl: str = Field(min_length=8, max_length=500_000)


class QueryRequest(BaseModel):
    sql: str = Field(min_length=8, max_length=50_000)


class SourceRequest(BaseModel):
    id: str = Field(pattern=r"^[a-z][a-z0-9-]{1,63}$")
    name: str = Field(min_length=2, max_length=120)
    secret_ref: str = Field(pattern=r"^[A-Z][A-Z0-9_]{2,127}$")
    allowed_schemas: tuple[str, ...] = ("public",)
    allowed_tables: tuple[str, ...] = ()
    evidence_bindings: tuple[EvidenceBinding, ...] = ()
    allow_external_egress: bool = False
    hosting_profile: PostgresHosting = "self_hosted"

    @field_validator("allowed_schemas")
    @classmethod
    def validate_allowed_schemas(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        if not values or len(values) > 32:
            raise ValueError("allowed_schemas must contain 1-32 schema names")
        if any(
            not value
            or len(value) > 63
            or value != value.lower()
            or not value.replace("_", "a").isalnum()
            or not (value[0].isalpha() or value[0] == "_")
            for value in values
        ):
            raise ValueError("allowed schema names must be PostgreSQL identifiers")
        return tuple(dict.fromkeys(values))

    @field_validator("allowed_tables")
    @classmethod
    def validate_allowed_tables(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        if len(values) > 100:
            raise ValueError("allowed_tables may contain at most 100 tables")
        normalized = tuple(dict.fromkeys(values))
        for value in normalized:
            parts = value.split(".")
            if len(parts) != 2 or any(
                not part
                or len(part) > 63
                or part != part.lower()
                or not part.replace("_", "a").isalnum()
                or not (part[0].isalpha() or part[0] == "_")
                for part in parts
            ):
                raise ValueError("allowed tables must be schema-qualified PostgreSQL identifiers")
        return normalized

    @field_validator("evidence_bindings")
    @classmethod
    def unique_evidence_bindings(
        cls, values: tuple[EvidenceBinding, ...]
    ) -> tuple[EvidenceBinding, ...]:
        evidence_types = [binding.evidence_type for binding in values]
        if len(evidence_types) != len(set(evidence_types)):
            raise ValueError("each evidence type may be bound only once per source")
        return values


class SourceReadinessRequest(BaseModel):
    """An explicit, bounded approval to test one already-approved table."""

    table: str = Field(pattern=r"^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$")
    confirm_bounded_read: Literal[True]


class PostgresRoleGuideRequest(BaseModel):
    """An exact, policy-bounded scope for a DBA-reviewed role script."""

    role_name: str = Field(pattern=r"^[a-z_][a-z0-9_]{0,62}$")
    tables: tuple[str, ...] = Field(min_length=1, max_length=100)
    database: str | None = Field(
        default=None,
        pattern=r"^[a-z_][a-z0-9_]{0,62}$",
    )

    @field_validator("tables")
    @classmethod
    def validate_tables(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        normalized = tuple(dict.fromkeys(values))
        for value in normalized:
            parts = value.split(".")
            if len(parts) != 2 or any(
                not part
                or len(part) > 63
                or part != part.lower()
                or not part.replace("_", "a").isalnum()
                or not (part[0].isalpha() or part[0] == "_")
                for part in parts
            ):
                raise ValueError("tables must be schema-qualified lowercase PostgreSQL identifiers")
        return normalized


def authorize(principal: Principal, action: str, resource: str) -> Obligation:
    decision = runtime.policy.authorize(
        ActionRequest(
            principal=principal,
            action=action,
            workspace_id=principal.workspace_id,
            resource=resource,
        )
    )
    if not decision.allowed or decision.obligations is None:
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action=action,
            resource=resource,
            outcome="denied",
            details={"policy_id": decision.policy_id, "reason": decision.reason},
        )
        raise HTTPException(status_code=403, detail=decision.reason)
    return decision.obligations


def save_audited_source(*, records, expected=None, conflict_message="Source changed.", **entry):
    """Commit source metadata and its successful audit receipt together."""
    try:
        with runtime.audit.transaction() as connection:
            if expected is None:
                for record in records:
                    runtime.store.put_in_transaction(connection, record)
            elif not runtime.store.replace_if_unchanged_in_transaction(
                connection, expected, records
            ):
                raise HTTPException(409, conflict_message)
            runtime.audit.append_in_transaction(connection, **entry)
    except (AuditIntegrityError, OSError, sqlite3.Error):
        raise HTTPException(
            503, "The operation was not saved because local state or audit storage is unavailable."
        ) from None


@app.get("/", response_class=HTMLResponse)
def index():
    badge = ".".join(__version__.split(".")[:2])
    template = (WEB / "index.html").read_text(encoding="utf-8")
    return template.replace("<!-- product-version-badge -->", f"<em>{escape(badge)}</em>", 1)


@app.get("/api/postgres/hosting-guides")
def postgres_hosting_guides(principal: Annotated[Principal, Depends(require_principal)]):
    """Return documentation only. This never connects to a database or provider."""
    settings = runtime.settings
    reference = settings.postgres_secret_ref
    saved_connection = None
    if reference and reference in settings.allowed_postgres_secret_refs and os.getenv(reference):
        saved_connection = {
            "secret_ref": reference,
            "allowed_schemas": list(settings.postgres_allowed_schemas),
        }
    return {
        "default_profile": runtime.settings.postgres_hosting,
        "profiles": [guide.as_dict() for guide in HOSTING_GUIDES],
        "saved_connection": saved_connection,
    }


@app.post("/api/postgres/discover-tables")
def discover_connection_tables(
    principal: Annotated[Principal, Depends(require_principal)],
    secret_ref: str | None = None,
):
    scope = authorize(principal, "core.schema.inspect", "configured-connection")
    settings = runtime.settings
    reference = secret_ref or settings.postgres_secret_ref
    if not reference or reference not in approved_references(runtime):
        raise PostgresHTTPError("credential_missing", status_code=409)
    dsn = resolve_connection(runtime, reference)
    if not dsn:
        raise PostgresHTTPError("credential_missing", status_code=409)
    schemas = tuple(set(settings.postgres_allowed_schemas).intersection(scope.allowed_schemas))
    if not schemas or scope.timeout_ms < 100:
        raise PostgresHTTPError("scope_unavailable")
    try:
        tables, truncated = PsycopgReadOnlyExecutor(
            dsn, allow_insecure_remote=settings.allow_insecure_remote_postgres
        ).discover_tables(
            allowed_schemas=schemas,
            allowed_tables=scope.allowed_tables or None,
            timeout_ms=min(scope.timeout_ms, 5000),
        )
    except (ConnectorUnavailable, UnsafeDatabaseRole) as exc:
        code = "unsafe_role" if isinstance(exc, UnsafeDatabaseRole) else exc.diagnostic_code
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.schema.inspect",
            resource="configured-connection",
            outcome="rejected",
            details={"reason": code},
        )
        raise PostgresHTTPError(code) from None
    supported = []
    unsupported = 0
    for table in tables:
        if scope.allowed_tables and table not in scope.allowed_tables:
            continue
        try:
            SourceRequest.validate_allowed_tables((table,))
        except ValueError:
            unsupported += 1
            continue
        supported.append(table)
    runtime.audit.append(
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.schema.inspect",
        resource="configured-connection",
        outcome="allowed",
        details={"reason": "table_names_discovered", "table_count": len(supported)},
    )
    return {"tables": supported, "truncated": truncated, "unsupported_count": unsupported}


@app.get("/api/health")
def health():
    settings = runtime.settings
    with runtime.provider_lock:
        provider_health = runtime.provider.health()
        verification = runtime.provider_verification.public(runtime.provider_revision)
    return {
        # Liveness is independent of model readiness; provider test performs a real call.
        "ok": True,
        "investigation_ready": settings.mode == "connected"
        and settings.model_provider != "deterministic"
        and provider_health.status == "ready"
        and verification["status"] == "verified",
        "readiness_scope": "model_connection",
        "source_readiness_required": True,
        "model_verification": verification,
        "version": __version__,
        "mode": settings.mode,
        "model": settings.model_provider,
        "egress": settings.egress_enabled,
        "provider": provider_health.model_dump(mode="json"),
    }


_STATE_SCHEMA = {
    "run_schema_version": (("version", "INTEGER", 0, 1),),
    "runs": (
        ("workspace_id", "TEXT", 1, 1),
        ("id", "TEXT", 1, 2),
        ("request_id", "TEXT", 0, 0),
        ("status", "TEXT", 1, 0),
        ("value", "TEXT", 1, 0),
    ),
    "run_events": (
        ("workspace_id", "TEXT", 1, 1),
        ("run_id", "TEXT", 1, 2),
        ("sequence", "INTEGER", 1, 3),
        ("value", "TEXT", 1, 0),
    ),
    "workspace_records": (
        ("workspace_id", "TEXT", 1, 1),
        ("record_id", "TEXT", 1, 2),
        ("value_json", "TEXT", 1, 0),
        ("updated_at", "TEXT", 1, 0),
    ),
    "audit_entries": (
        ("sequence", "INTEGER", 0, 1),
        ("workspace_id", "TEXT", 1, 0),
        ("actor", "TEXT", 1, 0),
        ("action", "TEXT", 1, 0),
        ("resource", "TEXT", 1, 0),
        ("outcome", "TEXT", 1, 0),
        ("details_json", "TEXT", 1, 0),
        ("occurred_at", "TEXT", 1, 0),
        ("previous_hash", "TEXT", 1, 0),
        ("entry_hash", "TEXT", 1, 0),
    ),
}


def _unique_index_columns(db: sqlite3.Connection, table: str) -> set[tuple[str, ...]]:
    indexes = db.execute('SELECT name, "unique" FROM pragma_index_list(?)', (table,)).fetchall()
    return {
        tuple(
            row[0]
            for row in db.execute(
                "SELECT name FROM pragma_index_info(?) ORDER BY seqno", (index_name,)
            ).fetchall()
        )
        for index_name, unique in indexes
        if unique
    }


def _service_readiness(service) -> tuple[bool, dict[str, dict[str, str]]]:
    """Check local process state without reaching a source database or model."""

    components = {
        "state_database": {
            "status": "unavailable",
            "detail": "Local state integrity or write availability could not be verified.",
        },
        "run_schema": {
            "status": "unavailable",
            "detail": "Local state schema could not be verified.",
        },
        "audit_chain": {
            "status": "unavailable",
            "detail": "Local audit integrity could not be verified.",
        },
        "coordinator": service.coordinator.health(),
    }
    try:
        with service.store.connect() as db:
            db.execute("PRAGMA busy_timeout=500")
            quick_check = db.execute("PRAGMA quick_check(1)").fetchall()
            if quick_check != [("ok",)]:
                return False, components
            versions = db.execute(
                "SELECT version FROM run_schema_version ORDER BY version"
            ).fetchall()
            schemas = {
                table: tuple(
                    db.execute(
                        'SELECT name, type, "notnull", pk FROM pragma_table_info(?)',
                        (table,),
                    ).fetchall()
                )
                for table in _STATE_SCHEMA
            }
            schema_supported = (
                versions == [(RUN_SCHEMA_VERSION,)]
                and schemas == _STATE_SCHEMA
                and ("workspace_id", "request_id") in _unique_index_columns(db, "runs")
                and ("entry_hash",) in _unique_index_columns(db, "audit_entries")
            )
            components["run_schema"] = {
                "status": "ready" if schema_supported else "unsupported",
                "detail": (
                    "Local state schema is supported."
                    if schema_supported
                    else "Local state schema requires operator attention."
                ),
            }
            if schema_supported:
                verification = SQLiteAuditChain.verify_connection(db)
                audit_ready = verification is not None and verification.valid
                components["audit_chain"] = {
                    "status": "ready" if audit_ready else "corrupt",
                    "detail": (
                        "Local audit hash-chain verification passed."
                        if audit_ready
                        else "Local audit integrity requires operator attention."
                    ),
                }
            try:
                db.execute("BEGIN IMMEDIATE")
                db.execute("UPDATE run_schema_version SET version = version")
            finally:
                if db.in_transaction:
                    db.rollback()
            components["state_database"] = {
                "status": "ready",
                "detail": "Local state integrity and rollback-only write checks passed.",
            }
    except (OSError, sqlite3.DatabaseError):
        pass
    ready = all(component["status"] == "ready" for component in components.values())
    return ready, components


@app.get("/api/ready")
def ready():
    is_ready, components = _service_readiness(run_api)
    return JSONResponse(
        status_code=200 if is_ready else 503,
        content={"ready": is_ready, "version": __version__, "components": components},
    )


@app.get("/api/bootstrap")
def bootstrap():
    settings = runtime.settings
    return {
        "product": "OpsGraph",
        "mode": settings.mode,
        "trust": {
            "deployment": "self-hosted",
            "access": "read-only",
            "model": settings.model_provider,
            "sample_model_calls": 0,
            "real_execution_only": True,
            "egress": settings.egress_enabled,
            "policy": "strict-read-only@1",
        },
        "authentication": "Set X-OpsGraph-Key for protected API requests.",
        "limitations": [
            "Investigations require real PostgreSQL and a configured model. No sample fallback.",
            "Connected mode requires a separately provisioned read-only PostgreSQL role.",
        ],
    }


@app.get(
    "/api/integrations/mcp",
    operation_id="get_local_mcp_integration",
    response_model_exclude_defaults=True,
    responses={401: {"model": ApiError, "description": "Missing or invalid workspace key"}},
)
def local_mcp_integration(
    request: Request,
    _: Annotated[str, Depends(require_workspace)],
    include_controls: bool = False,
) -> MCPIntegrationStatus:
    """Return local MCP status and its canonical endpoint."""
    origin = loopback_origin(request)
    enabled = mcp_is_enabled(runtime, request)
    return MCPIntegrationStatus(
        enabled=enabled,
        url=f"{origin}{MCP_PATH}" if enabled and origin else None,
        can_manage=bool(include_controls and origin and mcp_settings_available(runtime, request)),
    )


@app.put("/api/integrations/mcp", status_code=204)
def set_local_mcp_integration(
    request: Request,
    preference: MCPPreference,
    workspace_id: Annotated[str, Depends(require_workspace)],
) -> None:
    """Set the dashboard-managed local MCP preference for this workspace."""
    origin = loopback_origin(request)
    if (
        not origin
        or request.headers.getlist("origin") != [origin]
        or request.headers.get("sec-fetch-site") not in (None, "same-origin")
    ):
        raise HTTPException(403, "Change MCP from this application's local dashboard.")
    if not mcp_settings_available(runtime, request):
        raise HTTPException(403, "MCP is managed by the backend configuration.")
    try:
        runtime.store.put(WorkspaceRecord(workspace_id, MCP_PREFERENCE, preference.model_dump()))
    except sqlite3.Error:
        raise HTTPException(503, "Could not save the local MCP preference.") from None


@app.get("/api/sources")
def sources(workspace_id: Annotated[str, Depends(require_workspace)]):
    saved = [record.value for record in runtime.store.list(workspace_id=workspace_id)]
    connected = [value for value in saved if value.get("record_type") == "source"]
    return connected


@app.get("/api/checks")
def check_history(
    principal: Annotated[Principal, Depends(require_principal)], source_id: str | None = None
):
    """Recorded results remain visible; history never refreshes readiness by itself."""
    resources = {"current-provider"}
    if source_id:
        authorize(principal, "core.schema.inspect", source_id)
        try:
            source = runtime.store.get(
                workspace_id=principal.workspace_id, record_id=f"source:{source_id}"
            ).value
        except KeyError:
            raise HTTPException(404, "Source not found.") from None
        resources = {source_id, source["secret_ref"]}
    runtime.audit.require_valid()
    labels = {
        "core.source.manage": "Connection saved",
        "core.schema.inspect": "Table inspection",
        "core.source.readiness": "Database readiness",
        "core.provider.test": "Model connection",
    }
    rows = []
    for entry in reversed(runtime.audit.entries):
        if (
            entry.workspace_id != principal.workspace_id
            or entry.resource not in resources
            or entry.action not in labels
            or (
                entry.action == "core.source.manage"
                and entry.details.get("reason") != "connection_saved"
            )
        ):
            continue
        rows.append(
            {
                "sequence": entry.sequence,
                "checked_at": entry.occurred_at,
                "check": labels[entry.action],
                "status": "passed" if entry.outcome == "allowed" else "failed",
            }
        )
        if len(rows) == 30:
            break
    return {"history": rows, "limit": 30, "readiness_refreshed": False}


@app.get("/api/workspace/events")
def workspace_events(
    request: Request, workspace_id: Annotated[str, Depends(require_workspace)], after: int = 0
):
    """Notify the authenticated browser of committed metadata; never probe a source."""

    async def events():
        revision = max(0, after)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not await request.is_disconnected():
            with sqlite3.connect(runtime.settings.state_path) as db:
                row = db.execute(
                    "SELECT COALESCE(MAX(sequence),0) FROM audit_entries WHERE workspace_id=?",
                    (workspace_id,),
                ).fetchone()
            current = int(row[0])
            if current != revision:
                revision = current
                payload = json.dumps({"revision": revision})
                yield f"id: {revision}\nevent: workspace_changed\ndata: {payload}\n\n"
            await asyncio.sleep(0.5)
        # Short-lived streams allow graceful terminal shutdown; the client reconnects.
        yield ": refresh\n\n"

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.get("/api/playbooks")
def playbooks(_: Annotated[str, Depends(require_workspace)]):
    skills = []
    for skill in runtime.skills.list_published():
        skills.append(
            {
                "id": skill.id,
                "name": skill.name,
                "version": skill.version,
                "tools": [binding.model_dump(mode="json") for binding in skill.tools],
                "purpose": skill.purpose,
                "required_evidence": list(skill.required_evidence),
                "egress": skill.egress,
                **({"workflow": skill.workflow.model_dump(mode="json")} if skill.workflow else {}),
            }
        )
    return skills


@app.get("/api/providers/current")
def provider_status(_: Annotated[str, Depends(require_workspace)]):
    with runtime.provider_lock:
        return {
            "health": runtime.provider.health().model_dump(mode="json"),
            "capabilities": runtime.provider.capabilities.model_dump(mode="json"),
            "verification": runtime.provider_verification.public(runtime.provider_revision),
        }


@app.get("/api/policies/current")
def current_policy(principal: Annotated[Principal, Depends(require_principal)]):
    """Expose the effective server policy, never an editable policy file."""

    obligations = authorize(principal, "core.query.read", "policy-inspection")
    return {
        "id": "strict-read-only@1",
        "default": "deny",
        "allowed_actions": [
            "core.source.manage",
            "core.source.readiness",
            "core.schema.inspect",
            "core.query.read",
            "core.investigation.connected",
            "core.provider.manage",
            "core.provider.test",
            "core.skill.manage",
        ],
        "obligations": obligations.model_dump(mode="json"),
        "rejected": ["DDL", "DML", "stacked SQL", "unbounded result sets"],
    }


@app.post("/api/postgres/role-guide")
def postgres_role_guide(
    body: PostgresRoleGuideRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    """Return a policy-bounded DBA script without connecting to PostgreSQL."""

    obligations = authorize(principal, "core.source.manage", "postgres-role-guide")
    permitted_tables = intersect_policy_tables(
        body.tables,
        allowed_schemas=obligations.allowed_schemas,
        allowed_tables=obligations.allowed_tables,
    )
    excluded_tables = tuple(table for table in body.tables if table not in permitted_tables)
    if not permitted_tables:
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.source.manage",
            resource="postgres-role-guide",
            outcome="rejected",
            details={
                "reason": "no_policy_overlap",
                "executed": False,
                "requested_table_count": len(body.tables),
            },
        )
        raise HTTPException(403, "Requested tables are outside the current deployment policy.")
    try:
        guide = build_postgres_role_guide(
            role_name=body.role_name,
            tables=permitted_tables,
            timeout_ms=obligations.timeout_ms,
            database=body.database,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    runtime.audit.append(
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.source.manage",
        resource="postgres-role-guide",
        outcome="allowed",
        details={
            "executed": False,
            "requested_table_count": len(body.tables),
            "granted_table_count": len(permitted_tables),
            "excluded_table_count": len(excluded_tables),
            "database_connect_included": body.database is not None,
            "statement_timeout_ms": obligations.timeout_ms,
        },
    )
    return {
        **guide.as_dict(),
        "requested_tables": body.tables,
        "excluded_tables": excluded_tables,
    }


@app.post("/api/sources")
def create_source(
    body: SourceRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    authorize(principal, "core.source.manage", body.id)
    allowed_refs = approved_references(runtime)
    if body.secret_ref not in allowed_refs:
        raise HTTPException(
            status_code=422,
            detail="secret reference is not approved by this deployment",
        )
    record = {
        "record_type": "source",
        "id": body.id,
        "workspace_id": principal.workspace_id,
        "name": body.name,
        "kind": "postgresql",
        "hosting_profile": body.hosting_profile,
        "secret_ref": body.secret_ref,
        "allowed_schemas": list(body.allowed_schemas),
        "allowed_tables": list(body.allowed_tables),
        "evidence_bindings": [
            binding.model_dump(mode="json") for binding in body.evidence_bindings
        ],
        "allow_external_egress": body.allow_external_egress,
        "status": "configured",
        "read_only": True,
    }
    revision = connection_revision(runtime, body.secret_ref)
    if revision:
        record["connection_revision"] = revision
    save_audited_source(
        records=(WorkspaceRecord(principal.workspace_id, f"source:{body.id}", record),),
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.source.manage",
        resource=body.id,
        outcome="allowed",
        details={
            "secret_ref": body.secret_ref,
            "allowed_schemas": list(body.allowed_schemas),
            "allowed_tables": list(body.allowed_tables),
            "evidence_bindings": [
                binding.model_dump(mode="json") for binding in body.evidence_bindings
            ],
            "allow_external_egress": body.allow_external_egress,
        },
    )
    return record


@app.post("/api/sources/{source_id}/inspect")
def inspect_source(
    source_id: str,
    principal: Annotated[Principal, Depends(require_principal)],
):
    policy_obligations = authorize(principal, "core.schema.inspect", source_id)
    try:
        stored = runtime.store.get(
            workspace_id=principal.workspace_id, record_id=f"source:{source_id}"
        ).value
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="source not found") from exc
    if stored.get("status") == "ready":
        stale = {**stored, "status": "stale"}
        if not runtime.store.put_if_unchanged(
            WorkspaceRecord(principal.workspace_id, f"source:{source_id}", stored),
            (WorkspaceRecord(principal.workspace_id, f"source:{source_id}", stale),),
        ):
            raise HTTPException(409, "Source configuration changed. Inspect again.")
        stored = stale
    allowed_tables = tuple(stored.get("allowed_tables", ()))
    if not allowed_tables:
        raise PostgresHTTPError("scope_unavailable")
    try:
        inspection_scope = intersect_obligations(
            policy_obligations,
            Obligation(
                allowed_schemas=tuple(stored["allowed_schemas"]),
                allowed_tables=allowed_tables,
            ),
        )
    except PermissionError as exc:
        raise HTTPException(
            403,
            "Source scope is outside current deployment policy. "
            "Review the backend schema allowlist and explicit tables.",
        ) from exc
    if set(inspection_scope.allowed_tables) != set(allowed_tables):
        raise HTTPException(
            403,
            "Some source tables are outside current deployment policy. "
            "Review the backend schema allowlist and explicit tables.",
        )
    secret_ref = str(stored["secret_ref"])
    approved_refs = approved_references(runtime)
    if secret_ref not in approved_refs:
        raise HTTPException(422, "Source credential reference is no longer approved.")
    dsn = resolve_connection(runtime, secret_ref)
    if not dsn:
        raise PostgresHTTPError("credential_missing", status_code=409)
    try:
        snapshot = PsycopgReadOnlyExecutor(
            dsn,
            allow_insecure_remote=runtime.settings.allow_insecure_remote_postgres,
        ).discover_snapshot(
            allowed_schemas=inspection_scope.allowed_schemas,
            allowed_tables=allowed_tables,
            timeout_ms=inspection_scope.timeout_ms,
        )
    except (ConnectorUnavailable, UnsafeDatabaseRole) as exc:
        diagnostic_code = (
            "unsafe_role" if isinstance(exc, UnsafeDatabaseRole) else exc.diagnostic_code
        )
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.schema.inspect",
            resource=source_id,
            outcome="rejected",
            details={"reason": diagnostic_code},
        )
        raise PostgresHTTPError(diagnostic_code) from None
    discovered = {f"{table.schema_name}.{table.table_name}" for table in snapshot.tables}
    missing_tables = set(allowed_tables).difference(discovered)
    if missing_tables:
        raise PostgresHTTPError("scope_unavailable")
    bindings = tuple(
        EvidenceBinding.model_validate(value) for value in stored.get("evidence_bindings", ())
    )
    binding_tables = {table for binding in bindings for table in binding.source_tables}
    missing_binding_tables = binding_tables.difference(discovered)
    if missing_binding_tables:
        raise HTTPException(
            status_code=422,
            detail=(
                "configured evidence binding table is absent from schema: "
                f"{sorted(missing_binding_tables)[0]}"
            ),
        )
    if allowed_tables and not binding_tables.issubset(set(allowed_tables)):
        outside_scope = binding_tables.difference(allowed_tables)
        raise HTTPException(
            status_code=422,
            detail=(
                "configured evidence binding table is outside source scope: "
                f"{sorted(outside_scope)[0]}"
            ),
        )
    scoped_snapshot = snapshot.scoped(allowed_tables)
    if authorize(principal, "core.schema.inspect", source_id) != policy_obligations:
        raise HTTPException(409, "Deployment policy changed during inspection. Inspect again.")
    updated = {
        **stored,
        "status": "ready",
        "schema_version": scoped_snapshot.fingerprint,
        "inspected_at": scoped_snapshot.model_dump(mode="json")["inspected_at"],
        "readiness": {
            "status": "pending",
            "reason": "Run the bounded readiness check after reviewing this inspection.",
        },
    }
    save_audited_source(
        expected=WorkspaceRecord(principal.workspace_id, f"source:{source_id}", stored),
        records=(
            WorkspaceRecord(principal.workspace_id, f"source:{source_id}", updated),
            WorkspaceRecord(
                principal.workspace_id,
                f"schema:{source_id}",
                {"record_type": "schema", **scoped_snapshot.model_dump(mode="json")},
            ),
        ),
        conflict_message="Source configuration changed during inspection. Inspect again.",
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.schema.inspect",
        resource=source_id,
        outcome="allowed",
        details={
            "schema_fingerprint": scoped_snapshot.fingerprint,
            "table_count": len(scoped_snapshot.tables),
            "readiness_status": "pending",
        },
    )

    return scoped_snapshot.inspection_payload(status="ready")


def _readiness_failure_code(error: ConnectorUnavailable | UnsafeDatabaseRole | UnsafeQuery) -> str:
    if isinstance(error, UnsafeDatabaseRole):
        return "unsafe_role"
    if isinstance(error, UnsafeQuery):
        return "scope_unavailable"
    return error.diagnostic_code


@app.post("/api/sources/{source_id}/readiness")
def check_source_readiness(
    source_id: str,
    body: SourceReadinessRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    """Read at most one constant from one approved table and retain no source value."""

    policy_obligations = authorize(principal, "core.source.readiness", source_id)
    try:
        stored_record = runtime.store.get(
            workspace_id=principal.workspace_id, record_id=f"source:{source_id}"
        )
        stored = stored_record.value
        snapshot_record = runtime.store.get(
            workspace_id=principal.workspace_id, record_id=f"schema:{source_id}"
        ).value
    except KeyError as exc:
        raise HTTPException(404, "Inspect this source before running its readiness check.") from exc
    if stored.get("status") != "ready":
        raise HTTPException(409, "Inspect and review this source before running readiness.")
    allowed_tables = tuple(stored.get("allowed_tables", ()))
    if body.table not in allowed_tables:
        raise HTTPException(422, "Readiness table must be in this source's explicit table scope.")
    snapshot = SchemaSnapshot.model_validate(
        {key: value for key, value in snapshot_record.items() if key != "record_type"}
    )
    discovered = {f"{table.schema_name}.{table.table_name}" for table in snapshot.tables}
    if body.table not in discovered or snapshot.fingerprint != stored.get("schema_version"):
        raise HTTPException(409, "Saved inspection is stale. Inspect and review the source again.")
    try:
        obligations = intersect_obligations(
            policy_obligations,
            Obligation(
                max_rows=1,
                timeout_ms=min(1_000, policy_obligations.timeout_ms),
                allowed_schemas=tuple(stored["allowed_schemas"]),
                allowed_tables=(body.table,),
            ),
        )
    except PermissionError as exc:
        raise HTTPException(403, "Source scope is outside the current deployment policy.") from exc
    approved_refs = approved_references(runtime)
    secret_ref = str(stored["secret_ref"])
    if secret_ref not in approved_refs:
        raise HTTPException(422, "Source credential reference is no longer approved.")
    sql = f"SELECT 1 AS opsgraph_readiness FROM {body.table} LIMIT 1"  # noqa: S608
    try:
        try:
            dsn = resolve_connection(runtime, secret_ref)
        except SetupError:
            raise ConnectorUnavailable(
                "Private source connection needs attention.", diagnostic_code="credential_missing"
            ) from None
        if not dsn:
            raise ConnectorUnavailable(
                "Source connection is missing.", diagnostic_code="credential_missing"
            )
        plan = query_validator.validate(
            workspace_id=principal.workspace_id,
            sql=sql,
            obligations=obligations,
        )
        executor = PsycopgReadOnlyExecutor(
            dsn,
            allow_insecure_remote=runtime.settings.allow_insecure_remote_postgres,
            allowed_schemas=tuple(stored["allowed_schemas"]),
            allowed_tables=(body.table,),
            expected_schema_fingerprint=snapshot.scoped((body.table,)).fingerprint,
        )
        executor.execute_readonly(plan.sql, timeout_ms=obligations.timeout_ms)
    except SourceSchemaChanged as exc:
        stale = {
            **stored,
            "status": "stale",
            "readiness": {
                "status": "stale",
                "reason": "Source schema changed. Inspect and review the source again.",
            },
        }
        runtime.store.put_if_unchanged(
            stored_record,
            (WorkspaceRecord(principal.workspace_id, f"source:{source_id}", stale),),
        )
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.source.readiness",
            resource=source_id,
            outcome="rejected",
            details={"table": body.table, "reason": "source_schema_changed"},
        )
        raise HTTPException(409, str(exc)) from exc
    except (ConnectorUnavailable, UnsafeDatabaseRole, UnsafeQuery) as exc:
        diagnostic_code = _readiness_failure_code(exc)
        failed = {
            **stored,
            "readiness": {
                "status": "failed",
                "checked_at": timestamp(),
                "table": body.table,
                "reason": diagnostic_code,
                "source_values_returned": 0,
            },
        }
        save_audited_source(
            expected=stored_record,
            records=(WorkspaceRecord(principal.workspace_id, f"source:{source_id}", failed),),
            conflict_message="Source configuration changed during the check. Review it again.",
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.source.readiness",
            resource=source_id,
            outcome="rejected",
            details={"table": body.table, "reason": diagnostic_code},
        )
        raise PostgresHTTPError(
            diagnostic_code, status_code=409 if diagnostic_code == "credential_missing" else 422
        ) from None
    current_policy = authorize(principal, "core.source.readiness", source_id)
    if current_policy != policy_obligations:
        raise HTTPException(409, "Deployment policy changed during readiness. Run it again.")
    checked_at = timestamp()
    readiness = {
        "status": "ready",
        "checked_at": checked_at,
        "table": body.table,
        "source_values_returned": 0,
        "source_revision": source_readiness_basis(stored),
        "policy_revision": stable_hash(policy_obligations.model_dump(mode="json")),
    }
    updated = {**stored, "readiness": readiness}
    save_audited_source(
        expected=stored_record,
        records=(WorkspaceRecord(principal.workspace_id, f"source:{source_id}", updated),),
        conflict_message="Source configuration changed during readiness. Run it again.",
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.source.readiness",
        resource=source_id,
        outcome="allowed",
        details={
            "table": body.table,
            "source_values_returned": 0,
            "timeout_ms": obligations.timeout_ms,
            "max_rows": obligations.max_rows,
            "previous_source_revision": stable_hash(stored),
            "source_access_revision": source_readiness_basis(stored),
        },
    )

    return readiness


@app.get("/api/sources/{source_id}/schema")
def source_schema(source_id: str, principal: Annotated[Principal, Depends(require_principal)]):
    """Read the last saved inspection, never claim that cached metadata is live."""
    policy_obligations = authorize(principal, "core.schema.inspect", source_id)
    try:
        source = runtime.store.get(
            workspace_id=principal.workspace_id, record_id=f"source:{source_id}"
        ).value
        record = runtime.store.get(
            workspace_id=principal.workspace_id, record_id=f"schema:{source_id}"
        ).value
    except KeyError as exc:
        raise HTTPException(
            404, "No saved schema inspection. Save and inspect this source."
        ) from exc
    snapshot = SchemaSnapshot.model_validate(record)
    # A reconfigured source must not expose columns from its previous wider scope.
    tables = tuple(source.get("allowed_tables", ()))
    if tables:
        try:
            tables = intersect_obligations(
                policy_obligations,
                Obligation(
                    allowed_schemas=tuple(source["allowed_schemas"]),
                    allowed_tables=tables,
                ),
            ).allowed_tables
        except PermissionError:
            tables = ()
    snapshot = snapshot.scoped(tables)
    status = source.get("status", "configured")
    if set(tables) != set(source.get("allowed_tables", ())):
        status = "stale"
    return snapshot.inspection_payload(status=status)


@app.get("/api/skills")
def skills(_: Annotated[str, Depends(require_workspace)]):
    return playbooks(_)


@app.get("/api/skills/authoring")
def skill_authoring(principal: Annotated[Principal, Depends(require_principal)]):
    """A valid starting definition, bounded by this operator's current policy."""
    authorize(principal, "core.skill.manage", "workflow-authoring")
    ceiling = authorize(principal, "core.query.read", "workflow-authoring")
    template = SkillDefinition.model_validate(
        {
            "id": "custom-readonly-workflow",
            "version": "1.0.0",
            "name": "My read-only workflow",
            "purpose": "Answer the user's question from narrowly scoped database observations.",
            "tools": [
                {
                    "tool": name,
                    **(
                        {
                            "settings": {
                                "max_rows": min(25, ceiling.max_rows),
                                "timeout_ms": min(1000, ceiling.timeout_ms),
                                "allowed_schemas": list(ceiling.allowed_schemas),
                            }
                        }
                        if name == "core.sql.select"
                        else {}
                    ),
                }
                for name, tool in runtime.tools.tools.items()
                if tool.native or name == "core.sql.select"
            ],
            "workflow": {"version": 1, "max_queries": 1, "follow_up_queries": False},
        }
    )
    runtime.skills.validate(template)
    return {
        "template": template.model_dump(mode="json", exclude_none=True),
        "schema": SkillDefinition.model_json_schema(),
        "steps": ["Review scope", "Plan", "Read approved tables", "Report with references"],
        "policy_editable": False,
    }


@app.post("/api/skills/drafts")
def save_skill(
    body: SkillDefinition,
    principal: Annotated[Principal, Depends(require_principal)],
):
    authorize(principal, "core.skill.manage", body.id)
    with runtime.skill_lock:
        try:
            runtime.skills.validate(body)
            if body.version in runtime.skills.versions(body.id):
                raise SkillValidationError("a published skill version is immutable")
        except SkillValidationError as exc:
            runtime.audit.append(
                workspace_id=principal.workspace_id,
                actor=principal.subject,
                action="core.skill.manage",
                resource=body.id,
                outcome="rejected",
                details={"operation": "save_draft", "reason": "validation_failed"},
            )
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        record = WorkspaceRecord(
            principal.workspace_id,
            f"skill-draft:{body.id}",
            {"record_type": "skill_draft", "definition": body.model_dump(mode="json")},
        )
        try:
            with runtime.audit.transaction() as connection:
                runtime.store.put_in_transaction(connection, record)
                runtime.audit.append_in_transaction(
                    connection,
                    workspace_id=principal.workspace_id,
                    actor=principal.subject,
                    action="core.skill.manage",
                    resource=body.id,
                    outcome="allowed",
                    details={"operation": "save_draft", "version": body.version},
                )
        except (AuditIntegrityError, OSError, sqlite3.Error):
            raise HTTPException(
                503,
                "The draft was not saved because local state or audit storage is unavailable.",
            ) from None
        skill = runtime.skills.save_draft(body)
        return skill.model_dump(mode="json")


@app.post("/api/skills/{skill_id}/publish")
def publish_skill(
    skill_id: str,
    principal: Annotated[Principal, Depends(require_principal)],
):
    authorize(principal, "core.skill.manage", skill_id)
    with runtime.skill_lock:
        try:
            skill = runtime.skills.get_draft(skill_id)
            runtime.skills.validate(skill)
            if skill.version in runtime.skills.versions(skill.id):
                raise SkillValidationError("skill version is already published")
            draft_record_id = f"skill-draft:{skill.id}"
            stored_draft = runtime.store.get(
                workspace_id=principal.workspace_id,
                record_id=draft_record_id,
            )
            if stored_draft.value.get("definition") != skill.model_dump(mode="json"):
                raise SkillValidationError("saved skill draft changed; reload it before publishing")
        except (OSError, sqlite3.Error):
            raise HTTPException(
                503, "The skill draft could not be read because local state storage is unavailable."
            ) from None
        except (KeyError, SkillValidationError) as exc:
            runtime.audit.append(
                workspace_id=principal.workspace_id,
                actor=principal.subject,
                action="core.skill.manage",
                resource=skill_id,
                outcome="rejected",
                details={"operation": "publish", "reason": "validation_failed"},
            )
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        published_record = WorkspaceRecord(
            principal.workspace_id,
            f"skill-published:{skill.id}:{skill.version}",
            {"record_type": "skill_published", "definition": skill.model_dump(mode="json")},
        )
        current_record = WorkspaceRecord(
            principal.workspace_id,
            f"skill-current:{skill.id}",
            {
                "record_type": "skill_current",
                "skill_id": skill.id,
                "version": skill.version,
                "published_record_id": published_record.record_id,
            },
        )
        try:
            with runtime.audit.transaction() as connection:
                committed = runtime.store.replace_if_unchanged_in_transaction(
                    connection,
                    stored_draft,
                    (published_record, current_record),
                    delete_record_ids=(draft_record_id,),
                )
                if committed:
                    runtime.audit.append_in_transaction(
                        connection,
                        workspace_id=principal.workspace_id,
                        actor=principal.subject,
                        action="core.skill.manage",
                        resource=skill.id,
                        outcome="allowed",
                        details={"operation": "publish", "version": skill.version},
                    )
        except (AuditIntegrityError, OSError, sqlite3.Error):
            raise HTTPException(
                503,
                "The skill was not published because local state or audit storage is unavailable.",
            ) from None
        if not committed:
            raise HTTPException(409, "The skill draft changed while it was being published.")
        published = runtime.skills.publish(skill_id)
        return published.model_dump(mode="json")


@app.post("/api/investigations/sample")
def investigate(
    body: InvestigationRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    raise HTTPException(
        status_code=410,
        detail="Sample investigations have been retired. Configure a real source and model.",
    )


@app.post("/api/investigations")
def investigate_connected(
    body: ConnectedInvestigationRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    run = run_api.submit(RunRequest(**body.model_dump()), principal)
    while run["status"] not in TERMINAL:
        time.sleep(0.1)
        run = run_api.get(principal.workspace_id, run["id"])
    if run["status"] != "completed":
        code = (run["error"] or {}).get("http_status", 422)
        raise HTTPException(code, run["error"]["message"] if run["error"] else run["status"])
    return {
        key: run[key]
        for key in ("id", "source_id", "question", "skill_id", "plan", "evidence", "answer")
    }


@app.post("/api/schema/inspect")
def inspect_schema(
    body: SchemaRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    authorize(principal, "core.schema.inspect", "uploaded-schema")
    try:
        snapshot = runtime.schema_parser.inspect(body.ddl)
    except SchemaParseError as exc:
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.schema.inspect",
            resource="uploaded-schema",
            outcome="rejected",
            details={"reason": str(exc)},
        )
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    runtime.audit.append(
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.schema.inspect",
        resource=snapshot.fingerprint,
        outcome="allowed",
        details={"tables": len(snapshot.tables)},
    )
    return snapshot.model_dump(mode="json")


@app.post("/api/query/validate")
def validate_query(
    body: QueryRequest,
    principal: Annotated[Principal, Depends(require_principal)],
):
    obligations = authorize(principal, "core.query.validate", "query-preview")
    try:
        plan = query_validator.validate(
            workspace_id=principal.workspace_id,
            sql=body.sql,
            obligations=obligations,
        )
    except UnsafeQuery as exc:
        runtime.audit.append(
            workspace_id=principal.workspace_id,
            actor=principal.subject,
            action="core.query.validate",
            resource="query-preview",
            outcome="rejected",
            details={"reason": str(exc)},
        )
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    runtime.audit.append(
        workspace_id=principal.workspace_id,
        actor=principal.subject,
        action="core.query.validate",
        resource=plan.fingerprint,
        outcome="allowed",
        details={"tables": list(plan.referenced_tables)},
    )
    return {
        "allowed": True,
        "fingerprint": plan.fingerprint,
        "normalized_sql": plan.normalized_sql,
        "referenced_tables": plan.referenced_tables,
        "obligations": plan.obligations.model_dump(mode="json"),
        "executed": False,
    }


@app.get("/api/audit")
def audit(workspace_id: Annotated[str, Depends(require_workspace)]):
    entries = tuple(entry for entry in runtime.audit.entries if entry.workspace_id == workspace_id)
    # A filtered view cannot preserve a global sequence when more workspaces are added.
    verification = (
        AuditChain.verify(entries) if len(entries) == len(runtime.audit.entries) else None
    )
    return {
        "verification": verification.model_dump(mode="json")
        if verification
        else {
            "valid": None,
            "checked_entries": len(entries),
            "reason": "indeterminate workspace-filtered view; verify the exported global chain",
        },
        "events": [entry.model_dump(mode="json") for entry in entries],
    }


from opsgraph.api.runs import RunAPI, RunRequest  # noqa: E402
from opsgraph.persistence.runs import TERMINAL  # noqa: E402

run_api = RunAPI(runtime, authorize)
app.include_router(run_api.router)
app.router.lifespan_context = run_api.lifespan

from opsgraph.api.provider_settings import router_for  # noqa: E402

app.include_router(router_for(runtime, run_api))

from opsgraph.api.work_outcomes import router_for as work_outcome_router_for  # noqa: E402

app.include_router(work_outcome_router_for(runtime, authorize))

if runtime.settings.mcp_enabled is not False:
    from opsgraph.api.mcp_server import install_mcp

    install_mcp(app, run_api)
