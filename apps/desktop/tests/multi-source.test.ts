// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { MultiSourceAggregator } from "../src/multi-source.js";
import { renderBubble } from "../src/work-bubble.js";
import { setUiLocale } from "../src/i18n.js";

const SRC_CODEX = "12345678-1234-4234-8234-123456789ab1";
const SRC_AG = "12345678-1234-4234-8234-123456789ab2";
const REF_DSH = "12345678-1234-4234-8234-123456789ab3";

function makeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    clock: {
      now: () => now,
      setTimeout: (fn: () => void, delayMs: number) => {
        const id = nextId++;
        timers.set(id, { at: now + delayMs, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => {
        timers.delete(id as unknown as number);
      },
    },
    advance(ms: number) {
      now += ms;
      while (true) {
        const ready = [...timers.entries()]
          .filter(([, item]) => item.at <= now)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!ready) break;
        timers.delete(ready[0]);
        ready[1].fn();
      }
    },
  };
}

describe("MultiSourceAggregator", () => {
  it("prioritizes higher-severity states across DSH, Codex, and Antigravity", () => {
    const { clock } = makeClock();
    const updates: ReturnType<MultiSourceAggregator["current"]>[] = [];
    const aggregator = new MultiSourceAggregator(s => updates.push(s), clock);

    aggregator.updateDshSnapshot({
      protocolVersion: 1,
      sequence: 1,
      emittedAt: 10_000,
      state: "thinking",
      activity: "thinking",
      session: { ref: REF_DSH, title: "DSH task" },
    });
    expect(aggregator.current().channel).toBe("dsh");
    expect(aggregator.current().supportsBilling).toBe(true);

    // Codex working outranks DSH thinking.
    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: true,
      state: "working",
      activity: "editing",
      toolName: "edit_file",
      sessionTitle: "starlite-dsh",
      emittedAt: 10_100,
    });
    expect(aggregator.current().channel).toBe("hub");
    expect(aggregator.current().hubSourceId).toBe(SRC_CODEX);
    expect(aggregator.current().supportsBilling).toBe(false);
    expect(aggregator.current().snapshot.bubble?.text).toBe("正在使用 edit_file…");

    // Antigravity error outranks Codex working.
    aggregator.updateHubEvent({
      sourceId: SRC_AG,
      agent: "antigravity",
      name: "Antigravity",
      persistent: true,
      canFocus: true,
      state: "error",
      activity: "error",
      emittedAt: 10_200,
    });
    expect(aggregator.current().hubSourceId).toBe(SRC_AG);
    expect(aggregator.current().snapshot.state).toBe("error");

    // Removing Antigravity falls back to Codex working.
    aggregator.removeHubSource(SRC_AG);
    expect(aggregator.current().hubSourceId).toBe(SRC_CODEX);
    expect(aggregator.current().activeCount).toBe(2);

    // Removing Codex falls back to DSH with its exact original snapshot & sequence.
    aggregator.removeHubSource(SRC_CODEX);
    expect(aggregator.current().channel).toBe("dsh");
    expect(aggregator.current().snapshot.sequence).toBe(1);
    expect(aggregator.current().supportsBilling).toBe(true);
    aggregator.destroy();
  });

  it("latches completed and error states briefly for Hub sources and returns to idle", () => {
    const { clock, advance } = makeClock();
    const onChange = vi.fn();
    const aggregator = new MultiSourceAggregator(onChange, clock);

    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: false,
      state: "completed",
      activity: "completed",
      emittedAt: 10_000,
    });
    expect(aggregator.current().snapshot.state).toBe("completed");
    advance(5_999);
    expect(aggregator.current().snapshot.state).toBe("completed");
    advance(1);
    expect(aggregator.current().snapshot.state).toBe("idle");
    aggregator.destroy();
  });

  it("renders non-DSH source titles, privacy mode, and localized fallback notices", () => {
    const output = document.createElement("output");
    const codexSource = { id: "codex", name: "Codex" };

    renderBubble(
      output,
      {
        protocolVersion: 1,
        sequence: 1,
        emittedAt: 1,
        state: "working",
        activity: "command",
        session: { ref: SRC_CODEX, title: "starlite-dsh" },
        source: codexSource,
      },
      false,
      "compact",
    );
    expect(output.querySelector(".bubble-title")?.textContent).toBe("Codex · starlite-dsh");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("运行命令");

    // Privacy mode hides project title and shows only Agent name.
    renderBubble(
      output,
      {
        protocolVersion: 1,
        sequence: 2,
        emittedAt: 2,
        state: "error",
        session: { ref: SRC_CODEX, title: "secret-repo" },
        source: codexSource,
      },
      true,
    );
    expect(output.querySelector(".bubble-title")?.textContent).toBe("Codex");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("发生错误，请查看 Codex");

    // English locale formats agent fallback cleanly.
    setUiLocale("en");
    renderBubble(
      output,
      {
        protocolVersion: 1,
        sequence: 3,
        emittedAt: 3,
        state: "approval",
        activity: "waiting",
        session: { ref: SRC_AG, title: "Antigravity" },
        source: { id: "antigravity", name: "Antigravity" },
      },
      false,
    );
    expect(output.querySelector(".bubble-title")?.textContent).toBe("Antigravity");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("Awaiting confirmation. Check Antigravity.");
    setUiLocale("zh-CN");
  });
});
