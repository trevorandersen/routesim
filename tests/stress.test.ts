import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { runConsoleCommand as exec } from "../src/commands";
import { diagnoseState } from "../src/diagnostics";
import { runStressTest, type StressReport } from "../src/stress";
import { state } from "../src/state";
import { freshNameCounters } from "../src/device-registry";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());

function reset(): void {
  resetState();
  state.nameCounters = freshNameCounters();
  state.configStore = { version: 1, configs: {} } as any;
}

describe("deterministic stress runner", () => {
  beforeEach(reset);

  it("runs a broad repeatable mutation sequence without corrupting state", () => {
    const report = exec("stress 20260706 500");
    expect(report.ok).toBe(true);
    expect((report.data as StressReport).completedSteps).toBe(500);
    expect(diagnoseState(state)).toEqual([]);
  });

  it("clears capped-run queues before a later cable edit", () => {
    const report = exec("stress 42 5000");
    expect(report.ok).toBe(true);
    expect((report.data as StressReport).completedSteps).toBe(5000);
  });

  it("generates the same commands for the same seed", () => {
    const first = exec("stress 42 120").data as StressReport;
    const firstCommands = first.actions.map(action => action.command);
    reset();
    const second = exec("stress 42 120").data as StressReport;
    expect(second.actions.map(action => action.command)).toEqual(firstCommands);
  });

  // Containers are where the model's derived state lives — what is hidden in
  // what, and the lines drawn for it — and the generator used to leave them out
  // entirely. It now makes, resizes and gathers groups, collapses and expands
  // LANs, cables groups, and points link commands at lines as well as cables;
  // the diagnostics check ownership and that every line is the projection of
  // the cables. The first run of this found a cable accepted "to" a collapsed
  // LAN node, and a selection left on a switch removed while its LAN hid it.
  it("exercises groups, collapsed LANs and drawn lines across many seeds, leaving sound state after every action", () => {
    const accepted: Record<string, number> = {};
    for (let seed = 1; seed <= 24; seed++) {
      reset();
      const report = exec(`stress ${seed} 600`);
      const data = report.data as StressReport;
      expect([seed, data.issues.slice(0, 3)]).toEqual([seed, []]);
      expect([seed, data.completedSteps]).toEqual([seed, 600]);
      for (const action of data.actions) if (action.accepted) { const verb = action.command.split(" ")[0]; accepted[verb] = (accepted[verb] ?? 0) + 1; }
    }
    for (const verb of ["add", "group", "groupsize", "collapse", "expand", "link", "unlink", "shut", "noshut", "remove", "undo", "redo"]) {
      expect([verb, (accepted[verb] ?? 0) > 20]).toEqual([verb, true]);
    }
  });

  it("names devices by name, quoted when it has a space — never by a random id", () => {
    const commands = (exec("stress 42 400").data as StressReport).actions.map(action => action.command);
    expect(commands.some(command => /"[^"]+ LAN"/.test(command))).toBe(true);
    expect(commands.filter(command => /[0-9a-f]{8}-[0-9a-f]{4}-/.test(command))).toEqual([]);
  });

  it("reports the failing action and seed when a command throws", () => {
    const report = runStressTest(
      9,
      3,
      command => ({ ok: false, output: [`Error: failed while running ${command}`] }),
      () => state,
      () => [],
    );
    expect(report.ok).toBe(false);
    expect(report.completedSteps).toBe(1);
    expect(report.issues[0]).toContain("Action 1 (topology basic) threw");
  });

  it("validates seed and step bounds", () => {
    expect(exec("stress nope 10").ok).toBe(false);
    expect(exec("stress 1 0").ok).toBe(false);
    expect(exec("stress 1 5001").ok).toBe(false);
    expect(exec("stress 4294967296 10").ok).toBe(false);
  });
});
