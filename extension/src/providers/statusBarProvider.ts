import * as vscode from "vscode";
import { ExtensionStateSnapshot } from "../types/messages";
import { COMMAND_IDS } from "../utils/constants";

export class StatusBarProvider implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = COMMAND_IDS.OPEN_GRAPH;
    this.item.text = "$(shield) Dependency Doctor: Ready";
    this.item.tooltip = "Open Dependency Doctor";
    this.item.show();
  }

  public dispose(): void {
    this.item.dispose();
  }

  public update(snapshot: ExtensionStateSnapshot): void {
    if (snapshot.analysisStatus === "validating" || snapshot.analysisStatus === "uploading") {
      this.item.text =
        snapshot.analysisStatus === "uploading"
          ? "$(cloud-upload) Dependency Doctor: Uploading snapshot"
          : "$(sync~spin) Dependency Doctor: Collecting snapshot";
      this.item.tooltip = snapshot.analysisStage || "Preparing workspace snapshot...";
      this.item.backgroundColor = undefined;
      this.item.command = COMMAND_IDS.OPEN_GRAPH;
      return;
    }
    if (snapshot.analysisStatus === "analyzing") {
      this.item.text = "$(sync~spin) Dependency Doctor: Analyzing";
      this.item.tooltip = snapshot.analysisStage || "Analyzing dependency impact...";
      this.item.backgroundColor = undefined;
      this.item.command = COMMAND_IDS.OPEN_GRAPH;
      return;
    }

    const activeBackend =
      snapshot.mode === "local" ? snapshot.health.local : snapshot.health.cloud;
    if (activeBackend.state === "unavailable" || activeBackend.state === "error") {
      this.item.text = "$(warning) Dependency Doctor: Backend Offline";
      this.item.tooltip = `${snapshot.mode === "local" ? "Local" : "Cloud"} backend is unreachable (${activeBackend.url}). Click to check status.`;
      this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      this.item.command = COMMAND_IDS.CHECK_BACKEND;
      return;
    }

    const result = snapshot.analysisResult;
    if (result) {
      const riskLabel = result.riskLevel.toUpperCase();
      const staleTag = result.stale ? " (Stale)" : "";
      if (result.riskLevel === "high") {
        this.item.text = `$(error) Dependency Doctor: High Risk${staleTag}`;
        this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
      } else if (result.riskLevel === "medium") {
        this.item.text = `$(warning) Dependency Doctor: Medium Risk${staleTag}`;
        this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      } else {
        this.item.text = `$(pass) Dependency Doctor: ${riskLabel} Risk${staleTag}`;
        this.item.backgroundColor = undefined;
      }
      this.item.tooltip = `${result.repository} — Blast radius: ${result.blastRadius} file(s). Click to open dependency graph.`;
      this.item.command = COMMAND_IDS.OPEN_GRAPH;
      return;
    }

    this.item.text = "$(shield) Dependency Doctor: Ready";
    this.item.tooltip = "Open Dependency Doctor dependency graph / sidebar";
    this.item.backgroundColor = undefined;
    this.item.command = COMMAND_IDS.OPEN_GRAPH;
  }
}
