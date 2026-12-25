/**
 * Spanning tree, one bridge at a time (src/stp-bridge.ts, src/stp-network.ts).
 *
 * The point of these tests is cause: a bridge knows only what a BPDU has told
 * it. A right final tree proves nothing about that (the old graph solver drew
 * the same one), so BPDUs are withheld, delayed and lost here, and the bridge
 * has to be wrong until it hears otherwise.
 */
import { describe, it, expect } from "bun:test";
import { createBridge, isRoot, powerOn, receive, timerExpired, compareVector, MAX_AGE_MS, FORWARD_DELAY_MS, HELLO_MS } from "../src/stp-bridge";
import type { Bid, Bridge, BridgeEffect, ConfigMessage, StpMessage } from "../src/stp-bridge";
import { StpNetwork, duplicateBridges } from "../src/stp-network";
import type { Happening, StpTopology, WireEnd } from "../src/stp-network";
import { solveSpanningTree } from "./fixtures/stp-solver";

const A: Bid = { priority: 4096, mac: "02:00:00:00:00:0A" };
const B: Bid = { priority: 8192, mac: "02:00:00:00:00:0B" };
const C: Bid = { priority: 12288, mac: "02:00:00:00:00:0C" };
const config = (root: Bid, cost: number, sender: Bid, txPort: number, messageAge = 0, more: Partial<ConfigMessage> = {}): ConfigMessage =>
  ({ kind: "config", vector: { root, cost, sender, txPort }, messageAge, tc: false, tca: false, ...more });
const notes = (effects: BridgeEffect[]) => effects.flatMap(e => e.type === "decision" ? [e.decision.note] : []);
const sends = (effects: BridgeEffect[]) => effects.flatMap(e => e.type === "transmit" ? [`${e.kind}@${e.slot}`] : []);
const up = (id: Bid, slots: number[]): Bridge => { const b = createBridge(id); powerOn(b, slots, 0); return b; };

type Cable = [from: string, slot: number, to: string, slot: number, latency?: number];
const topology = (bridges: Record<string, Bid>, cables: Cable[]): StpTopology => ({
  bridges: new Map(Object.entries(bridges)),
  wires: new Map(cables.map(([a, as, b, bs, latency = 10]) => [`${a}${as}-${b}${bs}`, { id: `${a}${as}-${b}${bs}`, a: { bridge: a, slot: as }, b: { bridge: b, slot: bs }, latency }])),
});
const TRIANGLE: Cable[] = [["A", 1, "B", 1], ["A", 2, "C", 1], ["B", 2, "C", 2]];
const triangle = () => topology({ A, B, C }, TRIANGLE);

function settle(net: StpNetwork<any>) {
  for (;;) {
    net.step();
    const v = net.verdict();
    if (v.done) return v;
  }
}
const runUntil = (net: StpNetwork<any>, at: number) => { while ((net.nextTime() ?? Infinity) <= at) net.step(); };
const roles = (net: StpNetwork<any>) => Object.fromEntries([...net.bridges].map(([id, b]) => [id, {
  root: [...net.bridges].find(([, r]) => r.id.mac === b.root.mac)![0], cost: b.cost, roles: Object.fromEntries([...b.ports].map(([slot, p]) => [slot, p.role])),
}]));

describe("one bridge — it believes only what it has been told", () => {
  it("claims to be the root until a better BPDU arrives, and again once that expires", () => {
    const b = up(B, [1]);
    // The better bridge is there, the cable is up, and nothing arrives: B has no way to know.
    for (let now = HELLO_MS; now <= 60_000; now += HELLO_MS) expect(sends(timerExpired(b, { what: "hello", revision: b.helloRevision }, now))).toEqual(["config@1"]);
    expect(isRoot(b)).toBe(true);

    const heard = receive(b, 1, config(A, 0, A, 3), 60_000);
    expect(notes(heard)).toEqual(["heard", "root", "role"]);
    expect([b.root, b.cost, b.rootPort]).toEqual([A, 1, 1]);
    const expiry = heard.find(e => e.type === "timer" && e.timer.what === "expiry") as Extract<BridgeEffect, { type: "timer" }>;
    expect(expiry.at).toBe(60_000 + MAX_AGE_MS);

    const lapsed = timerExpired(b, expiry.timer, expiry.at);
    expect(notes(lapsed).slice(0, 2)).toEqual(["expired", "root"]);
    expect(isRoot(b)).toBe(true);
    expect(sends(lapsed)).toContain("config@1");   // and says so
  });

  it("information expires at receipt + max age − the age it arrived with, and a refresh outlives the old timer", () => {
    const b = up(B, [1]);
    const timerOf = (e: BridgeEffect[]) => e.find(x => x.type === "timer" && x.timer.what === "expiry") as Extract<BridgeEffect, { type: "timer" }>;
    const first = timerOf(receive(b, 1, config(A, 0, A, 1, 3000), 1000));
    expect(first.at).toBe(1000 + 20_000 - 3000);
    const second = timerOf(receive(b, 1, config(A, 0, A, 1, 0), 5000));
    expect(timerExpired(b, first.timer, first.at)).toEqual([]);   // stale
    expect(isRoot(b)).toBe(false);
    timerExpired(b, second.timer, second.at);
    expect(isRoot(b)).toBe(true);
  });

  it("does not take up information that has already reached the maximum age", () => {
    const b = up(B, [1]);
    expect(notes(receive(b, 1, config(A, 5, A, 1, MAX_AGE_MS), 10))).toEqual(["heard"]);
    expect(isRoot(b)).toBe(true);
  });

  it("believes the segment's own bridge when its news gets worse, and no-one else's worse claim", () => {
    const c = up(C, [1, 2]);
    receive(c, 1, config(A, 0, A, 1), 10);
    receive(c, 2, config(A, 1, B, 2), 20);
    expect([c.rootPort, c.ports.get(2)!.role]).toEqual([1, "alternate"]);
    const other: Bid = { priority: 61440, mac: "02:00:00:00:00:FF" };
    expect(receive(c, 2, config(other, 0, other, 9), 30).filter(e => e.type !== "decision")).toEqual([]);
    expect(c.ports.get(2)!.role).toBe("alternate");
    // B loses A and says it is the root itself: worse, but it is B's cable to speak for.
    receive(c, 2, config(B, 0, B, 2), 40);
    expect(c.ports.get(2)!.role).toBe("designated");
  });

  it("answers a worse claim on a port it speaks for", () => {
    const a = up(A, [1]);
    expect(sends(receive(a, 1, config(B, 0, B, 1), 10))).toEqual(["config@1"]);
    expect(isRoot(a)).toBe(true);
  });

  it("ignores its own BPDU come back to it", () => {
    const b = up(B, [1]);
    expect(sends(receive(b, 1, config(B, 0, B, 1), 10))).toEqual([]);
  });

  it("compares root, cost, sender, then port number, as numbers", () => {
    const v = (root: Bid, cost: number, sender: Bid, txPort: number) => ({ root, cost, sender, txPort });
    expect(compareVector(v(A, 9, C, 9), v(B, 0, A, 1)).field).toBe("root");
    expect(compareVector(v(A, 1, C, 9), v(A, 2, A, 1)).field).toBe("cost");
    expect(compareVector(v(A, 1, B, 9), v(A, 1, C, 1)).field).toBe("sender");
    expect(compareVector(v(A, 1, B, 2), v(A, 1, B, 10))).toEqual({ order: -8, field: "txPort" });   // Ethernet before Ethernet10
  });

  it("a port opens two forward delays after it becomes eligible, and a refresh does not start it again", () => {
    const b = up(B, [1]);
    receive(b, 1, config(A, 0, A, 1), 10);
    const port = b.ports.get(1)!;
    expect([port.role, port.phase, port.opensAt]).toEqual(["root", "listening", 2 * FORWARD_DELAY_MS]);   // eligible all along, first as designated
    const phase = (now: number) => timerExpired(b, { what: "phase", slot: 1, revision: port.phaseRevision }, now);
    phase(FORWARD_DELAY_MS);
    receive(b, 1, config(A, 0, A, 1), 16_000);
    expect([port.phase, port.opensAt]).toEqual(["learning", 2 * FORWARD_DELAY_MS]);
    phase(2 * FORWARD_DELAY_MS);
    expect(port.phase).toBe("forwarding");
  });
});

describe("bridges on cables", () => {
  it("suppressing every BPDU from the better bridge leaves its neighbour claiming the root; one delivery changes its mind", () => {
    let withhold = true;
    let n = 0;
    const net = new StpNetwork<string>(topology({ A, B }, [["A", 1, "B", 1]]), { send: from => (from.bridge === "A" && withhold ? false : `bpdu ${++n} from ${from.bridge}`) });
    runUntil(net, 60_000);
    const b = net.bridges.get("B")!;
    expect(isRoot(b)).toBe(true);
    expect(net.verdict()).toMatchObject({ done: true, settled: false, why: { what: "roots" } });

    withhold = false;
    let cause: Happening<string> | undefined;
    net.hooks.happened = h => { if (h.bridge === "B" && h.decisions.some(d => d.note === "root")) cause ??= h; };
    const sent: WireEnd[] = [];
    while (!cause) net.step();
    expect(cause.arrival!.ref).toMatch(/^bpdu \d+ from A$/);    // the very frame
    expect(b.root).toEqual(A);
    withhold = true;
    net.hooks.send = from => { sent.push(from); return from.bridge === "A" ? false : "b"; };
    runUntil(net, cause.at + MAX_AGE_MS + 500);
    expect(isRoot(b)).toBe(true);
    expect(sent.some(from => from.bridge === "B")).toBe(true);
  });

  it("a bridge two cables away cannot know the root until two deliveries have happened", () => {
    const net = new StpNetwork(topology({ A, B, C }, [["A", 1, "B", 1], ["B", 2, "C", 1]]));
    runUntil(net, 10);
    expect(roles(net).B.root).toBe("A");
    expect(net.bridges.get("C")!.root).toEqual(B);   // all it has heard of so far
    runUntil(net, 20);
    expect(roles(net).C).toMatchObject({ root: "A", cost: 2 });
  });

  it("the triangle: C blocks its end toward B because B's ID is lower, and goes on hearing B", () => {
    let because: any, heardAfter = 0;
    const net = new StpNetwork(triangle());
    net.hooks.happened = h => {
      if (h.bridge !== "C") return;
      because = h.decisions.find(d => d.note === "role" && d.to === "alternate") ?? because;
      if (h.arrival?.slot === 2 && h.at > 30_000) heardAfter++;
    };
    expect(settle(net)).toEqual({ done: true, settled: true });
    expect(roles(net)).toEqual({ A: { root: "A", cost: 0, roles: { 1: "designated", 2: "designated" } }, B: { root: "A", cost: 1, roles: { 1: "root", 2: "designated" } }, C: { root: "A", cost: 1, roles: { 1: "root", 2: "alternate" } } });
    expect(because).toMatchObject({ slot: 2, field: "sender", peer: B });
    expect(heardAfter).toBeGreaterThan(1);
  });

  it("no port forwards before 30 s, whatever is known sooner", () => {
    const net = new StpNetwork(triangle());
    const phaseAt = (at: number) => { runUntil(net, at); return net.bridges.get("A")!.ports.get(1)!.phase; };
    expect([14_999, 15_000, 29_999, 30_000].map(phaseAt)).toEqual(["listening", "learning", "learning", "forwarding"]);
  });

  it("losing the cable to the root: C goes to cost 2 at once on what B has said, and its port still waits 30 s", () => {
    const net = new StpNetwork(triangle());
    settle(net);
    const cut = net.now;
    net.apply(topology({ A, B, C }, TRIANGLE.filter(c => c[2] !== "C" || c[0] !== "A")));
    const c = net.bridges.get("C")!;
    expect([c.root, c.cost, c.rootPort, c.ports.get(2)!.phase]).toEqual([A, 2, 2, "listening"]);
    runUntil(net, cut + 29_999);
    expect(c.ports.get(2)!.phase).toBe("learning");
    runUntil(net, cut + 30_000);
    expect(c.ports.get(2)!.phase).toBe("forwarding");
    expect(settle(net)).toMatchObject({ settled: true });

    // …and restored: the way through B closes before the way to A opens, so there is never a loop.
    let looped = false;
    net.hooks.happened = () => { looped ||= [...net.allWires()].every(w => [w.a, w.b].every(e => net.bridges.get(e.bridge)!.ports.get(e.slot)?.phase === "forwarding")); };
    net.apply(triangle());
    expect(settle(net)).toMatchObject({ settled: true });
    expect([c.cost, c.rootPort, c.ports.get(2)!.phase, looped]).toEqual([1, 1, "blocking", false]);
  });

  it("the same loss with the cable still up is noticed only when the information expires", () => {
    let mute = false;
    const net = new StpNetwork(topology({ A, B }, [["A", 1, "B", 1]]), { send: from => (mute && from.bridge === "A" ? false : (undefined as never)) });
    settle(net);
    mute = true;
    runUntil(net, net.now + 10);   // what A had already sent lands
    const b = net.bridges.get("B")!, last = b.ports.get(1)!.received!;
    runUntil(net, last.expiresAt - 1);
    expect(isRoot(b)).toBe(false);
    runUntil(net, last.expiresAt);
    expect(isRoot(b)).toBe(true);
  });

  it("one lost hello is made good by the next, without reopening anything", () => {
    let drop = 0;
    const net = new StpNetwork(triangle(), { send: from => (drop > 0 && from.bridge === "A" ? (drop--, false) : (undefined as never)) });
    settle(net);
    drop = 2;
    const phases: string[] = [];
    net.hooks.happened = h => phases.push(...h.decisions.filter(d => d.note !== "heard").map(d => d.note));
    runUntil(net, net.now + 30_000);
    expect(phases).toEqual([]);
  });

  it("a topology change notification is repeated until it is acknowledged", () => {
    let tcns = 0, losing = 3;
    const net = new StpNetwork(topology({ A, B }, [["A", 1, "B", 1]]), {
      send: (_from, _to, _wire, message: StpMessage) => {
        if (message.kind === "tcn") tcns++;
        if (message.kind === "config" && message.tca && losing > 0) { losing--; return false; }
        return undefined as never;
      },
    });
    expect(settle(net)).toMatchObject({ settled: true });
    expect(tcns).toBe(4);
    expect(net.bridges.get("B")!.tcnPending).toBe(false);
  });

  it("a BPDU in flight on a cable that is pulled lands nowhere, even if another takes its port", () => {
    const lost: string[] = [];
    const net = new StpNetwork<string>(topology({ A, B }, [["A", 1, "B", 1, 500]]), { send: from => from.bridge, lost: ref => lost.push(ref) });
    const only = (cable: Cable) => { const t = topology({ A, B, C }, [cable]); return t; };
    net.apply(only(["B", 1, "C", 1, 900]));
    runUntil(net, 600);
    expect(lost.sort()).toEqual(["A", "B"]);
    expect(isRoot(net.bridges.get("B")!)).toBe(true);
  });

  it("the root's news keeps 20 bridges in a row and no more, and the verdict says who could not pass them on", () => {
    const chain = (n: number) => {
      const ids = Array.from({ length: n }, (_, i): [string, Bid] => [`S${i}`, { priority: 32768, mac: `02:00:00:00:00:${i.toString(16).padStart(2, "0").toUpperCase()}` }]);
      return topology(Object.fromEntries(ids), ids.slice(1).map((_, i): Cable => [`S${i}`, 2, `S${i + 1}`, 1]));
    };
    expect(settle(new StpNetwork(chain(20)))).toMatchObject({ settled: true });
    expect(settle(new StpNetwork(chain(25)))).toMatchObject({ settled: false, why: { what: "aged", bridge: "S19" } });
  });

  it("names two joined bridges with one ID, and leaves unjoined ones alone", () => {
    expect(duplicateBridges(topology({ A, B: A }, [["A", 1, "B", 1]]))).toEqual(["A", "B"]);
    expect(duplicateBridges(topology({ A, B: A }, []))).toBeNull();
  });
});

describe("settled trees agree with the graph solver", () => {
  let x = 20261225;
  const rand = (n: number) => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return (x >> 8) % n; };
  const randomTopology = () => {
    const n = 2 + rand(9), ids: Record<string, Bid> = {}, cables: Cable[] = [], used = new Map<string, number>();
    for (let i = 0; i < n; i++) ids[`S${i}`] = { priority: 4096 * (1 + rand(3)), mac: `02:00:00:00:${rand(200).toString(16).padStart(2, "0").toUpperCase()}:${i.toString(16).padStart(2, "0").toUpperCase()}` };
    const slot = (id: string) => { const s = (used.get(id) ?? 0) + 1 + rand(2); used.set(id, s); return s; };   // gaps, as real port numbers have
    for (let e = rand(2 * n) + 1; e > 0; e--) {
      const a = rand(n), b = rand(n);
      if (a !== b) cables.push([`S${a}`, slot(`S${a}`), `S${b}`, slot(`S${b}`), 1 + rand(400)]);
    }
    return topology(ids, cables);
  };
  const expected = (t: StpTopology) => Object.fromEntries([...solveSpanningTree(t)].map(([id, s]) => [id, s]));

  it("from cold, over 200 random networks with parallel cables, gaps and mixed latencies", () => {
    for (let i = 0; i < 200; i++) {
      const t = randomTopology(), net = new StpNetwork(t);
      expect(settle(net), `network ${i}`).toEqual({ done: true, settled: true });
      expect(roles(net), `network ${i}`).toEqual(expected(t));
    }
  });

  it("after a cable is pulled, put back, or a priority changed on a settled network", () => {
    for (let i = 0; i < 100; i++) {
      const t = randomTopology(), net = new StpNetwork(t);
      settle(net);
      const less: StpTopology = { bridges: t.bridges, wires: new Map([...t.wires].filter(() => rand(4) > 0)) };
      const moved: StpTopology = { bridges: new Map([...t.bridges].map(([id, bid], j) => [id, j === 0 ? { ...bid, priority: 0 } : bid])), wires: t.wires };
      for (const next of [less, t, moved]) {
        net.apply(next);
        expect(settle(net), `network ${i}`).toEqual({ done: true, settled: true });
        expect(roles(net), `network ${i}`).toEqual(expected(next));
      }
    }
  });

  it("whatever order the bridges and cables are listed in, the same BPDUs are sent", () => {
    const trace = (t: StpTopology) => {
      const out: string[] = [];
      const net = new StpNetwork<undefined>({ bridges: new Map(), wires: new Map() }, {
        send: (from, to, _wire, message) => { out.push(`${net.now} ${from.bridge}/${from.slot} to ${to.bridge}/${to.slot} ${JSON.stringify(message)}`); return undefined; },
      });
      net.apply(t);
      settle(net);
      return out.sort();
    };
    for (let i = 0; i < 20; i++) {
      const t = randomTopology();
      expect(trace({ bridges: new Map([...t.bridges].reverse()), wires: new Map([...t.wires].reverse()) })).toEqual(trace(t));
    }
  });
});
