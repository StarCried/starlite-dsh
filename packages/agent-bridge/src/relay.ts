import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { createInterface } from "node:readline";
import { HUB_PROTOCOL_VERSION, MAX_HUB_BYTES } from "@starcried/starlite-dsh-protocol";

const MAX_IN_FLIGHT = 32;
const REQUEST_TIMEOUT_MS = 45_000;

const ALLOWED_POST_PATHS = new Set<string>([
  "/v1/source/register",
  "/v1/source/heartbeat",
  "/v1/source/unregister",
  "/v1/event",
  "/v1/control/inspect",
  "/v1/control/command",
]);

export interface RemoteRelayOptions {
  readonly socketPath?: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
}

export interface RunningRemoteRelay {
  readonly socketPath: string;
  close(): Promise<void>;
}

interface PendingForward {
  readonly res: ServerResponse;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function defaultRemoteSocketPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.STARLITE_HUB_SOCKET?.trim()) return env.STARLITE_HUB_SOCKET.trim();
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

/**
 * Runs the remote side of StarLite's SSH Stdio multiplexer:
 * listens on a user-private Unix domain socket (0700 dir / 0600 socket on POSIX)
 * and tunnels bounded Hub HTTP requests over stdin/stdout NDJSON frames back to
 * the local Windows StarLite HubServer. No TCP ports are opened on the remote host.
 */
export async function startRemoteRelay(
  options: RemoteRelayOptions = {},
): Promise<RunningRemoteRelay> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? defaultRemoteSocketPath(env);
  if (!socketPath) {
    throw new Error("cannot resolve remote relay socket path");
  }
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const isPosixSocket = platform !== "win32" && !socketPath.startsWith("\\\\.\\pipe\\");
  const cacheDir = isPosixSocket ? posix.dirname(socketPath) : dirname(socketPath);
  const bindPath = isPosixSocket
    ? posix.join(cacheDir, `hub.${process.pid}.${randomBytes(4).toString("hex")}.sock`)
    : socketPath;

  if (isPosixSocket) {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await chmod(cacheDir, 0o700).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EPERM") throw error;
    });
  }

  let nextId = 1;
  let closing = false;
  let ownedIno: number | undefined;
  const pending = new Map<number, PendingForward>();

  const writeFrame = (frame: Record<string, unknown>) => {
    if (closing) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleLocalHttpRequest(req, res);
  });

  const handleLocalHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    if (closing) {
      respond(res, 503);
      return;
    }
    const method = req.method ?? "";
    const path = (req.url ?? "").split("?")[0] ?? "";
    const isHealth = method === "GET" && path === "/v1/health";
    const isAllowedPost = method === "POST" && ALLOWED_POST_PATHS.has(path);
    if (!isHealth && !isAllowedPost) {
      respond(res, path === "/v1/dsh/connect" ? 403 : 404);
      return;
    }
    if (pending.size >= MAX_IN_FLIGHT) {
      respond(res, 503);
      return;
    }

    let body: unknown;
    if (isAllowedPost) {
      const raw = await readBoundedBody(req, MAX_HUB_BYTES);
      if (raw === undefined) {
        respond(res, 413);
        return;
      }
      try {
        body = JSON.parse(raw);
      } catch {
        respond(res, 400);
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        respond(res, 400);
        return;
      }
    }

    const id = nextId++;
    const timer = setTimeout(() => {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      respond(item.res, 504);
    }, timeoutMs);
    timer.unref();
    pending.set(id, { res, timer });

    res.once("close", () => {
      const item = pending.get(id);
      if (item && !res.writableEnded) {
        clearTimeout(item.timer);
        pending.delete(id);
      }
    });

    writeFrame({
      type: "req",
      id,
      method,
      path,
      ...(body !== undefined ? { body } : {}),
    });
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    if (isPosixSocket) {
      await chmod(bindPath, 0o600);
      await rename(bindPath, socketPath);
      const info = await stat(socketPath).catch(() => undefined);
      ownedIno = info?.ino;
    }
  } catch (error) {
    if (isPosixSocket) {
      await unlink(bindPath).catch(() => undefined);
    }
    server.close();
    throw error;
  }

  const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;
    if (frame.type !== "res") return;
    const id = typeof frame.id === "number" ? frame.id : -1;
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    const status =
      typeof frame.status === "number" && frame.status >= 100 && frame.status <= 599
        ? Math.trunc(frame.status)
        : 502;
    respond(item.res, status, frame.body);
  });

  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    rl.close();
    for (const [id, item] of pending) {
      clearTimeout(item.timer);
      pending.delete(id);
      respond(item.res, 503);
    }
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
    if (isPosixSocket && ownedIno !== undefined) {
      const current = await stat(socketPath).catch(() => undefined);
      if (current?.ino === ownedIno) {
        await unlink(socketPath).catch(() => undefined);
      }
    }
  };

  rl.once("close", () => {
    void close();
  });

  writeFrame({ type: "ready", protocolVersion: HUB_PROTOCOL_VERSION });
  return { socketPath, close };
}

export async function runRemoteRelayCli(options: RemoteRelayOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const relay = await startRemoteRelay({ ...options, input });
  await new Promise<void>(resolve => {
    const finish = () => {
      void relay.close().finally(resolve);
    };
    input.once("end", finish);
    input.once("close", finish);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > maxBytes) {
        finish(undefined);
        return;
      }
      chunks.push(buf);
    });
    req.once("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.once("error", () => finish(undefined));
  });
}

function respond(res: ServerResponse, status: number, body?: unknown): void {
  if (res.writableEnded) return;
  if (body === undefined || status === 204) {
    res.writeHead(status, { Connection: "close" });
    res.end();
    return;
  }
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(encoded.byteLength),
    Connection: "close",
  });
  res.end(encoded);
}
