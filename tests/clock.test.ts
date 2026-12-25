/** The virtual-time queue (src/clock.ts): what is due comes out in order of when, and time never goes back. */
import { describe, it, expect } from "bun:test";
import { EventQueue } from "../src/clock";

const drain = (q: EventQueue<string>) => { const out: string[] = []; for (let e = q.take(); e; e = q.take()) out.push(e.item); return out; };

describe("virtual-time queue", () => {
  it("orders by due time, then priority, then the order scheduled", () => {
    const q = new EventQueue<string>();
    q.schedule(20, 0, "later");
    q.schedule(10, 1, "timer");
    q.schedule(10, 0, "frame 1");
    q.schedule(10, 0, "frame 2");
    q.schedule(0, 5, "now");
    expect(drain(q)).toEqual(["now", "frame 1", "frame 2", "timer", "later"]);
  });

  it("a slow cable delivers after a fast one, however they were sent", () => {
    const q = new EventQueue<string>();
    q.schedule(500, 0, "500 ms link");
    q.schedule(1, 0, "1 ms link");
    expect(q.nextTime()).toBe(1);
    expect(q.take()!.item).toBe("1 ms link");
    expect(q.now).toBe(1);
    expect(q.size).toBe(1);
  });

  it("the clock moves only when an event is taken, and refuses the past", () => {
    const q = new EventQueue<string>(100);
    q.schedule(150, 0, "x");
    expect(q.now).toBe(100);
    q.take();
    expect(q.now).toBe(150);
    expect(() => q.schedule(149, 0, "late")).toThrow("already 150 ms");
    expect(() => q.schedule(NaN, 0, "never")).toThrow();
    q.schedule(150, 0, "at once");      // something may be due immediately
    expect(q.take()!.item).toBe("at once");
    expect(q.take()).toBeNull();
    expect(q.nextTime()).toBeNull();
  });

  it("agrees with a stable sort over many events added while it runs", () => {
    const q = new EventQueue<number>();
    const expected: { at: number; priority: number; n: number }[] = [];
    let x = 7;
    const rand = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
    for (let n = 0; n < 2000; n++) { const e = { at: rand(300), priority: rand(3), n }; expected.push(e); q.schedule(e.at, e.priority, n); }
    expected.sort((a, b) => a.at - b.at || a.priority - b.priority || a.n - b.n);
    expect(Array.from({ length: 2000 }, () => q.take()!.item)).toEqual(expected.map(e => e.n));
  });
});
