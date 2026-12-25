import type { EthernetFrame, Ipv4Payload, Dot1xPayload, SimLogEntry, ActiveTransit, Device, DeviceType, Link, SimMode, ArpEntry } from "./types";
import { state, editCount, pushRunUndo, settleRunUndo, splitRunUndo, sync, sessionFor, appendSessionLine, showDock } from "./state";
import { dom } from "./dom";
import { getDevice, linkName, linkById, linksFor, linkDataBlockReason, macsecState, macsOwnedBy, liveMacsOf, isPhysicalLink } from "./devices";
import { isValidIpv4, normaliseMacAddress } from "./utils";
import { seedSimRng, seedLossRng, lossRandom } from "./prng";
import { frameLabel } from "./frame";
import { applicationOf } from "./transport/wire";
import { buildPingEvents, buildResolveEvents, buildDhcpEvents, findFirstHop, resolveTarget } from "./simulation";
import { processAttacker, buildAttackReport } from "./security/offensive/engine-logic";
import type { PingSetup } from "./simulation";
import { routingLookup, runRipConvergence, buildRoutingTable } from "./routing";
import { runOspfConvergence } from "./ospf";
import { runStpConvergence, networkEdited, publishRun, readTopology, topologyBefore } from "./stp";
import { StpRun, stpOutcomeLines } from "./stp-run";
import type { StpOutcome } from "./stp-run";
import { isBootable, isHost } from "./device-registry";
import type { CaptureEntry, ExplainLine, RunRecord, NatEvent } from "./types";
import { originReason } from "./explain";
import { runHint, hintLine } from "./hints";
import type { FailedFlow } from "./hints";
import { logStep, resetIfaceNames, linkPeer, ownsIp, noteArpDrop } from "./handlers/shared";
import type { OutgoingFrame } from "./handlers/shared";
import { processAtFirewall } from "./handlers/firewall";
import { generateApipaAddress, assignApipa } from "./handlers/dhcp";
import { openConnection, tcpTimerExpired, timerIsLive } from "./handlers/tcp";
import { dropWhatIsLost, noAnswer, openTalk } from "./handlers/nc";
import { endTalks, stillTalking } from "./talks";
import type { TcpFlow } from "./handlers/tcp";
import { sendDatagram } from "./handlers/udp";
import { RunClock, linkDelay } from "./run-clock";
import type { Due } from "./run-clock";
import { datagramReport, portRefused } from "./udp-run";
import { endServedListeners } from "./listeners";
import { isToBeLost, neverSent, newTcpRun, outcomeOf, startTcpRun, streamReport, tcpProblems, tcpWaiting } from "./tcp-run";
import type { TcpOutcome } from "./tcp-run";
import { answerOwnAddress, attackCtx, processAtComputer, processAtServer } from "./handlers/host";
import { processAtSwitch, processAtHub, processAtIds } from "./handlers/switch";
import { processAtInternet, processAtRouter } from "./handlers/router";
import { ospfExchangeOutcome, ospfOutcomeLines } from "./handlers/ospf";
import { ripExchangeOutcome, ripOutcomeLines } from "./handlers/rip";

// The per-device handlers live in handlers/; re-exported so existing imports
// (terminal, scenarios, tests, benchmarks) keep working.
export type { OutgoingFrame } from "./handlers/shared";
export { firewallRuleMatches, firewallUsesConntrack, connectionState, evaluateFirewall, processAtFirewall } from "./handlers/firewall";
export { natRestoreInbound } from "./handlers/nat";
export { allocateDhcpIp } from "./handlers/dhcp";
export { processAtComputer, processAtServer } from "./handlers/host";
export { processAtSwitch, processAtHub, processAtIds } from "./handlers/switch";
export { processAtInternet, processAtRouter } from "./handlers/router";
export { buildOspfEvents, ospfExchangeOutcome, ospfOutcomeLines } from "./handlers/ospf";
export { buildRipEvents, ripExchangeOutcome, ripOutcomeLines } from "./handlers/rip";

// Re-exported so existing imports (terminal, tests, benchmarks) keep working.
export { buildRoutingTable, routingLookup, runRipConvergence } from "./routing";
export { runOspfConvergence } from "./ospf";
export { runStpConvergence } from "./stp";

// ─── Run ownership ───────────────────────────────────────────────────────────

// One run owns `state.simulation` at a time. Both entry points — the animated
// startSimulation and the synchronous runSimulationHeadless — go through
// beginRun, which settles any run already in flight and then performs the ONE
// shared reset of the per-run state. The two used to carry byte-identical
// copies of that reset and checked nothing, so a second command silently
// replaced a run mid-animation: its result never printed, its capture was
// never archived, the transport pill stayed up, and a preempted network boot
// resumed afterwards. The policy, chosen for the learner:
// - A new ANIMATED run while the user's animated run is running or paused is
//   refused, with a reason. That run is the lesson on screen; replacing it
//   would lose it without a word, and the way out (wait, or Ctrl+C / Stop) is
//   one keystroke away.
// - A NETWORK-BOOT run yields. Boot DHCP is background chatter Play started,
//   not an experiment, so a user's run preempts it: the rest of the boot queue
//   is cancelled and the status line says how many hosts are still unassigned.
// - A HEADLESS run (console `run`, traceroute, a scenario Check) finishes in
//   one synchronous call, so refusing it would only make the learner stop the
//   animation by hand first. Instead the animated run is torn down properly
//   (the same teardown as Stop) and its terminal says why it ended.
export const RUN_BUSY = "A simulation is already running (or paused) — wait for it to finish, or stop it first (Ctrl+C or Stop).";

const LIVE_BUSY = "An nc has a conversation open, and one run at a time has the simulator — end it first (Ctrl+C in its terminal, or Stop). Another nc may join it.";

/** A run that `nc` keeps open for typing into (talks.ts), and that another `nc` may join. */
export const liveRun = (): boolean => runActive() && !state.simulation.headless && state.simulation.talks != null;

/** Whether a live run has nothing on the wire and no timer to wait for: its clock stands still until somebody types. */
export const waitingForTyping = (): boolean => {
  const sim = state.simulation;
  return liveRun() && !!sim.clock && !sim.transits.length && !tcpWaiting(sim.tcp);
};

function runActive(): boolean {
  const status = state.simulation.status;
  return status === "running" || status === "paused";
}

// Why a new animated run cannot start right now, or null if it can (nothing in
// flight, or only a preemptible network boot). Callers check this BEFORE
// building their frames: the builders reseed the run PRNG, which would perturb
// the in-flight run's later draws under a pinned seed.
export function animatedRunBlockReason(): string | null {
  if (!runActive()) return null;
  if (liveRun()) return LIVE_BUSY;
  return !state.simulation.headless && bootRunActive ? null : RUN_BUSY;
}

// What a run is, in the learner's words — names the run that needed the
// simulator in a preemption note ("a ping from PC3"). A headless caller can
// name itself instead (`purpose`: "traceroute from PC3", "the scenario Check");
// otherwise it is "a background check", never the internal word "headless".
function describeRun(mode: SimMode, originDeviceId: string, headless: boolean, purpose?: string): string {
  if (purpose) return purpose;
  const origin = getDevice(originDeviceId)?.name;
  return `${headless ? "a background check" : runNoun(mode)}${origin ? ` from ${origin}` : ""}`;
}

function runNoun(mode: SimMode): string {
  switch (mode) {
    case "ping": return "a ping";
    case "dhcp": return "a DHCP request";
    case "tcp": return "a TCP connect";
    case "http": return "an HTTP request";
    case "stream": return "a TCP transfer";
    case "udp": return "a UDP datagram";
    case "live": return "an nc conversation";
    case "dns": return "a DNS lookup";
    case "associate": return "a WiFi association";
    case "dot1x": return "an 802.1X login";
    case "stp": return "a spanning-tree run";
    case "ospf": return "an OSPF exchange";
    case "rip": return "a RIP exchange";
    case "attack": return "an attack run";
  }
}

// The note from the last preemption, until a caller collects it — the console
// prints it above the output of the command that caused it.
let preemptionNote: string | null = null;

export function takePreemptionNote(): string | null {
  const note = preemptionNote;
  preemptionNote = null;
  return note;
}

// Tear the in-flight animated run down so `next` can own the simulator, and
// say so where the learner is looking: the interrupted run's terminal session,
// the status line, and (via takePreemptionNote) the console.
function preemptActiveRun(next: string): void {
  const sim = state.simulation;
  let note: string;
  if (bootRunActive) {
    const left = unconfiguredBootableHosts().length;
    note = `Network boot interrupted — ${next} needed the simulator; ${left} host${left === 1 ? "" : "s"} still unassigned (press Play to finish booting).`;
  } else {
    note = `Simulation stopped before it finished — ${next} needed the simulator.`;
  }
  const session = sessionFor(sim.originDeviceId);
  if (session) appendSessionLine(session, { kind: "error", text: note });
  stopSimulation();   // the Stop teardown — it also cancels the queued boot chain
  dom.modeLabel.textContent = note;
  preemptionNote = note;
}

// Claim the simulator for a new run: refuse or preempt whatever is in flight
// (see the policy above), converge, and reset the per-run state. Returns the
// refusal reason, or null once the run owns `state.simulation`. Only an
// animated run is ever refused.
function beginRun(setup: PingSetup, originDeviceId: string, targetIp: string, mode: SimMode, targetPort: number | null, headless: boolean, purpose?: string): string | null {
  const sim = state.simulation;
  const boot = !headless && pendingBootRun;   // armed by bootNextHost just before its startSimulation
  pendingBootRun = false;
  if (runActive()) {
    if (sim.headless) {
      if (!headless) return RUN_BUSY;           // never start an animation inside a headless drain
    } else if (headless || bootRunActive) {
      preemptActiveRun(describeRun(mode, originDeviceId, headless, purpose));
    } else {
      return RUN_BUSY;
    }
  }
  // A run that isn't part of the boot chain ends it: finishSimulation would
  // otherwise resume booting after the user's run.
  if (!boot) bootQueue = [];
  // Converge routing (RIP, OSPF) and the spanning tree before the run, so frames
  // route correctly and loops are already broken (blocked ports) before the first hop.
  runRipConvergence();
  runOspfConvergence();
  runStpConvergence();
  if (!headless) {
    // An animated run is an undo point (so the tables it learns can be undone) —
    // except a boot run: startNetworkBoot took ONE snapshot for the whole chain,
    // so one Ctrl+Z undoes one Play press rather than one host.
    // The point is the RUN's: it is settled when the run is over, not when the
    // command that started it returns (pushRunUndo, state.ts — review R1).
    if (!boot) pushRunUndo();
    // Link loss is animated-only, and its stream is reseeded here — the one
    // place every animated run passes — so `seed <n>` reproduces which frames a
    // lossy wire drops, whatever the run type.
    seedLossRng();
    bootRunActive = boot;   // latched for the run's lifetime (keeps boot chatter out of the compare archive)
  }
  resetRunState(setup, originDeviceId, targetIp, mode, targetPort, headless);
  // A host reaching its own address (PingSetup.loopback): the outcome is
  // already in — the host answers itself, with nothing sent. The run has no
  // frames and ends on its first step, through the same finish as any other run
  // (reviews D14, R5). A host that is its own NAMESERVER has its answer just as
  // early, and the flow the lookup was for then opens the run.
  const self = setup.loopback ? getDevice(originDeviceId) : undefined;
  if (self) openWith(setup, self, answerOwnAddress(self, setup.dns ? "dns" : mode === "udp" ? "udp" : tcpFlowOf(mode) ?? "ping", targetPort));
  const opener = setup.open ? getDevice(originDeviceId) : undefined;
  if (opener) openWith(setup, opener, setup.udp ? sendDatagram(opener, setup.open!.ip) : mode === "live" ? openTalk(opener, setup.open!.ip, setup.open!.port) : openConnection(opener, setup.open!.ip, setup.open!.port, tcpFlowOf(mode) ?? "tcp"));
  holdBackPoweredOffSenders(setup);
  if (setup.stp) {
    sim.stpRun = new StpRun(readTopology(), { admit: admitOnLink, record: recordDelivery }, setup.stp.replay ? topologyBefore() : null);
    if (!headless) publishRun(sim.stpRun);
  }
  return null;
}

// The runs that are a TCP connection. They have a clock (run-clock.ts), because
// TCP has timers: a segment that is not acknowledged in time is sent again.
const tcpFlowOf = (mode: SimMode): TcpFlow | null => mode === "tcp" || mode === "http" || mode === "stream" || mode === "live" ? mode : null;

// Make `frames` the run's opening frames, leaving `source` by the first hop any
// builder would use — or, when no cable can carry them, record why, in the
// words a builder refuses with (the run has already begun, so it cannot be
// refused: the post-mortem states it).
function openWith(setup: PingSetup, source: Device, frames: EthernetFrame[]): void {
  if (!frames.length) return;
  const sim = state.simulation;
  const firstHop = findFirstHop(source);
  if ("blocked" in firstHop) {
    sim.pendingArp = {};   // never asked, so not an ARP nobody answered
    sim.originBlocked = `Network is unreachable (${firstHop.blocked})`;
    logStep(source, "sim-drop", `${sim.originBlocked} — ${frames.map(frameLabel).join(", ")} not sent`);
    return;
  }
  setup.events = frames.map(frame => ({ type: "frame_arrive" as const, frame, deviceId: firstHop.peerId, fromDeviceId: source.id, linkId: firstHop.linkId }));
  setup.pendingArp = { ...sim.pendingArp };   // what they are holding back, for openingReasons
}

// Why the origin put an opening frame on the wire — the first link of every
// "Why?" chain. No device has processed anything yet, so no step explains it:
// say what the origin was doing (and what it is holding back behind an ARP),
// after anything it settled by itself first (a lookup in its own DNS service).
function openingReasons(setup: PingSetup, source: Device, frame: EthernetFrame): ExplainLine[] {
  const held = frame.payload.type === "arp" ? setup.pendingArp[`${source.id}:${frame.payload.targetIp}`]?.[0] : null;
  const settled = setup.loopback ? state.simulation.log.filter(entry => entry.deviceId === source.id && entry.step === 0) : [];
  return [
    ...settled.map(entry => ({ device: entry.deviceName, kind: entry.kind, text: entry.action })),
    { device: source.name, kind: "sim-forward", text: originReason(frame, held) },
  ];
}

// A powered-off device puts nothing on the wire — the sending half of the
// guard in runNextStep, which drops what ARRIVES at one. The builders of host
// traffic refuse a powered-off origin with a plain message (originRefusal in
// simulation.ts); this is the invariant behind them, for every mode and every
// builder, present or future: a run's opening frames whose sender is powered
// off are never queued, and what that sender had waiting on an ARP is
// discarded with them. Each is logged at the sender, so a run that comes to
// nothing this way says why (review D16: such a frame used to be carried, the
// far host learnt from it and answered, and only the reply was dropped).
function holdBackPoweredOffSenders(setup: PingSetup): void {
  const sim = state.simulation;
  const off = new Set<string>();
  setup.events = setup.events.filter(ev => {
    const sender = ev.fromDeviceId && ev.fromDeviceId !== ev.deviceId ? getDevice(ev.fromDeviceId) : undefined;
    if (!sender?.poweredOff) return true;
    off.add(sender.id);
    logStep(sender, "sim-drop", `${sender.name} is powered off — it sends nothing (${frameLabel(ev.frame)} not sent)`);
    return false;
  });
  for (const key of Object.keys(sim.pendingArp)) {
    if (off.has(key.slice(0, key.lastIndexOf(":")))) delete sim.pendingArp[key];
  }
}

// The one per-run reset of `state.simulation`, shared by both entry points.
// The packet capture is not touched here — only an animated run clears it.
function resetRunState(setup: PingSetup, originDeviceId: string, targetIp: string, mode: SimMode, targetPort: number | null, headless: boolean): void {
  const sim = state.simulation;
  resetIfaceNames();   // interface names are derived from the cabling — never carried across runs
  sim.status = "running";
  sim.mode = mode;
  sim.headless = headless;
  sim.events = [];
  sim.log = [];
  sim.run = headless ? null : runRecord();
  sim.trace = null;      // a traced headless run sets its own (runSimulationHeadless)
  sim.transits = [];
  sim.pendingArp = { ...setup.pendingArp };
  sim.tcp = startTcpRun(setup.plan);
  sim.udp = setup.udp ? { ...setup.udp, readBy: null } : null;
  sim.talks = mode === "live" ? [] : null;
  sim.clock = tcpFlowOf(mode) ? new RunClock() : null;
  sim.stepIndex = 0;
  sim.originDeviceId = originDeviceId;
  sim.pingTargetIp = setup.dns ? null : targetIp;
  sim.pingSuccess = false;
  sim.pingTtl = 64;
  sim.pingResponderIp = null;
  sim.answeredBy = null;
  sim.responderId = null;
  sim.refusedBy = null;
  sim.pingTimeExceeded = false;
  sim.pingUnreachableFrom = null;
  sim.tcpSuccess = false;
  sim.tcpRefused = false;
  sim.tcpTargetPort = setup.dns?.port ?? targetPort;
  sim.httpPath = setup.httpPath ?? "/";
  sim.httpSuccess = false;
  sim.httpStatus = null;
  sim.httpStatusText = null;
  sim.httpServerTitle = null;
  sim.dnsName = setup.dns?.name ?? null;
  sim.dnsQuery = setup.dns?.query ?? null;
  sim.dnsResolvedIp = null;
  sim.resolveThen = setup.dns?.then ?? null;
  sim.dhcpOfferTaken = false;
  sim.dhcpSuccess = false;
  sim.dhcpAssignedIp = null;
  sim.dhcpAssignedGateway = null;
  sim.wifiAssociated = false;
  sim.dot1xAuthorized = false;
  sim.dot1xFailure = null;
  sim.wifiFailure = null;
  sim.originBlocked = null;
  sim.ospfRun = setup.ospfRun ?? null;
  sim.ripRun = setup.ripRun ?? null;
  sim.stpRun = null;   // beginRun starts it once the rest is reset
  sim.stpOutcome = null;
  sim.stormDetected = false;
  sim.diagnosis = [];
  sim.arpDrops = {};
  sim.scanOpen = []; sim.scanClosed = []; sim.sweepLive = []; sim.arpPoisoned = [];
  sim.conntrack = {};   // connection tracking starts empty each run
  sim.natEvents = [];   // and so does the record of what was translated
  sim.dnatSessions = {};
  sim.lossNoted = new Set();
  sim.loopTrace = new Set();
  sim.wireSteps = 0;
  // Each run reports only its own detections/findings — clear IDS alert logs and
  // attacker findings (like sim.log / sim.capture) so they don't accumulate.
  for (const d of state.devices) {
    if (d.type === "ids" && d.config) d.config.alerts = [];
    if ((d.type === "attacker" || d.type === "kali") && d.config) (d.config).attackLog = [];
    // NAT/PAT translations are per-flow runtime state (like conntrack): a mapping
    // left over from an earlier run would let unsolicited inbound in on the PAT
    // port it once used (R72) — start each run with an empty table.
    if (d.config && Array.isArray((d.config).natTranslations)) (d.config).natTranslations = [];
  }
}

// What a run's recorded frames will need to be explained by later (review R11).
const runRecord = (): RunRecord => ({ names: new Map(state.devices.map(d => [d.id, d.name])), edits: editCount() });

const liveLabel = (protocol: "tcp" | "udp", target: string, port: number) => protocol === "tcp" ? `Connecting to ${target} port ${port} over TCP...`
  : `Each line typed here goes to ${target} port ${port} as one UDP datagram. Ctrl+C ends nc.`;

// The terminal line announcing a run. A switch with no default makes a new
// SimMode a compile error here rather than a silent "Simulating ping".
function runLabel(mode: SimMode, target: string): string {
  const sim = state.simulation;
  switch (mode) {
    case "dhcp": return "Requesting DHCP lease...";
    case "tcp": return `Opening TCP connection to ${target}:${sim.tcpTargetPort ?? "?"}...`;
    case "stream": return `Sending ${sim.tcp.plan.text?.length ?? 0} bytes to ${target}:${sim.tcpTargetPort ?? "?"} over TCP...`;
    case "udp": return `Sending ${sim.udp?.data.length ?? 0} bytes to ${target}:${sim.udp?.dstPort ?? "?"} in one UDP datagram...`;
    case "live": return liveLabel(sim.tcp.plan.talk!, target, sim.tcpTargetPort ?? 0);
    case "http": return `Requesting http://${target}${sim.httpPath}...`;
    case "dns": return `Resolving ${target}...`;
    case "associate": return `Associating to ${target || "WiFi"}...`;
    case "dot1x": return `802.1X authenticating ${target || "supplicant"}...`;
    case "stp": return "Spanning tree: the switches exchange BPDUs to agree on a root...";
    case "ospf": return sim.ospfRun?.restart
      ? `OSPF: ${getDevice(sim.ospfRun.restart)?.name ?? "the router"} restarts and multicasts a Hello on each OSPF interface...`
      : "OSPF: every router multicasts a Hello on each OSPF interface to find its neighbours...";
    case "rip": return sim.ripRun?.restart
      ? `RIP: ${getDevice(sim.ripRun.restart)?.name ?? "the router"} restarts and asks its neighbours for their routing tables...`
      : "RIP: every router multicasts a Request on each RIP interface, asking its neighbours for their routing tables...";
    case "attack": return "Red Team: launching attacks...";
    case "ping": return `Simulating ping to ${target}...`;
  }
}

// Whether the finished run achieved its mode's goal (the headless SimResult).
function runSucceeded(mode: SimMode): boolean {
  const sim = state.simulation;
  switch (mode) {
    case "dhcp": return sim.dhcpSuccess;
    case "tcp": return sim.tcpSuccess;
    case "http": return sim.httpSuccess;
    case "stream": {
      const transfer = outcomeOf(sim.tcp, 0)?.transfer;
      return !!transfer?.complete && transfer.echoed !== false;
    }
    case "udp": return sim.udp?.readBy != null;
    case "live": return sim.tcp.plan.talk === "udp" ? !sim.originBlocked && (!sim.dnsName || sim.dnsResolvedIp != null) : sim.tcpSuccess;
    case "dns": return sim.dnsResolvedIp != null;
    case "associate": return sim.wifiAssociated;
    case "dot1x": return sim.dot1xAuthorized;
    case "stp": return sim.stpOutcome?.ok ?? false;
    case "ospf": return !sim.stormDetected && (ospfExchangeOutcome()?.ok ?? false);
    case "rip": return !sim.stormDetected && (ripExchangeOutcome()?.ok ?? false);
    case "attack": return sim.scanOpen.length > 0 || sim.sweepLive.length > 0 || sim.arpPoisoned.length > 0;
    case "ping": return sim.pingSuccess;
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

// Starts an animated run. Returns null once it is running, or the reason it
// was refused (another animated run owns the simulator — see beginRun).
export function startSimulation(setup: PingSetup, originDeviceId: string, targetIp: string, mode: SimMode = "ping", targetPort: number | null = null): string | null {
  const refusal = beginRun(setup, originDeviceId, targetIp, mode, targetPort, false);
  if (refusal) return refusal;
  state.inspectedFrame = null; // a new run invalidates the inspected frame
  state.inspectedCapture = null;
  const sim = state.simulation;
  sim.capture = [];
  state.dock.captureView = "live"; // watch the run that's starting, not an archived one
  // Animate the first leg (source → first hop) as a transit instead of injecting
  // an arrive event straight at the first hop — otherwise the initial frame
  // appears to originate at the connected switch/router rather than leaving the
  // source. Every later hop already animates this way (a completed transit
  // creates the next arrive event). Headless runs drain the events directly.
  if (seedFirstLeg(setup)) sim.stepIndex++; // the source emitting is step 1
  // In the sender's own shell, where its result will be too: the one in front may be the receiver's.
  appendSessionLine(sessionFor(originDeviceId) ?? state.terminal, { kind: "sim", text: runLabel(mode, setup.dns ? setup.dns.name : targetIp) });
  // Surface the hop-by-hop log: open the dock on the Sim Log pane if nothing
  // is showing; if the dock is already open, leave the user's tab alone (the
  // Sim Log tab badge counts entries as they arrive).
  if (!state.dock.open) showDock("simlog");
  sync().syncTerminal();   // locks the terminal input for the run's lifetime (derived from sim.status)
  sync().syncSimLog();
  updateSimControls(); // reveal the floating transport pill + set the pause icon
  // A run with no frames at all (a host pinging its own address) has nothing
  // to animate: it ends here, through the ordinary finish, rather than starting
  // a frame loop that has nothing to move.
  if (sim.transits.length === 0 && sim.events.length === 0 && !sim.stpRun && !tcpWaiting(sim.tcp)) {
    processNextStep();
    if (!liveRun()) return null;   // (a live one may have nothing to send yet)
  }
  startAnimationLoop();
  // With a seeded first-leg transit, the animation loop drives processing once
  // it lands; only kick the queue directly if nothing was seeded.
  if (sim.autoPlay && sim.transits.length === 0 && !sim.stpRun && !sim.clock) processNextStep();
  return null;
}

// Put the origin's opening frames on their first wire. True when there were any,
// whether or not they got away.
function seedFirstLeg(setup: PingSetup): boolean {
  const sim = state.simulation;
  let seeded = false;
  for (const ev of setup.events) {
    if (ev.linkId && ev.fromDeviceId && ev.fromDeviceId !== ev.deviceId) {
      const link = linkById(ev.linkId);
      const src = getDevice(ev.fromDeviceId);
      seeded = true;   // the source emitted (or tried to) — it is step 1 either way
      if (link && src && !admitOnLink(src, link, ev.frame)) continue;   // dropped on the first leg (loss / gate)
      const why = src ? openingReasons(setup, src, ev.frame) : undefined;
      launch(link, { frame: ev.frame, linkId: ev.linkId, fromDeviceId: ev.fromDeviceId, toDeviceId: ev.deviceId, why });
    } else {
      sim.events.push(ev);
    }
  }
  return seeded;
}

// A frame starts across a link: in a run with a clock it is due at the far end
// after the link's latency; in the others it takes the animation's time.
function launch(link: Link | null | undefined, crossing: Pick<ActiveTransit, "frame" | "linkId" | "fromDeviceId" | "toDeviceId" | "why" | "prevFrame">): ActiveTransit {
  const sim = state.simulation;
  const transit: ActiveTransit = { ...crossing, progress: 0, startTime: performance.now(), latencyFactor: linkLatencyFactor(link), silent: isSilentFrame(crossing.frame) };
  sim.transits.push(transit);
  sim.clock?.lands(transit, linkDelay(link));
  return transit;
}

// A live run (talks.ts) is moved on by what is typed as well as by its clock.
// `act` does what was asked and returns the frames it puts on the wire, which
// leave at the moment the clock stands at: a step of the run like any other.
export function actInRun(device: Device, act: () => OutgoingFrame[]): void {
  if (!liveRun()) return;
  const sim = state.simulation;
  inOneStep(() => {
    splitRunUndo();
    dropWhatIsLost();
    sim.clock!.resume(sim.transits.length > 0);
    sim.stepIndex++;
    sim.wireSteps = 0;   // a long conversation is no broadcast storm
    const logMark = sim.log.length;
    sendOut(device, act(), logMark);
  });
  sync().syncTerminal();
  if ((sim.status as string) === "running") startAnimationLoop();
}

/** Another `nc` joins the live run: a second client, or UDP beside TCP. */
export function joinRun(device: Device, ip: string, port: number, protocol: "tcp" | "udp", srcPort: number): void {
  const session = sessionFor(device.id);
  if (session) appendSessionLine(session, { kind: "sim", text: liveLabel(protocol, ip, port) });
  actInRun(device, () => {
    const hop = findFirstHop(device);
    return openTalk(device, ip, port, { protocol, srcPort }).map(frame => ({ frame, toDeviceId: "blocked" in hop ? "" : hop.peerId }));
  });
}

export function stopSimulation(): void {
  const sim = state.simulation;
  if (sim.status === "idle") return;
  endTalks("The run was stopped, and what was open went with it: nothing was sent to say so.");
  sim.status = "idle";
  sim.events = [];
  sim.log = [];
  sim.capture = [];
  sim.transits = [];
  sim.pendingArp = {};
  sim.tcp = newTcpRun();
  sim.udp = null;
  sim.clock = null;
  endServedListeners();
  endStpRun();
  bootQueue = [];          // stop also cancels any in-flight network-boot chain
  pendingBootRun = false;
  bootRunActive = false;
  state.inspectedCapture = null; // the capture it referenced is gone
  // The live capture was just cleared — fall back to the most recent saved run.
  state.dock.captureView = state.savedCaptures.length ? state.savedCaptures[state.savedCaptures.length - 1].id : "live";
  if (state.dock.compareBaseId === state.dock.captureView) state.dock.compareBaseId = "";
  stopAnimationLoop();
  updateSimControls(); // hide the floating transport pill
  sync().syncSimLog();
  sync().syncTerminal();
  sync().render();
  settleRunUndo();   // stopped before it changed anything: no undo point (review R1)
}

export function pauseSimulation(): void {
  if (state.simulation.status === "running") {
    state.simulation.status = "paused";
    // Freeze: stop the rAF loop so in-flight dots neither advance nor get
    // delivered while paused (their current position is already on screen). The
    // loop restarts on resume. Without this, pausing to inspect a dot (which
    // calls this) let the frame keep moving, get delivered and get captured
    // while the run read "paused" (review R10).
    stopAnimationLoop();
    updateSimControls();
    sync().syncTerminal();   // the busy shell's placeholder says "paused"
  }
}

export function resumeSimulation(): void {
  if (state.simulation.status === "paused") {
    state.simulation.status = "running";
    // Rebase each frozen dot's startTime onto the resume instant so it carries
    // on from the progress it held, rather than jumping forward by the whole
    // paused interval (progress = (now - startTime) / span).
    const now = performance.now();
    for (const t of state.simulation.transits) {
      t.startTime = now - t.progress * (state.simulation.speed * (t.latencyFactor ?? 1));
    }
    updateSimControls();
    sync().syncTerminal();
    if (state.simulation.stpRun) state.simulation.stpRun.wall = null;   // its clock starts again from where it stopped
    else if (state.simulation.clock) state.simulation.clock.rest();
    else if (state.simulation.transits.length === 0) processNextStep();
    // processNextStep may have ended the run (no events left → finishSimulation).
    if (state.simulation.status === "running") startAnimationLoop();
  }
}

export function stepOnce(): void {
  const sim = state.simulation;
  if (sim.status !== "paused" && sim.status !== "running") return;
  const wasRunning = sim.status === "running";
  sim.status = "paused";
  if (wasRunning) sync().syncTerminal();   // the busy shell's placeholder says "paused"
  // If transits are in progress, complete them instantly
  // (a run with a clock lands them itself, each in its own time).
  if (sim.transits.length > 0 && !sim.stpRun && !sim.clock) {
    for (const t of sim.transits) t.progress = 1;
    deliverCompletedTransits();
  }
  processNextStep();
  if (sim.clock) { sim.clock.shown = sim.clock.now; sim.clock.place(sim.transits); }
  updateSimControls();
  // The paused loop no longer spins to draw the frames this step produced, so
  // render them here (frozen at their source until the next step) — review R10.
  sync().render();
}

export interface SimResult {
  success: boolean;
  refused?: boolean;             // TCP connect answered with RST, or a UDP datagram with ICMP Port Unreachable (port closed)
  ttl?: number;
  responderIp?: string | null;   // who answered (echo reply or a router's TTL-exceeded)
  responderId?: string | null;   // the DEVICE whose answer completed a ping, connect or HTTP flow (the origin, for its own address); null when none did
  refusedBy?: string | null;     // the DEVICE whose closed port refused the connection; null when nothing did, or a filter on the way answered in its place
  timeExceeded?: boolean;        // the answer was an ICMP Time-Exceeded
  unreachableFrom?: string | null; // who sent an ICMP Destination Unreachable (a REJECT), if anyone
  resolvedIp?: string | null;    // DNS answer (mode "dns" or a by-name ping/tcp/http flow)
  httpStatus?: number | null;    // HTTP response status (mode "http")
  assignedIp?: string | null;
  assignedGateway?: string | null;
  nat?: NatEvent[];              // the PAT translations and restores THIS run made, in order: which router, which inside address onto which outside one
  storm: boolean;                // the run hit the broadcast-storm cap (an L2 loop with no spanning tree)
  diagnosis: string[];           // the post-mortem: why the flow failed, when no single step says so (empty on success, bar a storm)
  trace?: CaptureEntry[];        // the run's frames with their "Why?" data — only when the caller asked (options.trace)
  tcp?: TcpOutcome;              // the connection the run made, at both ends (modes "tcp", "http", "stream")
  stp?: StpOutcome;              // what a spanning-tree run came to (mode "stp")
  log: SimLogEntry[];
  steps: number;
}

// Runs a simulation to completion synchronously — no animation / requestAnimationFrame —
// and returns the result plus the hop-by-hop log. Reuses the same process handlers as
// the animated path; powers the console `run` command, window.routesim, and tests.
// Never refused: an animated run in flight is stopped first, with a note (beginRun)
// naming `purpose` — what needed the simulator, in the learner's words.
// `options.trace` keeps the run's frames (SimResult.trace / sim.trace) with their
// "Why?" data, so the console's `run` can be explained like an animated run.
// Off by default: scenario checks, traceroute probes and first-boot runs stay
// on the allocation-free path.
export function runSimulationHeadless(
  setup: PingSetup, originDeviceId: string, targetIp: string, mode: SimMode = "ping", targetPort: number | null = null, purpose?: string,
  options?: { trace?: boolean }
): SimResult {
  beginRun(setup, originDeviceId, targetIp, mode, targetPort, true, purpose);
  const sim = state.simulation;
  if (options?.trace) { sim.trace = []; sim.run = runRecord(); }
  if (options?.trace && !sim.clock) {
    const run = sim.run!, trace = sim.trace!;
    // The origin's own first frames reach the first hop with no transit (a
    // headless run drains events directly): give each a row, so every chain
    // has a beginning — the same reason the animated first leg carries.
    for (const ev of setup.events) {
      if (!ev.linkId || !ev.fromDeviceId || ev.fromDeviceId === ev.deviceId) continue;
      const src = getDevice(ev.fromDeviceId);
      trace.push({
        no: trace.length + 1, step: 0, frame: ev.frame, fromDeviceId: ev.fromDeviceId, toDeviceId: ev.deviceId, linkId: ev.linkId, run,
        ...(src ? { why: openingReasons(setup, src, ev.frame) } : {}),
      });
    }
  }
  // sim.capture is deliberately left alone: headless runs don't capture, and
  // a scenario check (or first-boot chatter) must not wipe the packet list.
  // A run with a clock starts on the wire, headless or not: that first crossing takes time too.
  if (sim.clock) seedFirstLeg(setup);
  else sim.events = setup.events;
  try {
    return drainHeadless(mode);
  } finally {
    // A run that threw mid-drain must still end: a stale "running" headless run
    // would make beginRun refuse every later animated run and lock the origin
    // terminal, with no transport pill on screen to stop it from.
    if ((sim.status as string) !== "done") {
      sim.status = "done";
      sim.events = [];
      sim.transits = [];
      sim.pendingArp = {};
      sim.clock = null;
      endStpRun();
    }
    sim.headless = false;   // the flag belongs to the run, not to whatever comes after it
  }
}

function drainHeadless(mode: SimMode): SimResult {
  const sim = state.simulation;
  // Drain the event queue, completing each batch of transits instantly. processNextStep
  // recurses internally while status === "running" and events have no transits, and calls
  // finishSimulation() once fully drained. A broadcast storm can't spin this forever:
  // processNextStep's loop detection (and its STORM_BACKSTOP_STEPS backstop) finishes
  // the run — the same checks, at the same step, as the animated path.
  processNextStep();
  while (sim.clock && sim.status === "running") processNextStep();
  while (sim.transits.length > 0 && sim.status === "running") {
    for (const t of sim.transits) t.progress = 1;
    deliverCompletedTransits();
    processNextStep();
  }
  // `sim.status` is mutated inside processNextStep/finishSimulation; the cast
  // stops TS from over-narrowing it to the literal assigned above.
  if ((sim.status as string) !== "done") finishSimulation();

  return {
    success: runSucceeded(mode),
    refused: sim.tcpRefused || portRefused(sim),
    ttl: sim.pingTtl,
    responderIp: sim.pingResponderIp,
    responderId: sim.responderId,
    refusedBy: sim.refusedBy,
    nat: sim.natEvents,
    timeExceeded: sim.pingTimeExceeded,
    unreachableFrom: sim.pingUnreachableFrom,
    resolvedIp: sim.dnsResolvedIp,
    httpStatus: sim.httpStatus,
    assignedIp: sim.dhcpAssignedIp,
    assignedGateway: sim.dhcpAssignedGateway,
    storm: sim.stormDetected,
    diagnosis: sim.diagnosis,
    ...(sim.tcp.outcome ? { tcp: sim.tcp.outcome } : {}),
    ...(sim.stpOutcome ? { stp: sim.stpOutcome } : {}),
    log: sim.log,
    steps: sim.stepIndex,
    ...(sim.trace ? { trace: sim.trace } : {}),
  };
}

// ─── First boot (link-up / power-on autoconf) ────────────────────────────────

// Network boot. Adding/cabling a host no longer auto-configures it — it stays
// "unassigned" until the user starts the simulation. Then every unconfigured,
// cabled, powered-on host boots in turn with an *animated* DHCP exchange
// (Discover → Offer → Request → ACK on the canvas), self-assigning APIPA
// 169.254.x.y/16 only after the simulated DHCP times out — just like a real
// machine on carrier detect, but visible. Wired to the Play button (when idle).
let bootQueue: string[] = [];
// A network-boot run (Play auto-DHCP for unconfigured hosts) is chained chatter,
// not a user experiment — `pendingBootRun` is armed by bootNextHost just before
// its startSimulation and latched into `bootRunActive` by beginRun for the run's
// lifetime. It keeps the run's capture out of the multi-run compare archive,
// skips the per-run undo point, and marks the run as one a user's run preempts.
let pendingBootRun = false;
let bootRunActive = false;
// One Play press is ONE undo point, taken lazily by bootNextHost the first time
// it actually changes something (a boot run or an APIPA assignment) — so a press
// that boots nothing leaves the undo/redo stacks alone.
let bootUndoPending = false;
// The queue was started by `dhcp` on a set of hosts (startDhcpFor): run DHCP
// for each even with Auto-DHCP off. Set whenever the queue is filled.
let bootForceDhcp = false;

function hostNeedsBoot(device: Device | undefined): boolean {
  return !!device && isBootable(device.type)
    && !device.poweredOff && !device.config?.ipv4Address
    && state.links.some(l => isPhysicalLink(l) && !l.shutdown && (l.from === device.id || l.to === device.id));
}

export function unconfiguredBootableHosts(): Device[] {
  return state.devices.filter(hostNeedsBoot);
}

// Kick off the boot of every unconfigured cabled host. Returns false (nothing to
// do) if none qualify, both auto-DHCP and APIPA are off, or a run is already in
// flight — setting an explanatory status hint in each case. The two toggles are
// independent: auto-DHCP on → animated DHCP (APIPA on failure if enabled);
// auto-DHCP off but APIPA on → the host self-assigns link-local directly.
// Autonomous Red Team: when Play is pressed and there's nothing to boot, launch
// the first ready attacker's enabled attacks. Returns whether one launched.

// Ask for a DHCP lease on each of `hosts` in turn — the `dhcp` command for a
// set of hosts (a workstation group), animated one exchange after another like
// a network boot, but run whatever the Auto-DHCP switch says, as the manual
// `dhcp` command always is. Hosts that already have an address, are powered
// off or have no cable are left alone. Returns how many were queued.
export function startDhcpFor(hosts: readonly Device[]): number {
  const queued = hosts.filter(hostNeedsBoot);
  if (!queued.length) return 0;
  bootQueue = queued.map(host => host.id);
  bootForceDhcp = true;
  bootUndoPending = true;
  bootNextHost();
  return queued.length;
}

export function startNetworkBoot(): boolean {
  const sim = state.simulation;
  if (sim.status === "running" || sim.status === "paused") return false;
  bootForceDhcp = false;
  if (!state.options.autoDhcp && !state.options.apipaFallback) {
    dom.modeLabel.textContent = "Auto-DHCP and APIPA fallback are both off — hosts won't self-configure (set a static IP, or run dhcp).";
    return false;
  }
  bootQueue = unconfiguredBootableHosts().map(d => d.id);
  if (!bootQueue.length) {
    dom.modeLabel.textContent = "Nothing to boot — every host already has an address.";
    return false;
  }
  // ONE undo point for the whole Play press: the boot runs below skip their own
  // (beginRun), and the direct-APIPA path never had one.
  bootUndoPending = true;
  // The direct-APIPA path starts no run, so nothing else reseeds for it: without
  // this the addresses depended on whatever the last run left in the stream, and
  // a pinned seed reproduced nothing. (A DHCP boot reseeds in its builder.)
  if (!state.options.autoDhcp) seedSimRng();
  return bootNextHost();
}

// Boot the next queued host. With auto-DHCP on, run its animated DHCP exchange
// (finishSimulation chains to the next one). With auto-DHCP off but APIPA on, no
// DHCP frames are sent — each host self-assigns a link-local address instantly,
// so the whole queue drains in this single call.
function bootNextHost(): boolean {
  let apipaCount = 0;
  while (bootQueue.length) {
    const device = getDevice(bootQueue.shift()!);
    if (!hostNeedsBoot(device)) continue; // skip any already addressed by a prior boot
    if (state.options.autoDhcp || bootForceDhcp) {
      const setup = buildDhcpEvents(device!);
      if (typeof setup === "string") continue;
      dom.modeLabel.textContent = `Booting ${device!.name} via DHCP...`;
      takeBootUndo();
      pendingBootRun = true; // a boot run — keep its capture out of the compare archive
      startSimulation(setup, device!.id, "", "dhcp");
      return true;
    }
    // Auto-DHCP off, APIPA on (the only way we reach here): self-assign directly.
    takeBootUndo();
    assignApipa(device!);
    apipaCount++;
  }
  if (apipaCount) {
    dom.modeLabel.textContent = `Auto-DHCP off — ${apipaCount} host${apipaCount > 1 ? "s" : ""} self-assigned a link-local (APIPA) address.`;
    sync().render();
    sync().syncPanel();
  }
  bootUndoPending = false;   // the queue drained — a press that changed nothing took no undo point
  settleRunUndo();           // …and the direct-APIPA path has no run to end it
  return false;
}

function takeBootUndo(): void {
  if (!bootUndoPending) return;
  bootUndoPending = false;
  pushRunUndo();
}

export interface TracerouteHop { ttl: number; ip: string | null; reached: boolean }
// `storm`: a probe hit the broadcast-storm cap — the trace stops there, since
// every later probe would drown in the same loop (and print 30 lines of `*`).
// `diagnosis`: when the destination was not reached, the last probe's
// post-mortem (an ARP nobody answered past the last hop, say). It plays the
// part of real traceroute's `!H`: why the trail goes silent, not just that it does.
// `hint`: the likely cause behind that (hints.ts), probed from the last probe's run.
export interface TracerouteResult { targetIp: string; hops: TracerouteHop[]; reached: boolean; storm?: boolean; diagnosis?: string[]; hint?: string | null }

// Runs traceroute headlessly: sends probes with increasing TTL and records who
// answered each round — a router's ICMP Time-Exceeded (intermediate hop) or the
// destination's Echo Reply (final hop). Reuses runSimulationHeadless per probe.
export function runTraceroute(source: Device, targetText: string, maxHops = 30): TracerouteResult | string {
  const purpose = `a traceroute from ${source.name}`;   // names it if it stops an animated run
  // Honour Instant DNS like ping/connect do (review R16): with it off, a device
  // NAME must resolve through a real DNS query (below), not shortcut to the
  // device's IP — otherwise `ping PC-B` says "cannot resolve" while
  // `traceroute PC-B` quietly succeeds. A bare IP never needs resolving.
  // The rule itself is resolveTarget's — one rule for every flow and for the hints.
  const how = resolveTarget(source, targetText);
  let targetIp = "ip" in how ? how.ip : targetText.trim();   // an unaddressed device keeps its name: the ping builder refuses it by name
  if (how.via === "dns" || how.via === "none") {
    // A real hostname: resolve it headlessly via the configured nameserver
    // (real DNS frames), then trace the answer.
    const lookup = buildResolveEvents(source, targetIp, null, null);
    if (typeof lookup === "string") return `traceroute: unknown host ${targetIp}`;
    const res = runSimulationHeadless(lookup, source.id, targetIp, "dns", null, purpose);
    if (!res.resolvedIp) return `traceroute: unknown host ${targetIp}`;
    targetIp = res.resolvedIp;
  }
  // Warm ARP along the path first: a router's Time-Exceeded can't be delivered
  // on a cold ARP cache within a single headless probe, which would show false
  // "* no response" hops. A real router always answers TTL-exceeded, and
  // traceroute populating ARP as a side effect is itself realistic.
  // Probes target the resolved IP directly (per-probe TTLs must apply to the
  // ICMP leg, not a DNS round-trip).
  const warm = buildPingEvents(source, targetIp);
  const hops: TracerouteHop[] = [];
  if (typeof warm !== "string" && runSimulationHeadless(warm, source.id, targetIp, "ping", null, purpose).storm) {
    return { targetIp, hops, reached: false, storm: true };
  }

  let reached = false;
  let diagnosis: string[] = [];
  let last: SimResult | null = null;
  for (let ttl = 1; ttl <= maxHops; ttl++) {
    const setup = buildPingEvents(source, targetIp, { ttl });
    if (typeof setup === "string") return setup; // validation error (e.g. cannot resolve / no gateway)
    const res = runSimulationHeadless(setup, source.id, targetIp, "ping", null, purpose);
    if (res.storm) return { targetIp, hops, reached: false, storm: true };
    if (res.success) {
      hops.push({ ttl, ip: res.responderIp || targetIp, reached: true });
      reached = true;
      break;
    }
    hops.push({ ttl, ip: res.responderIp || null, reached: false });
    diagnosis = res.diagnosis;
    last = res;
  }
  if (reached) return { targetIp, hops, reached };
  // A short trace (maxHops below a real path's reach) that ends on a
  // Time-Exceeded simply ran out of hops: that is no routing loop.
  const ranOutOfHops = !!last?.timeExceeded && maxHops < 30;
  return { targetIp, hops, reached, diagnosis, hint: last && !ranOutOfHops ? runHint(source, targetIp, "ping", null, last) : null };
}

// ─── Animation loop ──────────────────────────────────────────────────────────

let animFrameId: number | null = null;

// Broadcast-storm backstop, shared by both paths: a run still putting frames on
// the wire after this many steps is stopped and reported as a storm. Storms are
// normally caught far sooner, by evidence (loopedBack: a frame coming back round
// a switching loop); this only bounds a loop that evidence somehow misses. It
// counts steps that sent frames — not every event, so the hosts that ignore a
// flooded broadcast don't count, and a large loop-free run never comes near it.
const STORM_BACKSTOP_STEPS = 10000;

function startAnimationLoop(): void {
  if (animFrameId != null) return;
  animFrameId = requestAnimationFrame(animationTick);
}

function stopAnimationLoop(): void {
  if (animFrameId != null) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
}

// A frame the user has chosen to resolve silently (ARP/DHCP/DNS settings): the
// engine still processes it, but it is delivered instantly and neither drawn nor
// added to the packet list, so the higher-layer flow stays uncluttered.
export function isSilentFrame(frame: EthernetFrame): boolean {
  const opt = state.options;
  const payload = frame.payload;
  if (payload.type === "arp") return opt.silentArp;
  if (payload.type === "dot11") return opt.silentWifi;
  if (payload.type === "bpdu") return opt.silentStp;
  if (payload.type === "ipv4") {
    const inner = applicationOf(payload as Ipv4Payload);
    if (inner.type === "dhcp") return opt.silentDhcp;
    if (inner.type === "dns") return opt.silentDns;
    if (inner.type === "ospf") return opt.silentOspf;
    if (inner.type === "rip") return opt.silentRip;
  }
  return false;
}

export function animationTick(now: number): void {
  const sim = state.simulation;

  // Only a running simulation advances. While paused the whole visible state is
  // frozen: no progress, no delivery, no capture (review R10). A step (stepOnce)
  // advances the run by its own synchronous path, not through this loop.
  if (sim.status !== "running") {
    animFrameId = null;
    return;
  }

  if (sim.stpRun) {
    tickStp(sim.stpRun, now);
    sync().render();
    animFrameId = runActive() && sim.status === "running" ? requestAnimationFrame(animationTick) : null;
    return;
  }

  if (waitingForTyping()) {
    // Nothing moves, so nothing is drawn; but a device may be switched off meanwhile.
    if (dropWhatIsLost()) { processNextStep(); sync().syncSimLog(); }
    animFrameId = (sim.status as string) === "running" ? requestAnimationFrame(animationTick) : null;
    return;
  }

  if (sim.clock) {
    tickTimed(sim.clock, now);
    sync().render();
    animFrameId = sim.status === "running" ? requestAnimationFrame(animationTick) : null;
    return;
  }

  // Update transit progress (per-link latency stretches a dot's crossing time).
  // Silent frames jump straight to delivered — no visible crossing.
  for (const t of sim.transits) {
    t.progress = t.silent ? 1 : Math.min(1, (now - t.startTime) / (sim.speed * (t.latencyFactor ?? 1)));
  }

  sync().render();

  // Check if all transits completed
  if (sim.transits.length > 0 && sim.transits.every(t => t.progress >= 1)) {
    deliverCompletedTransits();
    if (sim.autoPlay) {
      processNextStep();
    }
  } else if (sim.transits.length === 0 && sim.events.length > 0 && sim.autoPlay) {
    // No transits in flight but events queued (from a step that produced no outgoing)
    processNextStep();
  }

  // Keep looping while the run is still active. processNextStep may have ended
  // it (finishSimulation sets "done" and stops the loop); re-check status.
  if (sim.status === "running") {
    animFrameId = requestAnimationFrame(animationTick);
  } else {
    animFrameId = null;
  }
}

// One animation frame of a run with a clock. Frames cross at the speed that
// takes a 10 ms link one Speed setting; whatever lands or expires on the way
// happens at its own time. When nothing is on a wire there is only a timer to
// wait for: the clock skips to it, and rests there a moment so that it is seen.
function tickTimed(clock: RunClock, now: number): void {
  const sim = state.simulation;
  const elapsed = clock.elapsed(now, sim.speed);
  if (clock.hold > 0) { clock.hold -= elapsed; return; }
  if (!sim.autoPlay) return;
  const visible = () => sim.transits.some(t => !t.silent);
  const live = () => sim.status === "running" && sim.clock === clock;
  if (!visible()) {
    // Frames resolved silently land at once, as in every other run.
    const waited = !sim.transits.length;
    while (live() && !visible() && sim.transits.length) processNextStep();
    if (waited && live()) { processNextStep(); if (live()) clock.hold = sim.speed / 2; }
    clock.shown = clock.now;
  } else {
    clock.run(elapsed, sim.speed, sim.transits);
    while (live() && sim.transits.length && (clock.queue.nextTime() ?? Infinity) <= clock.shown) processNextStep();
  }
  clock.place(sim.transits);
}

// The next thing due: a frame that lands, or a timer that still means anything.
function takeDue(clock: RunClock): Due | null {
  const sim = state.simulation;
  for (let next = clock.queue.take(); next; next = clock.queue.take()) {
    const due = next.item;
    if (due.kind === "timer" && !timerIsLive(due)) continue;
    clock.last = clock.now;
    if (due.kind === "lands") {
      sim.transits = sim.transits.filter(t => t !== due.transit);
      recordDelivery(due.transit);
    }
    return due;
  }
  return null;
}

// ─── The spanning-tree run ───────────────────────────────────────────────────

// Unlike every other run, this one has a clock (stp-run.ts): BPDUs cross links
// in milliseconds, hellos go out every 2 s and a port waits 30 s to open. The
// run holds its own queue; the engine decides only when to let it move.

// One step: up to the next thing that tells some bridge something. The time in
// between, and hellos that only repeat what is known, are passed over.
function stepStp(run: StpRun): void {
  const sim = state.simulation;
  do {
    while (!run.outcome && !run.advance()) { /* nothing new yet */ }
  } while (sim.headless && !run.outcome);
  if (run.outcome) { finishSimulation(); return; }
  run.clock = run.net.now;
  run.moveTransits();
  publishRun(run);
  stepViewsDirty = true;
}

// One animation frame. While BPDUs are crossing, the shown clock runs, at the
// speed that takes a 10 ms link one Speed setting to cross, and never longer
// than that from one event to the next (a 500 ms link would take a minute).
// With nothing to watch it skips to the next thing that matters, and rests
// there a moment so that it can be seen.
function tickStp(run: StpRun, now: number): void {
  const sim = state.simulation;
  const elapsed = run.wall == null ? 0 : Math.min(now - run.wall, sim.speed);
  run.wall = now;
  if (run.hold > 0) { run.hold -= elapsed; return; }
  if (!sim.transits.length) {
    if (!sim.autoPlay) return;
    processNextStep();
    if (sim.stpRun === run && !sim.transits.length && !state.options.silentStp) run.hold = sim.speed / 2;
    return;
  }
  const next = () => run.net.nextTime() ?? run.clock;
  if (run.segment.to !== next()) run.segment = { from: run.clock, to: next() };
  run.clock += elapsed * Math.max(10, run.segment.to - run.segment.from) / sim.speed;
  let news = false;
  while (!run.outcome && sim.transits.length && next() <= run.clock) news = run.advance() || news;
  if (run.outcome) { finishSimulation(); return; }
  run.moveTransits();
  if (news) { publishRun(run); sync().syncSimLog(); }
}

// The run is over, however it ended: its bridges are no longer the live ones,
// and the network goes back to the tree it settles on by itself.
function endStpRun(): void {
  if (!state.simulation.stpRun) return;
  state.simulation.stpRun = null;
  networkEdited();
}

// ─── Event processing ────────────────────────────────────────────────────────

// File a frame that has crossed its link: a row in the packet list (returned,
// when one is kept) and the link's own history.
function recordDelivery(t: ActiveTransit): CaptureEntry | null {
  const sim = state.simulation;
  // Packet list: one capture entry per wire traversal (animated runs only —
  // headless probes like traceroute/scenario checks stay invisible). Silent
  // frames (ARP/DHCP/DNS, per the settings) are delivered but never listed.
  // …and a TRACED headless run keeps the same rows in sim.trace, so the
  // console's `run` can be explained too.
  let row: CaptureEntry | null = null;
  const rows = sim.headless ? sim.trace : (t.silent ? null : sim.capture);
  if (rows) {
    const wireLink = linkById(t.linkId);
    // A frame crossing a MACsec-secured link is protected on the wire — shown
    // encrypted in the packet list (the engine still processes the real inner
    // frame at the far end, where MACsec would have decrypted it).
    const macsec = !!wireLink && !isControlFrame(t.frame) && macsecState(wireLink) === "secured";
    // A strictly increasing capture number — derived from the last entry, not
    // the array length, so it stays unique after the 1000-entry cap shifts
    // older rows out (the packet list keys row clicks + selection on it).
    const lastNo = rows.length ? rows[rows.length - 1].no : 0;
    rows.push(row = {
      no: lastNo + 1,
      step: sim.stepIndex,
      frame: t.frame,
      fromDeviceId: t.fromDeviceId,
      toDeviceId: t.toDeviceId,
      linkId: t.linkId,
      ...(sim.run ? { run: sim.run } : {}),
      ...(macsec ? { macsec: true } : {}),
      ...(t.why?.length ? { why: t.why } : {}),
      ...(t.cause != null ? { cause: t.cause } : {}),
    });
    if (rows.length > 1000) rows.shift();
  }
  // Record frame on link
  const link = linkById(t.linkId);
  if (link) {
    if (!link.frameHistory) link.frameHistory = [];
    link.frameHistory.push({
      step: sim.stepIndex,
      frame: t.frame,
      fromDeviceId: t.fromDeviceId,
      toDeviceId: t.toDeviceId,
      timestamp: Date.now()
    });
    if (link.frameHistory.length > 200) link.frameHistory.splice(0, link.frameHistory.length - 200);
  }
  return row;
}

function deliverCompletedTransits(): void {
  const sim = state.simulation;
  const completed = sim.transits.filter(t => t.progress >= 1);
  sim.transits = sim.transits.filter(t => t.progress < 1);
  for (const t of completed) {
    recordDelivery(t);
    sim.events.push({
      type: "frame_arrive",
      frame: t.frame,
      deviceId: t.toDeviceId,
      fromDeviceId: t.fromDeviceId,
      linkId: t.linkId
    });
  }
}

// The "Why?" data (explain.ts). What `device` logged while handling `frame` is
// both the OUTCOME of that frame (filed on its capture row) and the WHY of each
// frame it sent in response (carried on the transit, then onto that frame's own
// row when it lands) — and the handled frame's row number is their CAUSE, which
// is what lets the view walk the chain back. Animated runs, and a headless run
// that asked for a trace; an ordinary headless run keeps no rows, and this
// stays off its hot path.
function tagExplanation(device: Device, frame: EthernetFrame | undefined, logMark: number, sent: ActiveTransit[]): void {
  const sim = state.simulation;
  const lines = sim.log.slice(logMark).map(entry => ({ device: entry.deviceName, kind: entry.kind, text: entry.action }));
  // The row this frame arrived on: the newest capture of this very frame object
  // into this device (a silent frame has no row — the chain stops there).
  const rows = sim.headless ? sim.trace! : sim.capture;
  let arrival: CaptureEntry | undefined;
  for (let i = frame ? rows.length - 1 : -1; i >= 0; i--) {
    const entry = rows[i];
    if (entry.frame === frame && entry.toDeviceId === device.id) { arrival = entry; break; }
  }
  if (arrival) arrival.outcome = lines;
  for (const transit of sent) {
    transit.why = lines;
    if (arrival) transit.cause = arrival.no;
  }
}

// One step of the run — and, in autoplay, every further step that follows at
// once: a device that takes a frame in and sends nothing out leaves no transit
// to wait for, so settleStep processes the next event immediately. A broadcast
// reaching a LAN of N hosts is N such steps in one animation tick, and each
// used to rebuild the packet list and redraw the canvas — up to 61 times in a
// single tick on a 120-host LAN, for views nobody sees between them (review
// R110). The steps now only mark the views dirty; the outermost call redraws
// once, after the last of them.
let stepDepth = 0;
let stepViewsDirty = false;

const processNextStep = (): void => inOneStep(runNextStep);

function inOneStep(body: () => void): void {
  stepDepth++;
  try {
    body();
  } finally {
    if (--stepDepth === 0 && stepViewsDirty) {
      stepViewsDirty = false;
      sync().syncSimLog();
      if (state.inspectedFrame) sync().syncPanel();   // what became of it, and the two ends of its connection, have moved on
      sync().render();
    }
  }
}

function runNextStep(): void {
  const sim = state.simulation;
  // An edit made since the last step is a step of history of its own: what the
  // run changes from here is undone separately (splitRunUndo, state.ts).
  if (!sim.headless) splitRunUndo();
  if (sim.stpRun) { stepStp(sim.stpRun); return; }
  if (sim.clock) {
    dropWhatIsLost();
    if (waitingForTyping()) { settleStep(); return; }   // (the timers still queued are out of date)
    const due = takeDue(sim.clock);
    if (due?.kind === "timer") {
      sim.stepIndex++;
      const device = getDevice(due.device)!;   // its connections went with it, if it is gone (dropLostConnections)
      const logMark = sim.log.length;
      sendOut(device, tcpTimerExpired(device, due.connection), logMark);
      return;
    }
    if (due) {
      const t = due.transit;
      sim.events.push({ type: "frame_arrive", frame: t.frame, deviceId: t.toDeviceId, fromDeviceId: t.fromDeviceId, linkId: t.linkId });
    }
  }
  if (sim.events.length === 0) {
    // No more events — simulation complete
    finishSimulation();
    return;
  }

  const event = sim.events.shift()!;
  sim.stepIndex++;

  const device = getDevice(event.deviceId);
  if (!device) {
    // The target was deleted mid-run. Drop the frame but still settle: if this
    // was the last queued work the run must finish, not sit on "running" with
    // live controls over a canvas the frame can no longer reach.
    const sender = event.fromDeviceId ? getDevice(event.fromDeviceId) : null;
    if (sender) logStep(sender, "sim-drop", `Frame for a device that no longer exists — dropped`);
    settleStep();
    return;
  }

  // A powered-off device processes nothing. One guard here, before dispatch,
  // so the drop is explained (the processors' own poweredOff early-outs stay as
  // defence for direct callers, but no longer swallow a run's frames silently).
  const logMark = sim.log.length;       // everything logged from here is about this frame
  let outgoing: OutgoingFrame[];
  if (device.poweredOff) {
    logStep(device, "sim-drop", `${device.name} is powered off — ${frameLabel(event.frame)} dropped`);
    noteArpDrop(event.frame, device, `${device.name} is powered off`);
    outgoing = [];
  } else {
    outgoing = PROCESSORS[device.type]?.(device, event.frame, event.fromDeviceId) ?? [];
  }

  sendOut(device, outgoing, logMark, event.frame);
}

// The rest of a step: put what the device sends on its wires, file why it sent
// it, and see whether the run goes on. `received` is the frame it was handling;
// there is none when a timer set it off.
function sendOut(device: Device, outgoing: OutgoingFrame[], logMark: number, received?: EthernetFrame): void {
  const sim = state.simulation;
  const sent: ActiveTransit[] = [];
  for (const out of outgoing) {
    const link = findLinkBetween(device.id, out.toDeviceId);
    if (!link) continue;
    if (link.shutdown) {
      // Administratively down — the cable's there but it carries no traffic,
      // control frames included (so this precedes admitOnLink's data gate).
      const reason = linkDataBlockReason(link)!;
      logStep(device, "sim-drop", `${reason} — ${frameLabel(out.frame)} dropped`);
      noteArpDrop(out.frame, getDevice(out.toDeviceId), reason);
      continue;
    }
    // A link that hasn't authenticated (a wrong-password WiFi association, or an
    // 802.1X port still unauthorized), or a spanning-tree alternate port, passes
    // only control frames (dot11 / dot1x / BPDU) — never data. BPDUs in
    // particular must cross a blocked port so the tree stays converged.
    if (!admitOnLink(device, link, out.frame)) continue;
    if (loopedBack(device, link, out)) {
      sim.stormDetected = true;
      break;
    }
    // `prevFrame` is the frame this device received, so the callout can flash
    // the fields it rewrote on the way out (MACs at every hop, src IP/port at
    // NAT) — issue #2. The first leg has none (nothing was rewritten yet).
    sent.push(launch(link, { frame: out.frame, linkId: link.id, fromDeviceId: device.id, toDeviceId: out.toDeviceId, prevFrame: received }));
  }
  if (!sim.headless || sim.trace) tagExplanation(device, received, logMark, sent);

  // A broadcast storm ends the run on both paths at this same step: a frame
  // came back round a loop (above), or — the backstop — frames are still being
  // sent after STORM_BACKSTOP_STEPS steps.
  if (!sim.stormDetected && sim.transits.length > 0 && ++sim.wireSteps > STORM_BACKSTOP_STEPS) {
    logStep(device, "sim-drop", `Frames still circulating after ${STORM_BACKSTOP_STEPS} forwarding steps — stopping the run as a broadcast storm`);
    sim.stormDetected = true;
  }
  if (sim.stormDetected) {
    finishSimulation();
    return;
  }

  // Headless runs never touch the DOM — skip per-step rendering (faster, and it
  // keeps probes like traceroute from flashing the canvas / sim-log panel).
  if (!sim.headless) stepViewsDirty = true;   // drawn once, by the outermost processNextStep

  settleStep();
}

// A frame's lineage: the id it was created with. Forwarding copies a frame
// under a suffixed id (`-<port>` per flood copy, `-routed`, `-fw0`, `-span`…),
// so every copy of it descends from that root.
function frameLineage(id: string): string {
  if (!id.startsWith("frame-")) return id;
  const cut = id.indexOf("-", 6);
  return cut < 0 ? id : id.slice(0, cut);
}

// Broadcast-storm evidence: the same frame lineage crossing the same wire in
// the same direction a second time. In a loop-free network each lineage crosses
// each wire at most once per direction (a switch never floods back out the port
// a frame came in on), however many hosts a broadcast reaches. An L2 loop brings
// a copy back round unchanged, and with no TTL at layer 2 it will circulate —
// and multiply — forever. The IPv4 TTL is part of the key, so an IP routing loop
// (each lap one hop older, ended by TTL expiry) is never mistaken for one.
// Called for every frame put on a wire by both paths, so the animated and
// headless runs reach the same verdict at the same step. A host never forwards
// (whatever it sends is a new frame, a lineage of its own), so it is skipped.
function loopedBack(device: Device, link: Link, out: OutgoingFrame): boolean {
  if (isHost(device.type)) return false;
  const trace = state.simulation.loopTrace;
  const frame = out.frame;
  const ttl = frame.payload.type === "ipv4" ? (frame.payload as Ipv4Payload).ttl : "";
  const key = `${frameLineage(frame.id)}|${link.id}|${device.id}|${ttl}`;
  if (!trace.has(key)) {
    trace.add(key);
    return false;
  }
  const peer = getDevice(out.toDeviceId);
  logStep(device, "sim-drop", `${frameLabel(frame)} came back round to cross ${linkName(link)} (${device.name} → ${peer?.name ?? "?"}) again — a switching loop: nothing blocks the redundant link, so its copies will circulate forever`);
  return true;
}

// A routing-protocol exchange runs in ROUNDS: every frame that arrived together
// is handled before the next batch of frames leaves, so routers on different
// links talk at the same time — as real ones do — rather than queueing behind
// one another. (A ping is one conversation and stays strictly one event at a
// time.) Both paths go through settleStep, so animated and headless runs take
// the same rounds in the same order.
function runsInRounds(mode: SimMode): boolean {
  return mode === "ospf" || mode === "rip";
}

// After a step: with no transits but events left, process the next event now
// (a device ignored a frame with no outgoing); with nothing at all left, the
// run is done. Shared by the normal path and the deleted-device drop above.
function settleStep(): void {
  const sim = state.simulation;
  if (sim.clock) {   // over when nothing is on a wire and nobody is waiting for an answer
    if (sim.transits.length === 0 && !tcpWaiting(sim.tcp) && sim.status !== "done" && !goesOnTalking()) finishSimulation();
    return;
  }
  if (sim.events.length > 0 && sim.status === "running" && (sim.transits.length === 0 || runsInRounds(sim.mode))) {
    processNextStep();
    return;
  }
  if (sim.transits.length === 0 && sim.events.length === 0 && sim.status !== "done") {
    finishSimulation();
  }
}

// Whether a run whose wires have fallen quiet is a live one with somebody still
// to type. An ARP request that nobody has answered by now never will be: what
// waited behind it is lost, and its sender hears of it.
function goesOnTalking(): boolean {
  const sim = state.simulation;
  if (!sim.talks) return false;
  const unanswered = Object.entries(sim.pendingArp).filter(([, frames]) => frames.length)
    .flatMap(([key, frames]) => { const cut = key.lastIndexOf(":"), device = getDevice(key.slice(0, cut)); return device ? [{ key, ip: key.slice(cut + 1), device, frames }] : []; });
  for (const { device, frames } of unanswered) noAnswer(device, frames);
  if (!stillTalking() && !tcpWaiting(sim.tcp)) return false;   // over, and the post-mortem says why
  for (const { key, ip, device, frames } of unanswered) {
    logStep(device, "sim-drop", explainUnansweredArp(device, ip, frames));
    delete sim.pendingArp[key];                                // the next frame that way asks again
  }
  if (!tcpWaiting(sim.tcp)) {
    dom.modeLabel.textContent = "Nothing on the wire: the clock waits for somebody to type.";
    sync().syncTerminal();                                     // the shell in front says so too
  }
  return true;
}

// Frame processing per device type; a type absent here (e.g. lan) ignores frames.
const PROCESSORS: Partial<Record<DeviceType, (device: Device, frame: EthernetFrame, fromDeviceId: string | null) => OutgoingFrame[]>> = {
  computer: processAtComputer,
  laptop: processAtComputer,            // a laptop is a WiFi-only host
  server: processAtServer,
  switch: processAtSwitch,
  "access-point": processAtSwitch,      // an AP bridges like an unmanaged switch
  internet: processAtInternet,          // the internet cloud is an L3 transit — it routes between connected routers by destination
  router: processAtRouter,
  firewall: processAtFirewall,
  hub: processAtHub,
  ids: processAtIds,
  attacker: (device, frame, fromDeviceId) => processAttacker(device, frame, fromDeviceId, attackCtx),
  kali: (device, frame, fromDeviceId) => processAttacker(device, frame, fromDeviceId, attackCtx),  // a Kali PC tallies its own hand-run attacks
};

// Link-layer control frames bypass the data gate (they key the auth/STP state
// the gate reads). 802.1X EAPOL/EAP between supplicant and authenticator is such
// control, but the RADIUS leg (switch↔server) models RADIUS/UDP — real data, so
// it must face the gate (and a failed must-secure MACsec link) like any data (R94).
function isControlFrame(frame: EthernetFrame): boolean {
  const t = frame.payload.type;
  if (t === "dot11" || t === "bpdu") return true;
  if (t === "dot1x") return !(frame.payload as Dot1xPayload).subtype.startsWith("radius-");
  return false;
}

function admitOnLink(device: Device, link: Link, frame: EthernetFrame): boolean {
  const sim = state.simulation;
  const blocked = isControlFrame(frame) ? null : linkDataBlockReason(link);
  if (blocked) {
    logStep(device, "sim-drop", `${blocked} — ${frameLabel(frame)} dropped`);
    // A spanning-tree block never explains an unanswered ARP: the tree keeps
    // every bridge reachable, so the dropped copy was redundant by design.
    if (!link.stpBlocked) noteArpDrop(frame, linkPeer(device, link), blocked);
    return false;
  }
  const tcp = frame.payload.type === "ipv4" && frame.payload.payload.type === "tcp" ? frame.payload.payload : null;
  if (tcp && isToBeLost(sim.tcp, tcp.note)) {
    logStep(device, "sim-drop", `${linkName(link)} lost ${frameLabel(frame)}, as this run was asked to`);
    return false;
  }
  if (!sim.headless && Number(link.loss) > 0 && lossRandom() * 100 < Number(link.loss)) {
    logStep(device, "sim-drop", `${linkName(link)} dropped ${frameLabel(frame)} (${link.loss}% loss)`);
    noteArpDrop(frame, linkPeer(device, link), `${linkName(link)} lost it (${link.loss}% loss on that link — try the run again)`);
    return false;
  }
  if (sim.headless && Number(link.loss) > 0 && !(sim.lossNoted ||= new Set()).has(link.id)) {
    sim.lossNoted.add(link.id);
    logStep(device, "sim-learn", `${linkName(link)} carries ${link.loss}% loss — not applied in this headless run (checks stay deterministic; the animated run may drop frames here)`);
  }
  return true;
}

// Saved captures: each finished animated run is archived (a ring of 12) so a
// later run can be compared against it. The packet list that shows them is
// simlog-view.ts; the engine only keeps the data.

const CAPTURE_HISTORY_CAP = 12;

// The capture entries for a pane id ("live" = the running/most-recent run, else
// a saved capture). Used by the renderer and the ui.ts row-click resolver.
export function captureEntriesFor(capId: string): CaptureEntry[] {
  if (capId === "live") return state.simulation.capture;
  return state.savedCaptures.find(c => c.id === capId)?.entries || [];
}

// Derive a short label for a finished run from its outcome (mode + endpoints + ✓/✗).
function captureLabel(): string {
  const sim = state.simulation;
  const who = getDevice(sim.originDeviceId)?.name || "";
  const target = sim.dnsName || sim.pingTargetIp || "";
  const flow = target ? `${who}→${target}` : who;
  let verb: string, mark = "";
  switch (sim.mode) {
    case "dhcp": verb = "dhcp"; mark = sim.dhcpSuccess ? " ✓" : " ✗"; break;
    case "tcp": verb = `tcp:${sim.tcpTargetPort ?? "?"}`; mark = sim.tcpSuccess ? " ✓" : " ✗"; break;
    case "http": verb = "http"; mark = sim.httpSuccess ? " ✓" : " ✗"; break;
    case "stream": verb = `stream:${sim.tcpTargetPort ?? "?"}`; mark = runSucceeded("stream") ? " ✓" : " ✗"; break;
    case "live": verb = `nc${sim.tcp.plan.talk === "udp" ? " -u" : ""}:${sim.tcpTargetPort ?? "?"}`; mark = runSucceeded("live") ? " ✓" : " ✗"; break;
    case "udp": verb = `udp:${sim.udp?.dstPort ?? "?"}`; mark = sim.udp?.readBy ? " ✓" : " ✗"; break;
    case "dns": verb = "dns"; mark = sim.dnsResolvedIp ? " ✓" : " ✗"; break;
    case "associate": verb = "wifi"; mark = sim.wifiAssociated ? " ✓" : " ✗"; break;
    case "dot1x": verb = "802.1x"; mark = sim.dot1xAuthorized ? " ✓" : " ✗"; break;
    case "stp": verb = "stp"; break;
    case "ospf": verb = "ospf"; mark = ospfExchangeOutcome()?.ok ? " ✓" : " ✗"; break;
    case "rip": verb = "rip"; mark = ripExchangeOutcome()?.ok ? " ✓" : " ✗"; break;
    case "attack": verb = "scan"; break;
    default: verb = "ping"; mark = sim.pingSuccess ? " ✓" : " ✗"; break;
  }
  return `${verb} ${flow}${mark}`.trim();
}

// Archive the just-completed animated run so a later run can be compared against
// it. Monotonic index → stable, unique id (survives the ring-buffer cap).
function saveCurrentCapture(): void {
  const sim = state.simulation;
  if (sim.capture.length === 0) return;
  const idx = state.savedCaptures.length ? state.savedCaptures[state.savedCaptures.length - 1].index + 1 : 1;
  const id = `cap-${idx}`;
  state.savedCaptures.push({ id, index: idx, label: `#${idx} ${captureLabel()}`, mode: sim.mode, entries: sim.capture.slice() });
  while (state.savedCaptures.length > CAPTURE_HISTORY_CAP) state.savedCaptures.shift();
  state.dock.captureView = id; // show the run that just finished
  if (state.dock.compareBaseId && !state.savedCaptures.some(c => c.id === state.dock.compareBaseId)) {
    state.dock.compareBaseId = ""; // the baseline scrolled out of the buffer
  }
}

function findLinkBetween(a: string, b: string): Link | null {
  // Use the by-endpoint adjacency index instead of scanning every link. Frames
  // cross the real cable even when a collapsed LAN hides it, never a proxy link.
  return linksFor(a).find(link =>
    isPhysicalLink(link) && ((link.from === a && link.to === b) || (link.from === b && link.to === a))
  ) || null;
}

// Maps a link's latency (ms) to a transit-time multiplier for the animation.
// 10 ms is the "normal" LAN baseline (1×); the result is clamped so the dot
// stays watchable (a far/satellite link crawls but never stalls forever).
export function linkLatencyFactor(link: Pick<Link, "latency"> | null | undefined): number {
  const ms = Number(link?.latency);
  if (!(ms > 0)) return 1;
  return Math.min(20, Math.max(0.25, ms / 10));
}

// The one-line storm diagnosis: the sim-log entry, the headless SimResult's
// diagnosis, and what `run`/`traceroute` print when a probe storms.
export const STORM_DIAGNOSIS = "Broadcast storm — frames are circulating endlessly: an L2 loop with no spanning tree to break it (enable STP on the switches, or remove the redundant link)";

// Why an ARP for `ip` was dropped on the way this run, if a recorded drop
// explains it. A drop on the way INTO the device owning `ip` certainly
// mattered. Failing that, when some device does own `ip`, the ARP (or its
// reply) was lost somewhere on the path, so any recorded drop is the lead. When
// nothing owns `ip`, a dropped flooded copy is beside the point: the address
// itself is the problem. At most two distinct reasons are quoted.
function arpDropReason(ip: string): string | null {
  const notes = state.simulation.arpDrops[ip];
  if (!notes?.length) return null;
  let relevant = notes.filter(n => n.atOwner);
  if (!relevant.length && state.devices.some(d => ownsIp(d, ip))) relevant = notes;
  if (!relevant.length) return null;
  return [...new Set(relevant.map(n => n.reason))].slice(0, 2).join("; ");
}

// Why frames still queued behind an ARP at the end of a run were never sent:
// name who the ARP was meant for (a router's next hop, the host's own default
// gateway, or an on-subnet target). When the run recorded the ARP being
// dropped on the way (a data gate, a shut cable, a powered-off device, link
// loss), that reason is the answer. Otherwise nobody answered it, and the hint
// points at the classic causes, such as the gateway set to the wrong address.
function explainUnansweredArp(device: Device, ip: string, frames: EthernetFrame[]): string {
  const counts = new Map<string, number>();
  for (const f of frames) { const label = frameLabel(f); counts.set(label, (counts.get(label) ?? 0) + 1); }
  const queued = [...counts].map(([label, n]) => `${n} queued ${label}`).join(", ");
  const head = `ARP for ${ip} got no reply — ${queued} never sent`;
  const isRouter = device.type === "router";
  const isGateway = !isRouter && ip === device.config?.gatewayIpv4Address;
  const dropped = arpDropReason(ip);
  if (dropped) {
    const who = isRouter ? `next hop ${ip}` : isGateway ? `${ip} (this host's default gateway)` : ip;
    return `${head}: the ARP for ${who} was dropped on the way — ${dropped}`;
  }
  if (isRouter) return `${head}: next hop ${ip} did not answer — is it powered on, cabled, and addressed on that subnet?`;
  if (isGateway)
    return `${head}: ${ip} is this host's default gateway and no device answered for it — is the gateway address right, and is the router interface up on this subnet?`;
  return `${head}: no device on this subnet answered for ${ip} — is the address right, and is that host cabled and powered on?`;
}

// ARP cache entries that could have sunk this flow: an entry for one of its
// endpoints (the origin, its target, its gateway or nameserver), or a router's
// next hop toward either end, that maps the
// address to a MAC nothing presents on a cable any more — a changed NIC
// address, a router interface whose cable was moved (re-cabling the port gives
// it a new MAC), or a cache imported from another topology. A network card —
// a router interface, and a host's (review D08: hostNicDropsForeign) — takes up
// only frames sent to its own address, so a flow addressed there dies with no
// ARP left to explain it. Reported only on a failed run.
function staleArpEntries(origin: Device | undefined): { device: Device; reason: string }[] {
  if (!origin) return [];
  const sim = state.simulation;
  const cfg = origin.config;
  const roles = new Map<string, string>();
  const note = (ip: string | null | undefined, role: string) => { if (ip && !roles.has(ip)) roles.set(ip, role); };
  note(sim.pingTargetIp ?? sim.dnsResolvedIp, "the target");
  note(cfg?.gatewayIpv4Address, `${origin.name}'s default gateway`);
  note(cfg?.dnsServerIp, `${origin.name}'s nameserver`);
  note(cfg?.ipv4Address, origin.name);
  const live = new Set<string>();
  for (const d of state.devices) for (const mac of liveMacsOf(d)) live.add(mac);
  const ends = [sim.pingTargetIp ?? sim.dnsResolvedIp, cfg?.ipv4Address].filter((ip): ip is string => !!ip);
  const found: { device: Device; reason: string }[] = [];
  const check = (device: Device, table: ArpEntry[] | undefined, hops?: Map<string, string>) => {
    for (const entry of table ?? []) {
      const role = roles.get(entry.ipv4Address) ?? hops?.get(entry.ipv4Address);
      if (!role || !entry.macAddress) continue;
      const mac = normaliseMacAddress(entry.macAddress);
      if (live.has(mac)) continue;
      const owner = state.devices.find(d => macsOwnedBy(d).includes(mac));
      const whose = owner
        ? `which belongs to ${owner.name}${owner.type === "router" ? "'s interface" : ""} with no cable now`
        : "which no device on the network owns";
      const remedy = device.type === "router"
        ? "the simulator never ages ARP entries out, so flush the router's cache with `ip neigh flush all` (privileged mode) and retry"
        : "the simulator never ages ARP entries out, so flush the cache with `ip neigh flush all` and retry";
      found.push({ device, reason: `Stale ARP entry: ${entry.ipv4Address} (${role}) is cached at ${entry.macAddress}, ${whose} — a network card takes up only frames sent to its own address, so frames sent there are ignored; ${remedy}` });
    }
  };
  for (const d of state.devices) {
    check(d, d.config?.arpTable);
    if (!d.config?.interfaces?.length) continue;
    // A router's entry for its next hop toward either end of the flow.
    const hops = new Map<string, string>();
    if (d.type === "router") {
      for (const ip of ends) {
        const hop = routingLookup(d, ip)?.nextHopIp;
        if (hop && hop !== ip && !hops.has(hop)) hops.set(hop, `${d.name}'s next hop toward ${ip}`);
      }
    }
    for (const iface of d.config.interfaces) check(d, iface.arpTable, hops);
  }
  return found;
}

// The run's post-mortem, before finishSimulation discards its queues: explain
// what no single step could. A storm is the whole story (queued frames are its
// symptom); otherwise every pendingArp entry still holding frames is an ARP
// nobody answered. Each reason is logged on the device that waited, and
// returned — the origin's verbatim, others prefixed with their name — for the
// origin's terminal and SimResult.diagnosis. A sweep's many silent addresses
// collapse into one line per device. On a run that met its goal (a sweep that
// found hosts, a ping that got its reply) the unanswered ARPs are expected —
// the dead addresses a sweep probes — so they are logged as plain ARP notes and
// left out of the diagnosis, which explains failures. A storm is always reported.
function runPostMortem(succeeded: boolean): string[] {
  const sim = state.simulation;
  const origin = sim.originDeviceId ? getDevice(sim.originDeviceId) : undefined;
  if (sim.stormDetected) {
    if (origin) logStep(origin, "sim-drop", STORM_DIAGNOSIS);
    return [STORM_DIAGNOSIS];
  }
  const byDevice = new Map<string, { ip: string; frames: EthernetFrame[] }[]>();
  for (const key in sim.pendingArp) {
    const frames = sim.pendingArp[key];
    if (!frames?.length) continue;
    const cut = key.lastIndexOf(":");   // `${deviceId}:${ip}` — an IPv4 address has no colon
    const id = key.slice(0, cut);
    const list = byDevice.get(id) ?? [];
    list.push({ ip: key.slice(cut + 1), frames });
    byDevice.set(id, list);
  }
  const lines: string[] = [];
  // An 802.1X login's failure was decided — and logged — by one handler; carry
  // its reason into the result so a headless `run dot1x` can state it too.
  if (!succeeded && sim.dot1xFailure) lines.push(sim.dot1xFailure);
  if (!succeeded && sim.wifiFailure) lines.push(sim.wifiFailure);
  if (!succeeded && sim.originBlocked) lines.push(sim.originBlocked);
  if (!succeeded) {
    for (const { device, reason } of staleArpEntries(origin)) {
      logStep(device, "sim-drop", reason);
      lines.push(device.id === sim.originDeviceId ? reason : `${device.name}: ${reason}`);
    }
  }
  for (const [id, entries] of byDevice) {
    const device = getDevice(id);
    if (!device) continue;
    const reasons: string[] = [];
    if (entries.length > 3) {
      const gw = device.config?.gatewayIpv4Address;
      for (const e of entries) if (e.ip === gw) reasons.push(explainUnansweredArp(device, e.ip, e.frames));
      const rest = entries.filter(e => e.ip !== gw);
      const shown = rest.slice(0, 4).map(e => e.ip).join(", ") + (rest.length > 4 ? ", …" : "");
      const queued = rest.reduce((n, e) => n + e.frames.length, 0);
      reasons.push(`ARP got no reply from ${rest.length} addresses (${shown}) — ${queued} queued frames never sent: no device on this subnet answered for them`);
    } else {
      for (const e of entries) reasons.push(explainUnansweredArp(device, e.ip, e.frames));
    }
    for (const reason of reasons) {
      logStep(device, succeeded ? "sim-arp" : "sim-drop", reason);
      lines.push(id === sim.originDeviceId ? reason : `${device.name}: ${reason}`);
    }
  }
  return succeeded ? [] : lines;
}

// The flows a likely-cause hint knows how to probe (hints.ts).
const HINT_KINDS: Partial<Record<SimMode, FailedFlow["kind"]>> = { ping: "ping", tcp: "tcp", stream: "tcp", udp: "udp", http: "http", dns: "dns", dhcp: "dhcp" };

function finishSimulation(): void {
  const sim = state.simulation;

  // Results land in the session of the device that started the run — the
  // user may have switched tabs while the simulation animated.
  const originSession = sessionFor(sim.originDeviceId);
  const out = (kind: string, text: string) =>
    appendSessionLine(originSession ?? state.terminal, { kind, text });

  if (sim.stpRun) { sim.stpOutcome = sim.stpRun.outcome; endStpRun(); }
  // Explain the failure before the queues holding the evidence are cleared.
  const originArpUnanswered = Object.keys(sim.pendingArp).some(k => sim.pendingArp[k].length > 0 && k.startsWith(`${sim.originDeviceId}:`));
  const succeeded = runSucceeded(sim.mode);
  sim.diagnosis = runPostMortem(succeeded);
  if (sim.clock) {
    const outcome = sim.tcp.outcome = outcomeOf(sim.tcp, sim.clock.last);
    if (outcome && !succeeded && !sim.stormDetected) sim.diagnosis.push(...tcpProblems(outcome));
  }

  if (sim.stormDetected) {
    // A switching loop multiplied frames without bound: no spanning tree to
    // break it. Report it plainly (and on the status line) instead of the
    // mode's usual result — the run never really completed.
    if (!sim.headless) {
      out("error", "Broadcast storm: frames are looping endlessly — there's an L2 loop with no spanning tree to break it.\nEnable STP on the switches (it's on by default for managed switches), or remove the redundant link.");
      dom.modeLabel.textContent = "Broadcast storm detected — an L2 loop with no spanning tree.";
    }
  } else if (sim.mode === "stp") {
    const outcome = sim.stpOutcome;
    if (outcome) {
      sim.diagnosis.push(...outcome.problems);
      if (!sim.headless) {
        const lines = stpOutcomeLines(outcome);
        out(outcome.ok ? "" : "error", lines.join("\n"));
        dom.modeLabel.textContent = lines[0];
      }
    }
  } else if (sim.mode === "ospf") {
    // Where the exchange got to, against what the configuration converges to.
    // A shortfall is the diagnosis: the routes are computed, so nothing else
    // would say that the packets never made it.
    const outcome = ospfExchangeOutcome();
    if (outcome) {
      if (!outcome.ok) sim.diagnosis.push(...outcome.problems);
      if (!sim.headless) {
        const lines = ospfOutcomeLines(outcome);
        out(outcome.ok ? "" : "error", lines.join("\n"));
        dom.modeLabel.textContent = lines[0];
      }
    }
  } else if (sim.mode === "rip") {
    // The same check for a RIP exchange: the tables the messages built,
    // against the ones the configuration converges to.
    const outcome = ripExchangeOutcome();
    if (outcome) {
      if (!outcome.ok) sim.diagnosis.push(...outcome.problems);
      if (!sim.headless) {
        const lines = ripOutcomeLines(outcome);
        out(outcome.ok ? "" : "error", lines.join("\n"));
        dom.modeLabel.textContent = lines[0];
      }
    }
  } else if (sim.mode === "attack") {
    // The nmap-style report of what the Red Team run found (built in
    // src/security/offensive); write it to the session and stash it on the
    // attacker for the inspector.
    const lines = buildAttackReport(sim);
    const origin = getDevice(sim.originDeviceId);
    if (origin?.config) (origin.config).attackLog = lines;
    if (!sim.headless) out("", lines.join("\n"));
  } else if (sim.mode === "dhcp") {
    if (sim.dhcpSuccess) {
      if (!sim.headless) out("", `DHCP configured:\n  IP address: ${sim.dhcpAssignedIp}\n  Default gateway: ${sim.dhcpAssignedGateway}`);
    } else if (state.options.apipaFallback && sim.headless) {
      // A headless run observes; it does not re-address the host. It used to
      // self-assign 169.254.x.y here — over a static address too — while `run
      // dhcp` and the scenario check printed only "no response", with no log
      // line and no undo point. The animated path does fall back, so the
      // difference is said out loud (in the diagnosis `run` prints, and the log).
      const origin = getDevice(sim.originDeviceId);
      const kept = origin?.config?.ipv4Address ? `its address stays ${origin.config.ipv4Address}` : "it stays unassigned";
      const note = `No DHCP server answered. APIPA fallback is on, but a headless run leaves ${origin?.name ?? "the host"} as it is (${kept}) — the animated dhcp, or Play, would self-assign a 169.254.x.y link-local address.`;
      sim.diagnosis.push(note);
      if (origin) logStep(origin, "sim-drop", note);
    } else if (state.options.apipaFallback) {
      // APIPA fallback — link-local 169.254.0.0/16
      const origin = getDevice(sim.originDeviceId);
      const apipaIp = origin ? assignApipa(origin) : generateApipaAddress();
      sim.dhcpAssignedIp = apipaIp;
      out("error", `DHCP: no response from server.\nAPIPA: assigned link-local ${apipaIp}`);
    } else {
      // APIPA disabled (pedagogical) — no DHCP, no fallback: the host has no address.
      if (!sim.headless) out("error", "DHCP: no response from server.\nAPIPA disabled — no address assigned.");
    }
  } else if (sim.mode === "dns") {
    if (!sim.headless) {
      const origin = getDevice(sim.originDeviceId);
      const server = origin?.config?.dnsServerIp || "?";
      if (sim.dnsResolvedIp) {
        out("", `Server:\t\t${server}\nAddress:\t${server}#53\n\nName:\t${sim.dnsName}\nAddress: ${sim.dnsResolvedIp}`);
      } else if (sim.log.some(e => e.kind === "sim-drop" && e.action.includes("NXDOMAIN"))) {
        out("error", `** server can't find ${sim.dnsName}: NXDOMAIN`);
      } else if (sim.pingUnreachableFrom) {
        // The nameserver's host answered ICMP Port Unreachable: nothing listens on UDP/53 there.
        out("error", `;; communications error to ${server}#53: connection refused`);
      } else {
        out("error", `;; connection timed out; no servers could be reached`);
      }
    }
  } else if (sim.mode === "tcp") {
    if (!sim.headless) {
      const target = sim.pingTargetIp || sim.dnsName || "?";
      const port = sim.tcpTargetPort ?? "?";
      if (sim.dnsName && !sim.dnsResolvedIp) {
        out("error", `nc: getaddrinfo for host "${sim.dnsName}" port ${port}: Name or service not known`);
      } else if (sim.tcp.outcome?.connectedAt != null) {
        out("", `Connection to ${target} ${port} port [tcp/*] succeeded!`);   // as far as nc knows: the diagnosis says when the other end disagrees
      } else if (sim.tcpRefused) {
        out("error", `nc: connect to ${target} port ${port} (tcp) failed: Connection refused`);
      } else {
        out("error", `nc: connect to ${target} port ${port} (tcp) failed: Operation timed out`);
      }
    }
  } else if (sim.mode === "stream") {
    if (!sim.headless) {
      const lines = streamReport(sim);
      out(succeeded ? "" : "error", lines.join("\n"));
      dom.modeLabel.textContent = lines[0];
    }
  } else if (sim.mode === "live") {
    // Each nc has had its say in its own shell; only a name that never resolved is left to report.
    if (sim.dnsName && !sim.dnsResolvedIp) out("error", `nc: getaddrinfo for host "${sim.dnsName}" port ${sim.tcpTargetPort ?? "?"}: Name or service not known`);
    dom.modeLabel.textContent = succeeded ? "The nc conversation is over." : "nc: no conversation was opened.";
  } else if (sim.mode === "udp") {
    if (!sim.headless) {
      const lines = datagramReport(sim);
      out(succeeded ? "" : "error", lines.join("\n"));
      dom.modeLabel.textContent = lines[lines.length - 1];
    }
  } else if (sim.mode === "http") {
    if (!sim.headless) {
      const target = sim.dnsName || sim.pingTargetIp || "?";
      const url = `http://${target}${sim.httpPath || "/"}`;
      if (sim.dnsName && !sim.dnsResolvedIp) {
        out("error", `curl: (6) Could not resolve host: ${sim.dnsName}`);
      } else if (sim.tcpRefused) {
        out("error", `curl: (7) Failed to connect to ${target} port ${sim.tcpTargetPort ?? 80}: Connection refused`);
      } else if (sim.httpStatus != null) {
        out("", `> GET ${sim.httpPath || "/"} HTTP/1.1\n< HTTP/1.1 ${sim.httpStatus} ${sim.httpStatusText}\n\n${sim.httpServerTitle || ""}`);
      } else if (sim.tcpSuccess && sim.tcp.outcome?.server?.program !== "no service") {
        out("error", `curl: (28) Operation timed out: connected to ${target}, but the response did not arrive`);
      } else if (sim.tcpSuccess) {
        out("error", `curl: (52) Empty reply from server (${url} — connected, but no web service is listening)`);
      } else {
        out("error", `curl: (28) Failed to connect to ${target} port ${sim.tcpTargetPort ?? 80}: Operation timed out`);
      }
    }
  } else if (!sim.headless) {
    if (sim.dnsName && !sim.dnsResolvedIp) {
      out("error", `ping: ${sim.dnsName}: Name or service not known`);
    } else {
      const targetIp = sim.pingTargetIp || "?";
      const name = sim.dnsName ? `${sim.dnsName} (${targetIp})` : targetIp;
      if (sim.pingSuccess) {
        const ttl = sim.pingTtl;
        const rtt = sim.stepIndex < 15 ? "1.0" : "2.0";
        out("", `PING ${name}\n64 bytes from ${targetIp}: icmp_seq=1 ttl=${ttl} time=${rtt} ms\n\n--- ${name} ping statistics ---\n1 packets transmitted, 1 received, 0% packet loss`);
      } else {
        // An ICMP error back to the origin is printed the way Linux ping does
        // (`From <who> icmp_seq=1 …`, counted under "+1 errors"); so is the
        // origin's own unanswered ARP (Destination Host Unreachable).
        const origin = getDevice(sim.originDeviceId);
        const errors: string[] = [];
        if (sim.pingTimeExceeded && sim.pingResponderIp) errors.push(`From ${sim.pingResponderIp} icmp_seq=1 Time to live exceeded`);
        if (sim.pingUnreachableFrom) errors.push(`From ${sim.pingUnreachableFrom} icmp_seq=1 Destination Port Unreachable`);
        if (originArpUnanswered) errors.push(`From ${origin?.config?.ipv4Address || "?"} icmp_seq=1 Destination Host Unreachable`);
        const body = errors.length ? errors.join("\n") + "\n" : "";
        const tally = errors.length ? `, +${errors.length} error${errors.length > 1 ? "s" : ""}` : "";
        out("", `PING ${name}\n${body}\n--- ${name} ping statistics ---\n1 packets transmitted, 0 received${tally}, 100% packet loss`);
      }
    }
  }

  if (!sim.headless && sim.tcp.outcome?.notLost.length) out("muted", neverSent(sim.tcp.outcome.notLost));
  // The post-mortem's reasons follow a failed flow's result in the origin's
  // terminal (a storm already printed its own explanation above).
  const givenUp = sim.mode === "live" && sim.tcp.outcome?.client.ending === "aborted";   // by Ctrl+C: no failure to explain
  const flowMode = !givenUp && (sim.mode === "ping" || tcpFlowOf(sim.mode) != null || sim.mode === "udp" || sim.mode === "dns");
  if (!sim.headless && flowMode && !succeeded && !sim.stormDetected && sim.diagnosis.length) {
    out("error", sim.diagnosis.join("\n"));
  }
  // …and then what is most likely WRONG (hints.ts) — the same probe a failed
  // scenario check gets, for a ping / nc / curl / nslookup / dhcp typed by hand.
  const hintKind = givenUp ? undefined : sim.mode === "live" ? sim.tcp.plan.talk : HINT_KINDS[sim.mode];
  const hintOrigin = getDevice(sim.originDeviceId);
  if (!sim.headless && hintKind && hintOrigin && !succeeded) {
    const cause = runHint(hintOrigin, sim.dnsName || sim.pingTargetIp || "", hintKind, sim.tcpTargetPort ?? null,
      { log: sim.log, diagnosis: sim.diagnosis, resolvedIp: sim.dnsResolvedIp, refused: sim.tcpRefused || portRefused(sim), storm: sim.stormDetected });
    if (cause) out("hint", hintLine(cause));
  }

  // A capped storm can finish with thousands of frames still queued. They are
  // no longer runnable once the result is final, and retaining them leaves
  // stale device/link references if the user edits the topology afterwards.
  sim.events = [];
  sim.transits = [];
  sim.pendingArp = {};
  endTalks();
  endServedListeners();
  sim.clock = null;   // (its connections stay to be looked at, until the next run)
  sim.status = "done";
  // Headless runs don't touch the DOM/terminal — the caller renders the result.
  if (sim.headless) return;
  // Archive this run's packet capture so a later run can be compared against it
  // — except network-boot chatter, which would flood the small history ring.
  if (!bootRunActive) saveCurrentCapture();
  sync().syncSimLog();
  sync().syncTerminal();   // unlocks the terminal input (the lock follows sim.status)
  sync().syncPanel();
  updateSimControls();
  stopAnimationLoop();
  // Mid network-boot sequence: animate the next unconfigured host's DHCP.
  if (bootQueue.length) bootNextHost();
  // The run — or the whole boot chain — is over. If it changed nothing (a warm
  // ping, a host pinging itself), its undo point goes and the redo comes back.
  if (!runActive()) settleRunUndo();
}

const PLAY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13 -8z"></path></svg>`;
const PAUSE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6z"></path><path d="M14 5h4v14h-4z"></path></svg>`;

function updateSimControls(): void {
  const running = state.simulation.status === "running";
  const active = running || state.simulation.status === "paused";
  // The floating on-canvas transport pill: visible while a run is active, its
  // play/pause button showing the action it would take next.
  const controls = document.getElementById("simControls");
  if (controls) controls.classList.toggle("active", active);
  const transportPlayPause = document.getElementById("simTransportPlayPause");
  if (transportPlayPause) {
    transportPlayPause.innerHTML = running ? PAUSE_ICON : PLAY_ICON;
    transportPlayPause.setAttribute("title", running ? "Pause" : "Resume");
  }
  const playPause = document.getElementById("simPlayPause");
  if (playPause) playPause.textContent = running ? "⏸" : "▶";
}
