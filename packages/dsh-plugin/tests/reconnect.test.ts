import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startCompanionReconnectWatcher } from "../src/reconnect.js";

const TOKEN_A = "A".repeat(43);
const TOKEN_B = "B".repeat(43);
const DSH_URL = `dsh-inochi2d-pet://connect?port=41234&token=${"a".repeat(43)}&instance=12345678-1234-4234-8234-123456789abc`;

describe("DSH companion reconnect watcher", () => {
  it("re-announces once when a new StarLite companion replaces a disconnected one, and stays silent on 409 or missing hub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "starlite-reconnect-"));
    const hubFile = join(dir, "hub.json");
    try {
      await writeFile(
        hubFile,
        JSON.stringify({
          protocolVersion: 1,
          port: 51001,
          token: TOKEN_A,
          pid: 1001,
          startedAt: 1000,
        }),
      );

      const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
      let nextStatus = 204;
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          auth: headers.get("authorization"),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(null, { status: nextStatus });
      }) as unknown as typeof fetch;

      const watcher = startCompanionReconnectWatcher({
        host: "windows",
        connectionUrl: DSH_URL,
        resolveHubFile: async () => hubFile,
        fetch: mockFetch,
        intervalMs: 60_000,
      });

      try {
        // Before initial connection succeeds, watcher does not interfere.
        await watcher.tick();
        expect(calls).toHaveLength(0);

        // Initial companion connects -> watcher remembers pid 1001.
        watcher.setConnected(true);
        await new Promise(resolve => setTimeout(resolve, 20));
        watcher.setConnected(false);

        // Same old descriptor does not re-trigger.
        await watcher.tick();
        expect(calls).toHaveLength(0);

        // User exits StarLite -> hub.json removed -> watcher stays quiet.
        await rm(hubFile);
        await watcher.tick();
        expect(calls).toHaveLength(0);

        // New StarLite companion starts (e.g. launched by Codex/Antigravity).
        await writeFile(
          hubFile,
          JSON.stringify({
            protocolVersion: 1,
            port: 51002,
            token: TOKEN_B,
            pid: 2002,
            startedAt: 2000,
          }),
        );
        await watcher.tick();
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual({
          url: "http://127.0.0.1:51002/v1/dsh/connect",
          auth: `Bearer ${TOKEN_B}`,
          body: { protocolVersion: 1, url: DSH_URL },
        });

        // Subsequent ticks against the same companion do not spam.
        await watcher.tick();
        expect(calls).toHaveLength(1);

        // Another companion returns 409 (already owned by a different DSH Host) -> announced once, never spammed.
        nextStatus = 409;
        await writeFile(
          hubFile,
          JSON.stringify({
            protocolVersion: 1,
            port: 51003,
            token: TOKEN_A,
            pid: 3003,
            startedAt: 3000,
          }),
        );
        await watcher.tick();
        await watcher.tick();
        expect(calls).toHaveLength(2);
      } finally {
        watcher.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
