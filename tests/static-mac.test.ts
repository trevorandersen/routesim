// A STATIC MAC entry is configuration. Learning rewrote its port like any
// other's, so one frame from the address moved a binding somebody had set — and
// the entry still called itself STATIC (review R7).
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
const dev = (name: string) => state.devices.find(d => d.name === name)!;
const mac = (name: string) => dev(name).config.macAddress!;
const table = () => dev("S").config.macTable!;
const entry = (name: string) => table().filter(e => e.macAddress === mac(name));
const log = () => state.simulation.log.map(l => l.action);

beforeEach(() => {
  resetState();
  expect(runConsoleScript("add switch S\nadd computer A\nadd computer B\nadd computer C\nlink A S\nlink B S\nlink C S\nip A 10.0.0.1/24\nip B 10.0.0.2/24\nip C 10.0.0.3/24").every(r => r.ok)).toBe(true);
});

for (const managed of [false, true]) {
  describe(`a STATIC entry on ${managed ? "a managed" : "an unmanaged"} switch (R7)`, () => {
    const vlan = managed ? "1" : "";
    beforeEach(() => { if (managed) exec("managed S on"); });

    it("stays where it was set when its address turns up on another port, and says so", () => {
      dev("S").config.macTable = [{ macAddress: mac("B"), port: "Ethernet3", type: "STATIC", vlan }];
      exec("run ping B C");                                       // B is really on Ethernet2
      expect(entry("B")).toEqual([{ macAddress: mac("B"), port: "Ethernet3", type: "STATIC", vlan }]);
      expect(log()).toContain(`${mac("B")} arrived on Ethernet2, but its STATIC entry says Ethernet3 — a static entry is not moved by traffic, so frames to it still go to Ethernet3`);
      expect(entry("C")).toMatchObject([{ port: "Ethernet3", type: "DYNAMIC" }]);   // others are still learnt
      exec("run ping A B");
      expect(state.simulation.pingSuccess).toBe(false);           // A's frames follow the binding, to the wrong port
    });

    it("a correct one is left alone, without a conflict — through a save and an undo too", () => {
      dev("S").config.macTable = [{ macAddress: mac("B"), port: "Ethernet2", type: "STATIC", vlan }];
      expect(exec("run ping A B").ok).toBe(true);
      expect(entry("B")).toEqual([{ macAddress: mac("B"), port: "Ethernet2", type: "STATIC", vlan }]);
      expect(log().some(a => a.includes("but its STATIC entry"))).toBe(false);
      expect(log()).toContain(`${mac("B")} is a STATIC entry on Ethernet2 — nothing to learn`);
      applyConfig(normaliseConfig(JSON.parse(JSON.stringify(buildConfigPayload()))));
      exec("move A 1 1"); exec("undo");
      expect(entry("B")).toMatchObject([{ port: "Ethernet2", type: "STATIC" }]);
    });

    it("control: a learnt entry still follows its host", () => {
      dev("S").config.macTable = [{ macAddress: mac("B"), port: "Ethernet3", type: "DYNAMIC", vlan }];
      exec("run ping B A");
      expect(entry("B")).toMatchObject([{ port: "Ethernet2", type: "DYNAMIC" }]);
    });
  });
}

it("a STATIC entry with no VLAN given is not adopted into the VLAN of the first frame", () => {
  exec("managed S on");
  dev("S").config.macTable = [{ macAddress: mac("B"), port: "Ethernet2", type: "STATIC", vlan: "" }];
  exec("run ping B A");
  expect(entry("B")).toEqual([{ macAddress: mac("B"), port: "Ethernet2", type: "STATIC", vlan: "" }]);
});
