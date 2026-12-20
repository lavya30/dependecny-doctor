"""FastAPI routes for GitHub pull requests, validation, diffs, and snapshots."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, Path, Query, Response
from pydantic import BaseModel, Field

from cloud.auth.sessions import UserSession
from cloud.dependencies import ServiceContainer, get_authenticated_user_session, get_services
from cloud.github.exceptions import GitHubRateLimitError
from cloud.github.models import (
    AnalyzePullRequestRequest,
    PullRequestAnalysisInput,
    PullRequestCommitsResult,
    PullRequestDiffResult,
    PullRequestFilesResult,
    PullRequestInfo,
    PullRequestValidationResult,
    RepositorySnapshot,
    SnapshotRequest,
)
from cloud.utils.security import cloud_rate_limiter

router = APIRouter(prefix="/github", tags=["pull_requests"])


class PullRequestsListResponse(BaseModel):
    """Response payload for repository pull requests."""

    pull_requests: list[PullRequestInfo] = Field(default_factory=list)
    count: int
    warnings: list[str] = Field(default_factory=list)


async def _resolve_repo_token(
    *,
    services: ServiceContainer,
    session_id: str,
    owner: str,
    repo: str,
    installation_id: int | None,
) -> str:
    """Authorize user access to owner/repo and return the appropriate GitHub token."""
    _, user_token, _ = await services.permission_service.authorize_repository(
        session_id,
        owner,
        repo,
        installation_id=installation_id,
    )
    if installation_id is not None:
        return await services.token_manager.get_token(installation_id)
    return user_token


@router.get("/repositories/{owner}/{repo}/pulls", response_model=PullRequestsListResponse)
async def list_pull_requests(
    owner: str,
    repo: str,
    state: Literal["open", "closed", "all"] = Query(default="open"),
    sort: Literal["created", "updated", "popularity", "long-running"] = Query(default="updated"),
    direction: Literal["asc", "desc"] = Query(default="desc"),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestsListResponse:
    """List pull requests for an authorized repository."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    pulls, warnings = await services.pull_request_service.list_pull_requests(
        owner,
        repo,
        token=token,
        state=state,
        sort=sort,
        direction=direction,
    )
    return PullRequestsListResponse(
        pull_requests=pulls,
        count=len(pulls),
        warnings=warnings,
    )


@router.get("/repositories/{owner}/{repo}/pulls/{number}", response_model=PullRequestInfo)
async def get_pull_request(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestInfo:
    """Retrieve metadata for a specific pull request."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.get_pull_request(
        owner,
        repo,
        number,
        token=token,
    )


@router.get(
    "/repositories/{owner}/{repo}/pulls/{number}/files",
    response_model=PullRequestFilesResult,
)
async def get_pull_request_files(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestFilesResult:
    """Retrieve changed files and diff patches for a pull request."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.list_pull_request_files(
        owner,
        repo,
        number,
        token=token,
    )


@router.get(
    "/repositories/{owner}/{repo}/pulls/{number}/commits",
    response_model=PullRequestCommitsResult,
)
async def get_pull_request_commits(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestCommitsResult:
    """Retrieve commits in a pull request."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.list_pull_request_commits(
        owner,
        repo,
        number,
        token=token,
    )


@router.get(
    "/repositories/{owner}/{repo}/pulls/{number}/diff",
    response_model=PullRequestDiffResult,
)
async def get_pull_request_diff(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestDiffResult:
    """Retrieve consistent commit references and changed-file diff patches for a PR."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.get_pull_request_diff(
        owner,
        repo,
        number,
        token=token,
    )


@router.get(
    "/repositories/{owner}/{repo}/pulls/{number}/validate",
    response_model=PullRequestValidationResult,
)
async def validate_pull_request(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestValidationResult:
    """Validate pull request completeness, consistency, and merge-base resolution."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.validate_pull_request(
        owner,
        repo,
        number,
        token=token,
    )


@router.get(
    "/repositories/{owner}/{repo}/pulls/{number}/analysis-input",
    response_model=PullRequestAnalysisInput,
)
async def get_pull_request_analysis_input(
    owner: str,
    repo: str,
    number: int = Path(gt=0),
    installation_id: int | None = Query(default=None, gt=0),
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> PullRequestAnalysisInput:
    """Prepare the normalized intermediate pull request analysis contract."""
    session, _ = auth
    token = await _resolve_repo_token(
        services=services,
        session_id=session.session_id,
        owner=owner,
        repo=repo,
        installation_id=installation_id,
    )
    return await services.pull_request_service.get_pull_request_analysis_input(
        owner,
        repo,
        number,
        token=token,
    )


@router.post("/snapshot", response_model=RepositorySnapshot)
async def create_pull_request_snapshot(
    payload: SnapshotRequest,
    response: Response,
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> RepositorySnapshot:
    """Retrieve base and head source snapshots for a pull request."""
    _, user_token = auth
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    return await services.repository_fetcher.fetch_pr_snapshot(
        installation_id=payload.installation_id,
        owner=payload.owner,
        repository=payload.repository,
        pull_request_number=payload.pull_request_number,
        user_token=user_token,
        allow_target_base_fallback=payload.allow_target_base_fallback,
    )


@router.post("/analyze")
async def analyze_github_pull_request(
    payload: AnalyzePullRequestRequest,
    response: Response,
    auth: tuple[UserSession, str] = Depends(get_authenticated_user_session),
    services: ServiceContainer = Depends(get_services),
) -> dict[str, Any]:
    """Generate a validated GitHub PR snapshot and execute core static impact analysis."""
    session, user_token = auth
    session_user = getattr(session, "user", None)
    rate_key = f"user:{getattr(session_user, 'id', None) or id(session)}"
    allowed, retry_after = cloud_rate_limiter.check(
        rate_key,
        limit=services.settings.CLOUD_RATE_LIMIT_REQUESTS,
        window_seconds=services.settings.CLOUD_RATE_LIMIT_WINDOW_SECONDS,
    )
    if not allowed:
        raise GitHubRateLimitError(
            "Cloud analysis rate limit exceeded. Wait before retrying.",
            retry_after=retry_after,
        )
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    snapshot = await services.repository_fetcher.fetch_pr_snapshot(
        installation_id=payload.installation_id,
        owner=payload.owner,
        repository=payload.repository,
        pull_request_number=payload.pull_request_number,
        user_token=user_token,
        allow_target_base_fallback=payload.allow_target_base_fallback,
    )
    return await services.analysis_adapter.analyze_snapshot(
        snapshot,
        focus=payload.focus,
        require_complete=True,
    )
