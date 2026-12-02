"""Local Streamable HTTP adapter for the explicitly allowed OpsGraph workflows."""

import json
import sqlite3
from contextlib import asynccontextmanager
from functools import wraps
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.dependencies import get_http_request
from fastmcp.server.middleware import Middleware
from mcp.shared.version import SUPPORTED_PROTOCOL_VERSIONS
from mcp.types import (
    ClientNotification,
    ClientRequest,
    JSONRPCMessage,
    JSONRPCNotification,
    JSONRPCRequest,
)
from pydantic import BaseModel, ConfigDict, Field, StrictStr, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import ASGIApp, Receive, Scope, Send

from opsgraph import __version__
from opsgraph.api.dependencies import (
    WORKSPACE_KEY_HEADER,
    authenticate_workspace,
    workspace_principal,
)
from opsgraph.api.loopback import MCP_PATH, loopback_origin
from opsgraph.api.mcp_settings import mcp_is_enabled
from opsgraph.api.runs import RunAPI, RunRequest, RunStatus
from opsgraph.audit import AuditIntegrityError
from opsgraph.brokers.query import intersect_obligations
from opsgraph.domain import Obligation, Principal
from opsgraph.missed_work.contracts import WorkOutcomeRequest
from opsgraph.orchestration.coordinator import RunBlocked
from opsgraph.persistence.runs import TERMINAL
from opsgraph.reports import ReportOptions, ReportResult, ReportTooLarge, build_incident_report
from opsgraph.runtime import Runtime
from opsgraph.setup import SetupError

_READ = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}
_SUBMIT = {
    "readOnlyHint": False,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": True,
}
_HISTORICAL = "Saved snapshots do not establish current source state or the truth of conclusions."
_MAX_MESSAGE_BYTES = 16_384
_RECHECK = (
    "Reuses the reviewed rule version, source, tenant and acceptance window; "
    "late or backdated source records may change which requests match that window."
)
_ERRORS = {
    403: "Policy denied the request. Review the approved scope and model egress settings.",
    404: "No matching saved item in this workspace.",
    409: "Request conflicts with saved state or an existing request ID.",
    422: "Invalid request. Check tool inputs and the published playbook.",
    429: "Investigation queue is full. Retry with the same request ID.",
    503: "Local state is unavailable. Check the running workspace.",
}
SourceId = Annotated[StrictStr, Field(pattern=r"^[a-z][a-z0-9-]{1,63}$")]
SkillId = Annotated[StrictStr, Field(pattern=r"^[a-z][a-z0-9.-]{0,127}$")]
RunId = Annotated[StrictStr, Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")]
RequestId = Annotated[StrictStr, Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")]


class Inputs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ChooseSource(Inputs):
    source_id: SourceId


class ChooseRun(Inputs):
    run_id: RunId


class StartInvestigation(ChooseSource):
    request_id: RequestId
    question: Annotated[StrictStr, Field(min_length=1, max_length=800, pattern=r"\S")]
    skill_id: SkillId = "generic-readonly"


class StartAudit(ChooseSource):
    request_id: RequestId
    scope: WorkOutcomeRequest


class RecheckAudit(ChooseRun):
    request_id: RequestId
    as_of: Annotated[StrictStr, Field(min_length=16, max_length=64)]


class SavedReport(ChooseRun):
    options: ReportOptions = Field(default_factory=ReportOptions)


class SourceInfo(BaseModel):
    id: str
    name: str
    allowed_tables: tuple[str, ...]
    max_rows: int
    timeout_ms: int


class Sources(BaseModel):
    sources: list[SourceInfo]
    limit: int = 50
    limitations: tuple[str, ...] = (
        "Only currently configured, inspected and readiness-approved sources are shown. "
        "Discovery performs no live source check.",
    )


class PlaybookInfo(BaseModel):
    id: str
    name: str
    version: str
    max_queries: int
    egress: Literal["forbidden", "allowlisted"]
    required_evidence: tuple[str, ...]


class Playbooks(BaseModel):
    playbooks: list[PlaybookInfo]
    limit: int = 50


class ExportRule(BaseModel):
    id: str
    version: int
    source_id: str


class ExportRules(BaseModel):
    rules: list[ExportRule]
    limit: int = 50
    limitations: tuple[str, ...] = (
        "The saved review records the operator's definitions. It does not verify business truth.",
    )


class SavedRun(BaseModel):
    run_id: str
    status: RunStatus
    limitations: tuple[str, ...]


class Capture(BaseModel):
    evidence_hash: str
    row_count: int
    truncated: bool


class AuditSummary(BaseModel):
    population: int
    affected_customers: int
    overdue_unresolved: int
    ready: int
    cancelled: int
    terminal_failure: int
    pending_within_deadline: int
    unknown: int
    calculation_hash: str


class RunSummary(SavedRun):
    summary: str
    captures: list[Capture]
    partial_evidence: bool
    error_code: str | None
    audit: AuditSummary | None = None


def _principal() -> Principal:
    return get_http_request().state.opsgraph_principal


class _WorkspaceTools:
    def __init__(self, run_api: RunAPI):
        self.run_api = run_api

    def _get_saved(self, actor: Principal, run_id: str, *, include_scope: bool = False) -> dict:
        run = self.run_api.get(actor.workspace_id, run_id)
        source_id = run["source_id"]
        self.run_api.authorize(actor, "core.investigation.connected", source_id)
        obligation = self.run_api.authorize(actor, "core.query.read", source_id)
        all_tables = {
            str(table) for item in run["evidence"] for table in item.get("referenced_tables", ())
        }
        if include_scope:
            recorded_limits = (run.get("configuration") or {}).get("limits") or {}
            all_tables.update(recorded_limits.get("allowed_tables") or ())
        if not all_tables and not run["evidence"]:
            return run
        try:
            source = self.run_api.runtime.store.get(
                workspace_id=actor.workspace_id, record_id=f"source:{source_id}"
            ).value
            current = intersect_obligations(
                obligation,
                Obligation(
                    allowed_tables=tuple(source["allowed_tables"]),
                    allowed_schemas=tuple(source["allowed_schemas"]),
                ),
            )
        except (KeyError, PermissionError):
            raise HTTPException(403) from None
        if not all(
            item.get("referenced_tables") for item in run["evidence"]
        ) or not all_tables.issubset(current.allowed_tables):
            raise HTTPException(403)
        return run

    def _submit(
        self,
        actor: Principal,
        request: RunRequest,
        *,
        limitation: str,
    ) -> SavedRun:
        # Every MCP write uses a tool-scoped idempotency key in the durable run store.
        run = self.run_api.submit(request, actor, preflight=True)
        return SavedRun(run_id=run["id"], status=run["status"], limitations=(limitation,))

    def list_sources(self) -> Sources:
        """List up to 50 source IDs in this workspace with current saved readiness and scope."""
        actor = _principal()
        result = []
        for record in self.run_api.runtime.store.list(workspace_id=actor.workspace_id):
            if record.value.get("record_type") != "source":
                continue
            try:
                access = self.run_api.admit_source(actor, record.value["id"])
            except RunBlocked:
                continue
            result.append(
                SourceInfo(
                    id=access.source["id"],
                    name=access.source["name"],
                    allowed_tables=access.obligations.allowed_tables,
                    max_rows=access.obligations.max_rows,
                    timeout_ms=access.obligations.timeout_ms,
                )
            )
            if len(result) == 50:
                break
        return Sources(sources=result)

    def list_playbooks(self) -> Playbooks:
        """List up to 50 active published playbooks with an enabled read-only query tool."""
        self.run_api.authorize(_principal(), "core.investigation.connected", "published-playbooks")
        with self.run_api.runtime.skill_lock:
            published = self.run_api.runtime.skills.list_published()
        result = [
            PlaybookInfo(
                id=skill.id,
                name=skill.name,
                version=skill.version,
                max_queries=skill.workflow.max_queries if skill.workflow else 3,
                egress=skill.egress,
                required_evidence=skill.required_evidence,
            )
            for skill in published
            if any(binding.tool == "core.sql.select" and binding.enabled for binding in skill.tools)
        ]
        return Playbooks(playbooks=result[:50])

    def start_investigation(self, request: StartInvestigation) -> SavedRun:
        """Save a bounded investigation. May call the configured model under existing egress
        rules and read approved PostgreSQL tables. Reuse request_id on transport retry."""
        return self._submit(
            _principal(),
            RunRequest(
                source_id=request.source_id,
                skill_id=request.skill_id,
                question=request.question,
                request_id=f"mcp-investigation:{request.request_id}",
            ),
            limitation="The configured model may be used. Review saved evidence for any claims.",
        )

    def get_run_summary(self, request: ChooseRun) -> RunSummary:
        """Read saved status, aggregate audit counts and original evidence references without
        source rows, SQL, model prose or provider diagnostics."""
        run = self._get_saved(_principal(), request.run_id)
        evidence = [
            Capture(
                evidence_hash=item["evidence_hash"],
                row_count=len(item.get("rows", ())),
                truncated=bool(item.get("truncated")),
            )
            for item in run["evidence"]
        ]
        calculation = (run.get("answer") or {}).get("work_outcome")
        audit = None
        if calculation:
            facts = calculation["facts"]
            audit = AuditSummary(
                **facts["counts"],
                population=facts["population"],
                affected_customers=facts["affected_customers"],
                calculation_hash=calculation["calculation_hash"],
            )
        status = run["status"]
        return RunSummary(
            run_id=run["id"],
            status=status,
            summary=f"Saved run is {status}; {len(evidence)} evidence captures retained.",
            captures=evidence,
            partial_evidence=run.get("partial_evidence", False),
            error_code=(run.get("error") or {}).get("code"),
            audit=audit,
            limitations=(_HISTORICAL,),
        )

    def list_export_rules(self, request: ChooseSource) -> ExportRules:
        """List up to 50 currently usable reviewed export rule versions for the selected source."""
        actor = _principal()
        source_id = request.source_id
        access = self.run_api.admit_source(actor, source_id)
        self.run_api.authorize(actor, "core.source.manage", source_id)
        result = []
        for record in self.run_api.runtime.store.list(workspace_id=actor.workspace_id):
            if record.value.get("record_type") != "work_outcome_contract":
                continue
            definition = record.value["definition"]
            if definition["source_id"] != source_id:
                continue
            try:
                contract = self.run_api.reviewed_contract(
                    actor.workspace_id,
                    access.source,
                    access.snapshot.scoped(access.obligations.allowed_tables),
                    access.obligations,
                    definition["id"],
                    definition["version"],
                )
            except RunBlocked:
                continue
            result.append(ExportRule(id=contract.id, version=contract.version, source_id=source_id))
            if len(result) == 50:
                break
        return ExportRules(rules=result)

    def start_export_audit(self, request: StartAudit) -> SavedRun:
        """Save one model-free export audit using reviewed rules and a bounded population window.
        Reuse request_id on transport retry."""
        return self._submit(
            _principal(),
            RunRequest(
                source_id=request.source_id,
                question="Check the reviewed export outcomes.",
                request_id=f"mcp-audit:{request.request_id}",
                work_outcome=request.scope,
            ),
            limitation=(
                "No model is used. The calculation depends on the reviewed rules and coverage."
            ),
        )

    def recheck_export_audit(self, request: RecheckAudit) -> SavedRun:
        """Save a model-free recheck of a completed audit with a strictly later UTC cutoff.
        Reuse request_id on transport retry."""
        actor = _principal()
        baseline = self._get_saved(actor, request.run_id)
        if (
            baseline["status"] != "completed"
            or not baseline.get("work_outcome")
            or not (baseline.get("answer") or {}).get("work_outcome")
        ):
            raise ToolError("Select a completed saved export audit.")
        previous = WorkOutcomeRequest.model_validate(baseline["work_outcome"])
        scope = WorkOutcomeRequest.model_validate({**previous.model_dump(), "as_of": request.as_of})
        if scope.as_of <= previous.as_of:
            raise ToolError("The new observation cutoff must be later than the saved audit.")
        return self._submit(
            actor,
            RunRequest(
                source_id=baseline["source_id"],
                skill_id=baseline["skill_id"],
                question="Recheck the reviewed export outcomes.",
                parent_run_id=request.run_id,
                request_id=f"mcp-recheck:{request.request_id}",
                work_outcome=scope,
            ),
            limitation=_RECHECK,
        )

    def get_saved_report(self, request: SavedReport) -> ReportResult:
        """Read selected sections of a terminal saved report. The default includes metadata and
        evidence references; to include source rows or SQL, explicitly select that section."""
        run = self._get_saved(
            _principal(), request.run_id, include_scope=request.options.include_scope
        )
        if run["status"] not in TERMINAL:
            raise ToolError("Wait for a terminal run before opening its saved report.")
        # Do not include raw runner failure prose in an MCP response.
        safe_run = {**run, "error": None}
        return ReportResult.model_validate(build_incident_report(safe_run, request.options))


def _redact_tool_errors(function):
    @wraps(function)
    def checked(*args, **kwargs):
        try:
            return function(*args, **kwargs)
        except ToolError:
            raise
        except RunBlocked as error:
            # Application-authored messages without source/provider output.
            raise ToolError(str(error)) from None
        except HTTPException as error:
            raise ToolError(_ERRORS.get(error.status_code, "The request was rejected.")) from None
        except (AuditIntegrityError, SetupError, OSError, sqlite3.Error):
            raise ToolError(_ERRORS[503]) from None
        except ValidationError:
            raise ToolError(_ERRORS[422]) from None
        except ReportTooLarge:
            raise ToolError("Selected report is too large. Omit captured rows or SQL.") from None
        except Exception:
            # Raw failures can contain confidential source or configuration data.
            raise ToolError("Unable to process this request. Check workspace state.") from None

    return checked


class _ValidateTools(Middleware):
    def __init__(self, inputs: dict[str, type[Inputs] | None]):
        self.inputs = inputs

    async def on_call_tool(self, context, call_next):
        # FastMCP's default argument-validation logs include rejected input values.
        name = context.message.name
        if name not in self.inputs:
            raise ToolError("Unknown OpsGraph tool.")
        model = self.inputs[name]
        args = context.message.arguments or {}
        if args.keys() != ({"request"} if model else set()):
            raise ToolError("Invalid arguments. Consult the tool's input schema.")
        if model:
            try:
                model.model_validate(args["request"])
            except ValidationError:
                raise ToolError("Invalid request. Consult the tool's input schema.") from None
        return await call_next(context)


def _create_server(run_api: RunAPI) -> FastMCP:
    tools = _WorkspaceTools(run_api)
    catalog = (
        (tools.list_sources, None, _READ),
        (tools.list_playbooks, None, _READ),
        (tools.start_investigation, StartInvestigation, _SUBMIT),
        (tools.get_run_summary, ChooseRun, _READ),
        (tools.list_export_rules, ChooseSource, _READ),
        (tools.start_export_audit, StartAudit, _SUBMIT),
        (tools.recheck_export_audit, RecheckAudit, _SUBMIT),
        (tools.get_saved_report, SavedReport, _READ),
    )
    validate_tools = _ValidateTools({function.__name__: model for function, model, _ in catalog})
    mcp = FastMCP(
        "OpsGraph", version=__version__, mask_error_details=True, middleware=[validate_tools]
    )
    for function, _, annotations in catalog:
        mcp.tool(_redact_tool_errors(function), annotations=annotations)
    return mcp


def _validate_jsonrpc(body: bytes) -> JSONResponse | None:
    try:
        message = JSONRPCMessage.model_validate(json.loads(body)).root
    except (ValueError, RecursionError):
        # The SDK's default invalid-envelope response includes rejected input values.
        return JSONResponse(
            {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32600, "message": "Invalid MCP message."},
            },
            400,
        )

    try:
        if isinstance(message, JSONRPCRequest):
            ClientRequest.model_validate(message.model_dump())
        elif isinstance(message, JSONRPCNotification):
            ClientNotification.model_validate(message.model_dump())
    except (ValueError, RecursionError):
        # Do not forward invalid typed params to SDK logs.
        if isinstance(message, JSONRPCNotification):
            return JSONResponse(None, 202)
        return JSONResponse(
            {
                "jsonrpc": "2.0",
                "id": message.id if type(message.id) is int else None,
                "error": {"code": -32602, "message": "Invalid MCP request or parameters."},
            },
            400,
        )
    return None


async def _post_body(request: Request) -> tuple[bytes, JSONResponse | None]:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_MESSAGE_BYTES:
            return b"", JSONResponse({"detail": "MCP message is too large."}, 413)
        body.extend(chunk)

    payload = bytes(body)
    content_types = request.headers.get("content-type", "").split(";", 1)[0].split(",")
    if any(value.strip() == "application/json" for value in content_types):
        error = _validate_jsonrpc(payload)
        if error is not None:
            return b"", error
    return payload, None


class _LocalTransport:
    def __init__(self, http_app: ASGIApp, runtime: Runtime):
        self.http_app = http_app
        self.runtime = runtime

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)
        if not await run_in_threadpool(mcp_is_enabled, self.runtime, request):
            await JSONResponse({"detail": "Not Found"}, 404)(scope, receive, send)
            return
        origin = loopback_origin(request)
        origins = request.headers.getlist("origin")
        if not origin or (origins and origins != [origin]):
            await JSONResponse({"detail": "Use the local OpsGraph origin."}, 403)(
                scope, receive, send
            )
            return
        if scope["query_string"]:
            await JSONResponse({"detail": "The MCP URL takes no query parameters."}, 400)(
                scope, receive, send
            )
            return

        keys = request.headers.getlist(WORKSPACE_KEY_HEADER)
        try:
            workspace_id = authenticate_workspace(
                self.runtime.settings, keys[0] if len(keys) == 1 else None
            )
        except HTTPException as error:
            await JSONResponse({"detail": error.detail}, error.status_code)(scope, receive, send)
            return

        request.state.opsgraph_principal = workspace_principal(workspace_id)
        await self.authenticated(request, receive, send)

    async def authenticated(self, request: Request, receive: Receive, send: Send) -> None:
        if request.method != "POST":
            await self.http_app(request.scope, receive, send)
            return
        versions = request.headers.getlist("mcp-protocol-version")
        if versions and (len(versions) != 1 or versions[0] not in SUPPORTED_PROTOCOL_VERSIONS):
            response = JSONResponse({"detail": "Unsupported MCP protocol version."}, 400)
            await response(request.scope, receive, send)
            return
        try:
            body, response = await _post_body(request)
        except ClientDisconnect:
            return
        if response is not None:
            await response(request.scope, receive, send)
            return

        delivered = False

        async def replay():
            nonlocal delivered
            if delivered:
                return await receive()
            delivered = True
            return {"type": "http.request", "body": body, "more_body": False}

        await self.http_app(request.scope, replay, send)


def install_mcp(app: FastAPI, run_api: RunAPI) -> None:
    http_app = _create_server(run_api).http_app(
        path=MCP_PATH,
        transport="streamable-http",
        stateless_http=True,
        json_response=True,
        # OpsGraph validates its actual loopback authority, including Docker's mapped port.
        host_origin_protection=False,
    )

    @asynccontextmanager
    async def lifespan(application):
        async with run_api.lifespan(application), http_app.lifespan(application):
            yield

    app.router.lifespan_context = lifespan
    # A "/" sub-app mount would redirect /mcp to /mcp/. Exact routing keeps one canonical URL.
    app.router.routes.append(Route(MCP_PATH, _LocalTransport(http_app, run_api.runtime)))
    app.router.routes.append(Route(f"{MCP_PATH}/", JSONResponse({"detail": "Not Found"}, 404)))
