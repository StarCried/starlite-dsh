import { execFile, spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { release } from "node:os";
import { posix, win32 } from "node:path";
import {
  HUB_PROTOCOL_VERSION,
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
  readonly executable?: string;
  readonly fetch?: typeof fetch;
  readonly spawnDesktop?: (executable: string) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export class StarLiteHubClient {
  readonly #options: HubClientOptions;
  readonly #fetch: typeof fetch;
  #cached: HubRuntimeDescriptor | undefined;

  constructor(options: HubClientOptions = {}) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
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
    if (this.#cached && (await this.checkHealth(this.#cached))) {
      return this.#cached;
    }
    this.#cached = undefined;
    const file = await this.resolveHubFile();
    if (!file) return undefined;
    const descriptor = await readHubDescriptor(file);
    if (!descriptor) return undefined;
    if (!(await this.checkHealth(descriptor))) return undefined;
    this.#cached = descriptor;
    return descriptor;
  }

  async ensureRunning(options: { autoLaunch?: boolean; waitMs?: number } = {}): Promise<HubRuntimeDescriptor | undefined> {
    const live = await this.discover();
    if (live) return live;
    if (!options.autoLaunch) return undefined;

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
      const ready = await this.discover();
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

  async registerSource(
    registration: Omit<HubSourceRegistration, "protocolVersion">,
    options: { autoLaunch?: boolean; waitMs?: number } = {},
  ): Promise<boolean> {
    const payload = parseHubSourceRegistration({
      protocolVersion: HUB_PROTOCOL_VERSION,
      ...registration,
    });
    const descriptor = await this.ensureRunning(options);
    if (!descriptor) return false;
    return this.#postNoContent(descriptor, "/v1/source/register", payload);
  }

  async heartbeat(sourceId: string): Promise<boolean> {
    const descriptor = await this.discover();
    if (!descriptor) return false;
    return this.#postNoContent(descriptor, "/v1/source/heartbeat", {
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId,
    });
  }

  async unregisterSource(sourceId: string): Promise<boolean> {
    const descriptor = await this.discover();
    if (!descriptor) return false;
    return this.#postNoContent(descriptor, "/v1/source/unregister", {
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
    const descriptor = await this.ensureRunning(options);
    if (!descriptor) return false;
    return this.#postNoContent(descriptor, "/v1/event", payload);
  }

  async controlInspect(sourceId: string): Promise<Record<string, unknown> | undefined> {
    const descriptor = await this.discover();
    if (!descriptor) return undefined;
    return this.#postJson(
      descriptor,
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
    const descriptor = await this.discover();
    if (!descriptor) return undefined;
    return this.#postJson(descriptor, "/v1/control/command", payload, CONTROL_TIMEOUT_MS);
  }

  async #postNoContent(
    descriptor: HubRuntimeDescriptor,
    path: string,
    body: unknown,
  ): Promise<boolean> {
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
    descriptor: HubRuntimeDescriptor,
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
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

export async function readHubDescriptor(filePath: string): Promise<HubRuntimeDescriptor | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    if (Buffer.byteLength(text, "utf8") > 4_096) return undefined;
    return parseHubRuntimeDescriptor(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

export function sanitizedLaunchEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "Path",
    "HOME",
    "LANG",
    "LC_ALL",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "WSL_INTEROP",
    "WSL_DISTRO_NAME",
    "STARLITE_HUB_FILE",
  ]) {
    if (source[name] !== undefined) result[name] = source[name];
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
