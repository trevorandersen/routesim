/**
 * TCP at a host: the one place where connections (transport/tcp.ts) meet the
 * simulated network. A segment that has arrived goes to its connection; what
 * the connection and its program answer goes out as frames; and what they
 * decided is said in the log. Nothing here decides anything about TCP itself.
 *
 * Handlers never import engine.ts. See docs/src/tcp.md.
 */
import type { Device, DeviceConfig, EthernetFrame, IcmpOriginal, Ipv4Payload, Talk, TcpNoteOnWire, TcpPayload } from "../types";
import { sessionFor, state } from "../state";
import { getDevice } from "../devices";
import { hostRoute } from "../utils";
import { createArpRequest, createTcpSegment } from "../frame";
import { tcpFlagText } from "../transport/wire";
import { ephemeralPort, simRandomInt } from "../prng";
import { findFirstHop } from "../simulation";
import { abandon, abort, connect, departed, flush, has, isLive, isOpen, stopTimer, timerExpired, unreachable, read, write, atEnd, shutdown } from "../transport/tcp";
import type { Address, Connection, Ending, Reaction, Segment, SentSegment, TcpEvent, TcpNote } from "../transport/tcp";
import { deliver, newEndpoint, nextId } from "../transport/endpoint";
import type { Endpoint } from "../transport/endpoint";
import { NO_SERVICE, Netcat, Probe, Sender, WebClient, serviceOn } from "../services/tcp-apps";
import type { NcShell, Stream, TcpApp } from "../services/tcp-apps";
import { acceptsTcp, endServed, listenerOn } from "../listeners";
import { endTalk, showInShell, startTalk, tell } from "../talks";
import type { Shown } from "../talks";
import { findConnection } from "../tcp-run";
import type { TcpRun } from "../tcp-run";
import { logStep, hostHasReturnRoute, hostReplyPath, learnOnLinkArp, holdForArp } from "./shared";
import type { OutgoingFrame } from "./shared";

export type TcpFlow = "tcp" | "http" | "stream" | "live";

// Virtual time. A run with no clock (a port scan) has no timers either: a
// segment lost in it stays lost.
const now = () => state.simulation.clock?.now ?? 0;

const isLocal = (c: Connection) => c.local.ip === c.remote.ip;

function endpointOf(device: Device): Endpoint {
  const { endpoints, number } = state.simulation.tcp;
  let endpoint = endpoints.get(device.id);
  if (!endpoint) endpoints.set(device.id, endpoint = newEndpoint(device.id, device.name, number));
  return endpoint;
}

// ─── What the log says ───────────────────────────────────────────────────────

const PIECE = { "syn": "SYN", "syn-ack": "SYN-ACK", "data": "data", "fin": "FIN", "window": "window probe" } as const;
const seconds = (ms: number) => `${ms / 1000} s`;
const bytes = (from: number, to: number) => to - from === 1 ? `byte ${from}` : `bytes ${from}–${to - 1}`;

function sayNote(device: Device, c: Connection, note: TcpNote): void {
  const peer = `${c.remote.ip}:${c.remote.port}`;
  const say = (text: string) => logStep(device, "sim-tcp", text), warn = (text: string) => logStep(device, "sim-drop", text);
  switch (note.what) {
    case "established": return say(`TCP SYN-ACK from ${peer} — sending ACK (connection established)`);
    case "accepted": return say(`TCP ACK from ${c.remote.ip} — handshake complete`);
    case "syn-again": return say(`TCP SYN from ${peer} again — its SYN-ACK has not got there, sending it again`);
    case "syn-ack-again": return say(`TCP SYN-ACK from ${peer} again — our ACK has not got there, sending it again`);
    case "refused": return warn(`TCP RST from ${peer} — connection refused`);
    case "reset": return warn(`TCP RST from ${peer} — connection reset`);
    case "send": return say(`Sends ${bytes(note.from, note.to)} to ${peer}${note.left ? ` (${note.left} more waiting)` : ""}`);
    case "window-shut": return say(`${peer} has no room (window 0) — ${note.waiting} bytes wait`);
    case "received": return say(`Received ${bytes(note.from, note.to)} — next expected: ${note.expects}`);
    case "gap": return say(`Received ${bytes(note.from, note.to)}, ahead of a gap — kept, still expecting ${note.expects}`);
    case "filled": return say(`Received ${bytes(note.from, note.to)}, which fills the gap — next expected: ${note.expects}`);
    case "duplicate": return say(`Already has these bytes — acknowledged again, next expected: ${note.expects}`);
    case "no-room": return warn(`No room for this segment — dropped, still expecting ${note.expects}`);
    case "acknowledged": if (c.totals.sent) say(`${peer} has everything before byte ${note.upTo}${note.left ? ` (${note.left} bytes still to be acknowledged)` : ""}`); return;
    case "fin-sent": return say(`Sends FIN to ${peer}: it has nothing more to send`);
    case "fin-early": return say(`TCP FIN from ${peer} is here before all the bytes it follows — still expecting ${note.expects}`);
    case "fin-heard": return say(`TCP FIN from ${peer}: it has nothing more to send — now ${note.state}`);
    case "fin-acknowledged": return say(`${peer} acknowledged our FIN — now ${note.state}`);
    case "resend": return say(`No acknowledgement after ${seconds(note.waited)} — sends ${note.piece === "data" ? bytes(note.from, note.to) : `the ${PIECE[note.piece]}`} again (try ${note.attempt}; the next wait is ${seconds(note.next)})`);
    case "probe": return say(`Window still 0 after ${seconds(note.waited)} — sends one byte to ask whether there is room`);
    case "gave-up": return say(`No acknowledgement of its ${PIECE[note.piece]} after ${note.tries} tries — gives up on ${peer}`);
    case "unexpected": return warn(`TCP ${tcpFlagText(note.flags)} from ${peer} has no meaning in ${c.state} — not acted on`);
  }
}

// ─── A connection and its program ────────────────────────────────────────────

const reactionFor = (device: Device, about: () => Connection | undefined): Reaction => ({
  segments: [], events: [],
  note: note => { const c = about(); if (c && !isLocal(c)) sayNote(device, c, note); },
});

function streamOf(device: Device, c: Connection, out: Reaction): Stream {
  return {
    write: data => write(c, data), read: () => read(c), atEnd: () => atEnd(c), finish: () => shutdown(c),
    abort: () => abort(c, out), ending: () => c.ending,
    say: (kind, text) => { if (!isLocal(c)) logStep(device, kind, text); },
  };
}

// Tell the program what happened, then send whatever that made ready. An
// acknowledgement goes with the program's answer when it has one.
function settle(device: Device, c: Connection, out: Reaction): SentSegment[] {
  const app = state.simulation.tcp.apps.get(c.id);
  for (const event of out.events.splice(0)) {
    report(device, c, event);
    app?.react(event, streamOf(device, c, out));
    if (app) reportResponse(device, c, app);
  }
  flush(c, now(), out);
  return out.segments.splice(0);
}

// What the run says of its own connection (sim.tcpSuccess and the rest) is read
// off the two ends as they change. It is open when both of them hold it to be:
// the client's word alone is not enough.
function report(device: Device, c: Connection, event: TcpEvent): void {
  const sim = state.simulation, run = sim.tcp, flow = run.flow;
  if (!flow) return;
  if (event === "connected" && c.id === flow.client) {
    flow.connectedAt = now();
    sim.pingResponderIp = c.remote.ip;
  }
  if (event === "accepted" && run.peers.get(c.id) === flow.client) {
    flow.server = c.id;
    flow.acceptedAt = now();
    sim.responderId = device.id;
    sim.tcpSuccess = true;
  }
}

function reportResponse(device: Device, c: Connection, app: TcpApp): void {
  const sim = state.simulation;
  if (!(app instanceof WebClient) || !app.response || sim.httpStatus != null || c.id !== sim.tcp.flow?.client) return;
  const { status, statusText, title } = app.response;
  sim.httpStatus = status ?? null;
  sim.httpStatusText = statusText ?? null;
  sim.httpServerTitle = title ?? null;
  sim.httpSuccess = (status ?? 0) >= 200 && (status ?? 0) < 300;
  if (!isLocal(c)) logStep(device, "sim-tcp", `HTTP ${status} ${statusText} from ${c.remote.ip}`);
}

// ─── Out ─────────────────────────────────────────────────────────────────────

// The note that goes beside a segment (see TcpNoteOnWire): who sent it, and for
// the run's own connection which piece it is.
function noteFor(device: Device, c: Connection, s: SentSegment): TcpNoteOnWire {
  const { flow, peers, sent } = state.simulation.tcp;
  const note: TcpNoteOnWire = { by: device.id, conn: c.id, iss: c.iss, ...(c.irs != null ? { irs: c.irs } : {}), ...(s.again ? { again: true } : {}) };
  const client = c.id === flow?.client;
  if (!client && (!flow || peers.get(c.id) !== flow.client)) return note;
  const base = has(s.flags, "syn") ? s.flags : has(s.flags, "fin") ? (client ? "fin" : "server-fin") : s.data ? (client ? "data" : "reply") : has(s.flags, "rst") ? "rst" : client ? "ack" : "server-ack";
  if (!s.again) sent[base] = (sent[base] ?? 0) + 1;
  note.piece = s.again ? base : `${base}:${sent[base]}`;
  return note;
}

// Put one segment on its way: to the peer or the gateway, as for any other
// packet a host sends, or behind an ARP request when that address is not known.
// `from` is the neighbour a segment being answered came in by.
function sendSegment(device: Device, local: Address, remote: Address, s: Segment, note: TcpNoteOnWire, ingressMac: string | null, from: string | null, outgoing: OutgoingFrame[]): "sent" | "held" | "lost" {
  const config: DeviceConfig = device.config;
  const frame = (dstMac: string) => createTcpSegment(config.macAddress || "", dstMac, local.ip, remote.ip, local.port, remote.port, s.flags, 64, null,
    { seq: s.seq, ack: s.ack, window: s.window, data: s.data, note });
  const what = `TCP ${tcpFlagText(s.flags)}`;
  if (!from) {
    const hop = findFirstHop(device);
    if ("blocked" in hop) { logStep(device, "sim-drop", `Network is unreachable (${hop.blocked}) — ${what} not sent`); return "lost"; }
    from = hop.peerId;
  }
  let path = hostReplyPath(config, remote.ip, ingressMac ?? "");
  if (ingressMac == null && "dstMac" in path) {
    const route = hostRoute(config, remote.ip);
    const next = route.via === "gateway" ? route.nextHop : remote.ip;
    const entry = (config.arpTable || []).find(e => e.ipv4Address === next);
    path = entry ? { dstMac: entry.macAddress } : { arpFor: next };
  }
  if ("drop" in path) { logStep(device, "sim-drop", path.drop); return "lost"; }
  if ("dstMac" in path) { outgoing.push({ frame: frame(path.dstMac), toDeviceId: from }); return "sent"; }
  const asked = holdForArp(`${device.id}:${path.arpFor}`, frame("00:00:00:00:00:00"));
  // One question serves everything waiting; a retransmission asks it again.
  if (asked && !note.again) return "held";
  if (ingressMac != null) logStep(device, "sim-arp", `Reply must go via the gateway — sending ARP Request for ${path.arpFor}`);
  outgoing.push({ frame: createArpRequest(config.macAddress || "", config.ipv4Address || "", path.arpFor, null), toDeviceId: from });
  return "held";
}

function transmit(device: Device, c: Connection, segments: SentSegment[], from: string | null, outgoing: OutgoingFrame[]): void {
  const run = state.simulation.tcp;
  let held = false;
  for (const s of segments) held = sendSegment(device, c.local, c.remote, s, noteFor(device, c, s), run.macs.get(c.id) ?? null, from, outgoing) === "held" || held;
  if (held) stopTimer(c);   // timed from when it leaves (segmentLeft), not while it waits for an address
  arm(device, c);
}

function arm(device: Device, c: Connection): void {
  const { clock, tcp } = state.simulation;
  if (!clock || !c.timer || tcp.armed.get(c.id) === c.timer.revision) return;
  tcp.armed.set(c.id, c.timer.revision);
  clock.expires(c.timer.at, { device: device.id, connection: c.id, revision: c.timer.revision });
}

/** A frame that waited for an ARP reply is leaving now. */
export function segmentLeft(device: Device, frame: EthernetFrame): void {
  const tcp = frame.payload.type === "ipv4" ? frame.payload.payload : null;
  if (tcp?.type !== "tcp" || !tcp.note?.conn) return;
  const c = findConnection(state.simulation.tcp, tcp.note.conn);
  if (c) { departed(c, now()); arm(device, c); }
}

// ─── In ──────────────────────────────────────────────────────────────────────

const listens = (device: Device, port: number) => !!listenerOn(device.id, "tcp", port) || acceptsTcp(device, port);

// The program that takes a new connection: the `nc -l` on that port, if there
// is one. What it shows goes to its own shell, unless the run only observes.
function programFor(device: Device, c: Connection): TcpApp {
  const port = c.local.port, listener = listenerOn(device.id, "tcp", port), sim = state.simulation;
  if (!listener) return serviceOn(port, device.config, device.name);
  if (sim.headless) return new Netcat({ show: () => {} }, true);
  const ended = () => { const session = sessionFor(device.id); if (session) endServed(session, listener); };
  const show = shower(device);
  const taken = () => { if (!listener.keep) listener.client = c.id; };
  if (!sim.talks) return new Netcat({ opened: taken, show, exited: ended }, true);
  let talk: Talk | null = null;
  return new Netcat({
    opened: () => {
      taken();
      talk = startTalk({ deviceId: device.id, protocol: "tcp", port, peer: c.remote, connection: c.id, listener, open: true });
      tell(talk, "muted", `${c.remote.ip} has connected, from port ${c.remote.port}. ${listener.background ? "This nc is in the background: it shows what arrives, and takes no typing." : "What you type goes to it."}`);
    },
    show,
    exited: ending => { if (talk) endTalk(talk, ending && ending !== "closed" ? "error" : "muted", howItEnded(c, ending, true)); ended(); },
  }, true);
}

function shower(device: Device): NcShell["show"] {
  let shown: Shown | null = null;
  return data => { shown = showInShell(device.id, data, shown); };
}

// The `nc` that opens a connection in a live run, and the shell it is in.
function talkingClient(device: Device, c: Connection): TcpApp {
  const run = state.simulation.tcp;
  const talk = startTalk({ deviceId: device.id, protocol: "tcp", port: c.local.port, peer: c.remote, connection: c.id, listener: null });
  return new Netcat({
    opened: () => {
      talk.open = true;
      const [far, there] = [...run.apps].find(([id]) => run.peers.get(id) === c.id) ?? [];
      const unread = there?.name === NO_SERVICE && far ? `\nNo program there reads port ${c.remote.port}, so nobody will see it: "nc -l ${c.remote.port}" has to be running first.` : "";
      tell(talk, "muted", `Connected to ${c.remote.ip} port ${c.remote.port}. What you type goes there. Ctrl+D: nothing more to send. Ctrl+C: end nc.${unread}`);
    },
    show: shower(device),
    peerFinished: () => tell(talk, "muted", `${c.remote.ip} has nothing more to send (FIN). This end is still open: Ctrl+D closes it.`),
    exited: ending => endTalk(talk, ending && ending !== "closed" ? "error" : "muted", howItEnded(c, ending, talk.open)),
  }, false);
}

const WHY: Record<Ending, string> = { closed: "", refused: "Connection refused", unreachable: "No route to host", timeout: "Operation timed out", stalled: "Operation timed out", reset: "Connection reset by the other end", aborted: "Network is down" };

function howItEnded(c: Connection, ending: Ending | null, wasOpen: boolean): string {
  if (!ending || ending === "closed") return "Both ends have finished: the connection is closed.";
  if (!wasOpen) return `nc: connect to ${c.remote.ip} port ${c.remote.port} (tcp) failed: ${WHY[ending]}`;
  if (ending === "timeout" || ending === "stalled") return "nc: Operation timed out: what was sent was never acknowledged, so the connection is given up";
  return ending === "aborted" ? "nc: this end of the connection is gone, and the other end has not been told" : `nc: ${WHY[ending]}`;
}

interface Taken { connection: Connection | null; why?: "closed" | "unknown" | "full"; segments: SentSegment[] }

function take(device: Device, local: Address, remote: Address, s: Segment, note: TcpNoteOnWire | undefined): Taken {
  const run = state.simulation.tcp, endpoint = endpointOf(device);
  let c: Connection | undefined = endpoint.connections.find(o => isOpen(o) && o.local.port === local.port && o.local.ip === local.ip && o.remote.port === remote.port && o.remote.ip === remote.ip);
  const out = reactionFor(device, () => c);
  const got = deliver(endpoint, local, remote, s, now(), { listens: port => listens(device, port), iss: () => simRandomInt(0, 0x100000000) }, out);
  if (got.to === "nobody") return { connection: null, why: got.why, segments: got.reset ? [got.reset] : [] };
  c = got.connection;
  if (got.to === "new") run.apps.set(c.id, programFor(device, c));
  if (note?.conn) run.peers.set(c.id, note.conn);
  return { connection: c, segments: settle(device, c, out) };
}

/** A TCP segment addressed to this host has arrived. */
export function receiveTcp(device: Device, ipv4: Ipv4Payload, tcp: TcpPayload, frame: EthernetFrame, fromDeviceId: string | null, outgoing: OutgoingFrame[]): void {
  const sim = state.simulation, config = device.config;
  const local = { ip: ipv4.dstIp, port: tcp.dstPort }, remote = { ip: ipv4.srcIp, port: tcp.srcPort };
  if (tcp.flags === "syn") {
    if (!hostHasReturnRoute(config, ipv4.srcIp)) {
      logStep(device, "sim-drop", `Cannot answer ${ipv4.srcIp} — no route (no default gateway)`);
      return;
    }
    learnOnLinkArp(config, ipv4.srcIp, frame.srcMac);
  }
  const known = sim.tcp.endpoints.get(device.id)?.connections.length ?? 0;
  const { connection: c, why, segments } = take(device, local, remote, tcp, tcp.note);
  if (!c) {
    const peer = `${remote.ip}:${remote.port}`;
    if (why === "closed") logStep(device, "sim-drop", `TCP SYN on closed port ${local.port} — sending RST`);
    else if (why === "full") logStep(device, "sim-drop", `TCP SYN on port ${local.port} — no room for another connection, dropped`);
    else if (segments.length) logStep(device, "sim-drop", `TCP ${tcpFlagText(tcp.flags)} from ${peer} belongs to no connection here — sending RST`);
    for (const s of segments) sendSegment(device, local, remote, s, { by: device.id }, frame.srcMac, fromDeviceId, outgoing);
    return;
  }
  sim.tcp.macs.set(c.id, frame.srcMac);
  if (tcp.flags === "syn" && sim.tcp.endpoints.get(device.id)!.connections.length > known) logStep(device, "sim-tcp", `TCP SYN on port ${local.port} — sending SYN-ACK`);
  if (c.id === sim.tcp.flow?.client && c.ending === "refused" && !sim.tcpRefused) {
    sim.tcpRefused = true;
    sim.refusedBy = tcp.note?.by ?? null;   // null: a filter on the way answered in the other end's name
  }
  transmit(device, c, segments, fromDeviceId, outgoing);
}

/** An ICMP Destination Unreachable about one of this host's own SYNs: the attempt is over. */
export function tcpUnreachable(device: Device, quoted: IcmpOriginal | undefined): void {
  if (quoted?.proto !== "tcp") return;
  const c = state.simulation.tcp.endpoints.get(device.id)?.connections.find(o => isOpen(o) && o.local.port === quoted.flowId && o.remote.ip === quoted.dstIp && o.remote.port === quoted.dstPort);
  if (!c) return;
  const out = reactionFor(device, () => c);
  unreachable(c, out);
  settle(device, c, out);
}

// ─── Timers ──────────────────────────────────────────────────────────────────

/** Whether an expiry still means anything: the segment it waited on may have been acknowledged since. */
export const timerIsLive = (due: { connection: string; revision: number }): boolean => {
  const c = findConnection(state.simulation.tcp, due.connection);
  return !!c && isLive(c, due.revision);
};

export function tcpTimerExpired(device: Device, connection: string): OutgoingFrame[] {
  const c = findConnection(state.simulation.tcp, connection)!;
  const outgoing: OutgoingFrame[] = [], out = reactionFor(device, () => c);
  timerExpired(c, now(), out);
  transmit(device, c, settle(device, c, out), null, outgoing);
  return outgoing;
}

/** Nobody answered the ARP request a segment was waiting behind: an opening fails, and an open connection times it from here. */
export function noAddressFor(device: Device, connection: string | undefined): void {
  const c = connection && findConnection(state.simulation.tcp, connection);
  if (!c || !isOpen(c)) return;
  const out = reactionFor(device, () => c);
  if (c.state === "SYN-SENT") { unreachable(c, out); settle(device, c, out); return; }
  departed(c, now());
  arm(device, c);
}

/** Ctrl+C before there was an answer: the attempt is dropped, and whatever still comes for it is refused. */
export function giveUpOpening(connection: string): void {
  const c = findConnection(state.simulation.tcp, connection);
  if (c?.state === "SYN-SENT") abandon(c);
}

/** Let the program at this end of a connection do something of its own accord, and send what comes of it. */
export function withProgram(device: Device, connection: string, act: (app: TcpApp) => void): OutgoingFrame[] {
  const run = state.simulation.tcp, c = findConnection(run, connection), app = run.apps.get(connection);
  if (!c || !app || !isOpen(c)) return [];
  const outgoing: OutgoingFrame[] = [], out = reactionFor(device, () => c);
  act(app);
  app.push(streamOf(device, c, out));
  const segments = settle(device, c, out);
  if (isLocal(c)) passToSelf(device, c, segments); else transmit(device, c, segments, null, outgoing);
  return outgoing;
}

/** A device that has lost its power, its address or its place in the network has lost its connections too. True if any was lost. */
export function dropLostConnections(): boolean {
  let any = false;
  for (const [id, endpoint] of state.simulation.tcp.endpoints) {
    const device = getDevice(id);
    const lost = endpoint.connections.filter(c => isOpen(c) && (!device || device.poweredOff || device.config?.ipv4Address !== c.local.ip));
    if (!lost.length) continue;
    any = true;
    for (const c of lost) {
      abandon(c);
      const app = state.simulation.tcp.apps.get(c.id);
      if (app instanceof Netcat) app.exit("aborted");
    }
    if (device) logStep(device, "sim-drop", `${device.poweredOff ? `${device.name} is powered off — ` : `${device.name}'s address has changed — `}its TCP connection${lost.length > 1 ? "s are" : " is"} gone, and nobody has been told`);
  }
  return any;
}

// ─── Opening one ─────────────────────────────────────────────────────────────

function clientProgram(flow: TcpFlow, run: TcpRun, ip: string, device: Device, c: Connection): TcpApp {
  const sim = state.simulation;
  if (flow === "live") return talkingClient(device, c);
  return flow === "http" ? new WebClient(sim.httpPath, sim.dnsName || ip) : flow === "stream" ? new Sender(run.plan.text ?? "") : new Probe();
}

/** Open the connection this run is about, or (`joining`, from that port) one more in a live run. Returns the frames that start it. */
export function openConnection(device: Device, ip: string, port: number, flow: TcpFlow, joining: number | null = null): EthernetFrame[] {
  const sim = state.simulation, run = sim.tcp, own = device.config.ipv4Address || "";
  let srcPort = joining ?? run.plan.srcPort ?? ephemeralPort();
  if (srcPort === port && run.plan.srcPort == null && joining == null) srcPort = srcPort > 1024 ? srcPort - 1 : srcPort + 1;   // a port cannot call itself
  const endpoint = endpointOf(device);
  const c = connect(nextId(endpoint), { ip: own, port: srcPort }, { ip, port }, simRandomInt(0, 0x100000000), run.plan.mss);
  endpoint.connections.push(c);
  run.apps.set(c.id, clientProgram(flow, run, ip, device, c));
  if (joining == null) run.flow = { client: c.id, server: null, connectedAt: null, acceptedAt: null };
  const segments = settle(device, c, reactionFor(device, () => c));
  if (isLocal(c)) { talkToSelf(device, c, segments, flow); return []; }
  const outgoing: OutgoingFrame[] = [];
  transmit(device, c, segments, null, outgoing);
  return outgoing.map(o => o.frame);
}

// Segments from one end of a host's connection to itself, straight to the other, and what they bring back.
function passToSelf(device: Device, c: Connection, sent: SentSegment[]): void {
  const queue = sent.map(s => ({ from: c.local, to: c.remote, s, conn: c.id as string | undefined }));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { from, to, s, conn } = next;
    const { connection, segments } = take(device, to, from, s, conn ? { by: device.id, conn } : undefined);
    queue.push(...segments.map(reply => ({ from: to, to: from, s: reply, conn: connection?.id })));
  }
}

// A host connecting to its OWN address: the same two ends, and the same
// programs, with the segments passed straight from one to the other. Nothing
// goes on the wire, so nothing can be lost and it takes no time (review D14).
function talkToSelf(device: Device, client: Connection, opening: SentSegment[], flow: TcpFlow): void {
  const sim = state.simulation, port = client.remote.port;
  passToSelf(device, client, opening);
  const own = `${client.local.ip} is this host's own address`;
  if (client.ending === "refused") {
    sim.tcpRefused = true;
    sim.refusedBy = device.id;
    logStep(device, "sim-drop", `${own}, and port ${port} on it is closed — connection refused by ${device.name} itself, nothing is sent on the wire`);
    return;
  }
  logStep(device, "sim-tcp", `${own} — connected to port ${port} on ${device.name} itself, nothing is sent on the wire`);
  if (flow === "http") {
    if (sim.httpStatus != null) logStep(device, "sim-tcp", `HTTP GET ${sim.httpPath} → ${sim.httpStatus} ${sim.httpStatusText}, from ${device.name} itself`);
    else logStep(device, "sim-drop", `HTTP GET ${sim.httpPath} on port ${port} — no web service (no response)`);
  }
}
