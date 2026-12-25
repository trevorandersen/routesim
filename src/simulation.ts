import type { ConnectionPlan, DnsQueryRecord, FollowOn, UdpSend, SimEvent, EthernetFrame, Device, NamedRouterIface, OspfRunState, RipRunState } from "./types";
import { state } from "./state";
import { getDevice, linkedPortsFor, linksFor, linkAuthorizedForData, linkDataBlockReason, linkName, linkPortName, dot1xLinkInfo, isPhysicalLink, switchPortCarries } from "./devices";
import { runStpConvergence, readTopology, topologyBefore } from "./stp";
import { duplicateBridges } from "./stp-network";
import { normalisePortVlans, normalisePortModes, normaliseTrunkAllowedVlans, memoPortVlans } from "./normalise";
import { isValidIpv4, sameSubnet, prefixOf, hostRoute, deriveMac, networkOf, prefixLengthOfCidr, ipv4ToInt, intToIpv4 } from "./utils";
import { createArpRequest, createArpReply, createIcmpEchoRequest, createDhcpDiscover, createDnsQuery, createDot11Frame, createDot1xFrame, BROADCAST_MAC } from "./frame";
import { simRandomInt, ephemeralPort, seedSimRng } from "./prng";
import { isHost, isDot1xSupplicant } from "./device-registry";
import { octets } from "./transport/wire";

export interface PingSetup {
  events: SimEvent[];
  pendingArp: Record<string, EthernetFrame[]>;
  // Present when the flow starts with a DNS resolution: the name being
  // resolved and the follow-on flow ("ping"/"tcp"/"http") the origin should
  // launch once the answer arrives (null = bare lookup, e.g. nslookup).
  dns?: { name: string; then: FollowOn | null; port: number | null; query?: DnsQueryRecord };
  // The requested path for an HTTP flow (mode "http").
  httpPath?: string;
  // The TCP connection to open as the run starts (openConnection,
  // handlers/tcp.ts, which makes its frames), and how to go about it.
  open?: { ip: string; port: number };
  plan?: ConnectionPlan;
  // The one datagram of a UDP run (mode "udp"): to `open.ip`, or to what `dns` resolves to.
  udp?: Pick<UdpSend, "srcPort" | "dstPort" | "data">;
  // The host is reaching its OWN address — as the destination, or (with `dns`)
  // as its nameserver: the builder has no frames to give, and that leg is
  // settled the moment the run starts (answerOwnAddress, handlers/host.ts). A
  // run like any other, so every caller grades it the same way: it used to be
  // a string, which every caller reads as a refusal (review D14).
  loopback?: string;
  // The state an animated OSPF exchange starts from (mode "ospf"): what each
  // router holds and who it already neighbours. Built by buildOspfEvents.
  ospfRun?: OspfRunState;
  // The same for an animated RIP exchange (mode "rip"). Built by buildRipEvents.
  ripRun?: RipRunState;
  // A spanning-tree run (mode "stp"): from cold, or the last change again.
  stp?: { replay: boolean };
}

// ─── Utilities kept from original simulation ─────────────────────────────────

// Does a managed switch's port carry the VLAN? The rule itself is
// switchPortCarries (devices.ts), shared with the forwarding decision; callers
// here have already established that the switch is managed.
const portCarries = switchPortCarries;

// The port of `sw` facing `peerId`, or null if no cable to that peer.
function portToward(sw: Device, peerId: string): string | null {
  const idx = linkedPortsFor(sw.id).findIndex((p) => p?.peer?.id === peerId);
  return idx < 0 ? null : `Ethernet${idx + 1}`;
}

export function l2Reachable(fromId: string, toId: string, vlanId: number | null): boolean {
  const queue = [fromId];
  const seen = new Set(queue);
  while (queue.length) {
    const id = queue.shift()!;
    if (id === toId) return true;
    const curr = getDevice(id);
    const leavingManaged = !!curr && curr.type === "switch" && !!curr.config?.managed && vlanId != null;
    for (const link of linksFor(id)) {
      if (!isPhysicalLink(link) || link.shutdown) continue; // a shut link breaks the path
      if (!linkAuthorizedForData(link)) continue;  // unauthenticated WiFi / unauthorized 802.1X port: no data
      const isFrom = link.from === id;
      const nextId = isFrom ? link.to : link.from;
      if (seen.has(nextId)) continue;
      // LEAVING a managed switch: its egress port toward the next hop must
      // carry the VLAN — this is what keeps two hosts on different access
      // VLANs of one switch apart. (The old check searched the switch's ports
      // for a peer equal to the switch ITSELF, so it never fired; the sim's
      // processAtSwitch still isolated them, but this pre-check said otherwise.)
      if (leavingManaged) {
        const egress = portToward(curr!, nextId);
        if (egress && !portCarries(curr!, egress, vlanId!)) continue;
      }
      const next = getDevice(nextId);
      if (!next || next.poweredOff) continue;
      if ((next.type === "router" || next.type === "internet") && nextId !== toId) continue;  // the internet cloud is an L3 boundary, not an L2 bridge
      // ENTERING a managed switch: its ingress port (toward where we came
      // from) must carry the VLAN.
      if (next.type === "switch" && next.config?.managed && vlanId != null) {
        const ingress = portToward(next, id);
        if (!ingress && id !== fromId) continue;
        if (ingress && !portCarries(next, ingress, vlanId)) continue;
      }
      seen.add(nextId);
      queue.push(nextId);
    }
  }
  return false;
}

// The VLAN a router interface's frames travel in on the segment its cable
// joins: its dot1q tag for a sub-interface; otherwise whatever the managed
// switch port it is plugged into puts untagged frames in (the access VLAN, or
// a trunk's native VLAN) — as processAtSwitch does on ingress. Null when the
// first device on the segment is not a managed switch (no VLAN in play yet).
function routerIfaceVlan(iface: NamedRouterIface, peer: Device, port: string | null): number | null {
  if (iface.config.vlanTag != null) return iface.config.vlanTag;
  if (peer.type !== "switch" || !peer.config?.managed || !port) return null;
  const mode = normalisePortModes(peer.config.portModes || {})[port] || "access";
  const vlans = mode === "trunk" ? peer.config.trunkNativeVlans : peer.config.portVlans;
  return normalisePortVlans(vlans || {})[port] || 1;
}

// Are two router interfaces on one L2 segment — would a frame multicast out of
// `a` (a RIP update) arrive on `b`? Both cables must carry data (not shut, not
// failing an auth or MACsec gate), both first devices must be powered on and
// bridge (a switch, hub or access point — not another router, which is the
// direct-cable case, nor the internet cloud), both ends must sit in the same
// VLAN, and l2Reachable must find a path between the two bridges for it.
export function routerIfacesShareSegment(a: NamedRouterIface, b: NamedRouterIface): boolean {
  if (!a.peer || !b.peer || !a.link || !b.link) return false;
  if (!linkAuthorizedForData(a.link) || !linkAuthorizedForData(b.link)) return false;
  for (const peer of [a.peer, b.peer]) {
    if (peer.poweredOff || peer.type === "router" || peer.type === "internet" || isHost(peer.type)) return false;
  }
  const portA = linkPortName(a.link, a.peer.id);
  const portB = linkPortName(b.link, b.peer.id);
  const vlanA = routerIfaceVlan(a, a.peer, portA);
  const vlanB = routerIfaceVlan(b, b.peer, portB);
  if (vlanA != null && vlanB != null && vlanA !== vlanB) return false;
  const vlan = vlanA ?? vlanB;
  if (vlan != null) {
    // The port each router plugs into must carry the VLAN (a trunk's allowed
    // list can exclude a sub-interface's tag).
    if (a.peer.type === "switch" && a.peer.config?.managed && portA && !portCarries(a.peer, portA, vlan)) return false;
    if (b.peer.type === "switch" && b.peer.config?.managed && portB && !portCarries(b.peer, portB, vlan)) return false;
  }
  return l2Reachable(a.peer.id, b.peer.id, vlan);
}

export function getVlanForDevice(deviceId: string): number {
  for (const link of linksFor(deviceId)) {
    if (!isPhysicalLink(link)) continue;
    const isFrom = link.from === deviceId;
    const switchId = isFrom ? link.to : link.from;
    const sw = getDevice(switchId);
    if (!sw || sw.type !== "switch" || !sw.config?.managed) continue;
    const ports = linkedPortsFor(sw.id);
    const portIdx = ports.findIndex((p) => p?.peer?.id === deviceId);
    if (portIdx === -1) continue;
    const portName = `Ethernet${portIdx + 1}`;
    const portVlans = memoPortVlans(sw.config.portVlans); // read-only; recomputed on edit
    return portVlans[portName] || 1;
  }
  return 1;
}

// A ping/name target is any host (the registry's host role).
export function findPingTarget(value: string): Device | undefined {
  const target = String(value || "").trim().toLowerCase();
  return state.devices.find(device =>
    isHost(device.type) && (
      String(device.config?.ipv4Address || "").toLowerCase() === target ||
      device.name.toLowerCase() === target
    )
  );
}

// How a target a learner typed becomes an address — ONE rule, asked by every
// builder and by the hint code (hints.ts), so the explanation of a failure
// starts from the destination the run actually used. An address is itself. With
// Instant DNS on, a host's NAME is its address, with no query. Anything else
// needs a real lookup through the source's nameserver ("dns") — or cannot be
// resolved at all ("none"). The hint code used to assume a lookup for every
// name: a ping by name that died at a router with no route was blamed on a
// nameserver the host never needed (review D15).
export type TargetResolution =
  | { via: "address"; ip: string }
  | { via: "instant"; ip: string; device: Device }
  | { via: "unaddressed"; device: Device }      // named instantly, but it has no address
  | { via: "dns" }
  | { via: "none" };

export function resolveTarget(source: Device, targetText: string): TargetResolution {
  const trimmed = String(targetText || "").trim();
  if (isValidIpv4(trimmed)) return { via: "address", ip: trimmed };
  const device = state.options?.instantDns !== false ? findPingTarget(trimmed) : undefined;   // default on
  if (device) return device.config?.ipv4Address ? { via: "instant", ip: device.config.ipv4Address, device } : { via: "unaddressed", device };
  return source.config?.dnsServerIp ? { via: "dns" } : { via: "none" };
}

// The DNS auto-zone: a device's hostname → its IPv4, so any DNS server resolves
// device names without a manually-added A-record. Hosts/servers only (they own a
// single IP). Used by the server's query handler (engine.ts) and the resolver.
export function hostnameToIp(name: string): string | null {
  const n = String(name || "").trim().toLowerCase();
  const d = state.devices.find(dev =>
    isHost(dev.type) && dev.name.toLowerCase() === n);
  return d?.config?.ipv4Address || null;
}

// ─── Build initial simulation events for a ping ──────────────────────────────

/**
 * Validates inputs and generates the initial SimEvent(s) for a ping.
 * Returns a string error message if validation fails, or a PingSetup object.
 */
// A powered-off machine sends nothing — said by every builder of host traffic
// before anything else is checked or built. The engine drops what ARRIVES at a
// powered-off device, and findFirstHop refuses a powered-off NEIGHBOUR, but the
// origin itself was never asked: `run ping A …` from a powered-off A put its
// ARP request (cold) or its Echo Request (warm) on the wire, the far host
// learnt A's address and answered, and only the frame coming back was dropped
// (review D16). The engine holds the same rule as an invariant
// (holdBackPoweredOffSenders in beginRun), so a builder that forgets this line
// still sends nothing — this is what gives the learner the plain refusal.
export function originRefusal(source: Device): string | null {
  return source.poweredOff ? `${source.name} is powered off — power it on before it can send anything.` : null;
}

export function buildPingEvents(source: Device, targetText: string, options: { ttl?: number } = {}): PingSetup | string {
  const off = originRefusal(source); if (off) return off;   // a powered-off machine sends nothing (review D16)
  seedSimRng();   // reseed the run's PRNG (clock by default; pinned via `seed <n>`)
  const ttl = options.ttl ?? 64;
  if (!source.config?.ipv4Address) return `${source.name}: eth0 has no IPv4 address.`;
  if (!source.config?.macAddress) return `${source.name}: eth0 has no MAC address.`;

  const srcIp = source.config.ipv4Address;
  const srcMac = source.config.macAddress;

  // Resolve the destination IP. The target may be a known device (matched by
  // name or IP) or a bare IP address that belongs to no device. In the latter
  // case we still emit a real ARP request and let it time out, rather than
  // "magically" reporting the host as unreachable before any frame is sent.
  const target = findPingTarget(targetText);
  const how = resolveTarget(source, targetText);
  // Instant DNS: a device name resolves straight to its IP, no query.
  if (how.via === "unaddressed") return `${how.device.name}: eth0 has no IPv4 address.`;
  // A real hostname: resolve via the configured nameserver first (UDP/53), then
  // ping the answer — the exchange is real frames, and the DNS auto-zone means
  // a device's own hostname resolves even without a manual A-record.
  if (how.via === "dns") return buildResolveEvents(source, targetText.trim(), "ping", null);
  if (how.via === "none") return `ping: cannot resolve ${targetText}`;
  const dstIp = how.ip;

  // Self-ping: the host answers itself, and nothing goes on the wire. A run
  // with no frames, not a string (review D14).
  if (dstIp === srcIp || (target && target.id === source.id)) {
    return { events: [], pendingArp: {}, loopback: srcIp };
  }

  const vlanTag = null;
  const pendingArp: Record<string, EthernetFrame[]> = {};

  // Find the first connected device to send the initial frame to
  const firstHop = findFirstHop(source);
  if ("blocked" in firstHop) return `ping: connect: Network is unreachable (${firstHop.blocked})`;

  // Direct, or by the default gateway — the one rule (hostRoute). Whether the
  // destination is actually reachable is then decided by the simulation: the
  // router forwards the packet or drops it ("No route"), and an address nobody
  // has makes the ARP time out. We deliberately do NOT pre-check reachability
  // here, so the ARP is always seen.
  const route = hostRoute(source.config, dstIp);
  if (route.via === "unreachable") return `ping: connect: Network is unreachable (${route.reason})`;
  const initialFrame = openingFrame(source, route.via === "local" ? dstIp : route.nextHop, pendingArp,
    dstMac => createIcmpEchoRequest(srcMac, dstMac, srcIp, dstIp, ttl, vlanTag));

  return {
    events: [{
      type: "frame_arrive" as const,
      frame: initialFrame,
      deviceId: firstHop.peerId,
      fromDeviceId: source.id,
      linkId: firstHop.linkId
    }],
    pendingArp
  };
}

// The frame that opens a flow toward `nextHop`: the real one when the host
// already knows that address's MAC, otherwise an ARP Request with the real one
// held back behind it (`pendingArp`, flushed when the reply arrives).
function openingFrame(source: Device, nextHop: string, pendingArp: Record<string, EthernetFrame[]>, make: (dstMac: string) => EthernetFrame): EthernetFrame {
  const cached = (source.config.arpTable || []).find((e) => e.ipv4Address === nextHop);
  if (cached) return make(cached.macAddress);
  pendingArp[`${source.id}:${nextHop}`] = [make("00:00:00:00:00:00")];
  return createArpRequest(source.config.macAddress || "", source.config.ipv4Address || "", nextHop, null);
}

/**
 * Validates a TCP connect (`nc <host> <port>`) and generates its initial
 * events: a SYN to the target (same subnet) or via the default gateway —
 * ARP-ing first when the next-hop MAC is unknown, exactly like ping. What can
 * be refused is refused here; the connection itself, its SYN included, is made
 * when the run starts (openConnection, handlers/tcp.ts).
 */
export function buildConnectEvents(source: Device, targetText: string, port: number, plan?: ConnectionPlan): PingSetup | string {
  const off = originRefusal(source); if (off) return off;   // a powered-off machine sends nothing (review D16)
  seedSimRng();   // reseed the run's PRNG (also covers buildHttpEvents, which delegates here)
  if (!source.config?.ipv4Address) return `${source.name}: eth0 has no IPv4 address.`;
  if (!source.config?.macAddress) return `${source.name}: eth0 has no MAC address.`;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return `nc: invalid port ${port}`;

  const srcIp = source.config.ipv4Address;
  const how = resolveTarget(source, targetText);   // the same rule as ping (and as the hints)
  if (how.via === "unaddressed") return `${how.device.name}: eth0 has no IPv4 address.`;
  if (how.via === "dns") {
    const lookup = buildResolveEvents(source, targetText.trim(), "tcp", port);
    return typeof lookup === "string" ? lookup : { ...lookup, plan };
  }
  if (how.via === "none") return `nc: cannot resolve ${targetText}`;
  const dstIp = how.ip;
  if (dstIp === srcIp) return { events: [], pendingArp: {}, loopback: srcIp, plan };   // its own address: no frames, as with ping

  const firstHop = findFirstHop(source);
  if ("blocked" in firstHop) return `nc: Network is unreachable (${firstHop.blocked})`;
  const route = hostRoute(source.config, dstIp);   // the same decision as ping
  if (route.via === "unreachable") return `nc: connect: Network is unreachable (${route.reason})`;
  return { events: [], pendingArp: {}, open: { ip: dstIp, port }, plan };
}

/** `echo text | nc <host> <port>`: connect, send the text, and close (mode "stream"). */
export function buildStreamEvents(source: Device, targetText: string, port: number, plan: ConnectionPlan): PingSetup | string {
  const setup = buildConnectEvents(source, targetText, port, plan);
  if (typeof setup !== "string" && setup.dns) setup.dns.then = "stream";
  return setup;
}

/** `nc <host> <port>`, to type into (mode "live"): a TCP connection, or with `-u` a port to send datagrams from. */
export function buildTalkEvents(source: Device, targetText: string, port: number, protocol: "tcp" | "udp", srcPort?: number): PingSetup | string {
  const setup = buildConnectEvents(source, targetText, port, { talk: protocol, srcPort });
  if (typeof setup === "string") return setup;
  if (protocol === "udp") setup.plan!.srcPort ??= ephemeralPort();
  if (setup.dns) setup.dns.then = "live";
  return setup;
}

/** Where an `nc` that joins a run already going would connect to, or why it cannot. Draws nothing from the run's stream. */
export function joinTarget(source: Device, targetText: string): { ip: string } | string {
  if (!source.config?.ipv4Address) return `${source.name}: eth0 has no IPv4 address.`;
  const how = resolveTarget(source, targetText);
  if (how.via === "unaddressed") return `${how.device.name}: eth0 has no IPv4 address.`;
  if (how.via === "dns") return `nc: ${targetText} would have to be looked up first, and a run looks up only the name it began with — give its address`;
  if (how.via === "none") return `nc: cannot resolve ${targetText}`;
  if (how.ip === source.config.ipv4Address) return { ip: how.ip };
  const hop = findFirstHop(source), route = hostRoute(source.config, how.ip);
  if ("blocked" in hop) return `nc: Network is unreachable (${hop.blocked})`;
  return route.via === "unreachable" ? `nc: connect: Network is unreachable (${route.reason})` : { ip: how.ip };
}

/** The most data one datagram carries here: a 1,500-byte packet less its IP and UDP headers. */
export const MAX_DATAGRAM = 1472;

/** `echo text | nc -u <host> <port>`: the text as one UDP datagram (mode "udp"). */
export function buildDatagramEvents(source: Device, targetText: string, port: number, text: string, srcPort?: number): PingSetup | string {
  const data = octets(text);
  if (data.length > MAX_DATAGRAM) return `nc: ${data.length} bytes do not fit in one datagram (at most ${MAX_DATAGRAM}) — UDP does not cut data into segments, and packets are not fragmented here`;
  // Everything a connection is refused for before it starts refuses this too.
  const setup = buildConnectEvents(source, targetText, port);
  if (typeof setup === "string") return setup;
  delete setup.plan;
  if (setup.dns) setup.dns.then = "udp";
  return { ...setup, udp: { srcPort: srcPort ?? ephemeralPort(), dstPort: port, data } };
}

/**
 * Builds the initial events for an HTTP request: the TCP three-way handshake to
 * the web port (default 80), after which the client's program sends the GET
 * (mode "http", services/tcp-apps.ts). Reuses buildConnectEvents for the
 * handshake/ARP/DNS plumbing and just tags the flow with the requested path.
 */
// Parse an HTTP target into host / port / path. Accepts a bare host/IP, a
// `host:port`, or a `http://host[:port][/path]` URL; `fallbackPath` (a separate
// path argument) is used only when the target carries no path of its own.
export function parseHttpTarget(text: string, fallbackPath = "/"): { host: string; port: number; path: string } {
  let s = String(text || "").trim().replace(/^https?:\/\//i, "");
  let path = fallbackPath || "/";
  const slash = s.indexOf("/");
  if (slash >= 0) { path = s.slice(slash); s = s.slice(0, slash); }
  let port = 80;
  const colon = s.indexOf(":");
  if (colon >= 0) {
    const p = Number(s.slice(colon + 1));
    // A present-but-invalid port is NaN (not silently 80) so the caller can reject it.
    port = (Number.isInteger(p) && p > 0 && p < 65536) ? p : NaN;
    s = s.slice(0, colon);
  }
  if (!path.startsWith("/")) path = "/" + path;
  return { host: s, port, path };
}

export function buildHttpEvents(source: Device, targetText: string, port = 80, path = "/", plan?: ConnectionPlan): PingSetup | string {
  const setup = buildConnectEvents(source, targetText, port, plan);
  if (typeof setup === "string") return setup;
  setup.httpPath = path || "/";
  if (setup.dns) setup.dns.then = "http"; // by-name: resolve, then run HTTP (not a bare connect)
  return setup;
}

/**
 * Builds the initial events for a DNS lookup: a UDP/53 query to the host's
 * configured nameserver (ARP-ing the next hop first when its MAC is unknown,
 * exactly like ping). `then` names the follow-on flow the origin launches when
 * the answer arrives — "ping"/"tcp" for ping/nc-by-name, null for a bare
 * lookup (nslookup). The engine handles the response (engine.ts).
 */
export function buildResolveEvents(source: Device, name: string, then: FollowOn | null = null, port: number | null = null): PingSetup | string {
  const off = originRefusal(source); if (off) return off;   // a powered-off machine sends nothing (review D16)
  seedSimRng();   // reseed the run's PRNG (the DNS transaction id draws from it)
  if (!source.config?.ipv4Address) return `${source.name}: eth0 has no IPv4 address.`;
  if (!source.config?.macAddress) return `${source.name}: eth0 has no MAC address.`;
  const dnsIp = source.config?.dnsServerIp;
  if (!dnsIp || !isValidIpv4(dnsIp)) return `;; no nameserver configured (/etc/resolv.conf)`;

  const srcIp = source.config.ipv4Address;
  const srcMac = source.config.macAddress;
  // Its own nameserver: the query never leaves the host, so no cable is needed
  // and there is nobody to ARP for. What follows the answer may still use the
  // wire — the engine sends that (beginRun).
  if (dnsIp === srcIp) return { events: [], pendingArp: {}, loopback: srcIp, dns: { name, then, port } };
  const firstHop = findFirstHop(source);
  if ("blocked" in firstHop) return `;; connection timed out; no servers could be reached (${firstHop.blocked})`;

  // Next hop toward the nameserver: on-subnet → the server itself, otherwise
  // the default gateway (the same decision a ping makes — hostRoute).
  const route = hostRoute(source.config, dnsIp);
  if (route.via === "unreachable") return `;; no route to nameserver ${dnsIp} (${route.reason})`;

  const pendingArp: Record<string, EthernetFrame[]> = {};
  const dnsId = simRandomInt(0x1000, 0x10000);   // seeded xid — reproducible when the seed is pinned
  const srcPort = ephemeralPort();   // the client socket the answer must come back to
  const initialFrame = openingFrame(source, route.via === "local" ? dnsIp : route.nextHop, pendingArp,
    dstMac => createDnsQuery(srcMac, dstMac, srcIp, dnsIp, name, dnsId, 64, null, srcPort));

  return {
    events: [{
      type: "frame_arrive" as const,
      frame: initialFrame,
      deviceId: firstHop.peerId,
      fromDeviceId: source.id,
      linkId: firstHop.linkId
    }],
    pendingArp,
    dns: { name, then, port, query: { serverIp: dnsIp, srcPort, id: dnsId, name } }
  };
}

export function buildDhcpEvents(source: Device): PingSetup | string {
  const off = originRefusal(source); if (off) return off;   // a powered-off machine sends nothing (review D16)
  seedSimRng();   // reseed the run's PRNG (the DHCP transaction id draws from it)
  if (!source.config?.macAddress) return `${source.name}: eth0 has no MAC address.`;
  const firstHop = findFirstHop(source);
  if ("blocked" in firstHop) return `dhcp: Network is unreachable (${firstHop.blocked})`;

  const srcMac = source.config.macAddress;
  const transactionId = `dhcp-${simRandomInt(0x1000, 0x100000).toString(16)}`; // seeded xid
  const discover = createDhcpDiscover(srcMac, transactionId);

  return {
    events: [{
      type: "frame_arrive" as const,
      frame: discover,
      deviceId: firstHop.peerId,
      fromDeviceId: source.id,
      linkId: firstHop.linkId
    }],
    pendingArp: {}
  };
}

// The access point a laptop is associated with (its wireless link peer), or null.
export function associatedAp(laptop: Device): { ap: Device; linkId: string } | null {
  for (const link of state.links) {
    if (!link.wireless || !isPhysicalLink(link) || link.shutdown) continue;
    if (link.from !== laptop.id && link.to !== laptop.id) continue;
    const ap = getDevice(link.from === laptop.id ? link.to : link.from);
    if (ap && ap.type === "access-point" && !ap.poweredOff) return { ap, linkId: link.id };
  }
  return null;
}

// Seed the 802.11 association handshake: a laptop probes the access point it is
// linked to. The reactive chain in the engine (handleDot11) plays out the rest.
export function buildAssociationEvents(laptop: Device): PingSetup | string {
  if (laptop.type !== "laptop") return `${laptop.name} is not a wireless client.`;
  const off = originRefusal(laptop); if (off) return off;   // a powered-off machine sends nothing (review D16)
  const srcMac = laptop.config?.macAddress;
  if (!srcMac) return `${laptop.name}: the WiFi NIC has no MAC address.`;
  const assoc = associatedAp(laptop);
  if (!assoc) return `${laptop.name} is not associated to an access point.`;
  const { ap, linkId } = assoc;
  // Probe with the laptop's own SSID — the network it is looking for — not the
  // AP's, so the AP can reject a probe for a different network (R15).
  const ssid = (laptop.config?.ssid || "").trim();
  if (!ssid) return `${laptop.name} has no SSID set — give it a network name first.`;
  const bssid = ap.config?.macAddress || deriveMac(ap.id);
  const probe = createDot11Frame(srcMac, bssid, "probe-req", ssid);
  return {
    events: [{ type: "frame_arrive" as const, frame: probe, deviceId: ap.id, fromDeviceId: laptop.id, linkId }],
    pendingArp: {}
  };
}

// Seed the 802.1X exchange: a supplicant host sends EAPOL-Start to its
// authenticator switch (the port it's on must be under 802.1X port control).
export function buildDot1xEvents(host: Device): PingSetup | string {
  if (!isDot1xSupplicant(host.type)) return `${host.name} is not a host (802.1X supplicant).`;
  const srcMac = host.config?.macAddress;
  if (!srcMac) return `${host.name}: eth0 has no MAC address.`;
  if (!host.config?.dot1x?.identity) return `${host.name} has no 802.1X identity — set one with "supplicant ${host.name} <identity> <password>".`;
  for (const link of linksFor(host.id)) {
    if (!isPhysicalLink(link) || link.shutdown) continue;
    const info = dot1xLinkInfo(link);
    if (info && info.peer.id === host.id) {
      const start = createDot1xFrame(srcMac, "01:80:C2:00:00:03", "eapol-start", host.config.dot1x.identity);
      return { events: [{ type: "frame_arrive" as const, frame: start, deviceId: info.sw.id, fromDeviceId: host.id, linkId: link.id }], pendingArp: {} };
    }
  }
  return `${host.name} is not on an 802.1X-controlled port (set one with "portauth <switch> <EthN> auto").`;
}

// A spanning-tree run (mode "stp"): from cold, every switch claiming to be the
// root, or (`replay`) the network's last change again, from the tree as it was.
// There are no opening frames to build: the bridges send their own once the run
// begins (stp-run.ts).
export function buildStpEvents(replay = false): PingSetup | string {
  runStpConvergence();
  const topology = readTopology();
  if (topology.bridges.size === 0) return "No managed switch is running spanning tree (enable STP on a managed switch).";
  const twins = duplicateBridges(topology);
  if (twins) {
    const [a, b] = twins.map(id => getDevice(id)?.name ?? "?");
    return `${a} and ${b} have the same bridge ID, so spanning tree cannot tell them apart. Give one another priority (stp ${b} priority <n>) or MAC address (mac ${b} <address>).`;
  }
  if (replay && !topologyBefore()) return "There is no change to replay yet: change a cable, a switch or a bridge priority, then try again.";
  if (topology.wires.size === 0 && !replay) return "No inter-switch links for spanning tree to advertise on (a single switch, or no loop to resolve).";
  return { events: [], pendingArp: {}, stp: { replay } };
}

// The source's first hop for an originated frame — or, when no cable can carry
// it, WHY, in the learner's words: "no link" only when there is no cable at
// all; otherwise the data gate's reason (shut, spanning-tree blocked, a WiFi
// password mismatch, an unauthorized 802.1X port, a failed MACsec link) or a
// powered-off peer. The builders put it in their "Network is unreachable (…)"
// error, so the troubleshooting lesson is in the message rather than hidden.
export type FirstHop = { peerId: string; linkId: string } | { blocked: string };
export function findFirstHop(source: Device): FirstHop {
  let blocked: string | null = null;
  for (const link of linksFor(source.id)) {
    if (!isPhysicalLink(link)) continue;   // a collapsed LAN hides the cable, it doesn't unplug it
    const reason = linkDataBlockReason(link);
    if (reason) { blocked ??= reason; continue; }
    const peer = getDevice(link.from === source.id ? link.to : link.from);
    if (!peer) continue;
    if (peer.poweredOff) { blocked ??= `${peer.name}, at the other end of ${linkName(link)}, is powered off`; continue; }
    return { peerId: peer.id, linkId: link.id };
  }
  return { blocked: blocked ?? "no link" };
}
