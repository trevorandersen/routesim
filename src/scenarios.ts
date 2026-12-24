/**
 * Scenarios — guided challenges. Each scenario provides an initial topology and
 * a goal (a set of checks). The learner edits the network to satisfy the goal,
 * then verifies it. Goal evaluation reuses the headless simulation runner and the
 * topology system. See docs/scenarios.md.
 */
import type { Device, DeviceConfig, Link, FrameHistoryEntry, NetworkLevel, RouteEntry } from "./types";
import { state, sync } from "./state";
import { getDevice, isPhysicalLink, dot1xSession, macsecSession, switchAccessVlan, routerInterfaceOn, type MacsecKeying } from "./devices";
import { stpRingFault } from "./stp";
import { routeTowards, routeNeighbour, runRipConvergence, isLiveInterface } from "./routing";
import { runOspfConvergence } from "./ospf";
import { parseIpv4 } from "./utils";
import { applyConfig } from "./config";
import { normaliseConfig, shiftToPositive } from "./normalise";
import { buildPingEvents, buildDhcpEvents, buildConnectEvents, buildResolveEvents, buildHttpEvents } from "./simulation";
import { buildScanEvents } from "./security/offensive/attacks";
import { CURRICULUM } from "./scenario-library";
import { isNetworkLevel } from "./levels";
import { DEVICE_SPECS, isHost } from "./device-registry";
import { runSimulationHeadless } from "./engine";
import type { SimResult } from "./engine";
import { explainFailedRun } from "./explain";
import { likelyCause, wrongRecordCause } from "./hints";
import type { FailedFlow } from "./hints";

export type ScenarioCheck =
  | { kind: "link"; a: string; b: string; label: string }
  | { kind: "config"; device: string; field: string; equals: unknown; label: string }
  | { kind: "ping"; from: string; to: string; label: string }
  // Isolation: the flow must NOT succeed. `blockedBy` names the device whose
  // policy must be the reason (a firewall's or router's netfilter rules, a
  // managed switch's VLANs): the check then also requires that the same flow
  // WOULD succeed with that policy removed. Without it any failure passes —
  // a closed port, a renumbered host — and the scenario can be "solved"
  // without the concept it teaches.
  | { kind: "ping-fail"; from: string; to: string; blockedBy?: string; label: string }
  | { kind: "tcp"; from: string; to: string; port: number; label: string }
  | { kind: "tcp-fail"; from: string; to: string; port: number; blockedBy?: string; label: string }
  | { kind: "http"; from: string; to: string; path?: string; status?: number; label: string }   // an HTTP GET returns 2xx (or the given status)
  | { kind: "dns"; from: string; name: string; ip?: string; label: string }   // name resolves (optionally to a given address)
  | { kind: "dhcp"; host: string; label: string }
  // `host` holds an authenticated 802.1X session on `switch`: cabled to it now,
  // on a port under 802.1X control (`auto`) now, with a login that succeeded
  // (dot1xSession, devices.ts). A state check — it runs nothing. A `ping` says
  // the port carries data, which a port forced open does too; a goal that asks
  // for authentication states this beside it (consolidation review 2).
  | { kind: "dot1x"; host: string; switch: string; label: string }
  // The cable between `a` and `b` is encrypted with MACsec now (macsecSession,
  // devices.ts). A state check. A link whose key was taken off carries a ping
  // as well as an encrypted one does.
  | { kind: "macsec"; a: string; b: string; keying?: MacsecKeying; label: string }
  // The route `router` uses towards `to` (a device, or an address) is of this
  // kind: a connected network, a static route, or one learnt by RIP or OSPF
  // (routeTowards, routing.ts, once RIP and OSPF have converged as they do
  // before any run). It sends nothing. Reachability does not say which
  // — four static routes "solve" a RIP exercise.
  // `nextHop`, when given, also asks WHICH WAY: the neighbour (a device, or an
  // address) the chosen route goes through. How a route was learnt does not say
  // — OSPF over the slow direct link is still OSPF (release review V7).
  | { kind: "route"; router: string; to: string; via: RouteVia; nextHop?: string; label: string }
  // `router` has a live interface on its cable to `peer` holding the address
  // `ip` — the sub-interface tagged `vlan` when one is given, the untagged
  // parent otherwise (routerInterfaceOn, devices.ts). A state check. A `route`
  // goal towards a host says SOME interface covers the host's current address:
  // one untagged interface, with both PCs moved into its subnet, was credited
  // as two VLAN sub-interfaces (release review V2).
  | { kind: "interface"; router: string; peer: string; ip: string; vlan?: number; label: string }
  // The connection from `from` to `to` (a TCP connect to `port`, or a ping) gets
  // through AND `router` translated it: its PAT rewrote `from`'s source address
  // on the way out and restored it on the replies, in this run (SimResult.nat).
  // Reaching the server says nothing of the kind — cable the client straight to
  // the server's network and it is reached with no router at all (release
  // review V3) — and the router's table says nothing about this connection.
  | { kind: "nat"; from: string; to: string; port?: number; router: string; label: string }
  // The switches of `ring` — each cabled to the next, the last to the first —
  // are live spanning-tree bridges on an intact ring, and convergence has
  // blocked a port on one of its cables (stpRingFault, stp.ts). A state check.
  // The `spanningTree` setting says a switch WOULD run it: it stays true with
  // the switch powered off, and with one side of the ring shut there is no loop
  // left to block (release review V5). Any root will do.
  | { kind: "stp"; ring: string[]; label: string }
  // `host` is cabled to `switch` on an access port in VLAN `vlan`, now
  // (switchAccessVlan, devices.ts). A state check. Isolation does not say which
  // VLAN: two teams are as isolated with their ids swapped (release review V6).
  | { kind: "vlan"; switch: string; host: string; vlan: number; label: string }
  // An IDS sensor raises an alert containing `contains` for a flow from→to (TCP
  // when `port` is given, otherwise a ping). Used for the IDS/SPAN scenario.
  | { kind: "alert"; from: string; to: string; port?: number; contains: string; label: string };

export interface Scenario {
  id: string;
  name: string;
  objective: string;
  topology: unknown;        // { version, devices, links } like a built-in topology — raw (an import is only checked to be an object), so it goes through normaliseConfig on load
  checks: ScenarioCheck[];
  // How the scenario is classified — stated here, on the scenario itself, and
  // nowhere else. Every built-in states both (tests/scenarios.test.ts).
  level?: NetworkLevel;     // the networking level it needs (levels.ts); none stated = always listed
  tags?: string[];          // its topics (scenario-tags.ts) — a chooser submenu each; `security` puts it on the cybersecurity track
  group?: string;           // the older single category of an imported scenario: read as its one tag when it has no `tags`
}

// `note` explains a failed check whose label alone would mislead — an isolation
// goal that IS blocked, but not by the device the scenario asks for.
// `why` is the explanation of a failed check, composed from the failing run's
// own log (explain.ts) — the drops in order, then the post-mortem's diagnosis.
// `hint` goes one step further: the most likely thing WRONG behind it (hints.ts)
// — the cause, never the answer — or absent when no probe fits or the failure
// already names its own cause.
export interface CheckResult { label: string; passed: boolean; note?: string; why?: string[]; hint?: string }
export interface ScenarioResult { id: string; name: string; passed: boolean; checks: CheckResult[] }

// ── Registry ─────────────────────────────────────────────────────────────────

const connectLan: Scenario = {
  id: "connect-lan",
  level: "basic",
  tags: ["switching"],
  name: "Connect a LAN",
  objective: "Link PC-A and PC-B to Switch-1, then ping PC-B from PC-A.",
  topology: {
    version: 1,
    devices: [
      { id: "s1-pc-a", type: "computer", name: "PC-A", x: -220, y: -110,
        config: { ipv4Address: "192.168.1.10", gatewayIpv4Address: "", macAddress: "02:00:00:00:00:0A", arpTable: [] } },
      { id: "s1-sw", type: "switch", name: "Switch-1", x: 0, y: 0,
        config: { managed: false, ethernetPorts: 8, macTable: [] } },
      { id: "s1-pc-b", type: "computer", name: "PC-B", x: -220, y: 110,
        config: { ipv4Address: "192.168.1.20", gatewayIpv4Address: "", macAddress: "02:00:00:00:00:0B", arpTable: [] } },
    ],
    links: [],
  },
  checks: [
    { kind: "link", a: "PC-A", b: "Switch-1", label: "PC-A linked to Switch-1" },
    { kind: "link", a: "PC-B", b: "Switch-1", label: "PC-B linked to Switch-1" },
    { kind: "ping", from: "PC-A", to: "PC-B", label: "PC-A can ping PC-B" },
  ],
};

export const SCENARIOS: Scenario[] = [connectLan, ...CURRICULUM];

// Keep built-in scenario topologies in positive coordinate space.
for (const scenario of SCENARIOS) shiftToPositive(scenario.topology);

export type RouteVia = "connected" | "static" | "rip" | "ospf";
const ROUTE_VIA: Readonly<Record<RouteVia, RouteEntry["type"]>> = { connected: "C", static: "S", rip: "R", ospf: "O" };
const ROUTE_WORDS: Readonly<Record<RouteEntry["type"], string>> = {
  C: "a directly connected network", S: "a static route", R: "a route learnt by RIP", O: "a route learnt by OSPF",
};

export function getScenario(id: string | null): Scenario | undefined {
  return SCENARIOS.find(s => s.id === id);
}

const CHECK_KINDS = new Set(["link", "config", "ping", "ping-fail", "tcp", "tcp-fail", "http", "dns", "dhcp", "dot1x", "macsec", "route", "interface", "vlan", "nat", "stp", "alert"]);
const str = (v: unknown) => typeof v === "string" && v.length > 0;
const optStr = (v: unknown) => v === undefined || str(v);
const optInt = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);

// ── `config` checks: what they may name, and how a value is compared ─────────
//
// A `config` check is data from a file, so both halves are defined here rather
// than left to JavaScript: WHICH fields it may read (with the kind of value
// each holds), and WHAT "equals" means. It used to read any property by name
// and compare with `===`: a misspelt field with no `equals` passed (two absent
// values are identical), and `openPorts` equal to [80,443] could never pass
// (two arrays are never the same object) — review D13.
//
// And a field a device cannot have is not "not set" on it: `managed == false`
// used to pass on a computer, and "no address" on a switch, so a goal naming the
// wrong device was met by the mistake itself (review R8).
//
// So a field has four rules, and they are stated TOGETHER — a kind's are in
// CONFIG_KINDS, a field's in CONFIG_FIELDS — so that a new field or kind cannot
// be given three of them and inherit a fourth by accident:
//
//   applies   which devices have the field at all        (the field's `holder`)
//   default   what a field nobody has touched reads as   (the field's `unset`)
//   compare   whether a stored value meets `equals`      (the kind's `matches`)
//   display   how a value reads in a failed goal         (the kind's `show`)
//
//   text       a string, or null for "not set" (an empty string is not set too)
//   number     a number, or null for "not set" — 0 is a value, not "not set"
//   flag       true or false; a flag that was never touched reads as its default
//   numbers    a list of whole numbers compared as a SET (order and repeats do
//              not matter); null or [] for "none"
//   listening  a host's listening policy: "unrestricted" (it accepts a
//              connection on any port), "closed" (it refuses every one), or the
//              exact set of ports it listens on
type ConfigFieldKind = "text" | "number" | "flag" | "numbers" | "listening";
interface ConfigKind {
  words: string;                                             // what `equals` may be, for an author whose value does not fit
  fits: (equals: unknown) => boolean;                        // is `equals` a value of this kind? (asked at import)
  matches: (stored: unknown, equals: unknown) => boolean;    // compare — `stored` already has the field's default applied
  show: (value: unknown) => string;                          // display, of the stored value and of what the goal needs
  need?: (equals: unknown) => string;                        // …when the two read differently ("it not set")
}

const notSet = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
const showPlain = (v: unknown) => notSet(v) ? "not set" : JSON.stringify(v);
const needPlain = (v: unknown) => notSet(v) ? "it not set" : JSON.stringify(v);
const sameSet = (a: unknown[], b: unknown[]) => { const x = new Set(a), y = new Set(b); return x.size === y.size && [...x].every(n => y.has(n)); };
const isPortList = (v: unknown): v is number[] => Array.isArray(v) && v.every(n => Number.isInteger(n));
// A host's listening policy, from what it stores: no list at all is
// unrestricted, an empty list is closed, otherwise the ports named
// (`ports <host> none` / `closed` / a list — docs/scripting.md).
type Listening = "unrestricted" | "closed" | number[];
const listeningOf = (stored: unknown): Listening => !Array.isArray(stored) ? "unrestricted" : stored.length ? stored as number[] : "closed";
const expectedListening = (equals: unknown): Listening => Array.isArray(equals) ? (equals.length ? equals as number[] : "closed") : equals as Listening;
const showListening = (policy: Listening) => policy === "unrestricted" ? "unrestricted (a connection to any port is accepted)"
  : policy === "closed" ? "closed (every connection is refused)"
  : `ports ${[...new Set(policy)].sort((a, b) => a - b).join(", ")} only`;

const CONFIG_KINDS: Readonly<Record<ConfigFieldKind, ConfigKind>> = {
  text: {
    words: "text, or null for \"not set\"",
    fits: v => v === null || typeof v === "string",
    matches: (stored, equals) => notSet(equals) ? notSet(stored) : stored === equals,
    show: showPlain, need: needPlain,
  },
  number: {
    words: "a number, or null for \"not set\"",
    fits: v => v === null || (typeof v === "number" && Number.isFinite(v)),
    matches: (stored, equals) => notSet(equals) ? notSet(stored) : stored === equals,
    show: showPlain, need: needPlain,
  },
  flag: {
    words: "true or false",
    fits: v => typeof v === "boolean",
    matches: (stored, equals) => stored === equals,
    show: showPlain, need: needPlain,
  },
  // The older way to state a host's ports, kept as it was for the exercises
  // that use it: null and [] both mean "none", and so do a host with no list
  // (unrestricted) and one with an empty list (closed) — it cannot tell the two
  // apart, though they are opposite (consolidation review 2). `listening` can.
  numbers: {
    words: "a list of whole numbers, or null for \"none\"",
    fits: v => v === null || isPortList(v),
    matches: (stored, equals) => notSet(equals) ? notSet(stored) : Array.isArray(stored) && sameSet(stored, equals as number[]),
    show: showPlain, need: needPlain,
  },
  listening: {
    words: "\"unrestricted\", \"closed\", or the list of ports it must listen on",
    fits: v => v === "unrestricted" || v === "closed" || (isPortList(v) && v.every(n => n >= 1 && n <= 65535)),
    matches: (stored, equals) => {
      const have = listeningOf(stored), want = expectedListening(equals);
      return Array.isArray(have) && Array.isArray(want) ? sameSet(have, want) : have === want;
    },
    show: v => showListening(typeof v === "string" ? v as Listening : listeningOf(v)),
    need: v => showListening(expectedListening(v)),
  },
};

// Which devices have a field. Asked when the check is graded, not at import: the
// device may be replaced, or its management turned on, while the learner works.
type FieldHolder = { has: (d: Device) => boolean; who: string };
const HOSTS: FieldHolder = { has: d => isHost(d.type), who: "a computer, laptop or server" };
const SERVERS: FieldHolder = { has: d => d.type === "server", who: "a server" };
const MANAGED_SWITCHES: FieldHolder = { has: d => d.type === "switch" && !!d.config?.managed, who: "a managed switch" };
const WIFI: FieldHolder = { has: d => d.type === "laptop" || d.type === "access-point", who: "a laptop or an access point" };

interface ConfigField {
  kind: ConfigFieldKind;
  holder: FieldHolder;      // applies
  unset?: unknown;          // default: what the field reads as when nothing is stored (a flag nobody has touched, a mask nobody stated)
  read?: (config: Record<string, unknown>) => unknown;   // where the value is kept, when not in a property of the field's own name
  label?: string;           // what a failed goal calls it, when not its own name
}
const text = (holder: FieldHolder): ConfigField => ({ kind: "text", holder });
const flag = (holder: FieldHolder, unset = false): ConfigField => ({ kind: "flag", holder, unset });
const CONFIG_FIELDS: Readonly<Record<string, ConfigField>> = {
  ipv4Address: text(HOSTS), ipSource: text(HOSTS), gatewayIpv4Address: text(HOSTS),
  prefixLength: { kind: "number", holder: HOSTS, unset: 24 },   // a mask nobody stated is /24 (prefixOf)
  macAddress: text({ has: d => isHost(d.type) || (d.type === "switch" && !!d.config?.managed), who: "a computer, laptop, server or managed switch" }),
  dnsServerIp: text(HOSTS),
  openPorts: { kind: "numbers", holder: HOSTS },
  listening: { kind: "listening", holder: HOSTS, read: c => c.openPorts, label: "listening policy" },
  ipForward: flag(HOSTS),
  dnsmasqRunning: flag(SERVERS, true), dhcpRangeStart: text(SERVERS), dhcpRangeEnd: text(SERVERS), dhcpRouterIp: text(SERVERS),
  httpEnabled: flag(SERVERS), httpTitle: text(SERVERS),
  managed: flag({ has: d => d.type === "switch", who: "a switch" }),
  // Spanning tree runs on a managed switch unless it was turned off (stp.ts).
  spanningTree: { ...flag(MANAGED_SWITCHES, true), read: c => (c.stp as { enabled?: boolean } | undefined)?.enabled },
  role: text({ has: d => d.type === "router", who: "a router" }),
  ruleLang: text({ has: d => d.type === "router" || d.type === "firewall", who: "a router or firewall" }),
  ssid: text(WIFI), wifiPassword: text(WIFI),
};
// The fields by name, with the kind of value each holds (for an author, and the tests).
export const CONFIG_CHECK_FIELDS: Readonly<Record<string, ConfigFieldKind>> =
  Object.fromEntries(Object.entries(CONFIG_FIELDS).map(([name, field]) => [name, field.kind]));

// Why this device cannot meet a check on this field, whatever it expects — or null.
function fieldMissing(device: Device, field: string): string | null {
  const holder = CONFIG_FIELDS[field].holder;
  if (holder.has(device)) return null;
  const kind = device.type === "switch" && !device.config?.managed ? "an unmanaged switch" : DEVICE_SPECS[device.type]?.label ?? device.type;
  return `${device.name} (${kind}) has no ${field} setting — that belongs to ${holder.who}, so this goal cannot be met on ${device.name}.`;
}

const hasOwn = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

// Why a `config` check cannot be used, in the author's terms, or null.
function configCheckIssue(k: Record<string, unknown>): string | null {
  if (!str(k.device) || !str(k.field)) return "needs a device and a field";
  const field = k.field as string;
  const kind = hasOwn(CONFIG_FIELDS, field) ? CONFIG_FIELDS[field].kind : null;
  if (!kind) return `names the field "${field}", which a config check cannot read (it can read: ${Object.keys(CONFIG_FIELDS).join(", ")})`;
  if (!hasOwn(k, "equals")) return `has no "equals" — say what ${field} must be${kind === "flag" || kind === "listening" ? "" : " (null for \"not set\")"}`;
  return CONFIG_KINDS[kind].fits(k.equals) ? null : `expects ${field} to equal ${JSON.stringify(k.equals)}, but ${field} holds ${CONFIG_KINDS[kind].words}`;
}

// A `config` goal against a device that has the field (fieldMissing): met, or
// what the device has and what the goal needs. The check passed validation, so
// `equals` has the field's kind.
function configVerdict(device: Device, name: string, equals: unknown): { met: true } | { met: false; reason: string } {
  const field = CONFIG_FIELDS[name], kind = CONFIG_KINDS[field.kind];
  const config = (device.config ?? {}) as Record<string, unknown>;
  const held = field.read ? field.read(config) : config[name];
  // An untouched field is what it is in effect — when the goal asks for a value.
  // A goal that asks for "not set" is asking whether anyone set it, and reads
  // what is stored (so `prefixLength == null` means what it always did).
  const stored = held === undefined && field.unset !== undefined && !notSet(equals) ? field.unset : held;
  if (kind.matches(stored, equals)) return { met: true };
  return { met: false, reason: `${device.name}'s ${field.label ?? name} is ${kind.show(stored)}; the goal needs ${(kind.need ?? kind.show)(equals)}.` };
}

/**
 * Structural validity of one goal check — the discriminant is known and every
 * field that kind's evaluator and the banner renderer read is present and of
 * the right type. Import runs this over every check BEFORE registering, so a
 * malformed scenario never reaches the registry (where re-selecting it would
 * throw in the banner on every load).
 */
export function isValidScenarioCheck(c: unknown): c is ScenarioCheck {
  if (!c || typeof c !== "object") return false;
  const k = c as any;
  if (!CHECK_KINDS.has(k.kind) || !str(k.label)) return false;
  switch (k.kind) {
    case "link":     return str(k.a) && str(k.b);
    case "config":   return configCheckIssue(k) === null;
    case "ping":     return str(k.from) && str(k.to);
    // The optional fields are typed too: a string `status: "200"` could never
    // equal the numeric status the run returns, so the check could never pass.
    case "http":     return str(k.from) && str(k.to) && optStr(k.path) && optInt(k.status, 100, 599);
    case "ping-fail": return str(k.from) && str(k.to) && optStr(k.blockedBy);
    case "tcp": case "tcp-fail":
      return str(k.from) && str(k.to) && Number.isInteger(k.port) && k.port >= 1 && k.port <= 65535
        && (k.kind === "tcp" || optStr(k.blockedBy));
    case "dns":      return str(k.from) && str(k.name) && optStr(k.ip);
    case "dhcp":     return str(k.host);
    case "dot1x":    return str(k.host) && str(k.switch);
    case "macsec":   return str(k.a) && str(k.b) && (k.keying === undefined || k.keying === "derived" || k.keying === "static");
    case "route":    return str(k.router) && str(k.to) && typeof k.via === "string" && hasOwn(ROUTE_VIA, k.via) && (k.nextHop === undefined || str(k.nextHop));
    case "interface": return str(k.router) && str(k.peer) && typeof k.ip === "string" && parseIpv4(k.ip) !== null && optInt(k.vlan, 1, 4094);
    case "nat":      return str(k.from) && str(k.to) && str(k.router) && optInt(k.port, 1, 65535);
    case "stp":      return Array.isArray(k.ring) && k.ring.length >= 3 && k.ring.every(str) && new Set(k.ring.map((r: string) => r.toLowerCase())).size === k.ring.length;
    case "vlan":     return str(k.switch) && str(k.host) && Number.isInteger(k.vlan) && optInt(k.vlan, 1, 4094);
    case "alert":    return str(k.from) && str(k.to) && str(k.contains) && optInt(k.port, 1, 65535);
  }
  return false;
}

/**
 * Why an imported value is not a usable scenario, or null when it is. Covers
 * everything the registry's readers touch: the chooser reads `id`/`name`/
 * `level`/`tags`/`group`, the banner and `scenario goal` print `objective` (a missing or
 * non-string one threw there), and every check is read field by field.
 * (The topology is normalised separately — that is the throw-prone step.)
 */
export function scenarioIssue(s: unknown): string | null {
  if (!s || typeof s !== "object" || Array.isArray(s)) return "it is not a scenario object";
  const k = s as any;
  if (!str(k.id)) return "it has no id";
  if (!str(k.name)) return `"${k.id}" has no name`;
  if (typeof k.objective !== "string") return `"${k.id}" needs an objective (text)`;
  if (k.level !== undefined && !(typeof k.level === "string" && isNetworkLevel(k.level))) return `"${k.id}" has a level that is not basic, intermediate or advanced`;
  if (k.tags !== undefined && !(Array.isArray(k.tags) && k.tags.every(str))) return `"${k.id}" has tags that are not a list of text`;
  if (k.group !== undefined && typeof k.group !== "string") return `"${k.id}" has a group that is not text`;
  if (!k.topology || typeof k.topology !== "object") return `"${k.id}" has no topology`;
  if (!Array.isArray(k.checks)) return `"${k.id}" has no checks list`;
  const bad = k.checks.findIndex((c: unknown) => !isValidScenarioCheck(c));
  if (bad >= 0) {
    // A config check says exactly what is wrong with it: its mistakes (a
    // misspelt field, no expectation) are the ones that used to pass unseen.
    const c = k.checks[bad];
    const detail = c && typeof c === "object" && c.kind === "config" && str(c.label) ? configCheckIssue(c) : null;
    return detail ? `"${k.id}" check ${bad + 1} ${detail}` : `"${k.id}" check ${bad + 1} is malformed (a missing or mistyped field)`;
  }
  return null;
}

// Removes a scenario from the runtime registry — import rolls back with this
// when a validated scenario still fails to load.
export function unregisterScenario(id: string): void {
  const idx = SCENARIOS.findIndex(s => s.id === id);
  if (idx >= 0) SCENARIOS.splice(idx, 1);
}

// Adds (or replaces) a scenario in the runtime registry — used by JSON import.
export function registerScenario(scenario: Scenario): void {
  const idx = SCENARIOS.findIndex(s => s.id === scenario.id);
  if (idx >= 0) SCENARIOS[idx] = scenario;
  else SCENARIOS.push(scenario);
}

// ── Loading & evaluation ─────────────────────────────────────────────────────

export function loadScenario(id: string): boolean {
  const scenario = getScenario(id);
  if (!scenario) return false;
  applyConfig(normaliseConfig(scenario.topology));
  state.activeScenarioId = id;
  // Scenarios default to realistic resolution: a device name needs DNS (goal
  // checks resolve by IP themselves, so this only shapes the learner's terminal).
  state.options.instantDns = false;
  sync().syncOptionControls();
  sync().syncScenarioPanel();
  return true;
}

// What a saved or shared network remembers besides its devices and cables:
// the scenario it belonged to and the name-resolution mode that stood with it
// — the two things a load changes along with the network (the pair the undo
// snapshot carries). Autosave keeps it; a shared link carries it.
export interface SessionContext { scenarioId: string | null; instantDns: boolean }

export const sessionContext = (): SessionContext => ({ scenarioId: state.activeScenarioId ?? null, instantDns: state.options.instantDns });

// Put that context back over a network that has just been loaded. Call it
// AFTER the load (and after the load's undo point, so Undo restores what stood
// before). The context is input from a file, a store or a link: a scenario id
// this page does not know restores no scenario, and anything that is not a
// boolean leaves Instant DNS alone. `keepInstantDns` is for a boot where the
// URL named Instant DNS itself — the URL wins. Returns the scenario resumed.
export function resumeSession(context: unknown, keepInstantDns = false): Scenario | null {
  const { scenarioId, instantDns } = (context && typeof context === "object" ? context : {}) as { scenarioId?: unknown; instantDns?: unknown };
  const scenario = typeof scenarioId === "string" ? getScenario(scenarioId) ?? null : null;
  state.activeScenarioId = scenario ? scenario.id : null;
  if (!keepInstantDns && typeof instantDns === "boolean") state.options.instantDns = instantDns;
  sync().syncOptionControls();
  sync().syncScenarioPanel();
  return scenario;
}

function resolve(ref: string): Device | undefined {
  const byId = getDevice(ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  return state.devices.find(d => d.name.toLowerCase() === lower);
}

function linkExists(aId: string, bId: string): boolean {
  return state.links.some(l =>
    isPhysicalLink(l) && ((l.from === aId && l.to === bId) || (l.from === bId && l.to === aId)));
}

// Names a Check in the note left if it stops an animated run (engine beginRun).
const CHECK_PURPOSE = "the scenario Check";

// Why the check being evaluated came out the way it did — set by whichever
// step decided it (a builder's refusal, the headless run, a missing device or
// cable), read by evaluateCheck when the check fails. A grade that only says
// "✗" scores; one that says why teaches.
let checkWhy: string[] = [];
let checkHint: string | null = null;
const because = (...reasons: string[]): false => { checkWhy = reasons; return false; };
const HINTED = new Set(["ping", "tcp", "http", "dns", "dhcp"]);
// Run a flow headlessly, keeping the explanation of a failure and the likely
// cause behind it (probed now, while the network is as the run left it).
function run(...args: Parameters<typeof runSimulationHeadless>): SimResult {
  const result = runSimulationHeadless(...args);
  checkWhy = explainFailedRun(result);
  const [, originId, target, mode = "ping", port] = args;
  const from = getDevice(originId);
  checkHint = !result.success && from && HINTED.has(mode)
    ? likelyCause({ from, target, kind: mode as FailedFlow["kind"], port, log: result.log, diagnosis: result.diagnosis, resolvedIp: result.resolvedIp, refused: result.refused })
    : null;
  return result;
}
// A flow its builder refused to start (no cable, no address, no nameserver…).
function refusedFlow(from: Device, target: string, kind: FailedFlow["kind"], port: number | null, refusal: string): false {
  checkWhy = [refusal];
  checkHint = likelyCause({ from, target, kind, port, refusal });
  return false;
}
const missing = (ref: string) => `There is no device called ${ref}.`;

function evaluate(check: ScenarioCheck): boolean {
  if (check.kind === "link") {
    const a = resolve(check.a); const b = resolve(check.b);
    if (!a) return because(missing(check.a));
    if (!b) return because(missing(check.b));
    return linkExists(a.id, b.id) || because(`No cable joins ${a.name} and ${b.name}.`);
  }
  if (check.kind === "config") {
    const d = resolve(check.device);
    if (!d) return because(missing(check.device));
    const none = fieldMissing(d, check.field);
    if (none) return because(none);
    const verdict = configVerdict(d, check.field, check.equals);
    return verdict.met || because(verdict.reason);
  }
  if (check.kind === "ping") return pingFlow(check.from, check.to) === "through";
  if (check.kind === "tcp") return tcpFlow(check.from, check.to, check.port) === "through";
  if (check.kind === "http") {
    const from = resolve(check.from);
    if (!from) return because(missing(check.from));
    const target = flowTarget(from, check.to);
    if (target.fault) return because(target.fault);
    const to = target.text;
    const setup = buildHttpEvents(from, to, 80, check.path || "/");
    if (typeof setup === "string") return refusedFlow(from, to, "http", 80, setup);
    const r = run(setup, from.id, to, "http", 80, CHECK_PURPOSE);
    const good = check.status != null ? r.httpStatus === check.status : (r.httpStatus != null && r.httpStatus >= 200 && r.httpStatus < 300);
    if (!good && !checkWhy.length) {
      checkWhy = [r.httpStatus != null ? `The server answered ${r.httpStatus}${check.status != null ? `; the goal needs ${check.status}` : ""}.`
        : `${from.name} reached port 80 but no web service answered the GET.`];
    }
    return flowOutcome(target, r, good) === "through";
  }
  if (check.kind === "dns") {
    const from = resolve(check.from);
    if (!from) return because(missing(check.from));
    const setup = buildResolveEvents(from, check.name, null, null);
    if (typeof setup === "string") return refusedFlow(from, check.name, "dns", null, setup);
    const r = run(setup, from.id, check.name, "dns", null, CHECK_PURPOSE);
    if (!r.resolvedIp) return false;
    if (!check.ip || r.resolvedIp === check.ip) return true;
    checkHint = wrongRecordCause(from, check.name, r.resolvedIp);
    return because(`${check.name} resolves to ${r.resolvedIp}; the goal needs ${check.ip}.`);
  }
  if (check.kind === "dhcp") {
    const host = resolve(check.host);
    if (!host) return because(missing(check.host));
    const setup = buildDhcpEvents(host);
    if (typeof setup === "string") return refusedFlow(host, "", "dhcp", null, setup);
    const leased = run(setup, host.id, "", "dhcp", null, CHECK_PURPOSE).success;
    // A Discover nobody serves is ignored, not dropped — no device logs a
    // reason — so say what silence means here.
    if (!leased && !checkWhy.length) {
      checkWhy = [`No DHCP server answered ${host.name}'s Discover: nothing on its segment is handing out addresses (a server needs a dhcp-range in dnsmasq.conf and a running dnsmasq; a router needs an address on that interface).`];
    }
    return leased;
  }
  if (check.kind === "dot1x") {
    const host = resolve(check.host); const sw = resolve(check.switch);
    if (!host) return because(missing(check.host));
    if (!sw) return because(missing(check.switch));
    const session = dot1xSession(sw, host);
    return session.authenticated || because(session.reason);
  }
  if (check.kind === "macsec") {
    const a = resolve(check.a); const b = resolve(check.b);
    if (!a) return because(missing(check.a));
    if (!b) return because(missing(check.b));
    const session = macsecSession(a, b);
    if (!session.secured) return because(session.reason);
    // `keying` also asks how: a key derived from the 802.1X login, or a pre-shared one.
    if (check.keying === undefined || session.keying === check.keying) return true;
    const KEYED: Record<MacsecKeying, [string, string]> = {
      derived: ["a key derived from the 802.1X login", "both ends to derive the key from the 802.1X login"],
      static: ["a pre-shared key", "a pre-shared key on both ends"],
    };
    return because(`The ${a.name} ↔ ${b.name} link is encrypted with ${KEYED[session.keying][0]}; the goal needs ${KEYED[check.keying][1]}.`);
  }
  if (check.kind === "route") {
    const router = resolve(check.router);
    if (!router) return because(missing(check.router));
    if (router.type !== "router") return because(`${router.name} is not a router, so it has no routing table.`);
    const target = resolve(check.to);
    const ip = target ? target.config?.ipv4Address || "" : check.to;
    if (target && !ip) return because(`${target.name} has no IP address to route towards.`);
    if (parseIpv4(ip) === null) return because(missing(check.to));
    const whom = target ? `${target.name} (${ip})` : ip;
    const through = check.nextHop === undefined ? undefined : resolve(check.nextHop);
    if (check.nextHop !== undefined && !through && parseIpv4(check.nextHop) === null) return because(missing(check.nextHop));
    const want = ROUTE_VIA[check.via];
    // The table as a run would find it: every run starts by letting RIP and
    // OSPF converge (beginRun, engine.ts), and so does this question.
    runRipConvergence();
    runOspfConvergence();
    const route = routeTowards(router, ip);
    if (!route) return because(`${router.name} has no route to ${whom}; the goal needs ${ROUTE_WORDS[want]}.`);
    const found = `${route.network}${route.nextHop ? ` via ${route.nextHop}` : ""}`;
    if (route.type !== want) return because(`${router.name} reaches ${whom} by ${ROUTE_WORDS[route.type]} (${found}); the goal needs ${ROUTE_WORDS[want]}.`);
    if (check.nextHop === undefined) return true;
    // Which way. A goal that names a device asks which device the next hop IS
    // (routeNeighbour); one that gives an address compares addresses.
    const neighbour = routeNeighbour(router, route);
    if (through ? neighbour?.id === through.id : route.nextHop === check.nextHop) return true;
    const wanted = through?.name ?? check.nextHop;
    return because(route.nextHop
      ? `${router.name} reaches ${whom} by ${ROUTE_WORDS[route.type]} through ${neighbour?.name ?? route.nextHop} (${found}); the goal needs the route to go through ${wanted}.`
      : `${router.name} reaches ${whom} by ${ROUTE_WORDS[route.type]} (${found}), which goes through no neighbour; the goal needs the route to go through ${wanted}.`);
  }
  if (check.kind === "nat") {
    const from = resolve(check.from); const router = resolve(check.router);
    if (!from) return because(missing(check.from));
    if (!router) return because(missing(check.router));
    if (router.type !== "router") return because(`${router.name} is not a router, so it translates nothing.`);
    const to = flowTarget(from, check.to);
    if (to.fault) return because(to.fault);
    const port = check.port ?? null;
    const mode = port == null ? "ping" : "tcp";
    const setup = port == null ? buildPingEvents(from, to.text) : buildConnectEvents(from, to.text, port);
    if (typeof setup === "string") return refusedFlow(from, to.text, mode, port, setup);
    const r = run(setup, from.id, to.text, mode, port, CHECK_PURPOSE);
    if (flowOutcome(to, r) !== "through") return false;
    // Both halves, by this router, of THIS connection: its protocol, its source
    // and the address that answered it. A run may hold another flow — the DNS
    // lookup that found the address — and that one being translated says nothing
    // about this one (review F4). The restore must be of the same translation.
    const mine = (r.nat ?? []).filter(e => e.routerId === router.id && e.insideIp === from.config?.ipv4Address);
    const out = mine.filter(e => e.kind === "translated" && e.protocol === (port == null ? "icmp" : "tcp") && e.destIp === r.responderIp);
    const there = to.device?.name ?? to.text;
    const lookup = mine.some(e => e.protocol === "udp") ? ` (it translated only the DNS lookup for ${there})` : "";
    if (!out.length) return because(`${from.name} reached ${there}, but not through ${router.name}'s NAT: ${router.name} translated nothing in this connection${lookup}. The goal needs ${router.name} to rewrite ${from.name}'s source address to its own outside address.`);
    const restored = mine.some(e => e.kind === "restored" && out.some(o => o.protocol === e.protocol && o.outsideIp === e.outsideIp && o.outsidePort === e.outsidePort && o.destIp === e.destIp));
    return restored || because(`${router.name} translated ${from.name}'s packets on the way out, but the replies did not come back through it to be restored.`);
  }
  if (check.kind === "stp") {
    const ring: Device[] = [];
    for (const ref of check.ring) {
      const d = resolve(ref);
      if (!d) return because(missing(ref));
      ring.push(d);
    }
    const wrong = stpRingFault(ring);
    if (!wrong) return true;
    const open = "the ring is open, so there is no redundant path for spanning tree to block.";
    switch (wrong.fault) {
      case "repeated": return because(`${wrong.device.name} is named twice; a ring needs at least three different switches.`);
      case "not-a-switch": return because(`${wrong.device.name} is not a switch, so it runs no spanning tree.`);
      case "powered-off": return because(`${wrong.device.name} is powered off, so it runs no spanning tree and the ring is open.`);
      case "unmanaged": return because(`${wrong.device.name} is unmanaged, and an unmanaged switch runs no spanning tree.`);
      case "disabled": return because(`Spanning tree is switched off on ${wrong.device.name}.`);
      case "no-cable": return because(`No cable joins ${wrong.a.name} and ${wrong.b.name}: ${open}`);
      case "shut": return because(`The cable between ${wrong.a.name} and ${wrong.b.name} is shut down: ${open}`);
      case "nothing-blocked": return because("Spanning tree has not blocked a port on the ring.");
    }
  }
  if (check.kind === "interface") {
    const router = resolve(check.router); const peer = resolve(check.peer);
    if (!router) return because(missing(check.router));
    if (!peer) return because(missing(check.peer));
    if (router.type !== "router") return because(`${router.name} is not a router, so it has no interfaces to ask about.`);
    const tag = check.vlan ?? null;
    const iface = routerInterfaceOn(router, peer, tag);
    if (iface === "not-cabled") return because(`No cable joins ${router.name} and ${peer.name}.`);
    if (!iface) return because(tag == null
      ? `${router.name}'s port to ${peer.name} has no address of its own, only sub-interfaces; the goal needs ${check.ip} on the port itself (untagged).`
      : `${router.name} has no VLAN ${tag} sub-interface on its cable to ${peer.name}.`);
    const which = `${router.name}'s ${tag == null ? "interface" : `VLAN ${tag} sub-interface`} to ${peer.name}`;
    const has = iface.config.ipv4Address;
    if (has !== check.ip) return because(`${which} has ${has ? `the address ${has}` : "no address"}; the goal needs ${check.ip}.`);
    if (!isLiveInterface(iface)) return because(`${router.name}'s cable to ${peer.name} is shut down, so the interface on it is not up.`);
    return true;
  }
  if (check.kind === "vlan") {
    const sw = resolve(check.switch); const host = resolve(check.host);
    if (!sw) return because(missing(check.switch));
    if (!host) return because(missing(check.host));
    if (host === sw) return because(`${sw.name} is the switch itself; the goal needs a device cabled to it.`);
    const at = switchAccessVlan(sw, host);
    switch (at.state) {
      case "not-cabled": return because(`${host.name} is not cabled to ${sw.name}.`);
      case "not-a-switch": return because(`${sw.name} is not a switch, so it has no VLANs to put ${host.name} in.`);
      case "unmanaged": return because(`${sw.name} is unmanaged, so its ports are in no VLAN; the goal needs ${host.name} on an access port in VLAN ${check.vlan}.`);
      case "trunk": return because(`${host.name} is on ${sw.name} ${at.port}, which is a trunk port; the goal needs an access port in VLAN ${check.vlan}.`);
      case "access": return at.vlan === check.vlan || because(`${host.name} is on ${sw.name} ${at.port}, an access port in VLAN ${at.vlan}; the goal needs VLAN ${check.vlan}.`);
    }
  }
  if (check.kind === "alert") {
    const from = resolve(check.from);
    if (!from) return false;
    const target = flowTarget(from, check.to);
    if (target.fault) return because(target.fault);
    const to = target.text;
    // Clear prior alerts so the check only sees this flow's detections.
    for (const d of state.devices) if (d.type === "ids") (d.config).alerts = [];
    // A Red Team source launches its port scan against the target — the burst of
    // SYN probes is what an IDS rule matches. Any other source uses a TCP connect
    // (when a port is given) or a ping.
    if (from.type === "attacker") {
      const setup = buildScanEvents(from, check.to);
      if (typeof setup === "string") return because(setup);
      runSimulationHeadless(setup, from.id, "", "attack", null, CHECK_PURPOSE);
    } else {
      const setup = check.port != null ? buildConnectEvents(from, to, check.port) : buildPingEvents(from, to);
      if (typeof setup === "string") return because(setup);
      runSimulationHeadless(setup, from.id, to, check.port != null ? "tcp" : "ping", check.port ?? null, CHECK_PURPOSE);
    }
    const needle = check.contains.toLowerCase();
    const sensors = state.devices.filter(d => d.type === "ids");
    if (sensors.some(d => (d.config?.alerts || []).some((a: string) => a.toLowerCase().includes(needle)))) return true;
    return because(sensors.length
      ? `No sensor raised an alert containing "${check.contains}" for this flow — check that a rule matches it and that the traffic reaches the sensor.`
      : "There is no IDS sensor in the network to raise the alert.");
  }
  return false;
}

// ── Isolation checks ─────────────────────────────────────────────────────────

// Where a goal's flow is going, as its author wrote it. A DEVICE: the flow is
// sent to the address it has now, and the goal is about that device — only its
// own answer meets it, or refuses it. Or text: an address or a DNS name, and the
// goal is about whoever holds or resolves to it.
//
// The device is kept whether or not it has an address. Without one a host cannot
// be sent anything, and that is `fault`; falling back to its NAME sent the flow
// to whatever a DNS record of the same name pointed at, which then answered for
// it (review F2). A router has no single address, so its name is still looked
// up — but the answer must be the router's.
//
// `fault` is also the source holding the device's address: whatever it does with
// it — answer, or refuse itself — nothing is sent to the device named (release
// review V1).
interface FlowTarget { text: string; device: Device | null; fault?: string }
function flowTarget(from: Device, ref: string): FlowTarget {
  const device = resolve(ref);
  if (!device) return { text: ref, device: null };
  const ip = device.config?.ipv4Address;
  if (!ip) return { text: ref, device, ...(isHost(device.type) ? { fault: `${device.name} has no IP address, so nothing can be sent to it. The goal is about ${device.name}.` } : {}) };
  return { text: ip, device, ...(device.id !== from.id && from.config?.ipv4Address === ip
    ? { fault: `${from.name} holds ${device.name}'s address (${ip}) itself, so nothing is sent to ${device.name}. The goal is about ${device.name}.` } : {}) };
}

// What a goal's flow showed about the target it names. `missed` is neither
// outcome — the flow never put the question to that device — so it meets no
// delivery goal and is no evidence of a block either.
type FlowOutcome = "through" | "stopped" | "missed";
function missed(why: string): "missed" {
  checkHint = null;   // a likely cause of the flow's failure is beside the point: it asked the wrong device
  because(why);
  return "missed";
}
// A flow that ended with an answer or a refusal: was it the named device's? The
// engine says whose it was (SimResult.responderId, .refusedBy); the simulator's
// verdict on the ADDRESS is right either way, and is what a goal that names an
// address still gets.
function flowOutcome(to: FlowTarget, r: SimResult, met = r.success): FlowOutcome {
  const spoke = met ? r.responderId : r.refusedBy;
  if (to.device && spoke !== to.device.id && (met || spoke)) {
    const who = spoke ? getDevice(spoke)?.name : undefined;
    return missed(`${who ?? "Another device"} ${met ? "answered" : "refused the connection"} for ${r.resolvedIp ?? to.text}, not ${to.device.name}: the goal is about ${to.device.name}.`);
  }
  return met ? "through" : "stopped";
}

function pingFlow(fromRef: string, toRef: string): FlowOutcome {
  const from = resolve(fromRef);
  if (!from) { because(missing(fromRef)); return "stopped"; }
  const to = flowTarget(from, toRef);
  if (to.fault) return missed(to.fault);
  const setup = buildPingEvents(from, to.text);
  if (typeof setup === "string") { refusedFlow(from, to.text, "ping", null, setup); return "stopped"; }
  return flowOutcome(to, run(setup, from.id, to.text, "ping", null, CHECK_PURPOSE));
}

function tcpFlow(fromRef: string, toRef: string, port: number): FlowOutcome {
  const from = resolve(fromRef);
  if (!from) { because(missing(fromRef)); return "stopped"; }
  const to = flowTarget(from, toRef);
  if (to.fault) return missed(to.fault);
  const setup = buildConnectEvents(from, to.text, port);
  if (typeof setup === "string") { refusedFlow(from, to.text, "tcp", port, setup); return "stopped"; }
  const r = run(setup, from.id, to.text, "tcp", port, CHECK_PURPOSE);
  if (!r.success && r.refused && !checkWhy.length) checkWhy = [`${to.text} refused the connection: nothing listens on port ${port} there (it answered RST).`];
  return flowOutcome(to, r);
}

// Take a device's traffic policy out of the way, in place, and name what was
// removed (for the note). null = this device type has no policy to remove.
function removePolicy(guard: Device): string | null {
  const config = guard.config;
  if (!config) return null;
  if (guard.type === "firewall" || guard.type === "router") {
    config.rules = [];
    config.policy = {};          // every chain falls back to ACCEPT
    return "rules";
  }
  if (guard.type === "switch") {
    config.managed = false;      // an unmanaged switch is one flat broadcast domain
    return "VLANs";
  }
  return null;
}

// Run `flow` in a what-if copy of the network with `guard`'s policy removed.
// Every device's config is swapped for a deep copy first and the originals put
// back afterwards, so nothing the what-if run learns (ARP caches, MAC tables,
// conntrack-visible NAT entries, IDS alerts) or changes (the removed policy)
// survives it. The link flags a run can set are restored too.
function wouldSucceedWithout(guard: Device, flow: () => FlowOutcome): { succeeds: boolean; removed: string | null } {
  const savedConfigs = state.devices.map(d => d.config);
  const savedLinks = state.links.map(l => ({ stpBlocked: l.stpBlocked, dot1xAuthorized: l.dot1xAuthorized }));
  for (const d of state.devices) if (d.config) d.config = JSON.parse(JSON.stringify(d.config));
  try {
    const removed = removePolicy(guard);
    return { succeeds: removed !== null && flow() === "through", removed };
  } finally {
    state.devices.forEach((d, i) => { d.config = savedConfigs[i]; });
    state.links.forEach((l, i) => { l.stpBlocked = savedLinks[i].stpBlocked; l.dot1xAuthorized = savedLinks[i].dot1xAuthorized; });
  }
}

// An isolation goal: the flow must fail — and, when the check names who must
// block it, fail BECAUSE of that device. The test for "because" is a what-if:
// the same flow, re-run with only that device's policy removed, must get
// through. A flow that is dead for some other reason (a closed port, a host
// moved to another subnet, an address that no longer exists) stays dead in the
// what-if, so it does not pass — and the note says so, since the label alone
// ("Telnet is blocked") would read as satisfied.
function evaluateIsolation(blockedBy: string | undefined, flow: () => FlowOutcome): { passed: boolean; note?: string; why?: string[]; hint?: string } {
  const outcome = flow();
  // The flow was never put to the device the goal names (it has no address, the
  // source holds its address, or another device answered or refused for it), so
  // the run is no evidence that anything blocks the way to it (V1, F2).
  if (outcome === "missed") return { passed: false, note: `${checkWhy[0]} This does not show that the flow is blocked.` };
  if (outcome === "through") {
    const guard = blockedBy ? resolve(blockedBy) : undefined;
    return { passed: false, why: ["The flow got through: nothing on its path drops it yet."], ...(guard ? { hint: `Nothing on ${guard.name} stops this flow yet.` } : {}) };
  }
  if (!blockedBy) return { passed: true };
  const guard = resolve(blockedBy);
  if (!guard) return { passed: false, note: `${blockedBy} is missing — the goal is to block this at ${blockedBy}.` };
  const whatIf = wouldSucceedWithout(guard, flow);
  if (whatIf.succeeds) return { passed: true };
  const policy = whatIf.removed ?? "configuration";
  return {
    passed: false,
    note: `It is blocked, but not by ${guard.name}: with ${guard.name}'s ${policy} out of the way it still fails, so something else is stopping it. The goal is to block it at ${guard.name}.`,
  };
}

function evaluateCheck(check: ScenarioCheck): CheckResult {
  if (check.kind === "ping-fail") {
    return { label: check.label, ...evaluateIsolation(check.blockedBy, () => pingFlow(check.from, check.to)) };
  }
  if (check.kind === "tcp-fail") {
    return { label: check.label, ...evaluateIsolation(check.blockedBy, () => tcpFlow(check.from, check.to, check.port)) };
  }
  checkWhy = [];
  checkHint = null;
  const passed = evaluate(check);
  return { label: check.label, passed, ...(!passed && checkWhy.length ? { why: checkWhy } : {}), ...(!passed && checkHint ? { hint: checkHint } : {}) };
}

// Grading runs real headless simulations against live state (DHCP, ping, TCP,
// DNS, HTTP, scans), so a check can mutate the very network it grades — most
// visibly a `dhcp` check re-addresses the learner's host through a real lease,
// and every check appends to the wires' frame history. None of that should
// outlive the grade (review R34). We clone the mutable state, run the whole
// check set against it — so one check still sees another's side effects, e.g. a
// `dns` check reading the address a `dhcp` check just assigned — then restore.
interface GradingState {
  configs: Array<{ device: Device; data: string }>;
  frameHistories: Array<{ link: Link; copy: FrameHistoryEntry[] | undefined }>;
}

function saveGradingState(): GradingState {
  return {
    // Serialise each config: a check mutates it in place (e.g. DHCP sets the
    // address), so a shallow copy of the object would still be the mutated one.
    configs: state.devices.map(d => ({ device: d, data: JSON.stringify(d.config ?? {}) })),
    // A headless run appends to link.frameHistory (pushes onto the same array),
    // so keep a copy of the array as it stood, not the live reference.
    frameHistories: state.links.map(l => ({ link: l, copy: l.frameHistory ? [...l.frameHistory] : undefined })),
  };
}

function restoreGradingState(saved: GradingState): void {
  for (const { device, data } of saved.configs) {
    const cfg = device.config;
    const restored = JSON.parse(data);
    if (!cfg) { device.config = restored; continue; }
    // Rewrite the existing config object in place so its identity survives — the
    // per-frame port-mode/VLAN memoisation keys on it (normalise.ts).
    for (const k of Object.keys(cfg) as (keyof DeviceConfig)[]) delete cfg[k];
    Object.assign(cfg, restored);
  }
  for (const { link, copy } of saved.frameHistories) {
    if (copy === undefined) delete link.frameHistory;
    else link.frameHistory = copy;
  }
}

export function checkScenario(scenario: Scenario): ScenarioResult {
  const saved = saveGradingState();
  try {
    const checks = scenario.checks.map(evaluateCheck);
    return { id: scenario.id, name: scenario.name, passed: checks.every(c => c.passed), checks };
  } finally {
    restoreGradingState(saved);
  }
}
