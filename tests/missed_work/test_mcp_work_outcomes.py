"""Real PostgreSQL and MCP SDK acceptance for headless export audit/recheck."""

import asyncio
import time
from datetime import timedelta

import httpx

from opsgraph.domain.models import stable_hash
from scripts.ci_connected_smoke import AppProcess
from tests.integration.test_local_mcp import AUTH, local_environment, mcp_session

from .test_export_fixtures import large_cohort


def check(client, path, *, body=None, status=200):
    response = client.get(path) if body is None else client.post(path, json=body)
    assert response.status_code == status, f"{path}: HTTP {response.status_code}"
    return response.json()


def completed(client, run_id):
    for _ in range(200):
        run = check(client, f"/api/runs/{run_id}")
        if run["terminal_audited"]:
            assert run["status"] == "completed", run.get("error")
            return run
        time.sleep(0.05)
    raise AssertionError("MCP audit did not complete")


async def call(session, name, request, *, error=None):
    result = await session.call_tool(name, {"request": request})
    if error:
        assert result.isError, result
        assert error in result.content[0].text, result
    else:
        assert not result.isError, result
    return result.structuredContent


def test_mcp_audit_recheck_and_deduplication_survive_restart(postgres, tmp_path):
    data = large_cohort()
    postgres["load"](data)
    env = local_environment(tmp_path / "state.db")
    reference = "OPSGRAPH_MCP_FIXTURE_DSN"
    env.update(
        OPSGRAPH_POSTGRES_SECRET_REF=reference,
        OPSGRAPH_ALLOWED_POSTGRES_SECRET_REFS=reference,
        OPSGRAPH_MCP_FIXTURE_DSN=postgres["dsn"],
        OPSGRAPH_POSTGRES_ALLOWED_SCHEMAS=postgres["schema"],
    )
    source_id = "exports-db"
    scope = postgres["scope"]
    submission = {
        "scope": scope.model_dump(mode="json"),
        "source_id": source_id,
        "request_id": "baseline-audit",
    }

    with (
        AppProcess(env) as app,
        httpx.Client(base_url=app.base_url, headers=AUTH, trust_env=False) as client,
    ):
        source = check(
            client,
            "/api/sources",
            body={
                "id": source_id,
                "name": "Synthetic exports",
                "secret_ref": "OPSGRAPH_MCP_FIXTURE_DSN",
                "allowed_schemas": [postgres["schema"]],
                "allowed_tables": postgres["bounds"].allowed_tables,
            },
        )
        check(client, f"/api/sources/{source_id}/inspect", body={})

        async def rejected_without_readiness():
            async with mcp_session(f"{app.base_url}/mcp") as session:
                assert (await session.call_tool("list_sources")).structuredContent["sources"] == []
                await call(session, "start_export_audit", submission, error="readiness")

        asyncio.run(rejected_without_readiness())
        assert check(client, "/api/runs") == []
        check(
            client,
            f"/api/sources/{source_id}/readiness",
            body={"table": source["allowed_tables"][0], "confirm_bounded_read": True},
        )

        async def missing_review():
            async with mcp_session(f"{app.base_url}/mcp") as session:
                await call(session, "start_export_audit", submission, error="reviewed export")
                rules = await call(session, "list_export_rules", {"source_id": source_id})
                assert rules["rules"] == []

        asyncio.run(missing_review())
        assert check(client, "/api/runs") == []
        check(
            client,
            "/api/work-outcomes/contracts",
            body={
                "definition": postgres["contract"].model_dump(mode="json"),
                "confirm_reviewed_meanings": True,
            },
        )

        async def first_two_clients():
            async with (
                mcp_session(f"{app.base_url}/mcp") as first,
                mcp_session(f"{app.base_url}/mcp") as second,
            ):
                sources = (await first.call_tool("list_sources")).structuredContent["sources"]
                assert [item["id"] for item in sources] == [source_id]
                assert "OPSGRAPH_MCP_FIXTURE_DSN" not in str(sources)
                rules = await call(first, "list_export_rules", {"source_id": source_id})
                assert rules["rules"] == [
                    {"id": scope.contract_id, "version": scope.version, "source_id": source_id}
                ]
                one, two = await asyncio.gather(
                    call(first, "start_export_audit", submission),
                    call(second, "start_export_audit", submission),
                )
                assert one["run_id"] == two["run_id"]
                return one["run_id"]

        baseline_id = asyncio.run(first_two_clients())
        baseline = completed(client, baseline_id)
        evidence_hash = baseline["evidence"][0]["evidence_hash"]
        assert baseline["configuration"]["provider"] == "application"
        assert baseline["answer"]["work_outcome"]["facts"]["counts"]["overdue_unresolved"] == 12
        assert len(check(client, "/api/runs")) == 1

    later_cutoff = scope.as_of + timedelta(minutes=5)
    data["coverage"]["complete_through"] = later_cutoff.isoformat()
    data["outcomes"].extend(
        {
            "event_id": f"recovery-overdue_unresolved-{index}",
            "promise_id": f"overdue_unresolved-{index}",
            "tenant_id": scope.tenant_id,
            "status": "ready",
            "occurred_at": (scope.as_of + timedelta(minutes=1)).isoformat(),
        }
        for index in range(12)
    )
    data["promises"].append(
        {
            "promise_id": "outside-baseline-window",
            "tenant_id": scope.tenant_id,
            "customer_id": "new-customer",
            "accepted_at": (scope.end + timedelta(minutes=2)).isoformat(),
            "due_at": (scope.end + timedelta(minutes=12)).isoformat(),
        }
    )
    postgres["load"](data)

    with (
        AppProcess(env) as app,
        httpx.Client(base_url=app.base_url, headers=AUTH, trust_env=False) as client,
    ):

        async def restart():
            async with mcp_session(f"{app.base_url}/mcp") as session:
                duplicate = await call(session, "start_export_audit", submission)
                assert (duplicate["run_id"], duplicate["status"]) == (baseline_id, "completed")
                changed = {**submission, "scope": {**submission["scope"], "tenant_id": "other"}}
                await call(session, "start_export_audit", changed, error="existing request ID")
                summary = await call(session, "get_run_summary", {"run_id": baseline_id})
                assert summary["audit"]["population"] == 1000
                assert summary["audit"]["overdue_unresolved"] == 12
                assert summary["captures"][0]["evidence_hash"] == evidence_hash
                assert "rows" not in summary["captures"][0]
                report = await call(session, "get_saved_report", {"run_id": baseline_id})
                assert report["included_sections"] == []
                assert "Executed SQL:" not in report["markdown"]
                assert "Captured records:" not in report["markdown"]
                assert evidence_hash in report["markdown"]
                sql_report = await call(
                    session,
                    "get_saved_report",
                    {"run_id": baseline_id, "options": {"include_sql": True}},
                )
                assert sql_report["included_sections"] == ["sql"]
                assert "Executed SQL:" in sql_report["markdown"]
                assert "Captured records:" not in sql_report["markdown"]
                row_report = await call(
                    session,
                    "get_saved_report",
                    {"run_id": baseline_id, "options": {"include_rows": True}},
                )
                assert row_report["included_sections"] == ["rows"]
                assert "Captured records:" in row_report["markdown"]
                assert "Executed SQL:" not in row_report["markdown"]
                recheck = {
                    "run_id": baseline_id,
                    "request_id": "recheck-audit",
                    "as_of": scope.as_of.isoformat(),
                }
                await call(session, "recheck_export_audit", recheck, error="must be later")
                recheck["as_of"] = later_cutoff.isoformat()
                newer = await call(session, "recheck_export_audit", recheck)
                duplicate = await call(session, "recheck_export_audit", recheck)
                assert newer["run_id"] == duplicate["run_id"] != baseline_id
                return newer["run_id"]

        recheck_id = asyncio.run(restart())
        recheck = completed(client, recheck_id)
        assert recheck["parent_run_id"] == baseline_id
        assert {key: value for key, value in recheck["work_outcome"].items() if key != "as_of"} == {
            key: value for key, value in baseline["work_outcome"].items() if key != "as_of"
        }
        assert check(client, f"/api/runs/{baseline_id}/export")["evidence"][0]["evidence_hash"] == (
            evidence_hash
        )
        calculation = recheck["answer"]["work_outcome"]
        assert calculation["facts"]["population"] == 1_000
        assert calculation["facts"]["counts"] == {
            "ready": 942,
            "cancelled": 20,
            "terminal_failure": 5,
            "pending_within_deadline": 30,
            "overdue_unresolved": 0,
            "unknown": 3,
        }
        assert calculation["calculation_hash"] == stable_hash(
            {key: value for key, value in calculation.items() if key != "calculation_hash"}
        )
        assert len(check(client, "/api/runs")) == 2
        check(client, f"/api/sources/{source_id}/inspect", body={})

        async def stale_or_saved():
            async with mcp_session(f"{app.base_url}/mcp") as session:
                assert (await session.call_tool("list_sources")).structuredContent["sources"] == []
                rejected = {**submission, "request_id": "stale-source"}
                await call(session, "start_export_audit", rejected, error="readiness")
                assert (await call(session, "start_export_audit", submission))["run_id"] == (
                    baseline_id
                )

        asyncio.run(stale_or_saved())
        assert len(check(client, "/api/runs")) == 2

    # A configured process uses only its authenticated workspace, even over the same state file.
    with AppProcess({**env, "OPSGRAPH_WORKSPACE_ID": "other-operator-workspace"}) as isolated:

        async def wrong_workspace():
            async with mcp_session(f"{isolated.base_url}/mcp") as session:
                await call(session, "get_run_summary", {"run_id": baseline_id}, error="workspace")

        asyncio.run(wrong_workspace())
