import type {
  PortMode, ArpEntry, DhcpLease, MacTableEntry, Vlan, RouterInterface,
  RipConfig, OspfConfig, StaticRoute, DeviceConfig, DeviceType, Device, Link, FirewallRule, DnsRecord, NatEntry
} from "./types";
import { parseCidr, cidrText, normaliseMacAddress, isValidMac, isValidIpv4, clampPortCount, clampApPortCount, clampRouterPortCount, clampPrefixLength, normaliseVlanId, normaliseSsid, normaliseWifiPassword, normalisePortNumber, clampFirewallPortCount, defaultBridgeMac } from "./utils";
import { DEVICE_SPECS, DEVICE_TYPES, DEFAULT_SSID, defaultConfigFor, defaultPortCount, GROUP_MAX_SIZE, isContainer } from "./device-registry";

// Each element is coerced to an object before use: imported JSON may carry a
// null / primitive in a table array, and dereferencing it raw threw a TypeError
// that aborted the whole import (and poisoned the scenario registry).
function asObject(raw: unknown): any {
  return raw && typeof raw === "object" ? raw : {};
}

export function normaliseArpTable(entries: unknown): ArpEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.map(raw => {
    const entry = asObject(raw);
    return {
      ipv4Address: String(entry.ipv4Address || entry.ip || "").trim(),
      macAddress: normaliseMacAddress(entry.macAddress || entry.mac || "")
    };
  }).filter(entry => entry.ipv4Address || entry.macAddress);
}

export function normaliseDhcpLeases(entries: unknown): DhcpLease[] {
  if (!Array.isArray(entries)) return [];
  return entries.map(raw => {
    const entry = asObject(raw);
    return {
      macAddress: normaliseMacAddress(entry.macAddress || entry.mac || ""),
      ipv4Address: String(entry.ipv4Address || entry.ip || "").trim()
    };
  }).filter(entry => entry.macAddress && entry.ipv4Address);
}

export function normaliseMacTable(entries: unknown): MacTableEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.map(raw => {
    const entry = asObject(raw);
    const vlan = entry.vlan == null ? "" : String(entry.vlan).trim();
    const macAddress = normaliseMacAddress(entry.macAddress || entry.mac || "");
    const port = String(entry.port || "").trim();
    const hasEntryData = Boolean(vlan || macAddress || port || entry.type);
    const type = hasEntryData ? String(entry.type || "DYNAMIC").trim().toUpperCase() : "";
    return { vlan, macAddress, type, port };
  }).filter(entry => entry.vlan || entry.macAddress || entry.type || entry.port);
}

export function normaliseVlans(entries: unknown): Vlan[] {
  const source = Array.isArray(entries) ? entries : [];
  const seen = new Set<number>();
  const vlans: Vlan[] = [{ id: 1, name: "default" }];
  source.forEach(entry => {
    const id = normaliseVlanId(entry && typeof entry === "object" ? entry.id : entry);
    if (!id || seen.has(id) || id === 1) return;
    seen.add(id);
    vlans.push({ id, name: String(entry.name || `Vlan${id}`).trim() });
  });
  return vlans.sort((a, b) => a.id - b.id);
}

export function normalisePortVlans(portVlans: unknown): Record<string, number> {
  if (!portVlans || typeof portVlans !== "object") return {};
  return Object.fromEntries(Object.entries(portVlans)
    .map(([port, vlan]) => [String(port).trim(), normaliseVlanId(vlan)])
    .filter(([port, vlan]) => port && vlan && vlan !== 1)) as Record<string, number>;
}

export function normalisePortModes(portModes: unknown): Record<string, PortMode> {
  if (!portModes || typeof portModes !== "object") return {};
  const valid = new Set<string>(["access", "trunk"]);
  return Object.fromEntries(
    Object.entries(portModes)
      .map(([port, mode]) => [String(port).trim(), valid.has(String(mode)) ? String(mode) as PortMode : "access" as PortMode])
      .filter(([port]) => port)
  ) as Record<string, PortMode>;
}

// ── Memoised, READ-ONLY variants for hot paths (the render loop and the sim
// re-normalise a switch's port maps every frame, though they only change on an
// edit). Keyed on the stored config object's identity: mutators always REPLACE
// device.config.portModes/portVlans (never mutate it in place), so any edit is a
// cache miss and recomputes. Callers MUST treat the result as read-only — the
// mutators keep using the fresh-copy normalisePortModes/normalisePortVlans.
const EMPTY_MODES: Record<string, PortMode> = {};
const EMPTY_VLANS: Record<string, number> = {};
const _portModesMemo = new WeakMap<object, Record<string, PortMode>>();
const _portVlansMemo = new WeakMap<object, Record<string, number>>();

export function memoPortModes(stored: unknown): Record<string, PortMode> {
  if (!stored || typeof stored !== "object") return EMPTY_MODES;
  let hit = _portModesMemo.get(stored as object);
  if (!hit) { hit = normalisePortModes(stored); _portModesMemo.set(stored as object, hit); }
  return hit;
}

export function memoPortVlans(stored: unknown): Record<string, number> {
  if (!stored || typeof stored !== "object") return EMPTY_VLANS;
  let hit = _portVlansMemo.get(stored as object);
  if (!hit) { hit = normalisePortVlans(stored); _portVlansMemo.set(stored as object, hit); }
  return hit;
}

export function normaliseTrunkAllowedVlans(allowed: unknown): Record<string, number[]> {
  if (!allowed || typeof allowed !== "object") return {};
  return Object.fromEntries(
    Object.entries(allowed)
      .map(([port, vlans]) => [
        String(port).trim(),
        (Array.isArray(vlans) ? vlans : []).map(normaliseVlanId).filter((v): v is number => v != null)
      ])
      .filter(([port, vlans]) => port && (vlans as number[]).length)
  );
}

export function normaliseRouterInterfaces(entries: unknown, routerId?: string): RouterInterface[] {
  if (!Array.isArray(entries)) return [];
  // The MACs the entries already carry are kept; an entry without one gets a
  // generated MAC that none of them — and no earlier generated one — uses. The
  // ordinal used to be the entry's array index, alone: once a reload had
  // compacted the array (empty entries are dropped below), a new interface's
  // index could repeat the ordinal a kept interface was created with, and one
  // router presented the same MAC on two interfaces — one stored upper-case,
  // the other generated lower-case, so they did not even look alike.
  const taken = new Set<string>();
  for (const raw of entries) {
    const supplied = normaliseMacAddress(asObject(raw).macAddress || "");
    if (isValidMac(supplied)) taken.add(supplied);
  }
  return entries.map((raw, index) => {
    const entry = asObject(raw);
    // Normalise a supplied MAC (upper-case, ":"-separated) and fall back to the
    // deterministic one if it's missing or malformed — matching how host MACs are
    // handled, rather than storing whatever the import provided verbatim.
    const suppliedMac = normaliseMacAddress(entry.macAddress || "");
    const macAddress = isValidMac(suppliedMac) ? suppliedMac : freeRouterIfaceMac(routerId || "", index, taken);
    return {
      peerId: String(entry.peerId || entry.peer || entry.linkedDeviceId || "").trim(),
      type: (entry.type === "serial" ? "serial" : "ethernet") as "serial" | "ethernet",
      name: String(entry.name || "").trim(),
      ipv4Address: String(entry.ipv4Address || entry.ip || "").trim(),
      ...(entry.prefixLength != null ? { prefixLength: clampPrefixLength(entry.prefixLength) } : {}),
      ...(entry.natRole === "inside" || entry.natRole === "outside" ? { natRole: entry.natRole } : {}),
      ...(isOspfCost(entry.ospfCost) ? { ospfCost: entry.ospfCost } : {}),
      macAddress,
      arpTable: normaliseArpTable(entry.arpTable || []),
      dhcpLeases: normaliseDhcpLeases(entry.dhcpLeases || []),
      vlanTag: entry.vlanTag != null ? (normaliseVlanId(entry.vlanTag) || null) : null
    };
  }).filter(entry => entry.peerId || entry.name || entry.ipv4Address || entry.arpTable.length);
}

/** A valid `ip ospf cost`: a whole number, 1–65535. */
export function isOspfCost(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

// OSPF: only the configuration is read — learned routes are derived state and
// start empty whatever a file says. A network statement must be a valid CIDR
// (stored masked) with a numeric area; anything else is dropped.
export function normaliseOspfConfig(ospf: unknown): OspfConfig {
  const empty: OspfConfig = { enabled: false, networks: [], passiveInterfaces: [], learnedRoutes: [] };
  if (!ospf || typeof ospf !== "object") return empty;
  const raw = ospf as { enabled?: unknown; routerId?: unknown; networks?: unknown; passiveInterfaces?: unknown };
  const networks: OspfConfig["networks"] = [];
  for (const entry of Array.isArray(raw.networks) ? raw.networks : []) {
    if (!entry || typeof entry !== "object") continue;
    const { network, area } = entry as { network?: unknown; area?: unknown };
    const cidr = parseCidr(String(network ?? "").trim());
    const areaId = Number(area);
    if (!cidr || !Number.isInteger(areaId) || areaId < 0 || areaId > 0xffffffff) continue;
    const text = cidrText(cidr);
    if (!networks.some(n => n.network === text)) networks.push({ network: text, area: areaId });
  }
  const routerId = typeof raw.routerId === "string" && isValidIpv4(raw.routerId.trim()) ? raw.routerId.trim() : undefined;
  return {
    enabled: Boolean(raw.enabled),
    ...(routerId ? { routerId } : {}),
    networks,
    passiveInterfaces: Array.isArray(raw.passiveInterfaces) ? raw.passiveInterfaces.map((n: unknown) => String(n).trim()).filter(Boolean) : [],
    learnedRoutes: [],
  };
}

export function normaliseRipConfig(rip: any): RipConfig {
  if (!rip || typeof rip !== "object") return { enabled: false, networks: [], passiveInterfaces: [], learnedRoutes: [] };
  return {
    enabled: Boolean(rip.enabled),
    networks: Array.isArray(rip.networks) ? rip.networks.map((n: unknown) => String(n).trim()).filter(Boolean) : [],
    passiveInterfaces: Array.isArray(rip.passiveInterfaces) ? rip.passiveInterfaces.map((n: unknown) => String(n).trim()).filter(Boolean) : [],
    learnedRoutes: Array.isArray(rip.learnedRoutes) ? rip.learnedRoutes.map((r: any) => ({
      network: String(r?.network || "").trim(),
      nextHop: String(r?.nextHop || "").trim(),
      interface: r?.interface ? String(r.interface).trim() : undefined,
      metric: Number(r?.metric) || 2
    })).filter((r: any) => r.network && r.nextHop) : []
  };
}

export function normaliseStaticRoutes(routes: unknown): StaticRoute[] {
  if (!Array.isArray(routes)) return [];
  return routes
    .filter(r => r && r.network && r.nextHop)
    .map(r => ({
      network: String(r.network).trim(),
      nextHop: String(r.nextHop).trim(),
    }));
}

// A router's saved translations, without the run-only flash marker. A UDP entry
// with no destination port was saved before datagrams carried ports (v0.9.2 and
// earlier): its "ports" are DNS transaction ids, which nothing on the wire
// matches now, so it is dropped. The next lookup makes a new one.
function normaliseNatTranslations(raw: unknown): NatEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(asObject)
    .filter(e => e.protocol && (e.protocol !== "udp" || Number.isInteger(e.destPort)))
    .map(({ lastStep, ...e }) => e);
}

// Static destination-NAT (port-forward) rules. Keeps only well-formed TCP
// entries with valid IPs and ports.
export function normalisePortForwards(forwards: unknown): { proto: "tcp"; outsideIp: string; outsidePort: number; insideIp: string; insidePort: number }[] {
  if (!Array.isArray(forwards)) return [];
  const validPort = (p: any) => Number.isInteger(p) && p >= 1 && p <= 65535;
  return forwards
    .filter(r => r && isValidIpv4(String(r.outsideIp)) && isValidIpv4(String(r.insideIp)) && validPort(Number(r.outsidePort)) && validPort(Number(r.insidePort)))
    .map(r => ({ proto: "tcp" as const, outsideIp: String(r.outsideIp).trim(), outsidePort: Number(r.outsidePort), insideIp: String(r.insideIp).trim(), insidePort: Number(r.insidePort) }));
}

// The generated MAC for an interface with none: the one its array position
// names when that is free (so a freshly built router numbers 1, 2, 3 … as
// before), otherwise the lowest ordinal no interface of this router uses.
function freeRouterIfaceMac(routerId: string, index: number, taken: Set<string>): string {
  let mac = generateRouterIfaceMac(routerId, index);
  for (let ordinal = 0; taken.has(mac) && ordinal < 255; ordinal++) mac = generateRouterIfaceMac(routerId, ordinal);
  taken.add(mac);
  return mac;
}

function generateRouterIfaceMac(routerId: string, ifaceIndex: number): string {
  // Deterministic MAC from a hash of the router id + interface index. Folds 24
  // bits of the hash into octets 2–4 (02:RR:HH:HH:II:01) so two router ids no
  // longer collide just because their hashes match mod 256.
  let hash = 0;
  for (let i = 0; i < routerId.length; i++) {
    hash = ((hash << 5) - hash + routerId.charCodeAt(i)) | 0;
  }
  const h = hash >>> 0;
  const b = (shift: number) => ((h >>> shift) & 0xff).toString(16).padStart(2, "0");
  const ii = ((ifaceIndex + 1) % 256).toString(16).padStart(2, "0");
  return `02:${b(0)}:${b(8)}:${b(16)}:${ii}:01`.toUpperCase();   // as every stored MAC is written
}

const FIREWALL_TARGETS = new Set(["accept", "drop", "reject"]);
const FIREWALL_PROTOCOLS = new Set(["icmp", "udp", "tcp", "all"]);
const CONN_STATES = new Set(["new", "established", "related", "invalid"]);

export function normaliseFirewallRules(raw: unknown): FirewallRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => {
    const target = String(r?.target || "").toLowerCase();
    if (!FIREWALL_TARGETS.has(target)) return null;
    const rule: FirewallRule = { chain: String(r?.chain || "forward").toLowerCase(), target: target as any };
    const proto = String(r?.protocol || "").toLowerCase();
    if (FIREWALL_PROTOCOLS.has(proto) && proto !== "all") rule.protocol = proto as any;
    if (r?.src) rule.src = String(r.src);
    if (r?.dst) rule.dst = String(r.dst);
    if (r?.icmpType) rule.icmpType = String(r.icmpType).toLowerCase();
    if (r?.dport != null && Number.isFinite(Number(r.dport))) rule.dport = Number(r.dport);
    if (Array.isArray(r?.states)) {
      const states = r.states.map((s: unknown) => String(s).toLowerCase()).filter((s: string) => CONN_STATES.has(s));
      if (states.length) rule.states = states;
    }
    if (r?.rejectWith && target === "reject") rule.rejectWith = String(r.rejectWith).toLowerCase();
    return rule;
  }).filter(Boolean) as FirewallRule[];
}

// dnsmasq A-records (`address=/name/ip`): drop entries with no name or a bad IP.
export function normaliseDnsRecords(raw: unknown): DnsRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => ({
    name: String(r?.name || "").trim().toLowerCase(),
    ip: String(r?.ip || r?.address || "").trim(),
  })).filter(r => r.name && isValidIpv4(r.ip));
}

// Shared host endpoint fields (computers and servers): IP/prefix/gateway/MAC,
// ARP cache, the TCP listener list, and the resolver address.
function normaliseHostFields(device: any): DeviceConfig {
  const ipv4Address = String(device.config?.ipv4Address || device.ipv4Address || "").trim();
  const gatewayIpv4Address = String(device.config?.gatewayIpv4Address || device.gatewayIpv4Address || device.gateway || "").trim();
  const macAddress = normaliseMacAddress(device.config?.macAddress || device.macAddress || "");
  const dnsServerIp = String(device.config?.dnsServerIp || "").trim();
  const label = device.name || device.id || (device.type === "server" ? "Server" : "Computer");
  if (ipv4Address && !isValidIpv4(ipv4Address)) {
    throw new Error(`${label} has an invalid IPv4 address.`);
  }
  if (gatewayIpv4Address && !isValidIpv4(gatewayIpv4Address)) {
    throw new Error(`${label} has an invalid default gateway.`);
  }
  if (macAddress && !isValidMac(macAddress)) {
    throw new Error(`${label} has an invalid MAC address.`);
  }
  const openPorts = Array.isArray(device.config?.openPorts)
    ? device.config.openPorts.map(Number).filter((p: number) => Number.isInteger(p) && p >= 1 && p <= 65535)
    : null;
  // A bare configured IP with no recorded source is static (built-in topologies,
  // hand-authored JSON); dhcp/apipa only appear when explicitly set.
  const rawSource = device.config?.ipSource;
  const ipSource = ipv4Address
    ? (rawSource === "dhcp" || rawSource === "apipa" ? rawSource : "static")
    : undefined;
  return {
    ipv4Address,
    ...(device.config?.prefixLength != null ? { prefixLength: clampPrefixLength(device.config.prefixLength) } : {}),
    ...(ipSource ? { ipSource } : {}),
    gatewayIpv4Address,
    macAddress,
    arpTable: normaliseArpTable(device.config?.arpTable || device.arpTable || []),
    ...(openPorts ? { openPorts } : {}),
    ...(isValidIpv4(dnsServerIp) ? { dnsServerIp } : {}),
    ...(device.config?.dot1x?.identity ? { dot1x: { identity: String(device.config.dot1x.identity), password: String(device.config.dot1x.password ?? "") } } : {}),
    ...(device.config?.ipForward ? { ipForward: true } : {}),
  };
}

// 802.1X port-control map (the authenticator) — keep only valid modes.
function normalisePortAuth(raw: unknown): Record<string, "auto" | "force-authorized" | "force-unauthorized"> {
  const out: Record<string, any> = {};
  if (raw && typeof raw === "object") {
    for (const [port, mode] of Object.entries(raw as Record<string, unknown>)) {
      if (["auto", "force-authorized", "force-unauthorized"].includes(String(mode))) out[String(port)] = mode;
    }
  }
  return out;
}

// MACsec per-peer keys — keep only well-formed entries (a valid mode and either
// a non-empty CAK or the 802.1X-derive flag). Returns {} (spreads to nothing)
// when there's no MACsec config.
function normaliseMacsec(raw: unknown): { macsec?: Record<string, { cak?: string; mode: "must" | "should"; derive?: boolean }> } {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, { cak?: string; mode: "must" | "should"; derive?: boolean }> = {};
  for (const [peer, v] of Object.entries(raw as Record<string, any>)) {
    const mode = v?.mode === "must" ? "must" : "should";
    if (v?.derive) out[String(peer)] = { derive: true, mode };
    else { const cak = String(v?.cak || ""); if (cak) out[String(peer)] = { cak, mode }; }
  }
  return Object.keys(out).length ? { macsec: out } : {};
}

// Spanning-tree config — only the persisted bits (enabled + a valid bridge
// priority). Derived fields (bridgeId/rootId/rootCost/ports) are recomputed by
// stp.ts, never stored. Default priority 32768 is dropped (it's the default).
export function normaliseStpConfig(raw: unknown): { enabled: boolean; priority?: number } {
  const r = (raw && typeof raw === "object") ? raw as any : {};
  const enabled = r.enabled !== false;
  const p = Number(r.priority);
  const priority = Number.isInteger(p) && p >= 0 && p <= 61440 && p % 4096 === 0 && p !== 32768 ? p : undefined;
  return { enabled, ...(priority != null ? { priority } : {}) };
}

// A SPAN (port-mirroring) session — keep it only when a valid destination
// monitor port is named; sources default to "all" (empty list).
export function normaliseMirror(raw: unknown): { name: string; dest: string; sources?: string[] } | undefined {
  const r = (raw && typeof raw === "object") ? raw as any : null;
  // Canonicalise to the exact `Ethernet<n>` spelling the engine matches
  // case-sensitively (engine.ts) — the regex accepts "ethernet1", but a
  // lowercased dest would silently never match a port and disable the SPAN.
  const canon = (s: unknown): string | null => {
    const m = /^Ethernet(\d+)$/i.exec(String(s ?? "").trim());
    return m ? `Ethernet${m[1]}` : null;
  };
  const dest = canon(r?.dest);
  if (!dest) return undefined;
  const sources = Array.isArray(r?.sources)
    ? (r.sources.map(canon).filter(Boolean) as string[])
    : [];
  const name = String(r?.name || "MON").trim() || "MON";
  return { name, dest, ...(sources.length ? { sources } : {}) };
}

// Snort IDS rules — keep only non-empty rule lines (raw Snort rule text).
export function normaliseIdsRules(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(r => String(r).trim()).filter(Boolean);
}

// RADIUS user database (the authentication server back end).
export function normaliseRadiusUsers(raw: unknown): { identity: string; password: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((u) => u && u.identity)
    .map((u) => ({ identity: String(u.identity), password: String(u.password ?? "") }));
}

// What an UNMANAGED switch still remembers of its management settings. Turning
// management off suspends them — they stop applying, and are there again when it
// is turned back on — so a file, a share link, an autosave and an undo must
// carry them as the running app does; they used to be dropped, and the same
// off-and-on gave a different network after a save than without one (review R6).
// Only what differs from a switch that was never managed is listed, so such a
// switch is stored exactly as before. Nothing reads these while `managed` is
// false: forwarding, spanning tree and mirroring all ask that first.
export function suspendedSwitchSettings(config: DeviceConfig | undefined): Partial<DeviceConfig> {
  if (!config) return {};
  const vlans = normaliseVlans(config.vlans || []);
  const portVlans = normalisePortVlans(config.portVlans || {});
  const portModes = normalisePortModes(config.portModes || {});
  const trunkAllowedVlans = normaliseTrunkAllowedVlans(config.trunkAllowedVlans || {});
  const trunkNativeVlans = normalisePortVlans(config.trunkNativeVlans || {});
  const stp = config.stp ? normaliseStpConfig(config.stp) : undefined;
  const mirror = normaliseMirror(config.mirror);
  const any = (map: object) => Object.keys(map).length > 0;
  return {
    ...(vlans.some(v => v.id !== 1 || v.name !== "default") ? { vlans } : {}),
    ...(any(portVlans) ? { portVlans } : {}),
    ...(any(portModes) ? { portModes } : {}),
    ...(any(trunkAllowedVlans) ? { trunkAllowedVlans } : {}),
    ...(any(trunkNativeVlans) ? { trunkNativeVlans } : {}),
    ...(stp && (stp.enabled === false || (stp.priority != null && stp.priority !== 32768)) ? { stp } : {}),
    ...(mirror ? { mirror } : {}),
  };
}

// Whether an unmanaged switch has anything to remember: settings, or a base MAC
// other than the one its name gives every new switch. Its MAC is stored then —
// it breaks spanning-tree ties once management is on again.
export function hasSuspendedManagement(sw: { name: string; config?: DeviceConfig }): boolean {
  const mac = sw.config?.macAddress;
  return !sw.config?.managed && (Object.keys(suspendedSwitchSettings(sw.config)).length > 0 || (!!mac && mac !== defaultBridgeMac(sw.name)));
}

export function normaliseDeviceConfig(device: any): DeviceConfig {
  if (device.type === "hub") {
    // A hub is a dumb layer-1 repeater — just a port count, no tables.
    return { ethernetPorts: clampPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("hub")) };
  }
  if (device.type === "internet") {
    // The internet cloud — an L3 transit that routes between the routers cabled
    // to it (each on its own public subnet). It routes by destination, so it
    // keeps no MAC table; only a port count is configurable.
    return { ethernetPorts: clampPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("internet")) };
  }
  if (device.type === "switch") {
    const ethernetPorts = clampPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("switch"));
    const managed = Boolean(device.config?.managed ?? device.managed ?? false);
    // The base MAC (bridge id tie-break) is kept when valid; absent, the
    // switch presents its id-derived one (bridgeMacOf).
    const baseMac = normaliseMacAddress(device.config?.macAddress || "");
    return {
      managed,
      ethernetPorts,
      ...(isValidMac(baseMac) ? { macAddress: baseMac } : {}),
      macTable: normaliseMacTable(device.config?.macTable || device.macTable || []),
      ...(managed ? {
        vlans: normaliseVlans(device.config?.vlans || device.vlans || []),
        portVlans: normalisePortVlans(device.config?.portVlans || device.portVlans || {}),
        portModes: normalisePortModes(device.config?.portModes || device.portModes || {}),
        trunkAllowedVlans: normaliseTrunkAllowedVlans(device.config?.trunkAllowedVlans || {}),
        trunkNativeVlans: normalisePortVlans(device.config?.trunkNativeVlans || {})
      } : suspendedSwitchSettings(device.config)),
      ...(device.config?.portAuth ? { portAuth: normalisePortAuth(device.config.portAuth) } : {}),
      // STP only matters on managed switches; keep it only when a config is present
      // (a managed switch with no stp config runs the default-on spanning tree).
      ...(managed && device.config?.stp ? { stp: normaliseStpConfig(device.config.stp) } : {}),
      // SPAN port mirroring (managed switches only), kept only when it resolves.
      ...((managed && normaliseMirror(device.config?.mirror)) ? { mirror: normaliseMirror(device.config?.mirror) } : {})
    };
  }
  if (device.type === "router") {
    const ethernetPorts = clampRouterPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("router"));
    const serialPorts = clampRouterPortCount(device.config?.serialPorts ?? device.serialPorts ?? 4);
    const interfaces = normaliseRouterInterfaces(device.config?.interfaces || device.interfaces || [], device.id);
    const invalidInterface = interfaces.find(entry => entry.ipv4Address && !isValidIpv4(entry.ipv4Address));
    if (invalidInterface) {
      throw new Error(`${device.name || device.id || "Router"} has an invalid interface IPv4 address.`);
    }
    const ripConfig = normaliseRipConfig(device.config?.rip);
    const ospfConfig = normaliseOspfConfig(device.config?.ospf);
    const rules = normaliseFirewallRules(device.config?.rules || []);
    const rawPolicy = device.config?.policy || {};
    const policy: Record<string, "accept" | "drop"> = {};
    for (const chain of ["input", "forward"]) {
      if (rawPolicy[chain] === "drop") policy[chain] = "drop";
    }
    return {
      ethernetPorts,
      serialPorts,
      ...(device.config?.role === "border" || device.config?.role === "internal" ? { role: device.config.role } : {}),
      interfaces,
      staticRoutes: normaliseStaticRoutes(device.config?.staticRoutes || []),
      ...(ripConfig.enabled ? { rip: ripConfig } : {}),
      ...(ospfConfig.enabled ? { ospf: ospfConfig } : {}),
      ...(rules.length ? { rules } : {}),
      ...(Object.keys(policy).length ? { policy } : {}),
      ...(device.config?.ruleLang === "nftables" ? { ruleLang: "nftables" as const } : {}),
      ...((nat => nat.length ? { natTranslations: nat } : {})(normaliseNatTranslations(device.config?.natTranslations))),
      ...((pf => pf.length ? { portForwards: pf } : {})(normalisePortForwards(device.config?.portForwards)))
    };
  }
  if (device.type === "firewall") {
    const ethernetPorts = clampFirewallPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("firewall"));
    const rawPolicy = device.config?.policy || {};
    return {
      ethernetPorts,
      rules: normaliseFirewallRules(device.config?.rules || device.rules || []),
      policy: { forward: rawPolicy.forward === "drop" ? "drop" : "accept" },
      ...(device.config?.ruleLang === "nftables" ? { ruleLang: "nftables" as const } : {}),
    };
  }
  if (device.type === "ids") {
    // A passive Snort sensor: just its rule set (raw Snort lines). Alerts are a
    // runtime log, not config — start empty on load.
    return { idsRules: normaliseIdsRules(device.config?.idsRules || device.idsRules || []), alerts: [] };
  }
  if (device.type === "attacker") {
    // The autonomous Red Team actor: a full host (so its IP/prefix/gateway/DNS/MAC
    // round-trip like any other) that also carries its target + enabled attack
    // behaviours. Findings (attackLog) are a runtime log, not config — start empty.
    const c = device.config || {};
    const attacks = Array.isArray(c.attacks)
      ? c.attacks.filter((a: any) => ["scan", "sweep", "arp-spoof"].includes(a))
      : ["scan"];
    return {
      ...normaliseHostFields(device),
      ...(c.attackTarget ? { attackTarget: String(c.attackTarget) } : {}),
      ...(c.spoofIp ? { spoofIp: String(c.spoofIp) } : {}),
      attacks,
      attackLog: [],
    };
  }
  if (device.type === "group") {
    return { members: Array.isArray(device.config?.members) ? device.config.members.map((id: unknown) => String(id)) : [] };
  }
  if (device.type === "lan") {
    return {
      anchorId: String(device.config?.anchorId || device.anchorId || ""),
      members: Array.isArray(device.config?.members || device.members)
        ? (device.config?.members || device.members).map((id: unknown) => String(id))
        : [],
      absorbedLans: Array.isArray(device.config?.absorbedLans || device.absorbedLans)
        ? (device.config?.absorbedLans || device.absorbedLans).map((id: unknown) => String(id))
        : []
    };
  }
  if (device.type === "server") {
    const dhcpRangeStart = String(device.config?.dhcpRangeStart || "").trim();
    const dhcpRangeEnd = String(device.config?.dhcpRangeEnd || "").trim();
    const dhcpRouterIp = String(device.config?.dhcpRouterIp || "").trim();
    const rangeValid = isValidIpv4(dhcpRangeStart) && isValidIpv4(dhcpRangeEnd);
    return {
      ...normaliseHostFields(device),
      dnsmasqRunning: device.config?.dnsmasqRunning !== false,
      dnsRecords: normaliseDnsRecords(device.config?.dnsRecords),
      ...(rangeValid ? { dhcpRangeStart, dhcpRangeEnd } : {}),
      ...(isValidIpv4(dhcpRouterIp) ? { dhcpRouterIp } : {}),
      dhcpLeases: normaliseDhcpLeases(device.config?.dhcpLeases || []),
      ...(device.config?.radius?.users ? { radius: { users: normaliseRadiusUsers(device.config.radius.users) } } : {}),
      ...(device.config?.httpEnabled ? { httpEnabled: true } : {}),
      ...(device.config?.httpTitle ? { httpTitle: String(device.config.httpTitle).slice(0, 200) } : {}),
    };
  }
  if (device.type === "access-point") {
    // A transparent L2 bridge — unmanaged-switch shape plus the WiFi network it
    // broadcasts (SSID + optional password).
    return {
      managed: false,
      ethernetPorts: clampApPortCount(device.config?.ethernetPorts ?? device.ethernetPorts ?? defaultPortCount("access-point")),
      macTable: normaliseMacTable(device.config?.macTable || device.macTable || []),
      ...normaliseWifiFields(device),
    };
  }
  if (device.type === "laptop") {
    // A WiFi-only host: host fields plus the SSID (+ optional password) it joins.
    return { ...normaliseHostFields(device), ...normaliseWifiFields(device) };
  }
  // A Kali PC is an ordinary host that happens to run Kali Linux (its attacks are
  // driven by hand from the terminal — no autonomous config to normalise).
  if (device.type !== "computer" && device.type !== "kali") return {};
  return normaliseHostFields(device);
}

// SSID (+ optional password) for WiFi devices (access points and laptops). A
// missing SSID falls back to the shared default so imported topologies that
// predate WiFi still associate; an empty password means an open network.
function normaliseWifiFields(device: any): { ssid: string; wifiPassword?: string } {
  const ssid = normaliseSsid(device.config?.ssid ?? device.ssid ?? DEFAULT_SSID);
  const wifiPassword = normaliseWifiPassword(device.config?.wifiPassword ?? device.wifiPassword ?? "");
  return { ssid, ...(wifiPassword ? { wifiPassword } : {}) };
}

// A workstation group owns its workstations, and ownership is recorded twice:
// the group lists each PC, and each PC is hidden inside the group. The editor
// keeps the two in step; a file need not. Each field used to be normalised on
// its own (a list of strings is a list of strings), so a file could list a
// device the group does not own — and removing the group then removed that
// device (review D10: a visible router). The file is checked for what it MEANS
// before it can replace the live network: every listed id is a distinct client
// PC in the file, hidden and marked as this group's own; no PC claims a group
// that does not list it; the size is within the editor's limit; and a hidden
// group is inside a collapsed LAN. A file that disagrees with itself is
// refused with the reason — repairing it would mean guessing which half is true.
function checkGroups(devices: readonly Device[]): void {
  const byId = new Map(devices.map(device => [device.id, device]));
  for (const group of devices) {
    if (group.type !== "group") continue;
    const refuse = (why: string): never => { throw new Error(`Workstation group ${group.name} ${why}`); };
    const ids = group.config.members ?? [];
    if (!ids.length) refuse("has no workstations.");
    if (ids.length > GROUP_MAX_SIZE) refuse(`lists ${ids.length} workstations — a group holds at most ${GROUP_MAX_SIZE}.`);
    const seen = new Set<string>();
    for (const id of ids) {
      const member = byId.get(id);
      if (!member) { refuse(`lists a workstation that is not in the file (${id}).`); continue; }
      if (seen.has(id)) refuse(`lists ${member.name} more than once.`);
      seen.add(id);
      if (member.type !== "computer") refuse(`lists ${member.name}, which is not a client PC — a group holds client PCs.`);
      if (member.collapsedBy !== group.id) {
        const owner = member.collapsedBy ? byId.get(member.collapsedBy) : undefined;
        refuse(`lists ${member.name}, which is not one of its workstations (it is ${owner ? `inside ${owner.name}` : "a separate device in the file"}).`);
      }
      if (!member.hidden) refuse(`lists ${member.name}, which is also shown on its own.`);
    }
    if (group.hidden && byId.get(group.collapsedBy ?? "")?.type !== "lan") refuse("is hidden, but not inside a collapsed LAN in the file.");
  }
  for (const device of devices) {
    const owner = device.collapsedBy ? byId.get(device.collapsedBy) : undefined;
    if (owner?.type === "group" && !(owner.config.members ?? []).includes(device.id)) {
      throw new Error(`${device.name} is marked as a workstation of group ${owner.name}, which does not list it.`);
    }
  }
}

export function normaliseConfig(parsed: any): { devices: Device[]; links: Link[] } {
  if (!parsed || !Array.isArray(parsed.devices) || !Array.isArray(parsed.links)) {
    throw new Error("Config needs devices and links arrays.");
  }

  const seenIds = new Set<string>();
  const devices = parsed.devices.map((device: Device, index: number) => {
    if (!device || !DEVICE_TYPES.includes(device.type)) {
      throw new Error(`Device ${index + 1} has an unknown type "${device?.type}".`);
    }

    const id = String(device.id || `device-${index + 1}`);
    if (seenIds.has(id)) throw new Error(`Duplicate device id: ${id}`);
    seenIds.add(id);

    const x = Number(device.x);
    const y = Number(device.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`Device ${device.name || id} needs numeric x and y.`);
    }

    return {
      id,
      type: device.type,
      name: String(device.name || defaultNameForType(device.type, index + 1)),
      x,
      y,
      width: deviceSize(device.type).width,
      height: deviceSize(device.type).height,
      hidden: Boolean(device.hidden),
      ...(device.poweredOff ? { poweredOff: true } : {}),
      ...(device.collapsedBy ? { collapsedBy: String(device.collapsedBy) } : {}),
      config: { ...normaliseDeviceConfig(device), ...normaliseMacsec(device.config?.macsec) }
    };
  });

  checkGroups(devices);
  // A hidden device is inside a container. One that names no container in the
  // file (a missing id, or a device that is not a LAN or a group) could never
  // be shown again — there is nothing to expand — so it is shown: the one
  // reading the file allows. A shown device is inside nothing.
  const containerIds = new Set(devices.filter((device: Device) => isContainer(device.type)).map((device: Device) => device.id));
  for (const device of devices as Device[]) {
    if (device.collapsedBy && containerIds.has(device.collapsedBy) && device.hidden) continue;
    device.hidden = false;
    delete device.collapsedBy;
  }

  const links: Link[] = [];
  const seenLinks = new Set<string>();
  // A physical port can carry one cable. If two links claim the same port on a
  // device, the later claim is dropped to auto-assignment rather than silently
  // overwriting the earlier one in the port view.
  const seenPorts = new Set<string>();
  // A router numbers its Ethernet and serial ports separately (serial = a cable
  // to another router), so the claim is per device AND media.
  const typeOf = new Map<string, string>(devices.map((d: any) => [String(d.id), String(d.type)]));
  const claimPort = (deviceId: string, peerId: string, raw: unknown): number | undefined => {
    const port = normalisePortNumber(raw);   // bounded: non-finite / fractional / oversized → unset
    if (port == null) return undefined;
    const media = typeOf.get(deviceId) === "router" && typeOf.get(peerId) === "router" ? "serial" : "ethernet";
    const key = `${deviceId}:${media}:${port}`;
    if (seenPorts.has(key)) return undefined;
    seenPorts.add(key);
    return port;
  };
  parsed.links.forEach((link: Link, index: number) => {
    if (!link || !seenIds.has(String(link.from)) || !seenIds.has(String(link.to))) {
      throw new Error(`Link ${index + 1} references a missing device.`);
    }
    const from = String(link.from);
    const to = String(link.to);
    if (from === to) return;
    // A container (collapsed LAN, workstation group) has no ports: a cable with
    // one at an end is a cable to nothing, and is dropped. Its lines are kept
    // here and redrawn from the cables when the file is applied.
    if (!link.proxy && (containerIds.has(from) || containerIds.has(to))) return;
    const key = [from, to].sort().join("::");
    if (seenLinks.has(key)) return;
    seenLinks.add(key);
    links.push({
      id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
      from,
      to,
      ...(link.name ? { name: String(link.name).trim() } : {}),
      ...(link.wireless ? { wireless: true } : {}),
      ...(link.shutdown ? { shutdown: true } : {}),
      ...(Number(link.bandwidth) > 0 ? { bandwidth: Number(link.bandwidth) } : {}),
      ...(Number(link.latency) > 0 ? { latency: Number(link.latency) } : {}),
      ...(Number(link.loss) > 0 ? { loss: Math.min(100, Number(link.loss)) } : {}),
      ...((p => p != null ? { fromPort: p } : {})(claimPort(from, to, link.fromPort))),
      ...((p => p != null ? { toPort: p } : {})(claimPort(to, from, link.toPort))),
      hidden: Boolean(link.hidden),
      ...(link.collapsedBy ? { collapsedBy: String(link.collapsedBy) } : {}),
      ...(link.proxy ? { proxy: true } : {})
    });
  });

  return { devices, links };
}

export function normaliseConfigName(value: unknown): string {
  return String(value || "").trim().replace(/[<>:"/\\|?*]/g, "-");
}

// Ensures a device has a config object, creating the type-appropriate default
// if absent. Replaces the repeated `device.config = device.config || ...` guard.
export function ensureConfig(device: Device): DeviceConfig {
  if (!device.config) device.config = defaultDeviceConfig(device.type);
  return device.config;
}

export function defaultDeviceConfig(type: DeviceType): DeviceConfig {
  return defaultConfigFor(type);
}

// Translates a topology in place so every device sits at a positive coordinate
// (top-left anchored at `margin`), preserving the relative layout. Returns the
// same config object. Keeps the built-in topologies/scenarios positive.
export function shiftToPositive(config: any, margin = 80): unknown {
  const devices = config?.devices || [];
  if (!devices.length) return config;
  const dx = margin - Math.min(...devices.map((d: any) => d.x));
  const dy = margin - Math.min(...devices.map((d: any) => d.y));
  for (const d of devices) { d.x += dx; d.y += dy; }
  return config;
}

export function deviceSize(type: string): { width: number; height: number } {
  const spec = DEVICE_SPECS[type as DeviceType];
  return spec ? { width: spec.width, height: spec.height } : { width: 104, height: 58 };
}

export function defaultNameForType(type: string, fallbackNumber: number): string {
  const spec = DEVICE_SPECS[type as DeviceType];
  return `${spec?.namePrefix ?? "DEV"}-${fallbackNumber}`;
}
