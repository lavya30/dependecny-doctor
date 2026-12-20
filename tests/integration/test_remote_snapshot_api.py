"""Integration tests for AWS-hosted remote local-workspace snapshot analysis & security guards."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from google import genai
from google.genai import types

from backend.config import Settings
from backend.main import create_app
from backend.utils import remote_security
from cloud.auth.sessions import SessionManager
from cloud.github.models import GitHubUserInfo


def _make_remote_payload(
    *,
    repo: str = "shop",
    base_files: dict[str, str] | None = None,
    head_files: dict[str, str] | None = None,
    changed_files: list[dict] | None = None,
) -> dict:
    base = base_files or {
        "src/auth.ts": "export function getUser() {\n  return { user_id: 1 };\n}\n",
        "src/checkout.ts": (
            "import { getUser } from './auth';\n"
            "export function checkoutTotal() {\n"
            "  return getUser().user_id * 10;\n"
            "}\n"
        ),
        "src/orders.ts": (
            "import { checkoutTotal } from './checkout';\n"
            "export function submitOrder() {\n"
            "  return checkoutTotal();\n"
            "}\n"
        ),
    }
    head = head_files or {
        **base,
        "src/auth.ts": "export function getUser() {\n  return { customer_id: 1 };\n}\n",
    }
    changes = changed_files or [{"path": "src/auth.ts", "status": "modified"}]
    return {
        "source": "local",
        "repository": repo,
        "base_ref": "a" * 40,
        "head_ref": "WORKTREE",
        "changed_files": changes,
        "base_files": base,
        "head_files": head,
        "metadata": {
            "total_files": len(base.keys() | head.keys()),
            "base_files_count": len(base),
            "head_files_count": len(head),
            "changed_files_count": len(changes),
            "snapshot_complete": True,
            "comparison_mode": "working_tree",
            "warnings": [],
            "skipped_files": [],
            "tree_truncated": False,
            "files_truncated": False,
        },
    }


@pytest.fixture(autouse=True)
def _reset_rate_limiter():
    remote_security.rate_limiter.reset()
    yield
    remote_security.rate_limiter.reset()


@pytest.fixture
def prod_settings():
    return Settings(
        _env_file=None,
        APP_ENV="production",
        AI_ENABLED=True,
        GEMINI_API_KEY="test-gemini-key",
        GEMINI_MODEL_ID="gemini-3.5-flash-lite",
        ANALYSIS_RATE_LIMIT_REQUESTS=5,
        ANALYSIS_RATE_LIMIT_WINDOW_SECONDS=60,
    )


async def test_remote_snapshot_requires_auth_and_blocks_local_disk_route(prod_settings):
    app = create_app(prod_settings)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        unauth = await client.post("/analyze/local-snapshot", json=_make_remote_payload())
        assert unauth.status_code == 401
        assert unauth.json()["error"] == "authentication_required"

        # Server disk path route must stay disabled in production / behind Nginx
        disk_probe = await client.post(
            "/analyze/local",
            json={"repository_path": "/etc"},
            headers={"X-Forwarded-For": "203.0.113.10"},
        )
        assert disk_probe.status_code == 403
        assert disk_probe.json()["error"] == "local_only"


async def test_concurrent_users_remote_snapshot_and_rate_limit(monkeypatch, prod_settings):
    sessions = SessionManager(session_expiry_minutes=60)
    s1 = sessions.create_session(
        user=GitHubUserInfo(id=101, login="alice"),
        access_token="ghu_alice",
    )
    s2 = sessions.create_session(
        user=GitHubUserInfo(id=202, login="bob"),
        access_token="ghu_bob",
    )

    async def fake_verify(token: str, verify_url: str) -> str | None:
        session = sessions.get_session(token)
        return f"user:{session.user.id}" if session else None

    monkeypatch.setattr(remote_security, "verify_bearer_with_cloud", fake_verify)
    app = create_app(prod_settings)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        # Concurrent requests from two distinct users
        r1, r2 = await asyncio.gather(
            client.post(
                "/analyze/local-snapshot",
                json=_make_remote_payload(repo="alice-shop"),
                headers={"Authorization": f"Bearer {s1.session_id}"},
            ),
            client.post(
                "/analyze/local-snapshot",
                json=_make_remote_payload(repo="bob-shop"),
                headers={"Authorization": f"Bearer {s2.session_id}"},
            ),
        )
        assert r1.status_code == 200
        assert r2.status_code == 200
        assert r1.json()["repository"] == "alice-shop"
        assert r1.json()["analysis"]["direct_files"] == ["src/checkout.ts"]
        assert r1.json()["analysis"]["indirect_files"] == ["src/orders.ts"]
        assert r1.json()["analysis"]["blast_radius"] == 2

        # Simulate session lost on cloud restart
        sessions.revoke_session(s2.session_id)
        expired = await client.post(
            "/analyze/local-snapshot",
            json=_make_remote_payload(),
            headers={"Authorization": f"Bearer {s2.session_id}"},
        )
        assert expired.status_code == 401

        # Alice exhausts remaining rate limit (limit=5, 1 already spent -> 4 more succeed, 6th fails 429)
        for _ in range(4):
            ok = await client.post(
                "/analyze/local-snapshot",
                json=_make_remote_payload(),
                headers={"Authorization": f"Bearer {s1.session_id}"},
            )
            assert ok.status_code == 200
        limited = await client.post(
            "/analyze/local-snapshot",
            json=_make_remote_payload(),
            headers={"Authorization": f"Bearer {s1.session_id}"},
        )
        assert limited.status_code == 429
        assert limited.json()["error"] == "rate_limit_exceeded"


@pytest.mark.parametrize(
    ("bad_path", "content"),
    [
        ("../secret.ts", "export const x = 1;"),
        ("C:\\Users\\dev\\a.ts", "export const x = 1;"),
        (".env", "SECRET=abc"),
        (".env.production", "API_KEY=xyz"),
        ("certs/server.pem", "PRIVATE"),
        ("node_modules/pkg/index.js", "export const x = 1;"),
        ("src/bin.ts", "abc\x00def"),
        ("package-lock.json", "{}"),
    ],
)
async def test_rejects_sensitive_traversal_and_binary_snapshots(
    monkeypatch, prod_settings, bad_path, content
):
    monkeypatch.setattr(
        remote_security,
        "verify_bearer_with_cloud",
        AsyncMock(return_value="user:1"),
    )
    payload = _make_remote_payload(
        base_files={"src/a.ts": "export const a = 1;"},
        head_files={"src/a.ts": "export const a = 2;", bad_path: content},
        changed_files=[{"path": "src/a.ts", "status": "modified"}],
    )
    app = create_app(prod_settings)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        res = await client.post(
            "/analyze/local-snapshot",
            json=payload,
            headers={"Authorization": "Bearer valid"},
        )
    assert res.status_code == 422


async def test_remote_snapshot_size_limits_and_timeout(monkeypatch, prod_settings):
    monkeypatch.setattr(
        remote_security,
        "verify_bearer_with_cloud",
        AsyncMock(return_value="user:1"),
    )
    prod_settings.SNAPSHOT_MAX_FILE_KB = 1
    big_payload = _make_remote_payload(
        base_files={"src/big.ts": "export const a = '" + ("x" * 2048) + "';"},
        head_files={"src/big.ts": "export const a = '" + ("y" * 2048) + "';"},
        changed_files=[{"path": "src/big.ts", "status": "modified"}],
    )
    app = create_app(prod_settings)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        too_big = await client.post(
            "/analyze/local-snapshot",
            json=big_payload,
            headers={"Authorization": "Bearer valid"},
        )
        assert too_big.status_code == 413
        assert too_big.json()["error"] == "snapshot_too_large"

        prod_settings.SNAPSHOT_MAX_FILE_KB = 512
        prod_settings.ANALYSIS_TIMEOUT_SECONDS = 0.01

        def slow_analyze(*args, **kwargs):
            import time

            time.sleep(0.2)
            raise AssertionError("should have timed out")

        monkeypatch.setattr("backend.routes.local.analyze", slow_analyze)
        timed_out = await client.post(
            "/analyze/local-snapshot",
            json=_make_remote_payload(),
            headers={"Authorization": "Bearer valid"},
        )
        assert timed_out.status_code == 504
        assert timed_out.json()["error"] == "analysis_timeout"


async def test_remote_snapshot_gemini_diagnosis(monkeypatch, prod_settings):
    monkeypatch.setattr(
        remote_security,
        "verify_bearer_with_cloud",
        AsyncMock(return_value="user:1"),
    )
    advice = {
        "case_id": 1,
        "code": "removed_field",
        "root_cause": "The function getUser no longer returns `user_id`.",
        "suggested_fix": "Update checkout code to read `customer_id` instead of `user_id`.",
        "regression_test": "Assert checkoutTotal computes totals using customer_id without reading user_id.",
    }
    calls = []

    class FakeModels:
        async def generate_content_stream(self, **kwargs):
            calls.append(kwargs)
            async def _stream():
                yield SimpleNamespace(
                    candidates=[
                        SimpleNamespace(
                            content=SimpleNamespace(
                                parts=[
                                    types.Part(
                                        function_call=types.FunctionCall(
                                            name="AgentOutput",
                                            args={"findings": [advice]},
                                        )
                                    )
                                ]
                            ),
                            finish_reason="STOP",
                        )
                    ],
                    usage_metadata=None,
                )
            return _stream()

    class FakeClient:
        def __init__(self, **kwargs):
            self.aio = SimpleNamespace(models=FakeModels())

    monkeypatch.setattr(genai, "Client", FakeClient)
    app = create_app(prod_settings)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        res = await client.post(
            "/agent/diagnose",
            json=_make_remote_payload(),
            headers={"Authorization": "Bearer valid"},
        )
    assert res.status_code == 200
    body = res.json()
    assert body["ai"]["status"] == "ok"
    assert body["ai"]["findings"][0]["path"] == "src/checkout.ts"
    assert len(calls) == 1
