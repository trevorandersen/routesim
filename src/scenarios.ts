/**
 * Scenarios — guided challenges. Each scenario provides an initial topology and
 * a goal (a set of checks). The learner edits the network to satisfy the goal,
 * then verifies it. Goal evaluation reuses the headless simulation runner and the
 * topology system. See docs/scenarios.md.
 */
import type { Device, DeviceConfig, Link, FrameHistoryEntry, NetworkLevel } from "./types";
import { state, sync } from "./state";
import { getDevice, isPhysicalLink, dot1xSession } from "./devices";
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

export function getScenario(id: string | null): Scenario | undefined {
  return SCENARIOS.find(s => s.id === id);
}

const CHECK_KINDS = new Set(["link", "config", "ping", "ping-fail", "tcp", "tcp-fail", "http", "dns", "dhcp", "dot1x", "alert"]);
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
//   text     a string, or null for "not set" (an empty string is not set too)
//   number   a number, or null for "not set" — 0 is a value, not "not set"
//   flag     true or false; a flag that was never touched reads as its default
//   numbers  a list of whole numbers compared as a SET (order and repeats do
//            not matter); null or [] for "none"
type ConfigFieldKind = "text" | "number" | "flag" | "numbers";
export const CONFIG_CHECK_FIELDS: Readonly<Record<string, ConfigFieldKind>> = {
  ipv4Address: "text", prefixLength: "number", ipSource: "text", gatewayIpv4Address: "text", macAddress: "text",
  dnsServerIp: "text", openPorts: "numbers", ipForward: "flag",
  dnsmasqRunning: "flag", dhcpRangeStart: "text", dhcpRangeEnd: "text", dhcpRouterIp: "text",
  httpEnabled: "flag", httpTitle: "text",
  managed: "flag", role: "text", ruleLang: "text", ssid: "text", wifiPassword: "text",
};
// Which devices have each field at all. A field a device cannot have is not "not
// set" on it: `managed == false` used to pass on a computer, and "no address"
// on a switch, so a goal naming the wrong device was met by the mistake itself
// (review R8). Asked when the check is graded, not at import: the device may be
// replaced, or its management turned on, while the learner works.
type FieldHolder = { has: (d: Device) => boolean; who: string };
const HOSTS: FieldHolder = { has: d => isHost(d.type), who: "a computer, laptop or server" };
const SERVERS: FieldHolder = { has: d => d.type === "server", who: "a server" };
const WIFI: FieldHolder = { has: d => d.type === "laptop" || d.type === "access-point", who: "a laptop or an access point" };
const CONFIG_FIELD_HOLDERS: Readonly<Record<string, FieldHolder>> = {
  ipv4Address: HOSTS, prefixLength: HOSTS, ipSource: HOSTS, gatewayIpv4Address: HOSTS,
  dnsServerIp: HOSTS, openPorts: HOSTS, ipForward: HOSTS,
  macAddress: { has: d => isHost(d.type) || (d.type === "switch" && !!d.config?.managed), who: "a computer, laptop, server or managed switch" },
  dnsmasqRunning: SERVERS, dhcpRangeStart: SERVERS, dhcpRangeEnd: SERVERS, dhcpRouterIp: SERVERS,
  httpEnabled: SERVERS, httpTitle: SERVERS,
  managed: { has: d => d.type === "switch", who: "a switch" },
  role: { has: d => d.type === "router", who: "a router" },
  ruleLang: { has: d => d.type === "router" || d.type === "firewall", who: "a router or firewall" },
  ssid: WIFI, wifiPassword: WIFI,
};
// Why this device cannot meet a check on this field, whatever it expects — or null.
function fieldMissing(device: Device, field: string): string | null {
  const holder = CONFIG_FIELD_HOLDERS[field];
  if (holder.has(device)) return null;
  const kind = device.type === "switch" && !device.config?.managed ? "an unmanaged switch" : DEVICE_SPECS[device.type]?.label ?? device.type;
  return `${device.name} (${kind}) has no ${field} setting — that belongs to ${holder.who}, so this goal cannot be met on ${device.name}.`;
}

const CONFIG_KIND_WORDS: Record<ConfigFieldKind, string> = {
  text: "text, or null for \"not set\"", number: "a number, or null for \"not set\"",
  flag: "true or false", numbers: "a list of whole numbers, or null for \"none\"",
};
const hasOwn = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

// Why a `config` check cannot be used, in the author's terms, or null.
function configCheckIssue(k: Record<string, unknown>): string | null {
  if (!str(k.device) || !str(k.field)) return "needs a device and a field";
  const field = k.field as string;
  const kind = hasOwn(CONFIG_CHECK_FIELDS, field) ? CONFIG_CHECK_FIELDS[field] : null;
  if (!kind) return `names the field "${field}", which a config check cannot read (it can read: ${Object.keys(CONFIG_CHECK_FIELDS).join(", ")})`;
  if (!hasOwn(k, "equals")) return `has no "equals" — say what ${field} must be${kind === "flag" ? "" : " (null for \"not set\")"}`;
  const v = k.equals;
  const fits = kind === "text" ? v === null || typeof v === "string"
    : kind === "number" ? v === null || (typeof v === "number" && Number.isFinite(v))
    : kind === "flag" ? typeof v === "boolean"
    : v === null || (Array.isArray(v) && v.every(n => Number.isInteger(n)));
  return fits ? null : `expects ${field} to equal ${JSON.stringify(v)}, but ${field} holds ${CONFIG_KIND_WORDS[kind]}`;
}

// A flag nobody has touched is stored as nothing at all; it reads as its default.
// (Only devices that have the flag get here — fieldMissing.)
const flagDefault = (field: string): boolean => field === "dnsmasqRunning";
const notSet = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

// Does the device's stored value meet the expectation? (The check passed
// validation, so `expected` has the field's kind.)
function configMatches(device: Device, field: string, expected: unknown): boolean {
  const kind = CONFIG_CHECK_FIELDS[field];
  const stored = (device.config as Record<string, unknown> | undefined)?.[field];
  if (kind === "flag") return (typeof stored === "boolean" ? stored : flagDefault(field)) === expected;
  if (notSet(expected)) return notSet(stored);
  if (kind === "numbers") {
    if (!Array.isArray(stored)) return false;
    const want = new Set(expected as number[]), have = new Set(stored as unknown[]);
    return want.size === have.size && [...want].every(n => have.has(n));
  }
  return stored === expected;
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
    // The field is one of CONFIG_CHECK_FIELDS and `equals` has its kind (import
    // validated both); configMatches defines the comparison.
    const fields: Record<string, unknown> | undefined = d.config;
    const stored = fields?.[check.field];
    // An untouched flag is shown as what it is in effect (its default).
    const actual = CONFIG_CHECK_FIELDS[check.field] === "flag" && typeof stored !== "boolean" ? flagDefault(check.field) : stored;
    const show = (v: unknown) => notSet(v) ? "not set" : JSON.stringify(v);
    return configMatches(d, check.field, check.equals)
      || because(`${d.name}'s ${check.field} is ${show(actual)}; the goal needs ${notSet(check.equals) ? "it not set" : JSON.stringify(check.equals)}.`);
  }
  if (check.kind === "ping") return pingSucceeds(check.from, check.to);
  if (check.kind === "tcp") return tcpSucceeds(check.from, check.to, check.port);
  if (check.kind === "http") {
    const from = resolve(check.from);
    if (!from) return because(missing(check.from));
    const to = resolve(check.to)?.config?.ipv4Address || check.to;
    const setup = buildHttpEvents(from, to, 80, check.path || "/");
    if (typeof setup === "string") return refusedFlow(from, to, "http", 80, setup);
    const r = run(setup, from.id, to, "http", 80, CHECK_PURPOSE);
    const good = check.status != null ? r.httpStatus === check.status : (r.httpStatus != null && r.httpStatus >= 200 && r.httpStatus < 300);
    if (!good && !checkWhy.length) {
      checkWhy = [r.httpStatus != null ? `The server answered ${r.httpStatus}${check.status != null ? `; the goal needs ${check.status}` : ""}.`
        : `${from.name} reached port 80 but no web service answered the GET.`];
    }
    return good;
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
  if (check.kind === "alert") {
    const from = resolve(check.from);
    if (!from) return false;
    const to = resolve(check.to)?.config?.ipv4Address || check.to;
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

function pingSucceeds(fromRef: string, toRef: string): boolean {
  const from = resolve(fromRef);
  if (!from) return because(missing(fromRef));
  const to = resolve(toRef)?.config?.ipv4Address || toRef;
  const setup = buildPingEvents(from, to);
  if (typeof setup === "string") return refusedFlow(from, to, "ping", null, setup);
  return run(setup, from.id, to, "ping", null, CHECK_PURPOSE).success;
}

function tcpSucceeds(fromRef: string, toRef: string, port: number): boolean {
  const from = resolve(fromRef);
  if (!from) return because(missing(fromRef));
  const to = resolve(toRef)?.config?.ipv4Address || toRef;
  const setup = buildConnectEvents(from, to, port);
  if (typeof setup === "string") return refusedFlow(from, to, "tcp", port, setup);
  const r = run(setup, from.id, to, "tcp", port, CHECK_PURPOSE);
  if (!r.success && r.refused && !checkWhy.length) checkWhy = [`${to} refused the connection: nothing listens on port ${port} there (it answered RST).`];
  return r.success;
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
function wouldSucceedWithout(guard: Device, flow: () => boolean): { succeeds: boolean; removed: string | null } {
  const savedConfigs = state.devices.map(d => d.config);
  const savedLinks = state.links.map(l => ({ stpBlocked: l.stpBlocked, dot1xAuthorized: l.dot1xAuthorized }));
  for (const d of state.devices) if (d.config) d.config = JSON.parse(JSON.stringify(d.config));
  try {
    const removed = removePolicy(guard);
    return { succeeds: removed !== null && flow(), removed };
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
function evaluateIsolation(blockedBy: string | undefined, flow: () => boolean): { passed: boolean; note?: string; why?: string[]; hint?: string } {
  if (flow()) {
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
    return { label: check.label, ...evaluateIsolation(check.blockedBy, () => pingSucceeds(check.from, check.to)) };
  }
  if (check.kind === "tcp-fail") {
    return { label: check.label, ...evaluateIsolation(check.blockedBy, () => tcpSucceeds(check.from, check.to, check.port)) };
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
