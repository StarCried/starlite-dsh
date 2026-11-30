import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  HUB_PROTOCOL_VERSION,
  parseHubRuntimeDescriptor,
  type HubRuntimeDescriptor,
} from "@starcried/starlite-dsh-protocol";
import { companionEnvironment, type WindowsCompanionHost } from "./launcher.js";

const DEFAULT_APP_ID = "com.starcried.dsh-inochi2d-pet";
const DEFAULT_POLL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 1_500;

export interface CompanionReconnectOptions {
  readonly host: WindowsCompanionHost;
  readonly connectionUrl: string;
  readonly resolveHubFile?: () => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
  readonly intervalMs?: number;
}

export interface CompanionReconnectWatcher {
  setConnected(connected: boolean): void;
  tick(): Promise<void>;
  close(): void;
}

/**
 * Watches the local StarLite Hub descriptor only while DSH's SSE client is
 * disconnected. If a newly started StarLite process appears (e.g. launched by
 * Codex/Antigravity or restarted after an upgrade), DSH quietly announces its
 * loopback connection URL over the authenticated Hub instead of spawning a
 * duplicate process or interrupting another live DSH Host.
 */
export function startCompanionReconnectWatcher(
  options: CompanionReconnectOptions,
): CompanionReconnectWatcher {
  const fetchFn = options.fetch ?? fetch;
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_MS;
  let connected = false;
  let everConnected = false;
  let closed = false;
  let inFlight = false;
  let cachedHubFile: string | undefined;
  let hubFileResolved = false;
  let lastAnnouncedKey: string | undefined;

  const resolveHubFile = async (): Promise<string | undefined> => {
    if (options.resolveHubFile) return options.resolveHubFile();
    if (hubFileResolved) return cachedHubFile;
    hubFileResolved = true;
    cachedHubFile = await defaultHubFilePath(options.host).catch(() => undefined);
    return cachedHubFile;
  };

  const readDescriptor = async (): Promise<HubRuntimeDescriptor | undefined> => {
    const file = await resolveHubFile();
    if (!file) return undefined;
    try {
      const text = await readFile(file, "utf8");
      if (Buffer.byteLength(text, "utf8") > 4_096) return undefined;
      return parseHubRuntimeDescriptor(JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  };

  const descriptorKey = (d: HubRuntimeDescriptor) => `${d.pid}:${d.startedAt}`;

  const tick = async (): Promise<void> => {
    if (closed || connected || !everConnected || inFlight) return;
    inFlight = true;
    try {
      const descriptor = await readDescriptor();
      if (!descriptor || closed || connected) return;
      const key = descriptorKey(descriptor);
      if (key === lastAnnouncedKey) return;
      try {
        const response = await fetchFn(
          `http://127.0.0.1:${descriptor.port}/v1/dsh/connect`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${descriptor.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              protocolVersion: HUB_PROTOCOL_VERSION,
              url: options.connectionUrl,
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        await response.body?.cancel();
        // Record once the companion answered (204 accepted, 409 busy with another DSH Host,
        // or 404 older build) so we never spam the same companion process.
        if (response.status >= 200 && response.status < 500) {
          lastAnnouncedKey = key;
        }
      } catch {
        // Companion may still be booting or exiting; retry on next poll if still present.
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    setConnected(next: boolean) {
      connected = next;
      if (next) {
        everConnected = true;
        void readDescriptor().then(descriptor => {
          if (descriptor && !closed) {
            lastAnnouncedKey = descriptorKey(descriptor);
          }
        });
      }
    },
    tick,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
    },
  };
}

async function defaultHubFilePath(host: WindowsCompanionHost): Promise<string | undefined> {
  if (process.env.STARLITE_HUB_FILE?.trim()) {
    return process.env.STARLITE_HUB_FILE.trim();
  }
  if (host === "windows") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    return localAppData ? win32.join(localAppData, DEFAULT_APP_ID, "hub.json") : undefined;
  }
  const winLocal = await execText("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); [Environment]::GetFolderPath('LocalApplicationData')",
  ]);
  if (!winLocal) return undefined;
  const wslLocal = await execText("wslpath", ["-u", winLocal]);
  return wslLocal ? posix.join(wslLocal, DEFAULT_APP_ID, "hub.json") : undefined;
}

function execText(file: string, args: string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        maxBuffer: 4_096,
        timeout: 3_000,
        windowsHide: true,
        env: companionEnvironment(process.env),
      },
      (error, stdout) => {
        if (error) resolve(undefined);
        else resolve(stdout.trim() || undefined);
      },
    );
  });
}
