/**
 * One spanning-tree bridge (classic IEEE 802.1D): what it knows, and what it
 * does about each thing that happens to it.
 *
 * It is told of one local event at a time — a BPDU arrived on a port, a timer
 * ran out, a cable came up or went down — and changes only its own state. It is
 * never told the topology, another bridge's priority or another port's role:
 * if a bridge knows who the root is, a BPDU told it. Pure: no state.ts, no
 * devices, no clock of its own (tests/architecture.test.ts holds it to that).
 *
 * The caller carries out the effects it returns: put a BPDU on a port, start a
 * timer, forget learnt addresses, explain a decision. See docs/src/stp.md.
 */

/** A bridge id: lower wins, by priority and then by MAC. */
export interface Bid { priority: number; mac: string }
/** What a configuration BPDU claims: the root, the sender's cost to it, and who is sending from which port. */
export interface Vector { root: Bid; cost: number; sender: Bid; txPort: number }

export interface ConfigMessage {
  kind: "config";
  vector: Vector;
  messageAge: number;   // ms since the root sent the information this carries
  tc: boolean;          // topology change: forget learnt addresses
  tca: boolean;         // acknowledges a topology change notification
}
export interface TcnMessage { kind: "tcn" }
export type StpMessage = ConfigMessage | TcnMessage;

export type StpPhase = "blocking" | "listening" | "learning" | "forwarding";
export type StpPortRole = "root" | "designated" | "alternate";

/** What a port last heard from the bridge that speaks for its segment. */
export interface Received { vector: Vector; age: number; receivedAt: number; expiresAt: number }

export interface BridgePort {
  slot: number;                // the physical port number
  role: StpPortRole;
  phase: StpPhase;
  opensAt: number | null;      // when it reaches forwarding, while it is listening or learning
  received: Received | null;   // null on a designated port: it speaks for the segment itself
  infoRevision: number;        // a timer set for an earlier revision is stale
  phaseRevision: number;
  tcaOwed: boolean;
}

export interface Bridge {
  id: Bid;
  root: Bid;
  cost: number;
  rootPort: number | null;
  ports: Map<number, BridgePort>;
  helloRevision: number;
  tcnRevision: number;
  tcnPending: boolean;   // told the root nothing yet, or not acknowledged
  tc: boolean;           // the root says the topology is changing
  tcUntil: number;       // on the root: when it stops saying so
}

export type BridgeTimer =
  | { what: "hello"; revision: number }
  | { what: "tcn"; revision: number }
  | { what: "tc-end"; until: number }
  | { what: "expiry"; slot: number; revision: number }
  | { what: "phase"; slot: number; revision: number };

/** Which part of two claims settled a comparison. */
export type DecidingField = "root" | "cost" | "sender" | "txPort" | "slot";

export type Decision =
  | { note: "heard"; slot: number; vector: Vector; verdict: "better" | "refresh" | "changed" | "inferior" | "answered" | "own" | "too-old"; field?: DecidingField }
  | { note: "root"; from: { root: Bid; cost: number; rootPort: number | null }; to: { root: Bid; cost: number; rootPort: number | null } }
  | { note: "role"; slot: number; from: StpPortRole; to: StpPortRole; field?: DecidingField; peer?: Bid }
  | { note: "phase"; slot: number; phase: StpPhase; opensAt: number | null }
  | { note: "expired"; slot: number; vector: Vector }
  | { note: "topology-change"; slot?: number }
  | { note: "tcn-heard"; slot: number }
  | { note: "tcn-acknowledged" };

export type BridgeEffect =
  | { type: "transmit"; slot: number; kind: StpMessage["kind"] }
  | { type: "timer"; at: number; timer: BridgeTimer }
  | { type: "flush" }
  | { type: "decision"; decision: Decision };

// 802.1D's default timers, in virtual milliseconds, and the age a relay adds.
export const HELLO_MS = 2000;
export const MAX_AGE_MS = 20000;
export const FORWARD_DELAY_MS = 15000;
export const RELAY_AGE_MS = 1000;
export const LINK_COST = 1;

export function compareBid(a: Bid, b: Bid): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0;   // normalised MACs: text order is numeric order
}

/** Which of two claims is better (negative: `a`), and the field that settles it. */
export function compareVector(a: Vector, b: Vector): { order: number; field?: DecidingField } {
  let order = compareBid(a.root, b.root);
  if (order) return { order, field: "root" };
  if ((order = a.cost - b.cost)) return { order, field: "cost" };
  if ((order = compareBid(a.sender, b.sender))) return { order, field: "sender" };
  if ((order = a.txPort - b.txPort)) return { order, field: "txPort" };
  return { order: 0 };
}

export function createBridge(id: Bid): Bridge {
  return { id, root: id, cost: 0, rootPort: null, ports: new Map(), helloRevision: 0, tcnRevision: 0, tcnPending: false, tc: false, tcUntil: 0 };
}

export const isRoot = (b: Bridge): boolean => compareBid(b.root, b.id) === 0;

/** What the bridge advertises out of a port. */
export const advertisedBy = (b: Bridge, slot: number): Vector => ({ root: b.root, cost: b.cost, sender: b.id, txPort: slot });

/** The BPDU to put on a port now, from what the bridge knows now. Null when what
 *  it knows of the root is too old to pass on: that is as far as this root reaches. */
export function configFor(b: Bridge, slot: number, now: number): ConfigMessage | null {
  const port = b.ports.get(slot);
  if (!port) return null;
  const heard = b.rootPort == null ? null : b.ports.get(b.rootPort)?.received;
  const messageAge = heard ? heard.age + (now - heard.receivedAt) + RELAY_AGE_MS : 0;
  if (messageAge >= MAX_AGE_MS) return null;
  const tca = port.tcaOwed;
  port.tcaOwed = false;
  return { kind: "config", vector: advertisedBy(b, slot), messageAge, tc: b.tc, tca };
}

const decided = (out: BridgeEffect[], decision: Decision): void => { out.push({ type: "decision", decision }); };
const designatedPorts = (b: Bridge): BridgePort[] => [...b.ports.values()].filter(p => p.role === "designated");
const sendConfigs = (b: Bridge, out: BridgeEffect[]): void => { for (const p of designatedPorts(b)) out.push({ type: "transmit", slot: p.slot, kind: "config" }); };

function startHello(b: Bridge, now: number, out: BridgeEffect[]): void {
  out.push({ type: "timer", at: now + HELLO_MS, timer: { what: "hello", revision: ++b.helloRevision } });
}

/** The bridge comes up knowing nobody: it claims to be the root on every port it has. */
export function powerOn(b: Bridge, slots: Iterable<number>, now: number): BridgeEffect[] {
  const out: BridgeEffect[] = [];
  startHello(b, now, out);
  for (const slot of slots) out.push(...portUp(b, slot, now));
  return out;
}

/** A cable to another bridge came up: the port starts out designated, and listening. */
export function portUp(b: Bridge, slot: number, now: number): BridgeEffect[] {
  const out: BridgeEffect[] = [];
  const port: BridgePort = { slot, role: "designated", phase: "blocking", opensAt: null, received: null, infoRevision: 0, phaseRevision: 0, tcaOwed: false };
  b.ports.set(slot, port);
  setPhase(b, port, "listening", now, out);
  out.push({ type: "transmit", slot, kind: "config" });
  return out;
}

/** The port lost its carrier. What it had heard goes with it, at once. */
export function portDown(b: Bridge, slot: number, now: number): BridgeEffect[] {
  const out: BridgeEffect[] = [];
  const port = b.ports.get(slot);
  if (!port) return out;
  b.ports.delete(slot);
  recompute(b, now, out);
  if (port.phase === "forwarding" || port.phase === "learning") topologyChange(b, now, out, slot);
  return out;
}

export function receive(b: Bridge, slot: number, message: StpMessage, now: number): BridgeEffect[] {
  const out: BridgeEffect[] = [];
  const port = b.ports.get(slot);
  if (!port) return out;

  if (message.kind === "tcn") {
    if (port.role !== "designated") return out;   // only the segment's own bridge takes one up
    decided(out, { note: "tcn-heard", slot });
    port.tcaOwed = true;
    out.push({ type: "transmit", slot, kind: "config" });
    topologyChange(b, now, out);
    return out;
  }

  const { vector } = message;
  const heard = (verdict: Extract<Decision, { note: "heard" }>["verdict"], field?: DecidingField) => decided(out, { note: "heard", slot, vector, verdict, field });
  if (message.messageAge >= MAX_AGE_MS) { heard("too-old"); return out; }

  const known = port.received;
  if (known) {
    const { order, field } = compareVector(vector, known.vector);
    const sameSender = compareBid(vector.sender, known.vector.sender) === 0 && vector.txPort === known.vector.txPort;
    // The bridge that speaks for this segment may change its story, even for the worse.
    if (order > 0 && !sameSender) { heard("inferior", field); return out; }
    heard(order === 0 ? "refresh" : order < 0 ? "better" : "changed", field);
  } else {
    const { order, field } = compareVector(vector, advertisedBy(b, slot));
    if (order === 0) { heard("own"); return out; }
    if (order > 0) {
      // This bridge speaks for the segment, and the sender has not heard it yet.
      heard("answered", field);
      out.push({ type: "transmit", slot, kind: "config" });
      return out;
    }
    heard("better", field);
  }

  const expiresAt = now + MAX_AGE_MS - message.messageAge;
  port.received = { vector, age: message.messageAge, receivedAt: now, expiresAt };
  out.push({ type: "timer", at: expiresAt, timer: { what: "expiry", slot, revision: ++port.infoRevision } });
  recompute(b, now, out);

  if (b.rootPort === slot) {
    if (message.tca && b.tcnPending) { b.tcnPending = false; b.tcnRevision++; decided(out, { note: "tcn-acknowledged" }); }
    if (message.tc && !b.tc) out.push({ type: "flush" });
    b.tc = message.tc;
    sendConfigs(b, out);   // news from the root, or proof it is still there: pass it on
  }
  return out;
}

export function timerExpired(b: Bridge, timer: BridgeTimer, now: number): BridgeEffect[] {
  const out: BridgeEffect[] = [];
  switch (timer.what) {
    case "hello":
      if (timer.revision !== b.helloRevision || !isRoot(b)) return out;
      sendConfigs(b, out);
      startHello(b, now, out);
      return out;
    case "tcn":
      if (timer.revision !== b.tcnRevision || !b.tcnPending || b.rootPort == null) return out;
      sendTcn(b, now, out);
      return out;
    case "tc-end":
      if (timer.until === b.tcUntil && isRoot(b)) b.tc = false;
      return out;
    case "expiry": {
      const port = b.ports.get(timer.slot);
      if (!port?.received || timer.revision !== port.infoRevision) return out;
      decided(out, { note: "expired", slot: port.slot, vector: port.received.vector });
      port.received = null;
      port.infoRevision++;
      recompute(b, now, out);
      return out;
    }
    case "phase": {
      const port = b.ports.get(timer.slot);
      if (!port || timer.revision !== port.phaseRevision) return out;
      setPhase(b, port, port.phase === "listening" ? "learning" : "forwarding", now, out);
      return out;
    }
  }
}

function setPhase(b: Bridge, port: BridgePort, phase: StpPhase, now: number, out: BridgeEffect[]): void {
  if (port.phase === phase) return;
  port.phase = phase;
  port.phaseRevision++;
  port.opensAt = phase === "listening" ? now + 2 * FORWARD_DELAY_MS : phase === "learning" ? now + FORWARD_DELAY_MS : null;
  decided(out, { note: "phase", slot: port.slot, phase, opensAt: port.opensAt });
  if (port.opensAt != null) out.push({ type: "timer", at: now + FORWARD_DELAY_MS, timer: { what: "phase", slot: port.slot, revision: port.phaseRevision } });
  if (phase === "forwarding") topologyChange(b, now, out, port.slot);
}

// Work out the root, the way to it and each port's role again, from what this
// bridge's own ports have heard and nothing else.
function recompute(b: Bridge, now: number, out: BridgeEffect[]): void {
  const from = { root: b.root, cost: b.cost, rootPort: b.rootPort };
  const wasRoot = isRoot(b);
  let root = b.id, cost = 0, rootPort: number | null = null;
  let best: Vector | null = null;
  for (const port of b.ports.values()) {
    const heard = port.received?.vector;
    if (!heard || compareBid(heard.sender, b.id) === 0 || compareBid(heard.root, b.id) >= 0) continue;
    const { order } = best ? compareVector(heard, best) : { order: -1 };   // every link costs the same, so the received costs compare directly
    if (order < 0 || (order === 0 && port.slot < rootPort!)) { best = heard; root = heard.root; cost = heard.cost + LINK_COST; rootPort = port.slot; }
  }
  b.root = root; b.cost = cost; b.rootPort = rootPort;
  const moved = compareBid(from.root, root) !== 0 || from.cost !== cost || from.rootPort !== rootPort;
  if (moved) decided(out, { note: "root", from, to: { root, cost, rootPort } });

  // Close ports before opening any.
  const opening: BridgePort[] = [];
  const claimed: BridgePort[] = [];
  for (const port of b.ports.values()) {
    const before = port.role;
    let field: DecidingField | undefined, peer: Bid | undefined;
    if (port.slot === rootPort) port.role = "root";
    else if (!port.received) port.role = "designated";
    else {
      const versus = compareVector(advertisedBy(b, port.slot), port.received.vector);
      field = versus.field; peer = port.received.vector.sender;
      if (versus.order < 0) { port.role = "designated"; port.received = null; port.infoRevision++; }
      else port.role = "alternate";
    }
    if (port.role !== before) decided(out, { note: "role", slot: port.slot, from: before, to: port.role, field, peer });
    if (port.role === "designated" && before !== "designated") claimed.push(port);
    if (port.role === "alternate") {
      const wasOpen = port.phase === "forwarding" || port.phase === "learning";
      setPhase(b, port, "blocking", now, out);
      if (wasOpen) topologyChange(b, now, out, port.slot);
    } else if (port.phase === "blocking") opening.push(port);
  }
  for (const port of opening) setPhase(b, port, "listening", now, out);

  if (isRoot(b) && !wasRoot) {
    startHello(b, now, out);
    if (b.tcnPending) { b.tcnPending = false; b.tcnRevision++; announceChange(b, now, out); } else b.tc = false;
  } else if (!isRoot(b) && wasRoot) {
    b.helloRevision++;
  }
  if (moved) sendConfigs(b, out);
  else for (const port of claimed) out.push({ type: "transmit", slot: port.slot, kind: "config" });
}

// A port opened or closed, so addresses learnt elsewhere may point the wrong
// way. A non-root bridge tells the root (and keeps telling it until it is
// acknowledged); the root tells everyone, for max age + forward delay.
function topologyChange(b: Bridge, now: number, out: BridgeEffect[], slot?: number): void {
  decided(out, { note: "topology-change", slot });
  out.push({ type: "flush" });
  if (isRoot(b)) announceChange(b, now, out);
  else if (!b.tcnPending) { b.tcnPending = true; sendTcn(b, now, out); }
}

function announceChange(b: Bridge, now: number, out: BridgeEffect[]): void {
  b.tc = true;
  b.tcUntil = now + MAX_AGE_MS + FORWARD_DELAY_MS;
  out.push({ type: "timer", at: b.tcUntil, timer: { what: "tc-end", until: b.tcUntil } });
}

function sendTcn(b: Bridge, now: number, out: BridgeEffect[]): void {
  out.push({ type: "transmit", slot: b.rootPort!, kind: "tcn" });
  out.push({ type: "timer", at: now + HELLO_MS, timer: { what: "tcn", revision: ++b.tcnRevision } });
}
