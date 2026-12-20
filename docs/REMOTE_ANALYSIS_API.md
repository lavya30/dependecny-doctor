# Dependency Doctor — Remote Workspace Analysis API (`POST /analyze/local-snapshot`)

## Authentication & Rate Limiting

All remote workspace analysis and AI diagnosis endpoints require a valid GitHub OAuth session bearer token issued by `cloud.main:app` (`/cloud/auth/extension/exchange`):

```http
Authorization: Bearer <session_token>
```

- Missing/invalid/expired tokens return `401 authentication_required`.
- Requests exceeding `ANALYSIS_RATE_LIMIT_REQUESTS` (default `30` per `60s` per user) return `429 rate_limit_exceeded`.
- Requests exceeding `ANALYSIS_TIMEOUT_SECONDS` (default `60s`) return `504 analysis_timeout`.
- Requests exceeding `SNAPSHOT_MAX_FILES` (`2000`), `SNAPSHOT_MAX_FILE_KB` (`1024`), or `SNAPSHOT_MAX_TOTAL_MB` (`25`) return `413 snapshot_too_large`.

---

## Endpoint: `POST /analysis/analyze/local-snapshot`

Optional query parameter: `?focus=<relative/posix/path.ts>`

### Request Body (`RemoteSnapshotAnalysisRequest`)

Strict schema (`extra="forbid"`):
- `source`: `"local"`
- `repository`: workspace folder name only (must not contain `/`, `\`, `:`, or `..`)
- `base_ref`: base Git commit SHA (`HEAD`) or `"EMPTY"`
- `head_ref`: `"WORKTREE"`
- `changed_files`: array of `{ path, status ("added" | "modified" | "renamed" | "removed"), previous_path?, additions, deletions, patch, patch_available }`
- `base_files`: map of POSIX relative path → UTF-8 file text (`HEAD` baseline)
- `head_files`: map of POSIX relative path → UTF-8 file text (saved working tree)
- `metadata`: `{ total_files, base_files_count, head_files_count, changed_files_count, snapshot_complete, comparison_mode: "working_tree", warnings, skipped_files, tree_truncated, files_truncated }`

### Server-Side Rejection Rules (`422 invalid_request`)

- Absolute paths, Windows drive letters (`C:\...`), `..` traversal, null bytes
- Blocked directories (`.git`, `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`, `build`, `coverage`, `.aws`, `secrets`, `out`)
- Sensitive files (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `package-lock.json`, `*secret*`, `*credential*`)
- Unsupported extensions (allowed: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.json`)
- Binary (`\x00`) bytes or mismatched file counts

### Response (`AnalysisResponse`)

Identical contract to [shared/schemas/analysis-response.json](file:///d:/dependecny-doctor/shared/schemas/analysis-response.json), containing `source`, `repository`, `base_ref`, `head_ref`, `pull_request_number: null`, `graph`, and `analysis` (`risk`, `changes`, `impacts`, `direct_files`, `indirect_files`, `blast_radius`, `complete`, `issues`).

### Optional AI Diagnosis (`POST /analysis/agent/diagnose`)

Accepts the same `RemoteSnapshotAnalysisRequest` body (plus `Authorization: Bearer <session_token>`), runs static analysis in memory, sends only minimized case metadata (`cloud/agents/prompts.py`) to Google Gemini, and returns `DiagnosisResponse`.
