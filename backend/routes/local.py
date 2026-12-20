import asyncio
from ipaddress import ip_address
from pathlib import Path
from subprocess import CalledProcessError

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool
from git.exc import GitError

from backend.integrations.local_git import MergeConflictError
from backend.integrations.repository_loader import load_local_snapshot
from backend.models.api import (
    AnalysisResponse,
    ErrorResponse,
    FilePath,
    LocalAnalysisRequest,
    RemoteSnapshotAnalysisRequest,
)
from backend.routes.analysis import ERRORS, analyze
from backend.utils.exceptions import AnalysisError
from backend.utils.remote_security import (
    enforce_rate_limit,
    enforce_snapshot_limits,
    require_direct_loopback,
    require_remote_caller,
)

router = APIRouter(tags=["analysis"])


def require_loopback(request: Request) -> None:
    if request.client:
        try:
            address = ip_address(request.client.host)
        except ValueError:
            # In-process ASGI transports may supply a symbolic client name.
            address = None
        if address and not address.is_loopback:
            raise AnalysisError(
                403, "local_only", "Local analysis requires a loopback connection."
            )


@router.post(
    "/analyze/local",
    responses={**ERRORS, **{s: {"model": ErrorResponse} for s in (400, 403, 409)}},
)
def analyze_local(
    payload: LocalAnalysisRequest, request: Request, focus: FilePath | None = None
) -> AnalysisResponse:
    """Compare HEAD with the working tree of a trusted local Git repository."""
    settings = getattr(request.app.state, "settings", None)
    if settings is not None:
        require_direct_loopback(request, settings)
    else:
        require_loopback(request)
    try:
        path = Path(payload.repository_path).expanduser()
    except RuntimeError as exc:
        raise AnalysisError(
            400, "invalid_repository", "Cannot expand repository path."
        ) from exc
    try:
        if not path.exists():
            raise AnalysisError(
                404, "repository_not_found", "Repository path does not exist."
            )
        snapshot = load_local_snapshot(path)
    except MergeConflictError as exc:
        raise AnalysisError(
            409, "merge_conflict", "Resolve Git merge conflicts before analysis."
        ) from exc
    except PermissionError as exc:
        raise AnalysisError(
            403, "repository_forbidden", "Cannot access the repository."
        ) from exc
    except ValueError as exc:
        raise AnalysisError(
            400, "invalid_repository", "Expected a Git working tree root."
        ) from exc
    except (OSError, GitError, CalledProcessError) as exc:
        raise AnalysisError(
            400, "repository_read_error", "Could not read the Git working tree."
        ) from exc
    return analyze(snapshot, focus)


@router.post(
    "/analyze/local-snapshot",
    responses={
        **ERRORS,
        **{s: {"model": ErrorResponse} for s in (401, 413, 429, 503, 504)},
    },
)
async def analyze_local_snapshot(
    payload: RemoteSnapshotAnalysisRequest,
    request: Request,
    response: Response,
    focus: FilePath | None = None,
) -> AnalysisResponse:
    """Analyze a validated VS Code local-workspace snapshot in memory without server disk access."""
    settings = request.app.state.settings
    caller = await require_remote_caller(request, settings, always_require_auth=True)
    enforce_rate_limit(caller, settings)
    enforce_snapshot_limits(payload, settings)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    try:
        async with asyncio.timeout(settings.ANALYSIS_TIMEOUT_SECONDS):
            return await run_in_threadpool(analyze, payload, focus)
    except TimeoutError as exc:
        raise AnalysisError(
            504,
            "analysis_timeout",
            "Static analysis timed out before completing.",
        ) from exc
