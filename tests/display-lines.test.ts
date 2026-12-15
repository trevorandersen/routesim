// The lines the canvas draws in place of hidden cables — a collapsed LAN's line
// to each router, a workstation group's aggregate line — are DERIVED from the
// real cables and from what is hidden in what (syncView in devices.ts, over
// projectCables in topology.ts). They are a drawing: nothing that reasons about
// the network walks one, and no edit may change one while leaving the cables
// behind it alone. These tests pin both halves — the drawing is always the
// projection of the cables, and the network underneath never notices it.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo, redo } from "../src/state";
import { runConsoleCommand, runConsoleScript } from "../src/commands";
import { aggregateCables, isPhysicalLink, collapseLan, setLinkShutdown, toggleLinkShutdown, deleteLink, deleteSelection, linkTarget } from "../src/devices";
import { aggregateLabel } from "../src/canvas";
import { syncPanel } from "../src/inspector";
import { dom } from "../src/dom";
import { installMiniDom, MiniEvent, type MiniElement } from "./mini-dom";
import { diagnoseRuntimeState } from "../src/diagnostics";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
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

// ─── Review D11: an edit to a line is an edit to the cables behind it ───────
// A drawn line is not a cable, so an edit made to the line itself changes a
// drawing and nothing else: double-clicking a group's line announced it was
// shut while both cables stayed up and the ping went through; `unlink` on a
// collapsed LAN's line reported success and erased the line, leaving the cable.
// Every edit now first works out what was pointed at (linkTarget): a cable, a
// workstation group's bundle of cables — where the edit applies to every one,
// as one change — or a collapsed LAN's drawing of a region, which is refused
// in favour of expanding the LAN or naming the cable.
describe("a workstation group's line acts on every cable behind it (D11)", () => {
  const lab = () => build(`
    add group Lab at 200 200
    groupsize Lab 2
    add switch S at 600 200
    link Lab S
    ip PC-1 10.0.0.1/24
    ip PC-2 10.0.0.2/24
  `);
  const line = () => state.links.find(l => l.proxy)!;
  const down = () => cables().map(l => !!l.shutdown);

  it("the line resolves to a bundle of its cables; a cable resolves to itself", () => {
    lab();
    const target = linkTarget(line());
    expect(target.kind).toBe("bundle");
    expect(target.kind === "bundle" && target.cables.map(l => nameOf(l.from)).sort()).toEqual(["PC-1", "PC-2"]);
    expect(linkTarget(cables()[0])).toEqual({ kind: "cable", link: cables()[0] });
  });

  it("double-clicking the line shuts both cables, the ping then fails, and the label says what happened", () => {
    lab();
    expect(pings("PC-1", "10.0.0.2")).toBe(true);
    const undoPoints = state.undoStack.length;
    const result = toggleLinkShutdown(line().id)!;
    expect(result).toMatchObject({ ok: true, message: "Lab ↔ S: both cables are now administratively down (shut)." });
    expect(down()).toEqual([true, true]);
    expect(line().shutdown).toBeUndefined();                  // the line itself holds no state
    expect(state.undoStack.length).toBe(undoPoints + 1);      // one change
    expect(state.selectedLinkId).toBe(line().id);
    expect(pings("PC-1", "10.0.0.2")).toBe(false);
    undo();
    expect(down()).toEqual([false, false]);
    expect(pings("PC-1", "10.0.0.2")).toBe(true);
    redo();
    expect(down()).toEqual([true, true]);
  });

  it("the console names the line: shut Lab S / noshut Lab S", () => {
    lab();
    expect(run("shut Lab S")).toMatchObject({ ok: true, output: ["Lab ↔ S: both cables are now administratively down (shut)."] });
    expect(down()).toEqual([true, true]);
    expect(run("shut Lab S").output).toEqual(["Lab ↔ S: both cables are already administratively down (shut)."]);
    expect(run("noshut Lab S").output).toEqual(["Lab ↔ S: both cables are now up (no shut)."]);
    expect(down()).toEqual([false, false]);
    expect(pings("PC-1", "10.0.0.2")).toBe(true);
  });

  it("a mixed state is shown as mixed, and a toggle from it shuts the rest", () => {
    lab();
    expect(run("shut PC-1 S").ok).toBe(true);
    expect(down()).toEqual([true, false]);
    expect(aggregateLabel(2, 1)).toBe("×2 cables · 1 down");
    expect(aggregateLabel(2, 0)).toBe("×2 cables");
    expect(aggregateLabel(2, 2)).toBe("×2 cables · down");
    expect(toggleLinkShutdown(line().id)!.message).toBe("Lab ↔ S: both cables are now administratively down (shut).");
    expect(down()).toEqual([true, true]);
    expect(toggleLinkShutdown(line().id)!.message).toBe("Lab ↔ S: both cables are now up (no shut).");
    expect(down()).toEqual([false, false]);
  });

  it("an unchanged request takes no undo point", () => {
    lab();
    const undoPoints = state.undoStack.length;
    expect(setLinkShutdown(line(), false)).toMatchObject({ ok: true, message: "Lab ↔ S: both cables are already up." });
    expect(state.undoStack.length).toBe(undoPoints);
  });

  it("linkset on the line is refused with the cable to name instead — it never edits the line", () => {
    lab();
    const result = run("linkset Lab S latency 20");
    expect(result.ok).toBe(false);
    expect(result.output.join(" ")).toBe("Lab ↔ S is one line for 2 cables, and linkset changes one cable: name it by its two ends (for example PC-1 and S).");
    expect(state.links.some(l => l.latency)).toBe(false);
  });

  it("a line carried in from a file holds no state of its own", () => {
    lab();
    const file = JSON.parse(JSON.stringify(buildConfigPayload()));
    file.links.find((l: { proxy?: boolean }) => l.proxy).shutdown = true;   // what the old double-click left in a saved file
    applyConfig(normaliseConfig(file));
    expect(line().shutdown).toBeUndefined();
    expect(down()).toEqual([false, false]);
    expect(aggregateCables(line()).length).toBe(2);
  });

  describe("in the inspector", () => {
    let mini: ReturnType<typeof installMiniDom>;
    beforeEach(() => { mini = installMiniDom(); });
    afterEach(() => mini.uninstall());
    const el = (id: string): MiniElement => {
      const found = mini.panel.getElementById(id);
      if (!found) throw new Error(`#${id} not rendered`);
      return found;
    };
    const select = (link: Link) => { state.selectedId = null; state.configuringId = null; state.selectedLinkId = link.id; syncPanel(); };

    it("the line's panel has one shut control for all its cables, and shows a mixed state", () => {
      lab();
      select(line());
      expect(el("aggregateState").textContent).toBe("UP");
      const box = el("aggregateShutdown");
      box.checked = true; box.dispatchEvent(new MiniEvent("change"));
      expect(down()).toEqual([true, true]);
      expect(dom.modeLabel.textContent).toBe("Lab ↔ S: both cables are now administratively down (shut).");
      select(line());
      expect(el("aggregateState").textContent).toBe("DOWN");
      expect(el("aggregateShutdown").checked).toBe(true);
      run("noshut PC-2 S");
      select(line());
      expect(el("aggregateState").textContent).toBe("MIXED · 1 of 2 down");
      expect(el("aggregateShutdown").indeterminate).toBe(true);
    });
  });
});

describe("a collapsed LAN's line is a drawing of a region: an edit to it is refused (D11)", () => {
  const small = () => build(`
    add computer A at 100 100
    add switch S at 300 100
    add router R at 500 100
    link A S
    link S R
    ip A 10.0.0.2/24
    gateway A 10.0.0.1
    interface R S ip 10.0.0.1/24
    collapse S as Small
  `);
  const line = () => state.links.find(l => l.proxy)!;
  const REFUSAL = "Small is a collapsed LAN: its line to R is a drawing of the cable S ↔ R, not a cable. Expand Small to change it, or name the cable by its two ends.";

  it("the line resolves to a region, with the cables that cross the LAN's edge", () => {
    small();
    const target = linkTarget(line());
    expect(target.kind).toBe("region");
    expect(target.kind === "region" && [target.lan.name, target.cables.map(l => `${nameOf(l.from)}–${nameOf(l.to)}`)]).toEqual(["Small", ["S–R"]]);
  });

  it("unlink Small R is refused, says why, and A still reaches R — nothing was erased", () => {
    small();
    const before = { lines: lines(), cables: cableNames(), undo: state.undoStack.length };
    const result = run("unlink Small R");
    expect(result).toMatchObject({ ok: false, output: [REFUSAL] });
    expect({ lines: lines(), cables: cableNames(), undo: state.undoStack.length }).toEqual(before);
    expect(pings("A", "10.0.0.1")).toBe(true);
  });

  it("shut, linkset, the canvas double-click and the Delete key are refused the same way", () => {
    small();
    const before = { lines: lines(), undo: state.undoStack.length };
    expect(run("shut Small R")).toMatchObject({ ok: false, output: [REFUSAL] });
    expect(run("linkset Small R latency 20")).toMatchObject({ ok: false, output: [REFUSAL] });
    expect(toggleLinkShutdown(line().id)).toMatchObject({ ok: false, error: REFUSAL });
    expect(deleteLink(line().id)).toBe(false);
    state.selectedId = null; state.selectedLinkId = line().id;
    expect(deleteSelection()).toMatchObject({ ok: false, error: REFUSAL });
    expect({ lines: lines(), undo: state.undoStack.length }).toEqual(before);
    expect(cables().some(l => l.shutdown || l.latency)).toBe(false);
    expect(line().shutdown).toBeUndefined();
  });

  it("naming the cable itself still works while the LAN is collapsed, and the line then reads down", () => {
    small();
    expect(run("shut S R")).toMatchObject({ ok: true, output: ["Link S ↔ R is now administratively down (shut)."] });
    expect(pings("A", "10.0.0.1")).toBe(false);
    expect(run("unlink S R").ok).toBe(true);
    expect(lines()).toEqual([]);                              // the cable went, so its line did
  });

  it("with several cables behind one line, the refusal counts and lists them", () => {
    build(`
      add switch S1 at 300 100
      add switch S2 at 300 300
      add router R at 500 200
      link S1 S2
      link S1 R
      link S2 R
      collapse S1 as Core
    `);
    expect(run("unlink Core R").output).toEqual(["Core is a collapsed LAN: its line to R is a drawing of 2 cables (S1 ↔ R, S2 ↔ R), not a cable. Expand Core to change them, or name the cable by its two ends."]);
  });

  describe("in the inspector", () => {
    let mini: ReturnType<typeof installMiniDom>;
    beforeEach(() => { mini = installMiniDom(); });
    afterEach(() => mini.uninstall());

    it("the line's panel lists the real cables and offers to expand — no name, shut or delete control", () => {
      small();
      state.selectedId = null; state.configuringId = null; state.selectedLinkId = line().id; syncPanel();
      const id = (name: string) => mini.panel.getElementById(name);
      expect([id("selectedLinkName"), id("selectedLinkShutdown"), id("deleteLink"), id("aggregateShutdown")]).toEqual([null, null, null, null]);
      expect([...mini.panel.querySelectorAll(".region-cable-row")].map(row => row.textContent.replace(/\s+/g, " ").trim())).toEqual(["S ↔ R up"]);
      id("expandRegion")!.click();
      expect(shown()).toEqual(["A", "R", "S"]);
      expect(dom.modeLabel.textContent).toBe("Expanded Small.");
    });
  });
});
