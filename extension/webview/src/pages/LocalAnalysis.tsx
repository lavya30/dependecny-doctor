import { Lock, RefreshCw } from "lucide-react";
import { AnalyzeButton } from "../components/AnalyzeButton";
import { ExtensionStateSnapshot, WebviewToExtensionMessage } from "../types";

interface LocalAnalysisProps {
  state: ExtensionStateSnapshot;
  isAnalyzing: boolean;
  postMessage: (msg: WebviewToExtensionMessage) => void;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function LocalAnalysis({ state, isAnalyzing, postMessage }: LocalAnalysisProps) {
  const selected = state.workspaces.find((w) => w.path === state.selectedWorkspacePath);
  const local = state.health.local;
  const ready = local.state === "connected";
  const checking = local.state === "connecting" || local.state === "disconnected";
  const isLoopback = isLoopbackUrl(local.url);
  const needsAuth = !isLoopback && state.auth.status !== "authenticated";

  return (
    <section className="setup">
      <div className="field">
        <div className="field-label">
          <label htmlFor="workspace">Local workspace</label>
          <button
            className="icon-action"
            onClick={() => postMessage({ type: "refreshWorkspaces" })}
            title="Refresh workspace folders"
            aria-label="Refresh workspace folders"
          >
            <RefreshCw size={15} />
          </button>
        </div>
        <select
          id="workspace"
          className="dd-input"
          value={selected?.path ?? ""}
          disabled={!state.workspaces.length || isAnalyzing}
          onChange={(e) => postMessage({ type: "selectWorkspace", path: e.target.value })}
        >
          {!selected && (
            <option disabled value="">
              {state.workspaces.length ? "Choose a folder" : "No folder open"}
            </option>
          )}
          {state.workspaces.map((ws) => (
            <option key={ws.id} value={ws.path}>
              {ws.name}
              {!ws.isGitRepo && " (no Git repository)"}
            </option>
          ))}
        </select>
        {!state.trusted ? (
          <p className="warning">Trust this workspace to analyze it locally, or switch to GitHub PR.</p>
        ) : !selected?.isGitRepo ? (
          <p className="muted">Open a Git repository in VS Code to analyze saved changes against HEAD.</p>
        ) : selected.hasUnsavedFiles ? (
          <p className="warning">Some edits are unsaved. You can save them when you start analysis.</p>
        ) : (
          <p className="muted">
            Collects saved JS/TS workspace files locally and analyzes them via the configured Analysis API (no local Python required). Excludes .env, private keys, node_modules, and .git.
          </p>
        )}
      </div>

      {checking && (
        <p className="muted" role="status">
          Connecting to the analysis service…
        </p>
      )}

      {!ready && !checking && (
        <div className="warning" role="alert">
          <p>
            {isLoopback
              ? "Analysis service is offline. Start a dev server or configure your AWS URL in Settings."
              : "Analysis service is offline. Check your connection or backend URL in Settings."}
          </p>
          <button
            type="button"
            className="text-action"
            onClick={() => postMessage({ type: "openSettings" })}
          >
            Open Settings
          </button>
          <details>
            <summary>Connection details</summary>
            {local.url} {local.detail}
          </details>
        </div>
      )}

      {ready && needsAuth && (
        <div className="warning" role="status">
          <p className="flex items-center gap-1">
            <Lock size={13} />
            Authentication required before uploading workspace snapshots to AWS.
          </p>
          <button
            type="button"
            className="text-action"
            onClick={() => postMessage({ type: "connectGithub" })}
          >
            Connect GitHub
          </button>
        </div>
      )}

      <AnalyzeButton
        label="Analyze local changes"
        disabled={!state.trusted || !selected?.isGitRepo || !ready || needsAuth}
        isAnalyzing={isAnalyzing}
        onAnalyze={() => postMessage({ type: "analyzeLocal" })}
        onCancel={() => postMessage({ type: "cancelAnalysis" })}
      />
    </section>
  );
}
