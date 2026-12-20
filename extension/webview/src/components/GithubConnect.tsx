import { Github, LogOut, Settings2 } from "lucide-react";
import { AuthState, BackendConnectionState } from "../types";

interface GithubConnectProps {
  auth: AuthState;
  cloudState: BackendConnectionState;
  cloudUrl: string;
  cloudDetail?: string;
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenSetup: () => void;
}

export function GithubConnect({
  auth,
  cloudState,
  cloudUrl,
  cloudDetail,
  onConnect,
  onDisconnect,
  onOpenSetup,
}: GithubConnectProps) {
  const cloudConnected = cloudState === "connected";
  const cloudChecking = cloudState === "connecting" || cloudState === "disconnected";

  return (
    <div className="field">
      {auth.status === "authenticated" && auth.user ? (
        <div className="field-label">
          <Github size={16} />
          <span className="truncate flex-1">@{auth.user.login}</span>
          <button
            onClick={onOpenSetup}
            title="Manage GitHub access"
            aria-label="Manage GitHub access"
            className="icon-action"
          >
            <Settings2 size={16} />
          </button>
          <button
            onClick={onDisconnect}
            title="Disconnect GitHub"
            aria-label="Disconnect GitHub"
            className="icon-action"
          >
            <LogOut size={16} />
          </button>
        </div>
      ) : (
        <>
          <h2>Analyze a pull request</h2>
          <p className="muted">Connect GitHub to choose a repository and review a pull request.</p>
          <button
            disabled={!cloudConnected || auth.status === "signing_in"}
            onClick={onConnect}
            className="action dd-btn-primary"
          >
            <Github size={16} />
            {auth.status === "signing_in" ? "Waiting for browser…" : "Connect GitHub"}
          </button>
        </>
      )}
      {cloudChecking && (
        <p role="status" className="muted">
          Connecting to cloud service…
        </p>
      )}
      {!cloudConnected && !cloudChecking && (
        <div role="alert" className="warning">
          <p>Cloud service offline. Check Extension Settings or recheck status.</p>
          <button
            type="button"
            className="text-action"
            onClick={() => onOpenSetup()}
            style={{ display: "none" }}
          />
          <details>
            <summary>Connection details</summary>
            {cloudUrl} {cloudDetail}
          </details>
        </div>
      )}
    </div>
  );
}
