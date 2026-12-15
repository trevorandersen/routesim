// The trace a headless `run` leaves behind is what `why` explains. It describes
// ONE network: when that network is replaced — Clear, a load, undo, redo — the
// trace goes with the captures, or `why` explains frames between devices that
// no longer exist ("a removed device") on an empty canvas (review D20). An
// ordinary look around an unchanged network keeps it.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, undo, redo } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { applyConfig, buildConfigPayload } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => {
  resetState();
  expect(runConsoleScript("add computer A\nadd computer B\nlink A B\nip A 10.0.0.1/24\nip B 10.0.0.2/24").filter(r => !r.ok)).toEqual([]);
  expect(exec("run ping A 10.0.0.2").ok).toBe(true);
});

const why = () => exec("why");
const NOTHING = "why: nothing to explain yet";

describe("a run's trace belongs to the network it ran on (D20)", () => {
  it("control: on the unchanged network, why explains the last run — and goes on doing so", () => {
    expect(why().output![0]).toBe("Why frame 4 of 4 in the last run?");
    exec("show A");
    exec("select B");
    expect(why().output![0]).toBe("Why frame 4 of 4 in the last run?");
    expect(exec("why 1").ok).toBe(true);
  });

  it("clear: nothing is left to explain", () => {
    expect(exec("clear").ok).toBe(true);
    expect(state.devices).toEqual([]);
    expect(why().ok).toBe(false);
    expect(why().output!.join(" ")).toContain(NOTHING);
    expect(state.simulation.trace).toBeNull();
  });

  it("loading a network: the previous network's run is not explained on the new one", () => {
    const other = normaliseConfig(JSON.parse(JSON.stringify(buildConfigPayload())));
    applyConfig(other);
    expect(why().output!.join(" ")).toContain(NOTHING);
  });

  it("undo and redo each replace the network, and take the trace with them", () => {
    exec("add computer C");
    expect(exec("run ping A 10.0.0.2").ok).toBe(true);
    undo();
    expect(why().output!.join(" ")).toContain(NOTHING);
    expect(exec("run ping A 10.0.0.2").ok).toBe(true);
    expect(why().ok).toBe(true);
    redo();
    expect(why().output!.join(" ")).toContain(NOTHING);
  });

  it("no explanation ever names a removed device", () => {
    exec("clear");
    exec("add computer Z");
    expect(why().output!.join(" ")).not.toContain("a removed device");
  });
});
