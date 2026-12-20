"""Explicit AI requests only. The regular analysis routes always stay offline."""

import asyncio

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool

from backend.models.api import (
    FilePath,
    GitHubAnalysisRequest,
    LocalAnalysisRequest,
    RemoteSnapshotAnalysisRequest,
)
from backend.routes.analysis import analyze
from backend.routes.local import analyze_local
from backend.utils.exceptions import AnalysisError
from backend.utils.remote_security import (
    enforce_rate_limit,
    enforce_snapshot_limits,
    require_direct_loopback,
    require_remote_caller,
)
from cloud.agents.doctor_agent import diagnose
from cloud.agents.response_validator import DiagnosisResponse

router = APIRouter(tags=["agent"])


@router.post("/agent/diagnose")
async def diagnose_snapshot(
    payload: LocalAnalysisRequest | GitHubAnalysisRequest | RemoteSnapshotAnalysisRequest,
    request: Request,
    response: Response,
    focus: FilePath | None = None,
) -> DiagnosisResponse:
    """Return the complete static result with best-effort Gemini advice."""
    settings = request.app.state.settings
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"

    if isinstance(payload, LocalAnalysisRequest):
        require_direct_loopback(request, settings)
        result = await run_in_threadpool(analyze_local, payload, request, focus)
    else:
        caller = await require_remote_caller(
            request,
            settings,
            always_require_auth=isinstance(payload, RemoteSnapshotAnalysisRequest),
        )
        enforce_rate_limit(caller, settings)
        enforce_snapshot_limits(payload, settings)
        try:
            async with asyncio.timeout(settings.ANALYSIS_TIMEOUT_SECONDS):
                result = await run_in_threadpool(analyze, payload, focus)
        except TimeoutError as exc:
            raise AnalysisError(
                504,
                "analysis_timeout",
                "Static analysis timed out before completing.",
            ) from exc

    ai = await diagnose(result.analysis, settings)
    return DiagnosisResponse(**dict(result), ai=ai)
