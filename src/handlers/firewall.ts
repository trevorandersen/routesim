/**
 * Netfilter: rule matching, connection tracking, REJECT responses, and the transparent firewall device (`processAtFirewall`).
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, Ipv4Payload, Device, FirewallRule, FirewallTarget, ConnState, Cidr, LinkedPort } from "../types";
import { state } from "../state";
import { linkedPortsFor } from "../devices";
import { normaliseMacTable } from "../normalise";
import { parseIpv4, cidrOf, cidrHas, icmpTypeName } from "../utils";
import { resetFor } from "../transport/tcp";
import { createIcmpDestUnreachable, icmpOriginalOf, createTcpSegment, BROADCAST_MAC, frameLabel } from "../frame";
import { transportTuple } from "../transport/wire";
import { logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

// ─── Firewall (transparent inline packet filter) ─────────────────────────────

// A rule's -s/-d pattern — an exact IP (matched as a /32) or a CIDR (e.g.
// "192.168.1.0/24") — parsed to integers; null when unparseable, which never
// matches. The length is read with parseInt, as iptables' own parser accepts.
function parseFirewallAddress(pattern: string): Cidr | null {
  const slash = pattern.indexOf("/");
  if (slash < 0) {
    const ip = parseIpv4(pattern);
    return ip === null ? null : cidrOf(ip, 32);
  }
  const net = parseIpv4(pattern.slice(0, slash));
  const bits = parseInt(pattern.slice(slash + 1), 10);
  if (net === null || !(bits >= 0 && bits <= 32)) return null;
  return cidrOf(net, bits);
}

// Rule patterns parsed once, keyed by the pattern text (so an edited rule can
// never read a stale parse, and nothing extra is stored on — or serialised
// with — the rule). A rule scan per frame is then integer compares. Bounded:
// dropped wholesale if a pathological ruleset ever fills it.
const firewallAddressCache = new Map<string, Cidr | null>();

function firewallAddress(pattern: string): Cidr | null {
  let parsed = firewallAddressCache.get(pattern);
  if (parsed === undefined) {
    parsed = parseFirewallAddress(pattern);
    if (firewallAddressCache.size >= 4096) firewallAddressCache.clear();
    firewallAddressCache.set(pattern, parsed);
  }
  return parsed;
}

// Does a parsed frame address (null = not a valid IPv4) fall in a rule pattern?
function addressMatches(addr: number | null, pattern: string): boolean {
  if (addr === null) return false;
  const cidr = firewallAddress(pattern);
  return cidr !== null && cidrHas(cidr, addr);
}

export function firewallRuleMatches(rule: FirewallRule, ipv4: Ipv4Payload, conn: ConnState = "new"): boolean {
  return ruleMatchesParsed(rule, ipv4, parseIpv4(ipv4.srcIp), parseIpv4(ipv4.dstIp), conn);
}

// firewallRuleMatches with the frame's addresses already parsed — evaluateFirewall
// parses them once per frame, not once per rule.
function ruleMatchesParsed(rule: FirewallRule, ipv4: Ipv4Payload, srcAddr: number | null, dstAddr: number | null, conn: ConnState): boolean {
  if (rule.protocol && rule.protocol !== "all") {
    const proto = ipv4.protocol === 1 ? "icmp" : ipv4.protocol === 6 ? "tcp" : ipv4.protocol === 17 ? "udp" : "other";
    if (rule.protocol !== proto) return false;
  }
  if (rule.dport != null) {
    if (transportTuple(ipv4)?.dstPort !== rule.dport) return false;
  }
  if (rule.icmpType) {
    if (ipv4.payload.type !== "icmp") return false;
    // "any" matches every ICMP type; otherwise compare canonical names (the
    // parser canonicalised numeric and named forms to the same space).
    if (rule.icmpType !== "any" && icmpTypeName(ipv4.payload.icmpType) !== rule.icmpType) return false;
  }
  if (rule.src && !addressMatches(srcAddr, rule.src)) return false;
  if (rule.dst && !addressMatches(dstAddr, rule.dst)) return false;
  // -m state --state / -m conntrack --ctstate: the frame's connection state must
  // be one the rule lists. "related" is assigned to ICMP errors (see
  // connectionState); "invalid" is still never assigned.
  if (rule.states && rule.states.length && !rule.states.includes(conn)) return false;
  return true;
}

// ─── Connection tracking (netfilter conntrack) ───────────────────────────────

// The proto + ports that key a flow. ICMP and OSPF carry no ports (0,0) — so an
// ICMP entry is keyed on the address pair alone, and a reverse-direction packet
// of an UNRELATED flow would read as "established". That is safe only because
// the conntrack table is reset at every run start; if it ever persists across
// runs, key ICMP on id/seq first.
function connTuple(ipv4: Ipv4Payload): { proto: string; sport: number; dport: number } {
  const ports = transportTuple(ipv4);
  if (ports) return { proto: ports.protocol, sport: ports.srcPort, dport: ports.dstPort };
  return { proto: ipv4.protocol === 1 ? "icmp" : "other", sport: 0, dport: 0 };
}

// Conntrack only runs when the device actually filters on connection state (a
// rule has `-m state`) — like real netfilter loading nf_conntrack on demand. A
// purely stateless ruleset pays nothing (no per-frame tracking).
export function firewallUsesConntrack(device: Device): boolean {
  return (device.config?.rules || []).some(r => r.states && r.states.length > 0);
}

// The connection state of a frame at `device`: "established" when it is the
// reply (or a later packet) of a flow we already tracked, else "new".
export function connectionState(device: Device, ipv4: Ipv4Payload): ConnState {
  const table = state.simulation.conntrack?.[device.id];
  if (!table) return "new";
  const { proto, sport, dport } = connTuple(ipv4);
  for (const e of table) {
    // Reply direction (the original went the other way) → established.
    if (e.proto === proto && e.srcIp === ipv4.dstIp && e.dstIp === ipv4.srcIp && e.srcPort === dport && e.dstPort === sport) return "established";
    // A later original-direction packet of a flow that already saw a reply.
    if (e.established && e.proto === proto && e.srcIp === ipv4.srcIp && e.dstIp === ipv4.dstIp && e.srcPort === sport && e.dstPort === dport) return "established";
  }
  // An ICMP error (Time-Exceeded / Dest-Unreachable) is sourced by an
  // intermediate router, so its own tuple is "new" — but netfilter classifies it
  // RELATED to the flow its quoted datagram belongs to. Match the embedded
  // original (the packet that triggered the error) against the tracked flows, so
  // a stateful default-drop + accept-ESTABLISHED,RELATED ruleset lets traceroute
  // hops and path-MTU/unreachable messages back in (review R20).
  const p = ipv4.payload;
  if (p.type === "icmp" && (p.icmpType === 11 || p.icmpType === 3) && p.original) {
    const o = p.original;
    for (const e of table) {
      // TCP and UDP flows key on the source port (= flowId); ICMP keys on the
      // address pair alone (srcPort 0), so only compare flowId when there is one.
      if (e.proto === o.proto && e.srcIp === o.srcIp && e.dstIp === o.dstIp && (e.srcPort === 0 || e.srcPort === o.flowId)) return "related";
    }
  }
  return "new";
}

// Record an accepted frame: mark a flow established when its reply arrives, else
// create the original entry (idempotent for repeated original packets).
export function trackConnection(device: Device, ipv4: Ipv4Payload): void {
  const sim = state.simulation;
  if (!sim.conntrack) sim.conntrack = {};
  const table = sim.conntrack[device.id] || (sim.conntrack[device.id] = []);
  const { proto, sport, dport } = connTuple(ipv4);
  const reply = table.find(e => e.proto === proto && e.srcIp === ipv4.dstIp && e.dstIp === ipv4.srcIp && e.srcPort === dport && e.dstPort === sport);
  if (reply) { reply.established = true; return; }
  if (table.some(e => e.proto === proto && e.srcIp === ipv4.srcIp && e.dstIp === ipv4.dstIp && e.srcPort === sport && e.dstPort === dport)) return;
  table.push({ proto, srcIp: ipv4.srcIp, dstIp: ipv4.dstIp, srcPort: sport, dstPort: dport, established: false });
}

// The frame a filtering device sends back when it REJECTs a packet: a TCP RST
// for TCP (so a scan/connect reads the port as closed/refused), else an ICMP
// destination-unreachable. `srcMac`/`icmpSrcIp` are the responder's identity
// (a router's ingress interface, or — on a transparent firewall — the target it
// stands in for); `by` names the device when it answers for itself. Sent back out the ingress link (toDeviceId = fromDeviceId).
export function rejectResponse(frame: EthernetFrame, ipv4: Ipv4Payload, srcMac: string, icmpSrcIp: string, vlanTag: number | null, fromDeviceId: string | null, by?: string): OutgoingFrame | null {
  if (!fromDeviceId) return null;
  const inner = ipv4.payload;
  if (inner.type === "tcp") {
    // The RST appears to come from the intended destination — "connection refused".
    const reset = resetFor(inner);
    if (!reset) return null;   // a reset is never answered with another
    const rst = createTcpSegment(srcMac, frame.srcMac, ipv4.dstIp, ipv4.srcIp, inner.dstPort, inner.srcPort, reset.flags, 64, vlanTag, { seq: reset.seq, ack: reset.ack, window: 0, ...(by ? { note: { by } } : {}) });
    return { frame: rst, toDeviceId: fromDeviceId };
  }
  const unreach = createIcmpDestUnreachable(srcMac, frame.srcMac, icmpSrcIp, ipv4.srcIp, 64, vlanTag, icmpOriginalOf(ipv4));
  return { frame: unreach, toDeviceId: fromDeviceId };
}

// First-match-wins over the chain's rules, else the chain's default policy.
export function evaluateFirewall(device: Device, ipv4: Ipv4Payload, chain = "forward", conn: ConnState = "new"): FirewallTarget {
  // First match wins, in rule order, within the chain. One pass, no filtered
  // copy, and the frame's addresses parsed once — this runs per filtered frame.
  const rules = device.config?.rules || [];
  const srcAddr = parseIpv4(ipv4.srcIp);
  const dstAddr = parseIpv4(ipv4.dstIp);
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if ((rule.chain || "forward") !== chain) continue;
    if (ruleMatchesParsed(rule, ipv4, srcAddr, dstAddr, conn)) return rule.target;
  }
  return (device.config?.policy || {})[chain] || "accept";
}

export function processAtFirewall(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];
  if (device.poweredOff) return outgoing;

  // Transparent bridge legs (every linked peer except the ingress one).
  // (linkedPortsFor can be sparse — null gaps — when explicit ports skip a slot.)
  const egressAll = linkedPortsFor(device.id)
    .filter((p): p is LinkedPort => p !== null)
    .map((p) => p.peer.id)
    .filter((id: string) => id !== fromDeviceId);

  // L2 MAC learning, like the switch (review R93): learn the source MAC on the
  // ingress leg — even for a frame the filter then drops, as a real bridge does.
  // Without it the firewall flooded every accepted frame out all legs, leaking
  // unicast and ARP replies the moment it had three or more legs (a hub).
  const cfg = device.config;
  if (fromDeviceId && frame.srcMac && frame.srcMac !== BROADCAST_MAC) {
    cfg.macTable = normaliseMacTable(cfg.macTable || []);
    const existing = cfg.macTable.find((e) => e.macAddress === frame.srcMac);
    if (existing) existing.port = fromDeviceId;
    else cfg.macTable.push({ macAddress: frame.srcMac, port: fromDeviceId, type: "DYNAMIC", vlan: "" });
  }

  // Filter IPv4 on the FORWARD chain; pass ARP and other control frames through.
  if (frame.payload.type === "ipv4") {
    const ipv4 = frame.payload as Ipv4Payload;
    const stateful = firewallUsesConntrack(device);
    const conn = stateful ? connectionState(device, ipv4) : "new";
    const tag = stateful ? `FORWARD, ${conn}` : "FORWARD";
    const verdict = evaluateFirewall(device, ipv4, "forward", conn);
    if (verdict !== "accept") {
      logStep(device, "sim-drop", `Firewall ${verdict.toUpperCase()} ${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} (${tag})`);
      // REJECT answers back (transparent: the firewall stands in for the target).
      if (verdict === "reject") {
        const resp = rejectResponse(frame, ipv4, frame.dstMac, ipv4.dstIp, frame.vlanTag, fromDeviceId);
        if (resp) outgoing.push(resp);
      }
      return outgoing;
    }
    if (stateful) trackConnection(device, ipv4);   // remember the accepted flow (for ESTABLISHED)
    logStep(device, "sim-forward", `Firewall ACCEPT ${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} (${tag})`);
  }

  // Forward a known unicast to just the learnt leg; flood a broadcast or an
  // unknown unicast. A learnt leg that is no longer cabled falls back to flood.
  let targets = egressAll;
  if (frame.dstMac && frame.dstMac !== BROADCAST_MAC) {
    const entry = (cfg.macTable || []).find((e) => e.macAddress === frame.dstMac);
    if (entry && egressAll.includes(entry.port)) targets = [entry.port];
  }
  targets.forEach((toDeviceId: string, i: number) => {
    outgoing.push({ frame: { ...frame, id: `${frame.id}-fw${i}` }, toDeviceId });
  });
  return outgoing;
}
