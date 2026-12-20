import { adaptAIDiagnosisResponse } from "../adapters/aiResponseAdapter";
import { AIDiagnosisViewModel } from "../types/ai";
import { AnalysisViewModel, BackendAnalysisResponse } from "../types/analysis";
import { ExtensionConfig, isLoopbackUrl } from "../types/configuration";
import { DependencyDoctorError } from "../utils/errors";
import { logger } from "../utils/logger";
import { ApiService } from "./apiService";
import { AuthenticationService } from "./authenticationService";
import { RemoteSnapshotAnalysisRequest } from "./localSnapshotCollector";

export class AiService {
  constructor(
    private readonly api: ApiService,
    private readonly auth: AuthenticationService,
    private readonly confirmRemoteAuth?: (origin: string) => Promise<boolean>,
  ) {}

  public async diagnoseAnalysis(
    config: ExtensionConfig,
    analysis: AnalysisViewModel,
    signal?: AbortSignal,
    remoteSnapshot?: RemoteSnapshotAnalysisRequest,
  ): Promise<AIDiagnosisViewModel> {
    if (!config.enableAIDiagnosis) {
      throw new DependencyDoctorError(
        "ai_disabled",
        "AI diagnosis is disabled in VS Code settings (dependencyDoctor.enableAIDiagnosis).",
      );
    }

    const startedAt = Date.now();
    let raw: BackendAnalysisResponse;

    if (analysis.source === "local") {
      if (remoteSnapshot || !isLoopbackUrl(config.localBackendUrl)) {
        const token = await this.auth.getSessionToken();
        if (!token) {
          throw new DependencyDoctorError(
            "authentication_error",
            "Authentication required. Connect GitHub before requesting AI diagnosis.",
            { statusCode: 401 },
          );
        }
        if (!remoteSnapshot) {
          throw new DependencyDoctorError(
            "invalid_request",
            "Local workspace snapshot is no longer cached in memory. Re-run local workspace analysis first.",
          );
        }
        raw = await this.api.postJson<BackendAnalysisResponse>({
          baseUrl: config.localBackendUrl,
          path: "/agent/diagnose",
          bearerToken: token,
          body: remoteSnapshot,
          timeoutMs: config.requestTimeoutMs,
          signal,
          confirmRemoteAuth: this.confirmRemoteAuth,
        });
      } else {
        if (!analysis.repositoryRoot) {
          throw new DependencyDoctorError(
            "invalid_repository",
            "Local workspace path is missing for this analysis.",
          );
        }
        raw = await this.api.postJson<BackendAnalysisResponse>({
          baseUrl: config.localBackendUrl,
          path: "/agent/diagnose",
          body: { repository_path: analysis.repositoryRoot },
          timeoutMs: config.requestTimeoutMs,
          signal,
        });
      }
    } else {
      const token = await this.auth.getSessionToken();
      if (!token) {
        throw new DependencyDoctorError(
          "authentication_error",
          "GitHub account is not connected. Reconnect GitHub before running AI diagnosis.",
          { statusCode: 401 },
        );
      }
      const slashIdx = analysis.repository.indexOf("/");
      if (slashIdx <= 0 || !analysis.pullRequestNumber) {
        throw new DependencyDoctorError(
          "invalid_request",
          "Missing GitHub repository owner/name or pull request number.",
        );
      }
      const owner = analysis.repository.slice(0, slashIdx);
      const repository = analysis.repository.slice(slashIdx + 1);

      raw = await this.api.postJson<BackendAnalysisResponse>({
        baseUrl: config.cloudBackendUrl,
        path: "/agent/diagnose",
        bearerToken: token,
        body: {
          owner,
          repository,
          pull_request_number: analysis.pullRequestNumber,
        },
        timeoutMs: config.requestTimeoutMs,
        signal,
        confirmRemoteAuth: this.confirmRemoteAuth,
      });
    }

    this.validateDiagnosisPayload(raw);

    const view = adaptAIDiagnosisResponse(raw, analysis.id);
    if (
      analysis.source === "github" &&
      (raw.base_ref !== analysis.baseRef || raw.head_ref !== analysis.headRef)
    ) {
      view.stale = true;
      view.warnings = [
        `Pull request references changed (${analysis.headRef.slice(0, 7)} → ${raw.head_ref.slice(0, 7)}). Refresh static analysis to synchronize the graph.`,
        ...view.warnings,
      ];
    }

    const durationMs = Date.now() - startedAt;
    logger.info(
      `AI diagnosis complete: analysisId=${analysis.id} mode=${analysis.source} status=${view.backendStatus} findings=${view.findings.length} durationMs=${durationMs}`,
    );
    return view;
  }

  private validateDiagnosisPayload(raw: unknown): asserts raw is BackendAnalysisResponse {
    if (typeof raw !== "object" || raw === null) {
      throw new DependencyDoctorError(
        "invalid_response",
        "AI diagnosis endpoint returned an empty response.",
      );
    }
    const candidate = raw as Partial<BackendAnalysisResponse>;
    if (!candidate.analysis || !candidate.ai || typeof candidate.ai.status !== "string") {
      throw new DependencyDoctorError(
        "invalid_response",
        "AI diagnosis response is missing required diagnosis fields.",
      );
    }
  }
}
