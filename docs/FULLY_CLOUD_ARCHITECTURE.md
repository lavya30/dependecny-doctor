# Dependency Doctor — Fully AWS-Hosted Architecture

## Overview

Dependency Doctor runs in a zero-local-Python architecture: developers install only the VS Code extension (`dependency-doctor-0.1.0.vsix`). Both the Analysis backend (`backend.main:app` on `127.0.0.1:8000`) and the Cloud/GitHub backend (`cloud.main:app` on `127.0.0.1:8001`) run under `systemd` on Amazon Linux 2023 behind an HTTPS Nginx reverse proxy.

```text
Developer Workstation (VS Code Extension Only — No Python)
 ├── Local Workspace Mode:
 │     1. LocalSnapshotCollector inspects local Git + saved JS/TS files
 │     2. Excludes .env*, keys, node_modules, .git, .venv, binaries
 │     3. Modal upload consent -> POST https://<domain>/analysis/analyze/local-snapshot
 │     4. Optional AI Diagnosis   -> POST https://<domain>/analysis/agent/diagnose
 └── GitHub PR Mode:
       1. PKCE OAuth via https://<domain>/cloud/auth/github (+ loopback callback)
       2. Repo/PR calls         -> https://<domain>/cloud/github/...
       3. Optional AI Diagnosis -> https://<domain>/cloud/agent/diagnose
                 │
                 ▼ (HTTPS :443, public internet -> EC2 Nginx)
Amazon Linux 2023 EC2 (3.107.71.191)
 ├── /analysis/ -> 127.0.0.1:8000 (dependency-doctor-analysis.service, backend.main:app)
 │                    └─ Verifies Bearer session via 127.0.0.1:8001/auth/me
 ├── /cloud/    -> 127.0.0.1:8001 (dependency-doctor.service, cloud.main:app)
 └── Google Gemini API (explicit /agent/diagnose requests only; no Amazon Bedrock)
```

## Components

1. **Extension Host** (`extension/src/`):
   - [localSnapshotCollector.ts](file:///d:/dependecny-doctor/extension/src/services/localSnapshotCollector.ts): Reads `HEAD`, index, staged renames, and saved worktree files using Git + Node filesystem checks (`fs.lstatSync` symlink rejection + realpath containment), enforcing sensitive-file and size exclusions cleanly before upload.
   - [apiService.ts](file:///d:/dependecny-doctor/extension/src/services/apiService.ts) & [configuration.ts](file:///d:/dependecny-doctor/extension/src/types/configuration.ts): Preserves `/analysis` and `/cloud` path prefixes, rejects insecure remote HTTP URLs, enforces modal consent before remote auth or workspace upload, and supports `useLocalDevBackends` for local debugging.
2. **Analysis Backend** (`127.0.0.1:8000` -> `/analysis/`):
   - `POST /analyze/local-snapshot` ([backend/routes/local.py](file:///d:/dependecny-doctor/backend/routes/local.py)) analyzes uploaded workspace snapshots strictly in memory with Tree-sitter + NetworkX.
   - `POST /analyze/local` (server-disk path route) is blocked (`403 local_only`) whenever `APP_ENV=production` or Nginx proxy headers are present.
3. **Cloud Backend** (`127.0.0.1:8001` -> `/cloud/`):
   - Handles PKCE GitHub App OAuth, installation tokens, authorized repository/PR retrieval, snapshot generation, and static + Gemini diagnosis (`/github/analyze`, `/agent/diagnose`).
4. **AI Diagnosis** ([cloud/agents/doctor_agent.py](file:///d:/dependecny-doctor/cloud/agents/doctor_agent.py)):
   - Uses Google Gemini (`gemini-3.5-flash-lite` via `google-genai`) exclusively on AWS; keys never ship inside the extension VSIX.
