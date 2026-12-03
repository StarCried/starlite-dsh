import { describe, expect, it } from "vitest";
import {
  HUB_PROTOCOL_VERSION,
  PET_PROTOCOL_VERSION,
  parseHubControlCommandRequest,
  parseHubEventInput,
  parseHubRuntimeDescriptor,
  parseHubSourceRegistration,
  parsePetConnectionUrl,
  parsePetSnapshot,
  parsePetSource,
} from "../src/index.js";

const SOURCE_ID = "12345678-1234-4234-8234-123456789abc";
const TOKEN = "a".repeat(43);

describe("hub protocol", () => {
  it("accepts starlite:// alongside legacy dsh-inochi2d-pet:// connection URLs", () => {
    const modern = `starlite://connect?port=41234&token=${TOKEN}&instance=${SOURCE_ID}`;
    const legacy = `dsh-inochi2d-pet://connect?port=41234&token=${TOKEN}&instance=${SOURCE_ID}`;
    expect(parsePetConnectionUrl(modern)).toEqual(parsePetConnectionUrl(legacy));
    expect(() => parsePetConnectionUrl(`https://connect?port=41234&token=${TOKEN}&instance=${SOURCE_ID}`)).toThrow();
  });

  it("parses optional source metadata in PetSnapshot while staying v1 compatible", () => {
    const legacy = parsePetSnapshot({
      protocolVersion: PET_PROTOCOL_VERSION,
      sequence: 1,
      emittedAt: 1000,
      state: "working",
    });
    expect(legacy.source).toBeUndefined();

    const generic = parsePetSnapshot({
      protocolVersion: PET_PROTOCOL_VERSION,
      sequence: 2,
      emittedAt: 2000,
      state: "thinking",
      source: {
        id: "codex",
        name: "Codex",
        capabilities: { billing: false, questions: false, navigation: true, control: true },
      },
    });
    expect(generic.source).toEqual({
      id: "codex",
      name: "Codex",
      capabilities: { billing: false, questions: false, navigation: true, control: true },
    });
  });

  it("validates PetSource strictly", () => {
    expect(parsePetSource({ id: "antigravity", name: "Antigravity" })).toEqual({
      id: "antigravity",
      name: "Antigravity",
    });
    expect(() => parsePetSource({ id: "Bad Slug!", name: "Bad" })).toThrow();
    expect(() => parsePetSource({ id: "codex", name: "Codex", extra: true })).toThrow();
  });

  it("validates runtime descriptors, registrations, and passive state events", () => {
    const descriptor = parseHubRuntimeDescriptor({
      protocolVersion: HUB_PROTOCOL_VERSION,
      port: 51234,
      token: TOKEN,
      pid: 4242,
      startedAt: 1_700_000_000_000,
    });
    expect(descriptor.port).toBe(51234);
    expect(() => parseHubRuntimeDescriptor({ ...descriptor, port: 0 })).toThrow();
    expect(() => parseHubRuntimeDescriptor({ ...descriptor, token: "short" })).toThrow();

    const registration = parseHubSourceRegistration({
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId: SOURCE_ID,
      agent: "antigravity",
      name: "Antigravity",
      persistent: true,
      pid: 1001,
      windowPid: 999,
      sessionTitle: "StarCried",
    });
    expect(registration.persistent).toBe(true);
    expect(() => parseHubSourceRegistration({ ...registration, sourceId: "not-a-uuid" })).toThrow();

    const event = parseHubEventInput({
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId: SOURCE_ID,
      agent: "codex",
      name: "Codex",
      state: "working",
      activity: "editing",
      toolName: "edit_file",
      bubble: { kind: "tool", text: "正在使用 edit_file…" },
      sessionTitle: "starlite-dsh",
      pid: 2002,
      ttlMs: 120_000,
    });
    expect(event.activity).toBe("editing");
    expect(() => parseHubEventInput({ ...event, state: "bogus" })).toThrow();
    expect(() => parseHubEventInput({ ...event, unknown: 1 })).toThrow();

    const remoteEvent = parseHubEventInput({
      ...event,
      agent: "antigravity",
      name: "Antigravity",
      remoteHost: "gpu-1.lab_01",
    });
    expect(remoteEvent.remoteHost).toBe("gpu-1.lab_01");
    expect(() => parseHubEventInput({ ...event, remoteHost: "-oProxyCommand=bad" })).toThrow();
    expect(() => parseHubEventInput({ ...event, remoteHost: "host with space" })).toThrow();
    expect(() => parseHubEventInput({ ...event, remoteHost: "*.example.com" })).toThrow();
  });

  it("validates hub control command requests strictly", () => {
    const acquire = parseHubControlCommandRequest({
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId: SOURCE_ID,
      sessionTitle: "Codex",
      action: "acquire",
    });
    expect(acquire.action).toBe("acquire");

    const perform = parseHubControlCommandRequest({
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId: SOURCE_ID,
      action: "perform",
      perform: { animation: "HappyWave", text: "你好！", durationMs: 4000 },
    });
    expect(perform.action).toBe("perform");

    const stage = parseHubControlCommandRequest({
      protocolVersion: HUB_PROTOCOL_VERSION,
      sourceId: SOURCE_ID,
      action: "stage",
      stage: { position: { x: 0.5, y: 0.5 }, scale: 1.1 },
    });
    expect(stage.action).toBe("stage");

    expect(() =>
      parseHubControlCommandRequest({
        protocolVersion: HUB_PROTOCOL_VERSION,
        sourceId: SOURCE_ID,
        action: "acquire",
        perform: { stop: true },
      }),
    ).toThrow();
  });
});
