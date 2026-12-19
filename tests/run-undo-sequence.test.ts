// Every step of the history, for edits made while a run is in flight (release
// review V4). Two moves of a server while a DHCP request is paused — there and
// back — left the history one step short: the second move's point also had to
// carry everything the run did afterwards, so one Undo took back the lease and
// the move together. The final state and the Undo/Redo round trip were both
// right, which is why the earlier tests passed; what was wrong was a state in
// the MIDDLE. So these compare every intermediate Undo and Redo against the
// sequence of operations that committed:
//
//   the network before the run · after each real edit · when the run was over
//
// An edit that changes nothing (the value it already has) commits nothing. An
// edit that puts a value BACK is a real edit — the one before it committed.
// What the run did before an edit made in flight belongs to that edit's step
// (the existing rule, tests/run-undo.test.ts); once the run is over, what it
// did is a step of its own and a later edit is another.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state, networkSnapshot } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { stepOnce, stopSimulation } from "../src/engine";
import { registerNoopCallbacks, resetState } from "./helpers";

type Frames = { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
const frames = globalThis as unknown as Frames;
let raf: unknown, caf: unknown;
beforeAll(() => {
  registerNoopCallbacks({ stopSimulation });
  raf = frames.requestAnimationFrame; caf = frames.cancelAnimationFrame;
  frames.requestAnimationFrame = () => 1;
  frames.cancelAnimationFrame = () => {};
});
afterAll(() => { frames.requestAnimationFrame = raf; frames.cancelAnimationFrame = caf; });
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const bare = () => networkSnapshot({ selectedId: null, configuringId: null });
const active = () => state.simulation.status === "running" || state.simulation.status === "paused";
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
// What a learner would see of a state: where W is, its gateway, and A's lease.
const seen = () => `W@${dev("W").x},${dev("W").y} gw=${dev("W").config.gatewayIpv4Address || "-"} A=${dev("A").config.ipv4Address || "-"}`;
const LAB = `
  add computer A at 100 100
  add server W at 500 100
  link A W
  ip W 10.0.0.1/24
  gateway W 10.0.0.254
  cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
  move W 400 400`;
type End = "completed" | "stopped";

// Start a DHCP request, pause it, perform `ops` ("step" advances the run), end
// the run, then walk the whole history back and forward again.
function walk(ops: string[], end: End): string[] {
  script(LAB);
  const [base] = [state.undoStack.length];
  const committed = [{ net: bare(), seen: seen() }];
  const commit = () => { if (bare() !== committed[committed.length - 1].net) committed.push({ net: bare(), seen: seen() }); };
  expect(exec("dhcp A").ok).toBe(true);
  exec("pause");
  for (const op of ops) {
    if (op === "step") { if (active()) stepOnce(); continue; }
    if (!active()) commit();                                                 // the run is over: what it did is a step that has ended
    const was = bare();
    expect([op, exec(op).ok]).toEqual([op, true]);
    if (bare() !== was) committed.push({ net: bare(), seen: seen() });       // a real edit: a step of its own
  }
  if (end === "stopped") exec("stop");
  else { exec("play"); for (let i = 0; active(); i++) { if (i > 2000) throw new Error("the run never ended"); stepOnce(); } }
  commit();                                                                  // what the run did since the last edit, if anything
  const want = committed.map(c => c.seen);
  const context = `${ops.join("; ")} — ${end}`;
  expect([context, state.undoStack.length - base, state.redoStack.length]).toEqual([context, committed.length - 1, 0]);
  for (let i = committed.length - 2; i >= 0; i--) {
    expect([context, `undo to ${i}`, exec("undo").ok]).toEqual([context, `undo to ${i}`, true]);
    expect([context, `undo to ${i}`, seen()]).toEqual([context, `undo to ${i}`, want[i]]);
    expect(bare() === committed[i].net).toBe(true);
  }
  expect(state.undoStack.length).toBe(base);
  for (let i = 1; i < committed.length; i++) {
    expect([context, `redo to ${i}`, exec("redo").ok]).toEqual([context, `redo to ${i}`, true]);
    expect([context, `redo to ${i}`, seen()]).toEqual([context, `redo to ${i}`, want[i]]);
    expect(bare() === committed[i].net).toBe(true);
  }
  expect(state.redoStack.length).toBe(0);
  return want;
}

const AWAY = "move W 600 600", BACK = "move W 400 400", ELSEWHERE = "move W 500 500";
const GW2 = "gateway W 10.0.0.253", GW1 = "gateway W 10.0.0.254";
const LEASE = "A=10.0.0.50";

describe("the reviewer's case: a server moved away and back while a DHCP request is paused", () => {
  it("first Undo: back where it was, no lease. Second: moved away, no lease. Third: where it was", () => {
    expect(walk([AWAY, BACK, "step", "step", "step", "step"], "completed")).toEqual([
      "W@400,400 gw=10.0.0.254 A=-",
      "W@600,600 gw=10.0.0.254 A=-",
      "W@400,400 gw=10.0.0.254 A=-",
      `W@400,400 gw=10.0.0.254 ${LEASE}`,
    ]);
  });

  it("the same with a setting: the gateway changed and changed back", () => {
    expect(walk([GW2, GW1], "completed")).toEqual([
      "W@400,400 gw=10.0.0.254 A=-",
      "W@400,400 gw=10.0.0.253 A=-",
      "W@400,400 gw=10.0.0.254 A=-",
      `W@400,400 gw=10.0.0.254 ${LEASE}`,
    ]);
  });
});

describe("every intermediate Undo and Redo, for edits made while a run is paused", () => {
  const EDITS: [string, string[]][] = [
    ["a reversal (a move there and back)", [AWAY, BACK]],
    ["a reversal of a setting", [GW2, GW1]],
    ["a repeat (the same move twice)", [AWAY, AWAY]],
    ["a repeat of a setting", [GW2, GW2]],
    ["a repeat of what it already has", [BACK, GW1]],
    ["two distinct edits", [AWAY, GW2]],
    ["two distinct moves", [AWAY, ELSEWHERE]],
    ["a reversal and then another edit", [AWAY, BACK, GW2]],
    ["there, back and there again", [AWAY, BACK, AWAY]],
    ["a repeat between a reversal", [AWAY, AWAY, BACK, BACK]],
    ["a move and a setting, both put back", [AWAY, GW2, BACK, GW1]],
  ];
  // Where the run's steps fall among the edits: none until the end, one after
  // the first edit, two before any edit, and one after every edit.
  const TIMINGS: [string, (edits: string[]) => string[]][] = [
    ["no step between", e => e],
    ["a step after the first", e => [e[0], "step", ...e.slice(1)]],
    ["two steps before the first", e => ["step", "step", ...e]],
    ["a step after each", e => e.flatMap(x => [x, "step"])],
  ];
  for (const [what, edits] of EDITS) {
    for (const [when, place] of TIMINGS) {
      for (const end of ["completed", "stopped"] as End[]) {
        it(`${what} · ${when} · the run ${end}`, () => { walk(place(edits), end); });
      }
    }
  }
});

describe("random edits and steps under a paused run: the history is the sequence that committed", () => {
  const OPS = [AWAY, BACK, ELSEWHERE, GW1, GW2, "step", "step"];
  for (const seed of Array.from({ length: 60 }, (_, i) => i + 1)) {
    it(`seed ${seed}`, () => {
      let x = seed * 2654435761 >>> 0;
      const pick = (n: number) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return Math.floor(x / 4294967296 * n); };
      const ops = Array.from({ length: 2 + pick(7) }, () => OPS[pick(OPS.length)]);
      walk(ops, pick(3) === 0 ? "stopped" : "completed");
    });
  }
});
