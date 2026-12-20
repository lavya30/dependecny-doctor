"""HTTP boundary for the local analyzer. No cloud runtime or credentials required."""

from pathlib import PurePosixPath, PureWindowsPath
from typing import Annotated, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    NonNegativeInt,
    PositiveInt,
    StringConstraints,
    TypeAdapter,
    model_validator,
)

from backend.models.analysis_report import AnalysisReport
from backend.models.graph import DependencyGraph


def relative_path(value: str) -> str:
    if (
        "\x00" in value
        or "\\" in value
        or PureWindowsPath(value).drive
        or any(part in ("", ".", "..") for part in value.split("/"))
    ):
        raise ValueError("Expected a repository-relative POSIX path")
    return value


FilePath = Annotated[str, AfterValidator(relative_path)]
NonBlank = Annotated[str, StringConstraints(min_length=1, pattern=r"\S")]

_EXCLUDED_DIR_PARTS = frozenset(
    {
        ".git",
        "node_modules",
        "dist",
        "build",
        "coverage",
        ".venv",
        "venv",
        "__pycache__",
        ".next",
        ".nuxt",
        ".pytest_cache",
        ".mypy_cache",
        ".aws",
        "secrets",
        "out",
    }
)
_SUPPORTED_SOURCE_SUFFIXES = frozenset(
    {".js", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".json"}
)
_SENSITIVE_FILENAMES = frozenset(
    {
        ".env",
        ".npmrc",
        ".pypirc",
        ".netrc",
        "id_rsa",
        "id_ed25519",
        "package-lock.json",
        "credentials.json",
        "secrets.json",
    }
)


def safe_workspace_name(value: str) -> str:
    cleaned = value.strip()
    if (
        not cleaned
        or "\x00" in cleaned
        or "/" in cleaned
        or "\\" in cleaned
        or ":" in cleaned
        or cleaned in {".", ".."}
    ):
        raise ValueError("Repository identifier must be a workspace name, not a filesystem path")
    return cleaned


def validate_safe_remote_source_path(value: str) -> str:
    path = relative_path(value)
    posix = PurePosixPath(path.lower())
    name = posix.name
    if (
        name in _SENSITIVE_FILENAMES
        or name.startswith(".env.")
        or name.endswith((".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".min.js"))
        or "secret" in name
        or "credential" in name
        or bool(_EXCLUDED_DIR_PARTS.intersection(posix.parts[:-1]))
        or posix.suffix not in _SUPPORTED_SOURCE_SUFFIXES
    ):
        raise ValueError(f"Rejected unsupported or sensitive path in remote snapshot: {path}")
    return path


WorkspaceName = Annotated[str, AfterValidator(safe_workspace_name)]
RemoteSourcePath = Annotated[str, AfterValidator(validate_safe_remote_source_path)]


class RequestModel(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class LocalAnalysisRequest(RequestModel):
    repository_path: str = Field(
        description="Git working tree root on the backend machine.",
        pattern=r"^[^\x00]*[^\s\x00][^\x00]*$",
    )


class GitHubChange(RequestModel):
    path: FilePath
    status: Literal[
        "added",
        "modified",
        "renamed",
        "deleted",
        "removed",
        "copied",
        "changed",
        "unchanged",
    ]
    previous_path: FilePath | None = None
    additions: NonNegativeInt = 0
    deletions: NonNegativeInt = 0
    patch: str | None = None
    patch_available: bool = True

    @model_validator(mode="after")
    def check_rename(self) -> Self:
        if self.status == "renamed" and (
            not self.previous_path or self.previous_path == self.path
        ):
            raise ValueError("Renamed files need a distinct previous_path")
        return self


class GitHubMetadata(RequestModel):
    total_files: NonNegativeInt
    base_files_count: NonNegativeInt
    head_files_count: NonNegativeInt
    changed_files_count: NonNegativeInt
    snapshot_complete: bool
    comparison_mode: Literal["merge_base", "target_base_fallback"] = "merge_base"
    warnings: list[str]
    skipped_files: list[FilePath] = Field(default_factory=list)
    repository_size_kb: NonNegativeInt | None = None
    tree_truncated: bool = False
    files_truncated: bool = False


class GitHubAnalysisRequest(RequestModel):
    """The JSON returned by Developer 2's POST /github/snapshot."""

    source: Literal["github"]
    repository: str = Field(pattern=r"^[^/\s]+/[^/\s]+$")
    pull_request_number: PositiveInt
    base_ref: NonBlank
    head_ref: NonBlank
    target_base_ref: NonBlank
    changed_files: list[GitHubChange]
    base_files: dict[FilePath, str]
    head_files: dict[FilePath, str]
    metadata: GitHubMetadata

    @model_validator(mode="after")
    def validate_snapshot(self) -> Self:
        meta = self.metadata
        if (
            meta.base_files_count != len(self.base_files)
            or meta.head_files_count != len(self.head_files)
            or meta.changed_files_count != len(self.changed_files)
            or meta.total_files != len(self.base_files.keys() | self.head_files.keys())
        ):
            raise ValueError("Snapshot counts do not match the supplied files")
        if meta.snapshot_complete and (meta.tree_truncated or meta.files_truncated):
            raise ValueError("Truncated snapshots must be marked incomplete")
        if len({file.path for file in self.changed_files}) != len(self.changed_files):
            raise ValueError("Duplicate changed file path")
        return self


class RemoteSnapshotMetadata(RequestModel):
    total_files: NonNegativeInt
    base_files_count: NonNegativeInt
    head_files_count: NonNegativeInt
    changed_files_count: NonNegativeInt
    snapshot_complete: bool
    comparison_mode: Literal["working_tree"] = "working_tree"
    warnings: list[str]
    skipped_files: list[FilePath] = Field(default_factory=list)
    tree_truncated: bool = False
    files_truncated: bool = False


class RemoteSnapshotAnalysisRequest(RequestModel):
    """Self-contained workspace snapshot collected in VS Code for AWS static analysis."""

    source: Literal["local"] = "local"
    repository: WorkspaceName
    base_ref: NonBlank
    head_ref: NonBlank = "WORKTREE"
    changed_files: list[GitHubChange]
    base_files: dict[RemoteSourcePath, str]
    head_files: dict[RemoteSourcePath, str]
    metadata: RemoteSnapshotMetadata

    @model_validator(mode="after")
    def validate_remote_snapshot(self) -> Self:
        meta = self.metadata
        if (
            meta.base_files_count != len(self.base_files)
            or meta.head_files_count != len(self.head_files)
            or meta.changed_files_count != len(self.changed_files)
            or meta.total_files != len(self.base_files.keys() | self.head_files.keys())
        ):
            raise ValueError("Snapshot counts do not match the supplied files")
        if meta.snapshot_complete and (meta.tree_truncated or meta.files_truncated):
            raise ValueError("Truncated snapshots must be marked incomplete")
        if len({file.path for file in self.changed_files}) != len(self.changed_files):
            raise ValueError("Duplicate changed file path")
        for item in self.changed_files:
            validate_safe_remote_source_path(item.path)
            if item.previous_path:
                validate_safe_remote_source_path(item.previous_path)
        for files in (self.base_files, self.head_files):
            for path, content in files.items():
                if "\x00" in content:
                    raise ValueError(f"Binary content is not allowed in {path}")
        return self


analysis_request = TypeAdapter(LocalAnalysisRequest | GitHubAnalysisRequest)
remote_analysis_request = TypeAdapter(RemoteSnapshotAnalysisRequest)


class AnalysisResponse(BaseModel):
    source: Literal["local", "github"]
    repository: str
    base_ref: str
    head_ref: str
    pull_request_number: int | None
    graph: DependencyGraph
    analysis: AnalysisReport


class ErrorResponse(BaseModel):
    error: str
    detail: str
