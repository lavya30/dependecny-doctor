import { adaptAnalysisResponse } from "../adapters/analysisAdapter";
import { AnalysisViewModel, BackendAnalysisResponse } from "../types/analysis";
import { ExtensionConfig, isLoopbackUrl } from "../types/configuration";
import { AnalyzePullRequestRequest } from "../types/github";
import { DependencyDoctorError } from "../utils/errors";
import { ApiService } from "./apiService";
import { AuthenticationService } from "./authenticationService";
import { RemoteSnapshotAnalysisRequest } from "./localSnapshotCollector";

export class AnalysisService {
  private readonly remoteSnapshots = new Map<string, RemoteSnapshotAnalysisRequest>();

  constructor(
    private readonly api: ApiService,
    private readonly auth: AuthenticationService,
    private readonly confirmRemoteAuth?: (origin: string) => Promise<boolean>,
  ) {}

  public getRemoteSnapshotForAnalysis(analysisId: string): RemoteSnapshotAnalysisRequest | undefined {
    return this.remoteSnapshots.get(analysisId);
  }

  public async analyzeLocal(
    config: ExtensionConfig,
    repositoryPath: string,
    signal?: AbortSignal,
  ): Promise<AnalysisViewModel> {
    const raw = await this.api.postJson<BackendAnalysisResponse>({
      baseUrl: config.localBackendUrl,
      path: "/analyze/local",
      body: { repository_path: repositoryPath },
      timeoutMs: config.requestTimeoutMs,
      signal,
    });

    this.validateAnalysisResponse(raw);
    return adaptAnalysisResponse(raw, { repositoryRoot: repositoryPath });
  }

  public async analyzeLocalSnapshot(
    config: ExtensionConfig,
    snapshot: RemoteSnapshotAnalysisRequest,
    repositoryRoot: string,
    signal?: AbortSignal,
  ): Promise<AnalysisViewModel> {
    const token = await this.auth.getSessionToken();
    if (!token) {
      throw new DependencyDoctorError(
        "authentication_error",
        isLoopbackUrl(config.localBackendUrl)
          ? "Connect GitHub before running authenticated snapshot analysis."
          : "Authentication required. Connect GitHub before uploading a local workspace snapshot to AWS.",
        { statusCode: 401 },
      );
    }

    const raw = await this.api.postJson<BackendAnalysisResponse>({
      baseUrl: config.localBackendUrl,
      path: "/analyze/local-snapshot",
      bearerToken: token,
      body: snapshot,
      timeoutMs: config.requestTimeoutMs,
      signal,
      confirmRemoteAuth: this.confirmRemoteAuth,
    });

    this.validateAnalysisResponse(raw);
    const vm = adaptAnalysisResponse(raw, { repositoryRoot });
    this.remoteSnapshots.set(vm.id, snapshot);
    if (this.remoteSnapshots.size > 5) {
      const oldestKey = this.remoteSnapshots.keys().next().value;
      if (oldestKey) {
        this.remoteSnapshots.delete(oldestKey);
      }
    }
    return vm;
  }

  public async analyzePullRequest(
    config: ExtensionConfig,
    request: AnalyzePullRequestRequest,
    meta: { repositoryHtmlUrl?: string; pullRequestTitle?: string },
    signal?: AbortSignal,
  ): Promise<AnalysisViewModel> {
    const token = await this.auth.getSessionToken();
    if (!token) {
      throw new DependencyDoctorError(
        "authentication_error",
        "GitHub account is not connected. Connect GitHub before analyzing a pull request.",
        { statusCode: 401 },
      );
    }

    const raw = await this.api.postJson<BackendAnalysisResponse>({
      baseUrl: config.cloudBackendUrl,
      path: "/github/analyze",
      bearerToken: token,
      body: request,
      timeoutMs: config.requestTimeoutMs,
      signal,
      confirmRemoteAuth: this.confirmRemoteAuth,
    });

    this.validateAnalysisResponse(raw);
    return adaptAnalysisResponse(raw, meta);
  }

  private validateAnalysisResponse(raw: unknown): asserts raw is BackendAnalysisResponse {
    if (typeof raw !== "object" || raw === null) {
      throw new DependencyDoctorError("invalid_response", "Analysis backend returned an empty response.");
    }
    const candidate = raw as Partial<BackendAnalysisResponse>;
    if (!candidate.graph || !candidate.analysis || !Array.isArray(candidate.graph.nodes)) {
      throw new DependencyDoctorError(
        "invalid_response",
        "Analysis response is missing required graph or analysis report fields.",
      );
    }
  }
}
