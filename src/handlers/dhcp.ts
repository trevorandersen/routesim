/**
 * DHCP address allocation for routers and servers, and the APIPA self-assignment a host falls back to.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { RouterInterface, Device } from "../types";
import { state } from "../state";
import { assignIpv4 } from "../devices";
import { normaliseDhcpLeases } from "../normalise";
import { prefixOf, isValidIpv4, ipv4ToInt, intToIpv4, normaliseMacAddress } from "../utils";
import { simRandomInt } from "../prng";
import { physicalAdjacency, broadcastDomain, endsBroadcastDomain } from "../topology";

// ── What a DHCP server must not lease ────────────────────────────────────────
// ONE answer for both servers (the dnsmasq server and a router's built-in one):
// every address already in use on the broadcast domain the server leases into.
//
//   • each host and server on it — their own address, static or leased, also
//     when a collapsed LAN or a workstation group hides them (the walk is over
//     real cables: topology.ts);
//   • each ROUTER INTERFACE facing it — an interface address is not a device's
//     own address, so a scan of devices misses it;
//   • the server's own address(es).
//
// `asking` is the client the offer is for: the address IT holds is not counted
// against it (a renewing client keeps its address — review R69). That is the
// only exception, and it is per device, not per address: if someone else now
// holds the same address, it is in use.
//
// The two servers used to enumerate this separately and each missed something:
// the dnsmasq server offered the very gateway it hands out; a router offered an
// address another router's interface on the same switch already had (review
// D07). Both also looked at EVERY device in the file, so an unconnected network
// reusing the range ate addresses from this one's pool; the domain is now the
// segment as cabled, VLANs and shut cables notwithstanding (the conservative
// reading — a shut cable comes back).
//
// `entry`: a device on the domain — the server itself when it is a host, or for
// a router's interface the device at the other end of that interface's cable.
export function addressesInUse(server: Device, entry: string | undefined, asking?: Device): Set<string> {
  const used = new Set<string>();
  const add = (ip: string | undefined) => { if (ip && isValidIpv4(ip)) used.add(ip); };
  add(server.config?.ipv4Address);
  for (const iface of server.config?.interfaces || []) add(iface.ipv4Address);
  if (!entry) return used;
  const byId = new Map(state.devices.map(d => [d.id, d]));
  const domain = broadcastDomain(entry, byId, physicalAdjacency(state.links));
  for (const id of domain) {
    const device = byId.get(id);
    if (!device || device === server) continue;
    if (device !== asking) add(device.config?.ipv4Address);
    if (device.type !== "router") continue;
    // A router at the edge of the domain: only the interfaces that face it —
    // cabled to a host or bridge on it, or (two routers cabled directly) to the
    // server on the very interface being served.
    for (const iface of device.config?.interfaces || []) {
      if (!iface.peerId) continue;
      const facesDomain = domain.has(iface.peerId) && !endsBroadcastDomain(byId.get(iface.peerId));
      const facesServer = device.id === entry && iface.peerId === server.id;
      if (facesDomain || facesServer) add(iface.ipv4Address);
    }
  }
  return used;
}

// Allocate the next free address in [dhcp-range start, end], skipping every
// address in use on the server's segment (addressesInUse), the gateway the
// server hands out, and other clients' leases.
export function allocateServerDhcpIp(device: Device, clientMac?: string): string | null {
  const config = device.config;
  const start = ipv4ToInt(config.dhcpRangeStart!);
  const end = ipv4ToInt(config.dhcpRangeEnd!);
  if (end < start) return null;
  const leases = normaliseDhcpLeases(config.dhcpLeases || []);
  const mine = dhcpClientsOwn(clientMac, leases);
  const used = addressesInUse(device, device.id, mine.device);
  // The router option is an address the server tells every client to send its
  // off-link traffic to: leasing it to a client gives the gateway's address to
  // a second machine (review D07). Reserved whether or not anything holds it yet.
  if (config.dhcpRouterIp && isValidIpv4(config.dhcpRouterIp)) used.add(config.dhcpRouterIp);
  for (const lease of leases) if (lease !== mine.lease) used.add(lease.ipv4Address);
  // A client asking again is offered the address it is bound to, as dnsmasq does.
  if (mine.lease && isValidIpv4(mine.lease.ipv4Address) && !used.has(mine.lease.ipv4Address)) {
    const bound = ipv4ToInt(mine.lease.ipv4Address);
    if (bound >= start && bound <= end) return mine.lease.ipv4Address;
  }
  for (let i = start; i <= end; i++) {
    const candidate = intToIpv4(i);
    if (!used.has(candidate)) return candidate;
  }
  return null;
}

export function generateApipaAddress(self?: Device): string {
  // Seeded (not Math.random) — an APIPA address is config-visible, so a pinned
  // seed reproduces the same link-local fallback. A candidate another device
  // already holds is skipped: the stand-in for the ARP probe a real host sends
  // before claiming a link-local address (RFC 3927 §2.2.1). Without it a pinned
  // seed would hand every host the same first draw.
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = `169.254.${simRandomInt(1, 255)}.${simRandomInt(1, 255)}`;
    if (!state.devices.some(d => d !== self && d.config?.ipv4Address === candidate)) return candidate;
  }
  return `169.254.${simRandomInt(1, 255)}.${simRandomInt(1, 255)}`;
}

// Self-assign a link-local 169.254.0.0/16 address (no DHCP, no gateway). Used
// both as the DHCP-failure fallback and as the direct boot path when auto-DHCP
// is off but APIPA is on. Returns the assigned address.
export function assignApipa(device: Device): string {
  const apipaIp = generateApipaAddress(device);
  if (device.config) {
    assignIpv4(device.config, apipaIp);
    device.config.ipSource = "apipa";
    device.config.prefixLength = 16;
    device.config.gatewayIpv4Address = "";
  }
  return apipaIp;
}

// What a DHCP server must not count against the client that is asking: its own
// binding, and the address it currently holds. Both servers used to treat the
// requester's own lease (and its own current address) as taken, so a client
// that asked again was offered the NEXT address — a renewing host alternated
// between two (review R69).
function dhcpClientsOwn<L extends { macAddress: string; ipv4Address: string }>(clientMac: string | undefined, leases: L[]): { lease: L | undefined; device: Device | undefined } {
  if (!clientMac) return { lease: undefined, device: undefined };
  const mac = normaliseMacAddress(clientMac);
  return {
    lease: leases.find(l => normaliseMacAddress(l.macAddress) === mac),
    device: state.devices.find(d => !!d.config?.macAddress && normaliseMacAddress(d.config.macAddress) === mac),
  };
}

export function allocateDhcpIp(iface: RouterInterface, router: Device, clientMac?: string): string | null {
  if (!iface.ipv4Address || !isValidIpv4(iface.ipv4Address)) return null;
  const ifPrefix = prefixOf(iface);
  // The pool is the interface's USABLE range — network+1 … broadcast−1 for the
  // real prefix — starting at the conventional .100 when the network is a /24
  // or larger, else at the first usable address. It used to be the textual /24
  // slice (.100–.254) whatever the prefix, so a /25 interface at .129 leased
  // .100 from the OTHER half and told the client it was on-subnet with a
  // gateway it could never reach.
  const net = ifPrefix <= 0 ? 0 : (ipv4ToInt(iface.ipv4Address) & (0xffffffff << (32 - ifPrefix))) >>> 0;   // network base for the real prefix
  const size = 2 ** (32 - ifPrefix);
  const first = net + 1, last = net + size - 2;          // exclude network + broadcast
  if (last < first) return null;                         // /31, /32: nothing to lease
  const start = size >= 256 ? net + 100 : first;

  // Existing DHCP leases on this interface — bar the asking client's own
  const leases = normaliseDhcpLeases(iface.dhcpLeases || []);
  const mine = dhcpClientsOwn(clientMac, leases);
  // Every address in use on the segment this interface is cabled to — the
  // router's own interfaces, the hosts on the segment and the interfaces of
  // OTHER routers on it (addressesInUse; review D07) — bar the address the
  // asking client holds itself.
  const usedIps = addressesInUse(router, iface.peerId ?? undefined, mine.device);
  for (const lease of leases) {
    if (lease !== mine.lease) usedIps.add(lease.ipv4Address);
  }
  // A client asking again is offered the address it is bound to.
  if (mine.lease && isValidIpv4(mine.lease.ipv4Address) && !usedIps.has(mine.lease.ipv4Address)) {
    const bound = ipv4ToInt(mine.lease.ipv4Address);
    if (bound >= first && bound <= last) return mine.lease.ipv4Address;
  }
  const scan = (from: number, to: number): string | null => {
    for (let v = from; v <= to; v++) { const c = intToIpv4(v); if (!usedIps.has(c)) return c; }
    return null;
  };
  // Prefer the conventional upper pool; fall back to the low addresses before
  // reporting exhaustion (the offer is refused only when nothing usable is left).
  return scan(start, last) ?? (start > first ? scan(first, start - 1) : null);
}
