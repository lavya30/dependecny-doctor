# Dependency Doctor — Security & Source-Code Privacy Controls

## 1. Local Workspace Collection & Privacy Filters

When running Local Workspace analysis against AWS ([localSnapshotCollector.ts](file:///d:/dependecny-doctor/extension/src/services/localSnapshotCollector.ts) and [api.py](file:///d:/dependecny-doctor/backend/models/api.py)):
- **Explicit Modal Consent**: Before uploading saved workspace files over HTTPS to a remote backend, VS Code displays a modal confirmation specifying the destination origin and excluded file types. Cancelling aborts with zero network transmission.
- **Client + Server Exclusion Lists**: Both the VS Code collector and Pydantic backend validation exclude and reject:
  - `.env`, `.env.*`
  - `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`
  - `node_modules/`, `.git/`, `.venv/`, `venv/`, `__pycache__/`, `dist/`, `build/`, `.next/`, `.nuxt/`, `coverage/`, `out/`, `.aws/`, `secrets/`
  - `credentials.json`, `secrets.json`, filenames containing `secret` or `credential`, `package-lock.json`, `*.min.js`
  - Symlinks, path escapes outside workspace root, binary files (`\x00`), and unsupported file extensions
- **No Workstation Paths Transmitted**: `repository` contains only the folder basename (`path.basename(rootPath)`); paths inside `base_files` / `head_files` are strictly repository-relative POSIX paths.
- **In-Memory Only & Non-Executing**: Uploaded snapshots are parsed solely with Tree-sitter AST + NetworkX in memory (`Cache-Control: no-store`). No uploaded code is ever executed or written to disk on EC2.

## 2. Authentication, Transport & Reverse Proxy Security

- **TLS-Only Remote URLs**: [configuration.ts](file:///d:/dependecny-doctor/extension/src/types/configuration.ts) rejects insecure non-loopback `http://` URLs (`https://` required for remote backends).
- **Authenticated Analysis & Rate Limits**: Both `/analysis/analyze/local-snapshot` and `/analysis/agent/diagnose` verify the GitHub user session (`Authorization: Bearer <token>`) against `cloud` (`127.0.0.1:8001/auth/me`) and enforce per-user sliding-window rate limits (`429 rate_limit_exceeded`), payload caps (`413`), and timeouts (`504`).
- **Nginx & Systemd Isolation**: Ports `8000` and `8001` listen strictly on `127.0.0.1`; direct path-based `POST /analyze/local` rejects proxied/production traffic (`403 local_only`). Nginx strips `Authorization` / `Cookie` / OAuth query params from access logs and attaches HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
- **Log Redaction**: [cloud/utils/security.py](file:///d:/dependecny-doctor/cloud/utils/security.py) masks PEM keys, Bearer/GitHub tokens, JWTs, and Google Gemini `AIza...` keys from logs and sanitized JSON error payloads.
- **No Secrets in VSIX**: [.vscodeignore](file:///d:/dependecny-doctor/extension/.vscodeignore) excludes `.env*`, `*.pem`, `*.key`, `*.py`, `.venv/`, `tests/`, and `node_modules/`.
