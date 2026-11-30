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

export interface MultiSourceClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const systemClock: MultiSourceClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

const DSH_SOURCE: PetSource = {
  id: "dsh",
  name: "DSH",
  capabilities: { billing: true, questions: true, navigation: true, control: true },
};

/**
 * Merges the optional native DSH SSE connection with any number of local Hub
 * Agent sources using the same priority rules as DSH's multi-session aggregator.
 */
export class MultiSourceAggregator {
  readonly #clock: MultiSourceClock;
  readonly #onChange: (selection: AggregatedSelection) => void;
  readonly #hub = new Map<string, HubEntry>();
  #dshConnected = false;
  #dshSnapshot: PetSnapshot | undefined;
  #sequence = 0;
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

  get hasDsh(): boolean {
    return this.#dshConnected;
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

  current(): AggregatedSelection {
    return this.#select(this.#clock.now());
  }

  destroy(): void {
    if (this.#latchTimer !== undefined) {
      this.#clock.clearTimeout(this.#latchTimer);
      this.#latchTimer = undefined;
    }
    this.#hub.clear();
    this.#dshConnected = false;
    this.#dshSnapshot = undefined;
  }

  #emit(): AggregatedSelection {
    const selection = this.#select(this.#clock.now());
    this.#onChange(selection);
    return selection;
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

function defaultHubBubble(event: HubStateEvent): PetBubble | undefined {
  if (event.state === "idle") return undefined;
  if (event.state === "working" && event.toolName) {
    return { kind: "tool", text: `正在使用 ${event.toolName}…` };
  }
  if (event.state === "approval") {
    return {
      kind: "notice",
      text: event.toolName ? `等待批准：${event.toolName}` : "等待输入…",
    };
  }
  if (event.state === "completed") return { kind: "notice", text: "任务已完成" };
  if (event.state === "thinking") return { kind: "notice", text: "思考中…" };
  return undefined;
}
