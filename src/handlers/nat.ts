/**
 * Router NAT: PAT on the way out, the restore on the way back, and static port-forwarding (DNAT).
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { Ipv4Payload, NatEntry, NatEvent, RouterInterface, Device } from "../types";
import { state, sync } from "../state";
import { ensureConfig } from "../normalise";

// ─── NAT / PAT (overload on the outside interface address) ───────────────────

function natTable(device: Device): NatEntry[] {
  ensureConfig(device);
  if (!Array.isArray(device.config.natTranslations)) device.config.natTranslations = [];
  return device.config.natTranslations;
}

// Allocate a free PAT identifier (TCP source port / ICMP flow id).
function allocNatId(translations: NatEntry[]): number {
  let p = 20000 + translations.length;
  while (translations.some(t => t.outsidePort === p)) p++;
  return p;
}

// Mark the sim step a frame created or used this translation, so the inspector
// can flash it (issue #2). When the router's config panel is open, refresh it
// live so the entry pulses as the frame crosses — the NAT half of the callouts.
// And record the fact for the run (sim.natEvents): the table keeps entries from
// earlier runs, so it cannot say what THIS run's traffic went through.
function touchNat(device: Device, entry: NatEntry, kind: NatEvent["kind"]): void {
  state.simulation.natEvents.push({ routerId: device.id, kind, protocol: entry.protocol, insideIp: entry.insideIp, insidePort: entry.insidePort, outsideIp: entry.outsideIp, outsidePort: entry.outsidePort, destIp: entry.destIp });
  entry.lastStep = state.simulation.stepIndex;
  if (state.configuringId === device.id) sync().syncPanel();
}

// Source-translate an inside→outside flow onto the egress interface address.
// Returns the rewritten payload, or null when the packet isn't translatable
// (only ICMP echo requests and TCP segments carry a flow identifier we model).
export function natTranslateOutbound(device: Device, ipv4: Ipv4Payload, egressIface: RouterInterface): Ipv4Payload | null {
  const translations = natTable(device);
  const outsideIp = egressIface.ipv4Address;
  if (ipv4.payload.type === "icmp" && ipv4.payload.icmpType === 8) {
    const icmp = ipv4.payload;
    let entry = translations.find(t => t.protocol === "icmp" && t.insideIp === ipv4.srcIp && t.insidePort === icmp.sequence && t.destIp === ipv4.dstIp);
    if (!entry) {
      entry = { protocol: "icmp", insideIp: ipv4.srcIp, insidePort: icmp.sequence, outsideIp, outsidePort: allocNatId(translations), destIp: ipv4.dstIp };
      translations.push(entry);
    }
    touchNat(device, entry, "translated");
    return { ...ipv4, srcIp: outsideIp, payload: { ...icmp, sequence: entry.outsidePort } };
  }
  if (ipv4.payload.type === "tcp") {
    const tcp = ipv4.payload;
    let entry = translations.find(t => t.protocol === "tcp" && t.insideIp === ipv4.srcIp && t.insidePort === tcp.srcPort && t.destIp === ipv4.dstIp && t.destPort === tcp.dstPort);
    if (!entry) {
      entry = { protocol: "tcp", insideIp: ipv4.srcIp, insidePort: tcp.srcPort, outsideIp, outsidePort: allocNatId(translations), destIp: ipv4.dstIp, destPort: tcp.dstPort };
      translations.push(entry);
    }
    touchNat(device, entry, "translated");
    return { ...ipv4, srcIp: outsideIp, payload: { ...tcp, srcPort: entry.outsidePort } };
  }
  if (ipv4.payload.type === "dns" && ipv4.payload.op === "query") {
    // UDP/53: the DNS transaction id is the flow identifier.
    const dns = ipv4.payload;
    let entry = translations.find(t => t.protocol === "udp" && t.insideIp === ipv4.srcIp && t.insidePort === dns.id && t.destIp === ipv4.dstIp);
    if (!entry) {
      entry = { protocol: "udp", insideIp: ipv4.srcIp, insidePort: dns.id, outsideIp, outsidePort: allocNatId(translations), destIp: ipv4.dstIp };
      translations.push(entry);
    }
    touchNat(device, entry, "translated");
    return { ...ipv4, srcIp: outsideIp, payload: { ...dns, id: entry.outsidePort } };
  }
  return null;
}

// Restore the inside endpoint for return traffic addressed to an outside
// interface IP. Returns null when no translation matches (the packet is then
// genuinely for the router itself — INPUT chain + self handling apply).
export function natRestoreInbound(device: Device, ipv4: Ipv4Payload, ifaces: RouterInterface[]): Ipv4Payload | null {
  const outsideIface = ifaces.find((i) => i.natRole === "outside" && i.ipv4Address === ipv4.dstIp);
  if (!outsideIface) return null;
  const translations: NatEntry[] = device.config?.natTranslations || [];
  if (ipv4.payload.type === "icmp" && ipv4.payload.icmpType === 0) {
    const icmp = ipv4.payload;
    const entry = translations.find(t => t.protocol === "icmp" && t.outsidePort === icmp.sequence && t.destIp === ipv4.srcIp);
    if (entry) { touchNat(device, entry, "restored"); return { ...ipv4, dstIp: entry.insideIp, payload: { ...icmp, sequence: entry.insidePort } }; }
  }
  if (ipv4.payload.type === "icmp" && (ipv4.payload.icmpType === 11 || ipv4.payload.icmpType === 3) && ipv4.payload.original) {
    // An ICMP error from beyond the NAT (Time-Exceeded / Dest-Unreachable): the
    // sender is an intermediate router, not the flow's destination, so the
    // translation is matched on the error's EMBEDDED original datagram — the
    // translated flow id + the flow's real destination — like a real NAT parsing
    // the quoted header. This is what lets traceroute work from behind NAT.
    const icmp = ipv4.payload;
    const o = icmp.original!;
    const entry = translations.find(t => t.protocol === o.proto && t.outsidePort === o.flowId && t.destIp === o.dstIp);
    if (entry) {
      touchNat(device, entry, "restored");
      // Rewrite the embedded original too (real NAT does), so the inside host
      // sees its own address/flow id quoted back.
      return { ...ipv4, dstIp: entry.insideIp, payload: { ...icmp, original: { ...o, srcIp: entry.insideIp, flowId: entry.insidePort } } };
    }
  }
  if (ipv4.payload.type === "tcp") {
    const tcp = ipv4.payload;
    // Address-AND-port-dependent filtering (RFC 5382): the return must come from
    // the exact remote endpoint the flow went to — its IP (destIp) and its port
    // (destPort === the inbound packet's source port). So an unsolicited SYN to
    // the PAT port from the same host but a different port is NOT restored (R72).
    const entry = translations.find(t => t.protocol === "tcp" && t.outsidePort === tcp.dstPort && t.destIp === ipv4.srcIp && (t.destPort == null || t.destPort === tcp.srcPort));
    if (entry) { touchNat(device, entry, "restored"); return { ...ipv4, dstIp: entry.insideIp, payload: { ...tcp, dstPort: entry.insidePort } }; }
  }
  if (ipv4.payload.type === "dns" && ipv4.payload.op === "response") {
    const dns = ipv4.payload;
    const entry = translations.find(t => t.protocol === "udp" && t.outsidePort === dns.id && t.destIp === ipv4.srcIp);
    if (entry) { touchNat(device, entry, "restored"); return { ...ipv4, dstIp: entry.insideIp, payload: { ...dns, id: entry.insidePort } }; }
  }
  return null;
}

// Static destination-NAT (port-forward): a TCP segment to a published
// outside IP:port is redirected to the inside server. The mirror of the PAT
// return path — this is the *inbound* leg of a new, outside-initiated flow. The
// outside client of the connection is recorded as a session so the reply leg is
// matched precisely (a static rule alone would catch unrelated traffic the inside
// server happens to source from the same port).
export function dnatInbound(device: Device, ipv4: Ipv4Payload): Ipv4Payload | null {
  if (ipv4.payload.type !== "tcp") return null;
  const tcp = ipv4.payload;
  const rule = (device.config?.portForwards || []).find(r =>
    r.proto === "tcp" && r.outsideIp === ipv4.dstIp && r.outsidePort === tcp.dstPort);
  if (!rule) return null;
  const sim = state.simulation;
  if (!sim.dnatSessions) sim.dnatSessions = {};
  const sessions = sim.dnatSessions[device.id] || (sim.dnatSessions[device.id] = []);
  const known = sessions.some(s => s.clientIp === ipv4.srcIp && s.clientPort === tcp.srcPort && s.insideIp === rule.insideIp && s.insidePort === rule.insidePort);
  if (!known) sessions.push({ clientIp: ipv4.srcIp, clientPort: tcp.srcPort, insideIp: rule.insideIp, insidePort: rule.insidePort, outsideIp: rule.outsideIp, outsidePort: rule.outsidePort });
  return { ...ipv4, dstIp: rule.insideIp, payload: { ...tcp, dstPort: rule.insidePort } };
}

// The return leg of a port-forward: a reply from the inside server's published
// port, addressed to a client of a recorded session, is source-translated back
// to the outside IP:port that client connected to. Matching on the session (the
// client endpoint too, not just the inside port) means an unrelated flow the
// inside server sources from the same port is left untouched.
export function dnatReturn(device: Device, ipv4: Ipv4Payload): Ipv4Payload | null {
  if (ipv4.payload.type !== "tcp") return null;
  const tcp = ipv4.payload;
  const sessions = state.simulation.dnatSessions?.[device.id] || [];
  const session = sessions.find(s =>
    s.insideIp === ipv4.srcIp && s.insidePort === tcp.srcPort && s.clientIp === ipv4.dstIp && s.clientPort === tcp.dstPort);
  if (!session) return null;
  return { ...ipv4, srcIp: session.outsideIp, payload: { ...tcp, srcPort: session.outsidePort } };
}
