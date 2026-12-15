// A router interface is ONE (peer, VLAN tag) pair — the parent of a port is the
// entry with no tag, and "no tag" never means "any tag" (review D03, D04).
// Every surface that names an interface must reach the same entry, whatever
// order the entries were made in.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript, exportTopologyScript } from "../src/commands";
import { routerInterfaceFor } from "../src/devices";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import type { Device, RouterInterface } from "../src/types";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const rows = (router = "R"): RouterInterface[] => named(router).config.interfaces || [];
const row = (tag: number | null, router = "R") => rows(router).find(i => (i.vlanTag ?? null) === tag);
const summary = (router = "R") => rows(router).map(i => `${i.vlanTag ?? "parent"}=${i.ipv4Address || "-"}/${i.prefixLength ?? "-"}`).sort();
const all = (...lines: string[]) => { for (const line of lines) { const r = exec(line); expect([line, r.ok, r.output.join(" ")]).toEqual([line, true, r.output.join(" ")]); } };
const cabled = () => all("add router R", "add switch S", "link R S");

describe("the parent and a sub-interface are separate entries, in either order (D03)", () => {
  it("console: the sub-interface first, then the parent", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("console: the parent first, then the sub-interface", () => {
    cabled();
    all("interface R S ip 10.0.0.1/24", "interface R S ip 10.0.10.1/24 vlan 10");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("the two entries are distinct interfaces: their own MAC, NAT role, OSPF cost and tables", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "cli R enable", "cli R configure terminal", "cli R interface Ethernet1.10", "cli R ip nat inside", "cli R ip ospf cost 7", "cli R end",
      "interface R S ip 10.0.0.1/24");
    const sub = row(10)!, parent = row(null)!;
    expect([sub.natRole, sub.ospfCost, sub.ipv4Address]).toEqual(["inside", 7, "10.0.10.1"]);
    expect([parent.natRole, parent.ospfCost, parent.ipv4Address]).toEqual([undefined, undefined, "10.0.0.1"]);
    expect(parent.macAddress).not.toBe(sub.macAddress);
  });

  it("undoing the parent's address leaves the sub-interface as it was", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    undo();
    expect(summary()).toEqual(["10=10.0.10.1/24"]);
  });

  it("router shell: `interface Ethernet1` beside an existing Ethernet1.10 configures the parent", () => {
    cabled();
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1.10", "cli R ip address 10.0.10.1/24", "cli R exit",
      "cli R interface Ethernet1", "cli R ip address 10.0.0.1/24", "cli R ip nat outside", "cli R end");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
    expect([row(10)!.natRole, row(null)!.natRole]).toEqual([undefined, "outside"]);
  });

  it("router shell: the other order", () => {
    cabled();
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R ip address 10.0.0.1/24", "cli R exit",
      "cli R interface Ethernet1.10", "cli R ip address 10.0.10.1/24", "cli R end");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("`no ip address` on the parent clears the parent only", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24",
      "cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R no ip address", "cli R end");
    expect(row(10)!.ipv4Address).toBe("10.0.10.1");
    expect(row(null)!.ipv4Address).toBe("");
  });

  it("the lookup the inspector uses: no tag finds the parent, or makes one — never a tagged sibling", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10");
    const sub = row(10)!;
    const parent = routerInterfaceFor(named("R"), named("S").id, undefined);
    expect(parent.vlanTag).toBeNull();
    expect(parent.ipv4Address).toBe("");
    expect(parent).not.toBe(sub);
    expect(routerInterfaceFor(named("R"), named("S").id, null)).toBe(row(null)!);        // found again, not made twice
    expect(routerInterfaceFor(named("R"), named("S").id, 10).ipv4Address).toBe("10.0.10.1");
    expect(rows().length).toBe(2);
  });

  it("a saved network that lists the sub-interface first survives the script export and replay", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    const saved = JSON.parse(JSON.stringify(buildConfigPayload()));
    const router = saved.devices.find((d: { name: string }) => d.name === "R");
    router.config.interfaces.sort((a: { vlanTag: number | null }) => a.vlanTag != null ? -1 : 1);
    expect(router.config.interfaces[0].vlanTag).toBe(10);
    resetState();
    applyConfig(normaliseConfig(saved));
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
    const script = exportTopologyScript();
    resetState();
    expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("three entries on one port each keep their address", () => {
    cabled();
    all("interface R S ip 10.0.20.1/24 vlan 20", "interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24", "interface R S ip 10.0.20.2/24 vlan 20");
    expect(summary()).toEqual(["10=10.0.10.1/24", "20=10.0.20.2/24", "parent=10.0.0.1/24"]);
  });
});
