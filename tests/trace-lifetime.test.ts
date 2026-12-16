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
import { stepOnce } from "../src/engine";
import { renderWhy } from "../src/inspector";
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

// An ordinary edit keeps the trace. The reasons in it were logged with the names
// devices had THEN, while the hops were named from the network as it is NOW: after
// `remove B` one line said B and the next "a removed device" (review R11).
describe("after an edit, a run is explained as it was, and says it is history (R11)", () => {
  const EDITED = "The network has been edited since this run: names and settings here are as they were then.";
  // Everything but the note: it must read exactly as before the edit.
  const text = () => why().output!.filter(line => line !== EDITED).join("\n");
  const labelled = () => why().output!.includes(EDITED);

  for (const edit of ["remove B", "rename B Printer", "ip B 10.0.0.77/24", "unlink A B"]) {
    it(`${edit}: the same explanation, labelled`, () => {
      const before = text();
      expect(before).toContain("B → A");
      expect(labelled()).toBe(false);
      expect(exec(edit).ok).toBe(true);
      expect(text()).toBe(before);
      expect(labelled()).toBe(true);
      expect(why().output!.join(" ")).not.toContain("a removed device");
    });
  }

  it("the next run is of the network as it is now", () => {
    exec("rename B Printer");
    expect(exec("run ping A 10.0.0.2").ok).toBe(true);
    expect(labelled()).toBe(false);
    expect(text()).toContain("Printer → A");
    expect(text()).not.toContain("B → A");
  });

  it("what is not an edit is not called one: looking, moving a device, a command that changes nothing or is refused, and what a run itself learns", () => {
    for (const line of ["show A", "select B", "move B 400 300", "ip B 10.0.0.2/24", "ip B nonsense", "vlan A add 10", "zoom 1.5"]) {
      exec(line);
      expect([line, labelled()]).toEqual([line, false]);
    }
    exec("remove B"); exec("add server SRV"); exec("link A SRV");
    runConsoleScript("ip SRV 10.0.0.5/24\ncli SRV echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf");
    expect(exec("run dhcp A").ok).toBe(true);                     // a lease: the run's doing
    expect(labelled()).toBe(false);
  });

  it("a saved capture too, in the console, the inspector and the packet list", () => {
    const frames = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
    const saved = { r: frames.requestAnimationFrame, c: frames.cancelAnimationFrame };
    frames.requestAnimationFrame = () => 1; frames.cancelAnimationFrame = () => {};
    try {
      exec("ping A 10.0.0.2");
      for (let i = 0; state.simulation.status !== "done" && i < 200; i++) stepOnce();
    } finally { frames.requestAnimationFrame = saved.r; frames.cancelAnimationFrame = saved.c; }
    const entries = state.savedCaptures[0].entries;
    const last = entries[entries.length - 1];
    state.inspectedCapture = last;
    const before = { console: exec(`why ${last.no}`).output!, panel: renderWhy(last.frame) };
    expect(before.panel).toContain("B → A");
    exec("remove B");
    expect(exec(`why ${last.no}`).output!.filter(line => line !== EDITED)).toEqual(before.console);
    const panel = renderWhy(last.frame);
    expect(panel).toContain(EDITED);
    expect(panel.replace(new RegExp(`\\s*<p class="why-then">${EDITED}</p>`), "").replace(/\s+/g, " ")).toBe(before.panel.replace(/\s+/g, " "));
  });
});
