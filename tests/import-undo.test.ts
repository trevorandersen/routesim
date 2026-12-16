// Importing a script is ONE operation, and its undo point is settled for the
// whole of it (review R3). It took a point before the first line ran and never
// asked whether anything had changed, so importing a file of comments — or one
// whose every line was rejected, or said what was already so — left a dead Undo
// and destroyed the redo history; the `redo` after it answered "Redone." and
// did nothing.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state, networkSnapshot } from "../src/state";
import { runImportedScript } from "../src/io";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { stepOnce, stopSimulation } from "../src/engine";
import { registerNoopCallbacks, resetState } from "./helpers";

const frames = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
let raf: unknown, caf: unknown;
beforeAll(() => {
  registerNoopCallbacks({ stopSimulation });
  raf = frames.requestAnimationFrame; caf = frames.cancelAnimationFrame;
  frames.requestAnimationFrame = () => 1;
  frames.cancelAnimationFrame = () => {};
});
afterAll(() => { frames.requestAnimationFrame = raf; frames.cancelAnimationFrame = caf; });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const at = (name: string) => [dev(name).x, dev(name).y];
const depth = () => [state.undoStack.length, state.redoStack.length];
const active = () => state.simulation.status === "running" || state.simulation.status === "paused";
const finish = () => { for (let i = 0; active(); i++) { if (i > 2000) throw new Error("the run never ended"); stepOnce(); } };

// A host addressed, moved, and the move undone: one thing to redo.
beforeEach(() => {
  resetState();
  expect(runConsoleScript("add computer A at 100 100\nadd computer B at 500 100\nlink A B\nip A 10.0.0.1/24\nip B 10.0.0.2/24\nmove A 330 410\nundo").every(r => r.ok)).toBe(true);
  expect(depth()[1]).toBe(1);
});

describe("an import that changes nothing leaves the history alone (R3)", () => {
  const cases: [string, string, string][] = [
    ["a value already so", "ip A 10.0.0.1/24", "Ran imported script (1 line). Nothing changed."],
    ["only comments", "# a note\n\n# another", "The script has no commands in it — nothing was run."],
    ["an empty file", "", "The script has no commands in it — nothing was run."],
    ["every line rejected", "vlan A add 10\nip Nobody 10.0.0.9", "Imported script: 2 of 2 lines rejected — first: A (Client PC) is not a switch — VLANs and port settings belong to a managed switch. Nothing changed."],
    ["an edit and its reverse", "move A 1 1\nmove A 100 100", "Ran imported script (2 lines). Nothing changed."],
    ["a run that ends at once and changes nothing", "ping A A", "Ran imported script (1 line). Nothing changed."],
  ];
  for (const [name, text, says] of cases) {
    it(name, () => {
      const before = { network: networkSnapshot(), depth: depth() };
      expect(runImportedScript(text)).toBe(says);
      expect({ network: networkSnapshot(), depth: depth() }).toEqual(before);
      expect(exec("redo").ok).toBe(true);
      expect(at("A")).toEqual([330, 410]);
    });
  }
});

describe("an import that changes something is one undo step", () => {
  it("lines after a rejected one still run; what succeeded is kept, and undone together", () => {
    const network = networkSnapshot(), [before] = depth();
    const says = runImportedScript("move A 10 20\nvlan A add 10\nip B 10.0.0.77/24");
    expect(says).toStartWith("Imported script: 1 of 3 lines rejected");
    expect(says).not.toContain("Nothing changed");
    expect([at("A"), dev("B").config.ipv4Address]).toEqual([[10, 20], "10.0.0.77"]);
    expect(depth()).toEqual([before + 1, 0]);
    exec("undo");
    expect(networkSnapshot()).toBe(network);
  });

  it("a VLAN line before `managed on` is rejected and the script carries on", () => {
    expect(runConsoleScript("add switch S\nvlan S add 10\nmanaged S on").map(r => r.ok)).toEqual([true, false, true]);
    expect(dev("S").config.managed).toBe(true);
  });

  it("an animated last line belongs to the import: one step for the script and what the run learns", () => {
    const network = networkSnapshot(), [before] = depth();
    runImportedScript("move A 10 20\nping A B");
    expect(active()).toBe(true);
    finish();
    expect(dev("A").config.arpTable).toHaveLength(1);
    expect(depth()).toEqual([before + 1, 0]);
    exec("undo");
    expect(networkSnapshot()).toBe(network);
  });

  it("only an animated line: held while it runs, kept if it learnt something, withdrawn if it did not", () => {
    const [undoDepth] = depth();
    runImportedScript("ping A B");
    expect(depth()).toEqual([undoDepth + 1, 0]);
    finish();
    expect(depth()).toEqual([undoDepth + 1, 0]);
    expect(exec("undo").ok).toBe(true);
    expect(dev("A").config.arpTable ?? []).toEqual([]);
    expect(dev("B").config.ipv4Address).toBe("10.0.0.2");

    exec("run ping A B");                                        // warm: the next ping teaches nothing
    exec("move A 330 410"); exec("undo");
    const warm = depth();
    runImportedScript("ping A B");
    expect(depth()).toEqual([warm[0] + 1, 0]);
    finish();
    expect(depth()).toEqual(warm);
  });
});

describe("an empty history says so", () => {
  it("undo and redo with nothing to do are refused, not reported done", () => {
    resetState();
    expect(exec("undo")).toEqual({ ok: false, output: ["Nothing to undo."] });
    expect(exec("redo")).toEqual({ ok: false, output: ["Nothing to redo."] });
    exec("add computer A");
    expect(exec("undo").output).toEqual(["Undone."]);
    expect(exec("undo").output).toEqual(["Nothing to undo."]);
    expect(exec("redo").output).toEqual(["Redone."]);
    expect(exec("redo").output).toEqual(["Nothing to redo."]);
  });
});
