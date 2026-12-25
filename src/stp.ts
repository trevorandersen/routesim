/**
 * Spanning tree (IEEE 802.1D) on the live network: the adapter between the
 * bridges (stp-bridge.ts), which elect their own root by exchanging BPDUs, and
 * the devices and links everything else reads.
 *
 * It reads the topology out of `state`, lets a set of bridges settle on it, and
 * publishes what they arrived at into the derived `config.stp` fields and
 * `link.stpBlocked` (an end that is not forwarding carries no data: that is what
 * breaks a loop, through linkDataBlockReason like the other gates). It decides
 * nothing: no root, role or block is worked out here.
 *
 * Ordinary edits settle silently, with no cable losing anything, and the answer
 * is kept until the topology changes. While an animated spanning-tree run owns
 * the simulator (stp-run.ts) its bridges are the live ones, and an edit is an
 * event in that run instead. Derived fields are never serialised.
 * See docs/src/stp.md.
 */
import type { Device, Link, StpPortInfo } from "./types";
import { state, flushLearnedMacs } from "./state";
import { linkedPortsFor, isPhysicalLink } from "./devices";
import { bridgeMacOf } from "./utils";
import { StpNetwork } from "./stp-network";
import type { StpTopology, Verdict, Wire } from "./stp-network";
import type { StpRun } from "./stp-run";
import type { Bid, Bridge, BridgePort } from "./stp-bridge";
import { isRoot, compareVector, advertisedBy } from "./stp-bridge";

export const DEFAULT_BRIDGE_PRIORITY = 32768;

// Whether a managed switch runs spanning tree. Default on for managed switches
// (as real switches are) — only an explicit `enabled: false` opts out.
export function isStpParticipant(device: Device): boolean {
  if (device.type !== "switch" || device.poweredOff) return false;   // a switch collapsed into a LAN still bridges
  if (!device.config?.managed) return false;
  const stp = device.config.stp;
  return stp ? stp.enabled !== false : true;
}

export function bridgePriority(device: Device): number {
  const p = device.config?.stp?.priority;
  return Number.isFinite(p) ? (p as number) : DEFAULT_BRIDGE_PRIORITY;
}

/** How a bridge id is written: priority, then base MAC. */
export const bidText = (id: Bid): string => `${id.priority}.${id.mac}`;
export const portName = (slot: number): string => `Ethernet${slot}`;
const DEFAULT_LATENCY_MS = 10;

export interface LiveTopology extends StpTopology {
  /** Each bridge's live ports to anything that is not a bridge: they forward at once. */
  edges: Map<string, number[]>;
  key: string;   // equal for two readings of the same network
}

/** The bridges, their cables and their port numbers, as the network stands now. */
export function readTopology(): LiveTopology {
  const bridges = new Map<string, Bid>(), edges = new Map<string, number[]>(), wires = new Map<string, Wire>();
  const names: string[] = [];
  for (const device of state.devices) if (isStpParticipant(device)) bridges.set(device.id, { priority: bridgePriority(device), mac: bridgeMacOf(device) });
  const half = new Map<string, Wire["a"]>();
  for (const [id, bid] of bridges) {
    const edge: number[] = [];
    linkedPortsFor(id).forEach((port, index) => {
      // A shut cable takes no part in the tree at all, and is not shown as a live port.
      if (!port || port.link.shutdown) return;
      const end = { bridge: id, slot: index + 1 };
      if (!bridges.has(port.peer.id) || port.link.wireless) { edge.push(end.slot); return; }
      const other = half.get(port.link.id);
      if (!other) { half.set(port.link.id, end); return; }
      const latency = Number(port.link.latency);
      const [a, b] = port.link.from === id ? [end, other] : [other, end];
      wires.set(port.link.id, { id: port.link.id, a, b, latency: latency > 0 ? latency : DEFAULT_LATENCY_MS });
    });
    edges.set(id, edge);
    names.push(`${id} ${bidText(bid)} ${edge.join()}`);
  }
  for (const { id, a, b, latency } of wires.values()) names.push(`${id} ${a.bridge} ${a.slot} ${b.bridge} ${b.slot} ${latency}`);
  return { bridges, wires, edges, key: names.join("\n") };
}

interface Published { bridges: Map<string, { bridgeId: string; rootId: string; rootCost: number; ports: Record<string, StpPortInfo> }>; blocked: Set<string> }

/** What one bridge's port last heard, beside what the bridge says itself: the evidence for its role. */
function evidence(bridge: Bridge, port: BridgePort): StpPortInfo["heard"] {
  if (!port.received) return undefined;
  const { vector } = port.received;
  const { field } = compareVector(vector, advertisedBy(bridge, port.slot));
  return { root: bidText(vector.root), cost: vector.cost, bridge: bidText(vector.sender), port: portName(vector.txPort), ...(field ? { field } : {}) };
}

function snapshot(net: StpNetwork<unknown>, topology: LiveTopology, epoch = 0): Published {
  const bridges: Published["bridges"] = new Map(), blocked = new Set<string>();
  for (const [id, bridge] of net.bridges) {
    const ports: Record<string, StpPortInfo> = {};
    for (const slot of topology.edges.get(id) ?? []) ports[portName(slot)] = { role: "designated", state: "forwarding" };
    for (const port of bridge.ports.values()) {
      const heard = evidence(bridge, port);
      ports[portName(port.slot)] = { role: port.role, state: port.phase, ...(port.opensAt != null ? { opensAt: port.opensAt - epoch } : {}), ...(heard ? { heard } : {}) };
      if (port.phase !== "forwarding") { const wire = net.wireAt({ bridge: id, slot: port.slot }); if (wire) blocked.add(wire.id); }
    }
    bridges.set(id, { bridgeId: bidText(bridge.id), rootId: bidText(bridge.root), rootCost: bridge.cost, ports });
  }
  return { bridges, blocked };
}

function publish({ bridges, blocked }: Published): void {
  for (const link of state.links) if (link.stpBlocked || blocked.has(link.id)) link.stpBlocked = blocked.has(link.id);
  for (const device of state.devices) {
    if (device.type !== "switch" || !device.config) continue;
    const tree = bridges.get(device.id);
    if (tree) Object.assign(device.config.stp ??= { enabled: true }, tree);
    else if (device.config.stp) for (const field of ["bridgeId", "rootId", "rootCost", "ports"] as const) delete device.config.stp[field];
  }
}

// The answer for the network as it was last read. A cache, and only that: the
// same network gives the same answer whether or not it is here.
interface Settled { topology: LiveTopology; tree: Published; roots: number }
let settled: Settled | null = null;
// The answer as of the last edit, and the network before that edit, which is
// all it takes to show the change again (`stp replay`). Kept apart from the
// cache, which a scenario check's what-if copy of the network also passes through.
let shown: Settled | null = null;
let before: LiveTopology | null = null;

/** Let a set of bridges exchange BPDUs, unseen and unharmed, until they settle (or are given up on). */
export function settle(net: StpNetwork<unknown>): Verdict {
  for (;;) {
    if (!net.step()) return { done: true, settled: true };   // no bridges, so nothing is ever due
    const verdict = net.verdict();
    if (verdict.done) return verdict;
  }
}

/**
 * Bring the published tree up to date with the network. Costs a reading of the
 * topology when nothing has changed. Called before every run.
 */
export function runStpConvergence(): { participants: number; roots: number; blocked: number } {
  const topology = readTopology();
  const run = state.simulation.stpRun;
  if (run) {   // the run on screen has the live bridges: the edit happens to them
    run.edit(topology);
    const tree = publishRun(run);
    return { participants: topology.bridges.size, roots: [...run.net.bridges.values()].filter(isRoot).length, blocked: tree.blocked.size };
  }
  if (settled?.topology.key !== topology.key) {
    const net = new StpNetwork(topology);
    settle(net);
    settled = { topology, tree: snapshot(net, topology), roots: [...net.bridges.values()].filter(isRoot).length };
  }
  publish(settled.tree);
  return { participants: topology.bridges.size, roots: settled.roots, blocked: settled.tree.blocked.size };
}

/**
 * The network was edited (the recomputeStp callback), or a run that held the
 * live bridges is over: bring the tree up to date, and note what changed.
 */
export function networkEdited(): void {
  runStpConvergence();
  if (state.simulation.stpRun || !settled || settled.topology.key === shown?.topology.key) return;
  // Loading another network is not a change to this one.
  const same = shown && [...settled.topology.bridges.keys()].some(id => shown!.topology.bridges.has(id));
  before = same ? shown!.topology : null;
  // Data goes another way now, so what the bridges had learnt of who is where may be wrong.
  const was = shown?.tree.blocked, now = settled.tree.blocked;
  if (same && (was!.size !== now.size || [...was!].some(id => !now.has(id)))) flushLearnedMacs([...settled.topology.bridges.keys()]);
  shown = settled;
}

/** Another network was loaded in place of this one: that is not a change to replay. */
export function networkReplaced(): void {
  shown = before = null;
  networkEdited();
}

/** Show where a run's bridges have got to. */
export function publishRun(run: Pick<StpRun, "net" | "topology" | "epoch">): Published {
  const tree = snapshot(run.net, run.topology, run.epoch);
  publish(tree);
  return tree;
}

/** The network before its last change, or null when there is no change to show. */
export function topologyBefore(): LiveTopology | null { return before; }

// What is wrong with a ring of switches as a place for spanning tree to work —
// or null when it is intact, every bridge on it is live, and convergence has
// blocked a port on one of its cables. `ring` is taken in order, each switch
// cabled to the next and the last to the first. What a scenario's `stp` goal
// asks (scenarios.ts): the SETTING (`config.stp.enabled`) says a switch would
// run spanning tree, not that it is powered, nor that there is a loop left for
// it to break. Which bridge is the root is not asked.
export type StpRingFault =
  | { fault: "not-a-switch" | "powered-off" | "unmanaged" | "disabled"; device: Device }
  | { fault: "repeated"; device: Device }
  | { fault: "no-cable" | "shut"; a: Device; b: Device }
  | { fault: "nothing-blocked" };
export function stpRingFault(ring: readonly Device[]): StpRingFault | null {
  for (const [i, device] of ring.entries()) {
    // Two names for one switch are one switch: a cable gone over twice is not a ring.
    if (ring.indexOf(device) !== i) return { fault: "repeated", device };
    if (device.type !== "switch") return { fault: "not-a-switch", device };
    if (device.poweredOff) return { fault: "powered-off", device };
    if (!device.config?.managed) return { fault: "unmanaged", device };
    if (!isStpParticipant(device)) return { fault: "disabled", device };
  }
  const between = (a: Device, b: Device) => state.links.filter(l => isPhysicalLink(l) && !l.wireless && ((l.from === a.id && l.to === b.id) || (l.from === b.id && l.to === a.id)));
  const sides: Link[][] = [];   // the live cables of each side of the ring
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const cables = between(a, b);
    if (!cables.length) return { fault: "no-cable", a, b };
    const live = cables.filter(l => !l.shutdown);
    if (!live.length) return { fault: "shut", a, b };
    sides.push(live);
  }
  runStpConvergence();
  // The ring is broken where every live cable of one side is blocked — not by a
  // blocked cable that merely joins two of its switches (a chord, or one of two
  // parallel cables).
  return sides.some(side => side.every(l => l.stpBlocked)) ? null : { fault: "nothing-blocked" };
}

// Is this switch the root of its spanning tree? (Used by the canvas badge.)
export function isRootBridge(device: Device): boolean {
  const stp = device.config?.stp;
  return !!stp && !!stp.bridgeId && stp.bridgeId === stp.rootId;
}

/** Why a port has its role, from the BPDU it holds, and when it will open if it is waiting to. */
export function stpPortNotes(info: StpPortInfo): string[] {
  const out: string[] = [];
  if (info.opensAt != null) out.push(`Forwards at ${(info.opensAt / 1000).toFixed(2)} s, if nothing changes`);
  if (info.heard) {
    const { root, cost, bridge, port, field } = info.heard;
    out.push(`Last BPDU: root ${root}, cost ${cost}, from bridge ${bridge} ${port}`);
    if (info.role === "alternate") out.push(`Blocks because that is better than what this bridge would send: ${
      field === "root" ? "a lower root bridge ID" : field === "cost" ? "a lower cost to the root" : field === "sender" ? "the same root and cost, from a lower bridge ID" : "the same bridge, on a lower port number"}`);
  }
  return out;
}
