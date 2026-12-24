/**
 * RIP on the wire: the animated packet exchange (sim mode `"rip"`).
 *
 * routing.ts computes the RIP routes at once, from the configuration
 * (`runRipConvergence`). This module is the picture of HOW routers come to
 * share them — the messages a learner can watch, step through and open in the
 * frame inspector:
 *
 *   1. REQUEST. A router that starts RIP multicasts a Request (224.0.0.9, UDP
 *      port 520) out of every RIP interface: "send me your whole table".
 *   2. RESPONSE. Each RIP router that hears it answers the asker directly with
 *      its table — its connected networks at metric 1 and everything it has
 *      learned at one hop more — leaving out the routes it learned on that very
 *      interface (split horizon).
 *   3. TRIGGERED UPDATE. A router whose table changed tells its neighbours at
 *      once: a Response, multicast, carrying only the routes that changed. Its
 *      neighbours may change in turn, and so the news travels one hop per
 *      message until nothing changes — distance-vector convergence, hop by hop.
 *
 * Two stories use it: every router starting cold (`rip`), and one router
 * restarting while the rest are converged (`rip <router>`) — it asks, and its
 * neighbours' answers rebuild its table in one exchange.
 *
 * The run keeps its OWN state (`sim.ripRun`: the routes each router has learned
 * in this exchange) and never touches the routing table. The rules for what is
 * sent and what is accepted are the ones `runRipConvergence` applies
 * (`ripSendsOn` / `ripListensOn`, split horizon, a lower metric replaces, an
 * edge never learns a default), so the two reach the same tables; when the run
 * ends, `ripExchangeOutcome` checks that they did, and an exchange that fell
 * short — a frame lost on a lossy link, a filter between two routers — is
 * reported, not silently papered over by the computed routes.
 *
 * Like every handler, this module never imports engine.ts. Simplifications are
 * tabled in docs/src/rip.md.
 */
import type {
  Device, EthernetFrame, Ipv4Payload, RipPayload, RipEntry, RipRunState, RipRunRoute, RouterInterface, SimEvent,
} from "../types";
import type { PingSetup } from "../simulation";
import { state } from "../state";
import { linkDataBlockReason } from "../devices";
import { runRipConvergence, ripTopology, ripSendsOn, ripListensOn } from "../routing";
import type { RipTopology, RipRouterView, RipIface } from "../routing";
import { createRipFrame, frameLabel, ripEntryText, RIP_GROUP_IP, RIP_GROUP_MAC, RIP_PORT } from "../frame";
import { applicationOf } from "../transport/wire";
import { normaliseMacAddress } from "../utils";
import { logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

const DEFAULT_ROUTE = "0.0.0.0/0";
/** A route this many hops away is still usable but is not passed on (16 = unreachable). */
const RIP_FARTHEST = 15;

// What a run is checked against: the topology it was built over and the table
// each router converges to (network → metric). Kept beside the run state rather
// than in it, so `sim.ripRun` stays plain data and the model is dropped with
// the run that owns it.
interface RipModel {
  topology: RipTopology;
  expected: Map<string, Map<string, number>>;   // by device id
}
const MODELS = new WeakMap<RipRunState, RipModel>();

function buildModel(): RipModel {
  runRipConvergence();   // learned routes are derived state: converge before reading them
  const topology = ripTopology();
  const expected = new Map<string, Map<string, number>>();
  for (const view of topology.routers) {
    const table = new Map<string, number>();
    for (const route of view.device.config?.rip?.learnedRoutes || []) {
      if (!table.has(route.network)) table.set(route.network, route.metric);
    }
    expected.set(view.device.id, table);
  }
  return { topology, expected };
}

function modelOf(run: RipRunState): RipModel {
  let model = MODELS.get(run);
  if (!model) MODELS.set(run, model = buildModel());
  return model;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const networkText = (network: string) => network === DEFAULT_ROUTE ? "the default route" : network;

function namesOf(networks: string[]): string {
  const shown = networks.slice(0, 4).map(networkText).join(", ");
  return networks.length > 4 ? `${shown}, …` : shown;
}

const addressOf = (iface: RipIface): string => iface.iface.config.ipv4Address || "";
const macOf = (iface: RipIface): string => normaliseMacAddress(iface.iface.config.macAddress || "");

// ─── What a router advertises ────────────────────────────────────────────────

interface Advertisement {
  entries: RipEntry[];
  splitHorizon: number;   // routes left out because they were learned on this interface
  tooFar: number;         // routes left out because they are already 15 hops away
}

// The routes a router sends out of one interface — the same list, in the same
// order, as buildRipAdvertisements + the split-horizon rule of applyRipUpdates:
// its connected RIP networks (metric 1), what it has learned (one hop more),
// then the default it originates. With `only`, just those learned routes (a
// triggered update carries what changed, nothing else).
function advertise(view: RipRouterView, routes: Record<string, RipRunRoute>, out: RipIface, only: Set<string> | null): Advertisement {
  const ad: Advertisement = { entries: [], splitHorizon: 0, tooFar: 0 };
  if (!only) for (const connected of view.connectedAds) ad.entries.push({ network: connected.network, metric: connected.metric });
  for (const route of Object.values(routes)) {
    if (only && !only.has(route.network)) continue;
    if (route.metric >= RIP_FARTHEST) { ad.tooFar++; continue; }
    if (route.iface === out.iface.name) { ad.splitHorizon++; continue; }
    ad.entries.push({ network: route.network, metric: route.metric + 1 });
  }
  if (!only && view.defaultAd) ad.entries.push({ network: view.defaultAd.network, metric: view.defaultAd.metric });
  return ad;
}

function send(out: RipIface, dstMac: string, dstIp: string, body: Omit<RipPayload, "type">): OutgoingFrame {
  return {
    frame: createRipFrame(macOf(out), dstMac, addressOf(out), dstIp, { type: "rip", ...body }, out.iface.config.vlanTag ?? null),
    toDeviceId: out.iface.peerId,
  };
}

// ─── Building the run ────────────────────────────────────────────────────────

// A router that was already converged when another one restarted holds the
// whole table it should.
function convergedRoutes(view: RipRouterView): Record<string, RipRunRoute> {
  const routes: Record<string, RipRunRoute> = {};
  for (const route of view.device.config?.rip?.learnedRoutes || []) {
    if (!routes[route.network]) {
      routes[route.network] = { network: route.network, metric: route.metric, nextHop: route.nextHop, iface: route.interface || "" };
    }
  }
  return routes;
}

/**
 * Seed the animated RIP exchange. With no argument every RIP router starts
 * with an empty table and multicasts a Request; with a router, that one
 * restarts while the others stay converged. Returns the reason when there is
 * nothing to run.
 */
export function buildRipEvents(restart?: Device): PingSetup | string {
  const model = buildModel();
  const routers = model.topology.routers;
  if (routers.length === 0) {
    return "No router is running RIP. In a router's terminal: configure terminal, router rip, network <subnet>.";
  }
  const starter = restart ? routers.find(view => view.device === restart) : undefined;
  if (restart && !starter) {
    return restart.type === "router"
      ? `${restart.name} is not running RIP (or is powered off).`
      : `${restart.name} is not a router.`;
  }
  const run: RipRunState = { restart: starter ? starter.device.id : null, routers: {} };
  for (const view of routers) {
    run.routers[view.device.id] = !starter || view === starter ? {} : convergedRoutes(view);
  }
  MODELS.set(run, model);
  const events: SimEvent[] = [];
  for (const view of starter ? [starter] : routers) {
    for (const out of view.ripIfaces) {
      // A cable that carries no data (shut out by 802.1X, MACsec, spanning
      // tree) takes no Request either — the outcome names it.
      if (!ripSendsOn(view, out) || !out.iface.link || linkDataBlockReason(out.iface.link)) continue;
      events.push({
        type: "frame_arrive", frame: send(out, RIP_GROUP_MAC, RIP_GROUP_IP, { command: "request", routes: [] }).frame,
        deviceId: out.iface.peerId, fromDeviceId: view.device.id, linkId: out.iface.link.id,
      });
    }
  }
  if (events.length === 0) {
    const who = starter ? `${starter.device.name} has no` : "No RIP router has an";
    return `${who} interface to send a Request from: each is passive, shut, on a cable that carries no data, or not covered by a network statement.`;
  }
  return { events, pendingArp: {}, ripRun: run };
}

// ─── Receiving ───────────────────────────────────────────────────────────────

interface Ctx {
  device: Device;
  me: RipRouterView;
  facing: RipIface;                       // the interface the message arrived on
  routes: Record<string, RipRunRoute>;    // what this router has learned in this run
  sender: RipRouterView;
  frame: EthernetFrame;
  ipv4: Ipv4Payload;
  p: RipPayload;
}

/**
 * A router takes in a RIP message. Called by processAtRouter after the L2
 * admission check, in place of the routing decision — RIP messages are for the
 * routers on the segment and are never forwarded.
 */
export function handleRipPacket(device: Device, frame: EthernetFrame, ipv4: Ipv4Payload, ingress: RouterInterface): OutgoingFrame[] {
  const p = applicationOf(ipv4) as RipPayload;
  const run = state.simulation.ripRun;
  if (!run) return [];
  const label = frameLabel(frame);
  const { topology } = modelOf(run);
  const me = topology.viewOf(device.id);
  const routes = run.routers[device.id];
  if (!me || !routes) {
    logStep(device, "sim-learn", `${label} from ${ipv4.srcIp}: ${device.name} is not running RIP, so nothing listens on UDP port ${RIP_PORT} — ignored`);
    return [];
  }
  const arrived = me.ripIfaces.find(i => i.iface.peerId === ingress.peerId && (i.iface.config.vlanTag ?? null) === (ingress.vlanTag ?? null));
  if (!arrived || !addressOf(arrived)) {
    logStep(device, "sim-learn", `${label} from ${ipv4.srcIp} arrived on an interface with no address — ignored`);
    return [];
  }
  if (me.ripIfaces.some(i => addressOf(i) === ipv4.srcIp)) {
    logStep(device, "sim-learn", `${label} is this router's own message, come back round the segment — ignored`);
    return [];
  }
  let sender: RipRouterView | undefined, from: RipIface | undefined;
  for (const other of topology.routers) {
    if (other === me) continue;
    const match = other.ripIfaces.find(i => addressOf(i) === ipv4.srcIp);
    if (match) { sender = other; from = match; break; }
  }
  if (!sender || !from) {
    logStep(device, "sim-drop", `${label} from ${ipv4.srcIp}: no RIP router has that address — ignored`);
    return [];
  }
  // Does what `from` sends reach this router, and on which interface? The same
  // question runRipConvergence asks, answered by the same function.
  const heard = topology.neighboursOn(sender, from);
  const hears = heard.find(n => n.view === me && n.facing === arrived) ?? heard.find(n => n.view === me);
  if (!hears) {
    const why = arrived.network !== from.network
      ? `its source address ${ipv4.srcIp} is not in ${arrived.network}, the subnet of ${arrived.iface.name} — RIP takes a message only from a router on a directly connected network`
      : "the two interfaces are not on one layer-2 segment";
    logStep(device, "sim-drop", `${label} from ${sender.device.name} on ${arrived.iface.name} ignored — ${why}`);
    return [];
  }
  const facing = hears.facing;
  if (!ripListensOn(me, facing)) {
    const why = !facing.ripActive
      ? `RIP is not enabled on ${facing.iface.name}: no network statement covers its address ${addressOf(facing)}`
      : `${facing.iface.name} is a passive interface, so RIP neither sends nor listens there`;
    logStep(device, "sim-drop", `${label} from ${sender.device.name} on ${facing.iface.name} ignored — ${why}`);
    return [];
  }
  const ctx: Ctx = { device, me, facing, routes, sender, frame, ipv4, p };
  return p.command === "request" ? onRequest(ctx) : onResponse(ctx);
}

// Request: a neighbour asks for the whole table. Answer it directly.
function onRequest(ctx: Ctx): OutgoingFrame[] {
  const { device, me, facing, routes, sender, frame, ipv4 } = ctx;
  const ad = advertise(me, routes, facing, null);
  if (ad.entries.length === 0) {
    logStep(device, "sim-learn", `Request from ${sender.device.name} on ${facing.iface.name}: this router has no route to offer there — nothing to answer`);
    return [];
  }
  const withheld = ad.splitHorizon
    ? `; ${plural(ad.splitHorizon, "route")} learned on ${facing.iface.name} itself ${ad.splitHorizon === 1 ? "is" : "are"} left out (split horizon: a route is never advertised back the way it came)`
    : "";
  logStep(device, "sim-rip", `Request from ${sender.device.name} (${ipv4.srcIp}) on ${facing.iface.name}: it asks for the whole routing table — answering it directly with ${plural(ad.entries.length, "route")} (${namesOf(ad.entries.map(e => e.network))})${withheld}`);
  return [send(facing, frame.srcMac, ipv4.srcIp, { command: "response", routes: ad.entries })];
}

// Response: take each route that is new or better (the rules of
// applyRipUpdates), then pass on what changed — a triggered update.
function onResponse(ctx: Ctx): OutgoingFrame[] {
  const { device, me, facing, routes, sender, ipv4, p } = ctx;
  const changed: RipRunRoute[] = [];
  const installed: string[] = [], improved: string[] = [];
  let known = 0, connected = 0, ownDefault = false;
  for (const ad of p.routes) {
    if (ad.metric > RIP_FARTHEST) continue;                       // unreachable
    if (ad.network === DEFAULT_ROUTE && me.isEdge) { ownDefault = true; continue; }
    const existing = routes[ad.network];
    if (existing) {
      if (ad.metric >= existing.metric) { known++; continue; }
      improved.push(`${networkText(ad.network)} (metric ${existing.metric} → ${ad.metric})`);
      existing.metric = ad.metric;
      existing.nextHop = ipv4.srcIp;
      existing.iface = facing.iface.name;
      changed.push(existing);
    } else if (me.connectedNets.has(ad.network)) {
      connected++;
    } else {
      changed.push(routes[ad.network] = { network: ad.network, metric: ad.metric, nextHop: ipv4.srcIp, iface: facing.iface.name });
      installed.push(`${networkText(ad.network)} (metric ${ad.metric})`);
    }
  }
  const parts: string[] = [];
  if (installed.length) parts.push(`installed ${installed.join(", ")} via ${ipv4.srcIp}`);
  if (improved.length) parts.push(`a shorter path to ${improved.join(", ")} via ${ipv4.srcIp}`);
  if (known) parts.push(`${plural(known, "route")} already known at an equal or better metric`);
  if (connected) parts.push(`${plural(connected, "network")} directly connected here, so not learned`);
  if (ownDefault) parts.push("the default route ignored — this router has its own way out to the internet");
  const what = p.triggered ? "Triggered update" : "Response";
  logStep(device, changed.length ? "sim-rip" : "sim-learn", `${what} from ${sender.device.name} on ${facing.iface.name} (${plural(p.routes.length, "route")}): ${parts.join("; ") || "nothing in it"}${changed.length ? "" : " — the table is unchanged, so there is nothing to pass on"}`);
  if (changed.length === 0) return [];

  const only = new Set(changed.map(route => route.network));
  const out: OutgoingFrame[] = [];
  const sentOn: string[] = [], quiet: string[] = [];
  for (const iface of me.ripIfaces) {
    if (!ripSendsOn(me, iface)) continue;
    const ad = advertise(me, routes, iface, only);
    if (ad.entries.length === 0) {
      quiet.push(`nothing out ${iface.iface.name} — ${ad.splitHorizon
        ? `${ad.splitHorizon === 1 && only.size === 1 ? "the route was" : "every changed route was"} learned there (split horizon)`
        : `a route ${RIP_FARTHEST} hops away is the furthest RIP reaches, so it is not passed on`}`);
      continue;
    }
    sentOn.push(iface.iface.name);
    out.push(send(iface, RIP_GROUP_MAC, RIP_GROUP_IP, { command: "response", routes: ad.entries, triggered: true }));
  }
  if (out.length) {
    logStep(device, "sim-forward", `The table changed, so ${device.name} tells its neighbours at once (a triggered update, to ${RIP_GROUP_IP}): ${plural(only.size, "changed route")} out ${sentOn.join(", ")}, each one hop further${quiet.map(q => `; ${q}`).join("")}`);
  } else {
    logStep(device, "sim-learn", `The table changed, but ${device.name} has nobody to tell: ${quiet.join("; ") || "no interface sends RIP"}`);
  }
  return out;
}

// ─── The result ──────────────────────────────────────────────────────────────

export interface RipExchangeOutcome {
  ok: boolean;          // every router ended with the table the configuration converges to
  routers: number;
  learned: number;      // routes learned at the right metric
  expected: number;     // routes the routers should learn between them
  problems: string[];   // what fell short, router by router
}

/**
 * Where the exchange got to, against the tables the configuration converges
 * to (network and metric; equal-cost next hops may differ). Null outside a RIP
 * run. The routes themselves never depended on it — they are computed from the
 * configuration — so a shortfall here is reported in words rather than left
 * for the routing table to contradict.
 */
export function ripExchangeOutcome(): RipExchangeOutcome | null {
  const run = state.simulation.ripRun;
  if (!run) return null;
  const model = modelOf(run);
  const problems: string[] = [];
  let learned = 0, expected = 0;
  for (const view of model.topology.routers) {
    const want = model.expected.get(view.device.id) ?? new Map<string, number>();
    const got = run.routers[view.device.id] ?? {};
    const missing: string[] = [], longer: string[] = [], odd: string[] = [];
    for (const [network, metric] of want) {
      expected++;
      const have = got[network];
      if (!have) missing.push(network);
      else if (have.metric > metric) longer.push(`${networkText(network)} at metric ${have.metric} (the best path is ${metric})`);
      else if (have.metric < metric) odd.push(`${networkText(network)} at metric ${have.metric} (computed: ${metric})`);
      else learned++;
    }
    for (const network of Object.keys(got)) {
      if (!want.has(network)) odd.push(`${networkText(network)}, which the computed table does not hold`);
    }
    const name = view.device.name;
    if (missing.length) {
      const blocked = view.ripIfaces.map(i => i.iface.link ? linkDataBlockReason(i.iface.link) : null).find(reason => !!reason);
      problems.push(`${name}: never learned ${plural(missing.length, "route")} it should (${namesOf(missing)})${blocked ? `. ${blocked}` : ""}`);
    }
    if (longer.length) problems.push(`${name}: holds ${longer.slice(0, 4).join(", ")}${longer.length > 4 ? ", …" : ""} — the update carrying the shorter path never arrived`);
    if (odd.length) problems.push(`${name}: learned ${odd.slice(0, 4).join(", ")}${odd.length > 4 ? ", …" : ""}`);
  }
  return { ok: problems.length === 0, routers: model.topology.routers.length, learned, expected, problems };
}

/** The outcome in words, as the origin's terminal and the console's `run rip` print it. */
export function ripOutcomeLines(outcome: RipExchangeOutcome): string[] {
  const lines: string[] = [];
  if (outcome.ok) {
    lines.push(outcome.expected === 0
      ? `RIP: ${plural(outcome.routers, "router")} asked for routes, and none had anything to learn — no two RIP routers exchange routes here.`
      : `RIP converged: ${plural(outcome.routers, "router")}, ${plural(outcome.learned, "route")} learned — every routing table matches the one computed from the configuration.`);
  } else {
    lines.push(`RIP exchange incomplete: ${plural(outcome.routers, "router")}, ${outcome.learned} of ${plural(outcome.expected, "route")} learned.`);
    for (const problem of outcome.problems.slice(0, 8)) lines.push(`  ${problem}`);
    if (outcome.problems.length > 8) lines.push(`  … and ${outcome.problems.length - 8} more`);
    lines.push("  The routing table is computed from the configuration, not from these packets, so `show ip route` still lists the RIP routes: find what stopped the packets (the Sim Log names each drop).");
  }
  return lines;
}
