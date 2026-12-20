import * as vscode from "vscode";

export type GraphLayoutMode = "hierarchical" | "radial";

export interface ExtensionConfig {
  localBackendUrl: string;
  cloudBackendUrl: string;
  analysisApiUrl?: string;
  cloudApiUrl?: string;
  useLocalDevBackends?: boolean;
  autoAnalyzeOnSave: boolean;
  analysisDebounceMs: number;
  requestTimeoutMs: number;
  showInlineDiagnostics: boolean;
  enableAIDiagnosis: boolean;
  graphLayout: GraphLayoutMode;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function validateBackendUrl(
  raw: string,
  fallback: string,
  allowRemoteHttp = false,
): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fallback;
    }
    if (parsed.protocol === "http:" && !allowRemoteHttp && !isLoopbackUrl(parsed.toString())) {
      return fallback;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export function readExtensionConfig(
  cfg: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("dependencyDoctor"),
): ExtensionConfig {
  const useLocalDevBackends = Boolean(cfg.get<boolean>("useLocalDevBackends", false));
  const localOverride = validateBackendUrl(
    cfg.get<string>("localBackendUrl", "http://127.0.0.1:8000"),
    "http://127.0.0.1:8000",
  );
  const cloudOverride = validateBackendUrl(
    cfg.get<string>("cloudBackendUrl", "http://127.0.0.1:8001"),
    "http://127.0.0.1:8001",
  );
  const analysisProd = validateBackendUrl(cfg.get<string>("analysisApiUrl", ""), "");
  const cloudProd = validateBackendUrl(cfg.get<string>("cloudApiUrl", ""), "");

  const localBackendUrl = !useLocalDevBackends && analysisProd ? analysisProd : localOverride;
  const cloudBackendUrl = !useLocalDevBackends && cloudProd ? cloudProd : cloudOverride;
  const debounce = cfg.get<number>("analysisDebounceMs", 1500);
  const timeout = cfg.get<number>("requestTimeoutMs", 120_000);
  const layout = cfg.get<string>("graphLayout", "hierarchical");

  return {
    localBackendUrl,
    cloudBackendUrl,
    analysisApiUrl: analysisProd || undefined,
    cloudApiUrl: cloudProd || undefined,
    useLocalDevBackends,
    autoAnalyzeOnSave: Boolean(cfg.get<boolean>("autoAnalyzeOnSave", false)),
    analysisDebounceMs: Math.min(10_000, Math.max(250, Number.isFinite(debounce) ? debounce : 1500)),
    requestTimeoutMs: Math.min(600_000, Math.max(5_000, Number.isFinite(timeout) ? timeout : 120_000)),
    showInlineDiagnostics: Boolean(cfg.get<boolean>("showInlineDiagnostics", true)),
    enableAIDiagnosis: Boolean(cfg.get<boolean>("enableAIDiagnosis", false)),
    graphLayout: layout === "radial" ? "radial" : "hierarchical",
  };
}
