import { DependencyGraph, NormalizedGraphEdge, NormalizedGraphNode } from "./graph";

export type AnalysisMode = "local" | "github";
export type RiskLevel = "low" | "medium" | "high";
export type ChangeStatus = "added" | "removed" | "modified" | "renamed";

export interface Issue {
  code: string;
  message: string;
  path?: string | null;
  line?: number | null;
  revision?: "base" | "head" | null;
}

export interface SymbolChange {
  name: string;
  kind: string;
  exported: boolean;
  status: ChangeStatus;
  previous_name?: string | null;
  previous_kind?: string | null;
  base_line?: number | null;
  head_line?: number | null;
  before_return?: string | null;
  after_return?: string | null;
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

export type EvidenceCode =
  | "missing_module"
  | "missing_export"
  | "removed_field"
  | "not_callable";

export interface Evidence {
  code: EvidenceCode;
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

export interface AnalysisReport {
  risk: RiskLevel;
  reason: string;
  changes: FileChange[];
  impacts: Impact[];
  direct_files: string[];
  indirect_files: string[];
  blast_radius: number;
  complete: boolean;
  issues: Issue[];
}

export type DiagnosisStatus =
  | "disabled"
  | "no_changes"
  | "unavailable"
  | "timeout"
  | "invalid_response"
  | "ok";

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
  status: DiagnosisStatus;
  findings: DiagnosisFinding[];
}

export interface BackendAnalysisResponse {
  source: AnalysisMode;
  repository: string;
  base_ref: string;
  head_ref: string;
  pull_request_number?: number | null;
  graph: DependencyGraph;
  analysis: AnalysisReport;
  ai?: Diagnosis;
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
  rawGraph: DependencyGraph;
  issues: Issue[];
  aiDiagnosis?: Diagnosis;
  analyzedAt: string;
  stale: boolean;
}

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

export type AnalysisLifecycleState =
  | "idle"
  | "validating"
  | "uploading"
  | "analyzing"
  | "success"
  | "incomplete"
  | "error"
  | "cancelled";

export interface WorkspaceOption {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  hasUnsavedFiles: boolean;
}

export interface AuthState {
  status: "signed_out" | "signing_in" | "authenticated";
  user?: {
    id: number;
    login: string;
    name?: string | null;
    avatar_url?: string | null;
    html_url?: string | null;
  };
  expiresAt?: string;
}
