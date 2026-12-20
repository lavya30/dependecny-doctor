"""Authentication, rate limiting, and payload size guards for remote AWS endpoints."""

from __future__ import annotations

import hashlib
import hmac
import threading
import time
from collections import defaultdict, deque
from ipaddress import ip_address
from typing import Any

import httpx
from fastapi import Request

from backend.config import Settings
from backend.models.api import GitHubAnalysisRequest, RemoteSnapshotAnalysisRequest
from backend.utils.exceptions import AnalysisError


class SlidingWindowRateLimiter:
    """Thread-safe in-memory sliding window rate limiter keyed by authenticated caller."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._events: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str, *, limit: int, window_seconds: int) -> None:
        now = time.monotonic()
        cutoff = now - max(1, window_seconds)
        with self._lock:
            bucket = self._events[key]
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= max(1, limit):
                retry_after = max(1, int(bucket[0] + window_seconds - now) + 1)
                raise AnalysisError(
                    429,
                    "rate_limit_exceeded",
                    f"Rate limit exceeded. Retry after {retry_after}s.",
                )
            bucket.append(now)

    def reset(self) -> None:
        with self._lock:
            self._events.clear()


rate_limiter = SlidingWindowRateLimiter()


def is_proxied_request(request: Request) -> bool:
    """Detect reverse-proxy forwarding headers added by Nginx or load balancers."""
    return any(
        hdr in request.headers
        for hdr in ("x-forwarded-for", "x-real-ip", "forwarded")
    )


def require_direct_loopback(request: Request, settings: Settings) -> None:
    """Restrict local-path endpoints strictly to direct non-proxied development calls."""
    if settings.APP_ENV.lower() == "production" or is_proxied_request(request):
        raise AnalysisError(
            403,
            "local_only",
            "Server filesystem analysis is disabled in cloud mode. Upload a workspace snapshot instead.",
        )
    if request.client:
        try:
            address = ip_address(request.client.host)
        except ValueError:
            address = None
        if address and not address.is_loopback:
            raise AnalysisError(
                403, "local_only", "Local analysis requires a loopback connection."
            )


def _extract_bearer_token(request: Request) -> str | None:
    auth = request.headers.get("authorization", "")
    if not auth:
        return None
    parts = auth.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def _client_key(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    if forwarded:
        return f"ip:{forwarded}"
    real_ip = request.headers.get("x-real-ip", "").strip()
    if real_ip:
        return f"ip:{real_ip}"
    host = request.client.host if request.client else "unknown"
    return f"ip:{host}"


async def verify_bearer_with_cloud(token: str, verify_url: str) -> str | None:
    """Validate a cloud session bearer token against the cloud auth /auth/me endpoint."""
    try:
        async with httpx.AsyncClient(timeout=5.0, follow_redirects=False) as client:
            response = await client.get(
                verify_url,
                headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            )
    except httpx.RequestError as exc:
        raise AnalysisError(
            503,
            "auth_service_unavailable",
            "Cloud authentication service is unavailable to verify this session.",
        ) from exc

    if response.status_code == 401:
        return None
    if response.status_code < 200 or response.status_code >= 300:
        raise AnalysisError(
            503,
            "auth_service_unavailable",
            f"Authentication verification failed with HTTP {response.status_code}.",
        )

    payload: Any = response.json()
    if not isinstance(payload, dict) or not payload.get("authenticated"):
        return None
    user = payload.get("user") if isinstance(payload.get("user"), dict) else {}
    user_id = user.get("id") or user.get("login")
    if user_id:
        return f"user:{user_id}"
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]
    return f"session:{digest}"


async def require_remote_caller(
    request: Request,
    settings: Settings,
    *,
    always_require_auth: bool = False,
) -> str:
    """Enforce bearer authentication on remote analysis endpoints and return rate-limit key."""
    must_auth = (
        always_require_auth
        if settings.REQUIRE_REMOTE_AUTH is None
        else settings.REQUIRE_REMOTE_AUTH
    )
    if settings.APP_ENV.lower() == "production" or is_proxied_request(request):
        must_auth = True if settings.REQUIRE_REMOTE_AUTH is None else settings.REQUIRE_REMOTE_AUTH

    if not must_auth:
        if request.client:
            try:
                address = ip_address(request.client.host)
            except ValueError:
                address = None
            if address and not address.is_loopback:
                raise AnalysisError(
                    403,
                    "local_only",
                    "Local endpoint requires a loopback connection unless remote auth is enabled.",
                )
        return _client_key(request)

    token = _extract_bearer_token(request)
    if not token:
        raise AnalysisError(
            401,
            "authentication_required",
            "Authentication required. Connect GitHub in Dependency Doctor before running remote analysis.",
        )

    configured_api_token = (
        settings.ANALYSIS_API_TOKEN.get_secret_value().strip()
        if settings.ANALYSIS_API_TOKEN is not None
        else ""
    )
    if configured_api_token and hmac.compare_digest(token, configured_api_token):
        return "service:api-token"

    caller = await verify_bearer_with_cloud(token, settings.CLOUD_AUTH_VERIFY_URL)
    if not caller:
        raise AnalysisError(
            401,
            "authentication_required",
            "Session token is missing, invalid, or expired. Sign in again.",
        )
    return caller


def enforce_rate_limit(caller_key: str, settings: Settings) -> None:
    """Apply sliding-window rate limits per authenticated user or client."""
    rate_limiter.check(
        caller_key,
        limit=settings.ANALYSIS_RATE_LIMIT_REQUESTS,
        window_seconds=settings.ANALYSIS_RATE_LIMIT_WINDOW_SECONDS,
    )


def enforce_snapshot_limits(
    payload: GitHubAnalysisRequest | RemoteSnapshotAnalysisRequest,
    settings: Settings,
) -> None:
    """Enforce per-revision file count, per-file byte limit, and total snapshot payload cap."""
    max_files = settings.SNAPSHOT_MAX_FILES
    max_file_bytes = settings.SNAPSHOT_MAX_FILE_KB * 1024
    max_total_bytes = settings.SNAPSHOT_MAX_TOTAL_MB * 1024 * 1024

    total_bytes = 0
    for files in (payload.base_files, payload.head_files):
        if len(files) > max_files:
            raise AnalysisError(
                413,
                "snapshot_too_large",
                f"Limit each revision to {max_files} source files.",
            )
        for code in files.values():
            size = len(code.encode("utf-8"))
            if size > max_file_bytes:
                raise AnalysisError(
                    413,
                    "snapshot_too_large",
                    f"Source file exceeds the {settings.SNAPSHOT_MAX_FILE_KB} KiB per-file limit.",
                )
            total_bytes += size
            if total_bytes > max_total_bytes:
                raise AnalysisError(
                    413,
                    "snapshot_too_large",
                    f"Total uploaded snapshot exceeds {settings.SNAPSHOT_MAX_TOTAL_MB} MiB limit.",
                )
