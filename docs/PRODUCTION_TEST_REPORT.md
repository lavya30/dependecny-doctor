# Dependency Doctor — Production Migration Test Report

All automated checks below were executed on **2026-12-20** after implementing the AWS-hosted architecture migration.

## 1. Python Backend & Security Test Suite (`pytest -q`)

Command:
```powershell
.\.venv\Scripts\python.exe -m pytest -q
```
Result: **207 passed in 27.63s**

Includes [test_remote_snapshot_api.py](file:///d:/dependecny-doctor/tests/integration/test_remote_snapshot_api.py):
- `test_remote_snapshot_requires_auth_and_blocks_local_disk_route`: Verifies unauthenticated `POST /analyze/local-snapshot` returns `401 authentication_required` and proxied `POST /analyze/local` returns `403 local_only`.
- `test_concurrent_users_remote_snapshot_and_rate_limit`: Verifies two concurrent authenticated users running `/analyze/local-snapshot` simultaneously get accurate direct/indirect impact results (`src/checkout.ts` direct, `src/orders.ts` indirect, blast radius `2`), invalidated sessions after simulated server restart return `401`, and exceeding `ANALYSIS_RATE_LIMIT_REQUESTS` triggers `429 rate_limit_exceeded`.
- `test_rejects_sensitive_traversal_and_binary_snapshots`: Verifies `422` rejection for `../secret.ts`, Windows `C:\...` path, `.env`, `.env.production`, `certs/server.pem`, `node_modules/pkg/index.js`, `package-lock.json`, and binary `\x00` content.
- `test_remote_snapshot_size_limits_and_timeout`: Verifies `413 snapshot_too_large` and `504 analysis_timeout`.
- `test_remote_snapshot_gemini_diagnosis`: Verifies mocked `POST /agent/diagnose` with `RemoteSnapshotAnalysisRequest` returns `ai.status == "ok"` and validated findings.

Also verified in [test_production_config.py](file:///d:/dependecny-doctor/tests/unit/test_production_config.py):
- `APP_ENV=production`, `PUBLIC_API_URL`, `ENABLE_DOCS=False`, `ANALYSIS_IN_PROCESS=True`, and Gemini `AIza...` log masking.

## 2. VS Code Extension Typecheck, Lint, Tests & VSIX Packaging

Command:
```powershell
npm --prefix extension run typecheck
npm --prefix extension run lint
npm --prefix extension run test
npm --prefix extension run package
```
Results:
- **TypeScript (`tsc --noEmit`)**: Passed (extension host + React webview).
- **ESLint**: Passed (0 errors, 0 warnings).
- **Extension Host Vitest (`vitest run`)**: **7 test files, 30 passed** (including [remoteWorkspaceMigration.test.ts](file:///d:/dependecny-doctor/extension/tests/unit/remoteWorkspaceMigration.test.ts) exercising real `LocalSnapshotCollector` against a Git repo without Python, verifying exclusion of `.env`, `.env.production`, `dep.pem`, `secrets.json`, `node_modules`, and binary files, `/analysis` & `/cloud` URL prefix preservation, HTTPS enforcement, modal AWS upload consent rejection/approval, and `validating -> uploading -> analyzing -> success` lifecycle).
- **Webview Vitest (`vitest run`)**: **1 test file, 12 passed** ([components.test.tsx](file:///d:/dependecny-doctor/extension/webview/src/__tests__/components.test.tsx)).
- **VSIX Package**: Built cleanly at [dependency-doctor-0.1.0.vsix](file:///d:/dependecny-doctor/extension/dependency-doctor-0.1.0.vsix) (**12 files, 179.88 KB** — contains only compiled extension bundle, React webview assets, manifest, and icons; no Python, `.venv`, `.env`, or `.pem` files).

## 3. Not Executed Here (Requires Target EC2 Host)

- **Live EC2 deployment on `3.107.71.191`**: Per instructions, code was prepared locally without SSHing to EC2, deploying systemd units/Nginx, provisioning DNS/TLS certificates, or altering Git branches. Verify `/analysis/health`, `/cloud/health`, and HTTPS OAuth on Amazon Linux 2023 after copying the updated code, `.env`, systemd units, and Nginx config.
