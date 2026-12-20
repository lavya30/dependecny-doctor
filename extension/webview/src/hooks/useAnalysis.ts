import { AnalysisViewModel, ExtensionStateSnapshot, WebviewToExtensionMessage } from "../types";

export function useAnalysis(
  state: ExtensionStateSnapshot,
  postMessage: (msg: WebviewToExtensionMessage) => void,
) {
  const result: AnalysisViewModel | undefined = state.analysisResult;
  const isAnalyzing =
    state.analysisStatus === "analyzing" ||
    state.analysisStatus === "validating" ||
    state.analysisStatus === "uploading";
  const statusLabel =
    state.analysisStatus === "uploading"
      ? "Uploading snapshot"
      : state.analysisStatus === "validating"
        ? "Collecting snapshot"
        : state.analysisStatus === "analyzing"
          ? "Analyzing"
          : state.analysisStatus === "success" || state.analysisStatus === "incomplete"
            ? "Analysis completed"
            : state.analysisStatus === "error"
              ? "Error"
              : undefined;

  return {
    mode: state.mode,
    result,
    status: state.analysisStatus,
    statusLabel,
    stage: state.analysisStage,
    error: state.analysisError,
    isAnalyzing,
    selectedNodeId: state.selectedNodeId,
    setMode: (mode: "local" | "github") => postMessage({ type: "setMode", mode }),
    analyzeLocal: (saveDirty = false) => postMessage({ type: "analyzeLocal", saveDirty }),
    analyzePullRequest: () => postMessage({ type: "analyzePullRequest" }),
    cancelAnalysis: () => postMessage({ type: "cancelAnalysis" }),
    refreshAnalysis: () => postMessage({ type: "refreshAnalysis" }),
    clearAnalysis: () => postMessage({ type: "clearAnalysis" }),
    openGraph: () => postMessage({ type: "openGraph" }),
    selectNode: (nodeId?: string) => postMessage({ type: "selectNode", nodeId }),
    openFile: (nodeId: string, line?: number) => postMessage({ type: "openFile", nodeId, line }),
  };
}
