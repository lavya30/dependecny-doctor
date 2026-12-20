from fastapi import APIRouter, Request

from backend.models.api import (
    AnalysisResponse,
    ErrorResponse,
    FilePath,
    GitHubAnalysisRequest,
)
from backend.routes.analysis import ERRORS, analyze
from backend.utils.remote_security import (
    enforce_rate_limit,
    enforce_snapshot_limits,
    require_remote_caller,
)

router = APIRouter(tags=["analysis"])


@router.post(
    "/analyze/github",
    responses={**ERRORS, **{s: {"model": ErrorResponse} for s in (401, 413, 429, 503)}},
)
async def analyze_github(
    payload: GitHubAnalysisRequest, request: Request, focus: FilePath | None = None
) -> AnalysisResponse:
    """Analyze the JSON returned by POST /github/snapshot without an external network call."""
    settings = request.app.state.settings
    caller = await require_remote_caller(request, settings, always_require_auth=False)
    enforce_rate_limit(caller, settings)
    enforce_snapshot_limits(payload, settings)
    return analyze(payload, focus)
