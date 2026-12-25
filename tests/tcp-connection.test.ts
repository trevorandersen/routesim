/**
 * One TCP connection, end to end, with no simulator: two `Connection`s
 * (transport/tcp.ts) joined by a wire that this file holds. The wire can lose,
 * repeat and reorder segments, and time is whatever the test says it is.
 */
import { describe, it, expect } from "bun:test";
import * as tcp from "../src/transport/tcp";
import type { Connection, Reaction, Segment, SentSegment, TcpEvent } from "../src/transport/tcp";
import { deliver, find, newEndpoint, BACKLOG } from "../src/transport/endpoint";
import { octets, textOf } from "../src/transport/wire";
import { mulberry32 } from "../src/prng";

const A = { ip: "10.0.0.1", port: 40000 }, B = { ip: "10.0.0.2", port: 80 };
const DELAY = 10;

interface Options { mss?: number; issA?: number; issB?: number; lose?: (s: SentSegment, from: "a" | "b", nth: number) => boolean; delay?: (nth: number) => number; twice?: (nth: number) => boolean; readB?: boolean }

/** Two ends and the wire between them. */
class Pair {
  now = 0;
  a: Connection;
  b: Connection | null = null;
  got = { a: "", b: "" };
  events: { a: TcpEvent[]; b: TcpEvent[] } = { a: [], b: [] };
  wire: string[] = [];                      // every segment sent: who, flags, relative seq, length
  private due: { at: number; n: number; to: "a" | "b"; s: Segment }[] = [];
  private nth = 0;
  constructor(private o: Options = {}) {
    this.a = tcp.connect("a", A, B, o.issA ?? 1000, o.mss);
    this.send("a");
  }
  end(side: "a" | "b") { return side === "a" ? this.a : this.b!; }
  private out: Record<"a" | "b", Reaction> = { a: { segments: [], events: [], note: () => {} }, b: { segments: [], events: [], note: () => {} } };
  /** Read what has come (unless B is not reading), then send what may be sent. */
  send(side: "a" | "b") {
    const c = this.end(side), out = this.out[side];
    this.events[side].push(...out.events.splice(0));
    if (side === "a" || this.o.readB !== false) this.got[side] += tcp.read(c);
    tcp.flush(c, this.now, out);
    for (const s of out.segments.splice(0)) {
      const nth = ++this.nth, iss = c.iss;
      this.wire.push(`${side} ${s.flags} ${tcp.seqDiff(s.seq, iss)}+${s.data.length}${s.again ? " again" : ""}`);
      if (this.o.lose?.(s, side, nth)) continue;
      const to = side === "a" ? "b" as const : "a" as const, at = this.now + (this.o.delay?.(nth) ?? DELAY);
      this.due.push({ at, n: nth, to, s });
      if (this.o.twice?.(nth)) this.due.push({ at: at + 1, n: nth + 0.5, to, s });
    }
  }
  /** One arrival or expiry. False when there is nothing left to happen. */
  step(): boolean {
    this.due.sort((x, y) => x.at - y.at || x.n - y.n);
    const timers = (["a", "b"] as const).flatMap(side => { const c = side === "a" ? this.a : this.b; return c?.timer ? [{ side, at: c.timer.at }] : []; }).sort((x, y) => x.at - y.at);
    const next = this.due[0];
    if (!next && !timers.length) return false;
    if (next && (!timers.length || next.at <= timers[0].at)) {
      this.due.shift();
      this.now = next.at;
      if (next.to === "b" && !this.b) {
        if (next.s.flags !== "syn") return true;
        this.b = tcp.accept("b", B, A, this.o.issB ?? 5000, next.s, this.o.mss);
      } else tcp.receive(this.end(next.to), next.s, this.now, this.out[next.to]);
      this.send(next.to);
    } else {
      this.now = timers[0].at;
      tcp.timerExpired(this.end(timers[0].side), this.now, this.out[timers[0].side]);
      this.send(timers[0].side);
    }
    return true;
  }
  run(limit = 2000) { for (let i = 0; this.step(); i++) if (i > limit) throw new Error("never settles"); return this; }
  write(side: "a" | "b", text: string) { const n = tcp.write(this.end(side), text); this.send(side); return n; }
  close(side: "a" | "b") { tcp.shutdown(this.end(side)); this.send(side); }
  states() { return [this.a.state, this.b?.state ?? null]; }
}

const open = (o: Options = {}) => new Pair(o).run();

describe("sequence numbers", () => {
  it("wrap at 32 bits, and compare across the wrap", () => {
    expect(tcp.seqAdd(0xffffffff, 1)).toBe(0);
    expect(tcp.seqDiff(5, 0xfffffffe)).toBe(7);
    expect(tcp.seqDiff(0xfffffffe, 5)).toBe(-7);
    expect(tcp.seqDiff(9, 9)).toBe(0);
  });
});

describe("the handshake", () => {
  it("each end learns that it is connected at a different moment", () => {
    const p = new Pair();
    expect(p.states()).toEqual(["SYN-SENT", null]);
    p.step();
    expect(p.states()).toEqual(["SYN-SENT", "SYN-RECEIVED"]);
    p.step();
    expect(p.states()).toEqual(["ESTABLISHED", "SYN-RECEIVED"]);   // the client is connected, the server does not know
    p.step();
    expect(p.states()).toEqual(["ESTABLISHED", "ESTABLISHED"]);
    expect(p.wire).toEqual(["a syn 0+0", "b syn-ack 0+0", "a ack 1+0"]);
    expect(p.step()).toBe(false);                                  // no timer is left running
    expect([p.events.a, p.events.b]).toEqual([["connected"], ["accepted"]]);
  });

  // A lost SYN-ACK is made good by the client asking again, so both go twice.
  for (const [what, flags, again] of [["the SYN", "syn", 1], ["the SYN-ACK", "syn-ack", 2], ["the final ACK", "ack", 1]] as const) {
    it(`recovers when ${what} is lost once`, () => {
      let lost = false;
      const p = open({ lose: s => !lost && s.flags === flags && (lost = true) });
      expect(lost).toBe(true);
      expect(p.states()).toEqual(["ESTABLISHED", "ESTABLISHED"]);
      expect(p.wire.filter(line => line.endsWith("again")).length).toBe(again);
      expect(p.now).toBeGreaterThanOrEqual(tcp.RTO_MS);
    });
  }

  it("a final ACK that never arrives leaves one end connected and the other not", () => {
    const p = open({ lose: (s, from) => from === "a" && s.flags === "ack" });
    expect(p.states()).toEqual(["ESTABLISHED", "CLOSED"]);
    expect(p.b!.ending).toBe("timeout");
    expect(p.wire.filter(line => line.startsWith("b syn-ack")).length).toBe(1 + tcp.MAX_RETRIES);
  });

  it("waits twice as long each time, and gives up", () => {
    const p = open({ lose: () => true });
    expect([p.a.state, p.a.ending]).toEqual(["CLOSED", "timeout"]);
    expect(p.wire).toEqual(["a syn 0+0", "a syn 0+0 again", "a syn 0+0 again", "a syn 0+0 again"]);
    expect(p.now).toBe(1000 + 2000 + 4000 + 8000);
  });

  it("only a reset that acknowledges our SYN refuses the connection", () => {
    const refuse = (s: Partial<Segment>) => {
      const p = new Pair();
      const out: Reaction = { segments: [], events: [], note: () => {} };
      tcp.receive(p.a, { flags: "rst-ack", seq: 0, ack: 0, window: 0, data: "", ...s }, 0, out);
      return [p.a.state, p.a.ending, out.segments.length];
    };
    expect(refuse({ ack: 1001 })).toEqual(["CLOSED", "refused", 0]);
    expect(refuse({ ack: 999 })).toEqual(["SYN-SENT", null, 0]);
    expect(refuse({ flags: "rst", ack: 1001 })).toEqual(["SYN-SENT", null, 0]);
    expect(refuse({ flags: "syn-ack", ack: 7 })).toEqual(["SYN-SENT", null, 1]);   // for some other attempt: reset it
  });
});

describe("data", () => {
  it("HELLO at three octets a segment, with the first one lost", () => {
    let lost = false;
    const p = open({ mss: 3, lose: s => !lost && s.data === "HEL" && (lost = true) });
    p.write("a", "HELLO");
    p.run();
    expect(p.got.b).toBe("HELLO");
    expect(p.wire.slice(3)).toEqual(["a ack 1+3", "a ack 4+2", "b ack 1+0", "a ack 1+3 again", "b ack 1+0"]);
    expect(p.a.totals.sent).toBe(5);              // counted once, however often it is sent
    expect(p.b!.totals.received).toBe(5);
    expect(p.events.b.filter(e => e === "readable").length).toBe(1);   // nothing is released before the gap is filled
  });

  it("the acknowledgement of data can be lost too", () => {
    let lost = 0;
    const p = open({ lose: (s, from) => from === "b" && s.flags === "ack" && lost++ === 0 });
    p.write("a", "once");
    p.run();
    expect(p.got.b).toBe("once");                 // sent twice, delivered once
    expect(p.wire.filter(l => l === "a ack 1+4 again").length).toBe(1);
  });

  it("crosses the end of the sequence space", () => {
    const p = open({ mss: 4, issA: 0xfffffffa, issB: 0xffffffff });
    p.write("a", "0123456789abcdef");
    p.run();
    p.write("b", "back");
    p.run();
    expect([p.got.b, p.got.a]).toEqual(["0123456789abcdef", "back"]);
    expect(p.a.una).toBeLessThan(100);            // it did wrap
  });

  it("puts segments that overtake each other, or arrive twice, back in order", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = mulberry32(seed);
      const p = open({ mss: 7 });
      Object.assign((p as unknown as { o: Options }).o, { delay: () => 1 + Math.floor(random() * 40), twice: () => random() < 0.3, lose: () => random() < 0.1 });
      const text = Array.from({ length: 300 }, (_, i) => String.fromCharCode(33 + (i % 90))).join("");
      p.write("a", text);
      p.close("a");
      p.run();
      expect({ seed, got: p.got.b === text || p.a.ending }).toEqual({ seed, got: p.a.ending === "timeout" ? "timeout" : true });
      expect(text.startsWith(p.got.b)).toBe(true);     // never a wrong octet, whatever happened
    }
  });

  it("carries octets: a character split between segments arrives whole", () => {
    const p = open({ mss: 1 });
    const data = octets("né → 水");
    expect(data.length).toBe(11);
    p.write("a", data);
    p.run();
    expect(textOf(p.got.b)).toBe("né → 水");
  });

  it("sends no more than four full segments ahead", () => {
    const p = open({ mss: 10 });
    p.write("a", "x".repeat(200));
    expect(p.wire.filter(l => l.startsWith("a ack") && !l.endsWith("+0")).length).toBe(4);
    p.run();
    expect(p.got.b.length).toBe(200);
  });
});

describe("a reader that falls behind", () => {
  it("shuts its window; the sender waits, asks, and goes on when there is room", () => {
    const p = open({ readB: false });
    let text = "z".repeat(tcp.BUFFER);
    p.write("a", text);
    while (p.a.sendBuf.length) p.step();
    p.write("a", "more");
    text += "more";
    expect(tcp.receiveWindow(p.b!)).toBe(0);
    expect(p.a.timer!.kind).toBe("persist");
    p.step();                                              // the timer: one octet, past the window
    expect(p.wire.at(-1)).toBe(`a ack ${1 + tcp.BUFFER}+1`);
    p.step();
    expect(p.b!.totals.received).toBe(tcp.BUFFER);         // no room for it
    p.got.b += tcp.read(p.b!);                             // the program reads at last
    (p as unknown as { o: Options }).o.readB = true;
    p.send("b");                                           // …which is worth an acknowledgement of its own
    p.run();
    expect(p.got.b).toBe(text);
    expect(p.a.ending).toBeNull();
  });

  it("is given up on when it never reads", () => {
    const p = open({ readB: false });
    p.write("a", "z".repeat(tcp.BUFFER));
    while (p.a.sendBuf.length) p.step();
    p.write("a", "more");
    p.run();
    expect([p.a.state === "CLOSED", p.a.ending ?? "waiting"]).toEqual([true, "stalled"]);
  });

  it("takes only what the send buffer has room for", () => {
    const p = open({ readB: false });
    expect(p.write("a", "z".repeat(tcp.BUFFER + 100))).toBe(tcp.BUFFER);
  });
});

describe("closing", () => {
  it("one direction at a time, and the last to close waits for no one", () => {
    const p = open();
    p.close("a");
    expect(p.states()).toEqual(["FIN-WAIT-1", "ESTABLISHED"]);
    p.run();
    expect(p.states()).toEqual(["FIN-WAIT-2", "CLOSE-WAIT"]);
    p.write("b", "still talking");                          // the other direction is open
    p.run();
    expect(p.got.a).toBe("still talking");
    p.close("b");
    expect(p.b!.state).toBe("LAST-ACK");
    p.run();
    expect(p.states()).toEqual(["TIME-WAIT", "CLOSED"]);
    expect(p.b!.ending).toBe("closed");
  });

  it("both at once", () => {
    const p = open();
    p.close("a"); p.close("b");
    p.step(); p.step();
    expect(p.states()).toEqual(["CLOSING", "CLOSING"]);
    p.run();
    expect(p.states()).toEqual(["TIME-WAIT", "TIME-WAIT"]);
  });

  it("sends what is queued before the FIN, in the order it was written", () => {
    const p = open({ mss: 2 });
    p.write("a", "abcdefghijkl");
    p.close("a");
    expect(p.a.fin).toBe("wanted");                         // four segments out, and the rest still to go
    p.run();
    expect([p.got.b, p.b!.state]).toEqual(["abcdefghijkl", "CLOSE-WAIT"]);
  });

  for (const from of ["a", "b"] as const) {
    it(`a lost FIN from ${from === "a" ? "the first to close" : "the last"} is sent again`, () => {
      let lost = false;
      const p = open({ lose: (s, side) => !lost && side === from && s.flags === "fin-ack" && (lost = true) });
      p.close("a"); p.run(); p.close("b"); p.run();
      expect(lost).toBe(true);
      expect(p.states()).toEqual(["TIME-WAIT", "CLOSED"]);
    });
  }

  it("a FIN that overtakes data does not end the stream early", () => {
    const p = open({ mss: 4 });
    let first = true;
    (p as unknown as { o: Options }).o.lose = s => first && s.data === "late" && !(first = false);
    p.write("a", "late"); p.close("a");
    p.step();
    expect(p.b!.state).toBe("ESTABLISHED");                 // the FIN is here; what it ends is not
    p.run();
    expect([p.got.b, p.b!.state]).toEqual(["late", "CLOSE-WAIT"]);
  });

  it("a reset ends it at once, and only when it is in the right place", () => {
    const p = open();
    const out: Reaction = { segments: [], events: [], note: () => {} };
    tcp.receive(p.b!, { flags: "rst", seq: p.b!.rcvNxt + 50, ack: 0, window: 0, data: "" }, p.now, out);
    expect(p.b!.state).toBe("ESTABLISHED");
    tcp.receive(p.b!, { flags: "rst", seq: p.b!.rcvNxt, ack: 0, window: 0, data: "" }, p.now, out);
    expect([p.b!.state, p.b!.ending]).toEqual(["CLOSED", "reset"]);
    expect(out.segments).toEqual([]);
  });
});

describe("which connection a segment belongs to", () => {
  const on = { listens: (port: number) => port === 80, iss: () => 9 };
  const quiet = (): Reaction => ({ segments: [], events: [], note: () => {} });
  const syn = (seq = 100): Segment => ({ flags: "syn", seq, ack: 0, window: 8192, data: "" });

  it("two clients of one listener have a connection each — also from the same port", () => {
    const e = newEndpoint("B", "B");
    for (const client of [A, { ip: "10.0.0.3", port: A.port }, { ...A, port: 40001 }]) expect(deliver(e, B, client, syn(), 0, on, quiet()).to).toBe("new");
    expect(e.connections.length).toBe(3);
    expect(find(e, B, A)!.id).not.toBe(find(e, B, { ...A, port: 40001 })!.id);
    expect(deliver(e, B, A, syn(), 0, on, quiet()).to).toBe("connection");   // the same SYN again makes no other
    expect(e.connections.length).toBe(3);
  });

  it("answers what belongs to nothing with a reset, but never answers a reset", () => {
    const e = newEndpoint("B", "B");
    expect(deliver(e, { ...B, port: 81 }, A, syn(100), 0, on, quiet())).toEqual({ to: "nobody", why: "closed", reset: { flags: "rst-ack", seq: 0, ack: 101, window: 0, data: "" } });
    expect(deliver(e, B, A, { flags: "ack", seq: 5, ack: 77, window: 1, data: "x" }, 0, on, quiet())).toEqual({ to: "nobody", why: "unknown", reset: { flags: "rst", seq: 77, ack: 0, window: 0, data: "" } });
    expect(deliver(e, B, A, { flags: "rst", seq: 5, ack: 0, window: 0, data: "" }, 0, on, quiet())).toEqual({ to: "nobody", why: "unknown", reset: null });
  });

  it("keeps a limited number of half-open connections, and drops further SYNs", () => {
    const e = newEndpoint("B", "B");
    for (let i = 0; i < BACKLOG; i++) expect(deliver(e, B, { ...A, port: 1000 + i }, syn(), 0, on, quiet()).to).toBe("new");
    expect(deliver(e, B, A, syn(), 0, on, quiet())).toEqual({ to: "nobody", why: "full", reset: null });
  });
});
