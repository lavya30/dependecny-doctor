"""Centralized Pydantic Settings configuration for the Dependency Doctor cloud backend."""

from __future__ import annotations

import secrets
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import SettingsConfigDict

from cloud.agents.settings import AgentSettings

CLOUD_DIR: Path = Path(__file__).resolve().parent
PROJECT_ROOT: Path = CLOUD_DIR.parent


class ConfigurationError(RuntimeError):
    """Raised when required runtime configuration is missing or invalid."""


class Settings(AgentSettings):
    """Application settings loaded from environment variables and .env files."""

    model_config = SettingsConfigDict(
        env_file=(str(PROJECT_ROOT / ".env"), str(CLOUD_DIR / ".env")),
        env_file_encoding="utf-8-sig",
        extra="ignore",
        case_sensitive=False,
    )

    # GitHub App Credentials
    GITHUB_APP_ID: str | None = None
    GITHUB_CLIENT_ID: str | None = None
    GITHUB_CLIENT_SECRET: SecretStr | None = None
    GITHUB_APP_SLUG: str | None = None
    GITHUB_INSTALLATION_ID: int | None = None
    GITHUB_PRIVATE_KEY_PATH: str | None = None
    GITHUB_WEBHOOK_SECRET: SecretStr | None = None

    # GitHub Endpoints & Callback
    GITHUB_API_URL: str = "https://api.github.com"
    GITHUB_OAUTH_URL: str = "https://github.com"
    GITHUB_API_VERSION: str = "2022-11-28"
    GITHUB_CALLBACK_URL: str = "http://127.0.0.1:8001/auth/github/callback"

    # Environment & Deployment Mode
    APP_ENV: str = "development"
    ENABLE_DOCS: bool = True
    ANALYSIS_IN_PROCESS: bool = False
    PUBLIC_API_URL: str | None = None

    # Server Settings
    CLOUD_API_HOST: str = "127.0.0.1"
    CLOUD_API_PORT: int = 8001
    LOCAL_API_URL: str = "http://127.0.0.1:8000"
    CORS_ALLOWED_ORIGINS: list[str] = Field(
        default_factory=lambda: [
            "http://127.0.0.1:8000",
            "http://localhost:8000",
            "http://127.0.0.1:8001",
            "http://localhost:8001",
        ]
    )

    # Session & Security
    SESSION_SECRET: SecretStr | None = None
    SESSION_EXPIRY_MINUTES: int = Field(default=60, ge=1, le=10080)

    # Limits & Timeouts
    GITHUB_REQUEST_TIMEOUT: float = Field(default=30.0, gt=0.0, le=300.0)
    MAX_REPOSITORY_SIZE_MB: int = Field(default=50, ge=1, le=1000)
    MAX_SOURCE_FILE_SIZE_KB: int = Field(default=512, ge=1, le=10240)
    MAX_SOURCE_FILES: int = Field(default=2000, ge=1, le=50000)
    MAX_TREE_ENTRIES: int = Field(default=20000, ge=10, le=200000)
    SNAPSHOT_FETCH_CONCURRENCY: int = Field(default=8, ge=1, le=32)
    SNAPSHOT_MAX_RETRIES: int = Field(default=2, ge=0, le=5)
    SNAPSHOT_OPERATION_TIMEOUT: float = Field(default=120.0, gt=0.0, le=600.0)
    CLOUD_RATE_LIMIT_REQUESTS: int = Field(default=30, ge=1, le=1000)
    CLOUD_RATE_LIMIT_WINDOW_SECONDS: int = Field(default=60, ge=1, le=3600)
    LOG_LEVEL: str = "INFO"

    _ephemeral_session_secret: str | None = None

    @field_validator(
        "GITHUB_APP_ID",
        "GITHUB_CLIENT_ID",
        "GITHUB_APP_SLUG",
        "GITHUB_PRIVATE_KEY_PATH",
        "GEMINI_MODEL_ID",
        "PUBLIC_API_URL",
        mode="before",
    )
    @classmethod
    def _empty_str_to_none(cls, value: Any) -> Any:
        if isinstance(value, str) and not value.strip():
            return None
        return value.strip() if isinstance(value, str) else value

    @field_validator("GITHUB_INSTALLATION_ID", mode="before")
    @classmethod
    def _parse_optional_int(cls, value: Any) -> Any:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        return value

    @field_validator(
        "GITHUB_CLIENT_SECRET",
        "SESSION_SECRET",
        "GITHUB_WEBHOOK_SECRET",
        "GEMINI_API_KEY",
        mode="before",
    )
    @classmethod
    def _empty_secret_to_none(cls, value: Any) -> Any:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("GITHUB_API_URL", "GITHUB_OAUTH_URL")
    @classmethod
    def _validate_https_url(cls, value: str) -> str:
        cleaned = value.strip().rstrip("/")
        parsed = urlparse(cleaned)
        if parsed.scheme.lower() != "https" or not parsed.netloc:
            raise ValueError(f"URL '{value}' must be a valid HTTPS URL.")
        return cleaned

    @field_validator("PUBLIC_API_URL")
    @classmethod
    def _validate_optional_http_or_https_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return cls._validate_http_or_https_url(value)

    @field_validator("CORS_ALLOWED_ORIGINS", mode="before")
    @classmethod
    def _parse_cors_origins(cls, value: Any) -> Any:
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return []
            if not stripped.startswith("["):
                return [item.strip().rstrip("/") for item in stripped.split(",") if item.strip()]
        return value

    def get_cors_allowed_origins(self) -> list[str]:
        """Return configured CORS origins, appending PUBLIC_API_URL origin when set."""
        origins = [origin.rstrip("/") for origin in self.CORS_ALLOWED_ORIGINS if origin]
        if self.PUBLIC_API_URL:
            parsed = urlparse(self.PUBLIC_API_URL)
            if parsed.scheme and parsed.netloc:
                public_origin = f"{parsed.scheme}://{parsed.netloc}"
                if public_origin not in origins:
                    origins.append(public_origin)
        return origins

    @field_validator("GITHUB_CALLBACK_URL", "LOCAL_API_URL")
    @classmethod
    def _validate_http_or_https_url(cls, value: str) -> str:
        cleaned = value.strip().rstrip("/")
        parsed = urlparse(cleaned)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
            raise ValueError(f"URL '{value}' must be a valid HTTP/HTTPS URL.")
        return cleaned

    def get_allowed_github_hosts(self) -> set[str]:
        """Return approved GitHub API and download hosts."""
        hosts = {
            "api.github.com",
            "github.com",
            "uploads.github.com",
            "codeload.github.com",
            "objects.githubusercontent.com",
            "raw.githubusercontent.com",
        }
        for url in (self.GITHUB_API_URL, self.GITHUB_OAUTH_URL):
            host = urlparse(url).hostname
            if host:
                hosts.add(host.lower())
        return hosts

    def resolve_private_key_path(self) -> Path:
        """Resolve GITHUB_PRIVATE_KEY_PATH independently of current working directory."""
        if not self.GITHUB_PRIVATE_KEY_PATH:
            raise ConfigurationError(
                "GITHUB_PRIVATE_KEY_PATH is not configured. Set it in cloud/.env or project .env."
            )

        raw = Path(self.GITHUB_PRIVATE_KEY_PATH).expanduser()
        candidates: list[Path]
        if raw.is_absolute():
            candidates = [raw]
        else:
            candidates = [
                (CLOUD_DIR / raw).resolve(),
                (PROJECT_ROOT / raw).resolve(),
                raw.resolve(),
            ]

        for candidate in candidates:
            if candidate.is_file():
                return candidate

        raise ConfigurationError(
            f"GitHub App private key file was not found at configured path '{self.GITHUB_PRIVATE_KEY_PATH}'."
        )

    def get_github_app_issuer(self) -> str:
        """Return the GitHub App issuer identifier (App ID or Client ID)."""
        issuer = self.GITHUB_APP_ID or self.GITHUB_CLIENT_ID
        if not issuer:
            raise ConfigurationError(
                "GITHUB_APP_ID (or GITHUB_CLIENT_ID) must be configured for GitHub App authentication."
            )
        return issuer

    def require_oauth_credentials(self) -> tuple[str, str]:
        """Validate and return GitHub OAuth client_id and client_secret."""
        if not self.GITHUB_CLIENT_ID:
            raise ConfigurationError("GITHUB_CLIENT_ID is not configured.")
        if not self.GITHUB_CLIENT_SECRET or not self.GITHUB_CLIENT_SECRET.get_secret_value():
            raise ConfigurationError("GITHUB_CLIENT_SECRET is not configured.")
        return self.GITHUB_CLIENT_ID, self.GITHUB_CLIENT_SECRET.get_secret_value()

    def get_session_secret(self) -> str:
        """Return the configured session secret or a process-local fallback for development."""
        if self.SESSION_SECRET and self.SESSION_SECRET.get_secret_value():
            return self.SESSION_SECRET.get_secret_value()
        if self._ephemeral_session_secret is None:
            object.__setattr__(self, "_ephemeral_session_secret", secrets.token_urlsafe(32))
        return self._ephemeral_session_secret  # type: ignore[return-value]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached application Settings."""
    return Settings()


def clear_settings_cache() -> None:
    """Clear the cached Settings instance (useful in tests)."""
    get_settings.cache_clear()
