export class DependencyDoctorError extends Error {
  public readonly code: string;
  public readonly statusCode?: number;
  public readonly userMessage: string;
  public readonly retryable: boolean;

  constructor(
    code: string,
    userMessage: string,
    options?: {
      statusCode?: number;
      retryable?: boolean;
      cause?: unknown;
    },
  ) {
    super(userMessage);
    this.name = "DependencyDoctorError";
    this.code = code;
    this.userMessage = userMessage;
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

const FRIENDLY_ERROR_MESSAGES: Record<string, string> = {
  backend_offline: "Backend service is unreachable. Check your network connection or backend URL in Settings and retry.",
  request_timeout: "The backend request timed out before completing.",
  request_cancelled: "The request was cancelled.",
  authentication_error: "Authentication required. Sign in with GitHub to continue.",
  authentication_required: "Authentication required. Sign in with GitHub to continue.",
  rate_limit_exceeded: "Too many analysis requests sent. Wait briefly and retry.",
  analysis_timeout: "Analysis timed out on the backend before completing.",
  github_permission_denied: "You do not have permission to access that GitHub installation or repository.",
  github_not_found: "The requested GitHub repository or pull request could not be found.",
  github_rate_limit: "GitHub API rate limit reached. Wait briefly and retry.",
  pull_request_consistency_error: "The pull request updated while being fetched. Retry to analyze the latest revision.",
  repository_too_large: "The repository exceeds the backend snapshot size limits.",
  snapshot_validation_error: "The repository snapshot is incomplete and cannot be safely analyzed.",
  merge_conflict: "Resolve Git merge conflicts in your workspace before running local analysis.",
  invalid_repository: "The selected workspace is not a valid Git repository.",
};

export function toUserErrorMessage(error: unknown, fallback = "Operation failed."): string {
  if (error instanceof DependencyDoctorError) {
    return error.userMessage;
  }
  if (error instanceof Error) {
    return error.message || fallback;
  }
  return fallback;
}

export function mapBackendErrorCode(
  code: string | undefined,
  detail: string | undefined,
  statusCode: number,
): string {
  if (code && FRIENDLY_ERROR_MESSAGES[code]) {
    return detail ? `${FRIENDLY_ERROR_MESSAGES[code]} (${detail})` : FRIENDLY_ERROR_MESSAGES[code];
  }
  if (statusCode === 401) {
    return FRIENDLY_ERROR_MESSAGES.authentication_error;
  }
  if (statusCode === 403) {
    return detail || FRIENDLY_ERROR_MESSAGES.github_permission_denied;
  }
  if (statusCode === 404) {
    return detail || "Requested resource was not found.";
  }
  if (statusCode === 429) {
    return detail || FRIENDLY_ERROR_MESSAGES.github_rate_limit;
  }
  return detail || `Request failed with HTTP ${statusCode}.`;
}
