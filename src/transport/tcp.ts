/**
 * One end of one TCP connection (RFC 9293, a documented teaching subset).
 *
 * A `Connection` knows only what this end has sent and received. It is given a
 * segment, a write, a close or an expired timer, and answers with the segments
 * to send, the events its application should hear about, and notes saying what
 * it decided. It never sees the other end, the network, the clock or a device:
 * time is a number it is handed. That is what lets the two ends disagree, which
 * is the lesson (tests/architecture.test.ts keeps it so).
 * See docs/src/tcp.md.
 */
import type { TcpFlags } from "../types";

// ─── Teaching defaults ───────────────────────────────────────────────────────

export const MSS = 512;               // octets of data in one segment
export const BUFFER = 8192;           // send buffer, and receive buffer (so the largest window)
export const MAX_IN_FLIGHT = 4;       // full segments outstanding, whatever the peer's window (no congestion control)
export const RTO_MS = 1000;           // first retransmission timeout; doubles on each expiry
export const MAX_RETRIES = 3;         // retransmissions of one range before giving up
export const MAX_PROBES = 10;         // zero-window probes before giving up on a reader that never reads
export const TIME_WAIT_MS = 60_000;   // 2 × MSL

// ─── Sequence numbers: 32 bits, wrapping ─────────────────────────────────────

export const seqAdd = (seq: number, n: number): number => (seq + n) >>> 0;
/** How far `a` is past `b`: negative when it is behind. Right for distances under 2^31. */
export const seqDiff = (a: number, b: number): number => (a - b) | 0;

// ─── Shapes ──────────────────────────────────────────────────────────────────

export interface Address { ip: string; port: number }

/** Data is a string of octets, one character (0–255) each: see octets() in wire.ts. */
export interface Segment { flags: TcpFlags; seq: number; ack: number; window: number; data: string }

export type TcpState = "SYN-SENT" | "SYN-RECEIVED" | "ESTABLISHED" | "FIN-WAIT-1" | "FIN-WAIT-2" | "CLOSE-WAIT" | "CLOSING" | "LAST-ACK" | "TIME-WAIT" | "CLOSED";

/** Why a connection is over, when it did not simply close. */
export type Ending = "closed" | "refused" | "reset" | "unreachable" | "timeout" | "stalled" | "aborted";

export type TimerKind = "retransmit" | "persist";
/** Never cancelled in the queue: an expiry whose revision is out of date is stale. */
export interface Timer { kind: TimerKind; at: number; revision: number }

export interface Connection {
  readonly id: string;
  readonly opener: "active" | "passive";
  readonly local: Address;
  readonly remote: Address;
  readonly mss: number;
  state: TcpState;
  ending: Ending | null;
  // What this end sends.
  readonly iss: number;       // its own initial sequence number
  una: number;                // the oldest sequence number not yet acknowledged
  nxt: number;                // the next one to send
  max: number;                // the highest ever sent (a zero-window probe can pull `nxt` back)
  sendBuf: string;            // octets written and not yet acknowledged, the first at `bufSeq`
  bufSeq: number;
  fin: "none" | "wanted" | "sent" | "acked";
  peerWindow: number;
  wl1: number;                // the segment that last set peerWindow (its seq and ack)
  wl2: number;
  // What it has received.
  irs: number | null;         // the peer's initial sequence number, once heard
  rcvNxt: number;             // the next octet it expects
  recvBuf: string;            // octets in order, waiting for the application to read them
  early: { seq: number; data: string }[];   // octets that arrived ahead of a gap, in order
  peerFin: number | null;     // the sequence number of the peer's FIN, once seen
  advertised: number;         // the window last sent
  // What it owes.
  ackDue: boolean;
  timer: Timer | null;
  revision: number;
  rto: number;
  retries: number;
  probes: number;
  resent: number;             // retransmissions made in all
  quietUntil: number | null;  // TIME-WAIT: when the connection may be forgotten
  totals: { sent: number; received: number };   // octets first sent, and octets accepted in order
}

/** What the application is told. Each is told once. */
export type TcpEvent = "connected" | "accepted" | "readable" | "writable" | "eof" | "ended";

/** What this end decided, for the log. Sequence numbers are relative to the sender's initial one. */
export type TcpNote =
  | { what: "syn-again" }
  | { what: "established" }
  | { what: "syn-ack-again" }
  | { what: "accepted" }
  | { what: "refused" }
  | { what: "reset" }
  | { what: "send"; from: number; to: number; left: number }
  | { what: "window-shut"; waiting: number }
  | { what: "received"; from: number; to: number; expects: number }
  | { what: "gap"; from: number; to: number; expects: number }
  | { what: "filled"; from: number; to: number; expects: number }
  | { what: "duplicate"; expects: number }
  | { what: "no-room"; expects: number }
  | { what: "acknowledged"; upTo: number; left: number }
  | { what: "fin-sent"; seq: number }
  | { what: "fin-early"; expects: number }
  | { what: "fin-heard"; seq: number; state: TcpState }
  | { what: "fin-acknowledged"; state: TcpState }
  | { what: "resend"; piece: "syn" | "syn-ack" | "data" | "fin"; from: number; to: number; waited: number; attempt: number; next: number }
  | { what: "probe"; seq: number; waited: number }
  | { what: "gave-up"; piece: "syn" | "syn-ack" | "data" | "fin" | "window"; tries: number }
  | { what: "unexpected"; flags: TcpFlags };

/** What a call produced. Notes are told as they happen, so they fall in order with the application's own. */
export interface Reaction { segments: SentSegment[]; events: TcpEvent[]; note(note: TcpNote): void }
export interface SentSegment extends Segment { again?: true }

export const has = (flags: TcpFlags, bit: "syn" | "ack" | "fin" | "rst"): boolean => flags === bit || flags.startsWith(`${bit}-`) || flags.endsWith(`-${bit}`);

/** The sequence space a segment takes up: its octets, and one each for SYN and FIN. */
export const span = (s: Pick<Segment, "flags" | "data">): number => s.data.length + (has(s.flags, "syn") ? 1 : 0) + (has(s.flags, "fin") ? 1 : 0);

/** The reset that answers a segment no connection here takes (RFC 9293 §3.10.7.1); null for a reset. */
export function resetFor(s: Segment): Segment | null {
  if (has(s.flags, "rst")) return null;
  return has(s.flags, "ack") ? { flags: "rst", seq: s.ack, ack: 0, window: 0, data: "" }
    : { flags: "rst-ack", seq: 0, ack: seqAdd(s.seq, span(s)), window: 0, data: "" };
}

export const isOpen = (c: Connection): boolean => c.state !== "CLOSED";
export const receiveWindow = (c: Connection): number => Math.max(0, BUFFER - c.recvBuf.length - c.early.reduce((n, e) => n + e.data.length, 0));

const relative = (c: Connection, seq: number) => seqDiff(seq, c.iss);
const theirs = (c: Connection, seq: number) => seqDiff(seq, c.irs ?? 0);

// ─── Opening ─────────────────────────────────────────────────────────────────

function create(id: string, opener: "active" | "passive", local: Address, remote: Address, iss: number, mss: number): Connection {
  return {
    id, opener, local, remote, mss, state: opener === "active" ? "SYN-SENT" : "SYN-RECEIVED", ending: null,
    iss, una: iss, nxt: iss, max: iss, sendBuf: "", bufSeq: seqAdd(iss, 1), fin: "none", peerWindow: 0, wl1: 0, wl2: 0,
    irs: null, rcvNxt: 0, recvBuf: "", early: [], peerFin: null, advertised: BUFFER,
    ackDue: false, timer: null, revision: 0, rto: RTO_MS, retries: 0, probes: 0, resent: 0, quietUntil: null, totals: { sent: 0, received: 0 },
  };
}

/** An active open. `flush` sends the SYN. */
export function connect(id: string, local: Address, remote: Address, iss: number, mss = MSS): Connection {
  return create(id, "active", local, remote, iss >>> 0, mss);
}

/** The child a listener makes for an opening SYN. `flush` sends the SYN-ACK. */
export function accept(id: string, local: Address, remote: Address, iss: number, syn: Segment, mss = MSS): Connection {
  const c = create(id, "passive", local, remote, iss >>> 0, mss);
  c.irs = syn.seq;
  c.rcvNxt = seqAdd(syn.seq, 1);
  c.peerWindow = syn.window;
  c.wl1 = syn.seq;
  return c;
}

// ─── What the application asks for ───────────────────────────────────────────

/** Queue octets to send. Returns how many were taken: the buffer may have room for only some. */
export function write(c: Connection, data: string): number {
  if (!isOpen(c) || c.fin !== "none") return 0;
  const taken = Math.min(data.length, BUFFER - c.sendBuf.length);
  if (taken > 0) c.sendBuf += data.slice(0, taken);
  return Math.max(0, taken);
}

/** Take up to `max` octets that have arrived in order. */
export function read(c: Connection, max = Infinity): string {
  const data = c.recvBuf.slice(0, max);
  c.recvBuf = c.recvBuf.slice(data.length);
  // Say so when reading makes room in a window the peer was last told was (nearly) shut.
  if (data && c.advertised < c.mss && receiveWindow(c) >= Math.min(c.mss, BUFFER / 2)) c.ackDue = true;
  return data;
}

/** No more to send. What is queued goes first, then the FIN; the other direction stays open. */
export function shutdown(c: Connection): void {
  if (isOpen(c) && c.fin === "none") c.fin = "wanted";
}

/** Nothing left for the application: the peer has finished and everything has been read. */
export const atEnd = (c: Connection): boolean => c.peerFin != null && seqDiff(c.rcvNxt, c.peerFin) > 0 && !c.recvBuf;

// ─── A segment arrives ───────────────────────────────────────────────────────

export function receive(c: Connection, s: Segment, now: number, out: Reaction): void {
  if (c.state === "CLOSED") return;
  if (c.state === "SYN-SENT") { receiveInSynSent(c, s, out); return; }

  // A listener's child hears its SYN again: the SYN-ACK was lost, or is late.
  if (c.state === "SYN-RECEIVED" && s.flags === "syn" && s.seq === c.irs) {
    out.note({ what: "syn-again" });
    if (c.nxt !== c.iss) { resend(c, out); stopTimer(c); }   // (flush times it from now)
    return;
  }

  const window = receiveWindow(c);
  const start = seqDiff(s.seq, c.rcvNxt), end = start + span(s);
  const acceptable = span(s) === 0 ? (window === 0 ? start === 0 : start >= 0 && start < window)
    : window > 0 && start < window && end > 0;

  if (has(s.flags, "rst")) {
    if (start !== 0) return;                       // out of the blue: not believed (RFC 5961)
    out.note({ what: "reset" });
    finish(c, "reset", out);
    return;
  }
  if (!acceptable) {
    c.ackDue = true;                               // whatever it is, say what is expected here
    if (has(s.flags, "syn")) out.note({ what: "syn-ack-again" });
    else if (span(s) === 0) { c.ackDue = false; return; }     // an old pure ACK: never answer an ACK with an ACK
    else out.note(end <= 0 ? { what: "duplicate", expects: theirs(c, c.rcvNxt) } : { what: "no-room", expects: theirs(c, c.rcvNxt) });
    // With the window shut, a segment in the right place still carries a good acknowledgement.
    if (start === 0 && has(s.flags, "ack") && !has(s.flags, "syn")) acknowledge(c, s, now, out);
    return;
  }
  if (has(s.flags, "syn")) { c.ackDue = true; out.note({ what: "unexpected", flags: s.flags }); return; }
  if (!has(s.flags, "ack")) return;

  if (c.state === "SYN-RECEIVED") {
    if (seqDiff(s.ack, c.una) <= 0 || seqDiff(s.ack, c.max) > 0) { out.segments.push(resetFor(s)!); return; }
    c.state = "ESTABLISHED";
    c.peerWindow = s.window; c.wl1 = s.seq; c.wl2 = s.ack;
    progress(c, s.ack);
    out.note({ what: "accepted" });
    out.events.push("accepted");
  } else {
    acknowledge(c, s, now, out);
    if (!isOpen(c)) return;
  }
  if (s.data) take(c, s, start, window, out);
  if (has(s.flags, "fin")) {
    if (c.peerFin == null && c.rcvNxt !== seqAdd(s.seq, s.data.length)) out.note({ what: "fin-early", expects: theirs(c, c.rcvNxt) });
    c.peerFin ??= seqAdd(s.seq, s.data.length);
    c.ackDue = true;
  }
  hearFin(c, now, out);
}

function receiveInSynSent(c: Connection, s: Segment, out: Reaction): void {
  const ours = has(s.flags, "ack") && s.ack === c.max && c.max !== c.iss;
  if (has(s.flags, "ack") && !ours) { const reset = resetFor(s); if (reset) out.segments.push(reset); return; }
  if (has(s.flags, "rst")) {
    if (!ours) return;
    out.note({ what: "refused" });
    finish(c, "refused", out);
    return;
  }
  if (s.flags !== "syn-ack") { out.note({ what: "unexpected", flags: s.flags }); return; }   // simultaneous open is not modelled
  c.irs = s.seq;
  c.rcvNxt = seqAdd(s.seq, 1);
  c.peerWindow = s.window; c.wl1 = s.seq; c.wl2 = s.ack;
  progress(c, s.ack);
  c.state = "ESTABLISHED";
  c.ackDue = true;
  out.note({ what: "established" });
  out.events.push("connected");
}

/** Everything up to `ack` has arrived: forget it, and start the clock afresh on what has not. */
function progress(c: Connection, ack: number): void {
  c.una = ack;
  if (seqDiff(ack, c.nxt) > 0) c.nxt = ack;
  const done = Math.min(Math.max(0, seqDiff(ack, c.bufSeq)), c.sendBuf.length);
  c.sendBuf = c.sendBuf.slice(done);
  c.bufSeq = seqAdd(c.bufSeq, done);
  c.rto = RTO_MS;
  c.retries = 0;
  stopTimer(c);
}

function acknowledge(c: Connection, s: Segment, now: number, out: Reaction): void {
  if (seqDiff(s.ack, c.max) > 0) { c.ackDue = true; return; }     // for something never sent
  const advance = seqDiff(s.ack, c.una);
  if (advance < 0) return;                                        // old news
  if (seqDiff(s.seq, c.wl1) > 0 || (s.seq === c.wl1 && seqDiff(s.ack, c.wl2) >= 0)) {
    const wasShut = c.peerWindow === 0;
    c.peerWindow = s.window; c.wl1 = s.seq; c.wl2 = s.ack;
    if (wasShut) {
      c.probes = s.window ? 0 : c.probes;
      c.retries = 0;
      // A probe the shut window turned away goes again with the rest, not a timeout later.
      if (s.window > 0 && advance === 0 && c.fin !== "sent") { c.nxt = c.una; stopTimer(c); }
    }
  }
  if (advance === 0) return;
  const full = c.sendBuf.length >= BUFFER;
  progress(c, s.ack);
  const finDone = c.fin === "sent" && seqDiff(s.ack, seqAdd(c.bufSeq, c.sendBuf.length)) > 0;
  if (!finDone) {
    out.note({ what: "acknowledged", upTo: relative(c, s.ack), left: c.sendBuf.length });
    if (full && c.sendBuf.length < BUFFER) out.events.push("writable");
    return;
  }
  c.fin = "acked";
  if (c.state === "FIN-WAIT-1") c.state = "FIN-WAIT-2";
  else if (c.state === "CLOSING") rest(c, now);
  else if (c.state === "LAST-ACK") { out.note({ what: "fin-acknowledged", state: "CLOSED" }); finish(c, "closed", out); return; }
  out.note({ what: "fin-acknowledged", state: c.state });
}

/** Accept data: trim what is already here or does not fit, hold what is early, release what is next. */
function take(c: Connection, s: Segment, start: number, window: number, out: Reaction): void {
  c.ackDue = true;
  if (c.peerFin != null && seqDiff(s.seq, c.peerFin) >= 0) return;
  let data = s.data, at = start;
  if (at < 0) { data = data.slice(-at); at = 0; }
  data = data.slice(0, window - at);
  const from = theirs(c, c.rcvNxt) + at, expects = () => theirs(c, c.rcvNxt);
  if (!data) { out.note({ what: "duplicate", expects: expects() }); return; }
  if (at > 0) {
    hold(c, seqAdd(c.rcvNxt, at), data);
    out.note({ what: "gap", from, to: from + data.length, expects: expects() });
    return;
  }
  const before = c.recvBuf.length;
  deliver(c, data);
  let filled = false;
  while (c.early.length && seqDiff(c.early[0].seq, c.rcvNxt) <= 0) {
    const next = c.early.shift()!, known = -seqDiff(next.seq, c.rcvNxt);
    if (known < next.data.length) { deliver(c, next.data.slice(known)); filled = true; }
  }
  out.note({ what: filled ? "filled" : "received", from, to: from + data.length, expects: expects() });
  if (c.recvBuf.length > before) out.events.push("readable");
}

function deliver(c: Connection, data: string): void {
  c.recvBuf += data;
  c.rcvNxt = seqAdd(c.rcvNxt, data.length);
  c.totals.received += data.length;
}

/** Keep early octets in order, each once: overlaps are trimmed as they are filed. */
function hold(c: Connection, seq: number, data: string): void {
  const kept: Connection["early"] = [];
  for (const e of c.early) {
    const ahead = seqDiff(e.seq, seq);
    if (ahead < 0) {
      const overlap = -ahead < e.data.length ? e.data.length + ahead : 0;
      kept.push(e);
      if (overlap >= data.length) { data = ""; } else if (overlap > 0) { data = data.slice(overlap); seq = seqAdd(seq, overlap); }
    } else if (ahead + e.data.length > data.length) {
      kept.push(ahead < data.length ? { seq: seqAdd(seq, data.length), data: e.data.slice(data.length - ahead) } : e);
    }   // …otherwise the new octets cover it entirely
  }
  if (data) kept.push({ seq, data });
  c.early = kept.sort((a, b) => seqDiff(a.seq, b.seq));
}

/** The peer's FIN counts once everything before it has arrived. */
function hearFin(c: Connection, now: number, out: Reaction): void {
  if (c.peerFin == null || c.rcvNxt !== c.peerFin) return;
  const seq = theirs(c, c.peerFin);
  c.rcvNxt = seqAdd(c.rcvNxt, 1);
  c.ackDue = true;
  if (c.state === "ESTABLISHED") c.state = "CLOSE-WAIT";
  else if (c.state === "FIN-WAIT-1") c.state = "CLOSING";
  else if (c.state === "FIN-WAIT-2") rest(c, now);
  out.note({ what: "fin-heard", seq, state: c.state });
  out.events.push("eof");
}

function rest(c: Connection, now: number): void {
  c.state = "TIME-WAIT";
  c.quietUntil = now + TIME_WAIT_MS;
  stopTimer(c);
}

function finish(c: Connection, ending: Ending, out: Reaction): void {
  c.state = "CLOSED";
  c.ending = ending;
  c.ackDue = false;
  stopTimer(c);
  out.events.push("ended");
}

/** The device lost power or its address, or the run was stopped: this end is simply gone. */
export function abandon(c: Connection): void {
  finish(c, "aborted", { segments: [], events: [], note: () => {} });
}

/** The program that had this connection is gone, and data has come for it: answer with a reset. */
export function abort(c: Connection, out: Reaction): void {
  if (!isOpen(c)) return;
  out.segments.push(segment(c, "rst", c.nxt));
  finish(c, "closed", out);
}

/** An error from the network that a waiting SYN takes as a final answer (RFC 1122 §4.2.3.9). */
export function unreachable(c: Connection, out: Reaction): void {
  if (c.state === "SYN-SENT") finish(c, "unreachable", out);
}

// ─── Sending ─────────────────────────────────────────────────────────────────

function segment(c: Connection, flags: TcpFlags, seq: number, data = ""): SentSegment {
  c.advertised = receiveWindow(c);
  c.ackDue = false;
  return { flags, seq, ack: has(flags, "ack") ? c.rcvNxt : 0, window: c.advertised, data };
}

/** Send whatever may be sent now, and an acknowledgement if one is owed and nothing else carried it. */
export function flush(c: Connection, now: number, out: Reaction): void {
  if (c.state === "SYN-SENT" || c.state === "SYN-RECEIVED") {
    if (c.nxt === c.iss) {
      out.segments.push(segment(c, c.state === "SYN-SENT" ? "syn" : "syn-ack", c.iss));
      c.nxt = c.max = seqAdd(c.iss, 1);
    }
    startTimer(c, now, "retransmit");
    return;
  }
  if (c.state !== "CLOSED" && c.state !== "TIME-WAIT") {
    for (;;) {
      const offset = seqDiff(c.nxt, c.bufSeq), waiting = c.sendBuf.length - offset;
      const flying = seqDiff(c.nxt, c.una);
      const room = Math.min(c.peerWindow, MAX_IN_FLIGHT * c.mss) - flying;
      const n = Math.min(c.mss, waiting, room);
      // Nothing to send, no room, or only a sliver of room that acknowledgements will soon widen.
      if (n <= 0 || (n < c.mss && n < waiting && flying > 0)) {
        if (waiting > 0 && c.peerWindow === 0 && flying === 0 && c.timer?.kind !== "persist") out.note({ what: "window-shut", waiting });
        break;
      }
      const fresh = seqDiff(seqAdd(c.nxt, n), c.max);
      out.segments.push(segment(c, "ack", c.nxt, c.sendBuf.slice(offset, offset + n)));
      out.note({ what: "send", from: relative(c, c.nxt), to: relative(c, c.nxt) + n, left: waiting - n });
      c.nxt = seqAdd(c.nxt, n);
      if (fresh > 0) { c.max = c.nxt; c.totals.sent += fresh; }
    }
    if (c.fin === "wanted" && seqDiff(c.nxt, c.bufSeq) === c.sendBuf.length && (c.peerWindow > seqDiff(c.nxt, c.una) || c.nxt === c.una)) {   // a FIN sent at a shut window is its own probe
      out.segments.push(segment(c, "fin-ack", c.nxt));
      out.note({ what: "fin-sent", seq: relative(c, c.nxt) });
      c.nxt = c.max = seqAdd(c.nxt, 1);
      c.fin = "sent";
      c.state = c.state === "CLOSE-WAIT" ? "LAST-ACK" : "FIN-WAIT-1";
    }
    const shut = c.peerWindow === 0 && c.sendBuf.length > 0;
    if (shut) startTimer(c, now, "persist");
    else if (seqDiff(c.nxt, c.una) > 0) startTimer(c, now, "retransmit");
    else stopTimer(c);
  }
  if (c.ackDue) out.segments.push(segment(c, "ack", c.nxt));
}

// ─── Timers ──────────────────────────────────────────────────────────────────

function startTimer(c: Connection, now: number, kind: TimerKind): void {
  if (c.timer?.kind === kind) return;            // already running for the oldest octet outstanding
  c.timer = { kind, at: now + c.rto, revision: ++c.revision };
}

export function stopTimer(c: Connection): void {
  if (c.timer) { c.timer = null; c.revision++; }
}

/** The segment has only now left this machine (it was waiting for an address): time it from here. */
export function departed(c: Connection, now: number): void {
  if (isOpen(c) && !c.timer && seqDiff(c.nxt, c.una) > 0) startTimer(c, now, "retransmit");
}

function oldest(c: Connection): { piece: "syn" | "syn-ack" | "data" | "fin"; segment: SentSegment } {
  if (c.state === "SYN-SENT" || c.state === "SYN-RECEIVED") {
    const flags = c.state === "SYN-SENT" ? "syn" : "syn-ack";
    return { piece: flags, segment: segment(c, flags, c.iss) };
  }
  const n = Math.min(c.mss, c.sendBuf.length, seqDiff(c.max, c.una));
  return n > 0 ? { piece: "data", segment: segment(c, "ack", c.una, c.sendBuf.slice(0, n)) } : { piece: "fin", segment: segment(c, "fin-ack", c.una) };
}

function resend(c: Connection, out: Reaction): ReturnType<typeof oldest> {
  const o = oldest(c);
  out.segments.push({ ...o.segment, again: true });
  c.resent++;
  return o;
}

/** Whether an expiry with this revision still means anything. */
export const isLive = (c: Connection, revision: number): boolean => isOpen(c) && c.timer?.revision === revision;

export function timerExpired(c: Connection, now: number, out: Reaction): void {
  if (!c.timer) return;
  const { kind } = c.timer, waited = c.rto;
  c.timer = null;
  if (kind === "persist") {
    if (++c.probes > MAX_PROBES || c.retries >= MAX_RETRIES) {
      out.note({ what: "gave-up", piece: "window", tries: c.probes });
      finish(c, "stalled", out);
      return;
    }
    c.retries++;
    // One octet past the shut window: the answer says whether it has opened.
    out.segments.push(segment(c, "ack", c.una, c.sendBuf.slice(0, 1)));
    out.note({ what: "probe", seq: relative(c, c.una), waited });
    c.nxt = seqAdd(c.una, 1);
    if (seqDiff(c.nxt, c.max) > 0) { c.max = c.nxt; c.totals.sent++; }
  } else {
    if (c.retries >= MAX_RETRIES) {
      out.note({ what: "gave-up", piece: oldest(c).piece, tries: c.retries + 1 });
      finish(c, "timeout", out);
      return;
    }
    c.retries++;
    const { piece, segment: s } = resend(c, out);
    out.note({ what: "resend", piece, from: relative(c, s.seq), to: relative(c, s.seq) + s.data.length, waited, attempt: c.retries + 1, next: waited * 2 });
  }
  c.rto = waited * 2;
  startTimer(c, now, kind);
}
