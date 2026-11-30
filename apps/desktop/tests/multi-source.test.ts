// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MultiSourceAggregator } from "../src/multi-source.js";
import { PetAgentBar } from "../src/agent-bar.js";
import { applyResolvedAgentIcons, resetAgentIconCacheForTests } from "../src/agent-icons.js";
import { renderBubble } from "../src/work-bubble.js";
import { setUiLocale } from "../src/i18n.js";

const SRC_CODEX = "12345678-1234-4234-8234-123456789ab1";
const SRC_AG = "12345678-1234-4234-8234-123456789ab2";
const REF_DSH = "12345678-1234-4234-8234-123456789ab3";

afterEach(() => {
  setUiLocale("zh-CN");
  resetAgentIconCacheForTests();
  document.body.replaceChildren();
  vi.useRealTimers();
});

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

describe("MultiSourceAggregator & PetAgentBar", () => {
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
    expect(aggregator.current().snapshot.bubble?.text).toBe("正在编辑文件…");

    // Third-party MCP tool names format cleanly instead of exposing raw double-underscore prefixes.
    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: true,
      state: "working",
      activity: "tool",
      toolName: "mcp__blender__render_scene",
      sessionTitle: "starlite-dsh",
      emittedAt: 10_150,
    });
    expect(aggregator.current().snapshot.bubble?.text).toBe("正在使用 blender / render_scene…");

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

  it("latches completed and error states briefly for Hub sources while retaining unread badge", () => {
    const { clock, advance } = makeClock();
    const onChange = vi.fn();
    const aggregator = new MultiSourceAggregator(onChange, clock);

    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: true,
      state: "completed",
      activity: "completed",
      emittedAt: 10_000,
    });
    expect(aggregator.current().snapshot.state).toBe("completed");
    expect(aggregator.onlineAgents()[0]?.unread).toBe("completed");
    advance(5_999);
    expect(aggregator.current().snapshot.state).toBe("completed");
    advance(1);
    expect(aggregator.current().snapshot.state).toBe("idle");
    // Unread dot persists after latch expires until user focuses or starts a new turn.
    expect(aggregator.onlineAgents()[0]?.unread).toBe("completed");
    aggregator.destroy();
  });

  it("suppresses unread dots for foreground Agents, auto-clears on foreground switch, and targets latest completed on double-click", () => {
    const { clock, advance } = makeClock();
    const aggregator = new MultiSourceAggregator(() => {}, clock);

    // Seed DSH, Codex, and Antigravity.
    aggregator.updateDshSnapshot({
      protocolVersion: 1,
      sequence: 1,
      emittedAt: 10_000,
      state: "working",
      session: { ref: REF_DSH, title: "DSH会话" },
    });
    aggregator.seedHubSources([
      { sourceId: SRC_CODEX, agent: "codex", name: "Codex", persistent: true, canFocus: true },
      { sourceId: SRC_AG, agent: "antigravity", name: "Antigravity", persistent: true, canFocus: true },
    ]);

    // User is currently looking at Antigravity window.
    aggregator.syncForegroundAgents(["antigravity"]);

    // Antigravity finishes while foreground -> NO unread dot, but lastCompletedAt is recorded.
    advance(100);
    aggregator.updateHubEvent({
      sourceId: SRC_AG,
      agent: "antigravity",
      name: "Antigravity",
      persistent: true,
      canFocus: true,
      state: "completed",
      emittedAt: 10_100,
    });
    const agAfter = aggregator.onlineAgents().find(a => a.id === "antigravity")!;
    expect(agAfter.unread).toBe("none");
    expect(agAfter.lastCompletedAt).toBe(10_100);

    // Codex finishes in background -> gets unread="completed", becomes double-click target.
    advance(200);
    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: true,
      state: "completed",
      sessionTitle: "重构多源气泡",
      emittedAt: 10_300,
    });
    expect(aggregator.onlineAgents().find(a => a.id === "codex")?.unread).toBe("completed");
    expect(aggregator.preferredDoubleClickAgent()?.id).toBe("codex");

    // User Alt+Tabs to Codex -> unread dot clears automatically; Codex remains latest completed!
    aggregator.syncForegroundAgents(["codex"]);
    expect(aggregator.onlineAgents().find(a => a.id === "codex")?.unread).toBe("none");
    expect(aggregator.hasUnreadAgents()).toBe(false);
    expect(aggregator.preferredDoubleClickAgent()?.id).toBe("codex");

    // DSH finishes later in background -> DSH becomes newest completed & unread target.
    advance(300);
    aggregator.updateDshSnapshot({
      protocolVersion: 1,
      sequence: 2,
      emittedAt: 10_600,
      state: "completed",
      session: { ref: REF_DSH, title: "DSH会话" },
    });
    expect(aggregator.onlineAgents().find(a => a.id === "dsh")?.unread).toBe("completed");
    expect(aggregator.preferredDoubleClickAgent()?.id).toBe("dsh");

    // Starting a new turn on DSH clears its unread dot.
    advance(100);
    aggregator.updateDshSnapshot({
      protocolVersion: 1,
      sequence: 3,
      emittedAt: 10_700,
      state: "thinking",
      session: { ref: REF_DSH, title: "DSH会话" },
    });
    expect(aggregator.onlineAgents().find(a => a.id === "dsh")?.unread).toBe("none");
    // Even while DSH is thinking, DSH still has the newest lastCompletedAt (10_600 > 10_300).
    expect(aggregator.preferredDoubleClickAgent()?.id).toBe("dsh");

    aggregator.destroy();
  });

  it("renders centered hover Agent bar icons, native data URLs, and unread badges with Option A visibility", () => {
    vi.useFakeTimers();
    const { clock } = makeClock();
    const aggregator = new MultiSourceAggregator(() => {}, clock);
    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: true,
      canFocus: true,
      state: "completed",
      sessionTitle: "会话标题A",
      emittedAt: 10_000,
    });

    const selected: string[] = [];
    let visibilityChanges = 0;
    const host = document.createElement("main");
    document.body.append(host);
    const bar = new PetAgentBar(
      host,
      agent => selected.push(agent.id),
      () => {
        visibilityChanges++;
      },
    );
    const portrait = { left: 200, top: 400, width: 200, height: 300 };
    bar.configure(true);
    bar.place(portrait, { x: 100, y: 20 }, 736);
    bar.update(aggregator.onlineAgents(), false);

    // Option A: hidden at rest even when unread badge is present.
    expect(bar.visible).toBe(false);
    expect(bar.element.hidden).toBe(true);
    expect(bar.element.querySelector(".agent-bar-badge")?.getAttribute("data-unread")).toBe("completed");

    // Upgrade icon to official native PNG data URL without <img> elements.
    applyResolvedAgentIcons(
      {
        codex: {
          darkUrl: "data:image/png;base64,AAAA",
          lightUrl: "data:image/png;base64,BBBB",
        },
      },
      host,
    );
    const iconEl = bar.element.querySelector<HTMLElement>("[data-agent-icon='codex']")!;
    expect(iconEl.dataset.nativeIcon).toBe("true");
    expect(iconEl.style.backgroundImage).toContain("data:image/png;base64,AAAA");
    expect(bar.element.querySelector("img")).toBeNull();

    // Hovering near portrait reveals #agent-bar; moving away hides after 650ms.
    bar.pointer(250, 500, portrait);
    expect(bar.visible).toBe(true);
    expect(visibilityChanges).toBeGreaterThan(0);

    bar.element.querySelector<HTMLButtonElement>(".agent-bar-btn")!.click();
    expect(selected).toEqual(["codex"]);

    bar.pointer(10, 10, portrait);
    vi.advanceTimersByTime(650);
    expect(bar.visible).toBe(false);

    bar.destroy();
    aggregator.destroy();
  });

  it("renders official Agent icons in bubbles instead of text Agent prefixes", () => {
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
    expect(output.querySelector(".bubble-title [data-agent-icon='codex']")).not.toBeNull();
    expect(output.querySelector(".bubble-title")?.textContent).toBe("starlite-dsh");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("运行命令");
    expect(output.querySelector("img")).toBeNull();

    // Privacy mode hides project title and shows only the centered official Agent icon.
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
    expect(output.querySelector(".bubble-title [data-agent-icon='codex']")).not.toBeNull();
    expect(output.querySelector(".bubble-title")?.getAttribute("data-icon-only")).toBe("true");
    expect(output.querySelector(".bubble-title")?.textContent).toBe("");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("发生错误，请查看 Codex");

    // English locale formats agent fallback cleanly and uses icon-only header when session title === agent name.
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
    expect(output.querySelector(".bubble-title [data-agent-icon='antigravity']")).not.toBeNull();
    expect(output.querySelector(".bubble-title")?.getAttribute("data-icon-only")).toBe("true");
    expect(output.querySelector(".bubble-content")?.textContent).toBe("Awaiting confirmation. Check Antigravity.");
  });

  it("merges running desktop Agents so idle Codex and already-open DSH stay visible and preserve unread badges", () => {
    const { clock } = makeClock();
    const aggregator = new MultiSourceAggregator(() => {}, clock);

    aggregator.setDesktopAgents([
      { agent: "dsh", name: "DSH", canFocus: true },
      { agent: "codex", name: "Codex", canFocus: true },
      { agent: "antigravity", name: "Antigravity", canFocus: true },
    ]);
    expect(aggregator.onlineAgents().map(a => a.id)).toEqual(["dsh", "codex", "antigravity"]);

    // Codex finishes a turn via transient Hub hook, then its transient Hub source expires.
    aggregator.updateHubEvent({
      sourceId: SRC_CODEX,
      agent: "codex",
      name: "Codex",
      persistent: false,
      canFocus: true,
      state: "completed",
      sessionTitle: "修复图标检测",
      emittedAt: 10_200,
    });
    expect(aggregator.onlineAgents().find(a => a.id === "codex")?.unread).toBe("completed");

    aggregator.removeHubSource(SRC_CODEX);
    // Codex Desktop is still running -> stays visible in the bar, preserves unread dot and last session title for precise focus!
    const codex = aggregator.onlineAgents().find(a => a.id === "codex");
    expect(codex).toBeDefined();
    expect(codex?.unread).toBe("completed");
    expect(codex?.sessionTitle).toBe("修复图标检测");
    expect(aggregator.preferredDoubleClickAgent()?.id).toBe("codex");

    // Closing Codex Desktop removes it cleanly.
    aggregator.setDesktopAgents([
      { agent: "dsh", name: "DSH", canFocus: true },
      { agent: "antigravity", name: "Antigravity", canFocus: true },
    ]);
    expect(aggregator.onlineAgents().map(a => a.id)).toEqual(["dsh", "antigravity"]);
    aggregator.destroy();
  });
});
