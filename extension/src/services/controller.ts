import * as vscode from "vscode";
import { DiagnosisFinding } from "../types/analysis";
import { isLoopbackUrl, readExtensionConfig } from "../types/configuration";
import { WebviewToExtensionMessage } from "../types/messages";
import { DependencyDoctorError, toUserErrorMessage } from "../utils/errors";
import { logger } from "../utils/logger";
import { AiService } from "./aiService";
import { AnalysisService } from "./analysisService";
import { AnalysisStateService } from "./analysisStateService";
import { AuthenticationService } from "./authenticationService";
import { BackendHealthService } from "./backendHealthService";
import { FixService } from "./fixService";
import { GithubService } from "./githubService";
import { LocalSnapshotCollector } from "./localSnapshotCollector";
import { getBackendStartupCommand } from "./pythonService";
import { WorkspaceService } from "./workspaceService";

export class DependencyDoctorController implements vscode.Disposable {
  private openGraphPanelCallback: (() => void) | undefined;
  private healthCheckInFlight: Promise<void> | null = null;
  private healthPollTimer: NodeJS.Timeout | undefined;
  private readonly approvedUploadOrigins = new Set<string>();
  private disposed = false;

  constructor(
    private readonly state: AnalysisStateService,
    private readonly healthService: BackendHealthService,
    private readonly authService: AuthenticationService,
    private readonly githubService: GithubService,
    private readonly analysisService: AnalysisService,
    private readonly workspaceService: WorkspaceService,
    private readonly aiService?: AiService,
    private readonly fixService?: FixService,
    private readonly snapshotCollector: LocalSnapshotCollector = new LocalSnapshotCollector(),
  ) {}

  public dispose(): void {
    this.disposed = true;
    if (this.healthPollTimer) {
      clearInterval(this.healthPollTimer);
      this.healthPollTimer = undefined;
    }
  }

  public setOpenGraphPanelCallback(cb: () => void): void {
    this.openGraphPanelCallback = cb;
  }

  public async initialize(): Promise<void> {
    this.refreshWorkspaces();
    const config = readExtensionConfig();
    this.state.applyConfig(config);

    await this.checkBackendHealth(true);
    this.startPeriodicHealthChecks();
  }

  public startPeriodicHealthChecks(intervalMs = 20_000): void {
    if (this.healthPollTimer || this.disposed) {
      return;
    }
    this.healthPollTimer = setInterval(() => {
      if (!this.disposed) {
        void this.checkBackendHealth(false);
      }
    }, intervalMs);
  }

  public refreshWorkspaces(): void {
    const workspaces = this.workspaceService.listWorkspaces();
    this.state.setWorkspaces(workspaces);
  }

  public async checkBackendHealth(showConnecting = false): Promise<void> {
    if (this.healthCheckInFlight) {
      return this.healthCheckInFlight;
    }

    const run = async (): Promise<void> => {
      const config = readExtensionConfig();
      const current = this.state.getSnapshot().health;
      if (
        showConnecting ||
        current.local.state === "disconnected" ||
        current.cloud.state === "disconnected"
      ) {
        this.state.setHealth({
          local:
            current.local.state === "connected" && !showConnecting
              ? current.local
              : { ...current.local, state: "connecting", url: config.localBackendUrl },
          cloud:
            current.cloud.state === "connected" && !showConnecting
              ? current.cloud
              : { ...current.cloud, state: "connecting", url: config.cloudBackendUrl },
        });
      }

      const health = await this.healthService.checkAll(config);
      if (this.disposed) {
        return;
      }
      this.state.setHealth(health);

      if (
        health.cloud.state === "connected" &&
        this.state.getSnapshot().auth.status === "signed_out"
      ) {
        const authState = await this.authService.restoreSession(config);
        if (!this.disposed) {
          this.state.setAuth(authState);
          if (authState.status === "authenticated") {
            await this.loadRepositories();
          }
        }
      }
    };

    this.healthCheckInFlight = run().finally(() => {
      this.healthCheckInFlight = null;
    });
    return this.healthCheckInFlight;
  }

  public async connectGithub(): Promise<void> {
    const config = readExtensionConfig();
    const cloudHealth = await this.healthService.checkCloud(config.cloudBackendUrl);
    if (cloudHealth.state !== "connected") {
      this.state.setHealth({ ...this.state.getSnapshot().health, cloud: cloudHealth });
      void this.promptBackendUnavailable("cloud", config.cloudBackendUrl);
      return;
    }

    this.state.setAuth({ status: "signing_in" });
    try {
      const authState = await this.authService.connectGithub(config);
      this.state.setAuth(authState);
      this.state.setMode("github");
      if (authState.status === "authenticated") {
        vscode.window.showInformationMessage(
          `Dependency Doctor: Connected to GitHub as @${authState.user?.login ?? "user"}.`,
        );
        await this.loadRepositories();
      }
    } catch (err) {
      this.state.setAuth({ status: "signed_out" });
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        return;
      }
      const message = toUserErrorMessage(err, "GitHub authentication failed.");
      logger.error("GitHub connection failed", err);
      vscode.window.showErrorMessage(`Dependency Doctor: ${message}`);
    }
  }

  public async disconnectGithub(): Promise<void> {
    const config = readExtensionConfig();
    const nextAuth = await this.authService.disconnectGithub(config);
    this.state.setAuth(nextAuth);
    vscode.window.showInformationMessage("Dependency Doctor: Disconnected from GitHub.");
  }

  public async openGithubAppSetup(): Promise<void> {
    const config = readExtensionConfig();
    try {
      const setupUrl = await this.githubService.getInstallationSetupUrl(config);
      await this.workspaceService.openTrustedExternalUrl(setupUrl);
    } catch (err) {
      vscode.window.showErrorMessage(
        `Dependency Doctor: ${toUserErrorMessage(err, "Could not open GitHub App setup.")}`,
      );
    }
  }

  public async loadRepositories(): Promise<void> {
    if (this.state.getSnapshot().auth.status !== "authenticated") {
      return;
    }
    const config = readExtensionConfig();
    const signal = this.state.beginRepositoryLoad();
    try {
      const { repositories } = await this.githubService.listRepositories(config, signal);
      this.state.setRepositoriesResult(repositories);
    } catch (err) {
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        return;
      }
      if (err instanceof DependencyDoctorError && err.statusCode === 401) {
        await this.authService.clearStoredToken();
        this.state.setAuth({ status: "signed_out" });
      }
      const msg = toUserErrorMessage(err, "Failed to load repositories.");
      logger.error("Failed to load repositories", err);
      this.state.setRepositoriesResult([], msg);
    }
  }

  public async selectRepository(fullName: string): Promise<void> {
    const repo = this.state.selectRepository(fullName);
    if (repo) {
      await this.loadPullRequests();
    }
  }

  public async loadPullRequests(stateFilter?: "open" | "closed" | "all"): Promise<void> {
    const snap = this.state.getSnapshot();
    const repo = snap.selectedRepository;
    if (!repo || snap.auth.status !== "authenticated") {
      return;
    }

    const config = readExtensionConfig();
    const filter = stateFilter ?? snap.pullRequestStateFilter;
    const signal = this.state.beginPullRequestLoad(filter);

    try {
      const { pullRequests } = await this.githubService.listPullRequests(
        config,
        repo.owner,
        repo.name,
        filter,
        signal,
      );
      this.state.setPullRequestsResult(pullRequests);
    } catch (err) {
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        return;
      }
      const msg = toUserErrorMessage(err, "Failed to load pull requests.");
      logger.error("Failed to load pull requests", err);
      this.state.setPullRequestsResult([], msg);
    }
  }

  public async selectPullRequest(prNumber: number): Promise<void> {
    const snap = this.state.getSnapshot();
    const repo = snap.selectedRepository;
    this.state.selectPullRequest(prNumber);
    if (!repo || snap.auth.status !== "authenticated") {
      return;
    }

    // Fetch detailed PR metadata (additions/deletions/merge_base_resolved) when selected.
    const config = readExtensionConfig();
    try {
      const details = await this.githubService.getPullRequest(
        config,
        repo.owner,
        repo.name,
        prNumber,
      );
      const current = this.state.getSnapshot();
      if (current.selectedPullRequest?.number === prNumber) {
        const updatedList = current.pullRequests.map((item) =>
          item.number === prNumber ? { ...item, ...details } : item,
        );
        this.state.setPullRequestsResult(updatedList);
        this.state.selectPullRequest(prNumber);
      }
    } catch (err) {
      logger.warn(`Could not fetch detailed metadata for PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async analyzeLocal(saveDirty = false): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        "Dependency Doctor: Local workspace analysis is disabled in untrusted workspaces. Trust this workspace or switch to GitHub PR mode.",
      );
      return;
    }

    this.state.setMode("local");
    this.refreshWorkspaces();
    const snap = this.state.getSnapshot();
    const selectedPath = snap.selectedWorkspacePath;
    if (!selectedPath) {
      vscode.window.showWarningMessage(
        "Dependency Doctor: Open a local Git repository folder before running local analysis.",
      );
      return;
    }

    const ws = snap.workspaces.find((w) => w.path === selectedPath);
    if (ws && !ws.isGitRepo) {
      vscode.window.showWarningMessage(
        `Dependency Doctor: "${ws.name}" does not contain a Git repository (.git).`,
      );
      return;
    }

    if (this.workspaceService.hasDirtyDocuments(selectedPath)) {
      if (saveDirty) {
        await this.workspaceService.saveDirtyDocuments(selectedPath);
      } else {
        const choice = await vscode.window.showInformationMessage(
          "You have unsaved edits. Local analysis compares saved files against Git HEAD.",
          "Save and Analyze",
          "Analyze Saved Only",
          "Cancel",
        );
        if (choice === "Cancel" || !choice) {
          return;
        }
        if (choice === "Save and Analyze") {
          await this.workspaceService.saveDirtyDocuments(selectedPath);
        }
      }
    }

    const config = readExtensionConfig();
    const isLoopback = isLoopbackUrl(config.localBackendUrl);
    const localHealth = await this.healthService.checkLocal(config.localBackendUrl);
    this.state.setHealth({ ...this.state.getSnapshot().health, local: localHealth });
    if (localHealth.state !== "connected") {
      const { requestId } = this.state.beginAnalysis("Checking analysis service...");
      this.state.failAnalysis(requestId, localHealth.detail || "Analysis service is offline.");
      void this.promptBackendUnavailable("local", config.localBackendUrl);
      return;
    }

    const token = await this.authService.getSessionToken();
    if (!isLoopback && !token) {
      const { requestId } = this.state.beginAnalysis("Checking authentication...");
      this.state.failAnalysis(
        requestId,
        "Authentication required. Connect GitHub before uploading a local workspace snapshot to AWS.",
      );
      const choice = await vscode.window.showInformationMessage(
        "Authentication required: Connect your GitHub account before analyzing a local workspace via the AWS backend.",
        "Connect GitHub",
      );
      if (choice === "Connect GitHub") {
        await this.connectGithub();
      }
      return;
    }

    if (!isLoopback) {
      const origin = new URL(config.localBackendUrl).origin;
      if (!this.approvedUploadOrigins.has(origin)) {
        const repoLabel = ws?.name ?? "this workspace";
        const consent = await vscode.window.showInformationMessage(
          `Upload saved JS/TS source files from "${repoLabel}" over HTTPS to ${origin} for in-memory AWS dependency analysis? Excluded automatically: .env, private keys, node_modules, .git, .venv, and binaries. Uploaded code is never executed or stored on disk.`,
          { modal: true },
          "Upload and Analyze",
        );
        if (consent !== "Upload and Analyze") {
          return;
        }
        this.approvedUploadOrigins.add(origin);
      }
    }

    const useRemoteSnapshot = !isLoopback || Boolean(token);
    const { requestId, signal } = this.state.beginAnalysis(
      useRemoteSnapshot
        ? "Collecting local workspace snapshot..."
        : "Analyzing local Git changes...",
      useRemoteSnapshot ? "validating" : "analyzing",
    );
    try {
      let result;
      if (useRemoteSnapshot) {
        const collected = await this.snapshotCollector.collect(selectedPath, {}, signal);
        this.state.setAnalysisStage(
          requestId,
          `Uploading snapshot (${collected.payload.metadata.total_files} files)...`,
          "uploading",
        );
        this.state.setAnalysisStage(requestId, "Analyzing dependencies...", "analyzing");
        result = await this.analysisService.analyzeLocalSnapshot(
          config,
          collected.payload,
          selectedPath,
          signal,
        );
      } else {
        result = await this.analysisService.analyzeLocal(config, selectedPath, signal);
      }
      this.state.completeAnalysis(requestId, result);
      logger.info(
        `Local workspace analysis complete: repo=${result.repository}, risk=${result.riskLevel}, blast_radius=${result.blastRadius}`,
      );
    } catch (err) {
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        this.state.failAnalysis(requestId, "", true);
        return;
      }
      if (err instanceof DependencyDoctorError && err.statusCode === 401) {
        await this.authService.clearStoredToken();
        this.state.setAuth({ status: "signed_out" });
      }
      const message = toUserErrorMessage(err, "Local workspace analysis failed.");
      logger.error("Local workspace analysis failed", err);
      this.state.failAnalysis(requestId, message);
      vscode.window.showErrorMessage(`Dependency Doctor: ${message}`);
    }
  }

  public async analyzePullRequest(): Promise<void> {
    this.state.setMode("github");
    const snap = this.state.getSnapshot();
    if (snap.auth.status !== "authenticated") {
      const choice = await vscode.window.showInformationMessage(
        "Connect your GitHub account before analyzing pull requests.",
        "Connect GitHub",
      );
      if (choice === "Connect GitHub") {
        await this.connectGithub();
      }
      return;
    }

    const repo = snap.selectedRepository;
    const pr = snap.selectedPullRequest;
    if (!repo || !pr) {
      vscode.window.showWarningMessage(
        "Dependency Doctor: Select a GitHub repository and pull request first.",
      );
      return;
    }

    const config = readExtensionConfig();
    const cloudHealth = await this.healthService.checkCloud(config.cloudBackendUrl);
    this.state.setHealth({ ...this.state.getSnapshot().health, cloud: cloudHealth });
    if (cloudHealth.state !== "connected") {
      void this.promptBackendUnavailable("cloud", config.cloudBackendUrl);
      return;
    }

    const { requestId, signal } = this.state.beginAnalysis(
      `Fetching snapshot and analyzing ${repo.full_name}#${pr.number}...`,
    );
    try {
      const result = await this.analysisService.analyzePullRequest(
        config,
        {
          owner: repo.owner,
          repository: repo.name,
          pull_request_number: pr.number,
        },
        {
          repositoryHtmlUrl: repo.html_url,
          pullRequestTitle: pr.title,
        },
        signal,
      );
      this.state.completeAnalysis(requestId, result);
      logger.info(
        `GitHub PR analysis complete: ${repo.full_name}#${pr.number}, risk=${result.riskLevel}, blast_radius=${result.blastRadius}`,
      );
    } catch (err) {
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        this.state.failAnalysis(requestId, "", true);
        return;
      }
      if (err instanceof DependencyDoctorError && err.statusCode === 401) {
        await this.authService.clearStoredToken();
        this.state.setAuth({ status: "signed_out" });
      }
      const message = toUserErrorMessage(err, "Pull request analysis failed.");
      logger.error("Pull request analysis failed", err);
      this.state.failAnalysis(requestId, message);
      vscode.window.showErrorMessage(`Dependency Doctor: ${message}`);
    }
  }

  public async refreshAnalysis(): Promise<void> {
    const snap = this.state.getSnapshot();
    if (snap.mode === "github" && snap.selectedRepository && snap.selectedPullRequest) {
      await this.analyzePullRequest();
    } else if (snap.selectedWorkspacePath) {
      await this.analyzeLocal();
    } else {
      await this.checkBackendHealth();
    }
  }

  public async openFile(nodeId: string, line?: number): Promise<void> {
    const result = this.state.getSnapshot().analysisResult;
    if (!result) {
      return;
    }
    try {
      if (result.source === "local" && result.repositoryRoot) {
        await this.workspaceService.openLocalFile(result.repositoryRoot, nodeId, line);
      } else if (result.source === "github" && result.repositoryHtmlUrl) {
        const change = result.changedFiles.find((c) => c.path === nodeId);
        const ref = change?.status === "removed" ? result.baseRef : result.headRef;
        await this.workspaceService.openGitHubFile(result.repositoryHtmlUrl, ref, nodeId, line);
      }
    } catch (err) {
      vscode.window.showWarningMessage(
        `Dependency Doctor: ${toUserErrorMessage(err, "Unable to open file.")}`,
      );
    }
  }

  public async diagnoseWithAI(): Promise<void> {
    const snap = this.state.getSnapshot();
    const config = readExtensionConfig();
    if (!config.enableAIDiagnosis) {
      const choice = await vscode.window.showInformationMessage(
        "AI diagnosis is disabled. Enable dependencyDoctor.enableAIDiagnosis in Settings to invoke Gemini diagnosis.",
        "Open Settings",
      );
      if (choice === "Open Settings") {
        await this.openAISettings();
      }
      return;
    }

    const analysis = snap.analysisResult;
    if (!analysis) {
      vscode.window.showInformationMessage(
        "Dependency Doctor: Run Local Repository or GitHub PR analysis before generating an AI diagnosis.",
      );
      return;
    }

    if (analysis.stale) {
      const choice = await vscode.window.showWarningMessage(
        "Static analysis results may be stale because files or PR commits changed. Refresh analysis before invoking AI diagnosis.",
        "Refresh Analysis",
      );
      if (choice === "Refresh Analysis") {
        await this.refreshAnalysis();
      }
      return;
    }

    if (snap.aiState.status === "loading") {
      return;
    }

    const cachedSnapshot =
      analysis.source === "local"
        ? this.analysisService.getRemoteSnapshotForAnalysis(analysis.id)
        : undefined;

    if (analysis.source === "local") {
      const targetDesc = isLoopbackUrl(config.localBackendUrl)
        ? "the local backend"
        : "your AWS-hosted backend";
      const consent = await vscode.window.showInformationMessage(
        `Send minimized local analysis metadata (relative paths, changed symbol/field names, line numbers, and dependency chains — never full source files or secrets) to Google Gemini via ${targetDesc}?`,
        { modal: true },
        "Generate Diagnosis",
      );
      if (consent !== "Generate Diagnosis") {
        return;
      }
    }

    if (!this.aiService) {
      vscode.window.showErrorMessage("Dependency Doctor: AI service is not initialized.");
      return;
    }

    const target: "local" | "cloud" = analysis.source === "local" ? "local" : "cloud";
    const health =
      target === "local"
        ? await this.healthService.checkLocal(config.localBackendUrl)
        : await this.healthService.checkCloud(config.cloudBackendUrl);
    this.state.setHealth({
      ...this.state.getSnapshot().health,
      [target]: health,
    });
    if (health.state !== "connected") {
      this.state.failAI(-1, health.detail || `Dependency Doctor ${target} backend is offline.`, "unavailable");
      void this.promptBackendUnavailable(
        target,
        target === "local" ? config.localBackendUrl : config.cloudBackendUrl,
      );
      return;
    }

    const { requestId, signal } = this.state.beginAI(
      `Generating AI diagnosis for ${analysis.repository}...`,
    );
    try {
      const aiView = await this.aiService.diagnoseAnalysis(
        config,
        analysis,
        signal,
        cachedSnapshot,
      );
      this.state.completeAI(requestId, analysis.id, aiView);
    } catch (err) {
      if (err instanceof DependencyDoctorError && err.code === "request_cancelled") {
        this.state.failAI(requestId, "", "cancelled");
        return;
      }
      if (err instanceof DependencyDoctorError && err.statusCode === 401) {
        await this.authService.clearStoredToken();
        this.state.setAuth({ status: "signed_out" });
      }
      const message = toUserErrorMessage(err, "AI diagnosis failed.");
      logger.error("AI diagnosis failed", err);
      const nextStatus =
        err instanceof DependencyDoctorError && err.code === "backend_offline"
          ? "unavailable"
          : "error";
      this.state.failAI(requestId, message, nextStatus);
    }
  }

  public async openAISettings(): Promise<void> {
    await vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "dependencyDoctor.enableAIDiagnosis",
    );
  }

  public async previewFix(finding: DiagnosisFinding): Promise<void> {
    if (!this.fixService) {
      return;
    }
    try {
      await this.fixService.previewFix(finding, this.state.getSnapshot().analysisResult);
    } catch (err) {
      vscode.window.showWarningMessage(
        `Dependency Doctor: ${toUserErrorMessage(err, "Unable to preview fix.")}`,
      );
    }
  }

  public async applySuggestedFix(finding: DiagnosisFinding): Promise<void> {
    if (!this.fixService) {
      return;
    }
    try {
      const applied = await this.fixService.applyLocalFix(
        finding,
        this.state.getSnapshot().analysisResult,
      );
      if (applied) {
        this.state.markLocalResultStale();
        vscode.window.showInformationMessage(
          `Dependency Doctor: Applied suggested edit to ${finding.path}. Previous analysis marked stale until reanalyzed.`,
        );
      }
    } catch (err) {
      vscode.window.showErrorMessage(
        `Dependency Doctor: ${toUserErrorMessage(err, "Unable to apply suggested fix.")}`,
      );
    }
  }

  public async handleWebviewMessage(message: WebviewToExtensionMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.refreshWorkspaces();
        await this.checkBackendHealth();
        return;
      case "setMode":
        this.state.setMode(message.mode);
        return;
      case "checkBackend":
        await this.checkBackendHealth(true);
        return;
      case "connectGithub":
        await this.connectGithub();
        return;
      case "disconnectGithub":
        await this.disconnectGithub();
        return;
      case "openGithubAppSetup":
        await this.openGithubAppSetup();
        return;
      case "selectWorkspace":
        this.state.selectWorkspace(message.path);
        return;
      case "refreshWorkspaces":
        this.refreshWorkspaces();
        return;
      case "loadRepositories":
        await this.loadRepositories();
        return;
      case "selectRepository":
        await this.selectRepository(message.fullName);
        return;
      case "loadPullRequests":
        await this.loadPullRequests(message.state);
        return;
      case "selectPullRequest":
        await this.selectPullRequest(message.number);
        return;
      case "analyzeLocal":
        await this.analyzeLocal(Boolean(message.saveDirty));
        return;
      case "analyzePullRequest":
        await this.analyzePullRequest();
        return;
      case "cancelAnalysis":
        this.state.cancelAnalysis();
        return;
      case "refreshAnalysis":
        await this.refreshAnalysis();
        return;
      case "clearAnalysis":
        this.state.clearAnalysis();
        return;
      case "openGraph":
        this.openGraphPanelCallback?.();
        return;
      case "selectNode":
        this.state.selectNode(message.nodeId);
        return;
      case "openFile":
        await this.openFile(message.nodeId, message.line);
        return;
      case "openExternalUrl":
        try {
          await this.workspaceService.openTrustedExternalUrl(message.url);
        } catch (err) {
          vscode.window.showWarningMessage(toUserErrorMessage(err));
        }
        return;
      case "diagnoseWithAI":
        await this.diagnoseWithAI();
        return;
      case "cancelAI":
        this.state.cancelAI();
        return;
      case "openAISettings":
        await this.openAISettings();
        return;
      case "openSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "dependencyDoctor");
        return;
      case "copyTestSuggestion":
        await vscode.env.clipboard.writeText(message.text);
        vscode.window.showInformationMessage("Dependency Doctor: Copied test recommendation to clipboard.");
        return;
      case "previewFix":
        await this.previewFix(message.finding);
        return;
      case "applyFix":
        await this.applySuggestedFix(message.finding);
        return;
    }
  }

  private async promptBackendUnavailable(target: "local" | "cloud", url: string): Promise<void> {
    const label = target === "local" ? "Analysis" : "Cloud";
    if (isLoopbackUrl(url)) {
      const startHint = getBackendStartupCommand(target);
      const action = await vscode.window.showErrorMessage(
        `Dependency Doctor ${label} service (${url}) is offline. Start it for local dev (${startHint}) or configure your AWS URL in Settings.`,
        "Retry",
        "Open Settings",
      );
      if (action === "Retry") {
        await this.checkBackendHealth();
      } else if (action === "Open Settings") {
        await vscode.commands.executeCommand("workbench.action.openSettings", "dependencyDoctor");
      }
      return;
    }

    const action = await vscode.window.showErrorMessage(
      `Dependency Doctor ${label} service (${url}) is offline. Check network connectivity or backend URL settings.`,
      "Retry",
      "Open Settings",
    );
    if (action === "Retry") {
      await this.checkBackendHealth();
    } else if (action === "Open Settings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "dependencyDoctor");
    }
  }
}
