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

// ─── The drawing never changes the network ───────────────────────────────────
// The property the whole step rests on: grouping PCs, collapsing a LAN,
// expanding either — in any order, refused or not — is a change to the
// DRAWING. So the same pings on the same warm network must take the same path
// to the same devices, frame for frame, before and after each one: nothing
// learnt may be flushed, no port renumbered, no cable re-ended. Random networks
// from a seed; a failure names the seed and the command.
describe("grouping and collapsing never change which devices a frame reaches", () => {
  const random = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const pick = <T,>(list: readonly T[], next: () => number): T => list[Math.floor(next() * list.length)];

  // Two to three switches, some joined and some not, two to four addressed PCs
  // on each, and sometimes a router between two of them.
  function network(next: () => number): { pcs: string[]; switches: string[] } {
    const switches: string[] = [], pcs: string[] = [];
    const count = 2 + Math.floor(next() * 2);
    const lines: string[] = [];
    for (let s = 1; s <= count; s++) {
      switches.push(`S${s}`);
      lines.push(`add switch S${s} at ${200 * s} 300`);
      const hosts = 2 + Math.floor(next() * 3);
      for (let h = 1; h <= hosts; h++) {
        const name = `H${s}${h}`;
        pcs.push(name);
        lines.push(`add computer ${name} at ${200 * s + 30 * h} 100`, `link ${name} S${s}`, `ip ${name} 10.0.${next() < 0.7 ? 0 : s}.${s * 10 + h}/24`);
      }
    }
    for (let s = 2; s <= count; s++) if (next() < 0.5) lines.push(`link S${s - 1} S${s}`);
    if (next() < 0.5) lines.push("add router R at 400 500", "link R S1", `link R S${count}`, "interface R S1 ip 10.0.0.254/24", `interface R S${count} ip 10.0.${count}.254/24`);
    build(lines.join("\n"));
    return { pcs, switches };
  }

  // Every frame's journey for a fixed list of pings: who handled it, and how.
  const journeys = (pairs: [string, string][]) => pairs.map(([from, to]) => {
    const address = named(to).config.ipv4Address;
    const result = run(`run ping ${from} ${address}`);
    // The run's own log (a run that is refused has none — the simulator's log
    // would still be the previous run's).
    const data = result.data as { success?: boolean; log?: { deviceName: string; action: string }[] } | undefined;
    return `${from}→${to} ${data?.success ? "ok" : "fail"}: ` + (data?.log ? data.log.map(entry => `${entry.deviceName}|${entry.action}`).join(" ; ") : result.output.join(" "));
  });

  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}`, () => {
      const next = random(seed * 7919);
      const { pcs, switches } = network(next);
      const pairs = Array.from({ length: 5 }, (): [string, string] => { const a = pick(pcs, next); let b = pick(pcs, next); if (b === a) b = pcs[(pcs.indexOf(a) + 1) % pcs.length]; return [a, b]; });
      journeys(pairs);                                   // cold: learn the tables
      const baseline = journeys(pairs);                  // warm
      expect(journeys(pairs)).toEqual(baseline);         // and stable when nothing changes
      const wires = cableNames();
      let made = 0;
      for (let step = 0; step < 8; step++) {
        const containers = state.devices.filter(d => d.type === "lan" || d.type === "group").map(d => d.name);
        const free = pcs.filter(name => !named(name).hidden);
        const roll = next();
        const command = roll < 0.4 && free.length ? `group G${++made} ${[...new Set([pick(free, next), pick(free, next), pick(free, next)])].join(" ")}`
          : roll < 0.7 ? `collapse ${pick(switches, next)}`
          : containers.length ? `expand "${pick(containers, next)}"`
          : `collapse ${pick(switches, next)}`;
        const result = run(command);                     // may be refused — that must change nothing either
        expect([seed, command, cableNames()]).toEqual([seed, command, wires]);
        expect([seed, command, diagnoseRuntimeState()]).toEqual([seed, command, []]);
        expect([seed, command, result.ok, journeys(pairs)]).toEqual([seed, command, result.ok, baseline]);
      }
    });
  }
});

// ─── Faults the stress generator found once it could reach containers ───────
describe("a container is not a device: nothing is cabled to one, and an empty one goes", () => {
  const small = () => build(`
    add computer A at 100 100
    add switch S at 300 100
    add router R at 500 100
    add switch T at 300 300
    link A S
    link S R
    collapse S as Small
  `);

  it("a cable cannot be made to a collapsed LAN — from a switch it was accepted, leaving a cable to a node that expanding removes", () => {
    small();
    const before = { cables: cableNames(), undo: state.undoStack.length };
    const result = run("link T Small");
    expect(result).toMatchObject({ ok: false, output: ["Small is a collapsed LAN, not a device — expand it and connect T to a device inside it."] });
    expect(run("link Small R").ok).toBe(false);          // used to answer "already linked", of the line
    expect({ cables: cableNames(), undo: state.undoStack.length }).toEqual(before);
    expect(run("expand Small").ok).toBe(true);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("a file that carries such a cable loads without it", () => {
    small();
    const file = JSON.parse(JSON.stringify(buildConfigPayload()));
    const id = (name: string) => file.devices.find((d: { name: string }) => d.name === name).id;
    file.links.push({ from: id("T"), to: id("Small") });
    applyConfig(normaliseConfig(file));
    expect(cableNames()).toEqual(["A–S", "R–S"]);
    expect(lines()).toEqual(["R–Small"]);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("a file cannot hide a device in nothing: it is shown", () => {
    build("add computer A at 100 100\nadd switch S at 300 100\nlink A S");
    const file = JSON.parse(JSON.stringify(buildConfigPayload()));
    const a = file.devices.find((d: { name: string }) => d.name === "A");
    a.hidden = true; a.collapsedBy = "no-such-lan";
    const s = file.devices.find((d: { name: string }) => d.name === "S");
    s.collapsedBy = a.id;                                 // shown, and "inside" something that is not a container
    applyConfig(normaliseConfig(file));
    expect(shown()).toEqual(["A", "S"]);
    expect(state.devices.some(d => d.collapsedBy)).toBe(false);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("removing the switch a LAN was collapsed around, by name, leaves the LAN expandable with nothing dangling", () => {
    small();
    expect(run("remove S").ok).toBe(true);
    expect(diagnoseRuntimeState()).toEqual([]);
    expect(run("expand Small").ok).toBe(true);
    expect(state.selectedId).toBeNull();                  // the switch it would have selected is gone
    expect(diagnoseRuntimeState()).toEqual([]);
    expect(shown()).toEqual(["A", "R", "T"]);
  });

  it("a collapsed LAN whose devices are all removed by name goes with them", () => {
    small();
    expect(run("remove A").ok).toBe(true);
    expect(shown()).toEqual(["R", "Small", "T"]);
    expect(run("remove S").ok).toBe(true);
    expect(shown()).toEqual(["R", "T"]);
    expect(lines()).toEqual([]);
    expect(diagnoseRuntimeState()).toEqual([]);
  });
});

// The checks themselves: each kind of damage is reported, and a sound network is not.
describe("diagnostics check what is hidden in what, and every drawn line", () => {
  const sound = () => {
    build(`
      add switch S at 300 100
      add router R at 500 100
      link S R
      add group Lab at 100 100
      groupsize Lab 2
      link Lab S
      add computer X at 100 300
    `);
    expect(diagnoseRuntimeState()).toEqual([]);
  };
  const line = () => state.links.find(l => l.proxy)!;
  const damaged: [string, () => void, string][] = [
    ["a device hidden in nothing", () => { named("X").hidden = true; }, "X is hidden but inside no container that exists."],
    ["a device hidden in a non-container", () => { named("X").hidden = true; named("X").collapsedBy = named("S").id; }, "X is hidden inside S, which is not a container."],
    ["a shown device marked as inside", () => { named("X").collapsedBy = named("Lab").id; }, "X is shown but marked as inside Lab."],
    ["a group listing a device it does not own", () => { named("Lab").config.members!.push(named("R").id); }, "Workstation group Lab lists R, which is not one of its hidden client PCs."],
    ["a group listing a missing device", () => { named("Lab").config.members!.push("gone"); }, "Workstation group Lab lists missing device gone."],
    ["a missing line", () => { state.links = state.links.filter(l => !l.proxy); }, "Hidden cables between Lab and S have no line."],
    ["a line that stands for no cable", () => { state.links.push({ id: "stray", from: named("Lab").id, to: named("R").id, proxy: true }); }, "Line Lab ↔ R stands for no cable."],
    ["a line drawn twice", () => { state.links.push({ ...line(), id: "again" }); }, "Line Lab ↔ S is drawn twice."],
    ["a line with a flag of its own", () => { line().shutdown = true; }, "Line Lab ↔ S carries a shut flag of its own."],
    ["a group's cable drawn as itself", () => { cables().find(l => l.hidden)!.hidden = false; }, "Cable PC-1 ↔ S is drawn but should be hidden."],
    ["a shown cable marked hidden", () => { cables().find(l => !l.hidden)!.hidden = true; }, "Cable S ↔ R is hidden but should be drawn."],
  ];
  for (const [what, damage, issue] of damaged) {
    it(`reports ${what}`, () => {
      sound();
      damage();
      expect(diagnoseRuntimeState()).toContain(issue);
    });
  }
});
