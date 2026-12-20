import * as vscode from "vscode";
import { AIDiagnosisUIStatus, AIDiagnosisViewModel, AIStateSnapshot } from "../types/ai";
import {
  AnalysisLifecycleState,
  AnalysisMode,
  AnalysisViewModel,
  AuthState,
  BackendHealthSnapshot,
  WorkspaceOption,
} from "../types/analysis";
import { ExtensionConfig, readExtensionConfig } from "../types/configuration";
import { PullRequestInfo, RepositoryInfo } from "../types/github";
import { ExtensionStateSnapshot } from "../types/messages";

function defaultAIState(enabled: boolean): AIStateSnapshot {
  return { status: enabled ? "idle" : "disabled" };
}

export class AnalysisStateService implements vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<ExtensionStateSnapshot>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  private state: ExtensionStateSnapshot;
  private activeAnalysisController: AbortController | null = null;
  private activeAIController: AbortController | null = null;
  private activeRepoController: AbortController | null = null;
  private activePrController: AbortController | null = null;
  private analysisSeq = 0;
  private aiSeq = 0;

  constructor(initialConfig: ExtensionConfig = readExtensionConfig(), trusted = true) {
    this.state = {
      mode: "local",
      trusted,
      health: {
        local: { state: "disconnected", url: initialConfig.localBackendUrl },
        cloud: { state: "disconnected", url: initialConfig.cloudBackendUrl },
      },
      auth: { status: "signed_out" },
      workspaces: [],
      repositories: [],
      repositoriesLoading: false,
      pullRequests: [],
      pullRequestsLoading: false,
      pullRequestStateFilter: "open",
      analysisStatus: "idle",
      aiState: defaultAIState(initialConfig.enableAIDiagnosis),
      enableAIDiagnosis: initialConfig.enableAIDiagnosis,
      graphLayout: initialConfig.graphLayout,
    };
  }

  public dispose(): void {
    this.cancelAnalysis();
    this.cancelAI();
    this.activeRepoController?.abort();
    this.activePrController?.abort();
    this.onDidChangeEmitter.dispose();
  }

  public getSnapshot(): ExtensionStateSnapshot {
    return { ...this.state };
  }

  public setTrusted(trusted: boolean): void {
    this.state = { ...this.state, trusted };
    this.emit();
  }

  public applyConfig(config: ExtensionConfig): void {
    let nextAiState = this.state.aiState;
    if (!config.enableAIDiagnosis) {
      this.cancelAI();
      nextAiState = { status: "disabled", result: this.state.aiState.result };
    } else if (this.state.aiState.status === "disabled") {
      nextAiState = { status: "idle", result: this.state.aiState.result };
    }

    this.state = {
      ...this.state,
      enableAIDiagnosis: config.enableAIDiagnosis,
      graphLayout: config.graphLayout,
      aiState: nextAiState,
      health: {
        local: { ...this.state.health.local, url: config.localBackendUrl },
        cloud: { ...this.state.health.cloud, url: config.cloudBackendUrl },
      },
    };
    this.emit();
  }

  public setMode(mode: AnalysisMode): void {
    if (this.state.mode === mode) {
      return;
    }
    this.cancelAnalysis();
    this.cancelAI();
    const keepResult = this.state.analysisResult?.source === mode ? this.state.analysisResult : undefined;
    const keepAi =
      keepResult && this.state.aiState.result?.analysisId === keepResult.id
        ? this.state.aiState
        : defaultAIState(this.state.enableAIDiagnosis);

    this.state = {
      ...this.state,
      mode,
      analysisResult: keepResult,
      analysisStatus: keepResult ? (keepResult.complete ? "success" : "incomplete") : "idle",
      analysisError: undefined,
      aiState: keepAi,
      selectedNodeId: undefined,
    };
    this.emit();
  }

  public setHealth(health: BackendHealthSnapshot): void {
    this.state = { ...this.state, health };
    this.emit();
  }

  public setAuth(auth: AuthState): void {
    if (auth.status === "signed_out") {
      this.activeRepoController?.abort();
      this.activePrController?.abort();
      const clearResult = this.state.analysisResult?.source === "github";
      if (clearResult) {
        this.cancelAI();
      }
      this.state = {
        ...this.state,
        auth,
        repositories: [],
        repositoriesLoading: false,
        repositoriesError: undefined,
        selectedRepository: undefined,
        pullRequests: [],
        pullRequestsLoading: false,
        pullRequestsError: undefined,
        selectedPullRequest: undefined,
        analysisResult: clearResult ? undefined : this.state.analysisResult,
        analysisStatus: clearResult ? "idle" : this.state.analysisStatus,
        aiState: clearResult ? defaultAIState(this.state.enableAIDiagnosis) : this.state.aiState,
      };
    } else {
      this.state = { ...this.state, auth };
    }
    this.emit();
  }

  public setWorkspaces(workspaces: WorkspaceOption[]): void {
    const stillValid = workspaces.some((w) => w.path === this.state.selectedWorkspacePath);
    const defaultWorkspace =
      (stillValid ? this.state.selectedWorkspacePath : undefined) ??
      workspaces.find((w) => w.isGitRepo)?.path ??
      workspaces[0]?.path;

    this.state = {
      ...this.state,
      workspaces,
      selectedWorkspacePath: defaultWorkspace,
    };
    this.emit();
  }

  public selectWorkspace(workspacePath: string): void {
    if (this.state.selectedWorkspacePath === workspacePath) {
      return;
    }
    const resultMatches =
      this.state.analysisResult?.source === "local" &&
      this.state.analysisResult.repositoryRoot === workspacePath;
    if (!resultMatches) {
      this.cancelAI();
    }
    this.state = {
      ...this.state,
      selectedWorkspacePath: workspacePath,
      analysisResult: resultMatches ? this.state.analysisResult : undefined,
      analysisStatus: resultMatches ? this.state.analysisStatus : "idle",
      analysisError: undefined,
      aiState: resultMatches ? this.state.aiState : defaultAIState(this.state.enableAIDiagnosis),
      selectedNodeId: undefined,
    };
    this.emit();
  }

  public beginRepositoryLoad(): AbortSignal {
    this.activeRepoController?.abort();
    this.activeRepoController = new AbortController();
    this.state = {
      ...this.state,
      repositoriesLoading: true,
      repositoriesError: undefined,
    };
    this.emit();
    return this.activeRepoController.signal;
  }

  public setRepositoriesResult(repositories: RepositoryInfo[], error?: string): void {
    const stillSelected = repositories.find((r) => r.full_name === this.state.selectedRepository?.full_name);
    this.state = {
      ...this.state,
      repositories,
      repositoriesLoading: false,
      repositoriesError: error,
      selectedRepository: stillSelected,
    };
    this.emit();
  }

  public selectRepository(fullName: string): RepositoryInfo | undefined {
    const repo = this.state.repositories.find((r) => r.full_name === fullName);
    if (!repo || repo.full_name === this.state.selectedRepository?.full_name) {
      return repo;
    }
    this.activePrController?.abort();
    if (this.state.mode === "github") {
      this.cancelAnalysis();
      this.cancelAI();
    }
    const clearResult = this.state.analysisResult?.source === "github";
    this.state = {
      ...this.state,
      selectedRepository: repo,
      pullRequests: [],
      pullRequestsError: undefined,
      selectedPullRequest: undefined,
      analysisResult: clearResult ? undefined : this.state.analysisResult,
      analysisStatus: clearResult ? "idle" : this.state.analysisStatus,
      analysisError: undefined,
      aiState: clearResult ? defaultAIState(this.state.enableAIDiagnosis) : this.state.aiState,
      selectedNodeId: undefined,
    };
    this.emit();
    return repo;
  }

  public beginPullRequestLoad(stateFilter?: "open" | "closed" | "all"): AbortSignal {
    this.activePrController?.abort();
    this.activePrController = new AbortController();
    this.state = {
      ...this.state,
      pullRequestStateFilter: stateFilter ?? this.state.pullRequestStateFilter,
      pullRequestsLoading: true,
      pullRequestsError: undefined,
    };
    this.emit();
    return this.activePrController.signal;
  }

  public setPullRequestsResult(pullRequests: PullRequestInfo[], error?: string): void {
    const existing = pullRequests.find((pr) => pr.number === this.state.selectedPullRequest?.number);
    this.state = {
      ...this.state,
      pullRequests,
      pullRequestsLoading: false,
      pullRequestsError: error,
      selectedPullRequest: existing,
    };
    this.emit();
  }

  public selectPullRequest(prNumber: number): PullRequestInfo | undefined {
    const pr = this.state.pullRequests.find((item) => item.number === prNumber);
    if (!pr) {
      return undefined;
    }
    const matchesResult =
      this.state.analysisResult?.source === "github" &&
      this.state.analysisResult.repository === this.state.selectedRepository?.full_name &&
      this.state.analysisResult.pullRequestNumber === prNumber;

    const headChanged =
      matchesResult && this.state.analysisResult && this.state.analysisResult.headRef !== pr.head_sha;

    const nextAiState: AIStateSnapshot = matchesResult
      ? headChanged && this.state.aiState.result
        ? {
            ...this.state.aiState,
            status: "stale",
            result: { ...this.state.aiState.result, stale: true },
          }
        : this.state.aiState
      : this.state.analysisResult?.source === "github"
        ? defaultAIState(this.state.enableAIDiagnosis)
        : this.state.aiState;

    this.state = {
      ...this.state,
      selectedPullRequest: pr,
      analysisResult: matchesResult
        ? headChanged && this.state.analysisResult
          ? { ...this.state.analysisResult, stale: true }
          : this.state.analysisResult
        : this.state.analysisResult?.source === "github"
          ? undefined
          : this.state.analysisResult,
      analysisStatus: matchesResult ? this.state.analysisStatus : "idle",
      analysisError: undefined,
      aiState: nextAiState,
      selectedNodeId: undefined,
    };
    this.emit();
    return pr;
  }

  public beginAnalysis(
    stage: string,
    status: AnalysisLifecycleState = "analyzing",
  ): { requestId: number; signal: AbortSignal } {
    this.activeAnalysisController?.abort();
    this.activeAnalysisController = new AbortController();
    this.analysisSeq += 1;
    this.cancelAI();
    this.state = {
      ...this.state,
      analysisStatus: status,
      analysisStage: stage,
      analysisError: undefined,
    };
    this.emit();
    return { requestId: this.analysisSeq, signal: this.activeAnalysisController.signal };
  }

  public setAnalysisStage(
    requestId: number,
    stage: string,
    status?: AnalysisLifecycleState,
  ): boolean {
    if (requestId !== this.analysisSeq) {
      return false;
    }
    this.state = {
      ...this.state,
      analysisStatus: status ?? this.state.analysisStatus,
      analysisStage: stage,
    };
    this.emit();
    return true;
  }

  public completeAnalysis(requestId: number, result: AnalysisViewModel): boolean {
    if (requestId !== this.analysisSeq) {
      return false;
    }
    this.activeAnalysisController = null;
    const status: AnalysisLifecycleState = result.complete ? "success" : "incomplete";
    this.state = {
      ...this.state,
      mode: result.source,
      analysisStatus: status,
      analysisStage: undefined,
      analysisError: undefined,
      analysisResult: result,
      aiState: defaultAIState(this.state.enableAIDiagnosis),
      // Start at an actionable call site, even if the first change was a deletion.
      selectedNodeId:
        result.impactedFiles.find((impact) => impact.evidence.length > 0)?.path ??
        result.directFiles[0] ??
        result.changedFiles[0]?.path ??
        result.nodes[0]?.id,
    };
    this.emit();
    return true;
  }

  public failAnalysis(requestId: number, message: string, cancelled = false): boolean {
    if (requestId !== this.analysisSeq) {
      return false;
    }
    this.activeAnalysisController = null;
    this.state = {
      ...this.state,
      analysisStatus: cancelled ? "cancelled" : "error",
      analysisStage: undefined,
      analysisError: cancelled ? undefined : message,
    };
    this.emit();
    return true;
  }

  public cancelAnalysis(): void {
    if (this.activeAnalysisController) {
      this.analysisSeq += 1;
      this.activeAnalysisController.abort();
      this.activeAnalysisController = null;
      this.state = {
        ...this.state,
        analysisStatus: "cancelled",
        analysisStage: undefined,
      };
      this.emit();
    }
  }

  public clearAnalysis(): void {
    this.cancelAnalysis();
    this.cancelAI();
    this.state = {
      ...this.state,
      analysisStatus: "idle",
      analysisStage: undefined,
      analysisError: undefined,
      analysisResult: undefined,
      aiState: defaultAIState(this.state.enableAIDiagnosis),
      selectedNodeId: undefined,
    };
    this.emit();
  }

  public beginAI(
    stage = "Generating evidence-based AI diagnosis...",
  ): { requestId: number; signal: AbortSignal } {
    this.activeAIController?.abort();
    this.activeAIController = new AbortController();
    this.aiSeq += 1;
    this.state = {
      ...this.state,
      aiState: {
        status: "loading",
        stage,
        result: this.state.aiState.result,
      },
    };
    this.emit();
    return { requestId: this.aiSeq, signal: this.activeAIController.signal };
  }

  public completeAI(
    requestId: number,
    analysisId: string,
    result: AIDiagnosisViewModel,
  ): boolean {
    if (requestId !== this.aiSeq || this.state.analysisResult?.id !== analysisId) {
      return false;
    }
    this.activeAIController = null;

    let status: AIDiagnosisUIStatus;
    let error: string | undefined;

    if (result.backendStatus === "disabled") {
      status = "disabled";
      error = "Backend AI_ENABLED is false. Enable AI_ENABLED=true in the backend .env to invoke Gemini.";
    } else if (result.backendStatus === "unavailable" || result.backendStatus === "timeout" || result.backendStatus === "invalid_response") {
      status = result.backendStatus === "unavailable" ? "unavailable" : "error";
      error =
        result.backendStatus === "timeout"
          ? "AI diagnosis timed out on the backend. Static analysis remains valid."
          : result.backendStatus === "invalid_response"
            ? "Gemini returned an unvalidated response and was safely rejected."
            : "AI diagnosis service is currently unavailable (check GEMINI_API_KEY, model access, and Gemini configuration).";
    } else {
      status = result.stale ? "stale" : "success";
    }

    this.state = {
      ...this.state,
      aiState: {
        status,
        error,
        result,
      },
    };
    this.emit();
    return true;
  }

  public failAI(
    requestId: number,
    message: string,
    status: AIDiagnosisUIStatus = "error",
  ): boolean {
    if (requestId !== this.aiSeq) {
      return false;
    }
    this.activeAIController = null;
    this.state = {
      ...this.state,
      aiState: {
        status,
        error: status === "cancelled" ? undefined : message,
        result: this.state.aiState.result,
      },
    };
    this.emit();
    return true;
  }

  public cancelAI(): void {
    if (this.activeAIController) {
      this.aiSeq += 1;
      this.activeAIController.abort();
      this.activeAIController = null;
      this.state = {
        ...this.state,
        aiState: {
          status: this.state.enableAIDiagnosis ? "cancelled" : "disabled",
          result: this.state.aiState.result,
        },
      };
      this.emit();
    }
  }

  public markLocalResultStale(): void {
    if (
      this.state.analysisResult?.source === "local" &&
      !this.state.analysisResult.stale
    ) {
      const nextAi: AIStateSnapshot = this.state.aiState.result
        ? {
            ...this.state.aiState,
            status: "stale",
            result: { ...this.state.aiState.result, stale: true },
          }
        : this.state.aiState;
      this.state = {
        ...this.state,
        analysisResult: {
          ...this.state.analysisResult,
          stale: true,
        },
        aiState: nextAi,
      };
      this.emit();
    }
  }

  public selectNode(nodeId?: string): void {
    this.state = { ...this.state, selectedNodeId: nodeId };
    this.emit();
  }

  private emit(): void {
    this.onDidChangeEmitter.fire(this.getSnapshot());
  }
}
