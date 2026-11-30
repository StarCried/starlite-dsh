import {
  PET_PROTOCOL_VERSION,
  type PetActivity,
  type PetBubble,
  type PetSnapshot,
  type PetSource,
  type PetState,
} from "@starcried/starlite-dsh-protocol";

const COMPLETED_LATCH_MS = 6_000;
const ERROR_LATCH_MS = 8_000;

const STATE_PRIORITY: Record<PetState, number> = {
  idle: 0,
  completed: 1,
  thinking: 2,
  working: 3,
  blocked: 4,
  approval: 5,
  error: 6,
};

export type AgentUnreadKind = "none" | "completed" | "attention";

export interface AgentPresence {
  readonly id: string;
  readonly name: string;
  readonly state: PetState;
  readonly sessionTitle?: string | undefined;
  readonly sessionRef?: string | undefined;
  readonly hubSourceId?: string | undefined;
  readonly canFocus: boolean;
  readonly unread: AgentUnreadKind;
  readonly unreadAt: number;
  readonly lastCompletedAt: number;
  readonly lastActiveAt: number;
}

export interface HubStateEvent {
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly persistent: boolean;
  readonly canFocus: boolean;
  readonly state: PetState;
  readonly activity?: PetActivity;
  readonly bubble?: PetBubble;
  readonly toolName?: string;
  readonly sessionTitle?: string;
  readonly emittedAt: number;
}

export interface HubSourceSummary {
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly persistent: boolean;
  readonly sessionTitle?: string | null;
  readonly canFocus: boolean;
}

export interface DesktopAgentPresence {
  readonly agent: string;
  readonly name: string;
  readonly canFocus: boolean;
}

export interface AggregatedSelection {
  readonly snapshot: PetSnapshot;
  readonly channel: "dsh" | "hub" | undefined;
  readonly hubSourceId?: string;
  readonly sourceName?: string;
  readonly canFocus: boolean;
  readonly supportsBilling: boolean;
  readonly activeCount: number;
  readonly hubCount: number;
  readonly hasDsh: boolean;
}

interface HubEntry {
  sourceId: string;
  agent: string;
  name: string;
  persistent: boolean;
  canFocus: boolean;
  sessionTitle?: string | undefined;
  state: PetState;
  activity?: PetActivity | undefined;
  bubble?: PetBubble | undefined;
  emittedAt: number;
  latchUntil?: number | undefined;
}

interface AgentMeta {
  firstSeenOrder: number;
  lastState: PetState;
  lastSessionTitle?: string | undefined;
  unread: AgentUnreadKind;
  unreadAt: number;
  lastCompletedAt: number;
  lastActiveAt: number;
}

export interface MultiSourceClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const systemClock: MultiSourceClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: timer => clearTimeout(timer),
};

const DSH_SOURCE: PetSource = {
  id: "dsh",
  name: "DSH",
  capabilities: { billing: true, questions: true, navigation: true, control: true },
};

function unreadKindForState(state: PetState): AgentUnreadKind {
  if (state === "completed") return "completed";
  if (state === "approval" || state === "error" || state === "blocked") return "attention";
  return "none";
}

/**
 * Merges the optional native DSH SSE connection with any number of local Hub
 * Agent sources using the same priority rules as DSH's multi-session aggregator,
 * while tracking per-Agent presence, unread completion/attention badges, and
 * latest-completed double-click targeting.
 */
export class MultiSourceAggregator {
  readonly #clock: MultiSourceClock;
  readonly #onChange: (selection: AggregatedSelection) => void;
  readonly #hub = new Map<string, HubEntry>();
  readonly #desktopAgents = new Map<string, DesktopAgentPresence>();
  readonly #agentMeta = new Map<string, AgentMeta>();
  readonly #foregroundAgents = new Set<string>();
  #dshConnected = false;
  #dshSnapshot: PetSnapshot | undefined;
  #sequence = 0;
  #seenCounter = 0;
  #latchTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    onChange: (selection: AggregatedSelection) => void,
    clock: MultiSourceClock = systemClock,
  ) {
    this.#onChange = onChange;
    this.#clock = clock;
  }

  get activeCount(): number {
    return (this.#dshConnected ? 1 : 0) + this.#hub.size;
  }

  get hubCount(): number {
    return this.#hub.size;
  }

  get desktopAgentCount(): number {
    return this.#desktopAgents.size;
  }

  hasOtherDesktopAgents(excludeId: string): boolean {
    for (const id of this.#desktopAgents.keys()) {
      if (id !== excludeId) return true;
    }
    return false;
  }

  get hasDsh(): boolean {
    return this.#dshConnected;
  }

  setDesktopAgents(agents: readonly DesktopAgentPresence[]): AggregatedSelection {
    this.#desktopAgents.clear();
    for (const agent of agents) {
      if (!agent?.agent) continue;
      this.#desktopAgents.set(agent.agent, agent);
    }
    return this.#emit();
  }

  setDshConnected(connected: boolean): AggregatedSelection {
    this.#dshConnected = connected;
    if (!connected) this.#dshSnapshot = undefined;
    return this.#emit();
  }

  updateDshSnapshot(snapshot: PetSnapshot): AggregatedSelection {
    this.#dshConnected = true;
    this.#dshSnapshot = snapshot;
    return this.#emit();
  }

  seedHubSources(sources: readonly HubSourceSummary[]): AggregatedSelection {
    const now = this.#clock.now();
    for (const source of sources) {
      if (this.#hub.has(source.sourceId)) continue;
      this.#hub.set(source.sourceId, {
        sourceId: source.sourceId,
        agent: source.agent,
        name: source.name,
        persistent: source.persistent,
        canFocus: source.canFocus,
        ...(source.sessionTitle ? { sessionTitle: source.sessionTitle } : {}),
        state: "idle",
        activity: "idle",
        emittedAt: now,
      });
    }
    return this.#emit();
  }

  updateHubEvent(event: HubStateEvent): AggregatedSelection {
    const now = this.#clock.now();
    const existing = this.#hub.get(event.sourceId);
    const bubble = event.bubble ?? defaultHubBubble(event);
    const latchUntil =
      event.state === "completed"
        ? now + COMPLETED_LATCH_MS
        : event.state === "error"
          ? now + ERROR_LATCH_MS
          : undefined;
    this.#hub.set(event.sourceId, {
      sourceId: event.sourceId,
      agent: event.agent,
      name: event.name,
      persistent: event.persistent,
      canFocus: event.canFocus || existing?.canFocus === true,
      ...(event.sessionTitle ?? existing?.sessionTitle
        ? { sessionTitle: event.sessionTitle ?? existing?.sessionTitle }
        : {}),
      state: event.state,
      ...(event.activity ? { activity: event.activity } : {}),
      ...(bubble ? { bubble } : {}),
      emittedAt: now,
      ...(latchUntil !== undefined ? { latchUntil } : {}),
    });
    this.#scheduleLatch();
    return this.#emit();
  }

  removeHubSource(sourceId: string): AggregatedSelection {
    this.#hub.delete(sourceId);
    this.#scheduleLatch();
    return this.#emit();
  }

  /**
   * Updates which Agents currently own the OS foreground window. Any Agent in
   * the foreground has its unread badge cleared immediately and suppresses new
   * unread dots while focused.
   */
  syncForegroundAgents(agentIds: readonly string[]): boolean {
    this.#foregroundAgents.clear();
    let changed = false;
    for (const id of agentIds) {
      this.#foregroundAgents.add(id);
      const meta = this.#agentMeta.get(id);
      if (meta && meta.unread !== "none") {
        meta.unread = "none";
        meta.unreadAt = 0;
        changed = true;
      }
    }
    if (changed) {
      this.#onChange(this.#select(this.#clock.now()));
    }
    return changed;
  }

  markAgentRead(agentId: string): boolean {
    const meta = this.#agentMeta.get(agentId);
    if (!meta || meta.unread === "none") return false;
    meta.unread = "none";
    meta.unreadAt = 0;
    this.#onChange(this.#select(this.#clock.now()));
    return true;
  }

  hasUnreadAgents(): boolean {
    for (const meta of this.#agentMeta.values()) {
      if (meta.unread !== "none") return true;
    }
    return false;
  }

  onlineAgents(): AgentPresence[] {
    const now = this.#clock.now();
    this.#reconcileAgentMeta(now);
    return this.#buildAgentPresences(now);
  }

  /**
   * Selects the target Agent when double-clicking the character:
   * 1. Newest unread attention (`approval` / `error` / `blocked`)
   * 2. Newest unread `completed`
   * 3. Most recently completed online Agent (`lastCompletedAt`)
   * 4. Currently displayed winner or most recently active online Agent
   */
  preferredDoubleClickAgent(): AgentPresence | undefined {
    const online = this.onlineAgents();
    if (!online.length) return undefined;

    const unreadAttention = online
      .filter(a => a.unread === "attention")
      .sort((a, b) => b.unreadAt - a.unreadAt)[0];
    if (unreadAttention) return unreadAttention;

    const unreadCompleted = online
      .filter(a => a.unread === "completed")
      .sort((a, b) => b.unreadAt - a.unreadAt)[0];
    if (unreadCompleted) return unreadCompleted;

    const latestCompleted = online
      .filter(a => a.lastCompletedAt > 0)
      .sort((a, b) => b.lastCompletedAt - a.lastCompletedAt)[0];
    if (latestCompleted) return latestCompleted;

    const currentSelection = this.current();
    if (currentSelection.channel === "dsh") {
      const dsh = online.find(a => a.id === "dsh");
      if (dsh) return dsh;
    } else if (currentSelection.channel === "hub" && currentSelection.hubSourceId) {
      const matched = online.find(a => a.hubSourceId === currentSelection.hubSourceId);
      if (matched) return matched;
    }

    return [...online].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
  }

  current(): AggregatedSelection {
    return this.#select(this.#clock.now());
  }

  destroy(): void {
    if (this.#latchTimer !== undefined) {
      this.#clock.clearTimeout(this.#latchTimer);
      this.#latchTimer = undefined;
    }
    this.#hub.clear();
    this.#desktopAgents.clear();
    this.#agentMeta.clear();
    this.#foregroundAgents.clear();
    this.#dshConnected = false;
    this.#dshSnapshot = undefined;
  }

  #emit(): AggregatedSelection {
    const now = this.#clock.now();
    this.#reconcileAgentMeta(now);
    const selection = this.#select(now);
    this.#onChange(selection);
    return selection;
  }

  #collectOnlineAgentSnapshots(now: number): Map<
    string,
    {
      id: string;
      name: string;
      state: PetState;
      sessionTitle?: string | undefined;
      sessionRef?: string | undefined;
      hubSourceId?: string | undefined;
      canFocus: boolean;
      emittedAt: number;
    }
  > {
    const grouped = new Map<
      string,
      {
        id: string;
        name: string;
        state: PetState;
        sessionTitle?: string | undefined;
        sessionRef?: string | undefined;
        hubSourceId?: string | undefined;
        canFocus: boolean;
        emittedAt: number;
      }
    >();

    if (this.#dshConnected) {
      const snap = this.#dshSnapshot;
      grouped.set("dsh", {
        id: "dsh",
        name: snap?.source?.name ?? "DSH",
        state: snap?.state ?? "idle",
        sessionTitle: snap?.session?.title,
        sessionRef: snap?.session?.ref,
        canFocus: true,
        emittedAt: snap?.emittedAt ?? now,
      });
    }

    for (const entry of this.#hub.values()) {
      const expiredLatch = entry.latchUntil !== undefined && entry.latchUntil <= now;
      const state: PetState = expiredLatch ? "idle" : entry.state;
      const prev = grouped.get(entry.agent);
      if (!prev) {
        grouped.set(entry.agent, {
          id: entry.agent,
          name: entry.name,
          state,
          sessionTitle: entry.sessionTitle,
          hubSourceId: entry.sourceId,
          canFocus: entry.canFocus,
          emittedAt: entry.emittedAt,
        });
        continue;
      }
      const outranks =
        STATE_PRIORITY[state] > STATE_PRIORITY[prev.state] ||
        (STATE_PRIORITY[state] === STATE_PRIORITY[prev.state] && entry.emittedAt >= prev.emittedAt);
      const bestFocusSourceId =
        outranks && entry.canFocus
          ? entry.sourceId
          : prev.canFocus
            ? prev.hubSourceId
            : entry.canFocus
              ? entry.sourceId
              : outranks
                ? entry.sourceId
                : prev.hubSourceId;
      if (outranks) {
        grouped.set(entry.agent, {
          id: entry.agent,
          name: entry.name,
          state,
          sessionTitle: entry.sessionTitle ?? prev.sessionTitle,
          hubSourceId: bestFocusSourceId,
          canFocus: prev.canFocus || entry.canFocus,
          emittedAt: entry.emittedAt,
        });
      } else {
        grouped.set(entry.agent, {
          ...prev,
          sessionTitle: prev.sessionTitle ?? entry.sessionTitle,
          hubSourceId: bestFocusSourceId,
          canFocus: prev.canFocus || entry.canFocus,
        });
      }
    }

    for (const desktop of this.#desktopAgents.values()) {
      if (grouped.has(desktop.agent)) continue;
      grouped.set(desktop.agent, {
        id: desktop.agent,
        name: desktop.name,
        state: "idle",
        canFocus: desktop.canFocus,
        emittedAt: 0,
      });
    }

    return grouped;
  }

  #reconcileAgentMeta(now: number): void {
    const online = this.#collectOnlineAgentSnapshots(now);
    for (const existingId of this.#agentMeta.keys()) {
      if (!online.has(existingId)) {
        this.#agentMeta.delete(existingId);
      }
    }
    for (const [id, info] of online) {
      const isForeground = this.#foregroundAgents.has(id);
      const distinctTitle =
        info.sessionTitle && info.sessionTitle !== info.name ? info.sessionTitle : undefined;
      let meta = this.#agentMeta.get(id);
      if (!meta) {
        const initialUnread = isForeground ? "none" : unreadKindForState(info.state);
        meta = {
          firstSeenOrder: ++this.#seenCounter,
          lastState: info.state,
          ...(distinctTitle ? { lastSessionTitle: distinctTitle } : {}),
          unread: initialUnread,
          unreadAt: initialUnread === "none" ? 0 : now,
          lastCompletedAt: info.state === "completed" ? now : 0,
          lastActiveAt: now,
        };
        this.#agentMeta.set(id, meta);
        continue;
      }

      if (distinctTitle) {
        meta.lastSessionTitle = distinctTitle;
      }

      if (isForeground && meta.unread !== "none") {
        meta.unread = "none";
        meta.unreadAt = 0;
      }

      if (info.state !== meta.lastState) {
        if (info.state !== "idle") {
          meta.lastActiveAt = now;
        }
        if (info.state === "thinking" || info.state === "working") {
          meta.unread = "none";
          meta.unreadAt = 0;
        } else if (info.state === "completed") {
          meta.lastCompletedAt = now;
          if (!isForeground) {
            meta.unread = "completed";
            meta.unreadAt = now;
          }
        } else {
          const attention = unreadKindForState(info.state);
          if (attention === "attention" && !isForeground) {
            meta.unread = "attention";
            meta.unreadAt = now;
          }
        }
        meta.lastState = info.state;
      }
    }
  }

  #buildAgentPresences(now: number): AgentPresence[] {
    const online = this.#collectOnlineAgentSnapshots(now);
    const items: Array<{ order: number; presence: AgentPresence }> = [];
    for (const [id, info] of online) {
      const meta = this.#agentMeta.get(id);
      const distinctLive =
        info.sessionTitle && info.sessionTitle !== info.name ? info.sessionTitle : undefined;
      items.push({
        order: meta?.firstSeenOrder ?? 0,
        presence: {
          id,
          name: info.name,
          state: info.state,
          sessionTitle: distinctLive ?? meta?.lastSessionTitle ?? info.sessionTitle,
          sessionRef: info.sessionRef,
          hubSourceId: info.hubSourceId,
          canFocus: info.canFocus,
          unread: meta?.unread ?? "none",
          unreadAt: meta?.unreadAt ?? 0,
          lastCompletedAt: meta?.lastCompletedAt ?? 0,
          lastActiveAt: meta?.lastActiveAt ?? now,
        },
      });
    }
    items.sort((a, b) => a.order - b.order);
    return items.map(item => item.presence);
  }

  #scheduleLatch(): void {
    if (this.#latchTimer !== undefined) {
      this.#clock.clearTimeout(this.#latchTimer);
      this.#latchTimer = undefined;
    }
    const now = this.#clock.now();
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.#hub.values()) {
      if (entry.latchUntil !== undefined && entry.latchUntil > now) {
        next = Math.min(next, entry.latchUntil);
      }
    }
    if (Number.isFinite(next)) {
      this.#latchTimer = this.#clock.setTimeout(() => {
        this.#latchTimer = undefined;
        const current = this.#clock.now();
        for (const entry of this.#hub.values()) {
          if (entry.latchUntil !== undefined && entry.latchUntil <= current) {
            entry.latchUntil = undefined;
            entry.state = "idle";
            entry.activity = "idle";
            entry.bubble = undefined;
          }
        }
        this.#scheduleLatch();
        this.#emit();
      }, Math.max(1, next - now));
    }
  }

  #select(now: number): AggregatedSelection {
    type Candidate = {
      channel: "dsh" | "hub";
      priority: number;
      emittedAt: number;
      snapshot: PetSnapshot;
      hubSourceId?: string;
      sourceName: string;
      canFocus: boolean;
      supportsBilling: boolean;
    };

    const candidates: Candidate[] = [];
    if (this.#dshConnected && this.#dshSnapshot) {
      const snap = this.#dshSnapshot;
      candidates.push({
        channel: "dsh",
        priority: STATE_PRIORITY[snap.state],
        emittedAt: snap.emittedAt,
        snapshot: snap.source ? snap : { ...snap, source: DSH_SOURCE },
        sourceName: snap.source?.name ?? "DSH",
        canFocus: true,
        supportsBilling: snap.source?.capabilities?.billing !== false,
      });
    }

    for (const entry of this.#hub.values()) {
      const expiredLatch = entry.latchUntil !== undefined && entry.latchUntil <= now;
      const state: PetState = expiredLatch ? "idle" : entry.state;
      const activity: PetActivity | undefined = expiredLatch ? "idle" : entry.activity;
      const bubble = expiredLatch ? undefined : entry.bubble;
      const source: PetSource = {
        id: entry.agent,
        name: entry.name,
        capabilities: {
          billing: false,
          questions: false,
          navigation: entry.canFocus,
          control: true,
        },
      };
      const snapshot: PetSnapshot = {
        protocolVersion: PET_PROTOCOL_VERSION,
        sequence: ++this.#sequence,
        emittedAt: entry.emittedAt,
        state,
        ...(bubble ? { bubble } : {}),
        session: { ref: entry.sourceId, title: entry.sessionTitle ?? entry.name },
        ...(activity ? { activity } : {}),
        source,
      };
      candidates.push({
        channel: "hub",
        priority: STATE_PRIORITY[state],
        emittedAt: entry.emittedAt,
        snapshot,
        hubSourceId: entry.sourceId,
        sourceName: entry.name,
        canFocus: entry.canFocus,
        supportsBilling: false,
      });
    }

    if (!candidates.length) {
      return {
        snapshot: {
          protocolVersion: PET_PROTOCOL_VERSION,
          sequence: ++this.#sequence,
          emittedAt: now,
          state: "idle",
          activity: "idle",
        },
        channel: undefined,
        canFocus: false,
        supportsBilling: false,
        activeCount: this.activeCount,
        hubCount: this.#hub.size,
        hasDsh: this.#dshConnected,
      };
    }

    // If only DSH is connected and no Hub sources exist, preserve DSH's exact snapshot
    // (including its original sequence number so timed-question countdown logic stays exact).
    if (candidates.length === 1 && candidates[0]!.channel === "dsh" && this.#dshSnapshot) {
      const winner = candidates[0]!;
      return {
        snapshot: this.#dshSnapshot,
        channel: "dsh",
        sourceName: winner.sourceName,
        canFocus: true,
        supportsBilling: winner.supportsBilling,
        activeCount: this.activeCount,
        hubCount: 0,
        hasDsh: true,
      };
    }

    candidates.sort((a, b) => b.priority - a.priority || b.emittedAt - a.emittedAt);
    const winner = candidates[0]!;
    return {
      snapshot: winner.snapshot,
      channel: winner.channel,
      ...(winner.hubSourceId ? { hubSourceId: winner.hubSourceId } : {}),
      sourceName: winner.sourceName,
      canFocus: winner.canFocus,
      supportsBilling: winner.supportsBilling,
      activeCount: this.activeCount,
      hubCount: this.#hub.size,
      hasDsh: this.#dshConnected,
    };
  }
}

const SEMANTIC_WORKING_BUBBLES: Partial<Record<PetActivity, string>> = {
  command: "正在运行命令…",
  editing: "正在编辑文件…",
  reading: "正在读取文件…",
  searching: "正在搜索内容…",
  compacting: "正在压缩上下文…",
};

export function formatReadableToolName(raw: string): string {
  const trimmed = raw.trim().replace(/^(?:default_api:|functions\.|tools\.)/iu, "");
  const mcpMatch = /^mcp__([^_][^]*?)__([^]+)$/u.exec(trimmed);
  if (mcpMatch) {
    return `${mcpMatch[1]} / ${mcpMatch[2]}`;
  }
  return trimmed || raw.trim();
}

function defaultHubBubble(event: HubStateEvent): PetBubble | undefined {
  if (event.state === "idle") return undefined;
  if (event.state === "working") {
    const semantic = event.activity ? SEMANTIC_WORKING_BUBBLES[event.activity] : undefined;
    if (semantic) {
      return { kind: "tool", text: semantic };
    }
    if (event.toolName) {
      return { kind: "tool", text: `正在使用 ${formatReadableToolName(event.toolName)}…` };
    }
    return { kind: "notice", text: "工作中…" };
  }
  if (event.state === "approval") {
    return {
      kind: "notice",
      text: event.toolName ? `等待批准：${formatReadableToolName(event.toolName)}` : "等待输入…",
    };
  }
  if (event.state === "completed") return { kind: "notice", text: "任务已完成" };
  if (event.state === "thinking") return { kind: "notice", text: "思考中…" };
  return undefined;
}
