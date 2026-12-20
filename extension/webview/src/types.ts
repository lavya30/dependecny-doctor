export type AnalysisMode = "local" | "github";
export type RiskLevel = "low" | "medium" | "high";
export type ChangeStatus = "added" | "removed" | "modified" | "renamed";
export type NodeChangeStatus = ChangeStatus | "unchanged";
export type NodeImpactRole = "direct" | "indirect" | "unaffected";
export type GraphLayoutMode = "hierarchical" | "radial";

export type BackendConnectionState =
  | "connected"
  | "connecting"
  | "disconnected"
  | "unavailable"
  | "error";

export interface BackendServiceHealth {
  state: BackendConnectionState;
  url: string;
  service?: string;
  version?: string;
  detail?: string;
  githubAppConfigured?: boolean;
  oauthConfigured?: boolean;
  checkedAt?: string;
}

export interface BackendHealthSnapshot {
  local: BackendServiceHealth;
  cloud: BackendServiceHealth;
}

export interface GitHubUserInfo {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  html_url?: string | null;
}

export interface AuthState {
  status: "signed_out" | "signing_in" | "authenticated";
  user?: GitHubUserInfo;
  expiresAt?: string;
}

export interface WorkspaceOption {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  hasUnsavedFiles: boolean;
}

export interface RepositoryInfo {
  id: number;
  name: string;
  full_name: string;
  owner: string;
  private: boolean;
  default_branch: string;
  description?: string | null;
  language?: string | null;
  html_url: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  merged?: boolean;
  draft?: boolean;
  author_login?: string | null;
  base_ref: string;
  base_sha: string;
  head_ref: string;
  head_sha: string;
  merge_base_sha?: string | null;
  merge_base_resolved?: boolean;
  is_fork?: boolean;
  commits_count?: number | null;
  changed_files_count?: number | null;
  additions?: number | null;
  deletions?: number | null;
  html_url?: string | null;
  updated_at?: string | null;
  warnings?: string[];
}

export interface SymbolChange {
  name: string;
  kind: string;
  exported: boolean;
  status: ChangeStatus;
  previous_name?: string | null;
  base_line?: number | null;
  head_line?: number | null;
  removed_fields: string[];
  added_fields: string[];
}

export interface FileChange {
  path: string;
  previous_path?: string | null;
  status: ChangeStatus;
  symbols: SymbolChange[];
  risk: RiskLevel;
  reason: string;
}

export interface Evidence {
  code: "missing_module" | "missing_export" | "removed_field" | "not_callable";
  line: number;
  symbol?: string | null;
  field?: string | null;
  message: string;
}

export interface Impact {
  path: string;
  source: string;
  relation: "direct" | "indirect";
  chain: string[];
  evidence: Evidence[];
  risk: RiskLevel;
  reason: string;
}

export interface Issue {
  code: string;
  message: string;
  path?: string | null;
  line?: number | null;
  revision?: "base" | "head" | null;
}

export interface DiagnosisFinding {
  case_id: number;
  code: string;
  root_cause: string;
  suggested_fix: string;
  regression_test: string;
  path: string;
  source: string;
  line?: number | null;
  symbol?: string | null;
  field?: string | null;
  evidence: string;
  code_example?: string | null;
}

export interface Diagnosis {
  status:
    | "disabled"
    | "no_changes"
    | "unavailable"
    | "timeout"
    | "invalid_response"
    | "ok";
  findings: DiagnosisFinding[];
}

export interface NormalizedGraphNode {
  id: string;
  fileName: string;
  directory: string;
  changeStatus: NodeChangeStatus;
  impactRole: NodeImpactRole;
  risk?: RiskLevel;
  reason?: string;
  diagnosticsCount: number;
  otherImportsCount: number;
  evidenceCount: number;
  inCycle: boolean;
}

export interface NormalizedGraphEdge {
  broken?: boolean;
  id: string;
  source: string;
  target: string;
  symbols: string[];
  importCount: number;
  isCycleEdge: boolean;
}

export interface AnalysisViewModel {
  id: string;
  source: AnalysisMode;
  repository: string;
  repositoryRoot?: string;
  repositoryHtmlUrl?: string;
  pullRequestNumber?: number | null;
  pullRequestTitle?: string;
  baseRef: string;
  headRef: string;
  riskLevel: RiskLevel;
  riskReason: string;
  blastRadius: number;
  complete: boolean;
  warnings: string[];
  changedFiles: FileChange[];
  impactedFiles: Impact[];
  directFiles: string[];
  indirectFiles: string[];
  nodes: NormalizedGraphNode[];
  edges: NormalizedGraphEdge[];
  circularGroups: string[][];
  issues: Issue[];
  aiDiagnosis?: Diagnosis;
  analyzedAt: string;
  stale: boolean;
}

export type AnalysisLifecycleState =
  | "idle"
  | "validating"
  | "uploading"
  | "analyzing"
  | "success"
  | "incomplete"
  | "error"
  | "cancelled";

export type AIDiagnosisUIStatus =
  | "disabled"
  | "unavailable"
  | "idle"
  | "loading"
  | "success"
  | "error"
  | "stale"
  | "cancelled";

export interface SuggestedFixModel {
  id: string;
  findingId: string;
  caseId: number;
  title: string;
  description: string;
  filePath: string;
  line?: number | null;
  codeExample?: string | null;
  canAutoApply: boolean;
  readOnlyReason?: string;
}

export interface RecommendedTestModel {
  id: string;
  findingId: string;
  caseId: number;
  targetFile: string;
  description: string;
  sourceFile: string;
}

export interface NormalizedAIFinding {
  id: string;
  caseId: number;
  code: string;
  severity: RiskLevel;
  title: string;
  rootCause: string;
  suggestedFix: string;
  regressionTest: string;
  path: string;
  source: string;
  line?: number | null;
  symbol?: string | null;
  field?: string | null;
  evidence: string;
  codeExample?: string | null;
  chain: string[];
}

export interface AIDiagnosisViewModel {
  analysisId: string;
  source: AnalysisMode;
  repository: string;
  pullRequestNumber?: number | null;
  baseRef: string;
  headRef: string;
  backendStatus: Diagnosis["status"];
  findings: NormalizedAIFinding[];
  suggestedFixes: SuggestedFixModel[];
  recommendedTests: RecommendedTestModel[];
  analysisComplete: boolean;
  warnings: string[];
  diagnosedAt: string;
  stale: boolean;
}

export interface AIStateSnapshot {
  status: AIDiagnosisUIStatus;
  stage?: string;
  error?: string;
  result?: AIDiagnosisViewModel;
}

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
