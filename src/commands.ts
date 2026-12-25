/**
 * Command engine — the text-command interface that can drive the whole app.
 *
 * Pure dispatcher: it parses a line, resolves device references, and calls the
 * existing action functions. It does NOT touch the console panel UI, so it is
 * reused by the panel (`console.ts`), the `window.routesim` API (`app.ts`), and
 * tests. See docs/scripting.md for the command reference.
 */
import type { ConnectionPlan, Device, DeviceType, SerialisedLink, RouterInterface } from "./types";
import { state, undo, redo, undoBlockReason, sync, pushUndo, pushUndoSnapshot, networkSnapshot, THEMES, linksChanged, undoMark, retractEmptyUndo, editCount } from "./state";
import { USER_ADDABLE_TYPES, isHost, isDot1xSupplicant, defaultPortCount, isContainer } from "./device-registry";
import { dom } from "./dom";
import {
  addDevice, addLink, removeLink, linkBetween, linkTarget, regionRefusal, deleteSelection, clearNetwork, collapseLan, expandLan, gatherGroup, resizeGroup, groupMembers,
  getDevice, moveDevice, linkName, deviceNameBlockReason, routerInterfacesWithNames, isPhysicalLink, linkedPortsFor, linkPortName, setLinkShutdown, setDevicePower, setSwitchManaged, setMacAddress, settingRefusal, routerPeerRefusal } from "./devices";
import {
  startSimulation, stopSimulation, pauseSimulation, resumeSimulation, stepOnce, animatedRunBlockReason, takePreemptionNote, waitingForTyping,
  runSimulationHeadless, runTraceroute, STORM_DIAGNOSIS, captureEntriesFor, startDhcpFor,
  buildOspfEvents, ospfExchangeOutcome, ospfOutcomeLines,
  buildRipEvents, ripExchangeOutcome, ripOutcomeLines,
} from "./engine";
import { explainCapture, explanationText, storyEnd } from "./explain";
import type { SimResult } from "./engine";
import { refusalHint, runHint, hintLine } from "./hints";
import type { FailedFlow } from "./hints";
import { buildPingEvents, buildDhcpEvents, buildConnectEvents, buildStreamEvents, buildDatagramEvents, buildResolveEvents, buildHttpEvents, parseHttpTarget, buildAssociationEvents, buildDot1xEvents, buildStpEvents, associatedAp, findPingTarget } from "./simulation";
import { buildScanEvents, buildSweepEvents, buildArpSpoofEvents, buildAttackEvents } from "./security/offensive/attacks";
import { DEFAULT_BRIDGE_PRIORITY } from "./stp";
import { stpOutcomeLines } from "./stp-run";
import { neverSent, readPlan, streamReport } from "./tcp-run";
import { socketsText } from "./sockets";
import { datagramReport } from "./udp-run";
import {
  setHostIp, setHostGateway, setHostDns, setRouterInterfaceIp, addSwitchVlan, removeSwitchVlan,
  setSwitchPortVlan, setSwitchPortMode, setSwitchTrunkNative, modifySwitchTrunkAllowed, setSwitchMirror, setSwitchStp, addIdsRule,
  runTerminalCommand, ensureSession, setListeningPorts, stpPriorityError, addStaticRoute,
} from "./terminal";
import { buildConfigPayload, applyConfig, parseConfig, loadTopology } from "./config";
import { normaliseConfig, ensureConfig, hasSuspendedManagement } from "./normalise";
import { setTool, setTheme, setLearnerLevel } from "./ui";
import { LEVELS, isNetworkLevel, describeLevel } from "./levels";
import { setZoom, fitNetwork } from "./canvas";
import { isValidMac, normaliseMacAddress, prefixOf, networkOf, normaliseSsid, normaliseWifiPassword, clampPortCount, clampRouterPortCount, clampApPortCount, mutationText, ownEntry, clampFirewallPortCount, defaultBridgeMac } from "./utils";
import { SCENARIOS, getScenario, loadScenario, checkScenario } from "./scenarios";
import type { Scenario } from "./scenarios";
import { hasTag, scenarioTags, tagsInUse } from "./scenario-tags";
import { SPEED_MIN, SPEED_MAX } from "./settings-url";
import { setSeedOverride, getSeedOverride, currentSimSeed } from "./prng";
import { parseSnortRule, snortRuleIssue } from "./snort";
import { tokenizeCommand, quoteArg } from "./tokenize";
import { ruleToIptables, ruleLangOf } from "./terminal/iptables";
import { ruleToNft } from "./terminal/nftables";
import { diagnoseState } from "./diagnostics";
import { DEFAULT_STRESS_SEED, DEFAULT_STRESS_STEPS, MAX_STRESS_STEPS, runStressTest } from "./stress";

export interface CommandResult {
  ok: boolean;
  output: string[];
  data?: unknown;
}

const ok = (...output: string[]): CommandResult => ({ ok: true, output });
const err = (...output: string[]): CommandResult => ({ ok: false, output });
// A flow its builder refused to start: the refusal, then the likely cause
// where the refusal reports a symptom rather than the cause (hints.ts).
function refused(from: Device, refusal: string, target: string, kind: FailedFlow["kind"], port: number | null = null): CommandResult {
  const cause = refusalHint(from, target, kind, port, refusal);
  return cause ? err(refusal, hintLine(cause)) : err(refusal);
}

// Switch/router mutators report failure with a magic-prefixed string ("Invalid
// VLAN ID: …", "Unknown interface …"). Surface those as a command error so
// scripts and window.routesim see ok===false rather than a silent success.
const mutatorResult = (msg: string): CommandResult =>
  (msg.startsWith("Invalid") || msg.startsWith("Unknown")) ? err(msg) : ok(msg);

// ── Helpers ──────────────────────────────────────────────────────────────────

function resolveDevice(ref: string): Device | string {
  if (!ref) return "Missing device reference.";
  const byId = getDevice(ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const matches = state.devices.filter(d => d.name.toLowerCase() === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return `Ambiguous device "${ref}" (${matches.length} matches).`;
  return `No device named "${ref}".`;
}

function spawnPosition(): { x: number; y: number } {
  const n = state.devices.filter(d => !isContainer(d.type) && !d.hidden).length;
  return { x: 120 + (n % 6) * 130, y: 120 + Math.floor(n / 6) * 120 };
}

function targetIpFor(ref: string): string {
  return findPingTarget(ref)?.config?.ipv4Address || ref;
}

// ── Command handlers ─────────────────────────────────────────────────────────

function cmdAdd(args: string[]): CommandResult {
  const type = (args[0] || "").toLowerCase();
  if (!USER_ADDABLE_TYPES.includes(type as DeviceType)) {
    return err(`add: type must be ${USER_ADDABLE_TYPES.join("|")}.`);
  }
  let name: string | undefined;
  let pos = spawnPosition();
  // The position is the TRAILING `at <x> <y>` — found from the end, so a device
  // may itself be named "at" (`add computer at at 10 20`); the first `at` used
  // to win and the name was read as the keyword.
  const atIdx = args.length - 3;
  if (atIdx >= 1 && args[atIdx].toLowerCase() === "at") {
    pos = { x: Number(args[atIdx + 1]), y: Number(args[atIdx + 2]) };
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return err(`add: invalid "at <x> <y>".`);
    if (atIdx >= 2) name = args[1];
  } else if (args.slice(1).some(a => a.toLowerCase() === "at") && args.length > 2) {
    return err(`add: invalid "at <x> <y>".`);   // an `at` that is not followed by exactly two numbers
  } else if (args[1]) {
    name = args[1];
  }
  // Names are the handle every later command uses, matched ignoring case — a
  // second `PC1` (or `pc1`) could never be referenced again (R38).
  const taken = name ? deviceNameBlockReason(name) : null;
  if (taken) return err(`add: ${taken}`);
  const device = addDevice(type as DeviceType, pos.x, pos.y, name);
  if (device.type === "group") {
    const members = groupMembers(device);
    return ok(`Added workstation group ${device.name} at ${Math.round(device.x)},${Math.round(device.y)}: ${members.length} PCs, ${members[0].name} to ${members[members.length - 1].name}.`);
  }
  return ok(`Added ${type} ${device.name} at ${Math.round(device.x)},${Math.round(device.y)}.`);
}

function cmdRemove(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  state.selectedId = device.id;
  deleteSelection();
  return ok(`Removed ${device.name}.`);
}

function cmdLink(args: string[]): CommandResult {
  const a = resolveDevice(args[0]);
  if (typeof a === "string") return err(a);
  const b = resolveDevice(args[1]);
  if (typeof b === "string") return err(b);
  // `auto` (or `-`) leaves that end unpinned: `link R1 SW auto 4` pins only
  // SW's port. The script export writes it for an end nobody chose.
  const portArg = (text: string | undefined) => !text || /^(auto|-)$/i.test(text) ? undefined : Number(text);
  const fromPort = portArg(args[2]);
  const toPort = portArg(args[3]);
  const badPort = (p: number | undefined) => p !== undefined && !(Number.isInteger(p) && p >= 1);
  if (badPort(fromPort) || badPort(toPort)) return err("link: ports must be positive whole numbers (or auto).");
  // addLink validates, links and reports — refused (why), already linked, or
  // made, with a warning for each port it could not honour.
  const result = addLink(a.id, b.id, fromPort, toPort);
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

function cmdUnlink(args: string[]): CommandResult {
  const a = resolveDevice(args[0]);
  if (typeof a === "string") return err(a);
  const b = resolveDevice(args[1]);
  if (typeof b === "string") return err(b);
  const link = linkBetween(a.id, b.id);
  if (!link) return err(`No link between ${a.name} and ${b.name}.`);
  // Route through the mutator so the removal is undoable and recomputes spanning
  // tree — a direct state.links filter left both stale (a redundant link removed
  // this way kept the survivor's port wrongly blocked until the next run). It
  // also knows what a LINE stands for: a group's line unplugs every cable behind
  // it, and a collapsed LAN's line is refused rather than erased (review D11).
  const result = removeLink(link);
  return result.ok ? ok(`Unlinked ${a.name} ↔ ${b.name}.`) : err(mutationText(result));
}

function cmdLinkSet(args: string[]): CommandResult {
  // linkset <a> <b> name|bandwidth|latency|loss <value>
  const a = resolveDevice(args[0]);
  if (typeof a === "string") return err(a);
  const b = resolveDevice(args[1]);
  if (typeof b === "string") return err(b);
  const link = linkBetween(a.id, b.id);
  if (!link) return err(`No link between ${a.name} and ${b.name}.`);
  // linkset changes ONE cable. A line is not one: say which cables it stands
  // for instead of "No link" (or of editing the drawing).
  const target = linkTarget(link);
  if (target.kind === "region") return err(regionRefusal(target));
  if (target.kind === "bundle") {
    const example = target.cables[0];
    const ends = example ? ` (for example ${getDevice(example.from)?.name} and ${getDevice(example.to)?.name})` : "";
    return err(`${a.name} ↔ ${b.name} is one line for ${target.cables.length} ${target.cables.length === 1 ? "cable" : "cables"}, and linkset changes one cable: name it by its two ends${ends}.`);
  }
  const attr = (args[2] || "").toLowerCase();
  const value = args.slice(3).join(" "); // names may contain spaces
  // pushUndo per-branch, AFTER value validation — a rejected linkset must not
  // push a spurious snapshot (which would also wipe the redo stack).
  if (attr === "name") {
    pushUndo();
    if (value) link.name = value; else delete link.name;
    sync().syncPanel(); sync().render();
    return ok(value ? `Named link ${a.name} ↔ ${b.name} "${value}".` : `Cleared link name.`);
  }
  if (attr === "bandwidth" || attr === "latency" || attr === "loss") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return err(`linkset: ${attr} must be a non-negative number (0 clears it).`);
    const v = attr === "loss" ? Math.min(100, n) : n;
    pushUndo();
    if (v > 0) (link)[attr] = v; else delete (link)[attr];
    sync().syncPanel(); sync().render();
    return ok(`Set ${a.name} ↔ ${b.name} ${attr} to ${v}.`);
  }
  return err(`linkset: expected "name|bandwidth|latency|loss <value>".`);
}

function cmdLinkState(args: string[], down: boolean): CommandResult {
  const a = resolveDevice(args[0]);
  if (typeof a === "string") return err(a);
  const b = resolveDevice(args[1]);
  if (typeof b === "string") return err(b);
  const link = linkBetween(a.id, b.id);
  if (!link) return err(`No link between ${a.name} and ${b.name}.`);
  const already = !!link.shutdown === down;
  const result = setLinkShutdown(link, down);   // the mutator the inspector toggle and the canvas double-click use
  // A line: the mutator says what it stood for and what became of each cable
  // (a group's line), or why it was refused (a collapsed LAN's).
  if (!result.ok) return err(mutationText(result));
  if (link.proxy) return ok(mutationText(result));
  return ok(`Link ${a.name} ↔ ${b.name} is ${already ? "already" : "now"} ${down ? "administratively down (shut)" : "up (no shut)"}.`);
}
function cmdShut(args: string[]): CommandResult { return cmdLinkState(args, true); }
function cmdNoShut(args: string[]): CommandResult { return cmdLinkState(args, false); }

function cmdMove(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const x = Number(args[1]); const y = Number(args[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return err(`move: invalid coordinates.`);
  pushUndo(false);
  moveDevice(device, x, y);
  return ok(`Moved ${device.name} to ${x},${y}.`);
}

function cmdRename(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const name = args[1];
  if (!name) return err(`rename: missing new name.`);
  // `rename` stays permissive (a meta tool — no hostname validation, unlike the
  // terminal's `hostname`), but it must still be undoable like every other edit,
  // and the name must stay unique or nothing could address the device again.
  const taken = deviceNameBlockReason(name, device);
  if (taken) return err(`rename: ${taken}`);
  pushUndo();
  device.name = name;
  sync().syncPanel(); sync().syncTerminal(); sync().render();
  return ok(`Renamed to ${name}.`);
}

function cmdClear(): CommandResult { return ok(clearedText(clearNetwork())); }
// What Clear says: the network is gone, and so is the scenario it belonged to.
export function clearedText(endedScenarioId: string | null): string {
  if (!endedScenarioId) return "Cleared network.";
  return `Cleared network — the scenario "${getScenario(endedScenarioId)?.name ?? endedScenarioId}" ended with it. Undo brings both back.`;
}

function cmdCollapse(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  // collapse <switch> [as <name>] — the name the LAN node gets (the script
  // export writes it when it is not the default, so a renamed LAN replays).
  if (args[1] != null && (args[1].toLowerCase() !== "as" || !args[2])) return err("Usage: collapse <switch> [as <name>]");
  const result = collapseLan(device, args[2]);
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

function cmdExpand(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const result = expandLan(device);
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

// group <name> <pc> [<pc>…] — gather existing client PCs into a workstation
// group named <name>. (`add group` places a new group with new PCs; this is the
// form the script export writes, so each workstation keeps its name and config.)
function cmdGroup(args: string[]): CommandResult {
  if (args.length < 2) return err("Usage: group <name> <pc> [<pc>…]");
  const members: Device[] = [];
  for (const ref of args.slice(1)) {
    const device = resolveDevice(ref);
    if (typeof device === "string") return err(device);
    members.push(device);
  }
  const result = gatherGroup(members, args[0]);
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

// groupsize <group> <n> — how many workstations the group holds.
function cmdGroupSize(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  if (!/^\d+$/.test(args[1] || "")) return err("Usage: groupsize <group> <n>");
  const result = resizeGroup(device, Number(args[1]));
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

// ── Config verbs (call the exported mutators directly — no mode machine) ──────
// Undo contract: a state-changing command must be undoable. Either delegate to a
// helper that already pushes undo (addLink/deleteLink/addDevice/deleteSelection/
// the switch mutators), or call pushUndo() here *after* validation and *before*
// the first mutation, so a rejected command leaves no spurious undo entry.

function hostMutator(args: string[], fn: (d: Device, v: string) => string): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  // Only a host has these settings: on anything else they were stored, read by
  // nothing, and dropped by the save (review D17) — settingRefusal, devices.ts.
  const no = settingRefusal(device, "host-address"); if (no) return err(no);
  const msg = fn(device, args[1]);
  return msg.startsWith("Invalid") ? err(msg) : ok(msg);
}

function cmdIp(args: string[]): CommandResult { return hostMutator(args, setHostIp); }
function cmdGateway(args: string[]): CommandResult { return hostMutator(args, setHostGateway); }
function cmdNameserver(args: string[]): CommandResult { return hostMutator(args, setHostDns); }

function cmdMac(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const no = settingRefusal(device, "mac"); if (no) return err(no);
  const mac = normaliseMacAddress(args[1] || "");
  if (!isValidMac(mac)) return err(`Invalid MAC address: ${args[1]}`);
  pushUndo();
  setMacAddress(device, mac);   // and what the network had learnt about the old one goes (review D08)
  // A switch's MAC is the tie-break in its bridge id: the tree may change.
  if (device.type === "switch") sync().recomputeStp();
  sync().syncPanel();
  sync().render();
  return ok(`Set ${device.name} MAC to ${mac}.`);
}

// ssid <laptop|access-point> <name> [password] — set the WiFi network a laptop
// joins or an access point broadcasts. An omitted password means open (and
// clears any existing one), so the export round-trip is faithful.
function cmdSsid(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  if (device.type !== "laptop" && device.type !== "access-point") {
    return err(`${device.name} is not a WiFi device — set an SSID on a laptop or access point.`);
  }
  const ssid = normaliseSsid(args[1] || "");
  // `ssid LT ""` clears it — a laptop with no network configured is a real
  // state (the wifi-join scenario starts in it), and the script export has to
  // be able to say so. A missing argument is still a usage error.
  if (!ssid && args[1] !== "") return err("Usage: ssid <laptop|access-point> <name> [password]   (\"\" clears the name)");
  pushUndo();
  ensureConfig(device);
  device.config.ssid = ssid;
  const password = normaliseWifiPassword(args[2] ?? "");
  device.config.wifiPassword = password;
  sync().render();
  const role = device.type === "access-point" ? "broadcasts" : "joins";
  if (!ssid) return ok(`${device.name}: SSID cleared.`);
  return ok(`${device.name} ${role} SSID "${ssid}"${password ? " (password set)" : ""}.`);
}

function cmdInterface(args: string[]): CommandResult {
  // interface <router> <peerRef> ip <addr> [vlan <tag>]
  const router = resolveDevice(args[0]);
  if (typeof router === "string") return err(router);
  const peer = resolveDevice(args[1]);
  if (typeof peer === "string") return err(peer);
  const ipIdx = args.indexOf("ip");
  if (ipIdx < 0 || !args[ipIdx + 1]) return err(`interface: expected "ip <addr>".`);
  const vlanIdx = args.indexOf("vlan");
  let vlanTag: number | null = null;
  if (vlanIdx >= 0) {
    vlanTag = Number(args[vlanIdx + 1]);
    if (!(Number.isInteger(vlanTag) && vlanTag >= 1 && vlanTag <= 4094)) return err(`interface: vlan tag must be 1-4094.`);
  }
  // A router, and one with a cable to that peer — asked before anything is
  // touched. With no cable, a row keyed on the peer was created in memory and
  // "set", but no save has a place for it (review D17).
  const no = settingRefusal(router, "router-interface") ?? routerPeerRefusal(router, peer, args[ipIdx + 1]);
  if (no) return err(no);
  const msg = setRouterInterfaceIp(router, peer.id, args[ipIdx + 1], vlanTag);
  if (msg.startsWith("Invalid")) return err(msg);
  // setRouterInterfaceIp returns "" on success — synthesise a confirmation so the
  // command doesn't print a blank line, matching every other config verb.
  return ok(msg || `Set ${router.name} interface to ${peer.name}: ${args[ipIdx + 1]}${vlanTag ? ` (VLAN ${vlanTag})` : ""}.`);
}

function cmdRoute(args: string[]): CommandResult {
  // route <router> <network/prefix> <nextHop>
  // The same mutator as the router shell's `ip route`, so the console cannot
  // store a route the shell would refuse — or could never remove (R37).
  const router = resolveDevice(args[0]);
  if (typeof router === "string") return err(router);
  if (!args[1] || !args[2]) return err(`route: expected "<network/prefix> <nextHop>".`);
  const result = addStaticRoute(router, args[1], args[2]);
  if (!result.ok) return err(`route: ${result.error}`);
  return ok(mutationText(result));
}

function cmdVlan(args: string[]): CommandResult {
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  const no = settingRefusal(sw, "vlan"); if (no) return err(no);   // a managed switch only (review X3)
  const action = (args[1] || "").toLowerCase();
  const id = args[2];
  if (action === "add") return mutatorResult(addSwitchVlan(sw, id, args.slice(3).join(" ")));   // optional name: vlan SW add 10 Sales
  if (["del", "delete", "remove"].includes(action)) return mutatorResult(removeSwitchVlan(sw, id));
  return err(`vlan: expected "add|del <id>".`);
}

function cmdPort(args: string[]): CommandResult {
  // port <sw> <EthN> vlan <id> | mode <access|trunk> | native <id> | allowed add|remove <id>
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  const no = settingRefusal(sw, "vlan"); if (no) return err(no);   // a managed switch only (review X3)
  const port = args[1]; const sub = (args[2] || "").toLowerCase();
  if (sub === "vlan") return mutatorResult(setSwitchPortVlan(sw, port, args[3]));
  if (sub === "mode") {
    const mode = (args[3] || "").toLowerCase();
    if (mode !== "access" && mode !== "trunk") return err(`port mode: expected "access|trunk".`);
    return mutatorResult(setSwitchPortMode(sw, port, mode));
  }
  if (sub === "native") return mutatorResult(setSwitchTrunkNative(sw, port, args[3]));
  if (sub === "allowed") {
    const act = (args[3] || "").toLowerCase();
    if (act !== "add" && act !== "remove") return err(`port allowed: expected "add|remove <id>".`);
    return mutatorResult(modifySwitchTrunkAllowed(sw, port, args[4], act));
  }
  return err(`port: expected "vlan|mode|native|allowed ...".`);
}

function cmdCli(args: string[], _rest: string, tail: (n: number) => string): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const line = tail(1);   // raw source after the device token — a shell line, never re-split
  if (!line) return err(`cli: missing command.`);
  // Attach to (or silently create) the device's terminal session — its CLI
  // mode persists across cli calls, so multi-line vtysh scripts work.
  if (state.terminal.deviceId !== device.id) {
    state.terminal = ensureSession(device);
  }
  // Hold the session: an exec-level `exit` may close it mid-command, and the
  // output still lives on the closed session's buffer.
  const session = state.terminal;
  const before = session.lines.length;
  const result = runTerminalCommand(line);
  sync().syncTerminal(); // keep the dock's terminal pane/prompt in step
  // The shell's verdict is the command's verdict: `cli` used to return ok
  // whatever the device printed, so a script whose RIP, NAT, iptables or
  // dnsmasq lines were all rejected still imported "cleanly".
  return { ok: result.ok, output: session.lines.slice(before).map(l => l.text) };
}

// ── Simulation ───────────────────────────────────────────────────────────────

function cmdPing(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  const dst = args[1];
  if (!dst) return err(`ping: missing target.`);
  // An animated run can't start while another owns the simulator (engine
  // beginRun) — refused here, before building: building reseeds the run PRNG,
  // which would perturb the in-flight run. Same check in every animated verb.
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildPingEvents(src, dst);
  if (typeof setup === "string") return refused(src, setup, dst, "ping");
  startSimulation(setup, src.id, targetIpFor(dst), "ping");
  return ok(`Ping ${src.name} → ${dst} started.`);
}

function cmdConnect(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  const dst = args[1];
  const port = Number(args[2]);
  if (!dst || !args[2]) return err(`connect: expected "connect <src> <dst> <port> ${LOSE_USAGE}".`);
  const plan = planFrom("connect", args.slice(3));
  if (typeof plan === "string") return err(plan);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildConnectEvents(src, dst, port, plan);
  if (typeof setup === "string") return refused(src, setup, dst, "tcp", port);
  startSimulation(setup, src.id, targetIpFor(dst), "tcp", port);
  return ok(`TCP connect ${src.name} → ${dst}:${port} started.`);
}

const LOSE_USAGE = "[lose <piece>[,<piece>…]]";
const STREAM_USAGE = `<src> <dst> <port> <text> [mss <bytes>] ${LOSE_USAGE}`;

const isLose = (arg: string | undefined) => arg?.toLowerCase() === "lose";

// The options after a connection's own arguments: `mss 3 lose data,fin:all`.
function planFrom(verb: string, options: string[], text?: string): ConnectionPlan | string {
  const given: { text?: string; mss?: string; lose?: string } = text == null ? {} : { text };
  for (let i = 0; i < options.length; i += 2) {
    const name = options[i].toLowerCase();
    if (name !== "lose" && (name !== "mss" || text == null)) return `${verb}: unexpected "${options[i]}"${text != null ? " (put text with spaces in quotes)" : ""}.`;
    if (options[i + 1] == null) return `${verb}: ${name} needs a value.`;
    given[name] = options[i + 1];
  }
  return readPlan(given);
}

function cmdStream(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  const [, dst, portText, text] = args;
  if (!dst || !portText || text == null) return err(`stream: expected "stream ${STREAM_USAGE}".`);
  const plan = planFrom("stream", args.slice(4), text);
  if (typeof plan === "string") return err(plan);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const port = Number(portText);
  const setup = buildStreamEvents(src, dst, port, plan);
  if (typeof setup === "string") return refused(src, setup, dst, "tcp", port);
  startSimulation(setup, src.id, targetIpFor(dst), "stream", port);
  return ok(`TCP stream ${src.name} → ${dst}:${port} started: ${plan.text!.length} bytes.`);
}

const UDP_USAGE = "<src> <dst> <port> <text>";

function cmdUdp(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  const [, dst, portText, text] = args;
  if (!dst || !portText || text == null || args.length > 4) return err(`udp: expected "udp ${UDP_USAGE}" (put text with spaces in quotes).`);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const port = Number(portText);
  const setup = buildDatagramEvents(src, dst, port, text);
  if (typeof setup === "string") return refused(src, setup, dst, "udp", port);
  startSimulation(setup, src.id, targetIpFor(dst), "udp", port);
  return ok(`UDP datagram ${src.name} → ${dst}:${port} started: ${setup.udp!.data.length} bytes.`);
}

function cmdSockets(args: string[]): CommandResult {
  const host = resolveDevice(args[0]);
  if (typeof host === "string") return err(host);
  if (!isHost(host.type)) return err(`sockets: ${host.name} is not a host.`);
  return ok(...socketsText(host).split("\n"));
}

function cmdHttp(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  if (!args[1]) return err(`http: expected "http <src> <host>[:port][/path] [path] ${LOSE_USAGE}".`);
  const { host, port, path } = parseHttpTarget(args[1], isLose(args[2]) ? "/" : args[2] || "/");
  const plan = planFrom("http", args.slice(isLose(args[2]) ? 2 : 3));
  if (typeof plan === "string") return err(plan);
  if (!host) return err(`http: no host specified.`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return err(`http: invalid port in "${args[1]}".`);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildHttpEvents(src, host, port, path, plan);
  if (typeof setup === "string") return refused(src, setup, host, "http", port);
  startSimulation(setup, src.id, targetIpFor(host), "http", port);
  return ok(`HTTP GET ${src.name} → http://${host}:${port}${path} started.`);
}

function cmdDhcp(args: string[]): CommandResult {
  const host = resolveDevice(args[0]);
  if (typeof host === "string") return err(host);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  if (host.type === "group") {
    // Every workstation that still needs an address asks in turn.
    const members = groupMembers(host);
    const queued = startDhcpFor(members);
    if (queued) return ok(`DHCP started for ${queued} ${queued === 1 ? "workstation" : "workstations"} in ${host.name}, one after another.`);
    const addressed = members.filter(member => member.config?.ipv4Address).length;
    return err(addressed === members.length
      ? `Every workstation in ${host.name} already has an address.`
      : `No workstation in ${host.name} can ask for an address — each needs a cable and to be powered on (${addressed} of ${members.length} already have an address).`);
  }
  const setup = buildDhcpEvents(host);
  if (typeof setup === "string") return refused(host, setup, "", "dhcp");
  startSimulation(setup, host.id, "", "dhcp");
  return ok(`DHCP on ${host.name} started.`);
}

function cmdAssociate(args: string[]): CommandResult {
  const laptop = resolveDevice(args[0]);
  if (typeof laptop === "string") return err(laptop);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildAssociationEvents(laptop);
  if (typeof setup === "string") return err(setup);
  const ssid = associatedAp(laptop)?.ap.config?.ssid || "";
  startSimulation(setup, laptop.id, ssid, "associate");
  return ok(`Associating ${laptop.name} to "${ssid}"...`);
}

// 802.1X: set a host's supplicant identity/password.
function cmdSupplicant(args: string[]): CommandResult {
  const host = resolveDevice(args[0]);
  if (typeof host === "string") return err(host);
  if (!isDot1xSupplicant(host.type)) return err(`${host.name} is not a host (802.1X supplicant).`);
  const identity = args[1], password = args[2];
  if (!identity || password == null) return err("Usage: supplicant <host> <identity> <password>");
  pushUndo();
  ensureConfig(host);
  host.config.dot1x = { identity, password };
  sync().syncPanel();
  return ok(`${host.name} 802.1X supplicant: identity "${identity}".`);
}

// 802.1X: set a switch port's authentication mode (the authenticator).
function cmdPortAuth(args: string[]): CommandResult {
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  if (sw.type !== "switch") return err(`${sw.name} is not a switch.`);
  const portMatch = (args[1] || "").trim().match(/^(?:ethernet|eth|e)?\s*(\d+)$/i);
  const port = portMatch ? `Ethernet${portMatch[1]}` : "";
  const mode = (args[2] || "").toLowerCase();
  if (!port) return err("Usage: portauth <switch> <EthN> <auto|force-authorized|force-unauthorized>");
  if (!["auto", "force-authorized", "force-unauthorized"].includes(mode)) return err("portauth mode: auto|force-authorized|force-unauthorized");
  // The same mode again changes nothing — and must not end the port's session.
  if (sw.config?.portAuth?.[port] === mode) return ok(`${sw.name} ${port} 802.1X port-control is already ${mode}.`);
  pushUndo();
  ensureConfig(sw);
  sw.config.portAuth = sw.config.portAuth || {};
  const previous = sw.config.portAuth[port] || "force-authorized";
  sw.config.portAuth[port] = mode as any;
  // A change of control mode ends the port's 802.1X session, as it does on a
  // real switch: an authorisation earned under the old mode must not open the
  // port under the new one (a later switch to `auto` used to pass data, and the
  // scenario check, with no exchange).
  const link = linkedPortsFor(sw.id)[Number(portMatch![1]) - 1]?.link;
  const cleared = previous !== mode && !!link?.dot1xAuthorized;
  if (cleared) delete link.dot1xAuthorized;
  sync().syncPanel();
  sync().render();
  return ok(`${sw.name} ${port} 802.1X port-control: ${mode}.${cleared ? " The port's 802.1X session was cleared — the host must authenticate again." : ""}`);
}

// 802.1X: add/update a RADIUS user on a server (enables the RADIUS back end).
function cmdRadius(args: string[]): CommandResult {
  const server = resolveDevice(args[0]);
  if (typeof server === "string") return err(server);
  if (server.type !== "server") return err(`${server.name} is not a server.`);
  const identity = args[1], password = args[2];
  if (!identity || password == null) return err("Usage: radius <server> <identity> <password>");
  pushUndo();
  ensureConfig(server);
  const cfg = server.config;
  cfg.radius = cfg.radius || { users: [] };
  const existing = cfg.radius.users.find((u) => u.identity === identity);
  if (existing) existing.password = password; else cfg.radius.users.push({ identity, password });
  sync().syncPanel();
  return ok(`${server.name} RADIUS user "${identity}" set.`);
}

// Set a host's listening TCP ports (the simple "is this port open?" model nc/
// connect use). Comma- or space-separated; "none"/"off"/"clear" removes them.
function cmdPorts(args: string[]): CommandResult {
  const host = resolveDevice(args[0]);
  if (typeof host === "string") return err(host);
  const spec = args.slice(1).join(" ").trim();
  // No list (or none/off/clear) = accept on any port. `closed` is the OTHER
  // empty state: an explicit empty list = listen on nothing (every SYN is RST) —
  // distinct, and the script export needs to say which one it means.
  const ports = !spec || /^(none|off|clear)$/i.test(spec) ? null
    : /^closed$/i.test(spec) ? []
    : spec.split(/[\s,]+/).filter(Boolean).map(Number);
  const result = setListeningPorts(host, ports);
  return result.ok ? ok(mutationText(result)) : err(mutationText(result));
}

// MACsec: set (or clear, with "off") the pre-shared key for the link to a peer.
function cmdMacsec(args: string[]): CommandResult {
  const dev = resolveDevice(args[0]);
  if (typeof dev === "string") return err(dev);
  const peer = resolveDevice(args[1]);
  if (typeof peer === "string") return err(peer);
  const key = args[2];
  if (!key) return err("Usage: macsec <device> <peer> <key|dot1x> [must|should]  (key 'off' clears)");
  // A group is not a cable end: each workstation has its own cable and key.
  const group = dev.type === "group" ? dev : peer.type === "group" ? peer : null;
  if (group) return err(`${group.name} is a workstation group — set MACsec on a workstation's own cable (${groupMembers(group).map(member => member.name).slice(0, 2).join(", ")}, …).`);
  pushUndo();
  ensureConfig(dev);
  const cfg = dev.config;
  cfg.macsec = cfg.macsec || {};
  if (key.toLowerCase() === "off" || key.toLowerCase() === "none") {
    delete cfg.macsec[peer.id];
    sync().render();
    return ok(`MACsec cleared on ${dev.name} ↔ ${peer.name}.`);
  }
  const mode = (args[3] || "should").toLowerCase() === "must" ? "must" : "should";
  if (key.toLowerCase() === "dot1x" || key.toLowerCase() === "mka") {
    cfg.macsec[peer.id] = { derive: true, mode };
    sync().render();
    return ok(`${dev.name} ↔ ${peer.name}: MACsec keyed from 802.1X (${mode}-secure).`);
  }
  cfg.macsec[peer.id] = { cak: key, mode };
  sync().render();
  return ok(`${dev.name} ↔ ${peer.name}: MACsec key set (${mode}-secure).`);
}

function cmdDot1x(args: string[]): CommandResult {
  const host = resolveDevice(args[0]);
  if (typeof host === "string") return err(host);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildDot1xEvents(host);
  if (typeof setup === "string") return err(setup);
  startSimulation(setup, host.id, host.config?.dot1x?.identity || "", "dot1x");
  return ok(`802.1X authentication started for ${host.name}.`);
}

// Turn a switch's management plane on/off (VLANs, STP, port security need it).
// Mirrors the inspector toggle / the Managed-switch tool, and makes a managed
// switch reproducible from a script (JSON already round-trips `managed`).
function cmdManaged(args: string[]): CommandResult {
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  if (sw.type !== "switch") return err(`${sw.name} is not a switch.`);
  const on = !args[1] || /^(on|true|yes|enable)$/i.test(args[1]);
  return ok(mutationText(setSwitchManaged(sw, on)));
}

// Enable/disable a host's HTTP service: `web <server> on|off [title]`. With it
// on, the host answers an HTTP GET with 200 OK (and the given page title).
function cmdWeb(args: string[]): CommandResult {
  const dev = resolveDevice(args[0]);
  if (typeof dev === "string") return err(dev);
  if (dev.type !== "server") return err(`${dev.name} is not a server (the web service runs on a server).`);
  const mode = (args[1] || "").toLowerCase();
  if (mode !== "on" && mode !== "off") return err(`web: expected "web <host> on|off [title]".`);
  pushUndo();
  ensureConfig(dev);
  if (mode === "off") {
    dev.config!.httpEnabled = false;
    delete (dev.config).httpTitle;
    sync().syncPanel();
    return ok(`Web service disabled on ${dev.name}.`);
  }
  dev.config!.httpEnabled = true;
  const title = args.slice(2).join(" ").trim();
  if (title) dev.config!.httpTitle = title.slice(0, 200);
  sync().syncPanel();
  return ok(`Web service enabled on ${dev.name}${title ? ` ("${title}")` : ""}.`);
}

// Set a router's placement archetype: `role <router> border|internal`. A border
// router faces the outside (pair it with NAT + a firewall); internal is the
// plain default (interior forwarding).
function cmdRuleLang(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  if (device.type !== "firewall" && device.type !== "router") return err(`${device.name} has no netfilter ruleset.`);
  const lang = (args[1] || "").toLowerCase();
  if (lang !== "iptables" && lang !== "nftables") return err(`rulelang: expected "rulelang <device> iptables|nftables".`);
  pushUndo();
  ensureConfig(device);
  if (lang === "nftables") (device.config).ruleLang = "nftables";
  else delete (device.config).ruleLang; // iptables is the plain default
  sync().syncPanel();
  return ok(`${device.name} now speaks ${lang}.`);
}

function cmdRole(args: string[]): CommandResult {
  const router = resolveDevice(args[0]);
  if (typeof router === "string") return err(router);
  if (router.type !== "router") return err(`${router.name} is not a router.`);
  const role = (args[1] || "").toLowerCase();
  if (role !== "border" && role !== "internal") return err(`role: expected "role <router> border|internal".`);
  pushUndo();
  ensureConfig(router);
  if (role === "border") (router.config).role = "border";
  else delete (router.config).role; // internal is the plain default
  sync().syncPanel();
  sync().render();
  return ok(`${router.name} is now a ${role} router.`);
}

// SPAN port mirroring on a managed switch: `mirror <switch> <dst> [src...]`,
// or `mirror <switch> off` to remove. Copies traffic to a monitor port (IDS).
function cmdMirror(args: string[]): CommandResult {
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  if (sw.type !== "switch" || !sw.config?.managed) return err(`${sw.name} is not a managed switch (port mirroring runs on managed switches).`);
  const dst = args[1];
  if (!dst || /^(off|none|remove|clear)$/i.test(dst)) return mutatorResult(setSwitchMirror(sw, null));
  return mutatorResult(setSwitchMirror(sw, { dest: dst, sources: args.slice(2).filter(Boolean) }));
}

// Add a Snort rule to an IDS sensor (or `idsrule <ids> clear` to flush).
function cmdIdsRule(args: string[], _rest: string, tail: (n: number) => string): CommandResult {
  const ids = resolveDevice(args[0]);
  if (typeof ids === "string") return err(ids);
  if (ids.type !== "ids") return err(`${ids.name} is not an IDS sensor.`);
  const ruleText = tail(1);   // raw source after the sensor token — the rule text verbatim
  if (!ruleText) return err("Usage: idsrule <ids> <snort rule>  |  idsrule <ids> clear");
  if (/^(clear|flush)$/i.test(ruleText)) { pushUndo(); ensureConfig(ids); (ids.config).idsRules = []; sync().syncPanel(); return ok(`${ids.name}: rules cleared.`); }
  // Validate the rule BEFORE pushUndo — a bad rule must not push a spurious
  // snapshot (which would also wipe the redo stack).
  const ruleIssue = snortRuleIssue(ruleText);
  if (ruleIssue) return err(`ERROR: ${ruleIssue}`);
  if (!parseSnortRule(ruleText)) return err(`ERROR: bad rule (expected: alert proto src sport -> dst dport (msg:"..."; sid:N;))`);
  pushUndo();
  const result = addIdsRule(ids, ruleText);
  sync().syncPanel();
  return result.startsWith("ERROR") ? err(result) : ok(result);
}

// Launch a Kali PC's or Red Team actor's attacks. `attack <node>` runs all
// enabled attacks; `attack <node> scan|sweep|arp-spoof [target]` runs one. A
// scan/sweep target argument overrides (and remembers) the host's target.
function cmdAttack(args: string[]): CommandResult {
  const node = resolveDevice(args[0]);
  if (typeof node === "string") return err(node);
  if (node.type !== "attacker" && node.type !== "kali") return err(`${node.name} is not a Kali PC or Red Team host.`);
  const busy = animatedRunBlockReason(); if (busy) return err(busy);   // before the target is stored
  const kind = args[1] && /^(scan|sweep|arp-spoof)$/i.test(args[1]) ? args[1].toLowerCase() : undefined;
  const targetArg = (kind ? args.slice(2) : args.slice(1)).join(" ").trim();
  // A scan/sweep target argument overrides (and remembers) the configured
  // target; for arp-spoof the argument is the IP to impersonate, not a target.
  // Build (and validate) against the effective target WITHOUT persisting it —
  // a rejected attack must not leave an un-undoable config change (R82).
  const effectiveTarget = targetArg || node.config?.attackTarget || "";
  let setup;
  if (kind === "scan") setup = buildScanEvents(node, effectiveTarget);
  else if (kind === "sweep") setup = buildSweepEvents(node, effectiveTarget);
  else if (kind === "arp-spoof") setup = buildArpSpoofEvents(node, targetArg || undefined);
  else setup = buildAttackEvents(node);
  if (typeof setup === "string") return err(setup);
  // The target validated — now remember it, undoably, and only if it changed.
  if (targetArg && kind !== "arp-spoof" && node.config?.attackTarget !== targetArg) {
    pushUndo();
    ensureConfig(node);
    (node.config).attackTarget = targetArg;
  }
  startSimulation(setup, node.id, "", "attack");
  return ok(`${node.name}: ${kind || "attacks"} launched.`);
}

// Configure a Red Team host: its target, enabled attacks, or ARP-spoof IP.
function cmdRedteam(args: string[]): CommandResult {
  const node = resolveDevice(args[0]);
  if (typeof node === "string") return err(node);
  if (node.type !== "attacker") return err(`${node.name} is not a Red Team host.`);
  const sub = (args[1] || "").toLowerCase();
  if (!["target", "spoof", "attacks"].includes(sub)) {
    return err("Usage: redteam <node> target <ip> | attacks <scan,sweep,arp-spoof> | spoof <ip>");
  }
  ensureConfig(node);
  const cfg: any = node.config;
  // An unchanged value takes no undo point (review R88): the undo is pushed by
  // `set`, only when the new value differs from the stored one.
  const set = (key: string, value: unknown, msg: string) => {
    if (JSON.stringify(cfg[key] ?? null) !== JSON.stringify(value)) { pushUndo(); cfg[key] = value; sync().syncPanel(); }
    return ok(msg);
  };
  if (sub === "target") return set("attackTarget", args[2] || "", `${node.name}: target ${args[2] || "(none)"}.`);
  if (sub === "spoof") return set("spoofIp", args[2] || "", `${node.name}: ARP-spoof target ${args[2] || "(gateway)"}.`);
  if (sub === "attacks") {
    const list = (args[2] || "").split(",").map(s => s.trim()).filter(a => ["scan", "sweep", "arp-spoof"].includes(a));
    return set("attacks", list, `${node.name}: attacks [${list.join(", ")}].`);
  }
  return err("Usage: redteam <node> target <ip> | attacks <scan,sweep,arp-spoof> | spoof <ip>");
}

// Spanning tree: no args animates the BPDU exchange from cold, and `stp replay`
// the network's last change; `stp <switch> on|off` or
// `stp <switch> priority <n>` configures a managed switch.
function cmdStp(args: string[]): CommandResult {
  const replay = args.length === 1 && args[0].toLowerCase() === "replay";
  if (args.length === 0 || replay) {
    const busy = animatedRunBlockReason(); if (busy) return err(busy);
    const setup = buildStpEvents(replay);
    if (typeof setup === "string") return err(setup);
    startSimulation(setup, "", "", "stp");   // no switch is the origin: they all speak at once
    return ok(replay ? "Replaying the last change to the network, from the tree as it was before it." : "Spanning-tree BPDU exchange started: every switch begins by claiming to be the root.");
  }
  const sw = resolveDevice(args[0]);
  if (typeof sw === "string") return err(sw);
  if (sw.type !== "switch" || !sw.config?.managed) return err(`${sw.name} is not a managed switch (spanning tree runs on managed switches).`);
  const sub = (args[1] || "").toLowerCase();
  if (!["on", "enable", "off", "disable", "priority"].includes(sub)) {
    return err(`stp: expected "<switch> on|off" or "<switch> priority <n>".`);
  }
  if (sub === "priority") {
    const bad = stpPriorityError(args[2]);
    if (bad) return err(`stp priority: ${bad}`);
  }
  // The same mutator as the switch shell and the inspector (undo point,
  // reconvergence, panel) — and the same no-op rule: a value it already has
  // takes no undo point.
  const enable = sub === "on" || sub === "enable";
  const n = Number(args[2]);   // already validated by the up-front guard
  const result = setSwitchStp(sw, sub === "priority" ? { priority: n } : { enabled: enable });
  if (result.includes("already")) return ok(`${sw.name}: ${result.charAt(0).toLowerCase()}${result.slice(1)}`);
  return ok(sub === "priority" ? `${sw.name}: bridge priority ${n}.` : `${sw.name}: spanning tree ${enable ? "enabled" : "disabled"}.`);
}

// OSPF on the wire: `ospf` starts every OSPF router cold and animates the
// packets that build the adjacencies and the shared link-state database;
// `ospf <router>` restarts one router while the others stay converged. (OSPF is
// CONFIGURED in the router's own shell — `cli <router> router ospf`.)
function cmdOspf(args: string[]): CommandResult {
  if (args.length > 1) return err("Usage: ospf (every router starts cold) | ospf <router> (that router restarts)");
  let restart: Device | undefined;
  if (args.length === 1) {
    const router = resolveDevice(args[0]);
    if (typeof router === "string") return err(router);
    restart = router;
  }
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildOspfEvents(restart);
  if (typeof setup === "string") return err(setup);
  // A cold start belongs to no one router: with no origin the result lands in
  // the terminal on screen, beside the line that announced the run.
  startSimulation(setup, restart?.id ?? "", "", "ospf");
  const hidden = state.options.silentOspf ? " Silent OSPF is on, so the packets are not shown — turn it off in Settings to watch them." : "";
  return ok(`${restart ? `OSPF restart of ${restart.name}` : "OSPF exchange"} started.${hidden}`);
}

// RIP on the wire, the same two stories: `rip` starts every RIP router with an
// empty table and animates the Requests, Responses and triggered updates that
// fill them; `rip <router>` restarts one router while the others stay
// converged. (RIP is CONFIGURED in the router's own shell — `cli <router> router rip`.)
function cmdRip(args: string[]): CommandResult {
  if (args.length > 1) return err("Usage: rip (every router starts with an empty table) | rip <router> (that router restarts)");
  let restart: Device | undefined;
  if (args.length === 1) {
    const router = resolveDevice(args[0]);
    if (typeof router === "string") return err(router);
    restart = router;
  }
  const busy = animatedRunBlockReason(); if (busy) return err(busy);
  const setup = buildRipEvents(restart);
  if (typeof setup === "string") return err(setup);
  startSimulation(setup, restart?.id ?? "", "", "rip");
  const hidden = state.options.silentRip ? " Silent RIP is on, so the packets are not shown — turn it off in Settings to watch them." : "";
  return ok(`${restart ? `RIP restart of ${restart.name}` : "RIP exchange"} started.${hidden}`);
}

// A `run` result line followed, when the run failed, by the engine's
// post-mortem (a broadcast storm, an ARP nobody answered) — so the console says
// WHY, not just "unreachable".
// Every console `run` is traced, so `why` can explain it afterwards.
const RUN_TRACE = { trace: true } as const;

// `flow` names the flow for the likely-cause probe (hints.ts) — given for the
// runs it knows how to read (ping / connect / http / resolve / dhcp).
function runOutput(r: SimResult, line: string, flow?: { from: Device; target: string; kind: FailedFlow["kind"]; port?: number | null }): CommandResult {
  const never = r.tcp?.notLost.length ? [neverSent(r.tcp.notLost)] : [];
  if (r.success) return { ok: true, data: r, output: [line, ...never] };
  const cause = flow ? runHint(flow.from, flow.target, flow.kind, flow.port ?? null, r) : null;
  // A failed run points at its own explanation (the frames it did send).
  const why = r.trace?.length ? ["Type `why` to see how it got there."] : [];
  return { ok: false, data: r, output: [line, ...never, ...r.diagnosis, ...(cause ? [hintLine(cause)] : []), ...why] };
}

// Which ICMP error, if any, a failed ping got back (Linux ping's wording).
function pingErrorNote(r: SimResult): string {
  if (r.timeExceeded && r.responderIp) return ` (Time to live exceeded from ${r.responderIp})`;
  if (r.unreachableFrom) return ` (Destination Port Unreachable from ${r.unreachableFrom})`;
  return "";
}

function cmdRun(args: string[]): CommandResult {
  const mode = (args[0] || "").toLowerCase();
  // Names this run in the note left if it stops an animated run (engine beginRun).
  const purpose = `the console's \`run ${mode}\``;
  if (mode === "stp") {
    if (args[1] && args[1].toLowerCase() !== "replay") return err('Usage: run stp [replay]');
    const setup = buildStpEvents(!!args[1]);
    if (typeof setup === "string") return err(setup);
    const r = runSimulationHeadless(setup, "", "", "stp", null, purpose, RUN_TRACE);
    const lines = r.stp ? stpOutcomeLines(r.stp) : ["no result"];
    lines[0] = `stp: ${lines[0]}`;
    return { ok: r.success, data: r, output: lines };
  }
  if (mode === "ospf") {
    let restart: Device | undefined;
    if (args[1]) {
      const router = resolveDevice(args[1]);
      if (typeof router === "string") return err(router);
      restart = router;
    }
    const setup = buildOspfEvents(restart);
    if (typeof setup === "string") return err(setup);
    const r = runSimulationHeadless(setup, restart?.id ?? setup.events[0]?.fromDeviceId ?? "", "", "ospf", null, purpose, RUN_TRACE);
    const outcome = ospfExchangeOutcome();
    const lines = r.storm ? [STORM_DIAGNOSIS] : outcome ? ospfOutcomeLines(outcome) : ["ospf: no result"];
    lines[0] = `ospf: ${lines[0].replace(/^OSPF:? ?/, "")} (${r.steps} steps)`;
    return { ok: r.success, data: r, output: lines };
  }
  if (mode === "rip") {
    let restart: Device | undefined;
    if (args[1]) {
      const router = resolveDevice(args[1]);
      if (typeof router === "string") return err(router);
      restart = router;
    }
    const setup = buildRipEvents(restart);
    if (typeof setup === "string") return err(setup);
    const r = runSimulationHeadless(setup, restart?.id ?? setup.events[0]?.fromDeviceId ?? "", "", "rip", null, purpose, RUN_TRACE);
    const outcome = ripExchangeOutcome();
    const lines = r.storm ? [STORM_DIAGNOSIS] : outcome ? ripOutcomeLines(outcome) : ["rip: no result"];
    lines[0] = `rip: ${lines[0].replace(/^RIP:? ?/, "")} (${r.steps} steps)`;
    return { ok: r.success, data: r, output: lines };
  }
  if (mode === "dot1x") {
    const host = resolveDevice(args[1]);
    if (typeof host === "string") return err(host);
    const setup = buildDot1xEvents(host);
    if (typeof setup === "string") return err(setup);
    const r = runSimulationHeadless(setup, host.id, "", "dot1x", null, purpose, RUN_TRACE);
    return runOutput(r, r.success ? `dot1x: ${host.name} authenticated — port authorised (${r.steps} frames)` : `dot1x: authentication failed`);
  }
  if (mode === "associate") {
    const laptop = resolveDevice(args[1]);
    if (typeof laptop === "string") return err(laptop);
    const setup = buildAssociationEvents(laptop);
    if (typeof setup === "string") return err(setup);
    const r = runSimulationHeadless(setup, laptop.id, "", "associate", null, purpose, RUN_TRACE);
    return runOutput(r, r.success ? `associate: ${laptop.name} joined the WiFi (${r.steps} frames)` : "associate: handshake did not complete");
  }
  if (mode === "ping") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    const dst = args[2];
    if (!dst) return err(`run ping: missing target.`);
    const setup = buildPingEvents(src, dst);
    if (typeof setup === "string") return refused(src, setup, dst, "ping");
    const r = runSimulationHeadless(setup, src.id, targetIpFor(dst), "ping", null, purpose, RUN_TRACE);
    return runOutput(r, `ping ${dst}: ${r.success ? `reachable (ttl=${r.ttl})` : `unreachable${pingErrorNote(r)}`} — ${r.steps} steps`, { from: src, target: dst, kind: "ping" });
  }
  if (mode === "connect" || mode === "tcp") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    const dst = args[2];
    const port = Number(args[3]);
    if (!dst || !args[3]) return err(`run connect: expected "run connect <src> <dst> <port> ${LOSE_USAGE}".`);
    const plan = planFrom("run connect", args.slice(4));
    if (typeof plan === "string") return err(plan);
    const setup = buildConnectEvents(src, dst, port, plan);
    if (typeof setup === "string") return refused(src, setup, dst, "tcp", port);
    const r = runSimulationHeadless(setup, src.id, targetIpFor(dst), "tcp", port, purpose, RUN_TRACE);
    return runOutput(r, `connect ${dst}:${port}: ${r.success ? "open (handshake completed)" : r.refused ? "refused (RST)" : r.tcp?.connectedAt != null ? "open at one end only" : "timed out"} — ${r.steps} steps`, { from: src, target: dst, kind: "tcp", port });
  }
  if (mode === "stream") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    const [, , dst, portText, text] = args;
    if (!dst || !portText || text == null) return err(`run stream: expected "run stream ${STREAM_USAGE}".`);
    const plan = planFrom("run stream", args.slice(5), text);
    if (typeof plan === "string") return err(plan);
    const port = Number(portText);
    const setup = buildStreamEvents(src, dst, port, plan);
    if (typeof setup === "string") return refused(src, setup, dst, "tcp", port);
    const r = runSimulationHeadless(setup, src.id, targetIpFor(dst), "stream", port, purpose, RUN_TRACE);
    const [first, ...rest] = streamReport(state.simulation);
    const out = runOutput(r, `stream ${dst}:${port}: ${first} — ${r.steps} steps`, { from: src, target: dst, kind: "tcp", port });
    out.output.splice(1, 0, ...rest);
    return out;
  }
  if (mode === "udp") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    const [, , dst, portText, text] = args;
    if (!dst || !portText || text == null || args.length > 5) return err(`run udp: expected "run udp ${UDP_USAGE}" (put text with spaces in quotes).`);
    const port = Number(portText);
    const setup = buildDatagramEvents(src, dst, port, text);
    if (typeof setup === "string") return refused(src, setup, dst, "udp", port);
    const r = runSimulationHeadless(setup, src.id, targetIpFor(dst), "udp", port, purpose, RUN_TRACE);
    const [first, ...rest] = datagramReport(state.simulation);
    const out = runOutput(r, `udp ${dst}:${port}: ${first} — ${r.steps} steps`, { from: src, target: dst, kind: "udp", port });
    out.output.splice(1, 0, ...rest);
    return out;
  }
  if (mode === "http") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    if (!args[2]) return err(`run http: expected "run http <src> <host>[:port][/path] [path] ${LOSE_USAGE}".`);
    const { host, port, path } = parseHttpTarget(args[2], isLose(args[3]) ? "/" : args[3] || "/");
    const plan = planFrom("run http", args.slice(isLose(args[3]) ? 3 : 4));
    if (typeof plan === "string") return err(plan);
    if (!host) return err(`run http: no host specified.`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return err(`run http: invalid port in "${args[2]}".`);
    const setup = buildHttpEvents(src, host, port, path, plan);
    if (typeof setup === "string") return refused(src, setup, host, "http", port);
    const r = runSimulationHeadless(setup, src.id, targetIpFor(host), "http", port, purpose, RUN_TRACE);
    return runOutput(r, `http http://${host}:${port}${path}: ${r.httpStatus != null ? `${r.httpStatus}` : r.refused ? "refused" : "no response"} — ${r.steps} steps`, { from: src, target: host, kind: "http", port });
  }
  if (mode === "dhcp") {
    const host = resolveDevice(args[1]);
    if (typeof host === "string") return err(host);
    const setup = buildDhcpEvents(host);
    if (typeof setup === "string") return refused(host, setup, "", "dhcp");
    // The one `run` that changes saved configuration: a lease re-addresses the
    // host (and records a binding on the server). So it is an undo point, like
    // the animated `dhcp` — taken only when the run changed something, so a
    // run nobody answered leaves no dead entry and keeps the redo branch.
    const before = networkSnapshot();
    const r = runSimulationHeadless(setup, host.id, "", "dhcp", null, purpose, RUN_TRACE);
    if (!state.isApplyingCompositeChange && networkSnapshot() !== before) pushUndoSnapshot(before);
    return runOutput(r, r.success ? `dhcp: assigned ${r.assignedIp} (gw ${r.assignedGateway})` : "dhcp: no response", { from: host, target: "", kind: "dhcp" });
  }
  if (mode === "resolve" || mode === "dns") {
    const src = resolveDevice(args[1]);
    if (typeof src === "string") return err(src);
    const name = args[2];
    if (!name) return err(`run resolve: expected "run resolve <src> <name>".`);
    const setup = buildResolveEvents(src, name, null, null);
    if (typeof setup === "string") return refused(src, setup, name, "dns");
    const r = runSimulationHeadless(setup, src.id, name, "dns", null, purpose, RUN_TRACE);
    return runOutput(r, `resolve ${name}: ${r.resolvedIp || "no answer"} — ${r.steps} steps`, { from: src, target: name, kind: "dns" });
  }
  return err(`run: expected "ping <src> <dst>", "connect <src> <dst> <port>", "stream <src> <dst> <port> <text>", "resolve <src> <name>", or "dhcp <host>".`);
}

function cmdTraceroute(args: string[]): CommandResult {
  const src = resolveDevice(args[0]);
  if (typeof src === "string") return err(src);
  const dst = args[1];
  if (!dst) return err(`traceroute: expected "traceroute <src> <dst>".`);
  const result = runTraceroute(src, dst);
  if (typeof result === "string") return refused(src, result, dst, "ping");
  const lines = [`traceroute to ${result.targetIp}, 30 hops max`];
  for (const hop of result.hops) lines.push(` ${hop.ttl}  ${hop.ip || "* (no response)"}`);
  if (result.storm) lines.push(STORM_DIAGNOSIS);
  else if (!result.reached) lines.push("(destination not reached within 30 hops)", ...(result.diagnosis ?? []));
  if (result.hint) lines.push(hintLine(result.hint));
  return { ok: result.reached, data: result, output: lines };
}

function cmdPlay(): CommandResult { resumeSimulation(); return ok("Resumed."); }
function cmdPause(): CommandResult { pauseSimulation(); return ok("Paused."); }
function cmdStep(): CommandResult { stepOnce(); return ok(`Stepped (step ${state.simulation.stepIndex}).`); }
function cmdStop(): CommandResult { stopSimulation(); return ok("Stopped."); }
function cmdSpeed(args: string[]): CommandResult {
  const ms = Number(args[0]);
  if (!Number.isFinite(ms) || ms <= 0) return err(`speed: expected a positive number of ms.`);
  // Clamp to the same range the slider and the URL `speed` setting use.
  const clamped = Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(ms)));
  state.simulation.speed = clamped;
  dom.simSpeed.value = String(clamped);
  return ok(`Speed set to ${clamped} ms/hop.`);
}

// Pin (or clear) the simulation's random seed. By default each run reseeds from
// the wall clock, so identical topologies still produce varying traffic; pinning
// a seed makes ephemeral ports / DHCP ids / NAT translations reproducible, so a
// saved-capture Compare is a true before/after diff.
// why [<no>] — the causal chain behind a packet in the capture the Sim Log is
// showing: the frames that led to it, each with the reason its sender logged,
// then what its receiver did. No number explains the packet being inspected.
function cmdWhy(args: string[]): CommandResult {
  // The most recent run decides what there is to explain: a headless `run`
  // leaves a trace (cleared by whatever runs next); otherwise it is the capture
  // the Sim Log is showing.
  const trace = state.simulation.trace?.length ? state.simulation.trace : null;
  const entries = trace ?? captureEntriesFor(state.dock.captureView || "live");
  if (!entries.length) return err("why: nothing to explain yet — run something first (ping, connect, dhcp, or a headless `run …`), then `why <packet number>`.");
  const inspected = !trace && state.inspectedCapture && entries.includes(state.inspectedCapture) ? state.inspectedCapture : null;
  const range = `${entries[0].no}–${entries[entries.length - 1].no}`;
  if (!args[0] && !inspected && !trace) return err(`why: which packet? Give its number from the packet list (${range}), or click a row first.`);
  // With no number: the inspected packet, or — for a traced run — where it ended.
  const entry = args[0] ? entries.find(e => e.no === Number(args[0])) : (inspected ?? storyEnd(entries));
  if (!entry) return err(`why: no packet ${args[0]} in ${trace ? "the last run" : "this capture"} (it holds ${range}).`);
  const explanation = explainCapture(entry, entries, id => state.devices.find(d => d.id === id)?.name ?? "a removed device", editCount());
  return ok(trace ? `Why frame ${entry.no} of ${entries.length} in the last run?` : `Why packet ${entry.no}?`, ...explanationText(explanation));
}

function cmdSeed(args: string[]): CommandResult {
  const arg = (args[0] || "").trim().toLowerCase();
  if (!arg) {
    const pinned = getSeedOverride();
    return pinned != null
      ? ok(`Seed pinned to ${pinned} — every run reproduces the same traffic. "seed off" to unpin.`)
      : ok(`Seed follows the clock (each run varies). Last run used ${currentSimSeed()}; "seed ${currentSimSeed()}" reproduces it, or "seed <n>" pins a new one.`);
  }
  if (/^(off|clear|none|random|clock)$/.test(arg)) {
    setSeedOverride(null);
    return ok("Seed unpinned — each run reseeds from the clock.");
  }
  const n = Number(arg);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return err(`seed: expected a whole number 0–4294967295, or "off".`);
  setSeedOverride(n);
  return ok(`Seed pinned to ${n} — runs are now reproducible. "seed off" to unpin.`);
}

// ── Management ───────────────────────────────────────────────────────────────

function cmdTopology(args: string[]): CommandResult {
  const name = (args[0] || "").toLowerCase();
  if (!["basic", "vlan-roas", "router-mesh", "wifi-vlan"].includes(name)) {
    return err(`topology: expected basic|vlan-roas|router-mesh|wifi-vlan.`);
  }
  loadTopology(name);
  return ok(`Loaded topology "${name}".`);
}

function cmdSave(args: string[]): CommandResult {
  const name = args[0];
  if (!name) return err(`save: missing name.`);
  // Kept as text: the payload shares its nested lists (RIP networks, filter
  // rules, policy…) with the live devices, so storing the object itself let
  // every later edit rewrite the save (review D01). Text is a snapshot.
  state.configStore.configs[name] = JSON.stringify(buildConfigPayload());
  return ok(`Saved current topology as "${name}".`);
}

function cmdLoad(args: string[]): CommandResult {
  const name = args[0];
  if (!name) return err(`load: missing name.`);
  const stored = ownEntry(state.configStore.configs, name);
  if (stored === undefined) return err(`No saved config named "${name}".`);
  applyConfig(parseConfig(stored));   // parsed afresh each time, so an edit after the load cannot reach the save either
  return ok(`Loaded "${name}".`);
}

function cmdUndo(): CommandResult {
  const blocked = undoBlockReason();
  if (blocked) return err(blocked);
  return undo() ? ok("Undone.") : err("Nothing to undo.");
}
function cmdRedo(): CommandResult {
  const blocked = undoBlockReason();
  if (blocked) return err(blocked);
  return redo() ? ok("Redone.") : err("Nothing to redo.");
}

function cmdExport(): CommandResult {
  const script = exportTopologyScript();
  return { ok: true, output: script.split("\n"), data: script };
}

// ── Query ────────────────────────────────────────────────────────────────────

function cmdList(args: string[]): CommandResult {
  if ((args[0] || "").toLowerCase() === "links") {
    if (!state.links.length) return ok("(no links)");
    return ok(...state.links.map(l => linkName(l)));
  }
  const devices = state.devices.filter(d => d.type !== "lan");
  if (!devices.length) return ok("(no devices)");
  return ok(...devices.map(d => `${d.name} (${d.type}) at ${Math.round(d.x)},${Math.round(d.y)}`));
}

function cmdShow(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  const c = device.config || {};
  const lines = [`${device.name} (${device.type})`];
  if (isHost(device.type)) {
    lines.push(
      `  ip: ${c.ipv4Address ? `${c.ipv4Address}/${prefixOf(c)} (subnet ${networkOf(c.ipv4Address, prefixOf(c))})` : "(unset)"}`,
      `  gateway: ${c.gatewayIpv4Address || "(unset)"}`,
      `  mac: ${c.macAddress || "(unset)"}`
    );
    if (c.dnsServerIp) lines.push(`  nameserver: ${c.dnsServerIp}`);
    if (device.type === "laptop") lines.push(`  ssid: ${c.ssid || "(none)"}${c.wifiPassword ? " (secured)" : ""}`);
    if (device.type === "server") {
      lines.push(`  dnsmasq: ${c.dnsmasqRunning !== false ? "running" : "stopped"}`);
      for (const r of (c.dnsRecords || [])) lines.push(`  dns: ${r.name} → ${r.ip}`);
      if (c.dhcpRangeStart && c.dhcpRangeEnd) lines.push(`  dhcp-range: ${c.dhcpRangeStart} – ${c.dhcpRangeEnd}`);
      if (c.dhcpRouterIp) lines.push(`  dhcp router option: ${c.dhcpRouterIp}`);
    }
  } else if (device.type === "access-point") {
    lines.push(`  ssid: ${c.ssid || "(none)"}${c.wifiPassword ? " (secured)" : " (open)"}`, `  uplink ports: ${c.ethernetPorts ?? defaultPortCount("access-point")}`);
  } else if (device.type === "switch") {
    lines.push(`  managed: ${Boolean(c.managed)}`, `  ports: ${c.ethernetPorts ?? defaultPortCount("switch")}`);
    if (c.managed && c.vlans?.length) lines.push(`  vlans: ${c.vlans.map((v) => v.id).join(", ")}`);
  } else if (device.type === "router") {
    for (const i of (c.interfaces || [])) lines.push(`  iface → ${getDevice(i.peerId)?.name || i.peerId}: ${i.ipv4Address ? `${i.ipv4Address}/${prefixOf(i)}` : "(unset)"}`);
    if (c.staticRoutes?.length) lines.push(`  routes: ${c.staticRoutes.map((r) => `${r.network}→${r.nextHop}`).join(", ")}`);
    if (c.rip?.enabled) lines.push(`  rip: enabled`);
    if (c.ospf?.enabled) lines.push(`  ospf: enabled`);
  }
  return ok(...lines);
}

function cmdStatus(): CommandResult {
  const sim = state.simulation;
  const lines = [`simulation: ${sim.status}${waitingForTyping() ? " (an nc waits for typing)" : ""}`];
  if (sim.mode === "dhcp") lines.push(`dhcp: ${sim.dhcpSuccess ? `assigned ${sim.dhcpAssignedIp}` : "no result"}`);
  else lines.push(`ping: ${sim.pingSuccess ? `success (ttl=${sim.pingTtl})` : "no result"}`);
  lines.push(`devices: ${state.devices.length}, links: ${state.links.length}`);
  return ok(...lines);
}

function cmdLog(): CommandResult {
  const log = state.simulation.log;
  if (!log.length) return ok("(no simulation log)");
  return ok(...log.map(e => `[${e.step}] ${e.deviceName}: ${e.summary || e.action}`));
}

// ── View ─────────────────────────────────────────────────────────────────────

function cmdSelect(args: string[]): CommandResult {
  const device = resolveDevice(args[0]);
  if (typeof device === "string") return err(device);
  state.selectedId = device.id;
  state.selectedLinkId = null;
  sync().syncPanel(); sync().render();
  return ok(`Selected ${device.name}.`);
}

function cmdTool(args: string[]): CommandResult {
  const tool = (args[0] || "").toLowerCase();
  const tools = ["select", ...USER_ADDABLE_TYPES, "connect", "configure"];
  if (!tools.includes(tool)) {
    return err(`tool: expected ${tools.join("|")}.`);
  }
  setTool(tool);
  return ok(`Tool: ${tool}.`);
}

// level                      → say the current learner level
// level basic|intermediate|advanced [security on|off]
// level security on|off
function cmdLevel(args: string[]): CommandResult {
  const words = args.map(a => a.toLowerCase());
  if (!words.length) return ok(describeLevel());
  const usage = `level: expected ${LEVELS.map(l => l.id).join("|")} and/or security on|off.`;
  const change: Parameters<typeof setLearnerLevel>[0] = {};
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (isNetworkLevel(word)) change.level = word;
    else if (word === "security" && (words[i + 1] === "on" || words[i + 1] === "off")) change.securityTrack = words[++i] === "on";
    else return err(usage);
  }
  setLearnerLevel(change);
  return ok(describeLevel());
}

function cmdTheme(args: string[]): CommandResult {
  const raw = (args[0] || "").toLowerCase();
  const theme = raw === "light" ? "warm-light" : raw; // back-compat alias
  if (!THEMES.some(t => t.id === theme)) {
    return err(`theme: expected ${THEMES.map(t => t.id).join("|")}.`);
  }
  setTheme(theme);
  return ok(`Theme: ${theme}.`);
}

function cmdZoom(args: string[]): CommandResult {
  const scale = Number(args[0]);
  if (!Number.isFinite(scale)) return err(`zoom: expected a scale number.`);
  const rect = dom.canvas.getBoundingClientRect();
  setZoom(scale, { x: rect.width / 2, y: rect.height / 2 });
  return ok(`Zoom: ${Math.round(state.scale * 100)}%.`);
}

function cmdFit(): CommandResult { fitNetwork(); return ok("Fit to view."); }

// ── Scenarios ────────────────────────────────────────────────────────────────

function cmdScenario(args: string[]): CommandResult {
  const sub = (args[0] || "").toLowerCase();
  if (sub === "list") {
    // Every scenario once, under the level it needs (Basic first), with its
    // tags; an optional word narrows it to one level or one tag. The console is
    // not gated by the learner level, so nothing is left out for that reason.
    const filter = args.slice(1).join(" ").trim();
    const level = filter.toLowerCase();
    const listed = !filter ? SCENARIOS
      : isNetworkLevel(level) ? SCENARIOS.filter(s => s.level === level)
      : SCENARIOS.filter(s => hasTag(s, filter));
    if (!listed.length) {
      return err(`scenario list: "${filter}" is not a level, nor a tag any scenario has.`,
        `Levels: ${LEVELS.map(l => l.id).join(", ")}. Tags: ${tagsInUse(SCENARIOS).join(", ")}.`);
    }
    const lines: string[] = [];
    const section = (heading: string, items: Scenario[]) => {
      if (!items.length) return;
      lines.push(`${heading}:`);
      for (const s of items) {
        const tags = scenarioTags(s);
        lines.push(`  ${s.id} — ${s.name}${tags.length ? ` [${tags.join(", ")}]` : ""}`);
      }
    };
    for (const l of LEVELS) section(l.label, listed.filter(s => s.level === l.id));
    section("No level stated", listed.filter(s => !s.level));
    return { ok: true, output: lines, data: listed.map(s => ({ id: s.id, name: s.name, level: s.level ?? null, tags: scenarioTags(s) })) };
  }
  if (sub === "load") {
    return loadScenario(args[1]) ? ok(`Loaded scenario "${args[1]}".`) : err(`No scenario "${args[1]}".`);
  }
  const active = getScenario(state.activeScenarioId);
  if (sub === "goal") {
    if (!active) return err("No active scenario. Try `scenario load <id>`.");
    return ok(active.objective, ...active.checks.map(c => `  - ${c.label}`));
  }
  if (sub === "check") {
    if (!active) return err("No active scenario. Try `scenario load <id>`.");
    const r = checkScenario(active);
    return {
      ok: r.passed,
      data: r,
      output: [...r.checks.flatMap(c => [`${c.passed ? "✓" : "✗"} ${c.label}`,
        ...(!c.passed && c.note ? [`    ${c.note}`] : []),
        ...(!c.passed ? (c.why || []).map(line => `    why: ${line}`) : []),
        ...(!c.passed && c.hint ? [`    likely cause: ${c.hint}`] : [])]),
        r.passed ? "Scenario complete!" : "Not yet — keep going."],
    };
  }
  return err("scenario: expected list|load <id>|goal|check.");
}

// ── Meta ─────────────────────────────────────────────────────────────────────

function cmdHelp(args: string[]): CommandResult {
  const one = args[0] && ownEntry(HELP, args[0].toLowerCase());
  if (one) return ok(`${args[0]} — ${one}`);
  return ok("Commands:", ...Object.keys(COMMANDS).sort().map(v => `  ${v} — ${HELP[v] || ""}`));
}

// power <device> on|off — the canvas power state, which the script export
// previously had no way to reproduce.
function cmdPower(args: string[]): CommandResult {
  const dev = resolveDevice(args[0]);
  if (typeof dev === "string") return err(dev);
  const mode = (args[1] || "").toLowerCase();
  if (mode !== "on" && mode !== "off") return err("Usage: power <device> on|off");
  return ok(mutationText(setDevicePower(dev, mode === "on")));
}

// portcount <device> [serial] <n> — a device's physical port capacity. Each
// type keeps its own range (the same clamps the inspector applies).
function cmdPortCount(args: string[]): CommandResult {
  const dev = resolveDevice(args[0]);
  if (typeof dev === "string") return err(dev);
  const serial = (args[1] || "").toLowerCase() === "serial";
  const n = Number(serial ? args[2] : args[1]);
  if (!Number.isInteger(n)) return err("Usage: portcount <device> [serial] <n>");
  if (serial && dev.type !== "router") return err("portcount: only a router has serial ports.");
  const clamp: Record<string, (v: number) => number> = {
    switch: clampPortCount, hub: clampPortCount, internet: clampPortCount,
    router: clampRouterPortCount, "access-point": clampApPortCount,
    firewall: clampFirewallPortCount,
  };
  const fn = clamp[dev.type];
  if (!fn) return err(`portcount: ${dev.name} (${dev.type}) has no configurable port count.`);
  if (fn(n) !== n) return err(`portcount: ${n} is outside the ${dev.type}'s supported range.`);
  pushUndo();
  ensureConfig(dev);
  if (serial) (dev.config).serialPorts = n; else (dev.config).ethernetPorts = n;
  sync().syncPanel(); sync().render();
  return ok(`${dev.name}: ${serial ? "serial" : "ethernet"} ports = ${n}.`);
}

function cmdStress(args: string[]): CommandResult {
  const seedText = args[0];
  const stepsText = args[1];
  if (seedText && !/^\d+$/.test(seedText)) return err("stress: seed must be an unsigned whole number.");
  if (stepsText && !/^\d+$/.test(stepsText)) return err(`stress: steps must be a whole number from 1 to ${MAX_STRESS_STEPS}.`);
  if (args.length > 2) return err("stress: expected stress [seed] [steps].");

  const seed = seedText ? Number(seedText) : DEFAULT_STRESS_SEED;
  const steps = stepsText ? Number(stepsText) : DEFAULT_STRESS_STEPS;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    return err("stress: seed must be between 0 and 4294967295.");
  }
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > MAX_STRESS_STEPS) {
    return err(`stress: steps must be a whole number from 1 to ${MAX_STRESS_STEPS}.`);
  }

  const report = runStressTest(seed, steps, runConsoleCommand, () => state, diagnoseState);
  if (report.ok) {
    return {
      ok: true,
      data: report,
      output: [`Stress passed: ${report.completedSteps} actions (seed ${report.seed}, ${report.rejectedCommands} expected rejections).`],
    };
  }
  return {
    ok: false,
    data: report,
    output: [
      `Stress failed after ${report.completedSteps}/${report.requestedSteps} actions (seed ${report.seed}).`,
      ...report.issues,
      `Replay with: stress ${report.seed} ${report.requestedSteps}`,
    ],
  };
}

// ── Registry ─────────────────────────────────────────────────────────────────

type Handler = (args: string[], rest: string, tail: (n: number) => string) => CommandResult;

const COMMANDS: Record<string, Handler> = {
  add: cmdAdd, remove: cmdRemove, delete: cmdRemove, link: cmdLink, unlink: cmdUnlink, linkset: cmdLinkSet,
  shut: cmdShut, noshut: cmdNoShut,
  move: cmdMove, rename: cmdRename, clear: cmdClear, collapse: cmdCollapse, expand: cmdExpand, group: cmdGroup, groupsize: cmdGroupSize,
  ip: cmdIp, gateway: cmdGateway, nameserver: cmdNameserver, mac: cmdMac, ssid: cmdSsid, interface: cmdInterface, route: cmdRoute,
  supplicant: cmdSupplicant, portauth: cmdPortAuth, radius: cmdRadius, ports: cmdPorts, dot1x: cmdDot1x, macsec: cmdMacsec,
  vlan: cmdVlan, port: cmdPort, managed: cmdManaged, role: cmdRole, rulelang: cmdRuleLang, stp: cmdStp, ospf: cmdOspf, rip: cmdRip, mirror: cmdMirror, web: cmdWeb, idsrule: cmdIdsRule, attack: cmdAttack, redteam: cmdRedteam, cli: cmdCli,
  ping: cmdPing, dhcp: cmdDhcp, connect: cmdConnect, http: cmdHttp, stream: cmdStream, udp: cmdUdp, sockets: cmdSockets, associate: cmdAssociate, run: cmdRun, traceroute: cmdTraceroute, tracert: cmdTraceroute,
  play: cmdPlay, pause: cmdPause, step: cmdStep,
  stop: cmdStop, speed: cmdSpeed, seed: cmdSeed, why: cmdWhy,
  topology: cmdTopology, save: cmdSave, load: cmdLoad, undo: cmdUndo, redo: cmdRedo, export: cmdExport,
  list: cmdList, show: cmdShow, status: cmdStatus, log: cmdLog,
  select: cmdSelect, tool: cmdTool, theme: cmdTheme, level: cmdLevel, zoom: cmdZoom, fit: cmdFit,
  scenario: cmdScenario,
  power: cmdPower, portcount: cmdPortCount,
  stress: cmdStress,
  help: cmdHelp,
};

const HELP: Record<string, string> = {
  add: "add <computer|laptop|server|switch|router|firewall|hub|access-point> [name] [at <x> <y>]",
  remove: "remove <device>", link: "link <a> <b> [portA portB] (a port number pins that end; auto leaves it to the next free port)", unlink: "unlink <a> <b>",
  linkset: "linkset <a> <b> name|bandwidth|latency|loss <value> (0 clears a number)",
  shut: "shut <a> <b> (administratively down the link)", noshut: "noshut <a> <b> (bring the link up)",
  move: "move <device> <x> <y>", rename: "rename <device> <name>", clear: "remove all devices",
  collapse: "collapse <switch> [as <name>] — into a LAN node", expand: "expand <lan|group> — a LAN back into its devices, a workstation group into its PCs",
  group: "group <name> <pc> [<pc>…] — gather client PCs into a workstation group (add group places a new one)",
  groupsize: "groupsize <group> <n> — how many workstations the group holds",
  ip: "ip <host> <addr/prefix>", gateway: "gateway <host> <ip>", nameserver: "nameserver <host> <ip>", mac: "mac <host|switch> <addr>",
  ssid: "ssid <laptop|access-point> <name> [password] (omit password = open; \"\" clears the name)",
  supplicant: "supplicant <host> <identity> <password> (set 802.1X credentials)",
  portauth: "portauth <switch> <EthN> <auto|force-authorized|force-unauthorized>",
  radius: "radius <server> <identity> <password> (add a RADIUS user, enables the back end)",
  ports: "ports <host> <port[,port…]> (set the host's listening TCP ports; 'none' clears)",
  dot1x: "dot1x <host> (animate the 802.1X EAP/RADIUS exchange)",
  macsec: "macsec <device> <peer> <key|dot1x> [must|should] (802.1AE link encryption; 'dot1x' derives keys from 802.1X, 'off' clears)",
  interface: "interface <router> <peer> ip <addr> [vlan <tag>]", route: "route <router> <net/prefix> <nextHop>",
  vlan: "vlan <switch> add <id> [name] | vlan <switch> del <id>", port: "port <switch> <EthN> vlan|mode|native|allowed ...",
  managed: "managed <switch> [on|off] (enable the switch's management plane: VLANs, STP, port security)",
  role: "role <router> border|internal (set the router's placement archetype — border faces the outside)",
  rulelang: "rulelang <firewall|router> iptables|nftables (which language its view / add-rule form / export speak; both shells always parse either)",
  ospf: "ospf (animate the OSPF packets: every router starts cold — Hellos, database exchange, link-state updates) | ospf <router> (that router restarts; the rest stay converged). Configure OSPF in the router's shell: cli <router> router ospf",
  rip: "rip (animate the RIP packets: every router starts with an empty table — Requests, Responses, triggered updates) | rip <router> (that router restarts; the rest stay converged). Configure RIP in the router's shell: cli <router> router rip",
  stp: "stp (animate the BPDU exchange, from every switch claiming to be the root) | stp replay (the last change to the network again, from the tree as it was) | stp <switch> on|off | stp <switch> priority <n> (default on for managed switches)",
  mirror: "mirror <switch> <dst-port> [src-port…] | mirror <switch> off (SPAN: copy traffic to a monitor port for an IDS)",
  web: "web <server> on|off [title] (enable/disable the server's HTTP service)",
  idsrule: "idsrule <ids> <snort rule> | idsrule <ids> clear (manage a Snort IDS sensor's rules)",
  attack: "attack <redteam> [scan|sweep|arp-spoof] [target] (launch a Red Team host's simulated attacks)",
  redteam: "redteam <node> target <ip> | attacks <scan,sweep,arp-spoof> | spoof <ip> (configure a Red Team host)",
  cli: "cli <device> <raw CLI command>",
  ping: "ping <src> <dst> (animated)", dhcp: "dhcp <host> (animated)", connect: `connect <src> <dst> <port> ${LOSE_USAGE} (animated TCP handshake; lose drops a named segment once: syn, syn-ack, ack — or every time, with :all)`,
  stream: `stream ${STREAM_USAGE} (animated: connect, send the text, close. Port 7 echoes it back)`,
  udp: `udp ${UDP_USAGE} (animated: the text as one UDP datagram. "cli <dst> nc -u -l <port>" listens for it)`,
  sockets: "sockets <host> (the ports it has open, and its TCP connections in this run or the last)",
  http: `http <src> <host>[:port][/path] [path] ${LOSE_USAGE} (animated HTTP GET over a TCP connection)`,
  associate: "associate <laptop> (animate the 802.11 join: probe/auth/assoc + WPA2 if secured)",
  run: "run ping <src> <dst> | run connect <src> <dst> <port> | run stream <src> <dst> <port> <text> | run udp <src> <dst> <port> <text> | run http <src> <host> | run resolve <src> <name> | run dhcp <host> | run associate <laptop> | run dot1x <host> | run stp [replay] | run ospf [router] | run rip [router] (headless, returns result)",
  traceroute: "traceroute <src> <dst> (hop-by-hop via TTL)",
  play: "resume", pause: "pause", step: "advance one hop", stop: "stop", speed: "speed <ms-per-hop>",
  seed: "seed [<n>|off] — pin the run's random seed for reproducible ports/ids (default: clock)",
  why: "why [<packet no>] — explain a captured packet: the chain of frames that led to it, with each device's reason",
  topology: "topology basic|vlan-roas|router-mesh|wifi-vlan", save: "save <name>", load: "load <name>",
  undo: "undo", redo: "redo", export: "export topology as a reproducible script",
  list: "list [links]", show: "show <device>", status: "simulation status + last result", log: "hop-by-hop log",
  select: "select <device>", tool: "tool <name>", theme: "theme warm-light|dark|blueprint",
  level: "level [basic|intermediate|advanced] [security on|off] (learner level: which tools and scenarios are offered; no argument shows it)", zoom: "zoom <scale>", fit: "fit to view",
  scenario: "scenario list [level|tag] | load <id> | goal | check",
  power: "power <device> on|off", portcount: "portcount <device> [serial] <n> (physical port capacity)",
  stress: `stress [seed] [steps] — REPLACES your topology and mutates it randomly (dev tool; max ${MAX_STRESS_STEPS} steps, not undoable)`,
  help: "help [command]",
};

// ── Entry points ─────────────────────────────────────────────────────────────

export function runConsoleCommand(line: string): CommandResult {
  const trimmed = (line || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return ok();
  const { args: tokens, ends, error } = tokenizeCommand(trimmed);
  if (error) return err(error);
  if (!tokens.length) return ok();
  const verb = tokens[0].toLowerCase();
  const handler = ownEntry(COMMANDS, verb);
  if (!handler) return err(`Unknown command: ${verb}. Try "help".`);
  // Raw source after token `n` — for handlers whose tail is free text (a shell
  // line, a Snort rule) that must reach them exactly as typed, unsplit.
  const tail = (n: number) => (n < ends.length ? trimmed.slice(ends[n]).trim() : "");
  // An edit that turns out to change nothing leaves no undo point and keeps
  // the redo history (review X4) — checked here, where every command enters.
  const mark = undoMark();
  try {
    takePreemptionNote();   // drop a note left by a run this command didn't start
    const result = handler(tokens.slice(1), tail(0), tail);
    retractEmptyUndo(mark);
    // A headless verb (run, traceroute, scenario check) stops an animated run in
    // flight first (engine beginRun) — say so here too, not just in its terminal.
    const note = takePreemptionNote();
    if (note) result.output.unshift(note);
    return result;
  } catch (e) {
    return err(`Error: ${(e instanceof Error && e.message) || String(e)}`);
  }
}

export function runConsoleScript(text: string): CommandResult[] {
  return (text || "")
    .split("\n")
    .map(l => l.trim())
    .filter(l => l && !l.startsWith("#"))
    .map(runConsoleCommand);
}

/**
 * Serialises the current topology to a reproducible command script. Running the
 * output through runConsoleScript() recreates the topology (round-trip): devices
 * + positions, host/router/switch config, links (ports, admin status, and
 * name/bandwidth/latency/loss via `linkset`).
 */
// The port a `link` line states for one end of a cable. Never a made-up number:
// the export used to write `1` for an end nobody pinned, which on replay took
// port 1 first and pushed the real pin elsewhere, so every later line naming a
// port (vlan, mirror, portauth, a NAT role) landed on the wrong cable.
//   - a pinned end states its pin;
//   - an unpinned end on a device with NO pinned cables is `auto` (null): its
//     cables replay in order onto the same ports;
//   - an unpinned end on a device that HAS a pinned cable states the port it
//     occupies now. Where that cable sits depends on the pins around it, and a
//     replay adds one cable at a time — a later pin can no longer displace an
//     earlier implicit cable (it is refused), so the layout is written out.
function exportedPort(payloadLink: SerialisedLink, deviceId: string): number | null {
  const pinned = payloadLink.from === deviceId ? payloadLink.fromPort : payloadLink.toPort;
  if (pinned != null) return pinned;
  const pinsHere = state.links.some(l => isPhysicalLink(l) &&
    ((l.from === deviceId && l.fromPort != null) || (l.to === deviceId && l.toPort != null)));
  if (!pinsHere) return null;
  const live = state.links.find(l => l.from === payloadLink.from && l.to === payloadLink.to);
  const name = live ? linkPortName(live, deviceId) : null;
  const n = name ? Number(name.replace(/\D+/g, "")) : 0;
  return n > 0 ? n : null;
}

// Give every device in an export payload a name no other device in it has
// (ignoring case), in payload order — deterministic, so the same network always
// exports the same script. Renames in place; returns a `#` comment per rename.
function uniqueExportNames(devices: { name: string }[]): string[] {
  const original = new Set(devices.map(d => d.name.toLowerCase()));
  const used = new Set<string>();
  const notes: string[] = [];
  for (const d of devices) {
    const lower = d.name.toLowerCase();
    if (!used.has(lower)) { used.add(lower); continue; }
    let n = 2;
    while (used.has(`${lower}-${n}`) || original.has(`${lower}-${n}`)) n++;
    const unique = `${d.name}-${n}`;
    notes.push(`# two devices were named ${quoteArg(d.name)} — this script calls the later one ${quoteArg(unique)}`);
    d.name = unique;
    used.add(unique.toLowerCase());
  }
  return notes;
}

export function exportTopologyScript(): string {
  const payload: any = buildConfigPayload();
  // The script addresses devices by name, so every name in it must be unique
  // (ignoring case, as `resolveDevice` matches). The commands refuse a
  // duplicate, but a JSON import or a collapse can still produce one — the
  // first holder keeps the name, each later one is written as `<name>-2`,
  // `-3`, … (the lowest suffix nothing else uses), and the script says so.
  const renamed = uniqueExportNames(payload.devices);
  // Names are quoted on the way out so a name containing a space still parses
  // back into exactly one token (`add computer "My PC" at 0 0`).
  const idToName = new Map<string, string>(payload.devices.map((d: any) => [d.id, quoteArg(d.name)]));
  const lines: string[] = ["clear", ...renamed];

  for (const d of payload.devices) {
    if (isContainer(d.type)) continue;   // a view over devices added here: `collapse` / `group` rebuild it (below)
    lines.push(`add ${d.type} ${quoteArg(d.name)} at ${Math.round(d.x)} ${Math.round(d.y)}`);
  }
  // Non-default port capacities — previously unrepresentable, so a
  // saved-then-replayed topology silently came back with default port counts.
  // (Power state is written last: see the end of this function.)
  for (const d of payload.devices) {
    if (isContainer(d.type)) continue;
    const c = d.config || {};
    const defaultPorts = defaultPortCount(d.type);
    if (defaultPorts > 0 && c.ethernetPorts != null && c.ethernetPorts !== defaultPorts) lines.push(`portcount ${quoteArg(d.name)} ${c.ethernetPorts}`);
    if (d.type === "router" && c.serialPorts != null && c.serialPorts !== 4) lines.push(`portcount ${quoteArg(d.name)} serial ${c.serialPorts}`);
  }

  // Cables BEFORE per-device config: anything that names a port or interface
  // (`port SW Ethernet2 …`, `mirror … Ethernet3`, the router CLI's `interface
  // Ethernet1` for NAT roles) can only resolve once the link exists — emitted
  // after, `interface Ethernet1` opened an unbound config-if prompt and the
  // `ip nat` inside it was silently lost.
  for (const l of payload.links) {
    if (l.proxy) continue;   // a collapsed LAN's stand-in cable — `collapse` recreates it (below)
    const f = idToName.get(l.from); const t = idToName.get(l.to);
    if (!f || !t) continue;
    const fromPort = exportedPort(l, l.from), toPort = exportedPort(l, l.to);
    const ports = (fromPort != null || toPort != null) ? ` ${fromPort ?? "auto"} ${toPort ?? "auto"}` : "";
    lines.push(`link ${f} ${t}${ports}`);
    if (l.shutdown) lines.push(`shut ${f} ${t}`);
    if (l.name) lines.push(`linkset ${f} ${t} name ${quoteArg(l.name)}`);
    if (l.bandwidth) lines.push(`linkset ${f} ${t} bandwidth ${l.bandwidth}`);
    if (l.latency) lines.push(`linkset ${f} ${t} latency ${l.latency}`);
    if (l.loss) lines.push(`linkset ${f} ${t} loss ${l.loss}`);
  }

  for (const d of payload.devices) {
    const c = d.config || {};
    if (isHost(d.type)) {
      // Every host — PC, laptop, server, Kali PC, Red Team actor — shares the
      // host lines (address, supplicant, listening ports); the type-specific
      // ones (SSID, dnsmasq, the Red Team plan) are gated within.
      if (c.ipv4Address) lines.push(`ip ${quoteArg(d.name)} ${c.ipv4Address}/${prefixOf(c)}`);
      if (c.gatewayIpv4Address) lines.push(`gateway ${quoteArg(d.name)} ${c.gatewayIpv4Address}`);
      if (c.macAddress) lines.push(`mac ${quoteArg(d.name)} ${c.macAddress}`);
      if (c.dnsServerIp) lines.push(`nameserver ${quoteArg(d.name)} ${c.dnsServerIp}`);
      // Always stated for a laptop: a new one defaults to the shared SSID, so an
      // empty (unconfigured) one must be written out as "".
      if (d.type === "laptop") lines.push(`ssid ${quoteArg(d.name)} ${quoteArg(c.ssid || "")}${c.wifiPassword ? ` ${quoteArg(c.wifiPassword)}` : ""}`);
      // dnsmasq state replays through the server terminal (same as a human would type).
      for (const r of (c.dnsRecords || [])) lines.push(`cli ${quoteArg(d.name)} echo address=/${r.name}/${r.ip} >> /etc/dnsmasq.conf`);
      if (c.dhcpRangeStart && c.dhcpRangeEnd) lines.push(`cli ${quoteArg(d.name)} echo dhcp-range=${c.dhcpRangeStart},${c.dhcpRangeEnd} >> /etc/dnsmasq.conf`);
      if (c.dhcpRouterIp) lines.push(`cli ${quoteArg(d.name)} echo dhcp-option=option:router,${c.dhcpRouterIp} >> /etc/dnsmasq.conf`);
      if (d.type === "server" && c.dnsmasqRunning === false) lines.push(`cli ${quoteArg(d.name)} systemctl stop dnsmasq`);
      // The password is ALWAYS written, quoted — an empty one as "". Dropping it
      // left `supplicant PC alice`, which replays as a usage error, and the
      // credential was lost.
      if (c.dot1x?.identity) lines.push(`supplicant ${quoteArg(d.name)} ${quoteArg(c.dot1x.identity)} ${quoteArg(c.dot1x.password ?? "")}`);
      for (const u of (c.radius?.users || [])) lines.push(`radius ${quoteArg(d.name)} ${quoteArg(u.identity)} ${quoteArg(u.password ?? "")}`);
      if (Array.isArray(c.openPorts)) lines.push(c.openPorts.length ? `ports ${quoteArg(d.name)} ${c.openPorts.join(",")}` : `ports ${quoteArg(d.name)} closed`);
      if (c.httpEnabled) lines.push(`web ${quoteArg(d.name)} on${c.httpTitle ? ` ${quoteArg(c.httpTitle)}` : ""}`);
      // IP forwarding, replayed through the host shell as a person would set it.
      if (c.ipForward) lines.push(`cli ${quoteArg(d.name)} sysctl -w net.ipv4.ip_forward=1`);
      if (d.type === "attacker") {
        if (Array.isArray(c.attacks)) lines.push(`redteam ${quoteArg(d.name)} attacks ${c.attacks.join(",")}`);
        if (c.attackTarget) lines.push(`redteam ${quoteArg(d.name)} target ${c.attackTarget}`);
        if (c.spoofIp) lines.push(`redteam ${quoteArg(d.name)} spoof ${c.spoofIp}`);
      }
    } else if (d.type === "switch") {
      // Management that is off but has been set up is written the way a person
      // would get there — on, the settings, off — so the replay remembers the
      // same settings, suspended (review R6).
      const suspended = hasSuspendedManagement(d);
      if (c.managed || suspended) {
        lines.push(`managed ${quoteArg(d.name)}`);   // a managed switch needs its management plane on before VLAN/STP config
        // The base MAC breaks spanning-tree ties. `add` derives it from the
        // name, so it is written only when it is something else (a renamed
        // switch, a `mac` edit, a saved network's id-derived one) — the replay
        // then elects the same root and blocks the same link.
        if (c.macAddress && c.macAddress !== defaultBridgeMac(d.name)) lines.push(`mac ${quoteArg(d.name)} ${c.macAddress}`);
        // A VLAN's name is written when it is not the default — `Sales` used to
        // come back as `Vlan10`.
        for (const v of (c.vlans || [])) {
          const defaultName = v.id === 1 ? "default" : `Vlan${v.id}`;
          const named = v.name && v.name !== defaultName ? ` ${quoteArg(v.name)}` : "";
          if (v.id !== 1 || named) lines.push(`vlan ${quoteArg(d.name)} add ${v.id}${named}`);
        }
        for (const [port, mode] of Object.entries(c.portModes || {})) lines.push(`port ${quoteArg(d.name)} ${port} mode ${mode}`);
        for (const [port, id] of Object.entries(c.portVlans || {})) lines.push(`port ${quoteArg(d.name)} ${port} vlan ${id}`);
        for (const [port, id] of Object.entries(c.trunkNativeVlans || {})) lines.push(`port ${quoteArg(d.name)} ${port} native ${id}`);
        for (const [port, ids] of Object.entries(c.trunkAllowedVlans || {})) {
          for (const id of (ids as number[])) lines.push(`port ${quoteArg(d.name)} ${port} allowed add ${id}`);
        }
      }
      for (const [port, mode] of Object.entries(c.portAuth || {})) lines.push(`portauth ${quoteArg(d.name)} ${port} ${mode}`);
      // STP is on by default for managed switches — only emit a deviation.
      if ((c.managed || suspended) && c.stp) {
        if (c.stp.enabled === false) lines.push(`stp ${quoteArg(d.name)} off`);
        if (c.stp.priority != null && c.stp.priority !== DEFAULT_BRIDGE_PRIORITY) lines.push(`stp ${quoteArg(d.name)} priority ${c.stp.priority}`);
      }
      // SPAN port mirroring (the IDS link's explicit ports — emitted below — keep the dest valid).
      if ((c.managed || suspended) && c.mirror?.dest) lines.push(`mirror ${quoteArg(d.name)} ${c.mirror.dest}${c.mirror.sources?.length ? " " + c.mirror.sources.join(" ") : ""}`);
      if (suspended) lines.push(`managed ${quoteArg(d.name)} off`);
    } else if (d.type === "ids") {
      // Reset the default rule set, then re-add the exact local.rules contents.
      lines.push(`idsrule ${quoteArg(d.name)} clear`);
      for (const rule of (c.idsRules || [])) lines.push(`idsrule ${quoteArg(d.name)} ${rule}`);
    } else if (d.type === "router") {
      if (c.role === "border") lines.push(`role ${quoteArg(d.name)} border`);
      for (const i of (c.interfaces || [])) {
        const peer = idToName.get(i.peerId);
        if (peer && i.ipv4Address) {
          lines.push(`interface ${quoteArg(d.name)} ${peer} ip ${i.ipv4Address}/${prefixOf(i)}${i.vlanTag != null ? ` vlan ${i.vlanTag}` : ""}`);
        }
      }
      for (const r of (c.staticRoutes || [])) lines.push(`route ${quoteArg(d.name)} ${r.network} ${r.nextHop}`);
      // Everything below replays through the router's own FRR / netfilter CLI —
      // the same commands a person would type — in one enable/configure/end
      // block: RIP, NAT interface roles, static port-forwards, then the filter
      // policy + rules (privileged mode, after `end`). Before this the export
      // dropped RIP, NAT roles, and the whole filter, so a replayed router
      // came back with none of them.
      const cli = (line: string) => `cli ${quoteArg(d.name)} ${line}`;
      const cfg: string[] = [];
      if (c.rip?.enabled) {
        cfg.push("router rip");
        for (const n of (c.rip.networks || [])) cfg.push(`network ${n}`);
        for (const p of (c.rip.passiveInterfaces || [])) cfg.push(`passive-interface ${p}`);
        cfg.push("exit");
      }
      if (c.ospf?.enabled) {
        cfg.push("router ospf");
        if (c.ospf.routerId) cfg.push(`ospf router-id ${c.ospf.routerId}`);
        for (const n of (c.ospf.networks || [])) cfg.push(`network ${n.network} area ${n.area}`);
        for (const p of (c.ospf.passiveInterfaces || [])) cfg.push(`passive-interface ${p}`);
        cfg.push("exit");
      }
      const live = state.devices.find(x => x.id === d.id);
      const named = live ? routerInterfacesWithNames(live) : [];
      // In port order, then by tag — not in the order the rows happen to be
      // stored, which a replay changes (the addressed ones are created first, by
      // the `interface … ip` lines above): the export is a fixed point.
      const entryOf = (i: RouterInterface) => named.find((n) => n.peerId === i.peerId && (n.config?.vlanTag ?? null) === (i.vlanTag ?? null));
      const cabled = ((c.interfaces || []) as RouterInterface[]).filter(i => i.peerId).map(i => ({ i, entry: entryOf(i) }))
        .sort((a, b) => (a.entry?.name ?? "").localeCompare(b.entry?.name ?? "", undefined, { numeric: true }));
      for (const { i, entry } of cabled) {
        const nat = i.natRole === "inside" || i.natRole === "outside";
        // A sub-interface with no address has no `interface … ip … vlan` line
        // above to create it, so it is created here by naming it — also when
        // nothing else is set on it. It used to be written only for a NAT role
        // or a cost: an empty one (made in the shell, to be addressed later)
        // vanished from the script, and the replay ran clean without it
        // (review D18). The parked-port path below has always written its own.
        const bare = i.vlanTag != null && !i.ipv4Address;
        if (!nat && !i.ospfCost && !bare) continue;
        if (!entry) continue;
        cfg.push(`interface ${entry.name}`);
        if (bare) cfg.push(`encapsulation dot1q ${i.vlanTag}`);
        if (nat) cfg.push(`ip nat ${i.natRole}`);
        if (i.ospfCost) cfg.push(`ip ospf cost ${i.ospfCost}`);
        cfg.push("exit");
      }
      // A port with no cable keeps its configuration (set there before cabling,
      // or left when its cable was pulled). It has no peer to name, so it
      // replays through the shell by port name — and so does a sub-interface
      // parked on it, which the shell creates by naming it (as FRR does), in
      // the running-config's own form. One with nothing set is still written:
      // it exists (the inspector lists it) and returns with the next cable.
      for (const i of (c.interfaces || [])) {
        if (i.peerId || !i.name) continue;
        if (i.vlanTag != null) {
          cfg.push(`interface ${i.name}.${i.vlanTag}`, `encapsulation dot1q ${i.vlanTag}`);
        } else {
          if (!i.ipv4Address && !i.natRole && !i.ospfCost) continue;
          cfg.push(`interface ${i.name}`);
        }
        if (i.ipv4Address) cfg.push(`ip address ${i.ipv4Address}/${prefixOf(i)}`);
        if (i.natRole === "inside" || i.natRole === "outside") cfg.push(`ip nat ${i.natRole}`);
        if (i.ospfCost) cfg.push(`ip ospf cost ${i.ospfCost}`);
        cfg.push("exit");
      }
      for (const r of (c.portForwards || [])) cfg.push(`ip nat inside source static tcp ${r.insideIp} ${r.insidePort} ${r.outsideIp} ${r.outsidePort}`);
      // netfilter replays in the device's chosen language (round-tripping the
      // `rulelang` toggle too) — both shells parse either, so the rules are the
      // same model whichever is emitted.
      const nft = ruleLangOf(d) === "nftables";
      const priv: string[] = [];
      if (nft) {
        for (const [chain, pol] of Object.entries(c.policy || {})) if (pol === "drop") priv.push(`nft add chain inet filter ${chain} { policy drop ; }`);
        for (const r of (c.rules || [])) priv.push(`nft add rule inet filter ${r.chain || "forward"} ${ruleToNft(r)}`);
      } else {
        for (const [chain, pol] of Object.entries(c.policy || {})) if (pol === "drop") priv.push(`iptables -P ${String(chain).toUpperCase()} DROP`);
        for (const r of (c.rules || [])) priv.push(ruleToIptables(r));
      }
      if (nft) lines.push(`rulelang ${quoteArg(d.name)} nftables`);
      if (cfg.length || priv.length) lines.push(cli("enable"));
      if (cfg.length) lines.push(cli("configure terminal"), ...cfg.map(cli), cli("end"));
      lines.push(...priv.map(cli));
    } else if (d.type === "firewall") {
      // The transparent filter had NO export branch — a DROP policy with an
      // allow-list replayed as an empty ACCEPT firewall. Same shape as the
      // router, minus the mode dance (the firewall shell is flat), and in the
      // device's chosen language (round-tripping the `rulelang` toggle).
      const nft = ruleLangOf(d) === "nftables";
      if (nft) lines.push(`rulelang ${quoteArg(d.name)} nftables`);
      if (nft) {
        if (c.policy?.forward === "drop") lines.push(`cli ${quoteArg(d.name)} nft add chain inet filter forward { policy drop ; }`);
        for (const r of (c.rules || [])) lines.push(`cli ${quoteArg(d.name)} nft add rule inet filter ${r.chain || "forward"} ${ruleToNft(r)}`);
      } else {
        if (c.policy?.forward === "drop") lines.push(`cli ${quoteArg(d.name)} iptables -P FORWARD DROP`);
        for (const r of (c.rules || [])) lines.push(`cli ${quoteArg(d.name)} ${ruleToIptables(r)}`);
      }
    } else if (d.type === "access-point") {
      lines.push(`ssid ${quoteArg(d.name)} ${quoteArg(c.ssid || "")}${c.wifiPassword ? ` ${quoteArg(c.wifiPassword)}` : ""}`);
    }
    // MACsec keys (any device, keyed by peer) — each end emits its own.
    for (const [peerId, m] of Object.entries((c.macsec || {}) as Record<string, any>)) {
      const peer = idToName.get(peerId);
      // The key is quoted: `my key must` used to replay as the key "my" in
      // should-secure mode — a silent downgrade from must-secure.
      if (peer) lines.push(`macsec ${quoteArg(d.name)} ${peer} ${m.derive ? "dot1x" : quoteArg(m.cak ?? "")} ${m.mode}`);
    }
  }

  // Workstation groups, once their PCs are built, addressed and cabled: gather
  // them by name, so each workstation keeps its name, MAC, address and cable.
  // Before the LANs, so a LAN collapsed around a group's switch takes the group in.
  for (const d of payload.devices) {
    if (d.type !== "group") continue;
    const members = (d.config?.members || []).map((id: string) => idToName.get(id)).filter(Boolean);
    if (!members.length) continue;
    lines.push(`group ${quoteArg(d.name)} ${members.join(" ")}`);
    lines.push(`move ${quoteArg(d.name)} ${Math.round(d.x)} ${Math.round(d.y)}`);
  }

  // Collapsed LANs last, once everything inside them is built: collapse each
  // around its switch (inner LANs first — payload order is creation order),
  // then restore a name or position the learner gave the LAN node. The LAN
  // device and its proxy link are views, never `add`ed or `link`ed.
  for (const d of payload.devices) {
    if (d.type !== "lan") continue;
    const anchor = idToName.get(d.config?.anchorId);
    const anchorDevice = payload.devices.find((x: any) => x.id === d.config?.anchorId);
    if (!anchor || !anchorDevice) continue;
    // The node is named as it is collapsed. A separate `rename "<switch> LAN"`
    // could hit another device that already has that name.
    lines.push(d.name === `${anchorDevice.name} LAN` ? `collapse ${anchor}` : `collapse ${anchor} as ${quoteArg(d.name)}`);
    lines.push(`move ${quoteArg(d.name)} ${Math.round(d.x)} ${Math.round(d.y)}`);
  }

  // Power state goes last: a powered-off device refuses its shell, so every
  // `cli` line above must run while it is still on.
  for (const d of payload.devices) {
    if (!isContainer(d.type) && d.poweredOff) lines.push(`power ${quoteArg(d.name)} off`);
  }

  return lines.join("\n");
}
