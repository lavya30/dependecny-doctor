"""Security helpers for URL validation, input sanitization, and secret redaction."""

from __future__ import annotations

import hmac
import re
import threading
import time
from collections import defaultdict, deque
from collections.abc import Iterable
from urllib.parse import urlparse

DEFAULT_ALLOWED_GITHUB_HOSTS: frozenset[str] = frozenset(
    {
        "api.github.com",
        "github.com",
        "uploads.github.com",
        "codeload.github.com",
        "objects.githubusercontent.com",
        "raw.githubusercontent.com",
    }
)

# GitHub owner/repo names allow alphanumerics, hyphens, underscores, and dots (not '.' or '..').
_GITHUB_OWNER_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
_GITHUB_REPO_RE = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
_GITHUB_REF_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\s?#]")

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            re.DOTALL,
        ),
        "[REDACTED_PRIVATE_KEY]",
    ),
    (
        re.compile(r"(?i)(authorization\s*[:=]\s*(?:bearer|token)\s+)[^\s,;\"']+"),
        r"\1[REDACTED]",
    ),
    (
        re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b"),
        "[REDACTED_GITHUB_TOKEN]",
    ),
    (
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{10,}\b"),
        "[REDACTED_GITHUB_PAT]",
    ),
    (
        re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
        "[REDACTED_JWT]",
    ),
    (
        re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
        "[REDACTED_GEMINI_API_KEY]",
    ),
)


def redact_secrets(text: str) -> str:
    """Mask tokens, JWTs, and PEM private keys in log or error strings."""
    if not text:
        return text
    masked = text
    for pattern, replacement in _SECRET_PATTERNS:
        masked = pattern.sub(replacement, masked)
    return masked


def constant_time_equals(left: str, right: str) -> bool:
    """Compare two secret strings in constant time."""
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


class CloudRateLimiter:
    """Thread-safe sliding-window rate limiter keyed by authenticated user."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._events: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str, *, limit: int, window_seconds: int) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - max(1, window_seconds)
        with self._lock:
            bucket = self._events[key]
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= max(1, limit):
                retry_after = max(1, int(bucket[0] + window_seconds - now) + 1)
                return False, retry_after
            bucket.append(now)
        return True, 0

    def reset(self) -> None:
        with self._lock:
            self._events.clear()


cloud_rate_limiter = CloudRateLimiter()


def validate_github_url(
    url: str,
    allowed_hosts: Iterable[str] | None = None,
    *,
    require_https: bool = True,
) -> str:
    """Validate that an outbound URL targets an approved GitHub host over HTTPS."""
    if not url or not isinstance(url, str):
        raise ValueError("Outbound URL must be a non-empty string.")

    parsed = urlparse(url.strip())
    scheme = parsed.scheme.lower()
    if require_https and scheme != "https":
        raise ValueError(f"Outbound GitHub URL must use HTTPS, got '{scheme or 'none'}'.")
    if not require_https and scheme not in {"http", "https"}:
        raise ValueError(f"Unsupported URL scheme '{scheme}'.")

    if parsed.username or parsed.password:
        raise ValueError("Outbound URL must not contain embedded credentials.")

    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("Outbound URL is missing a hostname.")

    hosts = {h.lower() for h in (allowed_hosts or DEFAULT_ALLOWED_GITHUB_HOSTS)}
    if host not in hosts:
        raise ValueError(f"Untrusted outbound host '{host}' is not allowed.")

    return url.strip()


def validate_github_identifier(value: str, kind: str = "identifier") -> str:
    """Validate a GitHub owner or repository name against path traversal or injection."""
    if not value or not isinstance(value, str):
        raise ValueError(f"GitHub {kind} must be a non-empty string.")

    cleaned = value.strip()
    if cleaned in {".", ".."} or "/" in cleaned or "\\" in cleaned:
        raise ValueError(f"Invalid GitHub {kind}: contains path separator or traversal.")
    if _GITHUB_REF_CONTROL_RE.search(cleaned):
        raise ValueError(f"Invalid GitHub {kind}: contains disallowed characters.")

    if kind == "owner":
        # Allow enterprise/bot-style names containing underscores too, but reject invalid chars.
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", cleaned):
            raise ValueError(f"Invalid GitHub owner '{cleaned}'.")
    elif kind == "repository":
        if not _GITHUB_REPO_RE.match(cleaned):
            raise ValueError(f"Invalid GitHub repository '{cleaned}'.")
    else:
        if not _GITHUB_OWNER_RE.match(cleaned) and not _GITHUB_REPO_RE.match(cleaned):
            raise ValueError(f"Invalid GitHub {kind} '{cleaned}'.")

    return cleaned


def sanitize_repo_path(path: str) -> str:
    """Validate and normalize a repository-relative POSIX path from GitHub."""
    if not path or not isinstance(path, str):
        raise ValueError("Repository file path must be a non-empty string.")
    if "\x00" in path:
        raise ValueError("Repository file path contains null byte.")

    normalized = path.replace("\\", "/").lstrip("/")
    parts = [part for part in normalized.split("/") if part != ""]
    if not parts or any(part in {".", ".."} for part in parts):
        raise ValueError(f"Unsafe repository file path '{path}'.")

    return "/".join(parts)
