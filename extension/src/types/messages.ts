import { AIStateSnapshot } from "./ai";
import {
  AnalysisLifecycleState,
  AnalysisMode,
  AnalysisViewModel,
  AuthState,
  BackendHealthSnapshot,
  DiagnosisFinding,
  WorkspaceOption,
} from "./analysis";
import { GraphLayoutMode } from "./configuration";
import { PullRequestInfo, RepositoryInfo } from "./github";

export interface ExtensionStateSnapshot {
  mode: AnalysisMode;
  trusted: boolean;
  health: BackendHealthSnapshot;
  auth: AuthState;
  workspaces: WorkspaceOption[];
  selectedWorkspacePath?: string;
  repositories: RepositoryInfo[];
  repositoriesLoading: boolean;
  repositoriesError?: string;
  selectedRepository?: RepositoryInfo;
  pullRequests: PullRequestInfo[];
  pullRequestsLoading: boolean;
  pullRequestsError?: string;
  pullRequestStateFilter: "open" | "closed" | "all";
  selectedPullRequest?: PullRequestInfo;
  analysisStatus: AnalysisLifecycleState;
  analysisStage?: string;
  analysisError?: string;
  analysisResult?: AnalysisViewModel;
  aiState: AIStateSnapshot;
  selectedNodeId?: string;
  enableAIDiagnosis: boolean;
  graphLayout: GraphLayoutMode;
}

export type WebviewToExtensionMessage =
  | { type: "ready" }
  | { type: "setMode"; mode: AnalysisMode }
  | { type: "checkBackend" }
  | { type: "connectGithub" }
  | { type: "disconnectGithub" }
  | { type: "openGithubAppSetup" }
  | { type: "selectWorkspace"; path: string }
  | { type: "refreshWorkspaces" }
  | { type: "loadRepositories" }
  | { type: "selectRepository"; fullName: string }
  | { type: "loadPullRequests"; state?: "open" | "closed" | "all" }
  | { type: "selectPullRequest"; number: number }
  | { type: "analyzeLocal"; saveDirty?: boolean }
  | { type: "analyzePullRequest" }
  | { type: "cancelAnalysis" }
  | { type: "refreshAnalysis" }
  | { type: "clearAnalysis" }
  | { type: "openGraph" }
  | { type: "selectNode"; nodeId?: string }
  | { type: "openFile"; nodeId: string; line?: number }
  | { type: "openExternalUrl"; url: string }
  | { type: "diagnoseWithAI" }
  | { type: "cancelAI" }
  | { type: "openAISettings" }
  | { type: "openSettings" }
  | { type: "copyTestSuggestion"; text: string }
  | { type: "previewFix"; finding: DiagnosisFinding }
  | { type: "applyFix"; finding: DiagnosisFinding };

export type ExtensionToWebviewMessage = {
  type: "stateUpdate";
  state: ExtensionStateSnapshot;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseWebviewMessage(raw: unknown): WebviewToExtensionMessage | null {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return null;
  }

  switch (raw.type) {
    case "ready":
    case "checkBackend":
    case "connectGithub":
    case "disconnectGithub":
    case "openGithubAppSetup":
    case "refreshWorkspaces":
    case "loadRepositories":
    case "analyzePullRequest":
    case "cancelAnalysis":
    case "refreshAnalysis":
    case "clearAnalysis":
    case "openGraph":
    case "diagnoseWithAI":
    case "cancelAI":
    case "openAISettings":
    case "openSettings":
      return { type: raw.type };

    case "setMode":
      if (raw.mode === "local" || raw.mode === "github") {
        return { type: "setMode", mode: raw.mode };
      }
      return null;

    case "selectWorkspace":
      if (typeof raw.path === "string" && raw.path.trim().length > 0) {
        return { type: "selectWorkspace", path: raw.path };
      }
      return null;

    case "selectRepository":
      if (typeof raw.fullName === "string" && /^[^/\s]+\/[^/\s]+$/.test(raw.fullName)) {
        return { type: "selectRepository", fullName: raw.fullName };
      }
      return null;

    case "loadPullRequests":
      if (
        raw.state === undefined ||
        raw.state === "open" ||
        raw.state === "closed" ||
        raw.state === "all"
      ) {
        return { type: "loadPullRequests", state: raw.state };
      }
      return null;

    case "selectPullRequest":
      if (typeof raw.number === "number" && Number.isInteger(raw.number) && raw.number > 0) {
        return { type: "selectPullRequest", number: raw.number };
      }
      return null;

    case "analyzeLocal":
      return { type: "analyzeLocal", saveDirty: Boolean(raw.saveDirty) };

    case "selectNode":
      if (raw.nodeId === undefined || typeof raw.nodeId === "string") {
        return { type: "selectNode", nodeId: raw.nodeId };
      }
      return null;

    case "openFile":
      if (typeof raw.nodeId === "string" && raw.nodeId.length > 0) {
        const line =
          typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0
            ? raw.line
            : undefined;
        return { type: "openFile", nodeId: raw.nodeId, line };
      }
      return null;

    case "openExternalUrl":
      if (typeof raw.url === "string" && raw.url.trim().length > 0) {
        return { type: "openExternalUrl", url: raw.url };
      }
      return null;

    case "copyTestSuggestion":
      if (typeof raw.text === "string" && raw.text.length > 0 && raw.text.length <= 4000) {
        return { type: "copyTestSuggestion", text: raw.text };
      }
      return null;

    case "previewFix":
    case "applyFix":
      if (
        isRecord(raw.finding) &&
        typeof raw.finding.path === "string" &&
        typeof raw.finding.suggested_fix === "string"
      ) {
        return {
          type: raw.type,
          finding: raw.finding as unknown as DiagnosisFinding,
        };
      }
      return null;

    default:
      return null;
  }
}
