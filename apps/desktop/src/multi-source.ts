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
  readonly working: boolean;
  readonly sessionTitle?: string | undefined;
  readonly remoteHost?: string | undefined;
  readonly sessionRef?: string | undefined;
  readonly hubSourceId?: string | undefined;
  readonly canFocus: boolean;
  readonly unread: AgentUnreadKind;
  readonly unreadAt: number;
  readonly lastCompletedAt: number;
  readonly lastActiveAt: number;
}

export interface ForegroundAgentContext {
  readonly agent: string;
  readonly remoteHost?: string | null | undefined;
  readonly scopedByHost?: boolean | undefined;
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
  readonly remoteHost?: string;
  readonly emittedAt: number;
}

export interface HubSourceSummary {
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly persistent: boolean;
  readonly sessionTitle?: string | null;
  readonly remoteHost?: string | null;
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
  remoteHost?: string | undefined;
  state: PetState;
  activity?: PetActivity | undefined;
  bubble?: PetBubble | undefined;
  emittedAt: number;
  latchUntil?: number | undefined;
}

interface UnreadSessionEntry {
  kind: "completed" | "attention";
  at: number;
  sourceId?: string | undefined;
  sessionTitle?: string | undefined;
  remoteHost?: string | undefined;
}

interface AgentMeta {
  firstSeenOrder: number;
  lastStateBySession: Map<string, PetState>;
  unreadSessions: Map<string, UnreadSessionEntry>;
  lastSessionTitle?: string | undefined;
  lastRemoteHost?: string | undefined;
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

function isWorkingState(state: PetState): boolean {
  return state === "thinking" || state === "working";
}

function isPreviewableState(state: PetState): boolean {
  return (
    state === "thinking" ||
    state === "working" ||
    state === "approval" ||
    state === "blocked" ||
    state === "error"
  );
}

function normalizeRemoteHost(host: string | null | undefined): string {
  return (host ?? "").trim().toLowerCase();
}

function summarizeUnread(unreadSessions: ReadonlyMap<string, UnreadSessionEntry>): {
  unread: AgentUnreadKind;
  unreadAt: number;
  target?: UnreadSessionEntry | undefined;
} {
  if (unreadSessions.size === 0) return { unread: "none", unreadAt: 0 };
  let bestAttention: UnreadSessionEntry | undefined;
  let bestCompleted: UnreadSessionEntry | undefined;
  for (const entry of unreadSessions.values()) {
    if (entry.kind === "attention") {
      if (!bestAttention || entry.at >= bestAttention.at) bestAttention = entry;
    } else if (!bestCompleted || entry.at >= bestCompleted.at) {
      bestCompleted = entry;
    }
  }
  if (bestAttention) {
    return { unread: "attention", unreadAt: bestAttention.at, target: bestAttention };
  }
  if (bestCompleted) {
    return { unread: "completed", unreadAt: bestCompleted.at, target: bestCompleted };
  }
  return { unread: "none", unreadAt: 0 };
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
  #foregroundContexts: ForegroundAgentContext[] = [];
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
        ...(source.remoteHost ? { remoteHost: source.remoteHost } : {}),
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
    const remoteHost = event.remoteHost ?? existing?.remoteHost;
    this.#hub.set(event.sourceId, {
      sourceId: event.sourceId,
      agent: event.agent,
      name: event.name,
      persistent: event.persistent,
      canFocus: event.canFocus || existing?.canFocus === true,
      ...(event.sessionTitle ?? existing?.sessionTitle
        ? { sessionTitle: event.sessionTitle ?? existing?.sessionTitle }
        : {}),
      ...(remoteHost ? { remoteHost } : {}),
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
    return this.syncForegroundContexts(
      agentIds.map(agent => ({ agent, scopedByHost: false })),
    );
  }

  /**
   * Window-aware foreground sync: for host-scoped Agents (e.g. Antigravity local
   * vs. SSH windows), focusing one window only clears and suppresses unread dots
   * belonging to that window's host (`undefined` = local, `<host>` = SSH host).
   */
  syncForegroundContexts(contexts: readonly ForegroundAgentContext[]): boolean {
    this.#foregroundContexts = contexts.map(ctx => ({
      agent: ctx.agent,
      ...(ctx.remoteHost ? { remoteHost: ctx.remoteHost } : {}),
      scopedByHost: ctx.scopedByHost === true,
    }));
    let changed = false;
    for (const [agentId, meta] of this.#agentMeta) {
      if (meta.unreadSessions.size === 0) continue;
      for (const [sessionKey, entry] of meta.unreadSessions) {
        if (this.#isForegroundFor(agentId, entry.remoteHost)) {
          meta.unreadSessions.delete(sessionKey);
          changed = true;
        }
      }
    }
    if (changed) {
      this.#onChange(this.#select(this.#clock.now()));
    }
    return changed;
  }

  markAgentRead(
    agentId: string,
    scope?: { scopedByHost?: boolean | undefined; remoteHost?: string | undefined },
  ): boolean {
    const meta = this.#agentMeta.get(agentId);
    if (!meta || meta.unreadSessions.size === 0) return false;
    let changed = false;
    if (scope?.scopedByHost) {
      const targetHost = normalizeRemoteHost(scope.remoteHost);
      for (const [sessionKey, entry] of meta.unreadSessions) {
        if (normalizeRemoteHost(entry.remoteHost) === targetHost) {
          meta.unreadSessions.delete(sessionKey);
          changed = true;
        }
      }
    } else {
      meta.unreadSessions.clear();
      changed = true;
    }
    if (!changed) return false;
    this.#onChange(this.#select(this.#clock.now()));
    return true;
  }

  hasUnreadAgents(): boolean {
    for (const meta of this.#agentMeta.values()) {
      if (meta.unreadSessions.size > 0) return true;
    }
    return false;
  }

  onlineAgents(): AgentPresence[] {
    const now = this.#clock.now();
    this.#reconcileAgentMeta(now);
    return this.#buildAgentPresences(now);
  }

  /**
   * Returns a read-only preview snapshot for the specified Agent when it has at
   * least one actively working or attention-needing session (never idle or
   * completed-only). Hovering an Agent icon uses this to preview that Agent's
   * live bubble without mutating aggregator sequence numbers or triggering
   * interactive question RPCs.
   */
  snapshotForAgent(agentId: string): PetSnapshot | undefined {
    const now = this.#clock.now();
    if (agentId === "dsh" && this.#dshConnected && this.#dshSnapshot) {
      const snap = this.#dshSnapshot;
      if (isPreviewableState(snap.state)) {
        return {
          protocolVersion: snap.protocolVersion,
          sequence: 0,
          emittedAt: snap.emittedAt,
          state: snap.state,
          ...(snap.bubble ? { bubble: snap.bubble } : {}),
          ...(snap.session ? { session: snap.session } : {}),
          ...(snap.activity ? { activity: snap.activity } : {}),
          source: snap.source ?? DSH_SOURCE,
        };
      }
    }

    let best: { priority: number; emittedAt: number; snapshot: PetSnapshot } | undefined;
    for (const entry of this.#hub.values()) {
      if (entry.agent !== agentId) continue;
      const built = this.#buildHubSnapshot(entry, now, 0);
      if (!isPreviewableState(built.state)) continue;
      const priority = STATE_PRIORITY[built.state];
      if (
        !best ||
        priority > best.priority ||
        (priority === best.priority && entry.emittedAt >= best.emittedAt)
      ) {
        best = { priority, emittedAt: entry.emittedAt, snapshot: built.snapshot };
      }
    }
    return best?.snapshot;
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
    this.#foregroundContexts = [];
    this.#dshConnected = false;
    this.#dshSnapshot = undefined;
  }

  #isForegroundFor(agentId: string, remoteHost: string | undefined): boolean {
    const normalized = normalizeRemoteHost(remoteHost);
    for (const ctx of this.#foregroundContexts) {
      if (ctx.agent !== agentId) continue;
      if (!ctx.scopedByHost) return true;
      if (normalizeRemoteHost(ctx.remoteHost) === normalized) return true;
    }
    return false;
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
      working: boolean;
      sessions: Map<
        string,
        {
          state: PetState;
          sourceId?: string | undefined;
          sessionTitle?: string | undefined;
          remoteHost?: string | undefined;
        }
      >;
      sessionTitle?: string | undefined;
      remoteHost?: string | undefined;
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
        working: boolean;
        sessions: Map<
          string,
          {
            state: PetState;
            sourceId?: string | undefined;
            sessionTitle?: string | undefined;
            remoteHost?: string | undefined;
          }
        >;
        sessionTitle?: string | undefined;
        remoteHost?: string | undefined;
        sessionRef?: string | undefined;
        hubSourceId?: string | undefined;
        canFocus: boolean;
        emittedAt: number;
      }
    >();

    if (this.#dshConnected) {
      const snap = this.#dshSnapshot;
      const state: PetState = snap?.state ?? "idle";
      const sessionKey = snap?.session?.ref ?? "__dsh__";
      grouped.set("dsh", {
        id: "dsh",
        name: snap?.source?.name ?? "DSH",
        state,
        working: isWorkingState(state),
        sessions: new Map([[sessionKey, { state, sessionTitle: snap?.session?.title }]]),
        sessionTitle: snap?.session?.title,
        sessionRef: snap?.session?.ref,
        canFocus: true,
        emittedAt: snap?.emittedAt ?? now,
      });
    }

    for (const entry of this.#hub.values()) {
      const expiredLatch = entry.latchUntil !== undefined && entry.latchUntil <= now;
      const state: PetState = expiredLatch ? "idle" : entry.state;
      const sessionInfo = {
        state,
        sourceId: entry.sourceId,
        sessionTitle: entry.sessionTitle,
        remoteHost: entry.remoteHost,
      };
      const prev = grouped.get(entry.agent);
      if (!prev) {
        grouped.set(entry.agent, {
          id: entry.agent,
          name: entry.name,
          state,
          working: isWorkingState(state),
          sessions: new Map([[entry.sourceId, sessionInfo]]),
          sessionTitle: entry.sessionTitle,
          remoteHost: entry.remoteHost,
          hubSourceId: entry.sourceId,
          canFocus: entry.canFocus,
          emittedAt: entry.emittedAt,
        });
        continue;
      }
      prev.sessions.set(entry.sourceId, sessionInfo);
      const working = prev.working || isWorkingState(state);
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
          working,
          sessions: prev.sessions,
          sessionTitle: entry.sessionTitle ?? prev.sessionTitle,
          remoteHost: entry.remoteHost,
          hubSourceId: bestFocusSourceId,
          canFocus: prev.canFocus || entry.canFocus,
          emittedAt: entry.emittedAt,
        });
      } else {
        grouped.set(entry.agent, {
          ...prev,
          working,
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
        working: false,
        sessions: new Map(),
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
      const distinctTitle =
        info.sessionTitle && info.sessionTitle !== info.name ? info.sessionTitle : undefined;
      let meta = this.#agentMeta.get(id);
      if (!meta) {
        meta = {
          firstSeenOrder: ++this.#seenCounter,
          lastStateBySession: new Map(),
          unreadSessions: new Map(),
          ...(distinctTitle ? { lastSessionTitle: distinctTitle } : {}),
          ...(info.remoteHost ? { lastRemoteHost: info.remoteHost } : {}),
          lastCompletedAt: 0,
          lastActiveAt: now,
        };
        this.#agentMeta.set(id, meta);
      } else {
        if (distinctTitle) {
          meta.lastSessionTitle = distinctTitle;
        }
        if (info.sessions.size > 0) {
          meta.lastRemoteHost = info.remoteHost;
        }
      }

      if (meta.unreadSessions.size > 0) {
        for (const [sessionKey, entry] of meta.unreadSessions) {
          if (this.#isForegroundFor(id, entry.remoteHost)) {
            meta.unreadSessions.delete(sessionKey);
          }
        }
      }

      for (const trackedKey of meta.lastStateBySession.keys()) {
        if (!info.sessions.has(trackedKey)) {
          meta.lastStateBySession.delete(trackedKey);
        }
      }

      for (const [sessionKey, session] of info.sessions) {
        const { state } = session;
        const prevState = meta.lastStateBySession.get(sessionKey);
        const sessionForeground = this.#isForegroundFor(id, session.remoteHost);
        if (state !== prevState) {
          if (state !== "idle") {
            meta.lastActiveAt = now;
          }
          const unreadDistinctTitle =
            session.sessionTitle && session.sessionTitle !== info.name
              ? session.sessionTitle
              : undefined;
          if (isWorkingState(state)) {
            meta.unreadSessions.delete(sessionKey);
          } else if (state === "completed") {
            meta.lastCompletedAt = now;
            if (!sessionForeground) {
              meta.unreadSessions.set(sessionKey, {
                kind: "completed",
                at: now,
                sourceId: session.sourceId,
                sessionTitle: unreadDistinctTitle,
                remoteHost: session.remoteHost,
              });
            }
          } else {
            const attention = unreadKindForState(state);
            if (attention === "attention" && !sessionForeground) {
              meta.unreadSessions.set(sessionKey, {
                kind: "attention",
                at: now,
                sourceId: session.sourceId,
                sessionTitle: unreadDistinctTitle,
                remoteHost: session.remoteHost,
              });
            }
          }
          meta.lastStateBySession.set(sessionKey, state);
        }
      }

      if (meta.unreadSessions.size > 64) {
        const oldest = [...meta.unreadSessions.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) meta.unreadSessions.delete(oldest[0]);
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
      const summary = meta
        ? summarizeUnread(meta.unreadSessions)
        : { unread: "none" as const, unreadAt: 0 };
      const preferUnreadTarget =
        summary.target !== undefined &&
        (info.state === "idle" ||
          normalizeRemoteHost(summary.target.remoteHost) !== normalizeRemoteHost(info.remoteHost));
      const targetHubSourceId = preferUnreadTarget
        ? summary.target?.sourceId && this.#hub.has(summary.target.sourceId)
          ? summary.target.sourceId
          : undefined
        : info.hubSourceId;
      const targetSessionTitle = preferUnreadTarget
        ? summary.target?.sessionTitle ?? distinctLive ?? meta?.lastSessionTitle ?? info.sessionTitle
        : distinctLive ?? meta?.lastSessionTitle ?? info.sessionTitle;
      const targetRemoteHost = preferUnreadTarget
        ? summary.target?.remoteHost
        : info.sessions.size > 0
          ? info.remoteHost
          : meta?.lastRemoteHost;
      items.push({
        order: meta?.firstSeenOrder ?? 0,
        presence: {
          id,
          name: info.name,
          state: info.state,
          working: info.working,
          sessionTitle: targetSessionTitle,
          remoteHost: targetRemoteHost,
          sessionRef: info.sessionRef,
          hubSourceId: targetHubSourceId,
          canFocus: info.canFocus,
          unread: summary.unread,
          unreadAt: summary.unreadAt,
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

  #buildHubSnapshot(
    entry: HubEntry,
    now: number,
    sequence: number,
  ): { state: PetState; snapshot: PetSnapshot } {
    const expiredLatch = entry.latchUntil !== undefined && entry.latchUntil <= now;
    const state: PetState = expiredLatch ? "idle" : entry.state;
    const activity: PetActivity | undefined = expiredLatch ? "idle" : entry.activity;
    const bubble = expiredLatch ? undefined : entry.bubble;
    const source: PetSource = {
      id: entry.agent,
      name: entry.name,
      ...(entry.remoteHost ? { remoteHost: entry.remoteHost } : {}),
      capabilities: {
        billing: false,
        questions: false,
        navigation: entry.canFocus,
        control: true,
      },
    };
    const snapshot: PetSnapshot = {
      protocolVersion: PET_PROTOCOL_VERSION,
      sequence,
      emittedAt: entry.emittedAt,
      state,
      ...(bubble ? { bubble } : {}),
      session: { ref: entry.sourceId, title: entry.sessionTitle ?? entry.name },
      ...(activity ? { activity } : {}),
      source,
    };
    return { state, snapshot };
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
      const { state, snapshot } = this.#buildHubSnapshot(entry, now, ++this.#sequence);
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
