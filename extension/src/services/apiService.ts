import * as http from "http";
import * as https from "https";
import * as net from "net";
import { isLoopbackUrl } from "../types/configuration";
import { DependencyDoctorError, mapBackendErrorCode } from "../utils/errors";
import { logger } from "../utils/logger";

export interface HttpRequestOptions {
  baseUrl: string;
  path: string;
  timeoutMs: number;
  bearerToken?: string;
  signal?: AbortSignal;
  body?: unknown;
  retries?: number;
  confirmRemoteAuth?: (origin: string) => Promise<boolean>;
}

export interface JsonResponseWithMeta<T> {
  statusCode: number;
  durationMs: number;
  data: T;
}

const approvedRemoteOrigins = new Set<string>();

function isMockedFetch(): boolean {
  const f = globalThis.fetch as unknown as { mock?: unknown; __isMockFunction?: boolean } | undefined;
  return Boolean(f && (f.mock !== undefined || f.__isMockFunction === true));
}

function createDirectHttpAgent(isHttps: boolean): http.Agent {
  const AgentCtor = isHttps ? https.Agent : http.Agent;
  return new AgentCtor({ keepAlive: false });
}

async function performDirectLoopbackRequest(options: {
  method: "GET" | "POST";
  url: URL;
  headers: Record<string, string>;
  bodyString?: string;
  signal: AbortSignal;
}): Promise<{ statusCode: number; text: string }> {
  const { method, url, headers, bodyString, signal } = options;
  const isHttps = url.protocol === "https:";
  const defaultPort = isHttps ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;

  const hostsToTry =
    url.hostname.toLowerCase() === "localhost"
      ? ["127.0.0.1", "::1"]
      : [url.hostname.replace(/^\[|\]$/g, "")];

  let lastError: unknown;
  for (const connectHost of hostsToTry) {
    try {
      return await executeNodeRequest({
        method,
        isHttps,
        connectHost,
        hostHeader: url.host,
        port,
        pathWithQuery: `${url.pathname}${url.search}`,
        headers,
        bodyString,
        signal,
      });
    } catch (err) {
      lastError = err;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
      if (errCode !== "ECONNREFUSED" && errCode !== "EHOSTUNREACH") {
        throw err;
      }
    }
  }
  throw lastError;
}

function executeNodeRequest(params: {
  method: "GET" | "POST";
  isHttps: boolean;
  connectHost: string;
  hostHeader: string;
  port: number;
  pathWithQuery: string;
  headers: Record<string, string>;
  bodyString?: string;
  signal: AbortSignal;
}): Promise<{ statusCode: number; text: string }> {
  const {
    method,
    isHttps,
    connectHost,
    hostHeader,
    port,
    pathWithQuery,
    headers,
    bodyString,
    signal,
  } = params;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const requestHeaders: Record<string, string> = {
      ...headers,
      Host: hostHeader,
    };
    if (bodyString !== undefined) {
      requestHeaders["Content-Length"] = String(Buffer.byteLength(bodyString, "utf8"));
    }

    const agent = createDirectHttpAgent(isHttps);
    const transport = isHttps ? https : http;

    const req = transport.request(
      {
        hostname: connectHost,
        port,
        path: pathWithQuery,
        method,
        headers: requestHeaders,
        agent,
        // Bypass any VS Code / system proxy monkey-patching by opening direct TCP socket for loopback.
        createConnection: isHttps
          ? undefined
          : (opts, cb) =>
              net.createConnection(
                {
                  host: connectHost,
                  port: Number(opts.port ?? port),
                },
                cb as (() => void) | undefined,
              ),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          agent.destroy();
          reject(
            new DependencyDoctorError(
              "redirect_blocked",
              `Unexpected redirect (${statusCode}) from backend endpoint.`,
              { statusCode },
            ),
          );
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          signal.removeEventListener("abort", onAbort);
          agent.destroy();
          resolve({
            statusCode,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => {
          signal.removeEventListener("abort", onAbort);
          agent.destroy();
          reject(err);
        });
      },
    );

    const onAbort = (): void => {
      req.destroy(new DOMException("Aborted", "AbortError"));
      agent.destroy();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      agent.destroy();
      reject(err);
    });

    if (bodyString !== undefined) {
      req.write(bodyString, "utf8");
    }
    req.end();
  });
}

export class ApiService {
  public async getJson<T>(options: HttpRequestOptions): Promise<T> {
    const res = await this.getJsonWithMeta<T>(options);
    return res.data;
  }

  public async getJsonWithMeta<T>(options: HttpRequestOptions): Promise<JsonResponseWithMeta<T>> {
    const maxAttempts = Math.max(1, (options.retries ?? 1) + 1);
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.requestJsonWithMeta<T>("GET", options);
      } catch (err) {
        lastError = err;
        const canRetry =
          err instanceof DependencyDoctorError &&
          err.retryable &&
          attempt < maxAttempts &&
          !options.signal?.aborted;
        if (!canRetry) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }

    throw lastError;
  }

  public async postJson<T>(options: HttpRequestOptions): Promise<T> {
    // Never blindly retry mutating or expensive analysis POST operations.
    const res = await this.requestJsonWithMeta<T>("POST", options);
    return res.data;
  }

  private async requestJsonWithMeta<T>(
    method: "GET" | "POST",
    options: HttpRequestOptions,
  ): Promise<JsonResponseWithMeta<T>> {
    const targetUrl = this.buildTrustedUrl(options.baseUrl, options.path);

    if (options.bearerToken && !isLoopbackUrl(targetUrl.origin) && !approvedRemoteOrigins.has(targetUrl.origin)) {
      if (!options.confirmRemoteAuth) {
        throw new DependencyDoctorError(
          "untrusted_remote_backend",
          `Refusing to send session credentials to unconfirmed non-loopback backend (${targetUrl.origin}).`,
        );
      }
      const approved = await options.confirmRemoteAuth(targetUrl.origin);
      if (!approved) {
        throw new DependencyDoctorError(
          "request_cancelled",
          "Cancelled request to non-loopback backend.",
        );
      }
      approvedRemoteOrigins.add(targetUrl.origin);
    }

    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        throw new DependencyDoctorError("request_cancelled", "The request was cancelled.");
      }
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => controller.abort("timeout"), options.timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const bodyString = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    if (bodyString !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.bearerToken) {
      headers["Authorization"] = `Bearer ${options.bearerToken}`;
    }

    const startedAt = Date.now();
    try {
      logger.info(`${method} ${targetUrl.origin}${targetUrl.pathname}`);
      let statusCode: number;
      let text: string;

      if (isLoopbackUrl(targetUrl.origin) && !isMockedFetch()) {
        const direct = await performDirectLoopbackRequest({
          method,
          url: targetUrl,
          headers,
          bodyString,
          signal: controller.signal,
        });
        statusCode = direct.statusCode;
        text = direct.text;
      } else {
        const response = await fetch(targetUrl.toString(), {
          method,
          headers,
          body: bodyString,
          redirect: "error",
          signal: controller.signal,
        });
        statusCode = response.status;
        text = await response.text();
      }

      const durationMs = Date.now() - startedAt;
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          if (statusCode >= 200 && statusCode < 300) {
            throw new DependencyDoctorError(
              "invalid_response",
              "Backend returned invalid JSON.",
              { statusCode },
            );
          }
        }
      }

      if (statusCode < 200 || statusCode >= 300) {
        const errPayload =
          typeof parsed === "object" && parsed !== null
            ? (parsed as { error?: string; detail?: string })
            : {};
        const code = typeof errPayload.error === "string" ? errPayload.error : `http_${statusCode}`;
        const detail = typeof errPayload.detail === "string" ? errPayload.detail : undefined;
        throw new DependencyDoctorError(
          code,
          mapBackendErrorCode(code, detail, statusCode),
          {
            statusCode,
            retryable: method === "GET" && (statusCode === 502 || statusCode === 503 || statusCode === 504),
          },
        );
      }

      return { statusCode, durationMs, data: parsed as T };
    } catch (err) {
      if (err instanceof DependencyDoctorError) {
        throw err;
      }
      if (controller.signal.aborted) {
        if (options.signal?.aborted) {
          throw new DependencyDoctorError("request_cancelled", "The request was cancelled.", { cause: err });
        }
        throw new DependencyDoctorError(
          "request_timeout",
          "The backend request timed out before completing.",
          { statusCode: 504, cause: err },
        );
      }
      const rawCode = (err as NodeJS.ErrnoException | undefined)?.code;
      const reasonSuffix = rawCode ? ` [${rawCode}]` : "";
      throw new DependencyDoctorError(
        "backend_offline",
        `Cannot reach Dependency Doctor backend at ${targetUrl.origin}${reasonSuffix}. Ensure the service is running.`,
        { retryable: method === "GET", cause: err },
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private buildTrustedUrl(baseUrl: string, path: string): URL {
    let base: URL;
    try {
      base = new URL(baseUrl);
    } catch {
      throw new DependencyDoctorError("invalid_config", "Configured backend URL is invalid.");
    }
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw new DependencyDoctorError("invalid_config", "Backend URL must use HTTP or HTTPS.");
    }
    const basePath = base.pathname.replace(/\/+$/, "");
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const full = new URL(`${base.origin}${basePath}${cleanPath}`);
    if (full.origin !== base.origin || (basePath && !full.pathname.startsWith(`${basePath}/`))) {
      throw new DependencyDoctorError("invalid_config", "Backend path resolved outside configured origin.");
    }
    return full;
  }
}
