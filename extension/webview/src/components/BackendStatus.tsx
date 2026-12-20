import { RefreshCw } from "lucide-react";
import { BackendHealthSnapshot, BackendServiceHealth } from "../types";

interface BackendStatusProps {
  health: BackendHealthSnapshot;
  onRefresh: () => void;
}

function describeHealthState(serviceHealth: BackendServiceHealth): {
  label: string;
  dotClass: string;
  title: string;
} {
  switch (serviceHealth.state) {
    case "connected":
      return {
        label: "Online",
        dotClass: "positive",
        title: `${serviceHealth.service ?? "Backend"} v${serviceHealth.version ?? "?"} (${serviceHealth.url})`,
      };
    case "connecting":
    case "disconnected":
      return {
        label: "Connecting",
        dotClass: "warning",
        title: `Connecting to ${serviceHealth.url}/health...`,
      };
    case "error":
      return {
        label: "Error",
        dotClass: "negative",
        title: `${serviceHealth.url}: ${serviceHealth.detail ?? "Health check error"}`,
      };
    case "unavailable":
    default:
      return {
        label: "Offline",
        dotClass: "negative",
        title: `${serviceHealth.url}: ${serviceHealth.detail ?? "Service unreachable"}`,
      };
  }
}

function ServiceStatus({ name, health }: { name: string; health: BackendServiceHealth }) {
  const info = describeHealthState(health);
  return (
    <span className="service-status" title={info.title}>
      <span className={`status-dot ${info.dotClass}`} />
      <span>{name}:</span>
      <span className="font-medium">{info.label}</span>
    </span>
  );
}

export function BackendStatus({ health, onRefresh }: BackendStatusProps) {
  const isChecking = health.local.state === "connecting" || health.cloud.state === "connecting";

  return (
    <div className="services" aria-label="Backend connection status">
      <ServiceStatus name="Analysis" health={health.local} />
      <ServiceStatus name="Cloud" health={health.cloud} />
      <button
        type="button"
        onClick={onRefresh}
        disabled={isChecking}
        title="Recheck backend health"
        aria-label="Recheck backend health"
        className="icon-action"
      >
        <RefreshCw className={`h-4 w-4 ${isChecking ? "animate-spin" : ""}`} />
      </button>
    </div>
  );
}
