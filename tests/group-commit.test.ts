// One logical edit, one commit point (review X2, the architecture review's
// second experiment). Cabling a workstation group to a switch is ONE edit that
// makes many cables. It was built by calling the public "add a cable" once per
// workstation under a flag that only suppressed the undo point — so each cable
// still flushed the switch tables, recomputed the spanning tree and redrew the
// panel: 24 PCs meant 24 tree runs and 24 panels drawn over a half-cabled
// group. The edit is now planned first, applied with primitives that touch
// only the model, and reconciled once. These tests count the callbacks with
// the real spanning-tree computation behind them, and pin that the result —
// which PC is on which port, the messages, the warnings, one-step undo — is
// unchanged.
import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo, redo } from "../src/state";
import { runStpConvergence } from "../src/stp";
import { runConsoleCommand, runConsoleScript } from "../src/commands";
import { isPhysicalLink, linkPortName, groupMembers } from "../src/devices";
import { diagnoseRuntimeState } from "../src/diagnostics";
import type { Device } from "../src/types";

const cables = () => state.links.filter(isPhysicalLink);
const seen = { stp: 0, panels: [] as number[] };
// Each panel refresh records how many cables it would have drawn.
registerNoopCallbacks({
  recomputeStp: () => { seen.stp++; runStpConvergence(); },
  syncPanel: () => { seen.panels.push(cables().length); },
});
afterAll(() => registerNoopCallbacks());

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const run = (line: string) => runConsoleCommand(line);
const build = (script: string) => expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
// Run one edit and report what it cost and what the views saw on the way.
const counted = (line: string) => {
  seen.stp = 0; seen.panels = [];
  const undoBefore = state.undoStack.length;
  const result = run(line);
  return { result, stp: seen.stp, panels: [...new Set(seen.panels)], undo: state.undoStack.length - undoBefore };
};
const assignments = () => groupMembers(named("Lab")).map(pc => {
  const cable = cables().find(l => l.from === pc.id || l.to === pc.id);
  return `${pc.name}:${cable ? linkPortName(cable, named("S").id) : "-"}`;
});

beforeEach(() => resetState());

describe("cabling a group is one edit (X2)", () => {
  const lab = (size: number, ports = 24) => build(`
    add switch S at 600 200
    managed S on
    portcount S ${ports}
    add group Lab at 200 200
    groupsize Lab ${size}
  `);

  for (const size of [1, 8, 24]) {
    it(`${size} ${size === 1 ? "PC" : "PCs"}: one undo point, one spanning-tree run, and no panel drawn over a half-cabled group`, () => {
      lab(size);
      const edit = counted("link Lab S");
      expect(edit.result).toMatchObject({ ok: true, output: [`Cabled ${size} ${size === 1 ? "workstation" : "workstations"} in Lab to S, one cable each.`] });
      expect({ stp: edit.stp, undo: edit.undo, panels: edit.panels }).toEqual({ stp: 1, undo: 1, panels: [size] });
      expect(assignments()).toEqual(Array.from({ length: size }, (_, n) => `PC-${n + 1}:Ethernet${n + 1}`));
      expect(diagnoseRuntimeState()).toEqual([]);
    });
  }

  it("undo takes all 24 cables back in one step, redo returns them, and each is one tree run", () => {
    lab(24);
    run("link Lab S");
    seen.stp = 0;
    undo();
    expect([cables().length, seen.stp]).toEqual([0, 1]);
    redo();
    expect([cables().length, seen.stp]).toEqual([24, 2]);
    expect(assignments()[23]).toBe("PC-24:Ethernet24");
  });

  it("partial capacity: the PCs that fit are cabled in one edit, and the warning names the rest", () => {
    lab(24, 8);
    const edit = counted("link Lab S");
    expect(edit.result.ok).toBe(true);
    expect(edit.result.output).toEqual([
      "Cabled 8 workstations in Lab to S, one cable each. S had 8 free ports, so 16 workstations in Lab have no cable yet — connect Lab to another switch, or give S more ports.",
    ]);
    expect({ stp: edit.stp, undo: edit.undo, panels: edit.panels }).toEqual({ stp: 1, undo: 1, panels: [8] });
    expect(assignments().slice(0, 9)).toEqual([...Array.from({ length: 8 }, (_, n) => `PC-${n + 1}:Ethernet${n + 1}`), "PC-9:-"]);
  });

  it("a repeated request changes nothing: no undo point, no tree run, and redo is kept", () => {
    lab(24);
    run("link Lab S");
    run("shut PC-1 S");
    undo();                                                   // something to redo
    const redoBefore = state.redoStack.length;
    const again = counted("link Lab S");
    expect(again.result).toMatchObject({ ok: true, output: ["Lab ↔ S are already linked (24 cables)."] });
    expect({ stp: again.stp, undo: again.undo, redo: state.redoStack.length }).toEqual({ stp: 0, undo: 0, redo: redoBefore });
    redo();
    expect(cables().filter(l => l.shutdown).length).toBe(1);  // the redo still does what it said
  });

  it("a refused request changes nothing either: a full switch, then a second group", () => {
    lab(24, 8);
    run("link Lab S");
    undo(); redo();
    run("shut PC-1 S"); undo();
    const redoBefore = state.redoStack.length;
    const full = counted("link Lab S");
    expect(full.result).toMatchObject({ ok: false, output: ["S has no free port — give it more ports, or connect Lab to another switch."] });
    run("add group Other at 200 400");
    seen.stp = 0;
    const undoBefore = state.undoStack.length;
    expect(run("link Lab Other").ok).toBe(false);
    expect({ stp: full.stp + seen.stp, undo: full.undo + state.undoStack.length - undoBefore }).toEqual({ stp: 0, undo: 0 });
    expect(state.redoStack.length).toBe(0);                   // `add group` was a real edit and cleared it; the refusals took nothing more
    expect(redoBefore).toBe(1);
  });

  it("removing the line unplugs every cable as one edit", () => {
    lab(24);
    run("link Lab S");
    const edit = counted("unlink Lab S");
    expect(edit.result).toMatchObject({ ok: true, output: ["Unlinked Lab ↔ S."] });
    expect({ stp: edit.stp, undo: edit.undo, panels: edit.panels }).toEqual({ stp: 1, undo: 1, panels: [0] });
    undo();
    expect(cables().length).toBe(24);
    expect(assignments()[23]).toBe("PC-24:Ethernet24");
  });

  it("growing a cabled group cables the new PCs in the same edit", () => {
    lab(4);
    run("link Lab S");
    const edit = counted("groupsize Lab 12");
    expect(edit.result.ok).toBe(true);
    expect({ stp: edit.stp, undo: edit.undo, panels: edit.panels }).toEqual({ stp: 1, undo: 1, panels: [12] });
    expect(assignments().map(a => a.split(":")[1])).toEqual(Array.from({ length: 12 }, (_, n) => `Ethernet${n + 1}`));
  });

  it("a second switch takes the rest, and a loop between the switches still blocks a port", () => {
    build(`
      add switch S at 600 200
      add switch S2 at 600 400
      managed S on
      managed S2 on
      add group Lab at 200 200
      groupsize Lab 12
      link S S2
    `);
    expect(counted("link Lab S").result.output[0]).toContain("5 workstations in Lab have no cable yet");
    const rest = counted("link Lab S2");
    expect(rest.result.output).toEqual(["Cabled 5 workstations in Lab to S2, one cable each."]);
    expect({ stp: rest.stp, undo: rest.undo, panels: rest.panels }).toEqual({ stp: 1, undo: 1, panels: [13] });
    expect(state.links.filter(l => l.proxy).length).toBe(2);
    expect(diagnoseRuntimeState()).toEqual([]);
  });

  it("a single cable is unchanged: one undo point, one tree run", () => {
    build("add computer A at 100 100\nadd switch S at 300 100\nmanaged S on");
    const edit = counted("link A S");
    expect({ ok: edit.result.ok, stp: edit.stp, undo: edit.undo, panels: edit.panels }).toEqual({ ok: true, stp: 1, undo: 1, panels: [1] });
  });
});
