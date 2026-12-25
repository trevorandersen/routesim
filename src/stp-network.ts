/**
 * Bridges, the cables between them, and the clock: everything needed to let a
 * spanning tree settle itself, and nothing that decides one.
 *
 * Each bridge is stp-bridge.ts's reducer. This module only carries: it takes
 * the next event off the queue, tells one bridge, and does what the bridge asks
 * (a BPDU onto a cable, a timer onto the queue). `verdict` looks at the whole
 * network, which no bridge can, to say whether it has settled; it never sends,
 * chooses or repairs anything. Pure like the reducer: the caller supplies the
 * topology and watches through hooks. See docs/src/stp.md.
 */
import { EventQueue } from "./clock";
import {
  advertisedBy, compareBid, compareVector, configFor, createBridge, portDown, portUp, powerOn, receive, timerExpired,
  HELLO_MS, MAX_AGE_MS, RELAY_AGE_MS,
} from "./stp-bridge";
import type { Bid, Bridge, BridgeEffect, BridgePort, BridgeTimer, Decision, StpMessage } from "./stp-bridge";

export interface WireEnd { bridge: string; slot: number }
export interface Wire { id: string; a: WireEnd; b: WireEnd; latency: number }
export interface StpTopology { bridges: Map<string, Bid>; wires: Map<string, Wire> }

/** A run that has not settled this long after its last change is given up on. */
export const SETTLE_LIMIT_MS = 120_000;
export const EVENT_LIMIT = 250_000;

type NetworkEvent<R> =
  | { kind: "arrive"; wire: Wire; to: WireEnd; message: StpMessage; ref: R | undefined }
  | { kind: "timer"; bridge: string; of: Bridge; timer: BridgeTimer };

/** One thing that happened to one bridge, and what the bridge made of it. */
export interface Happening<R> {
  at: number;
  bridge: string;
  arrival?: { slot: number; from: WireEnd; message: StpMessage; ref: R | undefined };
  timer?: BridgeTimer;
  decisions: Decision[];
  flush: boolean;    // the bridge forgets the addresses it has learnt
  news: boolean;     // something other than a repeat of what it already knew
}

export interface NetworkHooks<R> {
  /** Before the bridge's own sends, so they can be explained by it. */
  happened?(event: Happening<R>): void;
  /** A BPDU is leaving. Return false and it is lost; otherwise anything to keep with it until it lands. */
  send?(from: WireEnd, to: WireEnd, wire: Wire, message: StpMessage, news: boolean): R | false;
  /** Its cable went while it was on the way. */
  lost?(ref: R): void;
}

export type Unsettled =
  | { what: "moving" }                                             // a port has yet to open, or a role changed too recently
  | { what: "unacknowledged"; bridge: string }                     // a topology change notification
  | { what: "roots"; bridge: string; other: string }               // two bridges joined by a cable name different roots
  | { what: "aged"; bridge: string }                               // so far from the root that its news is too old to be relied on beyond here
  | { what: "wire"; wire: Wire };                                  // the two ends of a cable do not agree on their roles

export type Verdict = { done: false } | { done: true; settled: true } | { done: true; settled: false; why: Unsettled; gaveUp: boolean };

const TIMER_PRIORITY = { expiry: 1, phase: 2, hello: 3, tcn: 3, "tc-end": 3 } as const;   // arrivals are 0: a refresh due this instant beats the expiry
const sameWire = (x: Wire | undefined, y: Wire): boolean =>
  !!x && x.a.bridge === y.a.bridge && x.a.slot === y.a.slot && x.b.bridge === y.b.bridge && x.b.slot === y.b.slot;

export class StpNetwork<R = never> {
  readonly bridges = new Map<string, Bridge>();
  hooks: NetworkHooks<R> = {};
  /** When a bridge last changed its mind about anything, or the cabling changed. */
  lastChange = 0;
  events = 0;
  private wires = new Map<string, Wire>();
  private at = new Map<string, Map<number, Wire>>();   // bridge → slot → cable
  private queue = new EventQueue<NetworkEvent<R>>();
  private startedAt = 0;

  constructor(topology: StpTopology, hooks: NetworkHooks<R> = {}) {
    this.hooks = hooks;
    this.apply(topology);
  }

  get now(): number { return this.queue.now; }
  nextTime(): number | null { return this.queue.nextTime(); }
  wireAt(end: WireEnd): Wire | undefined { return this.at.get(end.bridge)?.get(end.slot); }
  farEnd(end: WireEnd): WireEnd | undefined {
    const wire = this.wireAt(end);
    return wire && (wire.a.bridge === end.bridge && wire.a.slot === end.slot ? wire.b : wire.a);
  }
  allWires(): Iterable<Wire> { return this.wires.values(); }

  /**
   * Make the cabling what `next` says it is, telling each bridge only of its own
   * ports. A bridge with a new identity starts again from nothing; everyone else
   * keeps what they know. All the ports that go down do so before any comes up.
   */
  apply(next: StpTopology): void {
    const now = this.queue.now;
    this.lastChange = this.startedAt = now;
    this.events = 0;
    const restarted = (id: string) => { const b = this.bridges.get(id), bid = next.bridges.get(id); return !b || !bid || compareBid(b.id, bid) !== 0; };
    const gone = [...this.wires.values()].filter(w => !next.wires.has(w.id) || !sameWire(next.wires.get(w.id), w) || restarted(w.a.bridge) || restarted(w.b.bridge));
    const downs = gone.flatMap(w => [w.a, w.b]);
    for (const wire of gone) this.wires.delete(wire.id);
    for (const end of downs) this.at.get(end.bridge)?.delete(end.slot);
    for (const id of [...this.bridges.keys()]) if (restarted(id)) { this.bridges.delete(id); this.at.delete(id); }
    for (const end of downs) {
      const bridge = this.bridges.get(end.bridge);
      if (bridge) this.carryOut(end.bridge, bridge, portDown(bridge, end.slot, now));
    }

    const ups: WireEnd[] = [];
    for (const wire of next.wires.values()) {
      if (!this.wires.has(wire.id)) ups.push(wire.a, wire.b);
      this.wires.set(wire.id, wire);
    }
    const order = [...next.bridges].sort((x, y) => compareBid(x[1], y[1]));   // never the order devices happen to be stored in
    for (const [id, bid] of order) {
      if (!this.bridges.has(id)) { this.bridges.set(id, createBridge(bid)); this.at.set(id, new Map()); }
    }
    for (const wire of this.wires.values()) for (const end of [wire.a, wire.b]) this.at.get(end.bridge)!.set(end.slot, wire);
    for (const [id] of order) {
      const bridge = this.bridges.get(id)!;
      const slots = ups.filter(end => end.bridge === id).map(end => end.slot).sort((x, y) => x - y);
      if (bridge.helloRevision === 0) this.carryOut(id, bridge, powerOn(bridge, slots, now));
      else for (const slot of slots) this.carryOut(id, bridge, portUp(bridge, slot, now));
    }
  }

  /** Let the next thing happen. Null when nothing is due, ever. */
  step(): Happening<R> | null {
    const taken = this.queue.take();
    if (!taken) return null;
    this.events++;
    const event = taken.item;
    if (event.kind === "timer") {
      const current = this.bridges.get(event.bridge) === event.of;
      return this.carryOut(event.bridge, event.of, current ? timerExpired(event.of, event.timer, this.now) : [], { timer: event.timer });
    }
    const { wire, to, message, ref } = event;
    const from = wire.a.bridge === to.bridge && wire.a.slot === to.slot ? wire.b : wire.a;
    const bridge = this.bridges.get(to.bridge);
    // The cable it was sent on is no longer there: it lands nowhere, even if another now uses the same port.
    if (!bridge || !sameWire(this.wires.get(wire.id), wire) || !bridge.ports.has(to.slot)) {
      if (ref !== undefined) this.hooks.lost?.(ref);
      return { at: this.now, bridge: to.bridge, decisions: [], flush: false, news: false };
    }
    return this.carryOut(to.bridge, bridge, receive(bridge, to.slot, message, this.now), { arrival: { slot: to.slot, from, message, ref } });
  }

  private carryOut(id: string, bridge: Bridge, effects: BridgeEffect[], about: Pick<Happening<R>, "arrival" | "timer"> = {}): Happening<R> {
    const decisions: Decision[] = [];
    const sends: { slot: number; kind: StpMessage["kind"] }[] = [];
    let flush = false;
    for (const effect of effects) {
      if (effect.type === "decision") decisions.push(effect.decision);
      else if (effect.type === "flush") flush = true;
      else if (effect.type === "timer") this.queue.schedule(effect.at, TIMER_PRIORITY[effect.timer.what], { kind: "timer", bridge: id, of: bridge, timer: effect.timer });
      else if (!sends.some(s => s.slot === effect.slot && s.kind === effect.kind)) sends.push(effect);
    }
    const news = decisions.some(d => d.note !== "heard" || d.verdict === "better" || d.verdict === "changed" || d.verdict === "answered" || d.verdict === "too-old");
    if (decisions.some(d => d.note !== "heard" || d.verdict === "better" || d.verdict === "changed")) this.lastChange = this.now;
    const happening: Happening<R> = { at: this.now, bridge: id, decisions, flush, news, ...about };
    this.hooks.happened?.(happening);
    for (const send of sends) this.send(id, bridge, send.slot, send.kind);
    return happening;
  }

  private send(id: string, bridge: Bridge, slot: number, kind: StpMessage["kind"]): void {
    const from = { bridge: id, slot };
    const wire = this.wireAt(from), to = this.farEnd(from);
    if (!wire || !to) return;
    const message: StpMessage | null = kind === "tcn" ? { kind } : configFor(bridge, slot, this.now);
    if (!message) return;   // too old to pass on
    const ref = this.hooks.send?.(from, to, wire, message, this.isNews(to, message));
    if (ref === false) return;
    this.queue.schedule(this.now + wire.latency, 0, { kind: "arrive", wire, to, message, ref });
  }

  /** Whether a BPDU tells the bridge it is going to anything. For what is worth drawing; no bridge is told. */
  private isNews(to: WireEnd, message: StpMessage): boolean {
    const bridge = this.bridges.get(to.bridge), port = bridge?.ports.get(to.slot);
    if (!bridge || !port || message.kind === "tcn" || message.tca) return true;
    if (!port.received) return compareVector(message.vector, advertisedBy(bridge, to.slot)).order !== 0;
    return compareVector(message.vector, port.received.vector).order !== 0 || (to.slot === bridge.rootPort && message.tc !== bridge.tc);
  }

  /** Has it settled? Asked from outside, of the whole network; nothing in here is ever told the answer. */
  verdict(): Verdict {
    const quiet = this.now - this.lastChange;
    const over = this.now - this.startedAt >= SETTLE_LIMIT_MS || this.events >= EVENT_LIMIT;
    const why = quiet < 2 * HELLO_MS ? { what: "moving" as const } : this.unsettled();
    if (!why) return { done: true, settled: true };
    // Long enough for anything stale to have expired: this is how it will stay.
    const stuck = (why.what === "roots" || why.what === "wire") && quiet >= MAX_AGE_MS + 2 * HELLO_MS;
    return stuck || over ? { done: true, settled: false, why: this.agedOut() ?? why, gaveUp: !stuck } : { done: false };
  }

  /** The bridge whose news of the root would expire at its neighbour before the next hello could renew it. */
  private agedOut(): Unsettled | null {
    for (const [id, bridge] of this.bridges) {
      const heard = bridge.rootPort == null ? null : bridge.ports.get(bridge.rootPort)?.received;
      const passesOn = [...bridge.ports.values()].some(p => p.role === "designated");
      if (heard && passesOn && heard.age + RELAY_AGE_MS > MAX_AGE_MS - HELLO_MS && heard.age <= MAX_AGE_MS - HELLO_MS) return { what: "aged", bridge: id };
    }
    return null;
  }

  /** The first thing that is not as it would be in a settled tree, or null. */
  private unsettled(): Unsettled | null {
    for (const [id, bridge] of this.bridges) {
      if (bridge.tcnPending) return { what: "unacknowledged", bridge: id };
      for (const port of bridge.ports.values()) if (port.phase !== (port.role === "alternate" ? "blocking" : "forwarding")) return { what: "moving" };
    }
    for (const wire of this.wires.values()) {
      const a = this.bridges.get(wire.a.bridge)!, b = this.bridges.get(wire.b.bridge)!;
      if (compareBid(a.root, b.root) !== 0) {
        return { what: "roots", bridge: wire.a.bridge, other: wire.b.bridge };
      }
      const ends = [a.ports.get(wire.a.slot)!, b.ports.get(wire.b.slot)!];
      const designated = ends.filter(p => p.role === "designated");
      const child = ends[0].role === "designated" ? b : a, parent = child === a ? b : a;
      const slot = child === a ? wire.a.slot : wire.b.slot;
      if (designated.length !== 1 || (child.rootPort === slot && child.cost !== parent.cost + 1)) return { what: "wire", wire };
    }
    return null;
  }
}

/** Two bridges on one network that present the same ID, so nothing can tell them apart; null when there are none. */
export function duplicateBridges(topology: StpTopology): [string, string] | null {
  const next = new Map<string, string[]>([...topology.bridges.keys()].map(id => [id, []]));
  for (const { a, b } of topology.wires.values()) { next.get(a.bridge)!.push(b.bridge); next.get(b.bridge)!.push(a.bridge); }
  const seen = new Set<string>();
  for (const start of topology.bridges.keys()) {
    const byId = new Map<string, string>(), waiting = [start];
    while (waiting.length) {
      const id = waiting.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const bid = topology.bridges.get(id)!, key = `${bid.priority}.${bid.mac}`, first = byId.get(key);
      if (first !== undefined) return [first, id];
      byId.set(key, id);
      waiting.push(...next.get(id)!);
    }
  }
  return null;
}

export const portsOf = (bridge: Bridge): BridgePort[] => [...bridge.ports.values()].sort((x, y) => x.slot - y.slot);
