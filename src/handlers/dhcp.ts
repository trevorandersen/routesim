/**
 * DHCP address allocation for routers and servers, and the APIPA self-assignment a host falls back to.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { RouterInterface, Device } from "../types";
import { state } from "../state";
import { normaliseDhcpLeases } from "../normalise";
import { sameSubnet, prefixOf, isValidIpv4, ipv4ToInt, intToIpv4, normaliseMacAddress } from "../utils";
import { simRandomInt } from "../prng";

// Allocate the next free address in [dhcp-range start, end], skipping the
// server's own address, existing leases, and any device's static IP.
export function allocateServerDhcpIp(device: Device, clientMac?: string): string | null {
  const config = device.config;
  const start = ipv4ToInt(config.dhcpRangeStart!);
  const end = ipv4ToInt(config.dhcpRangeEnd!);
  if (end < start) return null;
  const used = new Set<string>();
  if (config.ipv4Address) used.add(config.ipv4Address);
  const leases = normaliseDhcpLeases(config.dhcpLeases || []);
  const mine = dhcpClientsOwn(clientMac, leases);
  for (const lease of leases) if (lease !== mine.lease) used.add(lease.ipv4Address);
  for (const d of state.devices) {   // a host collapsed into a LAN still holds its address
    const ip = d.config?.ipv4Address;
    if (ip && isValidIpv4(ip) && d !== mine.device) used.add(ip);
  }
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
    device.config.ipv4Address = apipaIp;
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

  const usedIps = new Set<string>();
  // Router interface IPs in this subnet
  for (const ri of (router.config?.interfaces || [])) {
    if (ri.ipv4Address && sameSubnet(ri.ipv4Address, iface.ipv4Address, ifPrefix)) {
      usedIps.add(ri.ipv4Address);
    }
  }
  // Existing DHCP leases on this interface — bar the asking client's own
  const leases = normaliseDhcpLeases(iface.dhcpLeases || []);
  const mine = dhcpClientsOwn(clientMac, leases);
  for (const lease of leases) {
    if (lease !== mine.lease) usedIps.add(lease.ipv4Address);
  }
  // Static IPs of all devices in this subnet (a host collapsed into a LAN
  // still holds its address) — bar the address the asking client holds itself
  for (const d of state.devices) {
    const ip = d.config?.ipv4Address;
    if (ip && isValidIpv4(ip) && d !== mine.device && sameSubnet(ip, iface.ipv4Address, ifPrefix)) {
      usedIps.add(ip);
    }
  }

  usedIps.add(iface.ipv4Address);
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
