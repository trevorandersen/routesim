import type { ArpEntry, PortOption, Device, Link, DeviceType, DeviceConfig, NamedRouterIface, RouterInterface, LinkedPort, SwitchPort, MutationResult, LinkResult, StpPortInfo } from "./types";
import { state, sync, pushUndo, networkSnapshot, dropTerminalSessions, resetCaptureState, linksChanged, appendSessionLine } from "./state";
import { dom } from "./dom";
import { deviceSize, defaultDeviceConfig, ensureConfig, normaliseRouterInterfaces, normalisePortVlans, normalisePortModes, normaliseTrunkAllowedVlans, suspendedSwitchSettings } from "./normalise";
import { clampPortCount, clampApPortCount, clampRouterPortCount, escapeHtml, randomMac, isValidHostname, MAX_PHYSICAL_PORT, deriveMac, normaliseMacAddress, clampFirewallPortCount, defaultBridgeMac, bridgeMacOf, prefixOf } from "./utils";
import { quoteArg } from "./tokenize";
import { closeListenersOf } from "./listeners";
import { DEVICE_SPECS, USER_ADDABLE_TYPES, freshNameCounters, hasSingleNic, isHost, isDot1xSupplicant, defaultPortCount, isContainer, GROUP_MAX_SIZE } from "./device-registry";
import { physicalAdjacency, reach, visibleOwner, projectCables, pairKey } from "./topology";

// The hostname role lives in the device registry; re-exported for the inspector.
export { hasHostname } from "./device-registry";

// Device names are the handle every text front door uses — console commands,
// scripts, the exported script, ping-by-name — and they are matched ignoring
// case. Two devices sharing a name (exactly, or as `PC1`/`pc1`) could not be
// told apart: every reference answered "Ambiguous", and the exported script
// could not be replayed (review R38). So a name is unique, ignoring case.

// The device already using this name (ignoring case), other than `self`.
export function deviceNamed(name: string, self?: Device | null): Device | undefined {
  const lower = String(name).toLowerCase();
  return state.devices.find(d => d !== self && d.name.toLowerCase() === lower);
}

// Why `name` cannot be given to a device (`self` when renaming one, so a device
// may keep its own name or change only its case), or null when it is free.
export function deviceNameBlockReason(name: string, self?: Device | null): string | null {
  const holder = deviceNamed(name, self);
  if (!holder) return null;
  const which = holder.name === name ? "A device" : `A device (${holder.name})`;
  return `${which} is already named "${name}" — device names must be unique, ignoring case.`;
}

// Set a CLI device's hostname, which IS its canvas name. Validates against the
// RFC-1123 label rule, pushes undo, and re-syncs the panel/terminal/canvas.
// Returns an error message on a bad name, or null on success — the realistic
// `hostname`/`hostnamectl`/`/etc/hostname` CLI paths and the console all share it.
export function applyHostname(device: Device, name: string): string | null {
  const next = String(name || "").trim();
  if (!isValidHostname(next))
    return `Invalid hostname '${name}': use letters, digits and hyphens (1–63 chars, no leading/trailing hyphen).`;
  const taken = deviceNameBlockReason(next, device);
  if (taken) return taken;
  pushUndo();
  device.name = next;
  sync().syncPanel();
  sync().syncTerminal();
  sync().render();
  return null;
}

// The default bridge MAC for a switch name, stepped past any MAC another
// switch already presents (a switch renamed away from this name keeps its MAC).
function freeBridgeMac(name: string): string {
  const taken = new Set(state.devices.filter(d => d.type === "switch").map(bridgeMacOf));
  let mac = defaultBridgeMac(name);
  for (let n = 2; taken.has(mac); n++) mac = defaultBridgeMac(`${name}#${n}`);
  return mac;
}

export function addDevice(type: DeviceType, x: number, y: number, name?: string): Device {
  pushUndo();
  const device: Device = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    type,
    name: name || nextName(type),
    x,
    y,
    width: deviceSize(type).width,
    height: deviceSize(type).height,
    config: defaultDeviceConfig(type)
  };
  // A new host gets a NIC MAC so it can communicate immediately.
  if (isHost(type)) device.config.macAddress = randomMac();
  // A new switch gets its base MAC (the spanning-tree bridge id's tie-break)
  // from its name — never from its random id, so a replayed script builds the
  // same tree. A name reused after a rename takes the next free variant.
  if (type === "switch") device.config.macAddress = freeBridgeMac(device.name);
  state.devices.push(device);
  // A workstation group arrives with its workstations (inside this undo point).
  if (type === "group") for (let n = 0; n < GROUP_DEFAULT_SIZE; n++) addGroupMember(device);
  state.selectedId = device.id;
  sync().syncPanel();
  sync().render();
  return device;
}

// Tools that place a device on a canvas click: every user-addable type, plus the
// UI variants placeToolDevice resolves to a real type + preset ("managed-switch",
// "border-router", the server role presets) — not distinct device types.
export const PLACEMENT_TOOLS = new Set<string>([...USER_ADDABLE_TYPES, "managed-switch", "border-router", "dns-server", "dhcp-server", "radius-server", "web-server"]);

// The Server tool group places a `server` pre-configured for a role. They are all
// the same `server` device type — so the inspector, frame processing, and
// serialisation are shared — and a preset only seeds the role's (empty) config
// plus a role-specific name prefix. The plain "server" tool keeps the type
// default (DNS + DHCP via dnsmasq). Mirrors the managed-switch variant.
interface ServerPreset { namePrefix: string; config: () => DeviceConfig }
export const SERVER_PRESETS: Record<string, ServerPreset> = {
  "dns-server": { namePrefix: "DNS", config: () => ({ dnsmasqRunning: true, dnsRecords: [] }) },
  "dhcp-server": { namePrefix: "DHCP", config: () => ({ dnsmasqRunning: true, dnsRecords: [] }) },
  "radius-server": { namePrefix: "RAD", config: () => ({ dnsmasqRunning: false, radius: { users: [] } }) },
  "web-server": { namePrefix: "WEB", config: () => ({ dnsmasqRunning: false, openPorts: [80], httpEnabled: true }) },
};

// Next free "<PREFIX>-<n>" name across all devices. Preset prefixes aren't in
// DEVICE_SPECS, so they can't use the per-type nameCounters.
function nextNameForPrefix(prefix: string): string {
  const p = `${prefix}-`.toLowerCase();   // names are unique ignoring case, so count `dns-3` too
  const highest = state.devices
    .filter(d => d.name.toLowerCase().startsWith(p))
    .map(d => Number(d.name.slice(p.length)))
    .filter(Number.isFinite)
    .reduce((max, v) => Math.max(max, v), 0);
  return `${prefix}-${freeNameNumber(prefix, highest + 1)}`;
}

// The first number from `from` up whose "<PREFIX>-<n>" no device is using — an
// auto-generated name must not collide with one the learner typed (`add
// computer PC-2`, then two more PCs).
function freeNameNumber(prefix: string, from: number): number {
  let n = from;
  while (deviceNamed(`${prefix}-${n}`)) n++;
  return n;
}

// What a placement tool drops: the real device type, plus — for the UI variants —
// a name prefix of its own and the config the variant seeds on top of the type
// default. "managed-switch" is a switch with management on; "border-router" is a
// router with the role flag (the inside/outside NAT marks and the firewall are
// then yours to add; the plain "router" tool stays an internal/core router); the
// server presets seed a role's config onto a plain server. One table, read by
// both the click (placeToolDevice) and the preview under the cursor
// (placementPreview), so the ghost cannot promise a device the click won't drop.
interface PlacementVariant { type: DeviceType; namePrefix?: string; config?: () => DeviceConfig }
function placementVariant(tool: string): PlacementVariant {
  if (tool === "managed-switch") return { type: "switch", config: () => ({ managed: true }) as DeviceConfig };
  if (tool === "border-router") return { type: "router", namePrefix: "Border", config: () => ({ role: "border" }) as DeviceConfig };
  const preset = SERVER_PRESETS[tool];
  if (preset) return { type: "server", namePrefix: preset.namePrefix, config: preset.config };
  return { type: tool as DeviceType };
}

// Place the device for a placement tool, resolving UI variants to real types.
export function placeToolDevice(tool: string, x: number, y: number): Device {
  const variant = placementVariant(tool);
  const device = addDevice(variant.type, x, y, variant.namePrefix ? nextNameForPrefix(variant.namePrefix) : undefined);
  if (variant.config) {
    device.config = { ...device.config, ...variant.config() } as DeviceConfig;
    sync().syncPanel();
    sync().render();
  }
  return device;
}

// The device a click at (x, y) WOULD place for this tool — same type, size, name
// and badge-bearing config as placeToolDevice, but nothing is added to the
// network, no name counter moves and no undo step is pushed. The canvas draws it
// translucent under the cursor while a placement tool is armed (issue #3). Null
// for a tool that places nothing (select / connect / configure).
export function placementPreview(tool: string, x: number, y: number): Device | null {
  if (!PLACEMENT_TOOLS.has(tool)) return null;
  const variant = placementVariant(tool);
  const spec = DEVICE_SPECS[variant.type];
  const name = variant.namePrefix
    ? nextNameForPrefix(variant.namePrefix)
    : `${spec.namePrefix}-${freeNameNumber(spec.namePrefix, state.nameCounters[variant.type])}`;
  return {
    id: "",
    type: variant.type,
    name,
    x,
    y,
    width: deviceSize(variant.type).width,
    height: deviceSize(variant.type).height,
    config: variant.config ? variant.config() : {},
  } as Device;
}

// Hosts and the IDS sensor model a single NIC (the registry's singleNic role), so
// they take at most one cable. Returns the offending device's name when fully
// cabled, else null. (Multi-NIC hosts are a future option — see ROADMAP.)
function hostNicTaken(deviceId: string): string | null {
  const device = getDevice(deviceId);
  if (!device || !hasSingleNic(device.type)) return null;
  // Count ANY link, including a hidden one: a host collapsed into a LAN still
  // holds its single cable, so it must not be linkable again (the console `link`
  // command resolves by name regardless of collapse state).
  const cabled = state.links.some(l => l.from === deviceId || l.to === deviceId);
  return cabled ? device.name : null;
}

// A laptop has a single wireless NIC and may ONLY associate to an access point;
// that association is a `wireless` link. Returns a rejection reason to show the
// user (or null) plus whether the pair forms a wireless association.
export function classifyLink(fromId: string, toId: string): { reject: string | null; wireless: boolean } {
  const a = getDevice(fromId), b = getDevice(toId);
  if (!a || !b) return { reject: null, wireless: false };
  const aLap = a.type === "laptop", bLap = b.type === "laptop";
  const aAp = a.type === "access-point", bAp = b.type === "access-point";
  if (aLap && bLap) return { reject: "A laptop associates to an access point, not directly to another laptop.", wireless: false };
  if (aLap && !bAp) return { reject: `${a.name} is wireless — associate it to an access point.`, wireless: false };
  if (bLap && !aAp) return { reject: `${b.name} is wireless — associate it to an access point.`, wireless: false };
  // A laptop ↔ access-point pair: a wireless join, gated on a matching SSID and
  // (if the AP is secured) password — the same checks a real client makes.
  if ((aLap && bAp) || (bLap && aAp)) {
    const laptop = aLap ? a : b;
    const ap = aAp ? a : b;
    return { reject: wifiJoinReason(laptop, ap), wireless: true };
  }
  return { reject: null, wireless: false };
}

// Why a laptop can't even attempt to join an access point (null = it can). The
// SSID must match — you can't associate to a network you aren't looking for. A
// *wrong password* does NOT block the link: the association forms but stays
// unauthenticated (data is blocked and the WPA2 handshake fails), exactly like a
// real client that associates then fails the 4-way key exchange.
function wifiJoinReason(laptop: Device, ap: Device): string | null {
  const apSsid = (ap.config?.ssid || "").trim();
  const lapSsid = (laptop.config?.ssid || "").trim();
  if (!apSsid) return `${ap.name} has no SSID set — give it a network name first.`;
  if (lapSsid !== apSsid) {
    return `${laptop.name} is set to join "${lapSsid || "(none)"}", but ${ap.name} broadcasts "${apSsid}".`;
  }
  return null;
}

// Why a wireless association carries no data (null = it does). The *live* gate,
// not just link creation: the laptop's SSID must still match the AP's — a laptop
// re-pointed at another network after associating (`ssid …`) no longer passes —
// and, on a secured AP, its password must match. Computed live (no stored
// state), so it tracks SSID and password edits.
export function wifiLinkBlockReason(link: Link): string | null {
  if (!link?.wireless) return null;
  const a = getDevice(link.from), b = getDevice(link.to);
  const ap = a?.type === "access-point" ? a : b?.type === "access-point" ? b : null;
  const laptop = a?.type === "laptop" ? a : b?.type === "laptop" ? b : null;
  if (!ap || !laptop) return null;
  const apSsid = (ap.config?.ssid || "").trim();
  const lapSsid = (laptop.config?.ssid || "").trim();
  if (!apSsid) return `${ap.name} has no SSID set`;
  if (lapSsid !== apSsid) return `${laptop.name} is set to join "${lapSsid || "(none)"}", but ${ap.name} broadcasts "${apSsid}"`;
  const apPassword = ap.config?.wifiPassword || "";
  if (apPassword && (laptop.config?.wifiPassword || "") !== apPassword) return "the laptop's WiFi password does not match the access point's";
  return null;
}

// Boolean form: whether a wireless association is authenticated and carries
// data. A wired link is always "authenticated".
export function wifiLinkAuthenticated(link: Link): boolean {
  return wifiLinkBlockReason(link) === null;
}

export type Dot1xPortMode = "auto" | "force-authorized" | "force-unauthorized";
export interface Dot1xPortInfo { sw: Device; peer: Device; mode: Dot1xPortMode; port: string }

// One end of a wired link as an 802.1X authenticator: `sw`'s port facing `peer`,
// or null when `sw` isn't a switch with port control. Port control is a
// property of the SWITCH PORT, whatever is plugged into it — a Kali box, a hub
// (and everything behind it), an access point or a router faces the same gate
// a PC does; one that can't (or doesn't) run a supplicant simply never
// authenticates. Cheap early-out (a switch with no portAuth map pays only a
// property read) so non-802.1X topologies don't hit the hot path.
function dot1xPortEnd(link: Link, sw: Device | undefined, peer: Device | undefined): Dot1xPortInfo | null {
  if (sw?.type !== "switch" || !sw.config?.portAuth || !peer) return null;
  const port = switchPortOfLink(sw.id, link.id);
  if (!port) return null;
  return { sw, peer, mode: sw.config.portAuth[port] || "force-authorized", port };
}

// The name of the switch port a cable sits on — `Ethernet<n>` — from a lazily
// built index: switch id → (link id → port name). The gate asks this for every
// frame on every wire once any port control exists, and used to rebuild the
// switch's whole port list (`linkedPortsFor`: filter, map, sort, place) each
// time, several times per transit. Port numbering depends only on the cabling,
// so the index is valid until the link or device array is replaced or changes
// length — the same key the adjacency index (`linksFor`) uses; a link's ports
// are fixed when it is made and never edited in place.
let _portIndex = new Map<string, Map<string, string>>();
let _portIndexLinks: Link[] | null = null, _portIndexDevices: Device[] | null = null;
let _portIndexLinkLen = -1, _portIndexDeviceLen = -1;

function switchPortOfLink(switchId: string, linkId: string): string | null {
  if (_portIndexLinks !== state.links || _portIndexLinkLen !== state.links.length
    || _portIndexDevices !== state.devices || _portIndexDeviceLen !== state.devices.length) {
    _portIndex = new Map();
    _portIndexLinks = state.links; _portIndexLinkLen = state.links.length;
    _portIndexDevices = state.devices; _portIndexDeviceLen = state.devices.length;
  }
  let ports = _portIndex.get(switchId);
  if (!ports) {
    ports = new Map();
    linkedPortsFor(switchId).forEach((p, idx: number) => {   // linkedPortsFor can be sparse (null gaps)
      if (p?.link?.id) ports!.set(p.link.id, `Ethernet${idx + 1}`);
    });
    _portIndex.set(switchId, ports);
  }
  return ports.get(linkId) ?? null;
}

// The 802.1X authenticator port on a wired link, or null when neither end is a
// switch port under port control. (A switch↔switch link reports the `from`
// end first; dot1xPortAuthorized checks both.)
export function dot1xLinkInfo(link: Link | null | undefined): Dot1xPortInfo | null {
  if (!link || link.wireless) return null;
  const a = getDevice(link.from), b = getDevice(link.to);
  return dot1xPortEnd(link, a, b) ?? dot1xPortEnd(link, b, a);
}

// The 802.1X port on `sw` that faces `peerId` — the authenticator's own view of
// the cable an EAPOL frame arrived on. Null when `sw` has no port control.
export function dot1xPortFacing(sw: Device | undefined, peerId: string | null | undefined): Dot1xPortInfo | null {
  if (!sw || !peerId) return null;
  const peer = getDevice(peerId);
  for (const link of linksFor(sw.id)) {
    if (link.wireless || (link.from !== peerId && link.to !== peerId)) continue;
    const end = dot1xPortEnd(link, sw, peer);
    if (end) return end;
  }
  return null;
}

// The cable from one device to another, matched at both ends: asking only
// whether a link of `a` touches `b` found one for a === b — any of its own — so
// a switch passed for a host on one of its ports (review F6).
function cableBetween(a: Device, b: Device): Link | undefined {
  return linksFor(a.id).find(l => !l.wireless && isPhysicalLink(l) && (l.from === a.id ? l.to : l.from) === b.id);
}

// Whether `peer` holds an authenticated 802.1X SESSION on `sw` — the question a
// goal asks ("PC-1 has authenticated"), which is not the question the data gate
// asks ("does this port carry data"): a port forced open carries the same
// traffic with nobody having logged in, so a ping alone cannot tell the two
// apart (consolidation review 2). True only for the cable `peer` is on NOW, on
// a port under 802.1X control (`auto`) NOW, with a login on it that ended in
// EAP-Success — so re-cabling the host to an uncontrolled port, or taking the
// port out of control, earns nothing. Otherwise the reason, in the learner's words.
export function dot1xSession(sw: Device, peer: Device): { authenticated: true; port: string } | { authenticated: false; reason: string } {
  const link = cableBetween(sw, peer);
  if (!link) return { authenticated: false, reason: `${peer.name} is not cabled to ${sw.name}.` };
  const port = switchPortOfLink(sw.id, link.id);
  if (sw.type !== "switch" || !port) return { authenticated: false, reason: `${sw.name} is not a switch, so it has no port to authenticate ${peer.name} on.` };
  const mode: Dot1xPortMode = sw.config?.portAuth?.[port] || "force-authorized";
  const where = `${sw.name} ${port}`;
  if (mode === "force-authorized") {
    return { authenticated: false, reason: `${where} is not under 802.1X control (its port-control is force-authorized): it carries ${peer.name}'s traffic without anyone authenticating. The goal needs ${peer.name} to authenticate on a port left in auto.` };
  }
  if (mode === "force-unauthorized") {
    return { authenticated: false, reason: `${where} is forced closed (force-unauthorized), so no login on it can succeed. The goal needs ${peer.name} to authenticate on a port left in auto.` };
  }
  if (link.dot1xAuthorized) return { authenticated: true, port };
  return { authenticated: false, reason: isDot1xSupplicant(peer.type)
    ? `${where} is under 802.1X control and ${peer.name} has not authenticated — ${dot1xNextStep(peer)}.`
    : `${where} is under 802.1X control and ${peer.name} cannot authenticate (it is not an 802.1X supplicant).` };
}

// Whether one authenticator end lets data through. force-authorized (the
// default / no 802.1X) always passes; force-unauthorized never; "auto" passes
// only after a successful EAP exchange (stored on the link as dot1xAuthorized).
function dot1xEndAuthorized(link: Link, info: Dot1xPortInfo | null): boolean {
  if (!info || info.mode === "force-authorized") return true;
  if (info.mode === "force-unauthorized") return false;
  return !!link.dot1xAuthorized;
}

// The 802.1X-controlled end of this link that currently holds it closed, or
// null when every controlled port authorises it (both ends of a switch↔switch
// link may be under port control).
function dot1xBlockingEnd(link: Link | null | undefined): Dot1xPortInfo | null {
  if (!link || link.wireless) return null;
  const a = getDevice(link.from), b = getDevice(link.to);
  const aEnd = dot1xPortEnd(link, a, b);
  if (!dot1xEndAuthorized(link, aEnd)) return aEnd;
  const bEnd = dot1xPortEnd(link, b, a);
  return dot1xEndAuthorized(link, bEnd) ? null : bEnd;
}

// Whether every 802.1X-controlled port on this link currently authorises it.
export function dot1xPortAuthorized(link: Link | null | undefined): boolean {
  return dot1xBlockingEnd(link) === null;
}

// MACsec (802.1AE) state of a link, from each end's per-peer config. "secured" =
// both ends agree on a key; "failed" = a must-secure end that cannot secure (a
// key/method mismatch, or a peer with no MACsec); "open" = no MACsec in play, or
// a should-secure end falling back to plaintext — a should-secure key or method
// mismatch is "open" (plaintext), never "failed". Two keying methods: a
// static pre-shared `cak` (both must match), or `derive` — keys bootstrapped
// from a successful 802.1X exchange on this link (MKA), so the link secures only
// once `link.dot1xAuthorized` is set. Live — tracks key edits and authentication.
export function macsecState(link: Link): "open" | "secured" | "failed" {
  const a = getDevice(link?.from), b = getDevice(link?.to);
  const aCfg = a?.config?.macsec?.[link?.to];
  const bCfg = b?.config?.macsec?.[link?.from];
  if (!aCfg && !bCfg) return "open";
  if (aCfg && bCfg) {
    const mustEither = aCfg.mode === "must" || bCfg.mode === "must";
    if (aCfg.derive && bCfg.derive)       // 802.1X-derived keys: secured once the port has authenticated
      return link.dot1xAuthorized ? "secured" : (mustEither ? "failed" : "open");
    if (aCfg.derive || bCfg.derive)        // one end derives, the other a static PSK — incompatible
      return mustEither ? "failed" : "open";
    return aCfg.cak === bCfg.cak ? "secured" : (mustEither ? "failed" : "open");   // pre-shared CAK: a should-secure mismatch falls back to plaintext
  }
  const cfg = aCfg || bCfg;            // only one end wants MACsec
  return cfg!.mode === "must" ? "failed" : "open";
}

// Why a link's MACsec is "failed", mirroring macsecState's branches — called
// only once macsecState has said so.
function macsecFailureDetail(link: Link): string {
  const a = getDevice(link.from), b = getDevice(link.to);
  const aCfg = a?.config?.macsec?.[link.to];
  const bCfg = b?.config?.macsec?.[link.from];
  if (aCfg && bCfg) {
    if (aCfg.derive && bCfg.derive) return "it keys from 802.1X and the port has not authenticated yet";
    if (aCfg.derive || bCfg.derive) return "one end derives its key from 802.1X, the other uses a static key";
    return "the two ends' pre-shared keys do not match";
  }
  const [strict, bare] = aCfg ? [a, b] : [b, a];
  return `${strict?.name ?? "one end"} requires MACsec but ${bare?.name ?? "its peer"} has none configured`;
}

// Which VLAN a host is in, as the switch it is cabled to has it NOW: the access
// VLAN of the port its cable is on (an unassigned port is VLAN 1). What a
// scenario's `vlan` goal asks (scenarios.ts). Isolation does not say this —
// two teams are just as isolated with their VLAN ids swapped over.
export type AccessVlan =
  | { state: "access"; port: string; vlan: number }
  | { state: "trunk"; port: string }
  | { state: "unmanaged" }
  | { state: "not-a-switch" }
  | { state: "not-cabled" };
export function switchAccessVlan(sw: Device, peer: Device): AccessVlan {
  const link = cableBetween(sw, peer);
  if (!link) return { state: "not-cabled" };
  const port = sw.type === "switch" ? switchPortOfLink(sw.id, link.id) : null;
  if (!port) return { state: "not-a-switch" };
  const view = switchVlanView(sw);
  if (!view.managed) return { state: "unmanaged" };
  if ((view.portModes[port] || "access") === "trunk") return { state: "trunk", port };
  return { state: "access", port, vlan: view.portVlans[port] || 1 };
}

// A router's interface on its cable to `peer` with this VLAN tag (null: the
// untagged parent) — as the router has it now, with the cable — or why there is
// none to speak of. What a scenario's `interface` goal asks: a connected route
// towards a host says some interface covers its address, not which.
export function routerInterfaceOn(router: Device, peer: Device, vlanTag: number | null): NamedRouterIface | "not-cabled" | null {
  const onCable = routerInterfacesWithNames(router, true).filter(i => i.peerId === peer.id);
  if (!onCable.length) return "not-cabled";
  return onCable.find(i => (i.config.vlanTag ?? null) === vlanTag) ?? null;
}

// Is the cable between two devices encrypted right now — and if not, why, in
// the learner's words. What a scenario's `macsec` goal asks (scenarios.ts): a
// ping across the link says it carries data, which a link with its key removed
// does too.
//
// A secured session also says HOW it was keyed: `derived` from the 802.1X
// exchange on the link (both ends `derive`), or `static` (a pre-shared key).
// macsecState tells the two apart to decide; this passes it on, because an
// exercise about keying MACsec from the login is not done by typing a key into
// both ends (release review V8).
export type MacsecKeying = "derived" | "static";
export function macsecSession(a: Device, b: Device): { secured: true; keying: MacsecKeying } | { secured: false; reason: string } {
  const link = state.links.find(l => (l.from === a.id && l.to === b.id) || (l.from === b.id && l.to === a.id));
  if (!link) return { secured: false, reason: `No cable joins ${a.name} and ${b.name}.` };
  const status = macsecState(link);
  if (status === "secured") return { secured: true, keying: a.config?.macsec?.[b.id]?.derive ? "derived" : "static" };
  if (status === "failed") return { secured: false, reason: `MACsec has not come up between ${a.name} and ${b.name}: ${macsecFailureDetail(link)}.` };
  const keyed = [a, b].filter(d => d.config?.macsec?.[d === a ? b.id : a.id]);
  const why = keyed.length === 0 ? "neither end has a MACsec key"
    : keyed.length === 1 ? `only ${keyed[0].name} has a key, and should-secure falls back to plaintext when the peer has none`
    : "the two ends do not agree on a key, and should-secure falls back to plaintext";
  return { secured: false, reason: `The ${a.name} ↔ ${b.name} link is not encrypted: ${why}.` };
}

// The console command a supplicant needs next: an identity first (`dot1x`
// refuses a host without one), then the exchange itself. The name is quoted the
// way the command line needs it, so a hostname with a space stays runnable.
function dot1xNextStep(peer: Device): string {
  const name = quoteArg(peer.name);
  return peer.config?.dot1x?.identity
    ? `run dot1x ${name} first`
    : `give it an identity with supplicant ${name} <identity> <password>, then run dot1x ${name}`;
}

// The ends of a link that spanning tree is not forwarding on: which side blocks.
// (Ports are matched by the numbers the tree itself uses, linkedPortsFor.)
export function stpHeldEnds(link: Link): { device: Device; port: string; info: StpPortInfo }[] {
  if (!link.stpBlocked) return [];
  return [link.from, link.to].flatMap(id => {
    const device = getDevice(id);
    const port = `Ethernet${linkedPortsFor(id).findIndex(p => p?.link.id === link.id) + 1}`;
    const info = device?.config?.stp?.ports?.[port];
    return device && info && info.state !== "forwarding" ? [{ device, port, info }] : [];
  });
}

function stpBlockDetail(link: Link): string {
  const held = stpHeldEnds(link);
  const waiting = held.find(end => end.info.state !== "blocking");
  if (waiting && held.every(end => end.info.state !== "blocking")) return `${waiting.device.name} ${waiting.port} is ${waiting.info.state}, and not yet forwarding`;
  const end = held.find(e => e.info.state === "blocking");
  return `${end ? `${end.device.name} ${end.port} is ` : ""}an alternate port, cut to break a switching loop`;
}

// Why this link drops DATA frames right now, in the learner's words — or null
// when it carries data. The single data-path gate, behind both frame-path
// chokepoints (findFirstHop / the engine transit step) and the l2Reachable
// path query RIP's neighbour discovery uses, so a drop names its
// real cause instead of "no link": an administratively down cable, a
// spanning-tree alternate port (cut to break a loop), a WiFi association that
// never authenticated, an unauthorized 802.1X port, or a MACsec link that could
// not be secured. Auth/EAPOL/BPDU control frames bypass it (the transit step's
// `ctrl` set). The common open link returns null without building a string.
export function linkDataBlockReason(link: Link | null | undefined): string | null {
  if (!link) return null;
  if (link.shutdown) return `${linkName(link)} is administratively down, so it carries no traffic`;
  if (link.stpBlocked) return `${linkName(link)} is blocked by spanning tree — ${stpBlockDetail(link)}`;
  if (link.wireless) {
    const why = wifiLinkBlockReason(link);
    if (why) return `${linkName(link)} never authenticated — ${why}`;
  }
  const port = dot1xBlockingEnd(link);
  if (port) {
    return port.mode === "force-unauthorized"
      ? `${port.sw.name} ${port.port} is 802.1X force-unauthorized, so it never carries data`
      : isDot1xSupplicant(port.peer.type)
        ? `${port.sw.name} ${port.port} is under 802.1X control and ${port.peer.name} has not authenticated — ${dot1xNextStep(port.peer)}`
        : `${port.sw.name} ${port.port} is under 802.1X control and ${port.peer.name} cannot authenticate (it is not an 802.1X supplicant)`;
  }
  if (macsecState(link) === "failed") return `${linkName(link)} failed MACsec — ${macsecFailureDetail(link)}`;
  return null;
}

// Boolean form of the gate: true = this link carries data right now.
export function linkAuthorizedForData(link: Link | null | undefined): boolean {
  return linkDataBlockReason(link) === null;
}

// Why a link from→to can't be created (null = allowed). Shared by addLink and
// the `link` console command so both reject — and explain — the same cases.
export function linkBlockReason(fromId: string, toId: string): string | null {
  if (fromId === toId) return "Cannot link a device to itself.";
  const exists = state.links.some(link =>
    (link.from === fromId && link.to === toId) || (link.from === toId && link.to === fromId));
  if (exists) return null; // re-linking is an idempotent no-op, not an error
  const { reject } = classifyLink(fromId, toId);
  if (reject) return reject;
  const taken = hostNicTaken(fromId) || hostNicTaken(toId);
  if (taken) return `${taken} has a single NIC and is already connected.`;
  return null;
}

// Cable two devices. Returns what happened instead of writing it to the status
// line: refused (and why), already linked, or made — with a warning for each
// requested port that could not be honoured (which, why, and where the cable
// went) and for a WiFi association that formed but cannot authenticate. Every
// front door (the Connect tool, the port picker, the `link` command, scripts,
// the API) shows the same result.
export function addLink(fromId: string, toId: string, fromPort?: number, toPort?: number): LinkResult {
  const from = getDevice(fromId), to = getDevice(toId);
  if (fromId === toId) return { ok: false, error: "Cannot link a device to itself.", warnings: [], created: false };
  if (!from || !to) return { ok: false, error: "No such device.", warnings: [], created: false };
  // A workstation group is cabled one wire per workstation (connectGroup).
  if (from.type === "group" || to.type === "group") return connectGroup(from, to);
  // A collapsed LAN is a drawing of a region, with no ports of its own: a cable
  // "to" it would be a cable to nothing — one end on a node that expanding the
  // LAN removes. (It was accepted from a switch, and answered "already linked"
  // from a router the LAN already drew a line to.)
  const lan = from.type === "lan" ? from : to.type === "lan" ? to : null;
  if (lan) {
    state.linkStartId = null;
    sync().render();
    return { ok: false, error: `${lan.name} is a collapsed LAN, not a device — expand it and connect ${(lan === from ? to : from).name} to a device inside it.`, warnings: [], created: false };
  }
  const existing = state.links.find(link =>
    (link.from === fromId && link.to === toId) || (link.from === toId && link.to === fromId)
  );
  if (existing) {
    // Re-linking is an idempotent no-op — but say so, and say when ports were
    // asked for that the existing cable does not sit on (they are not applied).
    state.linkStartId = null;
    linksChanged([]);
    sync().syncPanel();
    const warnings: string[] = [];
    const differs = (deviceId: string, requested: number | undefined) => {
      if (requested == null) return false;
      const name = linkPortName(existing, deviceId);
      return !name || Number(name.replace(/\D+/g, "") || 1) !== requested;
    };
    if (differs(fromId, fromPort) || differs(toId, toPort)) {
      const at = (device: Device) => `${device.name} ${linkPortName(existing, device.id) ?? "?"}`;
      warnings.push(`The requested ports were not applied: the cable stays on ${at(from)} ↔ ${at(to)} (unlink it first to move it).`);
    }
    return { ok: true, message: `${from.name} ↔ ${to.name} are already linked.`, warnings, link: existing, created: false };
  }
  const reason = linkBlockReason(fromId, toId);
  if (reason) {
    state.linkStartId = null;
    sync().render();
    return { ok: false, error: reason, warnings: [], created: false };
  }
  pushUndo();
  const { link, kept, warnings } = plugCable(from, to, fromPort, toPort);
  state.linkStartId = null;
  cablesChanged([fromId, toId], [link]);
  sync().syncPanel();
  return { ok: true, message: `Linked ${from.name} ↔ ${to.name}.${kept ? ` ${kept}` : ""}`, warnings, link, created: true };
}

// ─── One logical edit, one commit point ──────────────────────────────────────
// An edit to the cabling has four parts, and the order matters:
//
//   1. plan      work out what will change and whether it may (the callers);
//   2. refuse    or find nothing to do — before any undo point, so neither
//                history stack is touched;
//   3. apply     ONE undo point, then the primitives below, which change the
//                model and nothing else: no undo point, no view hook, nothing
//                derived recomputed;
//   4. reconcile cablesChanged, ONCE, when the model is whole again.
//
// A workstation group's cables used to be made by calling the public addLink
// once per workstation under a flag that suppressed only the undo point — so
// each cable still flushed the switch tables, recomputed the spanning tree and
// redrew the panel over a half-cabled group: 24 PCs, 24 tree runs, 24 partial
// panels (review X2). Composite edits now use the same primitives a single
// cable does, and reconcile once.

// Plug one cable in: the model change only. The caller has validated the two
// ends (linkBlockReason) and taken the undo point. Returns the cable, a
// sentence when a router port carried its configuration onto it, and a warning
// for each requested port that could not be honoured (which, why, and where
// the cable went) and for a WiFi association that formed but cannot
// authenticate.
function plugCable(from: Device, to: Device, fromPort?: number, toPort?: number): { link: Link; kept: string; warnings: string[] } {
  const { wireless } = classifyLink(from.id, to.id);
  // Persist a port number only when the caller CHOSE it and it can be
  // honoured (the picker or `link A B 4 1`) — portBlockReason is the one
  // answer to "is this port free?". An auto-assigned cable stays implicit —
  // it fills the lowest free slot and names densely per media (Ethernet1,
  // Serial1, …) — whereas a chosen port is pinned to its number in every
  // view. Storing the auto slot made every cable "explicit" in one shared
  // numbering space, so a router's first serial cable came out as Serial2.
  const refusedFrom = fromPort != null ? portBlockReason(from.id, to.id, fromPort) : null;
  const refusedTo = toPort != null ? portBlockReason(to.id, from.id, toPort) : null;
  const link: Link = {
    id: newId(),
    from: from.id,
    to: to.id,
    ...(fromPort != null && !refusedFrom ? { fromPort } : {}),
    ...(toPort != null && !refusedTo ? { toPort } : {}),
    ...(wireless ? { wireless: true } : {})
  };
  state.links.push(link);
  // A router port configured before it was cabled keeps that configuration.
  const kept = [adoptUncabledRouterPort(from, to, link), adoptUncabledRouterPort(to, from, link)].filter(Boolean).join(" ");
  const warnings: string[] = [];
  const landed = (device: Device) => `${device.name} ${linkPortName(link, device.id) ?? "the next free port"}`;
  if (refusedFrom) warnings.push(`${refusedFrom}, so the cable went to ${landed(from)} instead.`);
  if (refusedTo) warnings.push(`${refusedTo}, so the cable went to ${landed(to)} instead.`);
  // A wireless association with a wrong password forms but can't authenticate —
  // say so, so the learner knows why traffic won't pass (the join handshake will fail).
  if (wireless && !wifiLinkAuthenticated(link)) {
    const laptop = from.type === "laptop" ? from : to;
    warnings.push(`${laptop.name} associated but not authenticated — wrong WiFi password.`);
  }
  return { link, kept, warnings };
}

// Unplug cables: the model change only. A router port keeps its configuration
// when its cable goes, and each MAC that leaves the wire takes its ARP entries.
function unplugCables(gone: readonly Link[]): void {
  const ids = new Set(gone.map(link => link.id));
  const release = releaseRouterPorts(gone);
  state.links = state.links.filter(link => !ids.has(link.id));
  forgetArpEntries(new Set(gone.flatMap(link => [...orphanedIfaceMacs(link.from, link.to), ...orphanedIfaceMacs(link.to, link.from)])));
  release();
}

// The cabling changed and the model is whole again: reconcile, once. Redraw
// the lines and drop references to what has gone (syncView); tell the engine
// which cables came up, so unconfigured hosts on them boot their network
// config; then flush the learnt MACs on the affected L2 domains and recompute
// the spanning tree — a new cable renumbers implicit ports and can open or
// close a loop (linksChanged, which also re-renders). `deviceIds` are the ends
// of every cable added or removed; none means no cable changed, and nothing
// about the network is recomputed. The caller refreshes the panel afterwards.
function cablesChanged(deviceIds: readonly string[], up: readonly Link[] = []): void {
  syncView();
  if (_linkUp) for (const link of up) _linkUp(link.from, link.to);
  if (deviceIds.length) linksChanged([...new Set(deviceIds)]);
}

// A router port can be configured while nothing is plugged into it: the
// inspector's "not connected" rows and the shell's `interface EthernetN` store
// an entry keyed by the port's NAME (routerInterfaceForName), because there is
// no peer to key it by. When a cable then lands on that port, the port is the
// same port — so its entry is re-keyed to the new peer and carries its address,
// prefix, NAT role and MAC onto the cable. It used to be left behind: the
// cabled interface came up blank and the learner's address silently vanished
// from view. Returns a sentence for the link's result, or "" when the port had
// nothing configured. Called by addLink, inside its undo point.
function adoptUncabledRouterPort(router: Device, peer: Device, link: Link): string {
  if (router.type !== "router" || !router.config?.interfaces?.length) return "";
  const port = linkPortName(link, router.id);          // where the cable actually landed
  if (!port) return "";
  const entries = router.config.interfaces;
  // The port's own entry, plus any sub-interfaces parked on it when an earlier
  // cable was unplugged (releaseRouterPorts).
  const parked = entries.filter(entry => entry.peerId === "" && entry.name === port);
  if (!parked.length) return "";
  const configured = parked.filter(entry => entry.ipv4Address || entry.natRole || entry.vlanTag != null);
  if (!configured.length) {
    // Nothing was configured on it: drop the empty placeholder.
    router.config.interfaces = entries.filter(entry => !parked.includes(entry));
    return "";
  }
  // What the port showed a moment ago wins over a stale entry (same VLAN) left
  // by an earlier cable to the same peer.
  const tags = new Set(configured.map(entry => entry.vlanTag ?? null));
  router.config.interfaces = entries.filter(entry =>
    configured.includes(entry) || !(parked.includes(entry) || (entry.peerId === peer.id && tags.has(entry.vlanTag ?? null))));
  for (const entry of configured) { entry.peerId = peer.id; entry.name = ""; }
  const base = configured.find(entry => entry.vlanTag == null);
  const subs = configured.filter(entry => entry.vlanTag != null);
  const kept = [
    base?.ipv4Address ? `its address ${base.ipv4Address}/${prefixOf(base)}` : "",
    base?.natRole ? `its NAT ${base.natRole} role` : "",
    subs.length ? `${subs.length === 1 ? "its sub-interface" : "its sub-interfaces"} ${subs.map(s => `.${s.vlanTag}`).join(", ")}` : "",
  ].filter(Boolean).join(" and ");
  return `${router.name} ${port} keeps ${kept}.`;
}

// ── The other direction: a cable leaves a router port ────────────────────────
// A router interface's configuration belongs to the PORT, not to whatever is
// plugged into it: pull the cable and a real router still shows the address on
// that (now down) interface. The stored entry is keyed by its peer while
// cabled, so when the cable goes it is re-keyed to the port's NAME — the form
// an unplugged port's entry has (routerInterfaceForName), the one the
// inspector's "not connected" row shows, and the one addLink adopts when a
// cable lands on the port again. It used to stay keyed by the departed peer:
// the port read "unassigned", the address came back only if that same device
// was re-cabled, and a save dropped it.
//
// Call BEFORE removing `links`; call the returned function AFTER. The two-step
// shape is forced by the naming: implicit (auto-assigned) cables number
// densely, so removing one renumbers the rest — the port that ends up free is
// found by comparing the cabled port names before and after.
function releaseRouterPorts(links: readonly Link[]): () => void {
  const baseName = (name: string) => name.split(".")[0];
  const cabledPorts = (router: Device) => new Map(routerInterfacesWithNames(router, true).map(i => [i.peerId, baseName(i.name)] as const));
  const held = new Map<string, { router: Device; before: Map<string, string>; peers: string[] }>();
  for (const link of links) {
    if (!isPhysicalLink(link)) continue;
    for (const [routerId, peerId] of [[link.from, link.to], [link.to, link.from]]) {
      const router = getDevice(routerId);
      if (router?.type !== "router") continue;
      const entry = held.get(routerId) ?? { router, before: cabledPorts(router), peers: [] };
      entry.peers.push(peerId);
      held.set(routerId, entry);
    }
  }
  const order = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  return () => {
    for (const { router, before, peers } of held.values()) {
      if (!getDevice(router.id) || !router.config?.interfaces?.length) continue;   // the router itself went
      const after = new Set(cabledPorts(router).values());
      // Ports that were cabled and no longer are, paired with the peers that
      // left in port order (one cable is the usual case: one port, one peer).
      const freed = [...new Set(before.values())].filter(name => !after.has(name)).sort(order);
      const gone = peers.filter(peerId => before.has(peerId) && !cabledPorts(router).has(peerId))
        .sort((a, b) => order(before.get(a)!, before.get(b)!));
      gone.forEach((peerId, index) => {
        const port = freed[index];
        if (!port) return;
        const mine = router.config.interfaces!.filter(entry => entry.peerId === peerId);
        const configured = mine.filter(entry => entry.ipv4Address || entry.natRole || entry.vlanTag != null);
        // Anything already stored under this port's name is stale (the port was
        // occupied until now); an entry with nothing configured is not kept.
        router.config.interfaces = router.config.interfaces!.filter(entry =>
          configured.includes(entry) || !(mine.includes(entry) || (entry.peerId === "" && entry.name === port)));
        for (const entry of configured) {
          entry.peerId = "";
          entry.name = port;
          entry.arpTable = [];        // its neighbours were on the cable that left
        }
        // A shell sitting in config-if on this interface stays on it: the port
        // is the same port, now unplugged and addressed by name. (It used to be
        // thrown back to configuration mode, mid-edit.)
        for (const session of state.terminalSessions) {
          if (session.deviceId !== router.id || session.mode !== "interface" || session.interfacePeerId !== peerId) continue;
          session.interfacePeerId = null;
          session.interfaceName = port;
          const shown = session.interfaceVlanTag != null ? `${port}.${session.interfaceVlanTag}` : port;
          appendSessionLine(session, { kind: "muted", text: `% ${shown} is no longer cabled — still configuring it. It stays down, with no connected route, until a cable is plugged in.` });
        }
      });
    }
  };
}

// ─── Port occupancy ───────────────────────────────────────────────────────────
//
// ONE answer to "which numbered ports of this device are in use?", shared by
// addLink, the `link` command, the port picker and (through linkPortName) the
// script export. It counts EVERY physical cable — pinned or implicit — exactly
// as the naming functions number them, and it is media-aware: a router numbers
// its Ethernet and serial ports separately, so Ethernet3 and Serial3 are two
// different ports.
//
// Three checks used to disagree. portTaken/nextAvailablePort counted only
// pinned cables, so `link SW1 PC2 1` landed on the port an implicit cable
// already held, shifted that host along and handed its VLAN to the newcomer
// (review R28). They also kept one number space per device, so with Ethernet3
// pinned the picker still offered Serial3 and choosing it produced Serial1
// (R29). And the script export invented a port for an unpinned end (R32).

export type PortMedia = "ethernet" | "serial";

// The kind of port a cable from `deviceId` to `peerId` uses at the `deviceId`
// end: serial between two routers, Ethernet otherwise — the same rule
// routerInterfacesWithNames names by. Only a router has two kinds.
export function portMediaFor(deviceId: string, peerId: string): PortMedia {
  return getDevice(deviceId)?.type === "router" && getDevice(peerId)?.type === "router" ? "serial" : "ethernet";
}

// How many ports of this kind the device has.
function portCapacity(device: Device, media: PortMedia): number {
  if (device.type === "router") {
    return media === "serial"
      ? clampRouterPortCount(device.config?.serialPorts ?? 4)
      : clampRouterPortCount(device.config?.ethernetPorts ?? defaultPortCount("router"));
  }
  if (media === "serial") return 0;
  if (hasSingleNic(device.type)) return 1;
  return defaultPortCount(device.type) > 0 ? wiredPortCapacity(device) : MAX_PHYSICAL_PORT;
}

function portLabel(device: Device, media: PortMedia, port: number): string {
  if (hasSingleNic(device.type)) return "eth0";
  return `${media === "serial" ? "Serial" : "Ethernet"}${port}`;
}

// The ports of one kind in use on a device, as port number → the peer cabled
// there. Read from the same views that NAME the ports (routerInterfacesWithNames
// for a router, linkedPortsFor's slots otherwise), so "occupied" can never
// disagree with what the inspector and terminal show.
export function occupiedPorts(deviceId: string, media: PortMedia = "ethernet"): Map<number, Device | null> {
  const taken = new Map<number, Device | null>();
  const device = getDevice(deviceId);
  if (!device) return taken;
  if (device.type === "router") {
    for (const iface of routerInterfacesWithNames(device, true)) {
      if (iface.type !== media) continue;
      const n = Number(iface.name.replace(/\..*$/, "").replace(/\D+/g, ""));
      if (n) taken.set(n, iface.peer ?? null);
    }
    return taken;
  }
  if (media !== "ethernet") return taken;
  const ports = linkedPortsFor(deviceId);
  if (hasSingleNic(device.type)) {
    const only = ports.find((port) => port);
    if (only) taken.set(1, only.peer ?? null);
    return taken;
  }
  // A wireless association is not a wired port (as in switchInterfacesWithNames).
  ports.filter((port) => !port?.link?.wireless).forEach((port, index: number) => {
    if (port) taken.set(index + 1, port.peer ?? null);
  });
  return taken;
}

// Why a cable from `deviceId` to `peerId` cannot take `port` at the `deviceId`
// end — or null when the port exists and is free. The reason is written for the
// learner: the `link` command prints it when a requested port is not honoured.
export function portBlockReason(deviceId: string, peerId: string, port: number): string | null {
  const device = getDevice(deviceId);
  if (!device) return "No such device.";
  const media = portMediaFor(deviceId, peerId);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PHYSICAL_PORT) return `${device.name} has no port ${port}`;
  const capacity = portCapacity(device, media);
  if (port > capacity) {
    if (hasSingleNic(device.type)) return `${device.name} has a single NIC (eth0), so it has no port ${port}`;
    const kind = device.type === "router" ? (media === "serial" ? "serial " : "Ethernet ") : "";
    return `${device.name} has ${capacity} ${kind}port${capacity === 1 ? "" : "s"}, so there is no ${portLabel(device, media, port)}`;
  }
  const taken = occupiedPorts(deviceId, media);
  if (taken.has(port)) {
    const peer = taken.get(port);
    return `${device.name} ${portLabel(device, media, port)} is already cabled${peer ? ` to ${peer.name}` : ""}`;
  }
  return null;
}

// The name of the port a cable occupies at one of its ends — "Ethernet3",
// "Serial1", "eth0" — as the inspector and terminal show it. Null for a
// wireless association, or a cable past the device's capacity.
export function linkPortName(link: Link, deviceId: string): string | null {
  const device = getDevice(deviceId);
  if (!device || link.wireless) return null;
  if (device.type === "router") {
    const iface = routerInterfacesWithNames(device, true).find((i) => i.link?.id === link.id);
    return iface ? iface.name.replace(/\..*$/, "") : null;
  }
  if (hasSingleNic(device.type)) return "eth0";
  const index = linkedPortsFor(deviceId).filter((port) => !port?.link?.wireless).findIndex((port) => port?.link?.id === link.id);
  return index >= 0 ? `Ethernet${index + 1}` : null;
}

// Remove a link by id. Returns true if one was removed (removeLink says why not).
export function deleteLink(linkId: string): boolean {
  const gone = state.links.find(l => l.id === linkId);
  return !!gone && removeLink(gone).ok;
}

// Remove what a link stands for. A cable is unplugged. A workstation group's
// line unplugs every cable behind it, as one undo point. A collapsed LAN's line
// is refused (linkTarget): erasing the drawing would leave the cable in place.
export function removeLink(gone: Link): MutationResult {
  const linkId = gone.id;
  const target = linkTarget(gone);
  if (target.kind === "region") return { ok: false, error: regionRefusal(target), warnings: [] };
  const name = `${getDevice(gone.from)?.name ?? gone.from} ↔ ${getDevice(gone.to)?.name ?? gone.to}`;
  // A cable is one cable; a group's line is every cable behind it. Either way
  // it is one edit: one undo point, the cables unplugged, one reconciliation —
  // which also deselects the link, since it is no longer there, and renumbers
  // later implicit ports (flush the learnt MACs) and can unblock a redundant
  // cable that survives (spanning tree).
  const cables = target.kind === "bundle" ? target.cables : [gone];
  pushUndo();
  unplugCables(cables);
  cablesChanged(cables.flatMap(cable => [cable.from, cable.to]));
  sync().syncPanel();
  sync().render();
  return { ok: true, message: target.kind === "bundle" ? `Unlinked ${name} (${cables.length} ${plural(cables.length, "cable")}).` : `Unlinked ${name}.`, warnings: [] };
}

// ─── Shared state mutators: admin status, power, switch management ────────────
// Each of these had two or three hand-written copies — the canvas gesture, the
// inspector control, the console command — that disagreed about what to
// recompute afterwards: the inspector's Managed toggle and both power buttons
// skipped the spanning tree, so stale "blocked" dashes, root badges and port
// roles stayed on screen until the next run (review R46). Every front door now
// calls the one mutator, which recomputes BEFORE the panel re-renders.

// Take a cable out of service (shut) or put it back (no shut). Pointed at a
// workstation group's line, it applies to EVERY cable behind the line, as one
// change — the line itself holds no state, so setting a flag on it changed a
// drawing while the cables carried on (review D11). Pointed at a collapsed
// LAN's line, it is refused.
export function setLinkShutdown(link: Link, down: boolean): MutationResult {
  const target = linkTarget(link);
  if (target.kind === "region") return { ok: false, error: regionRefusal(target), warnings: [] };
  if (target.kind === "bundle") {
    const { cables } = target;
    const subject = `${linkName(link)}: ${cables.length === 1 ? "its cable is" : cables.length === 2 ? "both cables are" : `all ${cables.length} cables are`}`;
    const changing = cables.filter(cable => !!cable.shutdown !== down);
    if (!changing.length) return { ok: true, message: `${subject} already ${down ? "administratively down (shut)" : "up"}.`, warnings: [] };
    pushUndo();
    for (const cable of changing) { if (down) cable.shutdown = true; else delete cable.shutdown; }
    linksChanged([...new Set(changing.flatMap(cable => [cable.from, cable.to]))]);
    sync().syncPanel();
    return { ok: true, message: `${subject} now ${down ? "administratively down (shut)" : "up (no shut)"}.`, warnings: [] };
  }
  const name = linkName(link);
  if (!!link.shutdown === down) return { ok: true, message: `${name} is already ${down ? "administratively down (shut)" : "up"}.`, warnings: [] };
  pushUndo();
  if (down) link.shutdown = true; else delete link.shutdown;
  // A shut port's learnt MACs are gone (it carries nothing), and a shut
  // redundant link lets the spanning tree re-open the other — flush, recompute
  // and redraw first, so the panel shows the tree as it now stands.
  linksChanged([link.from, link.to]);
  sync().syncPanel();
  return { ok: true, message: `${name} is now ${down ? "administratively down (shut)" : "up (no shut)"}.`, warnings: [] };
}

// Flip a link's admin status (shut ⇄ up) and select it. Returns what happened
// — for the status line — or null if there is no such link. Backs the canvas
// double-click gesture. A group's line with every cable shut comes back up;
// with none or only some shut, the rest are shut (a mixed line is made whole).
export function toggleLinkShutdown(linkId: string): MutationResult | null {
  const link = state.links.find(l => l.id === linkId);
  if (!link) return null;
  const target = linkTarget(link);
  const isDown = target.kind === "cable" ? !!link.shutdown : target.cables.every(cable => cable.shutdown);
  const result = setLinkShutdown(link, !isDown);   // takes the undo point first, so undo also restores the selection
  state.selectedLinkId = link.id;
  state.selectedId = null;
  state.configuringId = null;
  sync().syncPanel();
  sync().render();
  return result;
}

// Power a device on or off. A powered-off switch leaves the spanning tree (and
// a powered-on one rejoins it), so the tree is recomputed — which also redraws.
// Power state only: an unconfigured host stays "unassigned" until the
// simulation is started (Play boots it via animated DHCP).
export function setDevicePower(device: Device, on: boolean): MutationResult {
  if (device.type === "group") {
    // A group has no power of its own: the switch is thrown on every workstation.
    const changing = groupMembers(device).filter(member => !member.poweredOff !== on);
    if (!changing.length) return { ok: true, message: `Every workstation in ${device.name} is already powered ${on ? "on" : "off"}.`, warnings: [] };
    pushUndo();
    for (const member of changing) { member.poweredOff = !on; closeListenersOf(member.id); }
    sync().recomputeStp();
    sync().syncPanel();
    sync().syncTerminal();
    return { ok: true, message: `${changing.length} ${plural(changing.length, "workstation")} in ${device.name} powered ${on ? "on" : "off"}.`, warnings: [] };
  }
  if (!device.poweredOff === on) return { ok: true, message: `${device.name} is already powered ${on ? "on" : "off"}.`, warnings: [] };
  pushUndo();
  device.poweredOff = !on;
  closeListenersOf(device.id);
  sync().recomputeStp();
  sync().syncPanel();
  sync().syncTerminal();
  return { ok: true, message: `${device.name} powered ${on ? "on" : "off"}.`, warnings: [] };
}

// ── Which VLANs a switch port carries, and what was learnt on it ─────────────
// Does a managed switch's port carry the VLAN? ONE statement of the rule, for
// the forwarding decision (handlers/switch.ts — flooding and known unicast
// alike), for the reachability walk (simulation.ts) and for what a port edit
// invalidates (below). A trunk carries any allowed VLAN (an empty allowed list
// = all); an access port carries the one it is assigned to (default 1). An
// unmanaged switch has no VLANs: every port carries everything.
//
// The rule is `vlanViewCarries`, over a switch's VLAN settings read ONCE
// (`switchVlanView`) — the forwarding path asks it for every port of every
// frame, and re-reading the settings per port made a managed flood several
// times slower. `switchPortCarries` is the one-off form.
export interface SwitchVlanView {
  managed: boolean;
  portModes: ReturnType<typeof normalisePortModes>;
  portVlans: ReturnType<typeof normalisePortVlans>;
  trunkAllowed: ReturnType<typeof normaliseTrunkAllowedVlans>;
}
export function switchVlanView(sw: Device): SwitchVlanView {
  const config = sw.config;
  const managed = Boolean(config?.managed);
  return {
    managed,
    portModes: managed ? normalisePortModes(config.portModes || {}) : {},
    portVlans: managed ? normalisePortVlans(config.portVlans || {}) : {},
    trunkAllowed: managed ? normaliseTrunkAllowedVlans(config.trunkAllowedVlans || {}) : {},
  };
}
export function vlanViewCarries(view: SwitchVlanView, portName: string, vlan: number): boolean {
  if (!view.managed) return true;
  if ((view.portModes[portName] || "access") === "trunk") {
    const allowed = view.trunkAllowed[portName];
    return !(allowed && allowed.length > 0 && !allowed.includes(vlan));
  }
  return (view.portVlans[portName] || 1) === vlan;
}
export function switchPortCarries(sw: Device, portName: string, vlan: number): boolean {
  return vlanViewCarries(switchVlanView(sw), portName, vlan);
}

// A port's VLAN membership, mode or trunk settings changed: what the switch had
// learnt there described the port as it WAS. Forget the learnt entries on
// `port`, and any learnt entry anywhere whose port no longer carries its VLAN (a
// removed VLAN, a narrowed trunk). Pass `null` for only that second, exact
// check; pass nothing to forget every learnt entry (the whole switch changed
// kind: managed ↔ unmanaged). Real switches flush a port's addresses when
// its membership changes; here it also stands in for ageing. STATIC entries are
// configuration and stay. Without this a learnt entry sent known unicast into
// the port's NEW VLAN (review D09) — the forwarding path now refuses that too,
// so this is what keeps `show mac address-table` honest. Model only: the
// caller owns the undo point.
export function forgetLearntMacs(sw: Device, port?: string | null): void {
  const table = sw.config?.macTable;
  if (!Array.isArray(table) || !table.length) return;
  const view = switchVlanView(sw);
  sw.config.macTable = table.filter(entry => {
    if (entry.type === "STATIC") return true;
    if (port === undefined || entry.port === port) return false;
    return !entry.vlan || vlanViewCarries(view, entry.port, Number(entry.vlan));
  });
}

// Turn a switch's management plane on or off (VLANs, STP, port security need
// it). Only a managed switch runs spanning tree, so the tree is recomputed.
export function setSwitchManaged(device: Device, managed: boolean): MutationResult {
  if (device.type !== "switch") return { ok: false, error: `${device.name} is not a switch.`, warnings: [] };
  if (!!device.config?.managed === managed) return { ok: true, message: `${device.name} is already ${managed ? "managed" : "unmanaged"}.`, warnings: [] };
  pushUndo();
  ensureConfig(device);
  device.config.managed = managed;
  forgetLearntMacs(device);   // entries learnt with (or without) VLANs describe the other kind of switch
  sync().recomputeStp();
  sync().syncPanel();
  sync().syncTerminal();   // an unmanaged switch has no CLI
  return { ok: true, message: `${device.name} is now ${managed ? "managed" : "unmanaged"}.${managed ? "" : unmanagedNote(device)}`, warnings: [] };
}

// What turning management off does to what the switch holds, said only when
// there is something to say. Off suspends; it does not erase (review R6) — and
// it suspends the MANAGEMENT settings, each named: the message used to say
// "VLAN, port and spanning-tree settings … do not apply", and 802.1X port
// control is a port setting that goes on applying (consolidation review 2). It
// is the port's access control, not part of the management plane, and labs rely
// on it on an unmanaged switch; so the message says which ports still enforce it.
function unmanagedNote(device: Device): string {
  const held = suspendedSwitchSettings(device.config);
  const kinds = [
    held.vlans || held.portVlans ? "VLAN membership" : "",
    held.portModes || held.trunkAllowedVlans || held.trunkNativeVlans ? "trunk" : "",
    held.stp ? "spanning-tree" : "",
    held.mirror ? "mirroring" : "",
  ].filter(Boolean);
  const list = kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}` : kinds[0];
  const kept = kinds.length ? ` Its ${list} settings are kept, but do not apply until management is on again.` : "";
  const controlled = Object.entries(device.config?.portAuth || {})
    .filter(([, mode]) => mode !== "force-authorized")
    .sort(([a], [b]) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")))
    .map(([port, mode]) => `${port} (${mode})`);
  const auth = controlled.length ? ` 802.1X port control is not part of management and stays in force: ${controlled.join(", ")}.` : "";
  return `${kept}${auth}`;
}

// Delete what is selected. Returns a result only when there is something to
// say that the redraw does not already show — a refusal.
export function deleteSelection(): MutationResult | void {
  // A selected link deletes first (devices and links are mutually exclusive).
  if (!state.selectedId && state.selectedLinkId) {
    const link = state.links.find(l => l.id === state.selectedLinkId);
    const result = link && removeLink(link);
    return result && !result.ok ? result : undefined;
  }
  if (!state.selectedId) return;
  const selected = getDevice(state.selectedId);
  if (selected?.type === "lan") {
    expandLan(selected);
    return;
  }
  pushUndo();
  const id = state.selectedId;
  // A workstation group is deleted with the workstations it stands for.
  const ids = selected?.type === "group" ? [id, ...groupMembers(selected).map(member => member.id)] : [id];
  const neighbours = removeDevices(ids);
  state.selectedId = null;
  state.configuringId = null;
  state.linkStartId = null;
  dropTerminalSessions(ids); // a deleted device's session tab goes with it
  sync().syncPanel();
  sync().syncTerminal();
  linksChanged(neighbours);   // renumbered ports; removing a switch/link can change which ports block
}

// Take devices and their cables out of the network: the shared body of Delete
// (one device, or a workstation group with its members) and of shrinking a
// group. No undo point and no view sync — the caller owns both. Returns the
// surviving devices that lost a cable.
function removeDevices(ids: readonly string[]): string[] {
  const gone = new Set(ids);
  // Their neighbours lose a cable each — their learnt MACs are invalidated by the caller.
  const leaving = state.links.filter(link => gone.has(link.from) || gone.has(link.to));
  const neighbours = [...new Set(leaving.flatMap(link => [link.from, link.to]).filter(peer => !gone.has(peer)))];
  const release = releaseRouterPorts(leaving);
  state.links = state.links.filter(link => !gone.has(link.from) && !gone.has(link.to));
  // Each device's own MACs leave the wire, and so does each neighbouring
  // router interface that was cabled to it.
  const macs = new Set<string>();
  for (const id of ids) {
    const device = getDevice(id);
    if (!device) continue;
    for (const mac of macsOwnedBy(device)) macs.add(mac);
    for (const peer of neighbours) for (const mac of orphanedIfaceMacs(peer, id)) macs.add(mac);
  }
  forgetArpEntries(macs, ids[0]);
  state.devices = state.devices.filter(device => !gone.has(device.id));
  release();   // each neighbouring router's port keeps its configuration
  syncView();   // a deleted member leaves its group; a deleted switch takes the aggregate line
  return neighbours;
}

// Every MAC address `device` answers to on the wire: its NIC, each router
// interface, and the derived MAC a device without a configured one presents
// (the internet cloud's gateway MAC, a switch's bridge MAC).
export function macsOwnedBy(device: Device): string[] {
  const macs = [deriveMac(device.id)];
  if (device.config?.macAddress) macs.push(normaliseMacAddress(device.config.macAddress));
  for (const iface of device.config?.interfaces ?? []) if (iface.macAddress) macs.push(normaliseMacAddress(iface.macAddress));
  return macs;
}

// The MACs a device presents on a cable right now: none when it has no cable;
// otherwise its NIC (or derived) MAC, and for a router only the interfaces
// whose peer it is still cabled to. A router interface left behind when its
// cable is moved keeps its MAC in the config, but nothing answers to it on the
// wire — re-cabling the port creates a fresh interface with a new MAC.
export function liveMacsOf(device: Device): string[] {
  const links = linksFor(device.id);
  if (!links.length) return [];
  const peers = new Set(links.map(link => link.from === device.id ? link.to : link.from));
  const macs = [deriveMac(device.id)];
  if (device.config?.macAddress) macs.push(normaliseMacAddress(device.config.macAddress));
  for (const iface of device.config?.interfaces ?? []) {
    if (iface.macAddress && peers.has(iface.peerId)) macs.push(normaliseMacAddress(iface.macAddress));
  }
  return macs;
}

// The MACs of `routerId`'s interfaces facing `peerId` once no cable joins the
// two any more (call after the link is removed). Empty for a non-router, or
// while another cable to the same peer survives.
function orphanedIfaceMacs(routerId: string, peerId: string): string[] {
  const router = getDevice(routerId);
  const ifaces = router?.config?.interfaces;
  if (!ifaces?.length) return [];
  if (state.links.some(l => (l.from === routerId && l.to === peerId) || (l.to === routerId && l.from === peerId))) return [];
  return ifaces.filter(iface => iface.peerId === peerId && iface.macAddress).map(iface => normaliseMacAddress(iface.macAddress));
}

// MACs that just left the wire — a deleted device's, or a router interface's
// whose cable was removed (with the device, or on its own) — take every ARP
// entry pointing at them (a host's cache, each router interface's) with them.
// This is the simulator's stand-in for ARP ageing — the simulation has no clock
// to age entries out — and without it the device that now holds the address
// (a replacement device, or the router's re-cabled port with its new MAC) is
// never reached: the stale entry addresses the frames to a MAC no router takes
// up. Undoable with the delete (the snapshot holds the tables).
function forgetArpEntries(gone: Set<string>, skipId?: string): void {
  if (!gone.size) return;
  const keep = (entry: { macAddress: string }) => !gone.has(normaliseMacAddress(entry.macAddress));
  for (const device of state.devices) {
    if (device.id === skipId || !device.config) continue;
    if (device.config.arpTable?.length) device.config.arpTable = device.config.arpTable.filter(keep);
    for (const iface of device.config.interfaces ?? []) if (iface.arpTable?.length) iface.arpTable = iface.arpTable.filter(keep);
  }
}

// An IPv4 address is put on (or taken off) a host's card or a router interface:
// the ONE place it is — the shell's `ip addr`, the console's `ip` / `interface`,
// the inspector fields, a DHCP lease, the APIPA fallback. When the address
// CHANGES, the old address is no longer at that card, so every ARP entry on
// another device that says it is goes with it (an entry for the same address
// at a DIFFERENT card — a duplicate address elsewhere — is someone else's and
// stays). Like setMacAddress and a deleted device, this stands in for ageing:
// the simulation has no clock, so without it a neighbour kept reaching a
// gateway at the address it USED to have — a router's interface renumbered
// from .1 to .254 still routed for hosts pointing at .1, until their caches
// were cleared by hand, when the same network suddenly stopped working. Found
// by step 3's exit test (tests/warm-cold.test.ts: a warm network must behave as
// the same network started cold). Model only — the caller owns the undo point.
export function assignIpv4(holder: { ipv4Address?: string; macAddress?: string }, ip: string, mac: string | undefined = holder.macAddress): void {
  const old = holder.ipv4Address || "";
  holder.ipv4Address = ip;
  const card = normaliseMacAddress(mac || "");
  if (!old || old === ip || !card) return;
  const keep = (entry: ArpEntry) => !(entry.ipv4Address === old && normaliseMacAddress(entry.macAddress) === card);
  for (const device of state.devices) {
    if (!device.config) continue;
    if (device.config.arpTable?.length) device.config.arpTable = device.config.arpTable.filter(keep);
    for (const iface of device.config.interfaces ?? []) if (iface.arpTable?.length) iface.arpTable = iface.arpTable.filter(keep);
  }
}

// A network card's address changes. The ONE place it does (the console's `mac`,
// the shell's `ip link set … address`, and through that the inspector field), so
// what the rest of the network had learnt about the old address goes with it:
// every ARP entry pointing at it, and every switch's learnt entry for it. As
// with a deleted device this stands in for ageing — the simulation has no clock
// — and without it a neighbour kept sending to an address no card holds, which
// the card now rightly drops (review D08; hostNicDropsForeign), so the host
// would be unreachable until someone cleared the cache by hand. The device's
// own cache is left alone: its neighbours have not changed. Model only — the
// caller owns the undo point and the redraw. True when the address changed.
export function setMacAddress(device: Device, mac: string): boolean {
  ensureConfig(device);
  const old = normaliseMacAddress(device.config.macAddress || "");
  const next = normaliseMacAddress(mac);
  if (old === next) return false;
  device.config.macAddress = next;
  if (!old) return true;
  forgetArpEntries(new Set([old]), device.id);
  for (const bridge of state.devices) {
    const table = bridge.config?.macTable;
    if (Array.isArray(table) && table.length) bridge.config.macTable = table.filter(e => e.type === "STATIC" || normaliseMacAddress(e.macAddress) !== old);
  }
  return true;
}

// Returns the id of the scenario that ended with the network, or null — the
// surface that called it says so (the console's `clear`, the ribbon's Clear).
export function clearNetwork(): string | null {
  // Tear down any active run BEFORE the topology it references disappears —
  // the same stop-before-replace order applyConfigWithoutUndo follows. Without
  // it the animation loop kept running against deleted devices (status stuck
  // on "running", a transit pointing at a missing link).
  _stopSimulation?.();
  const endedScenarioId = state.activeScenarioId;
  if (state.devices.length || state.links.length || endedScenarioId) pushUndo();
  // A scenario is its network: with the network gone there is nothing left for
  // its goal to check, so it ends too — like every other replacement of the
  // network (a topology load, an import). The undo point above carries it, so
  // one Undo brings back both.
  state.activeScenarioId = null;
  state.devices = [];
  state.links = [];
  state.selectedId = null;
  state.selectedLinkId = null;
  state.configuringId = null;
  state.linkStartId = null;
  state.panDrag = null;
  dropTerminalSessions();
  // The captures referenced the now-deleted devices/links — drop the archive
  // and refresh the sim-log pane so its capture bar/list don't dangle.
  resetCaptureState();
  state.nameCounters = freshNameCounters();
  sync().syncPanel();
  sync().syncTerminal();
  sync().syncSimLog();
  sync().syncScenarioPanel();
  sync().render();
  return endedScenarioId;
}

export function moveDevice(device: Device, x: number, y: number): void {
  device.x = x;
  device.y = y;
  sync().render();
}

export function findDeviceAt(point: { x: number; y: number }): Device | null {
  for (let i = state.devices.length - 1; i >= 0; i--) {
    const device = state.devices[i];
    if (device.hidden) continue;
    if (
      point.x >= device.x - device.width / 2 &&
      point.x <= device.x + device.width / 2 &&
      point.y >= device.y - device.height / 2 &&
      point.y <= device.y + device.height / 2
    ) {
      return device;
    }
  }
  return null;
}

export function findLinkAt(point: { x: number; y: number }): Link | null {
  const threshold = 14;
  for (const link of state.links) {
    if (link.hidden) continue;
    const from = getDevice(link.from);
    const to = getDevice(link.to);
    if (!from || !to || from.hidden || to.hidden) continue;
    const dist = pointToSegmentDistance(point.x, point.y, from.x, from.y, to.x, to.y);
    if (dist <= threshold) return link;
  }
  return null;
}

function pointToSegmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// --- O(1) lookup indexes, lazily rebuilt when state.devices/state.links change.
// Staleness is detected by array identity + length: every add/remove either
// reassigns the array (filter/=) or pushes (length change), and device ids /
// link endpoints are stable. In-place field changes (config, hidden, port) are
// seen through the cached object references, so they need no invalidation —
// which is why the adjacency keeps ALL links and callers filter `hidden`.
//
// INVARIANT: never replace an element in place (e.g. splice one out and push a
// different one) — same ref + same length would silently serve a stale index.
// Mutators must either reassign the array or only push/pop.
let _deviceIndex = new Map<string, Device>();
let _deviceRef: Device[] | null = null;
let _deviceLen = -1;

function deviceIndex(): Map<string, Device> {
  if (_deviceRef !== state.devices || _deviceLen !== state.devices.length) {
    _deviceIndex = new Map(state.devices.map(device => [device.id, device]));
    _deviceRef = state.devices;
    _deviceLen = state.devices.length;
  }
  return _deviceIndex;
}

let _linkAdjacency = new Map<string, Link[]>();
let _linkRef: Link[] | null = null;
let _linkLen = -1;

export function linksFor(id: string): Link[] {
  if (_linkRef !== state.links || _linkLen !== state.links.length) {
    const adjacency = new Map<string, Link[]>();
    const add = (key: string, link: Link) => {
      const list = adjacency.get(key);
      if (list) list.push(link); else adjacency.set(key, [link]);
    };
    for (const link of state.links) {
      add(link.from, link);
      add(link.to, link);
    }
    _linkAdjacency = adjacency;
    _linkRef = state.links;
    _linkLen = state.links.length;
  }
  return _linkAdjacency.get(id) ?? [];
}

export function getDevice(id: string | null): Device | undefined {
  return id == null ? undefined : deviceIndex().get(id);
}

let _linkByIdIndex = new Map<string, Link>();
let _linkByIdRef: Link[] | null = null;
let _linkByIdLen = -1;

// O(1) link-by-id lookup, lazily rebuilt on the same (ref, length) signal as the
// adjacency index. Replaces per-frame `state.links.find(l => l.id === …)` scans.
export function linkById(id: string): Link | undefined {
  if (_linkByIdRef !== state.links || _linkByIdLen !== state.links.length) {
    _linkByIdIndex = new Map(state.links.map(l => [l.id, l]));
    _linkByIdRef = state.links;
    _linkByIdLen = state.links.length;
  }
  return _linkByIdIndex.get(id);
}

// A link's display name: the user-given name, or the endpoint combo (which
// follows device renames automatically). Used by the link inspector and the
// packet list's Link column.
export function linkName(link: Link): string {
  if (link.name) return link.name;
  return `${getDevice(link.from)?.name ?? link.from} ↔ ${getDevice(link.to)?.name ?? link.to}`;
}

export function isVisibleDevice(device: Device | undefined | null): device is Device {
  return !!device && !device.hidden;
}

export function connectedIds(id: string): string[] {
  return linksFor(id)
    .filter(link => !link.hidden)
    .map(link => link.from === id ? link.to : link.from);
}

// Whether a link is a real cable: every link except a collapsed LAN's proxy
// links (LAN cloud ↔ router, drawn in place of the hidden cables). Collapse is
// presentation — `hidden` says "not drawn", never "unplugged" — so everything
// that simulates, routes, numbers ports or checks cabling asks this rather than
// `!link.hidden`. Drawing and hit-testing still filter `hidden` (review R4).
export function isPhysicalLink(link: Link): boolean {
  return !link.proxy;
}

// Peers over PHYSICAL cables — including those a collapsed LAN has hidden, and
// excluding the LAN's proxy links. Collapse is presentation; persistence must
// ask "is this cable real?", not "is it drawn?" — otherwise saving while a LAN
// is collapsed dropped every router interface facing it.
// ── What a device can be told ───────────────────────────────────────────────
//
// A console command names ANY device, so it has to ask whether the device has
// the setting before it changes anything — and before the undo point. Without
// that, `ip <router> …`, `vlan <pc> add 10` and `interface <router> <uncabled
// peer> ip …` all answered "done", stored a value nothing reads, and the save
// dropped it: the edit was gone after a reload (review D17, X3). One function,
// keyed by what is being set, so every verb gives the same answer — and
// tests/console-capabilities.test.ts sweeps every configuring verb over every
// device type to hold the rule: an edit the console accepts is an edit the
// save keeps.
export type DeviceSetting = "host-address" | "mac" | "vlan" | "router-interface";

/** Why `device` cannot take this setting, in the learner's terms — or null when it can. */
export function settingRefusal(device: Device, setting: DeviceSetting): string | null {
  const what = `${device.name} (${DEVICE_SPECS[device.type]?.label ?? device.type})`;
  const unmanaged = device.type === "switch" && !device.config?.managed;
  if (setting === "host-address") {
    if (isHost(device.type)) return null;
    return `${what} is not a host — an IP address, gateway and nameserver are set on a computer, laptop or server.`
      + (device.type === "router" ? ` A router's addresses belong to its interfaces: interface ${device.name} <neighbour> ip <addr/prefix>.` : "");
  }
  if (setting === "mac") {
    if (isHost(device.type) || (device.type === "switch" && !unmanaged)) return null;
    if (unmanaged) return `${device.name} is an unmanaged switch, which has no address of its own — turn its management plane on first (managed ${device.name} on).`;
    return `${what} has no MAC address to set — set one on a host or a managed switch.`
      + (device.type === "router" ? " A router's interfaces each have their own." : "");
  }
  if (setting === "vlan") {
    if (device.type !== "switch") return `${what} is not a switch — VLANs and port settings belong to a managed switch.`;
    return unmanaged ? `${device.name} is an unmanaged switch, which has no VLANs or port settings — turn its management plane on first (managed ${device.name} on).` : null;
  }
  if (device.type === "router") return null;
  return `${what} is not a router — "interface" gives a router's interface its address.`
    + (isHost(device.type) ? ` For a host: ip ${device.name} <addr/prefix>.` : "");
}

/**
 * Why `router` has no interface facing `peer` — or null when a cable joins
 * them. PHYSICAL membership, not what is drawn: a collapsed LAN hides the real
 * cable to its switch, and that interface is as real as before (review D17).
 * With no cable there is no peer to key the row on; a free port takes its
 * address by NAME, in the router's shell, and that is what the message offers.
 */
export function routerPeerRefusal(router: Device, peer: Device, address = "<addr/prefix>"): string | null {
  if (physicalPeerIds(router.id).includes(peer.id)) return null;
  const free = routerInterfacesWithNames(router).find(i => !i.peer && !i.name.includes("."))?.name ?? "Ethernet1";
  const inside = peer.type === "lan"
    ? ` ${peer.name} is a collapsed LAN: name the switch inside it that ${router.name} is cabled to, or expand it.`
    : ` Cable them first (link ${router.name} ${peer.name}) — or give a free port its address by name in ${router.name}'s shell: cli ${router.name} enable, cli ${router.name} configure terminal, cli ${router.name} interface ${free}, cli ${router.name} ip address ${address}.`;
  return `${router.name} has no cable to ${peer.name}, so it has no interface facing ${peer.name}.${inside}`;
}

export function physicalPeerIds(id: string): string[] {
  return linksFor(id)
    .filter(isPhysicalLink)
    .map(link => link.from === id ? link.to : link.from);
}

// A device's ports over its PHYSICAL cables (isPhysicalLink): what the engine
// forwards over, what interfaces and switch ports are named from, and what STP
// and 802.1X key on. Collapsing a LAN must not unplug the router's cable to it
// — that dropped the interface's address and connected route, renumbered the
// ports, and failed a ping across it with a false "No route" (review R4).
export function linkedPortsFor(id: string): (LinkedPort | null)[] {
  const entries = linksFor(id)
    .filter(isPhysicalLink)
    .map(link => {
      const isFrom = link.from === id;
      const raw = isFrom ? link.fromPort : link.toPort;
      // Defensive bound (normalise + portBlockReason already enforce it): an
      // out-of-range port is treated as implicit rather than grown to.
      const portNum = Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= MAX_PHYSICAL_PORT ? (raw as number) : 0;
      return {
        link,
        peer: getDevice(isFrom ? link.to : link.from),
        portNum
      };
    })
    .filter((port): port is LinkedPort & { portNum: number } => !!port.peer);

  // If any entry has an explicit port number, place entries at those indices
  const hasExplicit = entries.some(e => e.portNum > 0);
  if (!hasExplicit) {
    return entries.map(({ link, peer }) => ({ link, peer }));
  }

  // Place explicit-port entries at the right index, fill others in order
  const result: (LinkedPort | null)[] = [];
  const explicit = entries.filter(e => e.portNum > 0).sort((a, b) => a.portNum - b.portNum);
  const implicit = entries.filter(e => e.portNum === 0);

  for (const entry of explicit) {
    const idx = entry.portNum - 1; // 0-based
    // Two cables can carry the same number: a router's Ethernet3 and Serial3
    // are different ports (it names per media, not by slot). The later one
    // takes a free slot rather than overwriting — and orphaning — the first.
    if (result[idx]) { implicit.push(entry); continue; }
    while (result.length <= idx) result.push(null);
    result[idx] = { link: entry.link, peer: entry.peer };
  }

  // Fill implicit entries into empty slots
  let slot = 0;
  for (const entry of implicit) {
    while (slot < result.length && result[slot] !== null) slot++;
    if (slot < result.length) {
      result[slot] = { link: entry.link, peer: entry.peer };
    } else {
      result.push({ link: entry.link, peer: entry.peer });
    }
    slot++;
  }

  return result;
}

export function nextName(type: string): string {
  const spec = DEVICE_SPECS[type as DeviceType];
  const n = freeNameNumber(spec.namePrefix, state.nameCounters[type as DeviceType]);
  state.nameCounters[type as DeviceType] = n + 1;
  return `${spec.namePrefix}-${n}`;
}

export function nextDeviceNumber(type: string): number {
  const prefix = `${DEVICE_SPECS[type as DeviceType].namePrefix}-`;
  const highest = state.devices
    .filter(device => device.type === type && device.name.startsWith(prefix))
    .map(device => Number(device.name.slice(prefix.length)))
    .filter(Number.isFinite)
    .reduce((max, value) => Math.max(max, value), 0);
  return highest + 1;
}

// What collapsing the LAN around `anchorId` would hide, worked out on the
// PHYSICAL network (topology.ts): every device cabled to the anchor without a
// router in between — a router ends the LAN, and stays outside it.
//
// It used to be walked over what the canvas showed, lines included, so a
// workstation group with PCs on two switches that share no cable was treated
// as a bridge between them: collapsing one switch swallowed the other (review
// D12). A group joins nothing. So the walk follows cables, and what it finds
// is then mapped onto the canvas:
//
//  - a device that is shown goes in as itself (`members`);
//  - a device hidden in a workstation group or an already-collapsed LAN takes
//    its whole container in with it (`members` for a group, `absorbedLans` for
//    a LAN) — a container is one element and cannot be half inside;
//  - so a container that also holds a device cabled into a DIFFERENT network
//    cannot go in: hiding it would hide part of a network this LAN does not
//    include. That collapse is refused (`refusal`), naming the container and
//    the device. A workstation with no cable at all is on no other network and
//    goes in with its group.
export function collectLanMembers(anchorId: string): { members: string[]; absorbedLans: string[]; refusal?: string } {
  const byId = new Map(state.devices.map(device => [device.id, device]));
  const isRouter = (id: string) => byId.get(id)?.type === "router";
  const adjacency = physicalAdjacency(state.links);
  const reached = reach([anchorId], adjacency, id => !isRouter(id));
  const members: string[] = [];
  const containers = new Set<Device>();
  for (const id of reached) {
    const device = byId.get(id);
    if (!device || isRouter(id)) continue;
    const owner = visibleOwner(device, byId);
    if (owner === device) members.push(id);
    else if (owner) containers.add(owner);
  }
  const absorbedLans: string[] = [];
  const anchor = byId.get(anchorId);
  for (const container of containers) {
    const elsewhere = state.devices.filter(device => !isContainer(device.type) && !reached.has(device.id)
      && adjacency.has(device.id) && visibleOwner(device, byId) === container);
    if (elsewhere.length) {
      const names = elsewhere.slice(0, 3).map(device => device.name).join(", ") + (elsewhere.length > 3 ? ", …" : "");
      const what = container.type === "group" ? `${container.name} is a workstation group with` : `${container.name} holds`;
      const count = `${elsewhere.length} ${plural(elsewhere.length, "device")}`;
      return {
        members: [], absorbedLans: [],
        refusal: `Collapsing ${anchor?.name ?? "this switch"} would hide ${container.name} — but ${what} ${count} on a different network (${names}), which no cable joins to ${anchor?.name ?? "this switch"}. `
          + (container.type === "group" ? `Expand ${container.name} into its PCs first.` : `Expand ${container.name} first.`)
      };
    }
    if (container.type === "lan") absorbedLans.push(container.id); else members.push(container.id);
  }
  return { members, absorbedLans };
}

// Collapse the LAN around a switch into one LAN node. Returns why it did not
// (a non-switch, a switch with nothing attached, one already inside a collapsed
// LAN) — the `collapse` command used to report success for all of those.
//
// The LAN node is a device like any other to every text front door, so its
// name must be unique too (deviceNameBlockReason). It takes `name` when one is
// given — refused if taken — and otherwise "<switch> LAN", stepping to
// "<switch> LAN 2", "… 3" when a device already has that name: it used to
// create a second "SW LAN" that nothing could then address.
export function collapseLan(anchor: Device | null | undefined, name?: string): MutationResult {
  if (!anchor) return { ok: false, error: "No such device.", warnings: [] };
  if (anchor.type !== "switch") return { ok: false, error: `${anchor.name} is not a switch — a LAN is collapsed around its switch.`, warnings: [] };
  if (anchor.hidden) return { ok: false, error: `${anchor.name} is already inside a collapsed LAN.`, warnings: [] };
  const { members, absorbedLans, refusal } = collectLanMembers(anchor.id);
  if (refusal) return { ok: false, error: refusal, warnings: [] };
  if (members.length + absorbedLans.length < 2) {
    return { ok: false, error: `Collapse LAN needs a switch with at least one attached LAN device — ${anchor.name} has none.`, warnings: [] };
  }
  let lanName = (name ?? "").trim();
  if (lanName) {
    const taken = deviceNameBlockReason(lanName);
    if (taken) return { ok: false, error: taken, warnings: [] };
  } else {
    lanName = `${anchor.name} LAN`;
    for (let n = 2; deviceNamed(lanName); n++) lanName = `${anchor.name} LAN ${n}`;
  }
  pushUndo();
  const held = new Set([...members, ...absorbedLans]);
  const memberDevices = state.devices.filter(device => held.has(device.id));
  const bounds = memberDevices.reduce((acc, device) => ({
    minX: Math.min(acc.minX, device.x - device.width / 2),
    minY: Math.min(acc.minY, device.y - device.height / 2),
    maxX: Math.max(acc.maxX, device.x + device.width / 2),
    maxY: Math.max(acc.maxY, device.y + device.height / 2)
  }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  const lanId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  const lan: Device = {
    id: lanId,
    type: "lan",
    name: lanName,
    x: (bounds.minX + bounds.maxX) / 2,
    y: (bounds.minY + bounds.maxY) / 2,
    width: deviceSize("lan").width,
    height: deviceSize("lan").height,
    config: { anchorId: anchor.id, members, absorbedLans }
  };
  // Only the devices are marked. Which cables are then hidden, and the lines
  // drawn from the LAN to the routers at its edge, follow from that (syncView).
  memberDevices.forEach(device => {
    device.hidden = true;
    device.collapsedBy = lanId;
  });
  state.devices.push(lan);
  syncView();
  state.selectedId = lanId;
  state.configuringId = null;
  state.linkStartId = null;
  sync().syncPanel();
  // Collapse is presentation: the member cables are hidden, not unplugged, so
  // no port renumbers and nothing learnt from the cabling goes stale — there is
  // nothing to flush or reconverge, only the canvas to redraw.
  sync().render();
  return { ok: true, message: `Collapsed ${members.length} devices into ${lan.name}.`, warnings: [] };
}

// Expand a collapsed LAN back into its devices. Returns why it did not (the
// target is not a collapsed LAN).
export function expandLan(lan: Device | null | undefined): MutationResult {
  if (!lan) return { ok: false, error: "No such device.", warnings: [] };
  if (lan.type === "group") return ungroup(lan);
  if (lan.type !== "lan") return { ok: false, error: `${lan.name} is not a collapsed LAN — there is nothing to expand.`, warnings: [] };
  pushUndo();
  const lanId = lan.id;
  // Show what the LAN held directly — a LAN or group it had absorbed comes back
  // as that container, still holding its own devices. The cables and lines
  // follow (syncView).
  state.devices.forEach(device => {
    if (device.collapsedBy === lanId) {
      device.hidden = false;
      delete device.collapsedBy;
    }
  });
  state.devices = state.devices.filter(device => device.id !== lanId);
  syncView();
  // Back to the switch it was collapsed around — if that is still there (it
  // can be removed by name while the LAN hides it).
  state.selectedId = getDevice(lan.config?.anchorId ?? null)?.id ?? null;
  state.configuringId = null;
  state.linkStartId = null;
  sync().syncPanel();
  sync().render();   // presentation only, like collapse — the cabling never changed
  return { ok: true, message: `Expanded ${lan.name}.`, warnings: [] };
}

// ─── Workstation groups ───────────────────────────────────────────────────────
// A workstation group is one canvas element standing for a set of ordinary PCs.
// It is a STAMP, not an aggregate: every workstation is a real `computer` with
// its own NIC, address, ARP cache, shell and cable — hidden (`hidden` +
// `collapsedBy` = the group), exactly as a collapsed LAN hides its devices — so
// the simulation, DHCP, the console and scenario checks deal with each one by
// name and nothing in the engine knows a group exists.
//
// Cabling is one wire per workstation. On the canvas those wires are drawn as
// ONE aggregate line from the group to each device they reach (a `proxy` link,
// labelled with how many cables it stands for). The aggregate lines are derived
// presentation: `syncView` rebuilds them from the real cables after every
// change, so they are never trusted and cannot go stale.

export const GROUP_DEFAULT_SIZE = 8;
export { GROUP_MAX_SIZE };   // two full 24-port switches (device-registry.ts, shared with the importer)

const newId = (): string => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;

// The workstations a group stands for, in order. Membership is two-sided: the
// group lists the PC AND the PC is marked as the group's own. The list alone
// used to be enough, and everything a group does to its members — delete them
// with it, remove the last ones when it shrinks, power them, lease them
// addresses — trusted it: a list naming any other device (an imported file
// could) reached that device too (review D10). Import now refuses such a file
// (normaliseConfig), and this is the guard behind it.
export function groupMembers(group: Device | null | undefined): Device[] {
  if (group?.type !== "group") return [];
  return (group.config?.members ?? []).map(id => getDevice(id))
    .filter((device): device is Device => device?.type === "computer" && device.collapsedBy === group.id);
}

// Whether a device reads as powered off. A group has no power of its own: it
// reads as off when every one of its workstations is.
export function isPoweredOff(device: Device): boolean {
  if (device.type !== "group") return !!device.poweredOff;
  const members = groupMembers(device);
  return members.length > 0 && members.every(member => member.poweredOff);
}

// The group a workstation belongs to, if any.
export function groupOf(device: Device | null | undefined): Device | undefined {
  if (!device?.collapsedBy) return undefined;
  const holder = getDevice(device.collapsedBy);
  return holder?.type === "group" ? holder : undefined;
}

// A new workstation in the group: an ordinary PC with the next free PC name.
function addGroupMember(group: Device): Device {
  const size = deviceSize("computer");
  const pc: Device = {
    id: newId(), type: "computer", name: nextName("computer"),
    x: group.x, y: group.y, width: size.width, height: size.height,
    config: defaultDeviceConfig("computer"), hidden: true, collapsedBy: group.id,
  };
  pc.config.macAddress = randomMac();
  state.devices.push(pc);
  ensureConfig(group).members = [...(group.config.members ?? []), pc.id];
  return pc;
}

// The real cables a drawn line stands for (empty for a cable, which stands for
// itself): every hidden cable whose two ends are shown as the line's two ends.
// Read from the projection of the live network, computed once per change — the
// canvas asks this for every line on every frame.
let _lineCables: Map<string, Link[]> | null = null;
let _lineCablesFor: { devices: Device[]; deviceCount: number; links: Link[]; linkCount: number } | null = null;
export function cablesBehind(link: Link | null | undefined): Link[] {
  if (!link?.proxy) return [];
  const at = _lineCablesFor;
  if (!_lineCables || !at || at.devices !== state.devices || at.deviceCount !== state.devices.length || at.links !== state.links || at.linkCount !== state.links.length) {
    _lineCables = new Map(projectCables(state.devices, state.links).edges.map(edge => [pairKey(edge.a, edge.b), edge.cables]));
    _lineCablesFor = { devices: state.devices, deviceCount: state.devices.length, links: state.links, linkCount: state.links.length };
  }
  return _lineCables.get(pairKey(link.from, link.to)) ?? [];
}

// What a link the user pointed at IS — asked before anything edits it, by
// every front door (the mutators call it, so the canvas, the inspector and the
// console cannot disagree):
//
//  - "cable"   a real cable or wireless association. Edits apply to it.
//  - "bundle"  a workstation group's aggregate line. The cables behind it are
//              the group's own, one per workstation, so the line is a handle
//              for all of them: shut, no-shut and remove apply to every cable,
//              as one change.
//  - "region"  a collapsed LAN's line to something outside it. It is a drawing
//              of where a region ends, standing for whichever cables cross that
//              edge; an edit to it is refused (regionRefusal) in favour of
//              expanding the LAN or naming the cable.
//
// A line never holds state of its own: nothing sets a flag on one.
export type LinkTarget =
  | { kind: "cable"; link: Link }
  | { kind: "bundle"; link: Link; cables: Link[] }
  | { kind: "region"; link: Link; cables: Link[]; lan: Device; peer: Device | undefined };

export function linkTarget(link: Link): LinkTarget {
  if (!link.proxy) return { kind: "cable", link };
  const a = getDevice(link.from), b = getDevice(link.to);
  const lan = a?.type === "lan" ? a : b?.type === "lan" ? b : undefined;
  const cables = cablesBehind(link);
  return lan ? { kind: "region", link, cables, lan, peer: lan === a ? b : a } : { kind: "bundle", link, cables };
}

// A cable named by its two ends, the end inside `container` first.
export function cableEnds(cable: Link, container?: Device): string {
  const from = getDevice(cable.from), to = getDevice(cable.to);
  const inside = (device: Device | undefined) => {
    for (let at = device, hops = 0; at?.hidden && at.collapsedBy && hops < 8; at = getDevice(at.collapsedBy), hops++) if (at.collapsedBy === container?.id) return true;
    return false;
  };
  const [first, second] = container && !inside(from) && inside(to) ? [to, from] : [from, to];
  return `${first?.name ?? cable.from} ↔ ${second?.name ?? cable.to}`;
}

// Why a collapsed LAN's line cannot be edited, and what to do instead.
export function regionRefusal(target: Extract<LinkTarget, { kind: "region" }>): string {
  const { lan, peer, cables } = target;
  const names = cables.slice(0, 3).map(cable => cableEnds(cable, lan)).join(", ") + (cables.length > 3 ? ", …" : "");
  const one = cables.length === 1;
  return `${lan.name} is a collapsed LAN: its line to ${peer?.name ?? "the device outside it"} is a drawing of ${one ? `the cable ${names}` : `${cables.length} cables (${names})`}, not a cable. `
    + `Expand ${lan.name} to change ${one ? "it" : "them"}, or name the cable by its two ends.`;
}

// The link two devices name, for a command: the real cable between them
// (shown or hidden), else the line drawn between them.
export function linkBetween(aId: string, bId: string): Link | undefined {
  const joins = (link: Link) => (link.from === aId && link.to === bId) || (link.from === bId && link.to === aId);
  return state.links.find(link => !link.proxy && joins(link)) ?? state.links.find(link => link.proxy && joins(link));
}

// The cables behind a workstation group's aggregate line (empty for any other
// link — a cable, or a collapsed LAN's line).
export function aggregateCables(link: Link | null | undefined): Link[] {
  if (!link) return [];
  const target = linkTarget(link);
  return target.kind === "bundle" ? target.cables : [];
}

// What a group is cabled to: each device its workstations reach, with the
// cables that go there, plus the workstations with no cable yet.
export function groupCabling(group: Device): { peers: { peer: Device; cables: Link[] }[]; uncabled: Device[] } {
  const byPeer = new Map<string, { peer: Device; cables: Link[] }>();
  const uncabled: Device[] = [];
  for (const member of groupMembers(group)) {
    const cable = linksFor(member.id).find(link => !link.proxy);
    if (!cable) { uncabled.push(member); continue; }
    const peer = getDevice(cable.from === member.id ? cable.to : cable.from);
    if (!peer) continue;
    const entry = byPeer.get(peer.id);
    if (entry) entry.cables.push(cable); else byPeer.set(peer.id, { peer, cables: [cable] });
  }
  return { peers: [...byPeer.values()], uncabled };
}

// How many more cables a device can take on its Ethernet ports.
function freeEthernetPorts(device: Device): number {
  return Math.max(0, portCapacity(device, "ethernet") - occupiedPorts(device.id, "ethernet").size);
}

// Cable a group to a device: one cable per workstation that has none yet, for
// as many free ports as the device has. The rest stay uncabled — and the result
// says so — which is how a group is spread over a set of switches: connect it
// to the next one.
function connectGroup(a: Device, b: Device): LinkResult {
  state.linkStartId = null;
  const refuse = (error: string): LinkResult => { sync().render(); return { ok: false, error, warnings: [], created: false }; };
  if (a.type === "group" && b.type === "group") return refuse("Two workstation groups cannot be cabled to each other — connect each to a switch.");
  const group = a.type === "group" ? a : b;
  const peer = group === a ? b : a;
  if (peer.type === "lan") return refuse(`${peer.name} is a collapsed LAN — expand it and connect ${group.name} to its switch.`);
  if (hasSingleNic(peer.type)) return refuse(`${peer.name} has a single NIC — connect ${group.name} to a switch, which takes one cable per workstation.`);
  const { peers, uncabled } = groupCabling(group);
  const already = peers.find(entry => entry.peer.id === peer.id)?.cables.length ?? 0;
  const proxy = () => state.links.find(link => link.proxy && aggregateCables(link).length > 0
    && (link.from === group.id || link.to === group.id) && (link.from === peer.id || link.to === peer.id));
  if (!uncabled.length) {
    if (already) return { ok: true, message: `${group.name} ↔ ${peer.name} are already linked (${already} ${plural(already, "cable")}).`, warnings: [], link: proxy(), created: false };
    return refuse(`Every workstation in ${group.name} is already cabled — remove that connection first to move it.`);
  }
  const reason = linkBlockReason(uncabled[0].id, peer.id);
  if (reason) return refuse(reason);
  const free = freeEthernetPorts(peer);
  if (!free) return refuse(`${peer.name} has no free port — give it more ports, or connect ${group.name} to another switch.`);
  const taking = uncabled.slice(0, free);
  // Planned: which workstations get a cable, and that each may. Applied as one
  // edit — one undo point, the cables, one reconciliation (plugCable).
  pushUndo();
  const made = taking.map(member => plugCable(member, peer).link);
  state.selectedId = group.id;
  cablesChanged([peer.id, ...taking.map(member => member.id)], made);
  const left = uncabled.length - taking.length;
  const warnings = left
    ? [`${peer.name} had ${free} free ${plural(free, "port")}, so ${left} ${plural(left, "workstation")} in ${group.name} ${left === 1 ? "has" : "have"} no cable yet — connect ${group.name} to another switch, or give ${peer.name} more ports.`]
    : [];
  sync().syncPanel();
  sync().render();
  return { ok: true, message: `Cabled ${taking.length} ${plural(taking.length, "workstation")} in ${group.name} to ${peer.name}, one cable each.`, warnings, link: proxy(), created: true };
}

const plural = (n: number, word: string): string => n === 1 ? word : `${word}s`;

// Change how many workstations a group holds. New ones are ordinary PCs with
// the next free names; when the group is cabled to exactly one device they are
// cabled there too, for as many free ports as it has. Shrinking removes the
// last workstations, with their cables.
export function resizeGroup(group: Device | null | undefined, count: number): MutationResult {
  if (group?.type !== "group") return { ok: false, error: `${group?.name ?? "That"} is not a workstation group.`, warnings: [] };
  if (!Number.isInteger(count) || count < 1 || count > GROUP_MAX_SIZE) {
    return { ok: false, error: `A workstation group holds 1 to ${GROUP_MAX_SIZE} workstations.`, warnings: [] };
  }
  const members = groupMembers(group);
  if (count === members.length) return { ok: true, message: `${group.name} already holds ${count} ${plural(count, "workstation")}.`, warnings: [] };
  pushUndo();
  const warnings: string[] = [];
  let touched: string[] = [];   // the ends of every cable this edit adds or removes
  let up: Link[] = [];
  if (count < members.length) {
    const leaving = members.slice(count).map(member => member.id);
    // Whatever pointed at a workstation that is leaving points at its group
    // instead (the removal below would otherwise just clear it — syncView).
    if (state.selectedId && leaving.includes(state.selectedId)) state.selectedId = group.id;
    if (state.configuringId && leaving.includes(state.configuringId)) state.configuringId = group.id;
    touched = removeDevices(leaving);
    dropTerminalSessions(leaving);
  } else {
    const { peers } = groupCabling(group);
    const added: Device[] = [];
    for (let n = members.length; n < count; n++) added.push(addGroupMember(group));
    if (peers.length === 1) {
      const peer = peers[0].peer;
      const taking = added.slice(0, freeEthernetPorts(peer));
      up = taking.map(member => plugCable(member, peer).link);
      if (up.length) touched = [peer.id, ...taking.map(member => member.id)];
      const left = added.length - taking.length;
      if (left) warnings.push(`${peer.name} has no free port for ${left} of the new ${plural(added.length, "workstation")} — connect ${group.name} to another switch, or give ${peer.name} more ports.`);
    } else if (peers.length > 1) {
      warnings.push(`${group.name} is cabled to ${peers.length} devices, so the new ${plural(added.length, "workstation")} ${added.length === 1 ? "has" : "have"} no cable yet — connect ${group.name} to the one that should take them.`);
    }
  }
  cablesChanged(touched, up);   // one reconciliation, however many workstations came or went
  sync().syncPanel();
  sync().syncTerminal();
  sync().render();
  return { ok: true, message: `${group.name} now holds ${count} ${plural(count, "workstation")}.`, warnings };
}

// Gather existing PCs into a new workstation group (what the script export
// replays, so a group's workstations keep their names, addresses and cables).
export function gatherGroup(members: readonly Device[], name?: string): MutationResult & { group?: Device } {
  const fail = (error: string) => ({ ok: false, error, warnings: [] });
  if (!members.length) return fail("A workstation group needs at least one PC.");
  if (members.length > GROUP_MAX_SIZE) return fail(`A workstation group holds at most ${GROUP_MAX_SIZE} workstations.`);
  if (new Set(members.map(member => member.id)).size !== members.length) return fail("Each PC can be named once.");
  for (const member of members) {
    if (member.type !== "computer") return fail(`${member.name} is not a client PC — a workstation group holds client PCs.`);
    if (member.hidden) return fail(`${member.name} is already inside ${getDevice(member.collapsedBy ?? null)?.name ?? "a group"}.`);
  }
  const groupName = (name ?? "").trim();
  if (groupName) {
    const taken = deviceNameBlockReason(groupName);
    if (taken) return fail(taken);
  }
  pushUndo();
  const size = deviceSize("group");
  const group: Device = {
    id: newId(), type: "group", name: groupName || nextName("group"),
    x: Math.round(members.reduce((sum, member) => sum + member.x, 0) / members.length),
    y: Math.round(members.reduce((sum, member) => sum + member.y, 0) / members.length),
    width: size.width, height: size.height,
    config: { members: members.map(member => member.id) },
  };
  for (const member of members) { member.hidden = true; member.collapsedBy = group.id; }
  state.devices.push(group);
  syncView();
  state.selectedId = group.id;
  state.configuringId = null;
  state.linkStartId = null;
  sync().syncPanel();
  sync().render();
  return { ok: true, message: `Grouped ${members.length} ${plural(members.length, "PC")} as ${group.name}.`, warnings: [], group };
}

// Turn a group back into its workstations: they reappear as ordinary PCs, laid
// out in a grid where the group stood, each still on its own cable.
export function ungroup(group: Device | null | undefined): MutationResult {
  if (group?.type !== "group") return { ok: false, error: `${group?.name ?? "That"} is not a workstation group.`, warnings: [] };
  if (group.hidden) return { ok: false, error: `${group.name} is inside a collapsed LAN — expand the LAN first.`, warnings: [] };
  pushUndo();
  const members = groupMembers(group);
  const columns = Math.ceil(Math.sqrt(members.length));
  const rows = Math.ceil(members.length / columns);
  members.forEach((member, index) => {
    member.hidden = false;
    delete member.collapsedBy;
    member.x = Math.round(group.x + ((index % columns) - (columns - 1) / 2) * 150);
    member.y = Math.round(group.y + (Math.floor(index / columns) - (rows - 1) / 2) * 160);
  });
  state.devices = state.devices.filter(device => device.id !== group.id);
  syncView();   // the workstations' cables are drawn as themselves again; the group's lines go
  state.selectedId = null;
  state.configuringId = null;
  state.linkStartId = null;
  sync().syncPanel();
  sync().render();   // presentation only — no cable changed
  return { ok: true, message: `Ungrouped ${group.name} into ${members.length} ${plural(members.length, "PC")}.`, warnings: [] };
}

// Rebuild everything that is DERIVED from the network, after any change to
// devices, cables or what is hidden in what. Three things, in this order:
//
//  1. Containers. A group's member list is the workstations that are still
//     there and still its own (one deleted by name leaves it); a group or
//     collapsed LAN left holding nothing goes.
//  2. The view of the cables (projectCables in topology.ts): a cable between
//     two shown devices is drawn as itself, any other is hidden, and each pair
//     of shown elements joined by hidden cables gets exactly ONE line (a
//     `proxy` link). The lines are never trusted and cannot go stale: they are
//     recomputed from the cables, and a line that is still wanted keeps its
//     identity so a selection of it survives.
//  3. References. A selection, open panel, half-made cable or selected link
//     that names something no longer there is cleared (reconcileReferences).
//
// Nothing here reads a line to learn about the network, and no mutator builds
// one by hand: collapse, expand, group and ungroup only say what is hidden in
// what. Cheap when nothing is hidden. **Call it from any new mutator that adds
// or removes devices or links.**
export function syncView(): void {
  pruneContainers();
  if (state.devices.some(device => device.hidden) || state.links.some(link => link.proxy || link.hidden)) {
    const { hidden, edges } = projectCables(state.devices, state.links);
    for (const link of state.links) {
      if (link.proxy) continue;
      const by = hidden.get(link);
      if (by === undefined) {
        if (link.hidden) link.hidden = false;
        if (link.collapsedBy) delete link.collapsedBy;
      } else {
        if (!link.hidden) link.hidden = true;
        if (by) { if (link.collapsedBy !== by) link.collapsedBy = by; } else if (link.collapsedBy) delete link.collapsedBy;
      }
    }
    const wanted = new Map(edges.map(edge => [pairKey(edge.a, edge.b), edge]));
    const kept = state.links.filter(link => !link.proxy || wanted.delete(pairKey(link.from, link.to)));   // the first line of each wanted pair
    for (const link of kept) if (link.proxy && link.shutdown) delete link.shutdown;   // a line holds no state of its own (a file may carry one)
    for (const edge of wanted.values()) {
      // Drawn from the container: a LAN or group at `from`, as collapse always made them.
      const from = isContainer(getDevice(edge.a)?.type ?? "computer") ? edge.a : edge.b;
      kept.push({ id: newId(), from, to: from === edge.a ? edge.b : edge.a, proxy: true, collapsedBy: from });
    }
    if (kept.length !== state.links.length || kept.some((link, index) => link !== state.links[index])) state.links = kept;
    _lineCables = null;   // hidden marks changed in place: the cables behind each line are read afresh
  }
  reconcileReferences();
}

// Whatever names a device or link that is no longer there is cleared: the
// selection, the open panel, a half-made cable, the selected link. Each
// removal path used to tidy the references it happened to think of — shrinking
// a group left the selection on a removed workstation, and removing a device
// by name left one of its cables selected (review D19). Every path that adds
// or removes anything ends in syncView, so this is the one place.
function reconcileReferences(): void {
  const gone = (id: string | null) => !!id && !getDevice(id);
  if (gone(state.selectedId)) state.selectedId = null;
  if (gone(state.configuringId)) state.configuringId = null;
  if (gone(state.linkStartId)) state.linkStartId = null;
  if (state.selectedLinkId && !state.links.some(link => link.id === state.selectedLinkId)) state.selectedLinkId = null;
}

// A group's members are the workstations that still exist and are still its
// own (one deleted by name leaves it). A container left holding nothing — a
// group with no workstations, a collapsed LAN whose devices were all removed
// by name — is removed: there is nothing for it to stand for or expand into.
function pruneContainers(): void {
  for (;;) {
    const held = new Set<string>();
    for (const device of state.devices) if (device.collapsedBy) held.add(device.collapsedBy);
    const emptied = new Set<string>();
    for (const container of state.devices) {
      if (!isContainer(container.type)) continue;
      if (container.type === "group") {
        const members = groupMembers(container);
        if (members.length !== (container.config?.members ?? []).length) ensureConfig(container).members = members.map(member => member.id);
        if (!members.length) emptied.add(container.id);
      } else if (!held.has(container.id)) emptied.add(container.id);
    }
    if (!emptied.size) return;
    state.devices = state.devices.filter(device => !emptied.has(device.id));
    state.links = state.links.filter(link => !emptied.has(link.from) && !emptied.has(link.to));   // only its lines: nothing is cabled to a container
    // Again: a LAN that held only the container just removed is now empty too.
  }
}

// A cabled router interface IS the pair (peer, VLAN tag): the port's parent is
// the entry with no tag, each sub-interface the entry with its tag. The match
// is exact — "no tag" names the parent and never "whichever entry there is"
// (review D03: with a fallback to any entry for the peer, addressing the
// parent of a port that so far had only a sub-interface overwrote that
// sub-interface). Read-only; routerInterfaceFor is the find-or-create.
export function findRouterInterface(interfaces: readonly RouterInterface[], peerId: string, vlanTag?: number | null): RouterInterface | undefined {
  const tag = vlanTag ?? null;
  return interfaces.find((entry) => entry.peerId === peerId && (entry.vlanTag ?? null) === tag);
}

// The config entry of the interface facing `peerId` (a cabled peer's id, so
// never empty) with exactly that tag, made — fully formed — if the router has
// none yet.
export function routerInterfaceFor(router: Device, peerId: string, vlanTag?: number | null): RouterInterface {
  const config = ensureConfig(router);
  let interfaces = config.interfaces = normaliseRouterInterfaces(config.interfaces || [], router.id);
  let iface = findRouterInterface(interfaces, peerId, vlanTag);
  if (!iface) {
    const peer = getDevice(peerId);
    const type = peer?.type === "router" ? "serial" : "ethernet";
    // Append, then re-normalise, so the new entry is fully formed from birth
    // (deterministic MAC, arpTable, …) — a bare entry would otherwise leak an
    // undefined MAC into ARP replies until something re-normalised this router.
    interfaces = config.interfaces = normaliseRouterInterfaces([...interfaces, { peerId, type, ipv4Address: "", vlanTag: vlanTag ?? null }], router.id);
    iface = findRouterInterface(interfaces, peerId, vlanTag)!;   // the appended entry
  }
  return iface;
}

// Find or create a config entry for an *unconnected* port, keyed by its
// interface name (Ethernet3, Serial2). Lets a user pre-assign an IP before a
// cable exists; normaliseRouterInterfaces keeps the entry alive because it has
// a name. If a cable later occupies that port, the by-peer entry takes over.
// With a VLAN tag it only finds (a parked sub-interface may not exist), so the
// result can be undefined — uncabledSubInterfaceFor is the one that makes it;
// untagged, it always finds or makes the entry (`name` names a port, so the
// normaliser keeps it).
export function routerInterfaceForName(router: Device, name: string): RouterInterface;
export function routerInterfaceForName(router: Device, name: string, vlanTag?: number | null): RouterInterface | undefined;
export function routerInterfaceForName(router: Device, name: string, vlanTag?: number | null): RouterInterface | undefined {
  const config = ensureConfig(router);
  let interfaces = config.interfaces = normaliseRouterInterfaces(config.interfaces || [], router.id);
  // The port's own (untagged) entry — or, with a tag, a sub-interface parked
  // on the unplugged port. A parked sub-interface is only found here, never
  // made: uncabledSubInterfaceFor makes one, deliberately.
  if (vlanTag != null) {
    return interfaces.find(entry => entry.peerId === "" && entry.name === name && entry.vlanTag === vlanTag);
  }
  let iface = interfaces.find((entry) => entry.peerId === "" && entry.name === name && entry.vlanTag == null);
  if (!iface) {
    // Append, then re-normalise — same as routerInterfaceFor, so the by-name
    // entry carries a deterministic MAC and empty tables from birth.
    interfaces = config.interfaces = normaliseRouterInterfaces([...interfaces, { peerId: "", name, type: /^serial/i.test(name) ? "serial" : "ethernet", ipv4Address: "", vlanTag: null }], router.id);
    iface = interfaces.find((entry) => entry.peerId === "" && entry.name === name && entry.vlanTag == null);
  }
  return iface;
}

// Find or create a sub-interface on a port with NO cable: `interface
// Ethernet3.10` (or `encapsulation dot1q 10` on Ethernet3) typed while nothing
// is plugged in, as FRR and IOS allow. It is the same entry an unplugged
// cable leaves behind (releaseRouterPorts) — keyed by the port's name, with
// its VLAN tag — so everything that already handles a parked sub-interface
// handles it: the inspector lists it (down), a save keeps it, and when a cable
// lands on the port addLink re-keys it to the new peer (adoptUncabledRouterPort).
export function uncabledSubInterfaceFor(router: Device, name: string, vlanTag: number): RouterInterface {
  const existing = routerInterfaceForName(router, name, vlanTag);
  if (existing) return existing;
  const config = ensureConfig(router);
  const interfaces = config.interfaces = normaliseRouterInterfaces([...(config.interfaces || []), { peerId: "", name, type: /^serial/i.test(name) ? "serial" : "ethernet", ipv4Address: "", vlanTag }], router.id);
  return interfaces.find(entry => entry.peerId === "" && entry.name === name && entry.vlanTag === vlanTag)!;
}

// `cabledOnly` stops after the cabled interfaces, skipping the enumeration of
// free ports: the routing table and RIP only ever read interfaces with a peer,
// and they run per routed frame / per convergence, so they don't pay to build
// (and garbage-collect) a placeholder for every unused port.
export function routerInterfacesWithNames(router: Device, cabledOnly = false): NamedRouterIface[] {
  const ethernetPorts = clampRouterPortCount(router.config?.ethernetPorts ?? defaultPortCount("router"));
  const serialPorts = clampRouterPortCount(router.config?.serialPorts ?? 4);
  const configured = normaliseRouterInterfaces(router.config?.interfaces || [], router.id);
  const linked = linkedPortsFor(router.id).filter((port): port is LinkedPort => port !== null).map(port => {   // drop null gaps from sparse port arrays
    const type = port.peer.type === "router" ? "serial" : "ethernet";
    // Find ALL configured interfaces for this peer (supports sub-interfaces)
    const allConfigs = configured.filter((entry) => entry.peerId === port.peer.id);
    if (allConfigs.length === 0) {
      allConfigs.push({ peerId: port.peer.id, type, name: "", ipv4Address: "", macAddress: "", arpTable: [], dhcpLeases: [], vlanTag: null });
    }
    const raw = port.link.from === router.id ? port.link.fromPort : port.link.toPort;
    const explicitPort = Number.isInteger(raw) && (raw as number) > 0 ? (raw as number) : 0;
    return { peer: port.peer, peerId: port.peer.id, type: allConfigs[0].type || type, configs: allConfigs, link: port.link, explicitPort, index: 0 };
  });
  // Naming honours an explicitly chosen port: the picker said "port 4", so
  // this IS Ethernet4 — in the inspector, the terminal, and the picker alike.
  // Implicit cables take the lowest unused number of their media, so the common
  // all-implicit case still names densely (Ethernet1, Ethernet2, …) exactly as
  // before. Previously every link was renumbered by array position, so a sole
  // cable on port 4 became "Ethernet1" and the name moved whenever an earlier
  // cable was added or removed.
  const usedByMedia: Record<string, Set<number>> = { ethernet: new Set(), serial: new Set() };
  const capacityOf = (t: string) => (t === "serial" ? serialPorts : ethernetPorts);
  const mediaOf = (t: string) => (t === "serial" ? "serial" : "ethernet");
  for (const entry of linked) {
    const n = entry.explicitPort;
    if (n && n <= capacityOf(entry.type) && !usedByMedia[mediaOf(entry.type)].has(n)) { usedByMedia[mediaOf(entry.type)].add(n); entry.index = n; }
  }
  for (const entry of linked) {
    if (entry.index) continue;
    const used = usedByMedia[mediaOf(entry.type)];
    let n = 1;
    while (used.has(n)) n++;
    if (n > capacityOf(entry.type)) continue;   // over capacity — not shown (unchanged)
    used.add(n); entry.index = n;
  }
  const occupied: NamedRouterIface[] = [];
  for (const entry of linked) {
    const index = entry.index;
    if (!index) continue;
    const baseName = entry.type === "serial" ? `Serial${index}` : `Ethernet${index}`;
    const hasSubInterfaces = entry.configs.some((c) => c.vlanTag != null);
    if (hasSubInterfaces) {
      // The port's own (untagged) interface first, when something is set on it:
      // it goes on carrying untagged traffic beside its sub-interfaces. It used
      // to be left out of this list — and so out of the route table, RIP, OSPF
      // and the script export — the moment a sub-interface was added (review
      // F1). With nothing set on it, it is only the port the sub-interfaces are
      // on, and stays unlisted. Then the sub-interfaces (Ethernet1.10, …).
      const parent = entry.configs.find((c) => c.vlanTag == null);
      if (parent && (parent.ipv4Address || parent.natRole || parent.ospfCost)) {
        occupied.push({ name: baseName, type: entry.type, peer: entry.peer, peerId: entry.peerId, config: parent, link: entry.link });
      }
      for (const config of entry.configs) {
        if (config.vlanTag == null) continue;
        occupied.push({
          name: `${baseName}.${config.vlanTag}`,
          type: entry.type,
          peer: entry.peer ?? null,
          peerId: entry.peerId,
          config,
          link: entry.link
        });
      }
    } else {
      // Single interface, no sub-interfaces
      occupied.push({
        name: baseName,
        type: entry.type,
        peer: entry.peer,
        peerId: entry.peerId,
        config: entry.configs[0],
        link: entry.link
      });
    }
  }
  if (cabledOnly) return occupied;
  // Unconnected ports reuse any saved by-name config (so a pre-assigned IP
  // persists across renders), else a fresh placeholder.
  const emptyConfigFor = (name: string, type: string) =>
    configured.find((c) => c.peerId === "" && c.name === name && c.vlanTag == null)
      || { peerId: "", name, type, ipv4Address: "", vlanTag: null };
  // Free ports are every unused number up to capacity (so a gap left by an
  // explicit pick is offered as free, not hidden).
  // A free port is listed as itself, followed by any sub-interfaces parked on
  // it when its cable was removed (releaseRouterPorts) — they keep their
  // addresses and return with the next cable, so they are shown (down) rather
  // than hidden until then.
  const freePort = (name: string, type: string) => [
    { name, type, peer: null, peerId: "", config: emptyConfigFor(name, type) },
    ...configured.filter((c) => c.peerId === "" && c.name === name && c.vlanTag != null)
      .sort((a, b) => a.vlanTag! - b.vlanTag!)
      .map((config) => ({ name: `${name}.${config.vlanTag}`, type, peer: null, peerId: "", config })),
  ];
  const emptyEthernet: NamedRouterIface[] = [];
  for (let n = 1; n <= ethernetPorts; n++) if (!usedByMedia.ethernet.has(n)) emptyEthernet.push(...freePort(`Ethernet${n}`, "ethernet"));
  const emptySerial: NamedRouterIface[] = [];
  for (let n = 1; n <= serialPorts; n++) if (!usedByMedia.serial.has(n)) emptySerial.push(...freePort(`Serial${n}`, "serial"));
  return [...occupied, ...emptyEthernet, ...emptySerial];
}

export function routerInterfaceByName(router: Device, name: string): NamedRouterIface | undefined {
  const lower = String(name || "").trim().toLowerCase();
  return routerInterfacesWithNames(router).find(iface => iface.name.toLowerCase() === lower);
}

// A device's wired-port capacity by type — the same clamps the inspector and
// normaliser apply, so the picker and the port view agree.
export function wiredPortCapacity(device: Device): number {
  const n = device.config?.ethernetPorts;
  switch (device.type) {
    case "access-point": return clampApPortCount(n ?? 1);
    case "firewall":     return clampFirewallPortCount(n ?? 2);
    case "hub":          return clampPortCount(n ?? 4);
    case "internet":     return clampPortCount(n ?? 8);
    default:             return clampPortCount(n ?? 8);
  }
}

export function switchInterfacesWithNames(device: Device): SwitchPort[] {
  const portCount = wiredPortCapacity(device);
  // A wireless association (laptop ↔ access point) is not an ethernet port, so
  // it never occupies a wired-port slot in the inspector / port picker. The
  // engine still floods over every link (it uses linkedPortsFor directly).
  const ports = linkedPortsFor(device.id).filter((p) => !p?.link?.wireless);   // keep null gaps (index alignment), drop wireless
  const portVlans = normalisePortVlans(device.config?.portVlans || {});
  const portModes = normalisePortModes(device.config?.portModes || {});
  const trunkNativeVlans = normalisePortVlans(device.config?.trunkNativeVlans || {});
  return Array.from({ length: portCount }, (_, index) => {
    const name = `Ethernet${index + 1}`;
    return {
      name,
      portNumber: index + 1,
      peer: ports[index]?.peer || null,
      link: ports[index]?.link || null,   // the cable, so status views can honour an admin-down (shut) link
      vlan: portVlans[name] || 1,
      mode: portModes[name] || "access",
      nativeVlan: trunkNativeVlans[name] || 1
    };
  });
}

// Case-insensitive switch port lookup by name (e.g. "ethernet3" → Ethernet3).
export function switchIfaceByName(device: Device, portName: string): SwitchPort | undefined {
  const lower = String(portName || "").toLowerCase();
  return switchInterfacesWithNames(device).find((p) => p.name.toLowerCase() === lower);
}

// ─── Port list (the data behind the port picker — the dialog is port-picker.ts) ──

// `peerId` (the other end of the cable being made) narrows a router's list to
// the kind of port that cable will use — serial to another router, Ethernet to
// anything else. Offering both let the learner pick "Serial2" for a switch and
// get Ethernet2.
export function buildPortList(deviceId: string, peerId?: string): PortOption[] {
  const device = getDevice(deviceId);
  if (!device) return [];

  if (hasSingleNic(device.type)) {
    // Hosts (and the single-NIC IDS sensor) have one port — auto-select it
    const linked = linkedPortsFor(deviceId);
    const occupied = linked.length > 0;
    return [{
      name: "eth0",
      port: 1,
      available: !occupied,
      connectedTo: occupied ? (linked[0]?.peer?.name || null) : null
    }];
  }

  if (device.type !== "router" && defaultPortCount(device.type) > 0) {
    // Every type with an ethernetPorts count (switch, hub, access point, firewall,
    // internet cloud) enumerates ports the same way — the firewall and cloud used
    // to fall through to an empty list, leaving the picker with a blank column and
    // no way to confirm. Routers name ports per media type, below.
    const ifaces = switchInterfacesWithNames(device);
    return ifaces.map((iface) => ({
      name: iface.name,
      port: iface.portNumber,
      available: !iface.peer,
      connectedTo: iface.peer?.name || null
    }));
  }

  if (device.type === "router") {
    const media = peerId ? portMediaFor(deviceId, peerId) : null;
    const ifaces = routerInterfacesWithNames(device);
    return ifaces
      .filter((iface) => !iface.name.includes(".")) // skip sub-interfaces
      .filter((iface) => !media || iface.type === media)
      .map((iface) => ({
        name: iface.name,
        // The number the NAME carries is what becomes the link's fromPort/toPort,
        // and naming honours it back — so "Ethernet4" picked here is Ethernet4
        // in the inspector and terminal too (it used to be the row's position).
        port: Number(iface.name.replace(/\D+/g, "")) || 1,
        available: !iface.peer,
        connectedTo: iface.peer?.name || null
      }));
  }

  return [];
}

let _setTool: ((tool: string) => void) | null = null;
let _setNetworkPanel: ((open: boolean) => void) | null = null;
let _linkUp: ((aId: string, bId: string) => void) | null = null;
let _openTerminal: ((device: Device) => void) | null = null;
let _stopSimulation: (() => void) | null = null;

export function registerDeviceCallbacks(cbs: {
  setTool: (tool: string) => void;
  setNetworkPanel: (open: boolean) => void;
  linkUp?: (aId: string, bId: string) => void;   // fires when a new cable comes up (first-boot autoconf)
  openTerminal?: (device: Device) => void;        // configuring a CLI device opens its terminal
  stopSimulation?: () => void;                    // clearNetwork tears down an active run first (engine-owned; bridged to avoid the devices→engine cycle)
}) {
  _setTool = cbs.setTool;
  _setNetworkPanel = cbs.setNetworkPanel;
  _linkUp = cbs.linkUp ?? null;
  _openTerminal = cbs.openTerminal ?? null;
  _stopSimulation = cbs.stopSimulation ?? null;
}

export function configureDevice(device: Device): void {
  if (!device) return;
  state.selectedId = device.id;
  state.configuringId = device.id;
  state.drag = null;
  state.panDrag = null;
  state.linkStartId = null;
  // Opening a device's config reverts to the select tool — configuring is a
  // one-shot action, not a sticky mode, so you land back in select afterwards.
  if (_setTool) _setTool("select");
  if (_setNetworkPanel) _setNetworkPanel(true);
  // Configuring a CLI device also brings up its terminal (no-op for devices
  // without a usable one — unmanaged switches, powered-off, LANs).
  if (_openTerminal) _openTerminal(device);
  dom.modeLabel.textContent = `Configuring ${device.name}.`;
  sync().syncPanel();
  sync().render();
}
