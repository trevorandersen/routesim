/**
 * Read-only questions about the network, asked of data passed in.
 *
 * Two different things are stored side by side in `links`: the real cables
 * (and wireless associations), and the lines the canvas draws in place of the
 * cables a collapsed LAN or a workstation group has hidden (`proxy`). A line
 * is a drawing. Nothing that reasons about the network — which devices a
 * change can affect, where a LAN ends, what a frame can reach — may walk one.
 *
 * So the rule lives here, once, in functions that are handed the devices and
 * links to read and that import nothing from the model or the editor: they
 * cannot reach global state, and a caller cannot get the drawing by accident.
 * The model (`state.ts`, `devices.ts`) and the importer (`normalise.ts`) all
 * sit above this module.
 *
 *   physical graph   physicalAdjacency, reach        — real cables only
 *   the view of it   visibleOwner, projectCables     — which cables are drawn
 *                                                      as themselves, which are
 *                                                      hidden, and the lines
 *                                                      that stand for those
 */
import type { Device, Link } from "./types";

/** A real connection — a cable or a wireless association — not a drawn line. */
export const isCable = (link: Link): boolean => !link.proxy;

// ── The physical graph ───────────────────────────────────────────────────────

/**
 * Who is cabled to whom, over real connections only. A cable that is shut, or
 * hidden inside a collapsed LAN or a workstation group, is still a cable: this
 * is the STRUCTURE of the network (what occupies a port, what a change to the
 * cabling can touch), not what currently forwards.
 */
export function physicalAdjacency(links: readonly Link[]): Map<string, string[]> {
  const adjacent = new Map<string, string[]>();
  const connect = (a: string, b: string) => {
    const list = adjacent.get(a);
    if (list) list.push(b); else adjacent.set(a, [b]);
  };
  for (const link of links) {
    if (!isCable(link)) continue;
    connect(link.from, link.to);
    connect(link.to, link.from);
  }
  return adjacent;
}

/**
 * Every device reached from `start` over the physical graph. `expandsThrough`
 * is the stopping rule: a device it refuses is still REACHED (it is in the
 * result) but the walk does not continue past it — a router ends a broadcast
 * domain, so it is touched by a change on one side and shields the other.
 * The start devices are reached, and expanded through under the same rule.
 */
export function reach(start: Iterable<string>, adjacency: ReadonlyMap<string, readonly string[]>, expandsThrough: (id: string) => boolean): Set<string> {
  const seen = new Set(start);
  const queue = [...seen];
  while (queue.length) {
    const id = queue.pop()!;
    if (!expandsThrough(id)) continue;
    for (const next of adjacency.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * A router, or the internet cloud, ends a broadcast domain: a frame flooded on
 * one side is never seen on the other. Hosts and bridges (switch, hub, access
 * point) do not.
 */
export const endsBroadcastDomain = (device: Pick<Device, "type"> | undefined): boolean =>
  device?.type === "router" || device?.type === "internet";

/**
 * The broadcast domain reached from `entry`, as cabled: every device on it,
 * including the routers at its edge (reached, never walked through). Pass a
 * host or a bridge on the domain — or, for a router's interface, the device at
 * the other end of that interface's cable. It is the structure, so a shut cable
 * or a VLAN does not divide it: use it to ask what COULD share the segment (an
 * address a server must not lease), not what a given frame reaches.
 */
export function broadcastDomain(entry: string, devices: ReadonlyMap<string, Device>, adjacency: ReadonlyMap<string, readonly string[]>): Set<string> {
  return reach([entry], adjacency, id => !endsBroadcastDomain(devices.get(id)));
}

// ── The view of it ───────────────────────────────────────────────────────────

/**
 * The element that stands for a device on the canvas: the device itself when
 * it is shown, otherwise the outermost container (collapsed LAN, workstation
 * group) it is hidden inside. Undefined when a hidden device names no
 * container that exists, or the chain loops — broken data, shown nowhere.
 */
export function visibleOwner(device: Device | undefined, byId: ReadonlyMap<string, Device>): Device | undefined {
  const seen = new Set<string>();
  let current = device;
  while (current?.hidden) {
    if (seen.has(current.id) || !current.collapsedBy) return undefined;
    seen.add(current.id);
    current = byId.get(current.collapsedBy);
  }
  return current;
}

/** A line the canvas draws in place of hidden cables: its two visible ends, and the cables it stands for. */
export interface DisplayEdge {
  a: string;
  b: string;
  cables: Link[];
}

export interface CableProjection {
  /** Each cable that is NOT drawn as itself → the id of the container hiding it (or "" when its end is shown nowhere). */
  hidden: Map<Link, string>;
  /** One line per pair of visible elements joined by hidden cables. A cable inside a single container has no line. */
  edges: DisplayEdge[];
}

/** The order-free key of a pair of visible elements. */
export const pairKey = (a: string, b: string): string => a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;

/**
 * How the real cables appear on the canvas, derived from the cables and from
 * which devices are hidden in which container — and from nothing else.
 *
 * A cable between two shown devices is drawn as itself. Any other cable is
 * hidden, and each end is mapped to the element that stands for it; cables
 * that then join the same two elements are combined into ONE line, which keeps
 * the list of cables it stands for. A cable whose ends map to the same element
 * (inside one collapsed LAN) has no line at all.
 */
export function projectCables(devices: readonly Device[], links: readonly Link[]): CableProjection {
  const byId = new Map(devices.map(device => [device.id, device]));
  const hidden = new Map<Link, string>();
  const byPair = new Map<string, DisplayEdge>();
  for (const link of links) {
    if (!isCable(link)) continue;
    const from = byId.get(link.from), to = byId.get(link.to);
    if (!from || !to) continue;
    if (!from.hidden && !to.hidden) continue;   // drawn as itself
    const a = visibleOwner(from, byId), b = visibleOwner(to, byId);
    hidden.set(link, (from.hidden ? a : b)?.id ?? "");
    if (!a || !b || a === b) continue;
    const key = pairKey(a.id, b.id);
    const edge = byPair.get(key);
    if (edge) edge.cables.push(link); else byPair.set(key, { a: a.id, b: b.id, cables: [link] });
  }
  return { hidden, edges: [...byPair.values()] };
}
