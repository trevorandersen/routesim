/**
 * The TCP side of one run: every connection at every device, the programs that
 * hold them, and what the origin's own connection came to.
 *
 * It lives as long as the run does and is never saved. The two ends of a
 * connection share nothing here but `peers`, which is written from the notes on
 * segments already accepted and is read only to report a result.
 * See docs/src/tcp.md.
 */
import type { ConnectionPlan, SimulationState, TcpNoteOnWire } from "./types";
import type { TcpApp } from "./services/tcp-apps";
import { ECHO_PORT, Sender } from "./services/tcp-apps";
import type { Endpoint } from "./transport/endpoint";
import { MSS, isOpen, receiveWindow } from "./transport/tcp";
import { octets } from "./transport/wire";
import type { Connection, Ending, TcpState } from "./transport/tcp";

export interface TcpRun {
  number: number;                              // no two runs have the same; 0 before the first
  endpoints: Map<string, Endpoint>;            // by device
  apps: Map<string, TcpApp>;                   // by connection, as are the rest
  peers: Map<string, string>;                  // the connection at the far end
  macs: Map<string, string>;                   // where an on-link peer's last segment came from
  armed: Map<string, number>;                  // the timer revision last put on the clock
  plan: ConnectionPlan;
  sent: Record<string, number>;                // how many of each piece have gone out ("data": 2)
  lost: string[];                              // the pieces lost because the run was asked to
  flow: Flow | null;
  outcome: TcpOutcome | null;                  // once the run is over
}

/** The connection the run is about. */
export interface Flow {
  client: string;
  server: string | null;                       // the child that accepted it
  connectedAt: number | null;                  // when the client held it to be open
  acceptedAt: number | null;                   // when the server did
}

export const newTcpRun = (plan: ConnectionPlan = {}, number = 0): TcpRun => ({
  number, endpoints: new Map(), apps: new Map(), peers: new Map(), macs: new Map(), armed: new Map(),
  plan: { ...plan, lose: [...(plan.lose ?? [])] }, sent: {}, lost: [], flow: null, outcome: null,
});

let runs = 0;
/** The record of a run that is starting. */
export const startTcpRun = (plan?: ConnectionPlan): TcpRun => newTcpRun(plan, ++runs);

/** One end, for a reader: a copy, with none of its buffers. */
export interface TcpEnd {
  connection: string;
  deviceId: string;
  device: string;
  program: string;
  local: string;
  remote: string;
  state: TcpState;
  ending: Ending | null;
  sent: number;              // octets
  unacknowledged: number;
  received: number;
  early: number;             // octets held behind a gap
  window: number;
  resent: number;            // segments
  timer: { kind: string; at: number } | null;
}

export interface TcpOutcome {
  client: TcpEnd;
  server: TcpEnd | null;     // the other end, as far as it got: null when no SYN was ever taken
  connectedAt: number | null;
  acceptedAt: number | null;
  elapsed: number;           // virtual ms
  lost: string[];
  notLost: string[];         // pieces the run was asked to lose, and never sent
  transfer: { sent: number; delivered: number; complete: boolean; echoed: boolean | null } | null;
}

/** Whether the run was asked to lose this segment (`lose data:2`): each named
 *  piece once, on its first sending, or with `:all` every time. Asked of a
 *  segment as it leaves the host that sent it. */
export function isToBeLost(run: TcpRun, note: TcpNoteOnWire | undefined): boolean {
  const wanted = run.plan.lose;
  if (!note?.piece || !wanted?.length) return false;
  const base = note.piece.split(":")[0];
  if (!wanted.includes(`${base}:all`)) {
    const at = wanted.findIndex(w => (w.includes(":") ? w : `${w}:1`) === note.piece);
    if (at < 0) return false;
    wanted.splice(at, 1);
  }
  run.lost.push(note.piece);
  return true;
}

export function findConnection(run: TcpRun, id: string): Connection | undefined {
  return run.endpoints.get(id.slice(0, id.lastIndexOf("#")))?.connections.find(c => c.id === id);
}

function endOf(run: TcpRun, deviceId: string, c: Connection): TcpEnd {
  return {
    connection: c.id, deviceId, device: run.endpoints.get(deviceId)?.name ?? "", program: run.apps.get(c.id)?.name ?? "",
    local: `${c.local.ip}:${c.local.port}`, remote: `${c.remote.ip}:${c.remote.port}`, state: c.state, ending: c.ending,
    sent: c.totals.sent, unacknowledged: c.sendBuf.length, received: c.totals.received, early: c.early.reduce((n, e) => n + e.data.length, 0),
    window: receiveWindow(c), resent: c.resent, timer: c.timer && { kind: c.timer.kind, at: c.timer.at },
  };
}

/** Every connection of the run, or one device's: what `sockets` and the inspector list. */
export function connectionsOf(run: TcpRun, deviceId?: string): TcpEnd[] {
  return [...run.endpoints.values()].filter(e => !deviceId || e.device === deviceId).flatMap(e => e.connections.map(c => endOf(run, e.device, c)));
}

/** The connection at the far end of this one, once either has heard from the other. */
export function farEndOf(run: TcpRun, end: TcpEnd): TcpEnd | null {
  return connectionsOf(run).find(o => run.peers.get(end.connection) === o.connection || run.peers.get(o.connection) === end.connection) ?? null;
}

/** Whether any connection still has a deadline to meet. One resting in TIME-WAIT has none. */
export function tcpWaiting(run: TcpRun): boolean {
  for (const e of run.endpoints.values()) if (e.connections.some(c => isOpen(c) && c.timer)) return true;
  return false;
}

export function outcomeOf(run: TcpRun, elapsed: number): TcpOutcome | null {
  const ends = connectionsOf(run);
  const client = ends.find(e => e.connection === run.flow?.client);
  if (!client || !run.flow) return null;
  const server = ends.find(e => e.connection === run.flow!.server) ?? farEndOf(run, client);
  const sender = run.apps.get(client.connection), reader = server && run.apps.get(server.connection);
  const echoes = client.remote.endsWith(`:${ECHO_PORT}`);
  return {
    client, server, connectedAt: run.flow.connectedAt, acceptedAt: run.flow.acceptedAt, elapsed, lost: run.lost, notLost: (run.plan.lose ?? []).filter(piece => !piece.endsWith(":all") || !run.lost.some(l => l.split(":")[0] === piece.slice(0, -4))),
    transfer: sender instanceof Sender ? {
      sent: sender.data.length, delivered: reader?.received.length ?? 0,
      complete: reader?.received === sender.data,
      echoed: reader?.name === "echo" || (!reader && echoes) ? sender.received === sender.data : null,
    } : null,
  };
}

/** What stopped the connection, where the two ends know different things. */
export function tcpProblems(o: TcpOutcome): string[] {
  const { client, server } = o;
  if (o.connectedAt == null) {
    if (!server && o.lost.length > client.resent) return [`${client.device} sent its SYN ${client.resent + 1} time${client.resent ? "s" : ""} and had no answer: this run was asked to lose it.`];
    return server && client.ending !== "refused" ? [`${server.device} answered the SYN, but its SYN-ACK never reached ${client.device}: ${server.device} has a half-open connection, and ${client.device} has none.`] : [];
  }
  if (o.acceptedAt == null) {
    return [`Only one end is connected: ${client.device} got the SYN-ACK, so it holds the connection to be open, but ${server?.device ?? "the other end"} never got the ACK that completes it.`];
  }
  if (o.transfer && !o.transfer.complete) return [`${server?.device ?? "The other end"} read ${o.transfer.delivered} of the ${o.transfer.sent} bytes sent.`];
  if (o.transfer?.echoed === false) return [`${server?.device ?? "The other end"} read all ${o.transfer.sent} bytes, but its echo did not all come back.`];
  return [];
}

const count = (n: number, thing: string) => `${n} ${thing}${n === 1 ? "" : "s"}`;

/** What a transfer came to, in a few lines: the terminal, and `run stream`. */
export function streamReport(sim: Pick<SimulationState, "tcp" | "dnsName" | "dnsResolvedIp" | "tcpRefused" | "pingTargetIp" | "tcpTargetPort">): string[] {
  const o = sim.tcp.outcome, to = `${sim.pingTargetIp ?? sim.dnsName ?? "?"} port ${sim.tcpTargetPort ?? "?"}`;
  if (sim.dnsName && !sim.dnsResolvedIp) return [`nc: getaddrinfo for host "${sim.dnsName}" port ${sim.tcpTargetPort ?? "?"}: Name or service not known`];
  if (sim.tcpRefused) return [`nc: connect to ${to} (tcp) failed: Connection refused`];
  if (!o || o.connectedAt == null || !o.transfer) return [`nc: connect to ${to} (tcp) failed: Operation timed out`];
  const { transfer: t, client, server } = o, resent = client.resent + (server?.resent ?? 0);
  return [
    `${t.delivered} of ${count(t.sent, "byte")} delivered to ${server?.device ?? to}${t.echoed ? " and echoed back" : ""} in ${o.elapsed} ms (${count(resent, "retransmission")})`,
    `At the end: ${client.device} ${stateText(client)}${server ? `, ${server.device} ${stateText(server)}` : ""}`,
  ];
}

const ENDINGS: Partial<Record<Ending, string>> = { refused: "refused", reset: "reset by the other end", unreachable: "unreachable", timeout: "gave up: no acknowledgement", stalled: "gave up: no room at the other end", aborted: "lost with its device" };

/** A connection's state, and why it is over when it did not simply close. */
export const stateText = (end: Pick<TcpEnd, "state" | "ending">): string => end.ending && ENDINGS[end.ending] ? `${end.state} (${ENDINGS[end.ending]})` : end.state;

export const neverSent = (pieces: string[]): string => `Not lost, because the run never sent ${pieces.length > 1 ? "them" : "it"}: ${pieces.join(", ")}.`;

/** `ss`: what a host listens on, and its connections in this run (or the last). */
export function socketsText(run: TcpRun, device: { id: string; config?: { openPorts?: number[] } }): string {
  const ports = device.config?.openPorts, rows = [["State", "Unacked", "Local", "Peer", "Program"]];
  if (!Array.isArray(ports)) rows.push(["LISTEN", "", "*:* (any port)", "*:*", ""]);
  else for (const port of ports) rows.push(["LISTEN", "", `*:${port}`, "*:*", ""]);
  for (const end of connectionsOf(run, device.id)) rows.push([stateText(end), `${end.unacknowledged}`, end.local, end.remote, end.program]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => row[i].length)));
  return rows.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

// ─── What a run may be asked for ─────────────────────────────────────────────

const PIECES = /^(syn|syn-ack|ack|data|fin|server-ack|reply|server-fin)(:([1-9]\d*|all))?$/;
const MOST_BYTES = 16384, MOST_SEGMENTS = 64;

/** Check a plan typed by hand, and turn its text into octets. A string says what is wrong with it. */
export function readPlan(options: { text?: string; mss?: string; lose?: string }): ConnectionPlan | string {
  const plan: ConnectionPlan = {};
  if (options.mss != null) {
    plan.mss = Number(options.mss);
    if (!Number.isInteger(plan.mss) || plan.mss < 1 || plan.mss > MSS) return `mss: expected a number of bytes from 1 to ${MSS}, not "${options.mss}".`;
  }
  if (options.lose != null) {
    plan.lose = options.lose.toLowerCase().split(",").filter(Boolean);
    const odd = plan.lose.find(piece => !PIECES.test(piece));
    if (odd != null || !plan.lose.length) return `lose: "${odd ?? ""}" is not a piece of a connection. The client sends syn, ack, data and fin; the server sends syn-ack, server-ack, reply and server-fin. Add :2 for the second, or :all for every one.`;
  }
  if (options.text != null) {
    plan.text = octets(options.text);
    if (plan.text.length > MOST_BYTES) return `stream: at most ${MOST_BYTES} bytes in one run (this is ${plan.text.length}).`;
    const segments = Math.ceil(plan.text.length / (plan.mss ?? MSS));
    if (segments > MOST_SEGMENTS) return `stream: ${segments} segments is more than one run carries (${MOST_SEGMENTS}) — send less, or raise mss.`;
  }
  return plan;
}
