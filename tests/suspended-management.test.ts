// Turning a switch's management off SUSPENDS its settings: they stop applying,
// and are there again when it is turned back on. That was already so while the
// app ran, but a save left them out, so the same off-and-on gave two different
// networks — VLAN 10 and 20 apart without a save, everything in VLAN 1 after
// one (review R6). Every way a network is stored must carry them, and nothing
// may apply them meanwhile.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { runConsoleScript, runConsoleCommand as exec, exportTopologyScript } from "../src/commands";
import { isStpParticipant, runStpConvergence } from "../src/stp";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const reach = (target = "B") => exec(`run ping A ${target}`).ok;
const settings = () => { const { managed, macTable, ethernetPorts, ...rest } = dev("S").config; return JSON.parse(JSON.stringify(rest)); };

const SETTINGS = [
  "mac S 02:00:00:00:00:0a", "vlan S add 10 Staff", "vlan S add 20",
  "port S Ethernet1 vlan 10", "port S Ethernet2 vlan 20",
  "port S Ethernet3 mode trunk", "port S Ethernet3 native 10", "port S Ethernet3 allowed add 10",
  "stp S priority 4096", "mirror S Ethernet4 Ethernet1",
];
beforeEach(() => {
  resetState();
  expect(runConsoleScript(["add switch S", "managed S on", "add computer A", "add computer B", "add computer C", "add computer D",
    "link A S", "link B S", "link C S", "link D S", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24", "ip C 10.0.0.3/24", "ip D 10.0.0.4/24", ...SETTINGS].join("\n"))
    .filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
});

const store: Record<string, () => void> = {
  "nothing in between": () => {},
  "a saved file": () => applyConfig(normaliseConfig(JSON.parse(JSON.stringify(buildConfigPayload())))),
  "two saves": () => { for (let i = 0; i < 2; i++) applyConfig(normaliseConfig(JSON.parse(JSON.stringify(buildConfigPayload())))); },
  "save and load by name": () => { exec("save net"); exec("clear"); expect(exec("load net").ok).toBe(true); },
  "undo and redo": () => { exec("move A 1 2"); exec("undo"); exec("redo"); exec("undo"); },
  "the script export": () => { const text = exportTopologyScript(); exec("clear"); expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]); },
};

describe("management off, then on, gives the same network however it was stored meanwhile (R6)", () => {
  for (const [how, through] of Object.entries(store)) {
    it(how, () => {
      const before = settings();
      expect(reach()).toBe(false);                                // VLAN 10 and 20 are apart
      expect(exec("managed S off").output).toEqual(["S is now unmanaged. Its VLAN, port and spanning-tree settings are kept, but do not apply until management is on again."]);
      through();

      expect(dev("S").config.managed).toBe(false);
      expect(reach()).toBe(true);                                 // suspended: one flat network
      exec("managed S on");
      expect(settings()).toEqual(before);
      expect(reach()).toBe(false);
    });
  }

  it("while it is off nothing applies: no spanning tree, no mirroring, no VLAN in the table", () => {
    exec("managed S off");
    store["a saved file"]();
    runStpConvergence();
    expect(isStpParticipant(dev("S"))).toBe(false);
    expect(reach()).toBe(true); expect(reach()).toBe(true);       // the second over a warm table
    const toD = state.simulation.trace!.filter(t => t.toDeviceId === dev("D").id);
    expect(toD).toEqual([]);                                      // D's port is the mirror's destination
    expect(dev("S").config.macTable!.map(e => e.vlan || "none")).toEqual(["none", "none"]);
    expect(exec("vlan S add 30").ok).toBe(false);                 // and nothing can be set
  });

  it("storing it changes nothing: the second save is the first", () => {
    exec("managed S off");
    const text = JSON.stringify(buildConfigPayload());
    store["a saved file"]();
    expect(JSON.stringify(buildConfigPayload())).toBe(text);
  });

  it("a base MAC set by hand is remembered even with no other setting", () => {
    for (const line of ["add switch T", "managed T on", "mac T 02:00:00:00:00:77", "managed T off"]) expect(exec(line).ok).toBe(true);
    for (const how of ["a saved file", "the script export"]) {
      store[how]();
      expect([how, dev("T").config.managed, dev("T").config.macAddress]).toEqual([how, false, "02:00:00:00:00:77"]);
    }
  });

  it("a switch that was never managed is stored with none of this, and is told nothing about it", () => {
    exec("add switch Plain");
    const saved = buildConfigPayload().devices.find(d => d.name === "Plain")!.config!;
    for (const key of ["vlans", "portVlans", "portModes", "trunkAllowedVlans", "trunkNativeVlans", "stp", "mirror"]) expect(saved).not.toHaveProperty(key);
    exec("managed Plain on");
    expect(exec("managed Plain off").output).toEqual(["Plain is now unmanaged."]);
    expect(exportTopologyScript()).not.toContain("managed Plain");
  });
});
