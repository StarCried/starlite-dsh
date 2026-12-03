import { format, t } from "./i18n.js";
import { createAgentIconElement } from "./agent-icons.js";
import type { AgentPresence } from "./multi-source.js";
import type { PortraitRect } from "./visitor-toolbar.js";

const LEAVE_DELAY_MS = 650;
const NEAR_MARGIN = 24;
const BAR_HEIGHT = 34;
const HEAD_GAP = 10;
export const AGENT_BAR_RESERVE = BAR_HEIGHT + 8;

const STATE_LABELS: Record<AgentPresence["state"], string> = {
  idle: "待机",
  thinking: "思考中",
  working: "工作中",
  completed: "已完成",
  error: "出错",
  blocked: "遇到阻碍",
  approval: "等待输入",
};

/**
 * Overhead hover switcher displaying centered official icons for all running
 * Agents, unread completion/attention badges, and one-click window focus.
 */
export class PetAgentBar {
  readonly element: HTMLDivElement;
  #agents: readonly AgentPresence[] = [];
  #agentById = new Map<string, AgentPresence>();
  #buttons = new Map<string, HTMLButtonElement>();
  #hoveredId: string | undefined;
  #privacy = false;
  #enabled = false;
  #visible = false;
  #focused = false;
  #near = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #centerX = 160;
  #topY = 12;

  constructor(
    parent: HTMLElement,
    private readonly onSelectAgent: (agent: AgentPresence) => void,
    private readonly onVisibilityChanged: () => void,
    private readonly onHoverAgent: (agentId: string | undefined) => void = () => {},
  ) {
    const doc = parent.ownerDocument;
    this.element = doc.createElement("div");
    this.element.id = "agent-bar";
    this.element.dataset.starliteAgentBar = "";
    this.element.dataset.environmentExclusion = "";
    this.element.dataset.visible = "false";
    this.element.hidden = true;
    this.element.setAttribute("role", "toolbar");
    this.element.setAttribute("aria-label", t("运行中的 Agent"));
    this.element.addEventListener("focusin", () => {
      this.#focused = true;
      if (this.#enabled && this.#agents.length > 0) this.#show(true);
    });
    this.element.addEventListener("focusout", event => {
      const next = (event as FocusEvent).relatedTarget;
      if (next instanceof Node && this.element.contains(next)) return;
      this.#focused = false;
      if (!this.#near) this.#scheduleLeave();
    });
    parent.append(this.element);
  }

  get visible(): boolean {
    return this.#visible && this.#agents.length > 0;
  }

  get hasAgents(): boolean {
    return this.#agents.length > 0;
  }

  get rect(): PortraitRect | undefined {
    if (!this.visible) return undefined;
    const r = this.element.getBoundingClientRect();
    return r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, width: r.width, height: r.height }
      : this.#estimatedBounds();
  }

  get estimatedRect(): PortraitRect | undefined {
    return this.#agents.length > 0 ? this.#estimatedBounds() : undefined;
  }

  update(agents: readonly AgentPresence[], privacy: boolean): void {
    this.#agents = agents;
    this.#privacy = privacy;
    this.element.setAttribute("aria-label", t("运行中的 Agent"));
    this.#renderButtons();
    if (!agents.length) {
      this.clear();
      return;
    }
    this.#applyPosition();
    if (this.#enabled && (this.#near || this.#focused)) {
      this.#show(true);
    } else if (this.#visible) {
      this.onVisibilityChanged();
    }
  }

  place(
    portrait: PortraitRect,
    bubbleAnchor: { x: number; y: number } | undefined,
    viewportWidth: number,
  ): void {
    const anchorX = portrait.left + (bubbleAnchor?.x ?? portrait.width / 2);
    const anchorY = portrait.top + (bubbleAnchor?.y ?? 0);
    const estHalfWidth = Math.max(20, (this.#agents.length * 33 + 10) / 2);
    this.#centerX = Math.max(
      12 + estHalfWidth,
      Math.min(Math.max(12 + estHalfWidth, viewportWidth - 12 - estHalfWidth), anchorX),
    );
    this.#topY = Math.max(8, Math.round(anchorY - HEAD_GAP - BAR_HEIGHT));
    this.#applyPosition();
  }

  configure(enabled: boolean): void {
    this.#enabled = enabled;
    if (!enabled || !this.#agents.length) {
      this.clear();
    }
  }

  pointer(x: number, y: number, portrait: PortraitRect, toolbarRect?: PortraitRect): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!this.#enabled || !this.#agents.length) return;
    if (this.#hoveredId) {
      const btn = this.#buttons.get(this.#hoveredId);
      if (btn && this.element.ownerDocument.activeElement !== btn) {
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          const inside =
            x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2;
          if (!inside) {
            this.#setHovered(undefined);
          }
        }
      }
    }
    const nearRect = (r: PortraitRect | undefined) =>
      Boolean(
        r &&
          x >= r.left - NEAR_MARGIN &&
          x <= r.left + r.width + NEAR_MARGIN &&
          y >= r.top - NEAR_MARGIN &&
          y <= r.top + r.height + NEAR_MARGIN,
      );
    const ownBounds = this.#estimatedBounds();
    this.#near = nearRect(portrait) || nearRect(toolbarRect) || nearRect(ownBounds);
    if (this.#near) {
      this.#stopTimer();
      this.#show(true);
    } else {
      this.#scheduleLeave();
    }
  }

  clear(): void {
    this.#stopTimer();
    this.#focused = false;
    this.#near = false;
    this.#setHovered(undefined);
    const active = this.element.ownerDocument.activeElement;
    if (active instanceof HTMLElement && this.element.contains(active)) {
      active.blur();
    }
    this.#show(false);
  }

  destroy(): void {
    this.clear();
    this.#agentById.clear();
    this.#buttons.clear();
    this.element.remove();
  }

  #estimatedBounds(): PortraitRect {
    const width = Math.max(38, this.#agents.length * 33 + 10);
    return {
      left: this.#centerX - width / 2,
      top: this.#topY,
      width,
      height: BAR_HEIGHT,
    };
  }

  #applyPosition(): void {
    this.element.style.left = `${this.#centerX}px`;
    this.element.style.top = `${this.#topY}px`;
  }

  #setHovered(agentId: string | undefined): void {
    if (this.#hoveredId === agentId) return;
    this.#hoveredId = agentId;
    this.onHoverAgent(agentId);
  }

  #renderButtons(): void {
    const doc = this.element.ownerDocument;
    if (!this.#agents.length) {
      this.#agentById.clear();
      this.#buttons.clear();
      this.element.replaceChildren();
      this.#setHovered(undefined);
      return;
    }

    const activeIds = new Set<string>();
    for (const agent of this.#agents) {
      activeIds.add(agent.id);
      this.#agentById.set(agent.id, agent);
      let btn = this.#buttons.get(agent.id);
      if (!btn) {
        btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "agent-bar-btn";
        btn.dataset.agentId = agent.id;
        const icon = createAgentIconElement(doc, agent.id, agent.name, "dark", "agent-bar-icon");
        btn.append(icon);
        const buttonEl = btn;
        const id = agent.id;
        buttonEl.addEventListener("click", event => {
          event.stopPropagation();
          const latest = this.#agentById.get(id);
          if (latest) this.onSelectAgent(latest);
        });
        buttonEl.addEventListener("pointerenter", () => this.#setHovered(id));
        buttonEl.addEventListener("pointerleave", () => {
          if (this.#hoveredId === id && doc.activeElement !== buttonEl) {
            this.#setHovered(undefined);
          }
        });
        buttonEl.addEventListener("focus", () => this.#setHovered(id));
        buttonEl.addEventListener("blur", () => {
          if (this.#hoveredId === id) this.#setHovered(undefined);
        });
        this.#buttons.set(id, buttonEl);
      }

      const attention =
        agent.state === "approval" || agent.state === "error" || agent.state === "blocked";
      if (agent.working) btn.dataset.working = "true";
      else delete btn.dataset.working;
      if (attention) btn.dataset.attention = "true";
      else delete btn.dataset.attention;
      if (!agent.working && !attention) btn.dataset.idle = "true";
      else delete btn.dataset.idle;

      const baseState = t(STATE_LABELS[agent.state]);
      const stateText =
        agent.working && agent.unread === "completed"
          ? format("{state} · 有已完成", { state: baseState })
          : agent.working && agent.unread === "attention"
            ? format("{state} · 待查看", { state: baseState })
            : baseState;
      const titlePart =
        !this.#privacy && agent.sessionTitle && agent.sessionTitle !== agent.name
          ? agent.sessionTitle
          : undefined;
      const hostPart = !this.#privacy && agent.remoteHost ? agent.remoteHost : undefined;
      const contextLabel =
        titlePart && hostPart
          ? `${titlePart} · ${hostPart}`
          : titlePart ?? (hostPart ? `SSH: ${hostPart}` : undefined);
      const detail = contextLabel
        ? `${agent.name} · ${contextLabel} (${stateText})`
        : `${agent.name} (${stateText})`;
      const label = format("切换到 {agent}", { agent: detail });
      if (btn.title !== detail) btn.title = detail;
      if (btn.getAttribute("aria-label") !== label) btn.setAttribute("aria-label", label);

      let badge = btn.querySelector<HTMLSpanElement>(".agent-bar-badge");
      if (agent.unread !== "none") {
        if (!badge) {
          badge = doc.createElement("span");
          badge.className = "agent-bar-badge";
          badge.setAttribute("aria-hidden", "true");
          btn.append(badge);
        }
        if (badge.dataset.unread !== agent.unread) {
          badge.dataset.unread = agent.unread;
        }
      } else {
        badge?.remove();
      }
    }

    for (const [id, btn] of this.#buttons) {
      if (!activeIds.has(id)) {
        btn.remove();
        this.#buttons.delete(id);
        this.#agentById.delete(id);
      }
    }

    // Reconcile sibling order in place without detaching unchanged buttons so
    // CSS keyframe animations (working orbit) and hover state stay seamless.
    let cursor = this.element.firstElementChild;
    for (const agent of this.#agents) {
      const btn = this.#buttons.get(agent.id)!;
      if (cursor === btn) {
        cursor = cursor.nextElementSibling;
      } else {
        this.element.insertBefore(btn, cursor);
      }
    }

    if (this.#hoveredId && !activeIds.has(this.#hoveredId)) {
      this.#setHovered(undefined);
    }
  }

  #stopTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #scheduleLeave(): void {
    if (this.#focused || !this.#visible || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#show(false);
    }, LEAVE_DELAY_MS);
  }

  #show(visible: boolean): void {
    const actual = visible && this.#agents.length > 0;
    if (!actual) this.#setHovered(undefined);
    if (this.#visible === actual && this.element.hidden === !actual) return;
    this.#visible = actual;
    this.element.hidden = !actual;
    this.element.dataset.visible = String(actual);
    this.onVisibilityChanged();
  }
}
