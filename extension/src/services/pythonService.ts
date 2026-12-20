export function getBackendStartupCommand(target: "local" | "cloud"): string {
  if (target === "local") {
    return "python -m backend.main (dev override only)";
  }
  return "python -m uvicorn cloud.main:app --host 127.0.0.1 --port 8001 (dev override only)";
}
