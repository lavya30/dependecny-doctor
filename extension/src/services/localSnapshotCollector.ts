import { execFile, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { DependencyDoctorError } from "../utils/errors";
import { isValidRelativeRepoPath, toPosixPath } from "../utils/pathUtils";

export interface SnapshotCollectionLimits {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface RemoteSnapshotChange {
  path: string;
  status: "added" | "modified" | "renamed" | "removed";
  previous_path?: string;
  additions: number;
  deletions: number;
  patch: string;
  patch_available: boolean;
}

export interface RemoteSnapshotMetadata {
  total_files: number;
  base_files_count: number;
  head_files_count: number;
  changed_files_count: number;
  snapshot_complete: boolean;
  comparison_mode: "working_tree";
  warnings: string[];
  skipped_files: string[];
  tree_truncated: boolean;
  files_truncated: boolean;
}

export interface RemoteSnapshotAnalysisRequest {
  source: "local";
  repository: string;
  base_ref: string;
  head_ref: "WORKTREE";
  changed_files: RemoteSnapshotChange[];
  base_files: Record<string, string>;
  head_files: Record<string, string>;
  metadata: RemoteSnapshotMetadata;
}

export interface CollectedWorkspaceSnapshot {
  payload: RemoteSnapshotAnalysisRequest;
  excludedSensitiveCount: number;
  hasRemoteSnapshotChanges: boolean;
}

const EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".pytest_cache",
  ".mypy_cache",
  ".aws",
  "secrets",
  "out",
]);

const SUPPORTED_EXTS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".json",
]);

const SENSITIVE_FILENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "package-lock.json",
  "credentials.json",
  "secrets.json",
]);

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 25 * 1024 * 1024;

export function sanitizeWorkspaceName(rootPath: string): string {
  const base = path.basename(path.resolve(rootPath)).trim();
  const safe = base.replace(/[\\/:*?"<>|\x00]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    return "workspace";
  }
  return safe;
}

export function isSensitiveOrExcludedPath(relPosixPath: string): boolean {
  const lower = relPosixPath.toLowerCase();
  const parts = lower.split("/");
  const fileName = parts[parts.length - 1] ?? "";
  const dirParts = parts.slice(0, -1);

  if (dirParts.some((part) => EXCLUDED_DIRS.has(part))) {
    return true;
  }
  if (
    SENSITIVE_FILENAMES.has(fileName) ||
    fileName.startsWith(".env.") ||
    fileName.endsWith(".pem") ||
    fileName.endsWith(".key") ||
    fileName.endsWith(".p12") ||
    fileName.endsWith(".pfx") ||
    fileName.endsWith(".jks") ||
    fileName.endsWith(".keystore") ||
    fileName.endsWith(".min.js") ||
    fileName.includes("secret") ||
    fileName.includes("credential")
  ) {
    return true;
  }
  return false;
}

export function isEligibleSnapshotSourcePath(relPosixPath: string): boolean {
  if (!isValidRelativeRepoPath(relPosixPath)) {
    return false;
  }
  if (isSensitiveOrExcludedPath(relPosixPath)) {
    return false;
  }
  const lower = relPosixPath.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx <= lower.lastIndexOf("/")) {
    return false;
  }
  return SUPPORTED_EXTS.has(lower.slice(dotIdx));
}

function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        encoding: "buffer",
        maxBuffer: 32 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function parseNulRecords(buf: Buffer): string[] {
  if (!buf.length) {
    return [];
  }
  const text = buf.toString("utf8").replace(/\0+$/, "");
  return text ? text.split("\0") : [];
}

function readGitBlobsBatch(
  cwd: string,
  oids: string[],
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<Map<string, Buffer>> {
  const unique = Array.from(new Set(oids));
  if (!unique.length) {
    return Promise.resolve(new Map());
  }

  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, "cat-file", "--batch"], {
      stdio: ["pipe", "pipe", "pipe"],
      signal,
    });

    const blobs = new Map<string, Buffer>();
    const stderrChunks: Buffer[] = [];
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let idx = 0;
    let remaining = -1;
    let currentOid = "";
    let currentSize = 0;

    const processBuffer = (): void => {
      while (idx < unique.length) {
        if (remaining < 0) {
          const nl = buffer.indexOf(0x0a);
          if (nl === -1) {
            break;
          }
          const header = buffer.subarray(0, nl).toString("utf8").trim();
          buffer = buffer.subarray(nl + 1);
          const parts = header.split(" ");
          currentOid = parts[0] ?? unique[idx];
          if (parts[1] === "missing" || parts.length < 3) {
            idx += 1;
            continue;
          }
          currentSize = Number.parseInt(parts[2], 10);
          if (!Number.isFinite(currentSize) || currentSize < 0) {
            idx += 1;
            continue;
          }
          remaining = currentSize;
        }

        if (buffer.length < remaining + 1) {
          break;
        }

        const content = buffer.subarray(0, remaining);
        buffer = buffer.subarray(remaining + 1); // skip trailing LF after blob payload
        if (currentSize <= maxFileBytes && !content.includes(0)) {
          blobs.set(currentOid, Buffer.from(content));
        }
        remaining = -1;
        idx += 1;
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      processBuffer();
    });
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      processBuffer();
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(msg || `git cat-file exited with status ${code}`));
        return;
      }
      resolve(blobs);
    });

    child.stdin.write(`${unique.join("\n")}\n`);
    child.stdin.end();
  });
}

function readSafeWorktreeFile(
  realRoot: string,
  relPosixPath: string,
  maxFileBytes: number,
): string | null {
  const target = path.resolve(realRoot, ...relPosixPath.split("/"));
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("symlink or non-regular file");
  }
  const realTarget = fs.realpathSync(target);
  const rootCmp = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const targetCmp = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  if (targetCmp !== rootCmp && !targetCmp.startsWith(prefix)) {
    throw new Error("path escapes repository root");
  }
  if (stat.size > maxFileBytes) {
    throw new Error("file exceeds byte limit");
  }
  const data = fs.readFileSync(realTarget);
  if (data.length > maxFileBytes) {
    throw new Error("file exceeds byte limit");
  }
  if (data.includes(0)) {
    throw new Error("binary file");
  }
  return data.toString("utf8");
}

function countLineDelta(before: string | undefined, after: string | undefined): {
  additions: number;
  deletions: number;
} {
  const aLines = before !== undefined ? before.split(/\r?\n/) : [];
  const bLines = after !== undefined ? after.split(/\r?\n/) : [];
  const aSet = new Map<string, number>();
  for (const line of aLines) {
    aSet.set(line, (aSet.get(line) ?? 0) + 1);
  }
  let shared = 0;
  for (const line of bLines) {
    const count = aSet.get(line) ?? 0;
    if (count > 0) {
      shared += 1;
      aSet.set(line, count - 1);
    }
  }
  return {
    additions: Math.max(0, bLines.length - shared),
    deletions: Math.max(0, aLines.length - shared),
  };
}

export class LocalSnapshotCollector {
  public async collect(
    rootPath: string,
    limits: SnapshotCollectionLimits = {},
    signal?: AbortSignal,
  ): Promise<CollectedWorkspaceSnapshot> {
    const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

    let realRoot: string;
    try {
      realRoot = fs.realpathSync(rootPath);
    } catch {
      throw new DependencyDoctorError(
        "invalid_repository",
        "Selected workspace directory could not be accessed.",
      );
    }

    let headSha = "EMPTY";
    try {
      const topLevel = await runGit(realRoot, ["rev-parse", "--is-inside-work-tree"], signal);
      if (topLevel.stdout.toString("utf8").trim() !== "true") {
        throw new DependencyDoctorError("invalid_repository", "Selected folder is not a Git repository.");
      }
      try {
        const rev = await runGit(realRoot, ["rev-parse", "--verify", "HEAD"], signal);
        headSha = rev.stdout.toString("utf8").trim() || "EMPTY";
      } catch {
        headSha = "EMPTY";
      }
    } catch (err) {
      if (err instanceof DependencyDoctorError) {
        throw err;
      }
      throw new DependencyDoctorError(
        "invalid_repository",
        "Git CLI is required to inspect local commit history, or the folder is not a valid Git repository.",
        { cause: err },
      );
    }

    const baseEntries = new Map<string, { mode: string; oid: string }>();
    if (headSha !== "EMPTY") {
      const { stdout } = await runGit(realRoot, ["ls-tree", "-rz", headSha], signal);
      for (const rec of parseNulRecords(stdout)) {
        const tab = rec.indexOf("\t");
        if (tab === -1) {
          continue;
        }
        const [mode, , oid] = rec.slice(0, tab).split(/\s+/);
        const rel = toPosixPath(rec.slice(tab + 1));
        if (mode && oid) {
          baseEntries.set(rel, { mode, oid });
        }
      }
    }

    const indexEntries = new Map<string, { mode: string; oid: string }>();
    {
      const { stdout } = await runGit(realRoot, ["ls-files", "--stage", "-z"], signal);
      for (const rec of parseNulRecords(stdout)) {
        const tab = rec.indexOf("\t");
        if (tab === -1) {
          continue;
        }
        const [mode, oid, stage] = rec.slice(0, tab).split(/\s+/);
        const rel = toPosixPath(rec.slice(tab + 1));
        if (stage && stage !== "0") {
          throw new DependencyDoctorError(
            "merge_conflict",
            `Resolve Git merge conflicts in ${rel} before analysis.`,
          );
        }
        if (mode && oid) {
          indexEntries.set(rel, { mode, oid });
        }
      }
    }

    const dirtySet = new Set<string>();
    {
      const { stdout } = await runGit(
        realRoot,
        ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "--"],
        signal,
      );
      for (const item of parseNulRecords(stdout)) {
        dirtySet.add(toPosixPath(item));
      }
    }

    const untrackedSet = new Set<string>();
    {
      const { stdout } = await runGit(
        realRoot,
        ["ls-files", "--others", "--exclude-standard", "-z"],
        signal,
      );
      for (const item of parseNulRecords(stdout)) {
        untrackedSet.add(toPosixPath(item));
      }
    }

    const renames = new Map<string, string>();
    if (headSha !== "EMPTY") {
      const { stdout } = await runGit(
        realRoot,
        ["diff", "--cached", "--no-ext-diff", "--name-status", "-z", "-M", "--diff-filter=R", headSha, "--"],
        signal,
      );
      const fields = parseNulRecords(stdout);
      for (let i = 0; i + 2 < fields.length; i += 3) {
        const oldPath = toPosixPath(fields[i + 1]);
        const newPath = toPosixPath(fields[i + 2]);
        if (isEligibleSnapshotSourcePath(oldPath) && isEligibleSnapshotSourcePath(newPath)) {
          renames.set(newPath, oldPath);
        }
      }
    }

    const allPaths = Array.from(
      new Set([...baseEntries.keys(), ...indexEntries.keys(), ...untrackedSet]),
    ).sort();

    let excludedSensitiveCount = 0;
    const candidatePaths: string[] = [];
    for (const p of allPaths) {
      if (isSensitiveOrExcludedPath(p)) {
        excludedSensitiveCount += 1;
        continue;
      }
      if (isEligibleSnapshotSourcePath(p)) {
        candidatePaths.push(p);
      }
    }

    let treeTruncated = false;
    let filesTruncated = false;
    let pathsToRead = candidatePaths;
    if (candidatePaths.length > maxFiles) {
      treeTruncated = true;
      pathsToRead = candidatePaths.slice(0, maxFiles);
    }

    const warnings: string[] = [];
    const skippedFiles: string[] = [];
    if (treeTruncated) {
      warnings.push(
        `Workspace source count (${candidatePaths.length}) exceeded limit (${maxFiles}); snapshot is incomplete.`,
      );
    }

    const oidsToFetch: string[] = [];
    for (const p of pathsToRead) {
      const baseEntry = baseEntries.get(p);
      if (baseEntry && baseEntry.mode.startsWith("100")) {
        oidsToFetch.push(baseEntry.oid);
      }
      const idxEntry = indexEntries.get(p);
      if (idxEntry && idxEntry.mode.startsWith("100") && !dirtySet.has(p)) {
        oidsToFetch.push(idxEntry.oid);
      }
    }

    const blobMap = await readGitBlobsBatch(realRoot, oidsToFetch, maxFileBytes, signal);
    const baseFiles: Record<string, string> = {};
    const headFiles: Record<string, string> = {};
    let totalBytes = 0;

    for (const p of pathsToRead) {
      try {
        let baseContent: string | undefined;
        let headContent: string | undefined;

        const baseEntry = baseEntries.get(p);
        if (baseEntry) {
          if (!baseEntry.mode.startsWith("100")) {
            throw new Error("symlink or submodule");
          }
          const buf = blobMap.get(baseEntry.oid);
          if (!buf) {
            throw new Error("file exceeds byte limit or contains binary data");
          }
          baseContent = buf.toString("utf8");
        }

        const idxEntry = indexEntries.get(p);
        if (idxEntry && !dirtySet.has(p)) {
          if (!idxEntry.mode.startsWith("100")) {
            throw new Error("symlink or submodule");
          }
          const buf = blobMap.get(idxEntry.oid);
          if (!buf) {
            throw new Error("file exceeds byte limit or contains binary data");
          }
          headContent = buf.toString("utf8");
        } else if (idxEntry || untrackedSet.has(p)) {
          const diskContent = readSafeWorktreeFile(realRoot, p, maxFileBytes);
          if (diskContent !== null) {
            headContent = diskContent;
          }
        }

        const itemBytes =
          (baseContent ? Buffer.byteLength(baseContent, "utf8") : 0) +
          (headContent ? Buffer.byteLength(headContent, "utf8") : 0);
        if (totalBytes + itemBytes > maxTotalBytes) {
          filesTruncated = true;
          skippedFiles.push(p);
          warnings.push(`Snapshot byte budget (${Math.round(maxTotalBytes / (1024 * 1024))} MiB) reached; skipping remaining files.`);
          continue;
        }
        totalBytes += itemBytes;

        if (baseContent !== undefined) {
          baseFiles[p] = baseContent;
        }
        if (headContent !== undefined) {
          headFiles[p] = headContent;
        }
      } catch (err) {
        delete baseFiles[p];
        delete headFiles[p];
        skippedFiles.push(p);
        warnings.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const validRenames = new Map<string, string>();
    for (const [nextPath, prevPath] of renames.entries()) {
      if (
        prevPath in baseFiles &&
        nextPath in headFiles &&
        !(prevPath in headFiles) &&
        !(nextPath in baseFiles)
      ) {
        validRenames.set(nextPath, prevPath);
      }
    }
    const consumedOldPaths = new Set(validRenames.values());
    const unionPaths = Array.from(
      new Set([...Object.keys(baseFiles), ...Object.keys(headFiles)]),
    ).sort();

    const changedFiles: RemoteSnapshotChange[] = [];
    for (const p of unionPaths) {
      if (consumedOldPaths.has(p)) {
        continue;
      }
      const prev = validRenames.get(p);
      const oldKey = prev ?? p;
      const before = baseFiles[oldKey];
      const after = headFiles[p];
      if (!prev && before === after) {
        continue;
      }
      let status: RemoteSnapshotChange["status"];
      if (prev) {
        status = "renamed";
      } else if (before === undefined) {
        status = "added";
      } else if (after === undefined) {
        status = "removed";
      } else {
        status = "modified";
      }
      const delta = countLineDelta(before, after);
      changedFiles.push({
        path: p,
        previous_path: prev,
        status,
        additions: delta.additions,
        deletions: delta.deletions,
        patch: "",
        patch_available: false,
      });
    }

    const baseCount = Object.keys(baseFiles).length;
    const headCount = Object.keys(headFiles).length;
    const snapshotComplete = !treeTruncated && !filesTruncated && skippedFiles.length === 0;

    return {
      payload: {
        source: "local",
        repository: sanitizeWorkspaceName(realRoot),
        base_ref: headSha,
        head_ref: "WORKTREE",
        changed_files: changedFiles,
        base_files: baseFiles,
        head_files: headFiles,
        metadata: {
          total_files: unionPaths.length,
          base_files_count: baseCount,
          head_files_count: headCount,
          changed_files_count: changedFiles.length,
          snapshot_complete: snapshotComplete,
          comparison_mode: "working_tree",
          warnings,
          skipped_files: skippedFiles,
          tree_truncated: treeTruncated,
          files_truncated: filesTruncated,
        },
      },
      excludedSensitiveCount,
      hasRemoteSnapshotChanges: changedFiles.length > 0,
    };
  }
}
