import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisService } from "../../src/services/analysisService";
import { AnalysisStateService } from "../../src/services/analysisStateService";
import { ApiService } from "../../src/services/apiService";
import { AuthenticationService } from "../../src/services/authenticationService";
import { BackendHealthService } from "../../src/services/backendHealthService";
import { DependencyDoctorController } from "../../src/services/controller";
import { GithubService } from "../../src/services/githubService";
import { LocalSnapshotCollector } from "../../src/services/localSnapshotCollector";
import { WorkspaceService } from "../../src/services/workspaceService";
import { readExtensionConfig, validateBackendUrl } from "../../src/types/configuration";
import { SECRET_SESSION_TOKEN_KEY } from "../../src/utils/constants";
import { SYNTHETIC_SIX_FILE_RESPONSE } from "../fixtures/syntheticAnalysisFixture";

describe("AWS-hosted migration: configuration, URL routing, snapshot collection & upload consent", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("supports HTTPS production URLs with path prefixes and rejects insecure remote HTTP", () => {
    expect(validateBackendUrl("https://api.example.com/analysis/", "")).toBe(
      "https://api.example.com/analysis",
    );
    expect(validateBackendUrl("http://3.107.71.191/analysis", "")).toBe("");
    expect(validateBackendUrl("http://127.0.0.1:8000", "")).toBe("http://127.0.0.1:8000");

    const prodCfg = readExtensionConfig({
      get: <T>(key: string, def: T): T => {
        if (key === "analysisApiUrl") return "https://api.example.com/analysis/" as T;
        if (key === "cloudApiUrl") return "https://api.example.com/cloud/" as T;
        if (key === "useLocalDevBackends") return false as T;
        return def;
      },
    } as never);
    expect(prodCfg.localBackendUrl).toBe("https://api.example.com/analysis");
    expect(prodCfg.cloudBackendUrl).toBe("https://api.example.com/cloud");

    const devOverrideCfg = readExtensionConfig({
      get: <T>(key: string, def: T): T => {
        if (key === "analysisApiUrl") return "https://api.example.com/analysis" as T;
        if (key === "cloudApiUrl") return "https://api.example.com/cloud" as T;
        if (key === "useLocalDevBackends") return true as T;
        return def;
      },
    } as never);
    expect(devOverrideCfg.localBackendUrl).toBe("http://127.0.0.1:8000");
    expect(devOverrideCfg.cloudBackendUrl).toBe("http://127.0.0.1:8001");
  });

  it("preserves /analysis and /cloud base path prefixes in ApiService requests", async () => {
    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: "ok", service: "analysis", version: "1.0.0" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const api = new ApiService();
    await api.getJson({
      baseUrl: "https://api.example.com/analysis",
      path: "/health",
      timeoutMs: 3000,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.com/analysis/health",
      expect.any(Object),
    );
  });

  it("collects local workspace snapshots without Python and excludes secrets, node_modules, and binaries", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dd-collector-"));
    tempDirs.push(repo);

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "node_modules/fake"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/auth.ts"),
      "export function getUser() { return { user_id: 1 }; }\n",
    );
    fs.writeFileSync(
      path.join(repo, "src/checkout.ts"),
      "import { getUser } from './auth';\nexport function run() { return getUser().user_id; }\n",
    );

    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo });
    execFileSync("git", ["add", "src/auth.ts", "src/checkout.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

    // Saved uncommitted modifications + untracked secret files that must be excluded
    fs.writeFileSync(
      path.join(repo, "src/auth.ts"),
      "export function getUser() { return { customer_id: 1 }; }\n",
    );
    fs.writeFileSync(path.join(repo, "src/helper.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(repo, ".env"), "GEMINI_API_KEY=secret\n");
    fs.writeFileSync(path.join(repo, ".env.production"), "TOKEN=secret\n");
    fs.writeFileSync(path.join(repo, "dep.pem"), "-----BEGIN PRIVATE KEY-----");
    fs.writeFileSync(path.join(repo, "secrets.json"), '{"apiKey":"bad"}');
    fs.writeFileSync(path.join(repo, "node_modules/fake/index.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(repo, "src/binary.ts"), Buffer.from([65, 0, 66]));

    const collector = new LocalSnapshotCollector();
    const collected = await collector.collect(repo);

    expect(collected.payload.source).toBe("local");
    expect(collected.payload.repository).toBe(path.basename(repo));
    expect(collected.payload.repository).not.toContain(path.sep);
    expect(collected.payload.head_ref).toBe("WORKTREE");
    expect(Object.keys(collected.payload.head_files)).toContain("src/auth.ts");
    expect(Object.keys(collected.payload.head_files)).toContain("src/checkout.ts");
    expect(Object.keys(collected.payload.head_files)).toContain("src/helper.ts");
    for (const forbidden of [
      ".env",
      ".env.production",
      "dep.pem",
      "secrets.json",
      "node_modules/fake/index.js",
      "src/binary.ts",
    ]) {
      expect(collected.payload.head_files[forbidden]).toBeUndefined();
      expect(collected.payload.base_files[forbidden]).toBeUndefined();
    }
    expect(collected.excludedSensitiveCount).toBeGreaterThanOrEqual(4);
    expect(collected.payload.changed_files.map((c) => c.path)).toEqual(
      expect.arrayContaining(["src/auth.ts", "src/helper.ts"]),
    );
  });

  it("requires auth and explicit AWS upload consent before transmitting remote workspace snapshots", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dd-ctrl-remote-"));
    tempDirs.push(repo);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const a = 1;\n");
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo });
    execFileSync("git", ["add", "src/auth.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const a = 2;\n");

    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: <T>(key: string, def: T): T => {
        if (key === "analysisApiUrl") return "https://api.example.com/analysis" as T;
        if (key === "cloudApiUrl") return "https://api.example.com/cloud" as T;
        return def;
      },
    } as never);

    const postedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        postedUrls.push(url);
        if (url.endsWith("/health")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: "ok", service: "analysis", version: "1.0.0" }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ ...SYNTHETIC_SIX_FILE_RESPONSE, source: "local", pull_request_number: null }),
        };
      }),
    );

    let sessionToken: string | undefined;
    const secrets = {
      get: vi.fn(async (k: string) => (k === SECRET_SESSION_TOKEN_KEY ? sessionToken : undefined)),
      store: vi.fn(),
      delete: vi.fn(),
      keys: vi.fn(async () => []),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const api = new ApiService();
    const auth = new AuthenticationService(secrets as never, api);
    const workspaceSvc = new WorkspaceService();
    vi.spyOn(workspaceSvc, "listWorkspaces").mockReturnValue([
      { id: repo, name: "shop", path: repo, isGitRepo: true, hasUnsavedFiles: false },
    ]);
    const state = new AnalysisStateService(readExtensionConfig(), true);
    state.setWorkspaces([
      { id: repo, name: "shop", path: repo, isGitRepo: true, hasUnsavedFiles: false },
    ]);
    state.selectWorkspace(repo);

    const controller = new DependencyDoctorController(
      state,
      new BackendHealthService(api),
      auth,
      new GithubService(api, auth, async () => true),
      new AnalysisService(api, auth, async () => true),
      workspaceSvc,
    );

    // 1. Signed out -> blocked with auth required, zero snapshot uploads
    await controller.analyzeLocal(false);
    expect(postedUrls.some((u) => u.includes("/analyze/local-snapshot"))).toBe(false);
    expect(state.getSnapshot().analysisError).toContain("Authentication required");

    // 2. Signed in, declines AWS upload consent -> zero snapshot uploads
    sessionToken = "session-token-123";
    vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValueOnce(undefined);
    await controller.analyzeLocal(false);
    expect(postedUrls.some((u) => u.includes("/analyze/local-snapshot"))).toBe(false);

    // 3. Approves AWS upload consent -> posts snapshot to /analysis/analyze/local-snapshot
    vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValueOnce(
      "Upload and Analyze" as never,
    );
    await controller.analyzeLocal(false);
    expect(postedUrls).toContain("https://api.example.com/analysis/analyze/local-snapshot");
    expect(state.getSnapshot().analysisStatus).toBe("success");
    expect(state.getSnapshot().analysisResult?.source).toBe("local");
  });
});
