// A router port's own (untagged) interface goes on working beside its tagged
// sub-interfaces: it keeps its place in the one list every reader of a router's
// interfaces asks (routerInterfacesWithNames), so forwarding, the routing
// protocols, the shell and the script export all still know it (review F1).
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript, exportTopologyScript } from "../src/commands";
import { routerInterfacesWithNames, occupiedPorts, buildPortList } from "../src/devices";
import { checkScenario } from "../src/scenarios";
import type { Device } from "../src/types";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const all = (...lines: string[]) => { for (const line of lines) { const r = exec(line); expect([line, r.ok, r.output.join(" ")]).toEqual([line, true, r.output.join(" ")]); } };
const pings = (from: string, to: string) => exec(`run ping ${from} ${to}`).ok;
const listed = () => routerInterfacesWithNames(named("R"), true).map(i => `${i.name}=${i.config.ipv4Address || "-"}`);
const connected = () => exec("cli R show ip route").output.join("\n").split("\n").filter(l => l.startsWith("C>*"));

const PARENT = "interface R A ip 10.0.0.1/24";
const TAGGED = "interface R A ip 10.1.0.1/24 vlan 10";
const routed = (...onA: string[]) => all("add computer A", "add router R", "add computer B", "link A R", "link R B",
  "ip A 10.0.0.2/24", "ip B 10.2.0.2/24", "gateway A 10.0.0.1", "gateway B 10.2.0.1", ...onA, "interface R B ip 10.2.0.1/24");

describe("a port's own address beside a sub-interface", () => {
  for (const [order, lines] of [["parent first", [PARENT, TAGGED]], ["sub-interface first", [TAGGED, PARENT]]] as const) {
    it(`${order}: traffic is routed both ways, and both networks are connected`, () => {
      routed(...lines);
      expect([pings("A", "10.0.0.1"), pings("A", "10.2.0.2"), pings("B", "10.0.0.2")]).toEqual([true, true, true]);
      expect(connected()).toEqual([
        "C>* 10.0.0.0/24 is directly connected, Ethernet1",
        "C>* 10.1.0.0/24 is directly connected, Ethernet1.10",
        "C>* 10.2.0.0/24 is directly connected, Ethernet2",
      ]);
      expect(listed()).toEqual(["Ethernet1=10.0.0.1", "Ethernet1.10=10.1.0.1", "Ethernet2=10.2.0.1"]);
    });
  }

  it("adding the sub-interface to a working network breaks nothing", () => {
    routed(PARENT);
    expect(pings("B", "10.0.0.2")).toBe(true);
    all(TAGGED);
    expect([pings("A", "10.2.0.2"), pings("B", "10.0.0.2")]).toEqual([true, true]);
  });

  it("tagged and untagged hosts on one trunk reach each other through the router", () => {
    all("add computer U", "add computer T", "add switch S", "add router R", "managed S on", "link U S", "link T S", "link S R",
      "vlan S add 10", "port S Ethernet2 vlan 10", "port S Ethernet3 mode trunk",
      "ip U 10.0.0.2/24", "gateway U 10.0.0.1", "ip T 10.1.0.2/24", "gateway T 10.1.0.1",
      "interface R S ip 10.0.0.1/24", "interface R S ip 10.1.0.1/24 vlan 10");
    expect([pings("U", "10.1.0.2"), pings("T", "10.0.0.2")]).toEqual([true, true]);
  });

  it("shutting the cable takes both networks out, restoring it brings both back", () => {
    routed(PARENT, TAGGED);
    all("shut A R");
    expect(connected()).toEqual(["C>* 10.2.0.0/24 is directly connected, Ethernet2"]);
    all("noshut A R");
    expect(connected().length).toBe(3);
    expect(pings("B", "10.0.0.2")).toBe(true);
  });

  it("the port is one port: counted once, and not offered as free", () => {
    routed(PARENT, TAGGED);
    expect([...occupiedPorts(named("R").id).keys()]).toEqual([1, 2]);
    expect(buildPortList(named("R").id).filter(p => p.name === "Ethernet1").map(p => [p.port, p.available, p.connectedTo])).toEqual([[1, false, "A"]]);
  });

  it("a port with nothing set on it is still only its sub-interfaces", () => {
    routed(TAGGED);
    expect(listed()).toEqual(["Ethernet1.10=10.1.0.1", "Ethernet2=10.2.0.1"]);
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R end");
    expect(listed()).toEqual(["Ethernet1.10=10.1.0.1", "Ethernet2=10.2.0.1"]);
  });

  it("the shell shows the parent, and its NAT role and OSPF cost survive the script export", () => {
    routed(PARENT, TAGGED);
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R ip nat inside", "cli R ip ospf cost 7", "cli R end");
    const brief = exec("cli R show ip interface brief").output.join("\n");
    expect(brief).toContain("10.0.0.1/24");
    expect(brief).toContain("10.1.0.1/24");
    const running = exec("cli R show running-config").output.join("\n");
    expect(running).toContain("interface Ethernet1\n ip address 10.0.0.1/24\n ip nat inside\n ip ospf cost 7");
    const script = exportTopologyScript();
    resetState();
    expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
    const parent = routerInterfacesWithNames(named("R"), true).find(i => i.name === "Ethernet1")!;
    expect([parent.config.ipv4Address, parent.config.natRole, parent.config.ospfCost]).toEqual(["10.0.0.1", "inside", 7]);
    expect(pings("B", "10.0.0.2")).toBe(true);
    expect(exportTopologyScript()).toBe(script);
  });

  it("RIP and OSPF speak on the parent: a neighbour on the untagged network learns the route", () => {
    for (const protocol of ["rip", "ospf"]) {
      resetState();
      all("add router R", "add switch S", "add router Q", "link R S", "link S Q", "add computer B", "link R B", "ip B 10.2.0.2/24", "gateway B 10.2.0.1",
        "interface R S ip 10.0.0.1/24", "interface R S ip 10.1.0.1/24 vlan 10", "interface R B ip 10.2.0.1/24", "interface Q S ip 10.0.0.9/24");
      const area = protocol === "ospf" ? " area 0" : "";
      for (const r of ["R", "Q"]) all(`cli ${r} enable`, `cli ${r} configure terminal`, `cli ${r} router ${protocol}`, `cli ${r} network 10.0.0.0/8${area}`, `cli ${r} end`);
      expect(exec("cli Q show ip route").output.join("\n")).toMatch(/[RO]>\* 10\.2\.0\.0\/24 .*via 10\.0\.0\.1/);
    }
  });

  it("Undo of the sub-interface leaves the parent working", () => {
    routed(PARENT);
    all(TAGGED);
    undo();
    expect(listed()).toEqual(["Ethernet1=10.0.0.1", "Ethernet2=10.2.0.1"]);
    expect(pings("B", "10.0.0.2")).toBe(true);
  });
});

describe("an `interface` goal about the port itself", () => {
  const grade = (ip: string, vlan?: number) => checkScenario({
    id: "x", name: "X", objective: "", topology: { version: 1, devices: [], links: [] },
    checks: [{ kind: "interface", router: "R", peer: "A", ip, vlan, label: "goal" }],
  } as never).checks[0];

  it("is met by the parent beside a sub-interface", () => {
    routed(PARENT, TAGGED);
    expect(grade("10.0.0.1").passed).toBe(true);
    expect(grade("10.1.0.1", 10).passed).toBe(true);
  });

  it("explains a port that has only sub-interfaces", () => {
    routed(TAGGED);
    const r = grade("10.0.0.1");
    expect(r.passed).toBe(false);
    expect(JSON.stringify(r.why)).toContain("R's port to A has no address of its own, only sub-interfaces; the goal needs 10.0.0.1 on the port itself (untagged).");
  });
});
