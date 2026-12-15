// The lines the canvas draws in place of hidden cables — a collapsed LAN's line
// to each router, a workstation group's aggregate line — are DERIVED from the
// real cables and from what is hidden in what (syncView in devices.ts, over
// projectCables in topology.ts). They are a drawing: nothing that reasons about
// the network walks one, and no edit may change one while leaving the cables
// behind it alone. These tests pin both halves — the drawing is always the
// projection of the cables, and the network underneath never notices it.
import { describe, it, expect, beforeEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo, redo } from "../src/state";
import { runConsoleCommand, runConsoleScript } from "../src/commands";
import { aggregateCables, isPhysicalLink, collapseLan } from "../src/devices";
import { diagnoseRuntimeState } from "../src/diagnostics";
import type { Device, Link } from "../src/types";

registerNoopCallbacks();
beforeEach(() => resetState());

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const nameOf = (id: string) => state.devices.find(d => d.id === id)?.name ?? "?";
const run = (line: string) => runConsoleCommand(line);
const build = (script: string) => expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
const shown = () => state.devices.filter(d => !d.hidden).map(d => d.name).sort();
const cables = (): Link[] => state.links.filter(isPhysicalLink);
const cableNames = () => cables().map(l => [nameOf(l.from), nameOf(l.to)].sort().join("–")).sort();
// Each drawn line as "A–B", ends sorted.
const lines = () => state.links.filter(l => l.proxy).map(l => [nameOf(l.from), nameOf(l.to)].sort().join("–")).sort();
const pings = (from: string, to: string): boolean => (run(`run ping ${from} ${to}`).data as { success?: boolean } | undefined)?.success === true;

// ─── Review D12, first half: a group is not a bridge ─────────────────────────
// A on S1 and B on S2, with no cable between the switches, gathered into one
// group. The group draws a line to each switch; LAN discovery walked those
// lines, so collapsing S1 swallowed S2 as well.
describe("collapsing a LAN follows cables, never a group's lines (D12)", () => {
  const split = () => build(`
    add computer A at 100 100
    add computer B at 100 300
    add switch S1 at 300 100
    add switch S2 at 300 300
    link A S1
    link B S2
    group Lab A B
  `);

  it("a group spanning two networks cannot be swallowed: the collapse is refused, and says why", () => {
    split();
    const before = { shown: shown(), lines: lines(), undo: state.undoStack.length };
    const result = run("collapse S1");
    expect(result.ok).toBe(false);
    expect(result.output.join(" ")).toBe("Collapsing S1 would hide Lab — but Lab is a workstation group with 1 device on a different network (B), which no cable joins to S1. Expand Lab into its PCs first.");
    expect({ shown: shown(), lines: lines(), undo: state.undoStack.length }).toEqual(before);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("the refusal comes from the mutator, so the canvas gesture and the inspector get it too", () => {
    split();
    expect(collapseLan(named("S2")).ok).toBe(false);
    expect(shown()).toEqual(["Lab", "S1", "S2"]);
  });

  it("with the group expanded, each switch collapses to its own LAN", () => {
    split();
    expect(run("expand Lab").ok).toBe(true);
    expect(run("collapse S1").ok).toBe(true);
    expect(shown()).toEqual(["B", "S1 LAN", "S2"]);        // S2 and B are a different network
    expect(run("collapse S2").ok).toBe(true);
    expect(shown()).toEqual(["S1 LAN", "S2 LAN"]);
    expect(lines()).toEqual([]);                             // no cable joins them, so no line does
  });

  it("a group wholly on the LAN goes in whole — an uncabled workstation with it — and comes back with its line", () => {
    build(`
      add switch S at 300 100
      add router R at 500 100
      link S R
      add group Lab at 100 100
      groupsize Lab 3
      link Lab S
      unlink PC-3 S
      ip PC-1 10.0.0.1/24
      ip PC-2 10.0.0.2/24
    `);
    expect(lines()).toEqual(["Lab–S"]);
    const wires = cableNames();
    expect(run("collapse S").ok).toBe(true);
    expect(shown()).toEqual(["R", "S LAN"]);
    expect(lines()).toEqual(["R–S LAN"]);
    expect(cableNames()).toEqual(wires);                     // collapse is a drawing: no cable changed
    expect(pings("PC-1", "10.0.0.2")).toBe(true);
    expect(run("expand \"S LAN\"").ok).toBe(true);
    expect(shown()).toEqual(["Lab", "R", "S"]);
    expect(lines()).toEqual(["Lab–S"]);
    expect(aggregateCables(state.links.find(l => l.proxy)!).map(l => nameOf(l.from)).sort()).toEqual(["PC-1", "PC-2"]);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("a LAN's line to a router stands for the cables that cross its edge, and undo/redo keep the drawing whole", () => {
    build(`
      add computer A at 100 100
      add switch S at 300 100
      add router R at 500 100
      add router R2 at 500 300
      link A S
      link S R
      link S R2
    `);
    run("collapse S as Small");
    expect(lines()).toEqual(["R2–Small", "R–Small"]);
    undo();
    expect([shown(), lines()]).toEqual([["A", "R", "R2", "S"], []]);
    redo();
    expect([shown(), lines()]).toEqual([["R", "R2", "Small"], ["R2–Small", "R–Small"]]);
    expect(diagnoseRuntimeState()).toEqual([]);
  });
});

// ─── Review D12, second half: a cable between two groups has a line ─────────
// A and B cabled directly, each gathered into its own group. The cable is
// hidden (both ends are), and the line was only ever built to a SHOWN peer —
// so there was none: two groups that could ping each other with nothing drawn
// between them, and expanding one still drew nothing.
describe("a cable whose two ends are in different groups is drawn between the groups (D12)", () => {
  const pair = () => build(`
    add computer A at 100 100
    add computer B at 400 100
    link A B
    ip A 10.0.0.1/24
    ip B 10.0.0.2/24
    group GA A
    group GB B
  `);

  it("one line GA–GB stands for the one cable, and the ping it carries still succeeds", () => {
    pair();
    expect(shown()).toEqual(["GA", "GB"]);
    expect(lines()).toEqual(["GA–GB"]);
    expect(aggregateCables(state.links.find(l => l.proxy)!).map(l => [nameOf(l.from), nameOf(l.to)].sort().join("–"))).toEqual(["A–B"]);
    expect(pings("A", "10.0.0.2")).toBe(true);
  });

  for (const order of [["GA", "GB"], ["GB", "GA"]]) {
    it(`expanding ${order[0]} then ${order[1]} redraws the line each time, down to the bare cable`, () => {
      pair();
      expect(run(`expand ${order[0]}`).ok).toBe(true);
      const bare = order[0] === "GA" ? "A" : "B";
      expect(lines()).toEqual([[bare, order[1]].sort().join("–")]);          // one end shown, the other still a group
      expect(cables().every(l => l.hidden)).toBe(true);
      expect(run(`expand ${order[1]}`).ok).toBe(true);
      expect(lines()).toEqual([]);
      expect(cables().map(l => !!l.hidden)).toEqual([false]);               // the cable is drawn as itself again
      expect(cableNames()).toEqual(["A–B"]);
      expect(pings("A", "10.0.0.2")).toBe(true);
      expect(diagnoseRuntimeState()).toEqual([]);
    });
  }

  it("grouping, collapsing and expanding never add, remove or re-end a cable", () => {
    build(`
      add computer A at 100 100
      add computer B at 100 200
      add computer C at 100 300
      add switch S1 at 300 100
      add switch S2 at 300 300
      add router R at 500 200
      link A S1
      link B S1
      link C S2
      link S1 R
      link S2 R
    `);
    const wires = cableNames();
    for (const line of ["group Lab A B", "collapse S1", "collapse S2", "expand \"S1 LAN\"", "expand Lab", "expand \"S2 LAN\"", "group Odd A C", "expand Odd"]) {
      expect([line, run(line).ok]).toEqual([line, true]);
      expect([line, cableNames()]).toEqual([line, wires]);
      expect([line, diagnoseRuntimeState()]).toEqual([line, []]);
    }
    expect(lines()).toEqual([]);
    expect(state.links.some(l => l.hidden)).toBe(false);
    expect(shown()).toEqual(["A", "B", "C", "R", "S1", "S2"]);
  });
});
