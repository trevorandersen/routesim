/**
 * OSPF on the wire: the animated packet exchange (sim mode `"ospf"`).
 *
 * ospf.ts computes the routes at once, from the configuration. This module is
 * the picture of HOW routers come to share that knowledge — the packets a
 * learner can watch, step through and open in the frame inspector:
 *
 *   1. HELLO. Every OSPF interface multicasts a Hello (224.0.0.5). A router
 *      that hears one from a valid neighbour (same subnet and area) answers
 *      with a Hello that lists it; once each has seen itself in the other's
 *      Hello they are 2-Way.
 *   2. DATABASE EXCHANGE. Neighbours that must synchronise (always, on a
 *      two-router segment; with the designated router and its backup on a
 *      shared one) go to ExStart: the higher router id is master, and the two
 *      trade Database Description packets listing the LSA headers they hold.
 *   3. LOADING. Each asks for what it lacks (Link State Request), receives it
 *      (Link State Update) and acknowledges it (Link State Acknowledgement).
 *      With nothing left to ask for the adjacency is Full.
 *   4. FLOODING. A router that installs an LSA it did not have passes it on to
 *      its other synchronised neighbours, so one router's news crosses the area.
 *
 * Two stories use it: every router starting cold (`ospf`), and one router
 * restarting while the rest are converged (`ospf <router>`, or the shell's
 * `clear ip ospf process`) — its LSAs come back with a higher sequence number
 * and flood through the area.
 *
 * The run keeps its OWN state (`sim.ospfRun`: neighbour states and a link-state
 * database per router) and never touches the routing table. When it ends,
 * `ospfExchangeOutcome` compares where it got to with the database the
 * configuration converges to (`ospfDatabase`), so an exchange that fell short —
 * a frame lost on a lossy link, a filter between two routers — is reported, not
 * silently papered over by the computed routes.
 *
 * Like every handler, this module never imports engine.ts. Simplifications are
 * tabled in docs/src/ospf.md.
 */
import type {
  Device, EthernetFrame, Ipv4Payload, OspfPayload, OspfLsa, OspfLsaHeader,
  OspfRunState, OspfRunRouter, OspfRunNeighbour, OspfNeighbourState, RouterInterface, SimEvent,
} from "../types";
import type { PingSetup } from "../simulation";
import { state } from "../state";
import { linkDataBlockReason } from "../devices";
import {
  ospfDatabase, ospfLsaKey, ospfSegmentRoles, ospfRoleOf, ospfAdjacencyIsFull, ospfAdjacencyBlock,
  ospfAdjacencyNotes, ospfAreaText,
} from "../ospf";
import type { OspfDatabase, OspfRouter, OspfIface, OspfNeighbour } from "../ospf";
import {
  createOspfFrame, frameLabel, ospfLsaText,
  OSPF_ALL_ROUTERS_IP, OSPF_ALL_ROUTERS_MAC, OSPF_DESIGNATED_IP, OSPF_DESIGNATED_MAC,
} from "../frame";
import { normaliseMacAddress } from "../utils";
import { logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

/** The sequence number a restarted router's LSAs come back with (everyone else holds 1). */
const RESTART_SEQ = 2;

// The converged model a run is checked against — the topology and database it
// was built from. Kept beside the run state rather than in it: `sim.ospfRun`
// stays plain data, and the model is dropped with the run that owns it.
const MODELS = new WeakMap<OspfRunState, OspfDatabase>();

function modelOf(run: OspfRunState): OspfDatabase {
  let model = MODELS.get(run);
  if (!model) MODELS.set(run, model = ospfDatabase());
  return model;
}

const STATE_RANK: Record<OspfNeighbourState, number> = { init: 1, "2-way": 2, exstart: 3, exchange: 4, loading: 5, full: 6 };
const STATE_TEXT: Record<OspfNeighbourState, string> = { init: "Init", "2-way": "2-Way", exstart: "ExStart", exchange: "Exchange", loading: "Loading", full: "Full" };

/** Has the database exchange with this neighbour got far enough to trade LSAs? */
const synchronising = (n: OspfRunNeighbour): boolean => STATE_RANK[n.state] >= STATE_RANK.exchange;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const headerOf = (lsa: OspfLsaHeader): OspfLsaHeader => ({ kind: lsa.kind, id: lsa.id, advRouter: lsa.advRouter, area: lsa.area, seq: lsa.seq });
const neighbourKey = (ifaceName: string, routerId: string) => `${ifaceName}|${routerId}`;

/** Does OSPF send and accept Hellos on this interface? */
function speaks(iface: OspfIface): boolean {
  return iface.area !== null && iface.up && !iface.passive && !!iface.iface.peer && !!iface.iface.link;
}

function namesOf(lsas: OspfLsaHeader[]): string {
  const shown = lsas.slice(0, 4).map(ospfLsaText).join(", ");
  return lsas.length > 4 ? `${shown}, …` : shown;
}

// ─── Building the run ────────────────────────────────────────────────────────

function withSeq(lsas: OspfLsa[] | undefined, seq: number): Record<string, OspfLsa> {
  const lsdb: Record<string, OspfLsa> = {};
  for (const lsa of lsas ?? []) lsdb[ospfLsaKey(lsa)] = { ...lsa, seq };
  return lsdb;
}

// A router that has just started: it knows only what it originates itself.
function coldRouter(model: OspfDatabase, router: OspfRouter, seq: number): OspfRunRouter {
  return { lsdb: withSeq(model.originated.get(router.device.id), seq), neighbours: {} };
}

// A router that was already converged when another one restarted: it holds the
// whole database it should, and every adjacency it should have is up.
function convergedRouter(model: OspfDatabase, router: OspfRouter): OspfRunRouter {
  const held = model.holders.get(router.device.id) ?? new Set<string>();
  const me: OspfRunRouter = { lsdb: withSeq(model.lsas.filter(lsa => held.has(ospfLsaKey(lsa))), 1), neighbours: {} };
  for (const nb of router.neighbours) {
    me.neighbours[neighbourKey(nb.via.name, nb.router.routerIdText)] = {
      routerId: nb.router.routerIdText, name: nb.router.device.name, iface: nb.via.name,
      ip: nb.facing.ip, mac: macOf(nb.facing), state: ospfAdjacencyIsFull(router, nb) ? "full" : "2-way",
      master: router.routerId > nb.router.routerId, seq: 0, wanted: [],
    };
  }
  return me;
}

/**
 * Seed the animated OSPF exchange. With no argument every OSPF router starts
 * cold and multicasts its first Hello; with a router, that one restarts while
 * the others stay converged. Returns the reason when there is nothing to run.
 */
export function buildOspfEvents(restart?: Device): PingSetup | string {
  const model = ospfDatabase();
  const routers = model.topology.routers;
  if (routers.length === 0) {
    return "No router is running OSPF. In a router's terminal: configure terminal, router ospf, network <subnet> area 0.";
  }
  const starter = restart ? routers.find(r => r.device === restart) : undefined;
  if (restart && !starter) {
    return restart.type === "router"
      ? `${restart.name} is not running OSPF (or is powered off).`
      : `${restart.name} is not a router.`;
  }
  const run: OspfRunState = { restart: starter ? starter.device.id : null, routers: {} };
  for (const router of routers) {
    run.routers[router.device.id] = !starter ? coldRouter(model, router, 1)
      : router === starter ? coldRouter(model, router, RESTART_SEQ)
      : convergedRouter(model, router);
  }
  MODELS.set(run, model);
  const events: SimEvent[] = [];
  for (const router of starter ? [starter] : routers) {
    const me = run.routers[router.device.id];
    for (const iface of router.ifaces) {
      // A cable that carries no data (shut out by 802.1X, MACsec, spanning
      // tree) takes no Hello either — the outcome names it.
      if (!speaks(iface) || linkDataBlockReason(iface.iface.link!)) continue;
      events.push({
        type: "frame_arrive", frame: helloFrame(router, iface, me),
        deviceId: iface.iface.peer!.id, fromDeviceId: router.device.id, linkId: iface.iface.link!.id,
      });
    }
  }
  if (events.length === 0) {
    const who = starter ? `${starter.device.name} has no` : "No OSPF router has an";
    return `${who} interface to send a Hello from: each is passive, shut, on a cable that carries no data, or not covered by a network statement.`;
  }
  return { events, pendingArp: {}, ospfRun: run };
}

// ─── Frames ──────────────────────────────────────────────────────────────────

function macOf(iface: OspfIface): string {
  return normaliseMacAddress(iface.iface.config.macAddress || "");
}

function send(router: OspfRouter, iface: OspfIface, dstMac: string, dstIp: string, body: Omit<OspfPayload, "type" | "routerId" | "area">): OutgoingFrame {
  const payload: OspfPayload = { type: "ospf", routerId: router.routerIdText, area: iface.area as number, ...body };
  return {
    frame: createOspfFrame(macOf(iface), dstMac, iface.ip, dstIp, payload, iface.iface.config.vlanTag ?? null),
    toDeviceId: iface.iface.peerId,
  };
}

const unicast = (router: OspfRouter, iface: OspfIface, n: OspfRunNeighbour, body: Omit<OspfPayload, "type" | "routerId" | "area">) =>
  send(router, iface, n.mac, n.ip, body);

function heardOn(me: OspfRunRouter, iface: OspfIface): OspfRunNeighbour[] {
  return Object.values(me.neighbours).filter(n => n.iface === iface.name);
}

// A Hello names every neighbour heard on the interface — which is how the
// other end learns that its own Hello arrived — and the segment's designated
// router and backup once there is a neighbour to elect among.
function helloFrame(router: OspfRouter, iface: OspfIface, me: OspfRunRouter): EthernetFrame {
  const heard = heardOn(me, iface);
  const roles = heard.length ? ospfSegmentRoles(router, iface) : null;   // none on a point-to-point link
  return send(router, iface, OSPF_ALL_ROUTERS_MAC, OSPF_ALL_ROUTERS_IP, {
    packet: "hello", network: iface.network, neighbours: heard.map(n => n.routerId),
    dr: roles?.drIp ?? "0.0.0.0", bdr: roles?.bdrIp ?? "0.0.0.0",
  }).frame;
}

// The headers a router describes to a neighbour: what it holds for that
// interface's area, plus the domain-wide external LSAs.
function describe(me: OspfRunRouter, iface: OspfIface): OspfLsaHeader[] {
  return Object.values(me.lsdb).filter(lsa => lsa.area === null || lsa.area === iface.area).map(headerOf);
}

// ─── Receiving ───────────────────────────────────────────────────────────────

interface Ctx {
  device: Device;
  router: OspfRouter;
  iface: OspfIface;          // the interface the packet arrived on
  me: OspfRunRouter;
  sender: OspfRouter;
  link: OspfNeighbour;       // the sender, as the converged model sees it from here
  frame: EthernetFrame;
  ipv4: Ipv4Payload;
  p: OspfPayload;
}

/**
 * A router takes in an OSPF packet. Called by processAtRouter after the L2
 * admission check, in place of the routing decision — OSPF packets are for the
 * routers on the segment and are never forwarded.
 */
export function handleOspfPacket(device: Device, frame: EthernetFrame, ipv4: Ipv4Payload, ingress: RouterInterface): OutgoingFrame[] {
  const p = ipv4.payload as OspfPayload;
  const run = state.simulation.ospfRun;
  if (!run) return [];
  const label = frameLabel(frame);
  const model = modelOf(run);
  const routers = model.topology.routers;
  const router = routers.find(r => r.device === device);
  const me = run.routers[device.id];
  if (!router || !me) {
    logStep(device, "sim-learn", `${label} from router ${p.routerId}: ${device.name} is not running OSPF, so it does not listen for it — ignored`);
    return [];
  }
  const iface = router.ifaces.find(i => i.iface.peerId === ingress.peerId && (i.iface.config.vlanTag ?? null) === (ingress.vlanTag ?? null));
  if (!iface) {
    logStep(device, "sim-learn", `${label} from router ${p.routerId} arrived on an interface with no address — ignored`);
    return [];
  }
  const roles = ospfSegmentRoles(router, iface);
  if (ipv4.dstIp === OSPF_DESIGNATED_IP && (!roles || roles.mine === "DROther")) {
    logStep(device, "sim-learn", `${label} is addressed to the designated routers (${OSPF_DESIGNATED_IP}); on ${iface.name} this router is neither the DR nor the backup — ignored`);
    return [];
  }
  let sender: OspfRouter | undefined, facing: OspfIface | undefined;
  for (const other of routers) {
    if (other === router) continue;
    const match = other.ifaces.find(i => i.ip === ipv4.srcIp);
    if (match) { sender = other; facing = match; break; }
  }
  if (!sender || !facing) {
    logStep(device, "sim-drop", `${label} from ${ipv4.srcIp} (router id ${p.routerId}): no OSPF router has that address — ignored`);
    return [];
  }
  const link = router.neighbours.find(nb => nb.via === iface && nb.router === sender && nb.facing === facing);
  if (!link) {
    const why = ospfAdjacencyBlock(router, iface, sender, facing) ?? "the two interfaces are not on one layer-2 segment";
    logStep(device, "sim-drop", `${label} from ${sender.device.name} (router id ${p.routerId}) on ${iface.name} ignored — ${why}. No adjacency forms here`);
    return [];
  }
  const ctx: Ctx = { device, router, iface, me, sender, link, frame, ipv4, p };
  switch (p.packet) {
    case "hello": return onHello(ctx);
    case "dbd": return onDbd(ctx);
    case "lsr": return onLsr(ctx);
    case "lsu": return onLsu(ctx);
    case "lsack": return onLsAck(ctx);
  }
}

function neighbourOf(ctx: Ctx): OspfRunNeighbour | undefined {
  return ctx.me.neighbours[neighbourKey(ctx.iface.name, ctx.sender.routerIdText)];
}

// Hello: discover the neighbour, then confirm it hears us (2-Way). A Hello is
// answered at once only when it brought news — a neighbour never heard before,
// or one that has stopped listing us — which is what keeps two routers from
// answering each other's answers for ever.
function onHello(ctx: Ctx): OutgoingFrame[] {
  const { device, router, iface, me, sender, p } = ctx;
  const who = `${sender.device.name} (router id ${sender.routerIdText})`;
  const listsMe = (p.neighbours ?? []).includes(router.routerIdText);
  const out: OutgoingFrame[] = [];
  let news = false;
  let n = neighbourOf(ctx);
  if (!n) {
    n = me.neighbours[neighbourKey(iface.name, sender.routerIdText)] = {
      routerId: sender.routerIdText, name: sender.device.name, iface: iface.name,
      ip: ctx.ipv4.srcIp, mac: ctx.frame.srcMac, state: "init", master: false, seq: 0, wanted: [],
    };
    news = true;
    logStep(device, "sim-ospf", `Hello from ${who} on ${iface.name}: a new neighbour in the same subnet (${iface.network}) and area (${ospfAreaText(iface.area as number)}) — state Init`);
  } else {
    n.ip = ctx.ipv4.srcIp;
    n.mac = ctx.frame.srcMac;
    if (!listsMe && n.state !== "init") {
      logStep(device, "sim-ospf", `Hello from ${who} no longer lists this router (${router.routerIdText}): it has restarted, so the adjacency drops from ${STATE_TEXT[n.state]} back to Init`);
      n.state = "init";
      n.wanted = [];
      news = true;
    }
  }
  if (news) {
    out.push({ frame: helloFrame(router, iface, me), toDeviceId: iface.iface.peerId });
    logStep(device, "sim-ospf", `Answering with a Hello that lists ${sender.routerIdText}, so ${sender.device.name} knows its Hello was heard`);
  }
  if (listsMe && n.state === "init") {
    n.state = "2-way";
    if (ospfAdjacencyIsFull(router, ctx.link)) {
      n.state = "exstart";
      n.master = true;                      // a claim, until the router ids are compared
      n.seq = (router.index + 1) * 1000;
      logStep(device, "sim-ospf", `${who} lists this router in its Hello: each has heard the other (2-Way). ${whySynchronise(ctx)} — starting the database exchange (ExStart) with an empty Database Description`);
      out.push(unicast(router, iface, n, { packet: "dbd", init: true, more: true, master: true, seq: n.seq, headers: [] }));
    } else {
      const roles = ospfSegmentRoles(router, iface)!;
      logStep(device, "sim-ospf", `${who} lists this router in its Hello: each has heard the other (2-Way). Neither is the designated router (${roles.drIp}) or the backup on this segment, so they stay 2-Way — each synchronises with those two instead`);
    }
  } else if (!news) {
    logStep(device, "sim-learn", `Hello from ${who}: nothing new — the neighbour stays ${STATE_TEXT[n.state]}`);
  }
  return out;
}

function whySynchronise(ctx: Ctx): string {
  const roles = ospfSegmentRoles(ctx.router, ctx.iface);
  if (!roles) return `${ctx.iface.name} is a point-to-point link (no designated router is elected), so the two always synchronise their databases`;
  const theirs = ospfRoleOf(roles, ctx.sender.routerId);
  const name = (role: string) => role === "DR" ? "the designated router" : role === "Backup" ? "the backup designated router" : "a DROther";
  return `On ${ctx.iface.name} this router is ${name(roles.mine)} and ${ctx.sender.device.name} is ${name(theirs)}, so the two synchronise their databases`;
}

// Note which of the described LSAs are new here (absent, or an older instance).
function noteWanted(me: OspfRunRouter, n: OspfRunNeighbour, headers: OspfLsaHeader[] | undefined): number {
  let count = 0;
  for (const h of headers ?? []) {
    const have = me.lsdb[ospfLsaKey(h)];
    if (have && have.seq >= h.seq) continue;
    n.wanted.push(headerOf(h));
    count++;
  }
  return count;
}

function stillWanted(me: OspfRunRouter, n: OspfRunNeighbour): void {
  n.wanted = n.wanted.filter(h => { const have = me.lsdb[ospfLsaKey(h)]; return !have || have.seq < h.seq; });
}

// Both descriptions are in: ask for what is missing, or — with nothing missing — the adjacency is Full.
function finishExchange(ctx: Ctx, n: OspfRunNeighbour, out: OutgoingFrame[]): void {
  stillWanted(ctx.me, n);
  if (n.wanted.length) {
    n.state = "loading";
    logStep(ctx.device, "sim-ospf", `Database descriptions exchanged with ${n.name}: it holds ${plural(n.wanted.length, "LSA")} this router lacks (${namesOf(n.wanted)}) — requesting ${n.wanted.length === 1 ? "it" : "them"} (Loading)`);
    out.push(unicast(ctx.router, ctx.iface, n, { packet: "lsr", headers: n.wanted.map(headerOf) }));
  } else {
    n.state = "full";
    logStep(ctx.device, "sim-ospf", `Database descriptions exchanged with ${n.name}: it holds nothing this router lacks — adjacency Full`);
  }
}

// Database Description: settle who is master (the higher router id), then each
// side lists the headers of the LSAs it holds.
function onDbd(ctx: Ctx): OutgoingFrame[] {
  const { device, router, iface, me, sender, p } = ctx;
  const n = neighbourOf(ctx);
  const out: OutgoingFrame[] = [];
  if (!n || STATE_RANK[n.state] < STATE_RANK.exstart) {
    logStep(device, "sim-drop", `Database Description from ${sender.device.name} ignored — the neighbour is ${n ? STATE_TEXT[n.state] : "unknown here"}; the exchange starts only once each has seen itself in the other's Hello`);
    return out;
  }
  const higher = router.routerId > sender.routerId;
  if (n.state === "exstart") {
    if (p.init && p.master) {
      if (higher) {
        logStep(device, "sim-learn", `${sender.device.name} also opens as master, but this router has the higher router id (${router.routerIdText} > ${sender.routerIdText}) — it stays master and waits for ${sender.device.name} to follow`);
        return out;
      }
      n.master = false;
      n.seq = p.seq ?? 0;
      n.state = "exchange";
      const headers = describe(me, iface);
      logStep(device, "sim-ospf", `${sender.device.name} has the higher router id (${sender.routerIdText} > ${router.routerIdText}), so it is master: adopting its sequence number ${n.seq} and describing this router's database — ${plural(headers.length, "LSA header")} (Exchange)`);
      out.push(unicast(router, iface, n, { packet: "dbd", init: false, more: false, master: false, seq: n.seq, headers }));
      return out;
    }
    if (!p.master && higher && p.seq === n.seq) {
      n.master = true;
      n.state = "exchange";
      const fresh = noteWanted(me, n, p.headers);
      n.seq++;
      const headers = describe(me, iface);
      logStep(device, "sim-ospf", `${sender.device.name} follows as slave and describes its database: ${plural(p.headers?.length ?? 0, "LSA header")}, ${fresh} new here. Describing this router's in return — ${plural(headers.length, "LSA header")}, sequence ${n.seq} (Exchange)`);
      out.push(unicast(router, iface, n, { packet: "dbd", init: false, more: false, master: true, seq: n.seq, headers }));
      return out;
    }
  } else if (n.state === "exchange") {
    if (!n.master && p.master && p.seq === n.seq + 1) {
      n.seq = p.seq;
      const fresh = noteWanted(me, n, p.headers);
      logStep(device, "sim-ospf", `The master ${sender.device.name} describes its database: ${plural(p.headers?.length ?? 0, "LSA header")}, ${fresh} new here. Echoing sequence ${n.seq} to acknowledge it`);
      out.push(unicast(router, iface, n, { packet: "dbd", init: false, more: false, master: false, seq: n.seq, headers: [] }));
      finishExchange(ctx, n, out);
      return out;
    }
    if (n.master && !p.master && p.seq === n.seq) {
      logStep(device, "sim-learn", `${sender.device.name} echoes sequence ${n.seq}: it has this router's description`);
      finishExchange(ctx, n, out);
      return out;
    }
  }
  logStep(device, "sim-learn", `Database Description from ${sender.device.name} (sequence ${p.seq}) is not the next one expected while ${STATE_TEXT[n.state]} — ignored`);
  return out;
}

// Link State Request: the neighbour names the LSAs it lacks; send them whole.
function onLsr(ctx: Ctx): OutgoingFrame[] {
  const { device, router, iface, me, sender, p } = ctx;
  const n = neighbourOf(ctx);
  if (!n || !synchronising(n)) {
    logStep(device, "sim-drop", `Link State Request from ${sender.device.name} ignored — no database exchange with it is under way (the neighbour is ${n ? STATE_TEXT[n.state] : "unknown here"})`);
    return [];
  }
  const lsas: OspfLsa[] = [];
  for (const h of p.headers ?? []) {
    const have = me.lsdb[ospfLsaKey(h)];
    if (have) lsas.push(have);
  }
  if (lsas.length === 0) {
    logStep(device, "sim-drop", `Link State Request from ${sender.device.name} names LSAs this router does not hold — nothing to send`);
    return [];
  }
  logStep(device, "sim-ospf", `${sender.device.name} requests ${plural(lsas.length, "LSA")} (${namesOf(lsas)}) — sending ${lsas.length === 1 ? "it" : "them"} whole in a Link State Update`);
  return [unicast(router, iface, n, { packet: "lsu", lsas })];
}

// Link State Update: install what is new, acknowledge everything, and flood
// the new LSAs on to the other synchronised neighbours.
function onLsu(ctx: Ctx): OutgoingFrame[] {
  const { device, router, iface, me, sender, p } = ctx;
  const n = neighbourOf(ctx);
  if (!n || !synchronising(n)) {
    logStep(device, "sim-drop", `Link State Update from ${sender.device.name} ignored — no database exchange with it is under way (the neighbour is ${n ? STATE_TEXT[n.state] : "unknown here"}); it will describe these LSAs when the exchange starts`);
    return [];
  }
  const out: OutgoingFrame[] = [];
  const fresh: OspfLsa[] = [];
  let held = 0;
  for (const lsa of p.lsas ?? []) {
    const key = ospfLsaKey(lsa);
    const have = me.lsdb[key];
    if (have && have.seq >= lsa.seq) { held++; continue; }
    me.lsdb[key] = lsa;
    fresh.push(lsa);
  }
  const already = held ? `${fresh.length ? "; " : ""}${plural(held, "LSA")} already held, so not flooded again` : "";
  logStep(device, fresh.length ? "sim-ospf" : "sim-learn", `Link State Update from ${sender.device.name}: ${fresh.length ? `installed ${plural(fresh.length, "new LSA")} (${namesOf(fresh)})` : ""}${already} — acknowledging`);
  out.push(unicast(router, iface, n, { packet: "lsack", headers: (p.lsas ?? []).map(headerOf) }));

  // An LSA that arrived may be one some neighbour was asked for.
  if (fresh.length) {
    for (const other of Object.values(me.neighbours)) {
      if (other.state !== "loading") continue;
      stillWanted(me, other);
      if (other.wanted.length === 0) {
        other.state = "full";
        logStep(device, "sim-ospf", `Every LSA requested from ${other.name} is now held: the two databases match — adjacency Full`);
      }
    }
    flood(ctx, fresh, out);
  }
  return out;
}

// Flooding (RFC 2328 §13.3, reduced): each new LSA goes out every interface in
// its scope that has a synchronised neighbour. It goes back out the interface it
// arrived on only from the designated router, and only when a DROther sent it —
// that is how the other routers of a shared segment get it.
function flood(ctx: Ctx, fresh: OspfLsa[], out: OutgoingFrame[]): void {
  const { device, router, me, sender } = ctx;
  for (const iface of router.ifaces) {
    if (!speaks(iface)) continue;
    const scoped = fresh.filter(lsa => lsa.area === null || lsa.area === iface.area);
    if (scoped.length === 0) continue;
    const roles = ospfSegmentRoles(router, iface);   // null on a point-to-point link
    const arrival = iface === ctx.iface;
    if (arrival && !(roles && roles.mine === "DR" && ospfRoleOf(roles, sender.routerId) === "DROther")) continue;
    const to = heardOn(me, iface).filter(n => synchronising(n) && !(arrival && n.routerId === sender.routerIdText));
    if (to.length === 0) continue;
    // A DROther floods to the designated routers only; they pass it to the segment.
    const designated = !!roles && roles.mine === "DROther";
    const why = arrival ? `back out ${iface.name} as the designated router, so the rest of the segment gets ${scoped.length === 1 ? "it" : "them"}` : `out ${iface.name}`;
    logStep(device, "sim-forward", `Flooding ${plural(scoped.length, "new LSA")} ${why} to ${to.map(n => n.name).join(", ")}${designated ? ` (to the designated routers, ${OSPF_DESIGNATED_IP})` : ""}`);
    out.push(send(router, iface, designated ? OSPF_DESIGNATED_MAC : OSPF_ALL_ROUTERS_MAC, designated ? OSPF_DESIGNATED_IP : OSPF_ALL_ROUTERS_IP, { packet: "lsu", lsas: scoped }));
  }
}

function onLsAck(ctx: Ctx): OutgoingFrame[] {
  const count = ctx.p.headers?.length ?? 0;
  logStep(ctx.device, "sim-learn", `${ctx.sender.device.name} acknowledges ${plural(count, "LSA")} — no need to send ${count === 1 ? "it" : "them"} again`);
  return [];
}

// ─── The result ──────────────────────────────────────────────────────────────

export interface OspfExchangeOutcome {
  ok: boolean;            // every adjacency and database got where the configuration says it should
  routers: number;
  full: number;           // adjacencies that reached Full
  expected: number;       // adjacencies that should
  lsas: number;           // LSAs in the converged database
  problems: string[];     // what fell short, router by router
  notes: string[];        // why routers that share a segment are not neighbours at all
}

/**
 * Where the exchange got to, against where the configuration converges to.
 * Null outside an OSPF run. The routes themselves never depended on it — they
 * are computed from the configuration — so a shortfall here is reported in
 * words rather than left for the routing table to contradict.
 */
export function ospfExchangeOutcome(): OspfExchangeOutcome | null {
  const run = state.simulation.ospfRun;
  if (!run) return null;
  const model = modelOf(run);
  const routers = model.topology.routers;
  const restarted = new Set((model.originated.get(run.restart ?? "") ?? []).map(ospfLsaKey));
  const problems: string[] = [];
  const notes: string[] = [];
  let full = 0, expected = 0;
  for (const router of routers) {
    const me = run.routers[router.device.id];
    for (const nb of router.neighbours) {
      const want: OspfNeighbourState = ospfAdjacencyIsFull(router, nb) ? "full" : "2-way";
      const got = me?.neighbours[neighbourKey(nb.via.name, nb.router.routerIdText)]?.state;
      if (want === "full") expected++;
      if (got === want) { if (want === "full") full++; continue; }
      const cable = nb.via.iface.link ? linkDataBlockReason(nb.via.iface.link) : null;
      problems.push(`${router.device.name}: the adjacency with ${nb.router.device.name} on ${nb.via.name} ${got ? `stopped at ${STATE_TEXT[got]}` : "never started (no Hello arrived)"} — it should reach ${STATE_TEXT[want]}${cable ? `. ${cable}` : ""}`);
    }
    const missing: string[] = [];
    for (const key of model.holders.get(router.device.id) ?? []) {
      const have = me?.lsdb[key];
      if (!have || have.seq < (restarted.has(key) ? RESTART_SEQ : 1)) missing.push(key);
    }
    if (missing.length) {
      const named = model.lsas.filter(lsa => missing.includes(ospfLsaKey(lsa)));
      problems.push(`${router.device.name}: its link-state database lacks ${plural(missing.length, "LSA")} it should hold (${namesOf(named)})`);
    }
    for (const note of ospfAdjacencyNotes(router.device, model.topology)) {
      if (notes.length < 8 && !notes.includes(`${router.device.name}: ${note}`)) notes.push(`${router.device.name}: ${note}`);
    }
  }
  return { ok: problems.length === 0, routers: routers.length, full: full / 2, expected: expected / 2, lsas: model.lsas.length, problems, notes };
}

/** The outcome in words, as the origin's terminal and the console's `run ospf` print it. */
export function ospfOutcomeLines(outcome: OspfExchangeOutcome): string[] {
  const adjacencies = `${outcome.full} of ${outcome.expected} ${outcome.expected === 1 ? "adjacency" : "adjacencies"} Full`;
  const lines: string[] = [];
  if (outcome.ok) {
    lines.push(outcome.expected === 0
      ? `OSPF: ${plural(outcome.routers, "router")} sent Hellos, but no two are neighbours — no adjacency to form.`
      : `OSPF converged: ${plural(outcome.routers, "router")}, ${adjacencies}, every link-state database synchronised (${plural(outcome.lsas, "LSA")}).`);
  } else {
    lines.push(`OSPF exchange incomplete: ${plural(outcome.routers, "router")}, ${adjacencies}.`);
    for (const problem of outcome.problems.slice(0, 8)) lines.push(`  ${problem}`);
    if (outcome.problems.length > 8) lines.push(`  … and ${outcome.problems.length - 8} more`);
    lines.push("  The routing table is computed from the configuration, not from these packets, so `show ip route` still lists the OSPF routes: find what stopped the packets (the Sim Log names each drop).");
  }
  for (const note of outcome.notes) lines.push(`  ${note}`);
  return lines;
}
