"""Settings for the Dependency Doctor analysis backend."""

from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import SettingsConfigDict

from cloud.agents.settings import AgentSettings


class Settings(AgentSettings):
    model_config = SettingsConfigDict(
        env_file=Path(__file__).resolve().parents[1] / ".env",
        env_file_encoding="utf-8",
        extra="ignore",  # The cloud module shares the root .env.
    )

    APP_NAME: str = "DependencyDoctor"
    APP_ENV: str = "development"
    DEBUG: bool = False
    ENABLE_DOCS: bool = True
    BACKEND_HOST: str = "127.0.0.1"
    BACKEND_PORT: int = Field(default=8000, ge=1, le=65535)
    PUBLIC_API_URL: str | None = None
    CORS_ALLOWED_ORIGINS: list[str] = Field(default_factory=list)

    SNAPSHOT_MAX_FILES: int = Field(default=2000, ge=1)
    SNAPSHOT_MAX_FILE_KB: int = Field(default=1024, ge=1)
    SNAPSHOT_MAX_TOTAL_MB: int = Field(default=25, ge=1, le=200)
    ANALYSIS_TIMEOUT_SECONDS: float = Field(default=60.0, gt=0.0, le=300.0)
    ANALYSIS_RATE_LIMIT_REQUESTS: int = Field(default=30, ge=1, le=1000)
    ANALYSIS_RATE_LIMIT_WINDOW_SECONDS: int = Field(default=60, ge=1, le=3600)

    REQUIRE_REMOTE_AUTH: bool | None = None
    ANALYSIS_API_TOKEN: SecretStr | None = None
    CLOUD_AUTH_VERIFY_URL: str = "http://127.0.0.1:8001/auth/me"

    @field_validator("PUBLIC_API_URL", "ANALYSIS_API_TOKEN", mode="before")
    @classmethod
    def _empty_to_none(cls, value: Any) -> Any:
        if isinstance(value, str) and not value.strip():
            return None
        return value.strip() if isinstance(value, str) else value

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
        origins = [origin.rstrip("/") for origin in self.CORS_ALLOWED_ORIGINS if origin]
        if self.PUBLIC_API_URL:
            parsed = urlparse(self.PUBLIC_API_URL)
            if parsed.scheme and parsed.netloc:
                public_origin = f"{parsed.scheme}://{parsed.netloc}"
                if public_origin not in origins:
                    origins.append(public_origin)
        return origins
