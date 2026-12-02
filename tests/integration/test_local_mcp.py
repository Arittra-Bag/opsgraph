"""Exercise the normal ASGI entry point from the SDK over a real loopback socket."""

import asyncio
import hashlib
import os
import secrets
import subprocess
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from scripts.ci_connected_smoke import (
    EXPECTED_ROWS,
    QUESTION,
    TABLE,
    AppProcess,
    ProtocolFixture,
    cleanup_database,
    owner_dsn,
    provision_database,
)

KEY = "synthetic-local-mcp-workspace-key"
AUTH = {"X-OpsGraph-Key": KEY}
ACCEPT = {"Accept": "application/json, text/event-stream"}
INIT = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-11-25",
        "capabilities": {},
        "clientInfo": {"name": "opsgraph-fixture", "version": "1"},
    },
}
TOOLS = {
    "list_sources",
    "list_playbooks",
    "start_investigation",
    "get_run_summary",
    "list_export_rules",
    "start_export_audit",
    "recheck_export_audit",
    "get_saved_report",
}


def local_environment(state_path, *, enabled=True):
    env = {key: value for key, value in os.environ.items() if not key.startswith("OPSGRAPH_")}
    env.update(
        OPSGRAPH_STATE_PATH=str(state_path),
        OPSGRAPH_WORKSPACE_ID="mcp-synthetic",
        OPSGRAPH_API_KEY=KEY,
        OPSGRAPH_MODEL_PROVIDER="deterministic",
        LANGSMITH_TRACING="false",
    )
    if enabled:
        env["OPSGRAPH_MCP_ENABLED"] = "true"
    return env


@asynccontextmanager
async def mcp_session(url, *, headers=None):
    async with (
        httpx.AsyncClient(headers=AUTH if headers is None else headers, trust_env=False) as http,
        streamable_http_client(url, http_client=http) as (read, write, get_session_id),
        ClientSession(read, write) as session,
    ):
        result = await session.initialize()
        assert result.protocolVersion == "2025-11-25"
        assert result.serverInfo.name == "OpsGraph"
        assert get_session_id() is None
        yield session


@pytest.fixture(scope="module")
def enabled_app(tmp_path_factory):
    with AppProcess(local_environment(tmp_path_factory.mktemp("mcp-http") / "state.db")) as app:
        yield app.base_url


def test_disabled_default_preserves_workspace_api_and_hides_mcp(tmp_path):
    with (
        AppProcess(local_environment(tmp_path / "state.db", enabled=False)) as service,
        httpx.Client(base_url=service.base_url, trust_env=False) as client,
    ):
        for headers in ({}, {"X-OpsGraph-Key": "wrong"}, {"Authorization": f"Bearer {KEY}"}):
            assert client.get("/api/integrations/mcp", headers=headers).status_code == 401
        assert client.get("/api/integrations/mcp", headers=AUTH).json() == {
            "enabled": False,
            "url": None,
        }
        assert client.post("/mcp", json=INIT, headers={**AUTH, **ACCEPT}).status_code == 404
        assert client.get("/api/runs", headers=AUTH).json() == []
        assert client.get("/api/ready").json()["ready"]


def test_dashboard_mcp_preference_takes_effect_and_survives_restart(tmp_path):
    env = local_environment(tmp_path / "state.db", enabled=False)
    settings = "/api/integrations/mcp"
    controls = {"include_controls": "true"}
    with (
        AppProcess({**env, "OPSGRAPH_MCP_ENABLED": ""}) as service,
        httpx.Client(base_url=service.base_url, trust_env=False) as client,
    ):
        local = {**AUTH, "Origin": service.base_url, "Sec-Fetch-Site": "same-origin"}
        assert client.get(settings, headers=AUTH, params=controls).json() == {
            "enabled": False,
            "url": None,
            "can_manage": True,
        }
        assert (
            client.put(
                settings, headers={"Origin": service.base_url}, json={"enabled": True}
            ).status_code
            == 401
        )
        for headers in (
            AUTH,
            {**local, "Origin": "http://example.invalid"},
            {**local, "Sec-Fetch-Site": "cross-site"},
            {**local, "Host": "example.invalid", "Origin": "http://example.invalid"},
            [*local.items(), ("Origin", service.base_url)],
        ):
            assert client.put(settings, headers=headers, json={"enabled": True}).status_code == 403
        assert client.put(settings, headers=local, json={"enabled": "true"}).status_code == 422
        assert client.post("/mcp", json=INIT, headers={**AUTH, **ACCEPT}).status_code == 404
        for _ in range(2):
            assert client.put(settings, headers=local, json={"enabled": True}).status_code == 204
        assert client.post("/mcp", json=INIT, headers={**AUTH, **ACCEPT}).status_code == 200
        assert client.post("/mcp", json=INIT, headers=ACCEPT).status_code == 401
        assert client.get(settings, headers=AUTH, params=controls).json() == {
            "enabled": True,
            "url": f"{service.base_url}/mcp",
            "can_manage": True,
        }

    with (
        AppProcess({**env, "OPSGRAPH_MCP_ENABLED": "false"}) as service,
        httpx.Client(base_url=service.base_url, trust_env=False) as client,
    ):
        local = {**AUTH, "Origin": service.base_url}
        assert client.get(settings, headers=AUTH, params=controls).json() == {
            "enabled": False,
            "url": None,
        }
        assert client.put(settings, headers=local, json={"enabled": True}).status_code == 403
        assert client.post("/mcp", json=INIT, headers={**AUTH, **ACCEPT}).status_code == 404

    with (
        AppProcess(env) as service,
        httpx.Client(base_url=service.base_url, trust_env=False) as client,
    ):
        assert client.get(settings, headers=AUTH).json() == {
            "enabled": True,
            "url": f"{service.base_url}/mcp",
        }
        local = {**AUTH, "Origin": service.base_url}
        assert client.put(settings, headers=local, json={"enabled": False}).status_code == 204
        assert client.post("/mcp", json=INIT, headers={**AUTH, **ACCEPT}).status_code == 404
        assert client.get("/api/runs", headers=AUTH).json() == []


@pytest.mark.parametrize("docker_loopback", [False, True])
def test_dashboard_mcp_rejects_a_nonlocal_peer_even_with_loopback_headers(
    monkeypatch, docker_loopback
):
    from opsgraph.api import mcp_settings
    from opsgraph.api.app import app, runtime

    monkeypatch.setattr(runtime.settings, "mcp_docker_loopback", docker_loopback)
    monkeypatch.setattr(mcp_settings, "docker_bridge_gateway", lambda: "192.0.2.1")
    origin = "http://127.0.0.1:8000"
    headers = {"X-OpsGraph-Key": runtime.settings.api_key, "Origin": origin}
    with TestClient(app, base_url=origin, client=("192.0.2.3", 50000)) as client:
        assert client.get(
            "/api/integrations/mcp?include_controls=true", headers=headers
        ).json() == {
            "enabled": False,
            "url": None,
        }
        response = client.put("/api/integrations/mcp", headers=headers, json={"enabled": True})
        assert response.status_code == 403


def test_dashboard_mcp_accepts_the_docker_gateway_from_linux_routes(monkeypatch, tmp_path):
    from opsgraph.api import mcp_settings
    from opsgraph.api.app import app, runtime
    from opsgraph.persistence import SQLiteWorkspaceStore

    routes = tmp_path / "route"
    routes.write_text(
        "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n"
        "eth0\t00000000\t030200C0\t0001\t0\t0\t0\t00000000\t0\t0\t0\n"
        "eth0\t000200C0\t020200C0\t0003\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"
        "eth0\t00000000\t010200C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n",
        encoding="ascii",
    )
    monkeypatch.setattr(mcp_settings, "Path", lambda _: routes)
    monkeypatch.setattr(runtime.settings, "mcp_docker_loopback", True)
    monkeypatch.setattr(runtime, "store", SQLiteWorkspaceStore(tmp_path / "state.db"))
    assert mcp_settings.docker_bridge_gateway() == "192.0.2.1"

    headers = {
        "X-OpsGraph-Key": runtime.settings.api_key,
        "Host": "127.0.0.1:18760",
        "Origin": "http://127.0.0.1:18760",
    }
    settings = "/api/integrations/mcp"
    with TestClient(app, base_url="http://192.0.2.2:8000", client=("192.0.2.1", 50000)) as client:
        status = client.get(settings, headers=headers, params={"include_controls": "true"})
        assert status.json() == {"enabled": False, "url": None, "can_manage": True}
        assert client.put(settings, headers=headers, json={"enabled": True}).status_code == 204
        assert client.post("/mcp", headers={**headers, **ACCEPT}, json=INIT).status_code == 200


def test_serve_keeps_mcp_off_for_nonloopback_when_unset(tmp_path):
    env = local_environment(tmp_path / "state.db", enabled=False)
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2] / "src")
    probe = """
import os
import uvicorn
from opsgraph.cli import main

def run(_app, **options):
    assert os.getenv("OPSGRAPH_MCP_ENABLED") == "false"
    assert options["access_log"] is True
    from opsgraph.api.app import app

    assert all(getattr(route, "path", None) != "/mcp" for route in app.routes)

uvicorn.run = run
main()
"""
    result = subprocess.run(  # noqa: S603 - fixed interpreter and test probe
        [sys.executable, "-c", probe, "serve", "--host", "192.0.2.1", "--reload"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_serve_refuses_nonloopback_when_enabled(tmp_path):
    env = local_environment(tmp_path / "state.db")
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2] / "src")
    result = subprocess.run(  # noqa: S603 - fixed interpreter and module
        [sys.executable, "-m", "opsgraph.cli", "serve", "--host", "192.0.2.1"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
        check=False,
    )
    assert result.returncode == 2
    assert "MCP requires --host 127.0.0.1" in result.stderr


def test_canonical_url_auth_origin_and_protocol(enabled_app):
    with httpx.Client(base_url=enabled_app, trust_env=False) as client:
        exact = {**AUTH, **ACCEPT}
        integration = client.get("/api/integrations/mcp", headers=AUTH)
        assert integration.json() == {"enabled": True, "url": f"{enabled_app}/mcp"}
        assert integration.headers["Cache-Control"] == "no-store"
        assert client.get("/api/integrations/mcp").status_code == 401
        for method in ("GET", "POST", "DELETE", "OPTIONS"):
            assert client.request(method, "/mcp", headers=ACCEPT).status_code == 401
            assert (
                client.request(
                    method,
                    "/mcp",
                    headers={**ACCEPT, "X-OpsGraph-Key": "not-the-key"},
                ).status_code
                == 401
            )
        # Host is verified independently from Origin and never replaced by forwarded headers.
        for host in ("example.invalid", "127.0.0.1:99999", "127.0.0.1.example.invalid"):
            headers = {**exact, "Host": host, "X-Forwarded-Host": enabled_app[7:]}
            assert client.post("/mcp", json=INIT, headers=headers).status_code == 403
            assert client.get("/api/integrations/mcp", headers=headers).json() == {
                "enabled": True,
                "url": None,
            }
        for origin in ("null", "http://example.invalid", "http://127.0.0.1:1"):
            response = client.post("/mcp", json=INIT, headers={**exact, "Origin": origin})
            assert response.status_code == 403
            assert "access-control-allow-origin" not in response.headers
        canonical = client.post("/mcp", json=INIT, headers={**exact, "Origin": enabled_app})
        assert canonical.status_code == 200
        assert "location" not in canonical.headers
        assert "mcp-session-id" not in canonical.headers
        assert canonical.headers["Cache-Control"] == "no-store"
        assert client.post("/mcp/", json=INIT, headers=exact).status_code == 404
        assert client.post("/mcp?unexpected=1", json=INIT, headers=exact).status_code == 400
        unsupported_version = "synthetic-private-version-field"
        assert (
            unsupported_version
            not in client.post(
                "/mcp", json=INIT, headers={**exact, "MCP-Protocol-Version": unsupported_version}
            ).text
        )
        payload = "synthetic-private-invalid-envelope"
        malformed = client.post("/mcp", json={"bad": payload}, headers=exact)
        assert malformed.status_code == 400
        assert payload not in malformed.text
        malformed_call = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": {"bad": payload}},
            },
            headers=exact,
        )
        assert malformed_call.status_code == 400
        assert payload not in malformed_call.text
        oversized = client.post("/mcp", json={"bad": "a" * 16_384}, headers=exact)
        assert oversized.status_code == 413
        for method in ("GET", "DELETE"):
            assert client.request(method, "/mcp", headers=exact).status_code == 405
        unsupported = client.post(
            "/mcp",
            headers={**exact, "MCP-Protocol-Version": "1900-01-01"},
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        )
        assert unsupported.status_code == 400
        older = {**INIT, "params": {**INIT["params"], "protocolVersion": "2025-06-18"}}
        assert (
            client.post("/mcp", json=older, headers=exact).json()["result"]["protocolVersion"]
            == "2025-06-18"
        )
        mapped = client.get("/api/integrations/mcp", headers={**AUTH, "Host": "127.0.0.1:64217"})
        assert mapped.json()["url"] == "http://127.0.0.1:64217/mcp"


def test_real_sdk_lists_only_allowlisted_tools_and_malformed_calls_leave_no_work(enabled_app):
    async def exercise():
        async with mcp_session(f"{enabled_app}/mcp") as session:
            assert await session.send_ping()
            tools = (await session.list_tools()).tools
            assert {tool.name for tool in tools} == TOOLS
            assert all(tool.outputSchema and tool.annotations for tool in tools)
            assert not (await session.list_resources()).resources
            assert not (await session.list_prompts()).prompts
            assert (await session.call_tool("list_sources")).structuredContent["sources"] == []
            published = (await session.call_tool("list_playbooks")).structuredContent
            assert "generic-readonly" in {item["id"] for item in published["playbooks"]}
            assert (await session.call_tool("execute_sql", {"sql": "SELECT 1"})).isError
            invalid = {
                "request": {
                    "question": "Count the examples.",
                    "source_id": "practice-source",
                    "request_id": "request-1",
                    "workspace_id": "other-workspace",
                }
            }
            result = await session.call_tool("start_investigation", invalid)
            assert result.isError
            assert "other-workspace" not in result.model_dump_json()
            del invalid["request"]["workspace_id"]
            result = await session.call_tool("start_investigation", invalid)
            assert result.isError
            assert "Configure and inspect" in result.content[0].text
            missing = await session.call_tool(
                "get_run_summary", {"request": {"run_id": "inv-missing"}}
            )
            assert missing.isError
            assert "this workspace" in missing.content[0].text

    asyncio.run(exercise())
    with httpx.Client(base_url=enabled_app, trust_env=False) as client:
        assert client.get("/api/runs", headers=AUTH).json() == []


def test_local_rest_reference_is_offline_separate_and_nonpersistent(enabled_app):
    with httpx.Client(base_url=enabled_app, trust_env=False) as client:
        docs = client.get("/docs")
        assert docs.status_code == 200
        assert "https://" not in docs.text
        assert "http://" not in docs.text
        script = client.get("/docs/assets/swagger-init.js").text
        assert "persistAuthorization: false" in script
        assert "validatorUrl: null" in script
        assert "requestSnippetsEnabled: false" in script
        assert "connect-src 'self'" in docs.headers["Content-Security-Policy"]
        assert (
            client.get("/docs/assets/swagger-ui-bundle.js")
            .headers["content-type"]
            .startswith("text/javascript")
        )
        assert client.get("/docs/assets/swagger-ui.css").status_code == 200
        assert client.get("/assets/static/favicon.svg").status_code == 200
        assert client.get("/docs/assets/NOTICE").status_code == 404
        response = client.get("/openapi.json")
        assert response.headers["Cache-Control"] == "no-store"
        schema = response.json()
        assert "/mcp" not in schema["paths"]
        assert KEY not in response.text
        operation = schema["paths"]["/api/runs"]["post"]
        assert operation["operationId"] == "create_investigation_run"
        assert operation["security"] == [{"OpsGraphWorkspaceKey": []}]
        assert schema["components"]["securitySchemes"]["OpsGraphWorkspaceKey"]["name"] == (
            "X-OpsGraph-Key"
        )
        assert {"202", "401", "403", "409", "422", "429", "503"} <= operation["responses"].keys()
        assert operation["responses"]["202"]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/RunRecord"
        }
        assert schema["components"]["schemas"]["RunRequest"]["examples"]
        for path in ("/docs", "/redoc", "/openapi.json", "/docs/assets/swagger-ui.css"):
            assert client.get(path, headers={"Host": "example.invalid"}).status_code == 404


def test_headless_bounded_investigation_uses_existing_model_and_evidence(tmp_path):
    if "OPSGRAPH_CI_POSTGRES_OWNER_DSN" not in os.environ:
        pytest.skip("Requires explicitly supplied loopback disposable CI PostgreSQL owner DSN")
    owner = owner_dsn()
    role = f"opsgraph_ci_mcp_{secrets.token_hex(6)}"
    reference = "OPSGRAPH_MCP_FIXTURE_DSN"
    reader_dsn = provision_database(owner, role, secrets.token_urlsafe(24))
    provider_key = secrets.token_urlsafe(24)
    try:
        with ProtocolFixture(provider_key) as model:
            env = local_environment(tmp_path / "state.db")
            env.update(
                {
                    "OPSGRAPH_POSTGRES_SECRET_REF": reference,
                    "OPSGRAPH_ALLOWED_POSTGRES_SECRET_REFS": reference,
                    reference: reader_dsn,
                    "OPSGRAPH_MODEL_PROVIDER": "openai_compatible",
                    "OPSGRAPH_LOCAL_MODEL_URL": model.endpoint,
                    "OPSGRAPH_OPENAI_API_KEY": provider_key,
                }
            )
            with (
                AppProcess(env) as app,
                httpx.Client(base_url=app.base_url, headers=AUTH, trust_env=False) as rest,
            ):
                source_id = "practice-source"
                source = rest.post(
                    "/api/sources",
                    json={
                        "id": source_id,
                        "name": "Synthetic payments",
                        "secret_ref": reference,
                        "allowed_tables": [TABLE],
                    },
                )
                assert source.status_code == 200
                assert rest.post(f"/api/sources/{source_id}/inspect").status_code == 200
                assert (
                    rest.post(
                        f"/api/sources/{source_id}/readiness",
                        json={"table": TABLE, "confirm_bounded_read": True},
                    ).status_code
                    == 200
                )

                async def start():
                    async with mcp_session(f"{app.base_url}/mcp") as session:
                        result = await session.call_tool(
                            "start_investigation",
                            {
                                "request": {
                                    "source_id": source_id,
                                    "question": QUESTION,
                                    "request_id": "synthetic-payment-investigation",
                                }
                            },
                        )
                        assert not result.isError, result
                        return result.structuredContent["run_id"]

                run_id = asyncio.run(start())
                for _ in range(200):
                    saved = rest.get(f"/api/runs/{run_id}").json()
                    if saved["terminal_audited"]:
                        break
                    time.sleep(0.05)
                assert saved["status"] == "completed", saved.get("error")
                [capture] = saved["evidence"]
                assert capture["rows"] == EXPECTED_ROWS
                assert capture["referenced_tables"] == [TABLE]
                digest = hashlib.sha256(capture["integrity"]["canonical_json"].encode()).hexdigest()
                assert capture["evidence_hash"] == f"sha256:{digest}"
                assert rest.get("/api/runs").json()[0]["id"] == run_id
                assert rest.get(f"/api/runs/{run_id}/export").json()["evidence"] == [capture]
                assert model.calls == ["plan", "answer"]

            restricted = {**env, "OPSGRAPH_LOCAL_MODEL_URL": "https://unused-model.invalid/v1"}
            with (
                AppProcess(restricted) as app,
                httpx.Client(base_url=app.base_url, headers=AUTH, trust_env=False) as rest,
            ):

                async def deny_external():
                    async with mcp_session(f"{app.base_url}/mcp") as session:
                        result = await session.call_tool(
                            "start_investigation",
                            {
                                "request": {
                                    "source_id": source_id,
                                    "question": QUESTION,
                                    "request_id": "denied-otherwise-valid-investigation",
                                }
                            },
                        )
                        assert result.isError
                        assert "does not permit external model" in result.content[0].text

                asyncio.run(deny_external())
                assert [run["id"] for run in rest.get("/api/runs").json()] == [run_id]
    finally:
        cleanup_database(owner, role)
