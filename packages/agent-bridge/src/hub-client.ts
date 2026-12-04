import { execFile, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { release } from "node:os";
import { posix, win32 } from "node:path";
import {
  HUB_PROTOCOL_VERSION,
  MAX_HUB_BYTES,
  parseHubControlCommandRequest,
  parseHubEventInput,
  parseHubRuntimeDescriptor,
  parseHubSourceRegistration,
  type HubControlCommandRequest,
  type HubEventInput,
  type HubRuntimeDescriptor,
  type HubSourceRegistration,
} from "@starcried/starlite-dsh-protocol";

const DEFAULT_APP_ID = "com.starcried.dsh-inochi2d-pet";
const HEALTH_TIMEOUT_MS = 1_500;
const REQUEST_TIMEOUT_MS = 5_000;
const CONTROL_TIMEOUT_MS = 40_000;

export type HubControlCommandInput =
  HubControlCommandRequest extends infer U
    ? U extends HubControlCommandRequest
      ? Omit<U, "protocolVersion">
      : never
    : never;

export interface HubClientOptions {
  readonly prepareExecutable?: () => Promise<string>;
  readonly hubFile?: string;
  readonly socketPath?: string;
  readonly executable?: string;
  readonly fetch?: typeof fetch;
  readonly spawnDesktop?: (executable: string) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

type HubEndpoint =
  | { readonly kind: "tcp"; readonly descriptor: HubRuntimeDescriptor }
  | { readonly kind: "unix"; readonly socketPath: string };

export class StarLiteHubClient {
  readonly #options: HubClientOptions;
  readonly #fetch: typeof fetch;
  #cached: HubEndpoint | undefined;

  constructor(options: HubClientOptions = {}) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  resolveHubSocket(): string | undefined {
    const env = this.#options.env ?? process.env;
    if (this.#options.socketPath?.trim()) return this.#options.socketPath.trim();
    if (env.STARLITE_HUB_SOCKET?.trim()) return env.STARLITE_HUB_SOCKET.trim();

    const platform = this.#options.platform ?? process.platform;
    if (platform === "linux" && !isWslEnvironment(env)) {
      const xdgCache = env.XDG_CACHE_HOME?.trim();
      const home = env.HOME?.trim();
      const cacheRoot =
        xdgCache && xdgCache.startsWith("/")
          ? xdgCache
          : home && home.startsWith("/")
            ? posix.join(home, ".cache")
            : undefined;
      return cacheRoot ? posix.join(cacheRoot, "starlite", "hub.sock") : undefined;
    }
    return undefined;
  }

  isRemoteUnixTransport(): boolean {
    const env = this.#options.env ?? process.env;
    if (this.#options.hubFile || env.STARLITE_HUB_FILE?.trim()) return false;
    return Boolean(this.resolveHubSocket());
  }

  async resolveHubFile(): Promise<string | undefined> {
    const env = this.#options.env ?? process.env;
    if (this.#options.hubFile) return this.#options.hubFile;
    if (env.STARLITE_HUB_FILE?.trim()) return env.STARLITE_HUB_FILE.trim();

    const platform = this.#options.platform ?? process.platform;
    if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA?.trim();
      if (!localAppData) return undefined;
      return win32.join(localAppData, DEFAULT_APP_ID, "hub.json");
    }
    if (platform === "linux" && isWslEnvironment(env)) {
      const windowsLocal = await readWindowsLocalAppData().catch(() => undefined);
      if (!windowsLocal) return undefined;
      const wslLocal = await wslPathUnix(windowsLocal).catch(() => undefined);
      return wslLocal ? posix.join(wslLocal, DEFAULT_APP_ID, "hub.json") : undefined;
    }
    return undefined;
  }

  async resolveExecutable(): Promise<string | undefined> {
    const env = this.#options.env ?? process.env;
    const explicit =
      this.#options.executable?.trim() ||
      env.STARLITE_EXE?.trim() ||
      env.DSH_INOCHI2D_PET_EXE?.trim();
    if (explicit) {
      return (await isRegularFile(explicit)) ? explicit : undefined;
    }

    const platform = this.#options.platform ?? process.platform;
    const baseDir =
      platform === "win32"
        ? env.LOCALAPPDATA?.trim()
        : platform === "linux" && isWslEnvironment(env)
          ? await readWindowsLocalAppData()
              .then(p => (p ? wslPathUnix(p) : undefined))
              .catch(() => undefined)
          : undefined;
    if (!baseDir) return undefined;

    const join = platform === "win32" ? win32.join : posix.join;
    const companionsRoot = join(baseDir, "StarCried", "StarLite", "companions");
    try {
      const entries = await readdir(companionsRoot, { withFileTypes: true });
      const candidates: Array<{ path: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        for (const exeName of ["starlite.exe", "dsh-inochi2d-pet.exe"]) {
          const candidate = join(companionsRoot, entry.name, exeName);
          const info = await stat(candidate).catch(() => undefined);
          if (info?.isFile()) {
            candidates.push({ path: candidate, mtimeMs: info.mtimeMs });
          }
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return candidates[0]?.path;
    } catch {
      return undefined;
    }
  }

  async discover(): Promise<HubRuntimeDescriptor | undefined> {
    const endpoint = await this.#discoverEndpoint();
    return endpoint?.kind === "tcp" ? endpoint.descriptor : undefined;
  }

  async discoverTransport(): Promise<
    { readonly kind: "tcp"; readonly port: number } | { readonly kind: "unix"; readonly socketPath: string } | undefined
  > {
    const endpoint = await this.#discoverEndpoint();
    if (!endpoint) return undefined;
    return endpoint.kind === "tcp"
      ? { kind: "tcp", port: endpoint.descriptor.port }
      : { kind: "unix", socketPath: endpoint.socketPath };
  }

  async #discoverEndpoint(): Promise<HubEndpoint | undefined> {
    if (this.#cached && (await this.#checkEndpointHealth(this.#cached))) {
      return this.#cached;
    }
    this.#cached = undefined;

    const env = this.#options.env ?? process.env;
    const explicitSocket =
      this.#options.socketPath?.trim() || env.STARLITE_HUB_SOCKET?.trim() || undefined;
    const explicitHubFile =
      this.#options.hubFile?.trim() || env.STARLITE_HUB_FILE?.trim() || undefined;

    if (explicitSocket && !explicitHubFile) {
      if (await this.#checkSocketHealth(explicitSocket)) {
        const endpoint: HubEndpoint = { kind: "unix", socketPath: explicitSocket };
        this.#cached = endpoint;
        return endpoint;
      }
      return undefined;
    }

    const file = await this.resolveHubFile();
    if (file) {
      const descriptor = await readHubDescriptor(file);
      if (descriptor && (await this.checkHealth(descriptor))) {
        const endpoint: HubEndpoint = { kind: "tcp", descriptor };
        this.#cached = endpoint;
        return endpoint;
      }
    }

    const socketPath = this.resolveHubSocket();
    if (socketPath && (await this.#checkSocketHealth(socketPath))) {
      const endpoint: HubEndpoint = { kind: "unix", socketPath };
      this.#cached = endpoint;
      return endpoint;
    }
    return undefined;
  }

  async ensureRunning(options: { autoLaunch?: boolean; waitMs?: number } = {}): Promise<HubRuntimeDescriptor | undefined> {
    const endpoint = await this.#ensureEndpoint(options);
    return endpoint?.kind === "tcp" ? endpoint.descriptor : undefined;
  }

  async #ensureEndpoint(options: { autoLaunch?: boolean; waitMs?: number } = {}): Promise<HubEndpoint | undefined> {
    const live = await this.#discoverEndpoint();
    if (live) return live;
    if (!options.autoLaunch) return undefined;
    if (this.isRemoteUnixTransport()) return undefined;

    const executable = this.#options.prepareExecutable
      ? await this.#options.prepareExecutable()
      : await this.resolveExecutable();
    if (!executable) return undefined;
    try {
      if (this.#options.spawnDesktop) {
        await this.#options.spawnDesktop(executable);
      } else {
        await spawnDesktopCompanion(executable, this.#options.env ?? process.env, this.#options.platform ?? process.platform);
      }
    } catch {
      return undefined;
    }

    const deadline = Date.now() + (options.waitMs ?? 8_000);
    while (Date.now() < deadline) {
      const ready = await this.#discoverEndpoint();
      if (ready) return ready;
      await sleep(150);
    }
    return undefined;
  }

  async checkHealth(descriptor: HubRuntimeDescriptor): Promise<boolean> {
    try {
      const response = await this.#fetch(`http://127.0.0.1:${descriptor.port}/v1/health`, {
        method: "GET",
        headers: { Authorization: `Bearer ${descriptor.token}` },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.status === 204;
    } catch {
      return false;
    }
  }

  async #checkSocketHealth(socketPath: string): Promise<boolean> {
    const response = await unixHttpRequest(socketPath, "GET", "/v1/health", undefined, HEALTH_TIMEOUT_MS);
    return response?.status === 204;
  }

  async #checkEndpointHealth(endpoint: HubEndpoint): Promise<boolean> {
    return endpoint.kind === "tcp"
      ? this.checkHealth(endpoint.descriptor)
      : this.#checkSocketHealth(endpoint.socketPath);
  }

  async registerSource(
    registration: Omit<HubSourceRegistration, "protocolVersion">,
    options: { autoLaunch?: boolean; waitMs?: number } = {},
  ): Promise<boolean> {
    const payload = parseHubSourceRegistration({
      protocolVersion: HUB_PROTOCOL_VERSION,
      ...registration,
    });
    const endpoint = await this.#ensureEndpoint(options);
    if (!endpoint) return false;
    return this.#postNoContent(endpoint, "/v1/source/register", payload);
  }

  async heartbeat(sourceId: string): Promise<boolean> {
    const endpoint = await this.#discoverEndpoint();
    if (!endpoint) return false;
    return this.#postNoContent(endpoint, "/v1/source/heartbeat", {
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId,
    });
  }

  async unregisterSource(sourceId: string): Promise<boolean> {
    const endpoint = await this.#discoverEndpoint();
    if (!endpoint) return false;
    return this.#postNoContent(endpoint, "/v1/source/unregister", {
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId,
    });
  }

  async sendEvent(
    event: Omit<HubEventInput, "protocolVersion">,
    options: { autoLaunch?: boolean; waitMs?: number } = {},
  ): Promise<boolean> {
    const payload = parseHubEventInput({
      protocolVersion: HUB_PROTOCOL_VERSION,
      ...event,
    });
    const endpoint = await this.#ensureEndpoint(options);
    if (!endpoint) return false;
    return this.#postNoContent(endpoint, "/v1/event", payload);
  }

  async controlInspect(sourceId: string): Promise<Record<string, unknown> | undefined> {
    const endpoint = await this.#discoverEndpoint();
    if (!endpoint) return undefined;
    return this.#postJson(
      endpoint,
      "/v1/control/inspect",
      { protocolVersion: HUB_PROTOCOL_VERSION, sourceId },
      REQUEST_TIMEOUT_MS,
    );
  }

  async controlCommand(
    request: HubControlCommandInput,
  ): Promise<Record<string, unknown> | undefined> {
    const payload = parseHubControlCommandRequest({
      protocolVersion: HUB_PROTOCOL_VERSION,
      ...request,
    });
    const endpoint = await this.#discoverEndpoint();
    if (!endpoint) return undefined;
    return this.#postJson(endpoint, "/v1/control/command", payload, CONTROL_TIMEOUT_MS);
  }

  async #postNoContent(
    endpoint: HubEndpoint,
    path: string,
    body: unknown,
  ): Promise<boolean> {
    if (endpoint.kind === "unix") {
      const response = await unixHttpRequest(
        endpoint.socketPath,
        "POST",
        path,
        body,
        REQUEST_TIMEOUT_MS,
      );
      if (!response) {
        this.#cached = undefined;
        return false;
      }
      return response.status >= 200 && response.status < 300;
    }
    const { descriptor } = endpoint;
    try {
      const response = await this.#fetch(`http://127.0.0.1:${descriptor.port}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status === 401) this.#cached = undefined;
      return response.ok;
    } catch {
      this.#cached = undefined;
      return false;
    }
  }

  async #postJson(
    endpoint: HubEndpoint,
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
    if (endpoint.kind === "unix") {
      const response = await unixHttpRequest(endpoint.socketPath, "POST", path, body, timeoutMs);
      if (!response) {
        this.#cached = undefined;
        return undefined;
      }
      if (response.status < 200 || response.status >= 300) return undefined;
      return response.body && typeof response.body === "object" && !Array.isArray(response.body)
        ? (response.body as Record<string, unknown>)
        : undefined;
    }
    const { descriptor } = endpoint;
    try {
      const response = await this.#fetch(`http://127.0.0.1:${descriptor.port}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401) this.#cached = undefined;
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      const parsed: unknown = await response.json();
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      this.#cached = undefined;
      return undefined;
    }
  }
}

async function unixHttpRequest(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ readonly status: number; readonly body?: unknown } | undefined> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: { readonly status: number; readonly body?: unknown } | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        timeout: timeoutMs,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": String(payload.byteLength),
            }
          : {},
      },
      res => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > MAX_HUB_BYTES) {
            res.destroy();
            finish(undefined);
            return;
          }
          chunks.push(buf);
        });
        res.once("end", () => {
          const status = res.statusCode ?? 0;
          if (chunks.length === 0) {
            finish({ status });
            return;
          }
          try {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            finish({ status, ...(text ? { body: JSON.parse(text) as unknown } : {}) });
          } catch {
            finish({ status });
          }
        });
        res.once("error", () => finish(undefined));
      },
    );
    req.once("timeout", () => {
      req.destroy();
      finish(undefined);
    });
    req.once("error", () => finish(undefined));
    if (payload) req.write(payload);
    req.end();
  });
}

export async function readHubDescriptor(filePath: string): Promise<HubRuntimeDescriptor | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    if (Buffer.byteLength(text, "utf8") > 4_096) return undefined;
    return parseHubRuntimeDescriptor(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

const ALLOWED_LAUNCH_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
  "PROGRAMDATA",
  "ALLUSERSPROFILE",
  "SYSTEMDRIVE",
  "COMSPEC",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "WSL_INTEROP",
  "WSL_DISTRO_NAME",
  "STARLITE_HUB_FILE",
]);

export function sanitizedLaunchEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && ALLOWED_LAUNCH_ENV_NAMES.has(name.toUpperCase())) {
      result[name] = value;
    }
  }
  return result;
}

async function spawnDesktopCompanion(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--agent-launch"], {
      detached: platform === "win32",
      shell: false,
      stdio: "ignore",
      windowsHide: true,
      env: sanitizedLaunchEnv(env),
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    child.once("error", error => finish(error));
    child.once("spawn", () => finish());
    child.unref();
  });
}

function isWslEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WSL_INTEROP || env.WSL_DISTRO_NAME) || release().toLowerCase().includes("microsoft");
}

function execText(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 3_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

async function readWindowsLocalAppData(): Promise<string | undefined> {
  const out = await execText("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); [Environment]::GetFolderPath('LocalApplicationData')",
  ]);
  return out || undefined;
}

async function wslPathUnix(windowsPath: string): Promise<string | undefined> {
  const out = await execText("wslpath", ["-u", windowsPath]);
  return out || undefined;
}

async function isRegularFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() === true;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
