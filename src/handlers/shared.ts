/**
 * Helpers every per-device handler shares: the step log, ARP learning, router interface names, and a host's reply path.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, SimLogEntry, RouterInterface, Device, Link, DeviceConfig } from "../types";
import { state } from "../state";
import { getDevice, routerInterfacesWithNames } from "../devices";
import { normaliseArpTable } from "../normalise";
import { sameSubnet, prefixOf, hostRoute, NO_GATEWAY, isValidIpv4, isValidMac, normaliseMacAddress } from "../utils";
import { createArpRequest, frameLabel } from "../frame";

export interface OutgoingFrame {
  frame: EthernetFrame;
  toDeviceId: string;
}

// A host can answer a source only if it is on the local subnet or a default
// gateway provides the route back.
// Whether `device` may transmit `frame` onto `link`: the auth/STP data gate
// (control frames exempt) and per-link packet loss — a probabilistic drop in
// animated runs only, so headless reachability checks stay deterministic (a
// headless run notes each lossy link once, so the divergence is surfaced, not
// silent). ONE admission path for the seeded first leg and every later hop:
// startSimulation used to create the initial transit directly, so the first
// frame crossed even a 100 %-loss link and a one-way attack still landed.
// The device at the other end of `link` from `device`.
export function linkPeer(device: Device, link: Link): Device | undefined {
  return getDevice(link.from === device.id ? link.to : link.from);
}

// Whether `device` holds `ip` — a host's address or one of a router's interfaces.
export function ownsIp(device: Device, ip: string): boolean {
  const cfg = device.config;
  return cfg?.ipv4Address === ip || !!cfg?.interfaces?.some(iface => iface.ipv4Address === ip);
}

// The L2 next hop for a host's REPLY — the same decision an originated frame
// makes (hostRoute, utils.ts): an on-link peer directly, otherwise the
// CONFIGURED default gateway, resolved through ARP like any other next hop.
// Replies used to reflect to the ingress frame's source MAC, so a host with a
// WRONG gateway still answered across subnets — hiding exactly the
// misconfiguration this tool exists to teach. hostHasReturnRoute stays the
// first gate (no address / no gateway at all).
type ReplyPath = { dstMac: string } | { arpFor: string } | { drop: string };

export function hostReplyPath(config: DeviceConfig, dstIp: string, ingressMac: string): ReplyPath {
  const route = hostRoute(config, dstIp);   // the rule an originated frame follows
  if (route.via === "unreachable") {
    return { drop: route.reason === NO_GATEWAY ? `Cannot reply to ${dstIp} — no route (${NO_GATEWAY})`
      : `Cannot reply to ${dstIp} — gateway ${config.gatewayIpv4Address} is not on this host's subnet` };
  }
  if (route.via !== "gateway") return { dstMac: ingressMac };   // on-link: the peer that spoke to us
  const entry = (config.arpTable || []).find((e) => e.ipv4Address === route.nextHop);
  return entry ? { dstMac: entry.macAddress } : { arpFor: route.nextHop };
}

// Emit a reply along `path`: send it, or buffer it behind an ARP Request for
// the gateway (the host's ARP-reply handler stamps the learnt MAC and flushes).
// A wrong gateway therefore ARPs into silence and the reply never leaves.
export function emitHostReply(device: Device, config: DeviceConfig, path: ReplyPath, make: (dstMac: string) => EthernetFrame, fromDeviceId: string | null, outgoing: OutgoingFrame[], vlanTag: number | null): void {
  if ("drop" in path) { logStep(device, "sim-drop", path.drop); return; }
  if (!fromDeviceId) return;
  if ("dstMac" in path) { outgoing.push({ frame: make(path.dstMac), toDeviceId: fromDeviceId }); return; }
  const sim = state.simulation;
  const key = `${device.id}:${path.arpFor}`;
  (sim.pendingArp[key] ||= []).push(make("00:00:00:00:00:00"));
  logStep(device, "sim-arp", `Reply must go via the gateway — sending ARP Request for ${path.arpFor}`);
  outgoing.push({ frame: createArpRequest(config.macAddress || "", config.ipv4Address || "", path.arpFor, vlanTag), toDeviceId: fromDeviceId });
}

/** Keep a frame until the ARP for its next hop is answered. A TCP segment sent
 *  again takes the place of the copy still waiting. True when something was
 *  already waiting on the same address, so it has been asked for. */
export function holdForArp(key: string, frame: EthernetFrame): boolean {
  const waiting = (state.simulation.pendingArp[key] ||= []);
  const asked = waiting.length > 0;
  const same = waiting.findIndex(held => isSameSegment(held, frame));
  if (same < 0) waiting.push(frame);
  else waiting[same] = frame;
  return asked;
}

function isSameSegment(a: EthernetFrame, b: EthernetFrame): boolean {
  if (a.payload.type !== "ipv4" || b.payload.type !== "ipv4") return false;
  const p = a.payload.payload, q = b.payload.payload;
  return p.type === "tcp" && q.type === "tcp" && a.payload.srcIp === b.payload.srcIp && a.payload.dstIp === b.payload.dstIp
    && p.srcPort === q.srcPort && p.dstPort === q.dstPort && p.flags === q.flags && p.seq === q.seq && p.data.length === q.data.length
    && (p.flags !== "ack" || p.data !== "" || p.ack === q.ack);
}

export function hostHasReturnRoute(config: DeviceConfig | undefined, srcIp: string): boolean {
  if (!config?.ipv4Address) return false;
  if (sameSubnet(config.ipv4Address, srcIp, prefixOf(config))) return true;
  return Boolean(config.gatewayIpv4Address);
}

// ── Router interface names for log lines ─────────────────────────────────────
// A stored router interface is keyed by its peer's id (+ VLAN tag) and has no
// name — the name (Ethernet1, Serial2, Ethernet1.10) is derived from the
// cabling by `routerInterfacesWithNames`. The log lines used to print
// `iface.name || iface.peerId`, so "Route … via", "ARP miss … on", "PAT via"
// and "Forward deferred … via" named the interface by its peer's UUID (review
// R52). They now say what `show ip interface brief` and the inspector say.
//
// Deriving the names enumerates the router's cables, and these lines are
// written per routed frame, so the map is cached per router. It is dropped at
// the start of every run and whenever the device or link list changes (the
// same identity + length test the lookup indexes in devices.ts use); a key it
// does not hold (a sub-interface made since) rebuilds it once.
interface IfaceNameCache { devices: unknown; links: unknown; linkCount: number; names: Map<string, string> }

let ifaceNameCaches = new Map<string, IfaceNameCache>();

export function resetIfaceNames(): void {
  ifaceNameCaches = new Map();
}

const ifaceKey = (peerId: string, vlanTag: number | null | undefined) => vlanTag == null ? peerId : `${peerId}#${vlanTag}`;

function buildIfaceNames(router: Device): Map<string, string> {
  const names = new Map<string, string>();
  for (const iface of routerInterfacesWithNames(router, true)) {
    const key = ifaceKey(iface.peerId, iface.config?.vlanTag);
    if (!names.has(key)) names.set(key, iface.name);
    // A port carrying sub-interfaces lists its untagged base only when that has
    // something set; a frame can arrive on it either way, named without the ".tag".
    const dot = iface.name.indexOf(".");
    if (dot > 0 && !names.has(iface.peerId)) names.set(iface.peerId, iface.name.slice(0, dot));
  }
  return names;
}

export function ifaceName(router: Device, iface: { peerId?: string; vlanTag?: number | null; name?: string }): string {
  const peerId = iface.peerId || "";
  const key = ifaceKey(peerId, iface.vlanTag);
  let cache = ifaceNameCaches.get(router.id);
  const fresh = cache && cache.devices === state.devices && cache.links === state.links && cache.linkCount === state.links.length;
  if (!cache || !fresh || !cache.names.has(key)) {
    cache = { devices: state.devices, links: state.links, linkCount: state.links.length, names: buildIfaceNames(router) };
    ifaceNameCaches.set(router.id, cache);
  }
  const name = cache.names.get(key);
  if (name) return name;
  // No port name (more cables than ports, say): name the far end instead —
  // never the id.
  const peer = peerId ? getDevice(peerId) : undefined;
  if (peer) return `the interface to ${peer.name}`;
  return iface.name || "an unnamed interface";
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function learnArp(config: DeviceConfig, ip: string, mac: string): void {
  config.arpTable = normaliseArpTable(config.arpTable || []);
  const existing = config.arpTable.find((e) => e.ipv4Address === ip);
  if (existing) {
    existing.macAddress = mac;
  } else {
    config.arpTable.push({ ipv4Address: ip, macAddress: mac });
  }
}

// Learn a neighbour from the source of an IP packet the host is answering — but
// only a neighbour: an ARP cache maps on-link addresses. A routed packet arrives
// with the ROUTER's MAC as its source, so learning from it filed the remote
// host's address against the gateway's MAC (`arp -n` on a server listed every
// off-subnet client that way — review R70).
export function learnOnLinkArp(config: DeviceConfig | undefined, ip: string, mac: string): void {
  if (config?.ipv4Address && sameSubnet(config.ipv4Address, ip, prefixOf(config))) learnArp(config, ip, mac);
}

// Count an ARP-cache poison towards the attack report. A spoof is a gratuitous
// reply whose sender MAC is the attack origin's but whose sender IP is some
// other host's; an honest reply's sender MAC and IP belong to the same device,
// so this fires only on a spoof (review R48). Called at each ARP-reply learn
// site (host and router), so a forward or reverse poison is both tallied.
// A link-layer group address (broadcast or multicast): the I/G bit — the least
// significant bit of the first octet — is set.
export function isGroupMac(mac: string): boolean {
  const first = parseInt(mac.slice(0, 2), 16);
  return Number.isFinite(first) && (first & 1) === 1;
}

export function learnRouterArp(iface: RouterInterface, ip: string, mac: string): void {
  iface.arpTable = normaliseArpTable(iface.arpTable || []);
  const existing = iface.arpTable.find((e) => e.ipv4Address === ip);
  if (existing) {
    existing.macAddress = mac;
  } else {
    iface.arpTable.push({ ipv4Address: ip, macAddress: mac });
  }
}

// Files why an ARP frame was dropped under the address it was resolving (a
// request's target, a reply's sender), so the post-mortem of an unanswered ARP
// can quote the real cause. Non-ARP frames are not recorded; this runs only on
// the drop paths, never on a delivered frame. Called by the engine (a gate, a
// shut cable, power, loss) and by a handler that refuses a frame at its port.
export function noteArpDrop(frame: EthernetFrame, headedTo: Device | undefined, reason: string): void {
  const arp = frame.payload;
  if (arp.type !== "arp") return;
  const ip = arp.operation === "request" ? arp.targetIp : arp.senderIp;
  (state.simulation.arpDrops[ip] ||= []).push({ reason, atOwner: !!headedTo && ownsIp(headedTo, ip) });
}

// An ordinary host NIC is not a VLAN interface: it takes untagged frames only.
// A tagged one reaches a host when it sits on a trunk port, or is cabled to a
// router port that has only sub-interfaces — it is dropped here, with the
// reason, before anything is answered or learned from it (review D04: hosts
// used to answer tagged frames and tag their replies to match). True when the
// frame was dropped.
export function hostNicDropsTagged(device: Device, frame: EthernetFrame): boolean {
  if (frame.vlanTag == null) return false;
  logStep(device, "sim-drop", `Dropped ${frameLabel(frame)} — it is tagged VLAN ${frame.vlanTag}, and ${device.name}'s network card is not a VLAN interface (a host belongs on an access port, which removes the tag)`);
  noteArpDrop(frame, device, `it reached ${device.name} still tagged VLAN ${frame.vlanTag}, and a host's network card takes untagged frames only`);
  return true;
}

// A network card takes a frame addressed to its own address, to broadcast, or
// to a group address — and no other. Unicast for another address reaches a
// host when a switch floods it (it has not learnt that address), when a hub
// repeats it, or when the SENDER holds an out-of-date ARP entry: the frame
// then carries this host's IP inside an Ethernet address no card on the wire
// has. It is dropped here, before anything is answered or learnt from it.
//
// A host used to decide by the IP destination alone, so a neighbour with a
// stale entry — after `mac B …`, or loaded from a file — still got its ping
// answered, the trace showing delivery to the old address (review D08).
// Routers already check at ingress (processAtRouter).
//
// The drop is SAID only when the packet inside was for this host's IP: that is
// the case with a lesson in it (whose ARP entry is wrong). A frame merely
// flooded past a bystander was ignored silently before and still is. 802.11
// and 802.1X frames have their own addressing and are not judged here. True
// when the frame was dropped.
export function hostNicDropsForeign(device: Device, frame: EthernetFrame): boolean {
  const payload = frame.payload;
  if (payload.type !== "ipv4" && payload.type !== "arp") return false;
  const own = normaliseMacAddress(device.config?.macAddress || "");
  const dst = normaliseMacAddress(frame.dstMac);
  if (!isValidMac(own) || dst === own || isGroupMac(dst)) return false;
  const ip = device.config?.ipv4Address;
  const forOurIp = !!ip && (payload.type === "ipv4" ? payload.dstIp === ip : payload.targetIp === ip);
  if (forOurIp) {
    logStep(device, "sim-drop", `Dropped ${frameLabel(frame)} — it is addressed to ${dst}, not to this network card (${own}). The packet inside is for ${ip}, so the sender's ARP entry for ${ip} is out of date (clear it on the sender: ip neigh flush all)`);
    noteArpDrop(frame, device, `it reached ${device.name} addressed to ${dst}, and ${device.name}'s network card is ${own}`);
  }
  return true;
}

export function logStep(device: Device, kind: string, summary: string): void {
  const sim = state.simulation;
  const entry: SimLogEntry = {
    step: sim.stepIndex,
    deviceId: device.id,
    deviceName: device.name,
    action: summary,
    kind,
    summary: `[Step ${sim.stepIndex}] ${device.name}: ${summary}`
  };
  sim.log.push(entry);
}
