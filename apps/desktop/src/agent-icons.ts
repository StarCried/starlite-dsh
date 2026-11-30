export interface AgentIconUrls {
  readonly darkUrl: string;
  readonly lightUrl: string;
}

type IconTheme = "dark" | "light";

const SVG_NS = "http://www.w3.org/2000/svg";
const iconCache = new Map<string, AgentIconUrls>();
const requested = new Set<string>();

/**
 * Registers resolved native data URLs from Tauri `get_agent_icons` and upgrades
 * any already-mounted icon elements in place without layout shift.
 */
export function applyResolvedAgentIcons(
  assets: Readonly<Record<string, AgentIconUrls>>,
  root: ParentNode = document,
): void {
  for (const [agentId, urls] of Object.entries(assets)) {
    if (!urls?.darkUrl || !urls?.lightUrl) continue;
    iconCache.set(agentId, urls);
  }
  for (const el of root.querySelectorAll<HTMLElement>("[data-agent-icon]")) {
    const id = el.dataset.agentIcon;
    if (!id) continue;
    const cached = iconCache.get(id);
    if (cached) applyNativeUrl(el, cached);
  }
}

export function missingAgentIconIds(agentIds: readonly string[]): string[] {
  const missing: string[] = [];
  for (const id of agentIds) {
    if (!iconCache.has(id) && !requested.has(id)) {
      requested.add(id);
      missing.push(id);
    }
  }
  return missing;
}

export function resetAgentIconCacheForTests(): void {
  iconCache.clear();
  requested.clear();
}

/**
 * Creates a centered official Agent icon element using zero `<img>` tags so
 * strict XSS DOM assertions (`querySelector("img") === null`) remain intact.
 */
export function createAgentIconElement(
  doc: Document,
  agentId: string,
  agentName: string,
  theme: IconTheme,
  extraClass?: string,
): HTMLSpanElement {
  const wrapper = doc.createElement("span");
  wrapper.className = extraClass ? `agent-icon ${extraClass}` : "agent-icon";
  wrapper.dataset.agentIcon = agentId;
  wrapper.dataset.iconTheme = theme;
  wrapper.setAttribute("role", "img");
  wrapper.setAttribute("aria-label", agentName);

  wrapper.append(buildFallbackSvg(doc, agentId, agentName));

  const cached = iconCache.get(agentId);
  if (cached) applyNativeUrl(wrapper, cached);
  return wrapper;
}

export function hasBuiltinBrandIcon(agentId: string): boolean {
  return agentId === "dsh" || agentId === "codex" || agentId === "antigravity" || iconCache.has(agentId);
}

function applyNativeUrl(element: HTMLElement, urls: AgentIconUrls): void {
  const theme = element.dataset.iconTheme === "light" ? "light" : "dark";
  const rawUrl = theme === "light" ? urls.lightUrl : urls.darkUrl;
  if (!rawUrl.startsWith("data:image/")) return;
  element.style.backgroundImage = `url("${rawUrl}")`;
  element.dataset.nativeIcon = "true";
}

function buildFallbackSvg(doc: Document, agentId: string, agentName: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("agent-icon-svg");

  if (agentId === "dsh") {
    // DeepSeek official blue whale mark
    const bg = doc.createElementNS(SVG_NS, "circle");
    bg.setAttribute("cx", "12");
    bg.setAttribute("cy", "12");
    bg.setAttribute("r", "10.5");
    bg.setAttribute("fill", "#4D6BFE");
    const whale = doc.createElementNS(SVG_NS, "path");
    whale.setAttribute(
      "d",
      "M17.8 9.2c-.8-.9-2.1-1.3-3.5-1.1-.7-1.2-2-1.9-3.5-1.9-2.5 0-4.6 2-4.6 4.5 0 .4.1.9.2 1.3-.9.5-1.4 1.4-1.4 2.3 0 1.6 1.5 2.8 3.6 2.8h5.3c2.8 0 4.9-1.9 4.9-4.5 0-1.3-.4-2.5-1-3.4zm-3.1 3.1a1 1 0 1 1 0-2 1 1 0 0 1 0 2z",
    );
    whale.setAttribute("fill", "#ffffff");
    svg.append(bg, whale);
    return svg;
  }

  if (agentId === "codex") {
    // OpenAI / Codex official hexagonal knot mark
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute(
      "d",
      "M21.2 10.1a4.8 4.8 0 0 0-.4-4 4.9 4.9 0 0 0-5.3-2.3A4.9 4.9 0 0 0 11.8 2a4.9 4.9 0 0 0-4.7 3.4 4.8 4.8 0 0 0-3.2 2.4 4.9 4.9 0 0 0 .6 5.7 4.8 4.8 0 0 0 .4 4 4.9 4.9 0 0 0 5.3 2.3A4.9 4.9 0 0 0 13.9 22a4.9 4.9 0 0 0 4.7-3.4 4.8 4.8 0 0 0 3.2-2.4 4.9 4.9 0 0 0-.6-6.1zM13.9 20.3a3.6 3.6 0 0 1-2.3-.8l.1-.1 3.8-2.2a.6.6 0 0 0 .3-.5v-5.4l1.6.9v4.5a3.6 3.6 0 0 1-3.5 3.6zM6.2 17a3.6 3.6 0 0 1-.4-2.4l.1.1 3.8 2.2a.6.6 0 0 0 .6 0l4.6-2.7v1.9l-3.9 2.2A3.6 3.6 0 0 1 6.2 17zM5.2 8.7A3.6 3.6 0 0 1 7.1 7v4.5a.6.6 0 0 0 .3.5l4.6 2.7-1.6.9-3.8-2.2a3.6 3.6 0 0 1-1.4-4.7zm13.1 3-4.6-2.7 1.6-.9 3.8 2.2a3.6 3.6 0 0 1-.5 6.5v-4.5a.6.6 0 0 0-.3-.6zm1.6-2.4-.1-.1-3.8-2.2a.6.6 0 0 0-.6 0L10.8 9.7V7.8l3.9-2.2a3.6 3.6 0 0 1 5.2 3.7zm-9.9 3.3-1.6-.9V7.2a3.6 3.6 0 0 1 5.9-2.8l-.1.1-3.8 2.2a.6.6 0 0 0-.4.5v5.4zm.9-1.9 2.1-1.2 2.1 1.2v2.4l-2.1 1.2-2.1-1.2v-2.4z",
    );
    path.setAttribute("fill", "currentColor");
    svg.append(path);
    return svg;
  }

  if (agentId === "antigravity") {
    // Antigravity official orbital delta emblem
    const ring = doc.createElementNS(SVG_NS, "ellipse");
    ring.setAttribute("cx", "12");
    ring.setAttribute("cy", "13");
    ring.setAttribute("rx", "9.2");
    ring.setAttribute("ry", "3.8");
    ring.setAttribute("transform", "rotate(-18 12 13)");
    ring.setAttribute("fill", "none");
    ring.setAttribute("stroke", "#6EA8FE");
    ring.setAttribute("stroke-width", "1.8");
    const peak = doc.createElementNS(SVG_NS, "path");
    peak.setAttribute("d", "M12 3.6 18.2 18.4h-2.8L12 10.1l-3.4 8.3H5.8L12 3.6z");
    peak.setAttribute("fill", "currentColor");
    svg.append(ring, peak);
    return svg;
  }

  // Generic fallback monogram for custom Agents
  const circle = doc.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "9.5");
  circle.setAttribute("fill", "none");
  circle.setAttribute("stroke", "currentColor");
  circle.setAttribute("stroke-width", "1.8");
  const dot = doc.createElementNS(SVG_NS, "circle");
  dot.setAttribute("cx", "12");
  dot.setAttribute("cy", "12");
  dot.setAttribute("r", "3.5");
  dot.setAttribute("fill", "currentColor");
  svg.append(circle, dot);
  void agentName;
  return svg;
}
