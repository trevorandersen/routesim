// Goals that ask HOW, not only WHETHER (consolidation review 2, "review other
// exercises that require a specific mechanism but only test reachability").
// A ping says a link carries data and a route exists; it does not say the link
// is encrypted, or that the route was learnt by the protocol the exercise is
// about. Two state goals say so — `macsec` and `route` — and a `config` field,
// `spanningTree`. The exercises that use them, and the shortcut each one now
// refuses, are in scenario-counterexamples/ (tests/scenarios.test.ts runs them).
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, networkSnapshot } from "../src/state";
import { checkScenario, isValidScenarioCheck, scenarioIssue, type Scenario } from "../src/scenarios";
import { CURRICULUM } from "../src/scenario-library";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const scenario = (...checks: object[]) =>
  ({ id: "x", name: "X", objective: "", topology: { version: 1, devices: [], links: [] }, checks }) as unknown as Scenario;
const grade = (check: object) => {
  expect(isValidScenarioCheck({ label: "l", ...check })).toBe(true);
  return checkScenario(scenario({ label: "l", ...check })).checks[0];
};
const script = (...lines: string[]) => expect(runConsoleScript(lines.join("\n")).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const bare = () => networkSnapshot({ selectedId: null, configuringId: null });
const frames = () => state.links.reduce((n, l) => n + (l.frameHistory?.length ?? 0), 0);

describe("a `macsec` goal: the cable between two devices is encrypted now", () => {
  const goal = { kind: "macsec", a: "S1", b: "S2" };
  beforeEach(() => script("add switch S1", "add switch S2", "add computer A", "add computer B", "link S1 S2", "link A S1", "link B S2", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24"));

  it("matching keys: met, whichever end is named first", () => {
    script("macsec S1 S2 KEY0123456789ABC must", "macsec S2 S1 KEY0123456789ABC must");
    expect([grade(goal).passed, grade({ kind: "macsec", a: "S2", b: "S1" }).passed]).toEqual([true, true]);
  });

  it("a link that carries the ping in plaintext does not meet it, and says why", () => {
    const ping = { kind: "ping", from: "A", to: "B" };
    expect([grade(ping).passed, grade(goal).passed, grade(goal).why]).toEqual([true, false, ["The S1 ↔ S2 link is not encrypted: neither end has a MACsec key."]]);
    script("macsec S1 S2 KEY0123456789ABC should");
    expect([grade(ping).passed, grade(goal).why]).toEqual([true, ["The S1 ↔ S2 link is not encrypted: only S1 has a key, and should-secure falls back to plaintext when the peer has none."]]);
    script("macsec S2 S1 ANOTHERKEY012345 should");
    expect([grade(ping).passed, grade(goal).why]).toEqual([true, ["The S1 ↔ S2 link is not encrypted: the two ends do not agree on a key, and should-secure falls back to plaintext."]]);
  });

  it("a link MACsec has failed on does not meet it, for the reason the link gives", () => {
    script("macsec S1 S2 KEY0123456789ABC must");
    expect(grade(goal).why).toEqual(["MACsec has not come up between S1 and S2: S1 requires MACsec but S2 has none configured."]);
    script("macsec S2 S1 ANOTHERKEY012345 must");
    expect(grade(goal).why).toEqual(["MACsec has not come up between S1 and S2: the two ends' pre-shared keys do not match."]);
  });

  it("it is about THAT cable: no cable, or a device that is not there", () => {
    script("macsec S1 S2 KEY0123456789ABC must", "macsec S2 S1 KEY0123456789ABC must");
    expect(grade({ kind: "macsec", a: "A", b: "S2" }).why).toEqual(["No cable joins A and S2."]);
    expect(grade({ kind: "macsec", a: "S1", b: "Nobody" }).why).toEqual(["There is no device called Nobody."]);
    script("unlink S1 S2");
    expect(grade(goal).why).toEqual(["No cable joins S1 and S2."]);
  });

  it("keys derived from 802.1X: met only once the port has authenticated", () => {
    exec("scenario load secure-access");
    const derived = { kind: "macsec", a: "PC-1", b: "SW-1" };
    expect(grade(derived).why).toEqual(["MACsec has not come up between PC-1 and SW-1: it keys from 802.1X and the port has not authenticated yet."]);
    script("supplicant PC-1 emp01 Net$2024", "run dot1x PC-1");
    expect(grade(derived).passed).toBe(true);
  });

  it("it reads; it sends nothing and changes nothing", () => {
    grade({ kind: "ping", from: "A", to: "B" });               // so there is traffic on record to compare with
    const before = bare(), sent = frames();
    grade(goal);
    expect([bare() === before, frames()]).toEqual([true, sent]);
  });

  it("import: both ends must be named", () => {
    for (const bad of [{ kind: "macsec", a: "S1" }, { kind: "macsec", b: "S2" }, { kind: "macsec", a: "", b: "S2" }, { kind: "macsec", a: 1, b: "S2" }]) {
      expect(isValidScenarioCheck({ label: "l", ...bad })).toBe(false);
      expect(scenarioIssue(scenario({ label: "l", ...bad }))).toContain("check 1");
    }
  });
});

describe("a `route` goal: how a router gets somewhere", () => {
  const RIP = (r: string, ...nets: string[]) => [`cli ${r} enable`, `cli ${r} configure terminal`, `cli ${r} router rip`, ...nets.map(n => `cli ${r} network ${n}`)];
  const via = (router: string, to: string, how: string) => grade({ kind: "route", router, to, via: how });

  it("a static route is static, and not RIP; no route is no route", () => {
    exec("scenario load static-routes");
    expect(via("R1", "PC-B", "static").why).toEqual(["R1 has no route to PC-B (192.168.2.10); the goal needs a static route."]);
    script("route R1 192.168.2.0/24 10.0.0.2");
    expect([via("R1", "PC-B", "static").passed, via("R1", "PC-B", "rip").why])
      .toEqual([true, ["R1 reaches PC-B (192.168.2.10) by a static route (192.168.2.0/24 via 10.0.0.2); the goal needs a route learnt by RIP."]]);
  });

  it("the network a router is on is connected, not static", () => {
    exec("scenario load static-routes");
    expect([via("R1", "PC-A", "connected").passed, via("R1", "PC-A", "static").why])
      .toEqual([true, ["R1 reaches PC-A (192.168.1.10) by a directly connected network (192.168.1.0/24); the goal needs a static route."]]);
  });

  it("a route learnt by RIP is RIP — after the convergence every run starts with, which the goal does too", () => {
    exec("scenario load static-routes");
    script(...RIP("R1", "192.168.1.0/24", "10.0.0.0/24"), ...RIP("R2", "192.168.2.0/24", "10.0.0.0/24"));
    expect([via("R1", "PC-B", "rip").passed, via("R2", "PC-A", "rip").passed]).toEqual([true, true]);
    expect(via("R1", "PC-B", "static").why).toEqual(["R1 reaches PC-B (192.168.2.10) by a route learnt by RIP (192.168.2.0/24 via 10.0.0.2); the goal needs a static route."]);
  });

  it("a route learnt by OSPF is OSPF", () => {
    exec("scenario load ospf-single-area");
    expect(via("R1", "PC-C", "ospf").why).toEqual(["R1 has no route to PC-C (192.168.3.10); the goal needs a route learnt by OSPF."]);
    script("route R1 192.168.3.0/24 10.0.13.3");
    expect(via("R1", "PC-C", "ospf").why![0]).toContain("by a static route (192.168.3.0/24 via 10.0.13.3)");
  });

  it("the destination may be an address; the route used is the longest match", () => {
    exec("scenario load static-routes");
    script("route R1 192.168.0.0/16 10.0.0.2", ...RIP("R1", "192.168.1.0/24", "10.0.0.0/24"), ...RIP("R2", "192.168.2.0/24", "10.0.0.0/24"));
    expect([via("R1", "192.168.2.10", "rip").passed, via("R1", "192.168.9.9", "static").passed, via("R1", "192.168.9.9", "rip").passed]).toEqual([true, true, false]);
  });

  it("it is asked of a router, about somewhere that exists", () => {
    exec("scenario load static-routes");
    expect(via("PC-A", "PC-B", "static").why).toEqual(["PC-A is not a router, so it has no routing table."]);
    expect(via("R9", "PC-B", "static").why).toEqual(["There is no device called R9."]);
    expect(via("R1", "PC-Z", "static").why).toEqual(["There is no device called PC-Z."]);
    script("add computer Blank");
    expect(via("R1", "Blank", "static").why).toEqual(["Blank has no IP address to route towards."]);
  });

  it("it sends nothing: no frame, and no table a host or router learns from traffic changes", () => {
    exec("scenario load static-routes");
    script("route R1 192.168.2.0/24 10.0.0.2");
    const learnt = () => JSON.stringify(state.devices.map(d => [d.config?.arpTable, (d.config?.interfaces ?? []).map((i: { arpTable?: unknown }) => i.arpTable), d.config?.macTable]));
    const before = learnt(), sent = frames();
    via("R1", "PC-B", "static");
    expect([learnt() === before, frames()]).toEqual([true, sent]);
  });

  it("import: a router, a destination, and one of the four ways", () => {
    for (const how of ["connected", "static", "rip", "ospf"]) expect(isValidScenarioCheck({ kind: "route", router: "R", to: "A", via: how, label: "l" })).toBe(true);
    for (const bad of [{ router: "R", to: "A" }, { router: "R", to: "A", via: "bgp" }, { router: "R", to: "A", via: "toString" }, { router: "R", via: "rip" }, { to: "A", via: "rip" }, { router: "R", to: "A", via: 1 }]) {
      expect(isValidScenarioCheck({ kind: "route", label: "l", ...bad })).toBe(false);
    }
  });
});

describe("the `spanningTree` field: a managed switch runs it unless it was turned off", () => {
  const running = (device: string, equals: boolean) => grade({ kind: "config", device, field: "spanningTree", equals });
  beforeEach(() => script("add switch S", "add switch Plain", "add computer A", "managed S on"));

  it("on by default, off when turned off, on again when turned on", () => {
    expect([running("S", true).passed, running("S", false).passed]).toEqual([true, false]);
    script("stp S off");
    expect([running("S", true).passed, running("S", false).passed]).toEqual([false, true]);
    expect(running("S", true).why).toEqual(["S's spanningTree is false; the goal needs true."]);
    script("stp S on");
    expect(running("S", true).passed).toBe(true);
  });

  it("a priority set and nothing else leaves it on", () => {
    script("stp S priority 4096");
    expect(running("S", true).passed).toBe(true);
  });

  it("an unmanaged switch runs none, and neither does a computer: neither answer is met", () => {
    for (const equals of [true, false]) {
      expect(running("Plain", equals)).toMatchObject({ passed: false, why: ["Plain (an unmanaged switch) has no spanningTree setting — that belongs to a managed switch, so this goal cannot be met on Plain."] });
      expect(running("A", equals).passed).toBe(false);
    }
    script("stp S off", "managed S off");
    expect(running("S", false).passed).toBe(false);          // suspended with the rest of management, not "off"
  });
});

// Release review V2 and V6. A `route` goal asked whether a connected route
// existed towards each PC's CURRENT address — so one untagged interface, with
// both PCs moved into its subnet, was credited as two VLAN sub-interfaces; and
// an isolation goal is met by the two VLAN ids swapped over. Two goals read the
// bindings themselves: `interface` (the router's live interface on a cable, by
// tag and address) and `vlan` (the access VLAN of the port a host is on now).
describe("an `interface` goal: the router's live interface on a cable, by tag and address", () => {
  const ROAS = "router-on-a-stick";
  const sub = (vlan: number | undefined, ip: string) => grade({ kind: "interface", router: "RTR-1", peer: "MSW-1", ip, ...(vlan == null ? {} : { vlan }) });
  beforeEach(() => { exec(`scenario load ${ROAS}`); });

  it("no interface yet: says there is none on that cable for that VLAN", () => {
    expect(sub(10, "192.168.10.1").why).toEqual(["RTR-1 has no VLAN 10 sub-interface on its cable to MSW-1."]);
    expect(sub(undefined, "192.168.10.1").why).toEqual(["RTR-1's interface to MSW-1 has no address; the goal needs 192.168.10.1."]);
  });

  it("the tag is part of the question: an untagged interface is not the VLAN 10 one, and the other way round", () => {
    script("interface RTR-1 MSW-1 ip 192.168.10.1");
    expect([sub(undefined, "192.168.10.1").passed, sub(10, "192.168.10.1").passed]).toEqual([true, false]);
    script("interface RTR-1 MSW-1 ip 192.168.20.1 vlan 20");
    expect([sub(20, "192.168.20.1").passed, sub(10, "192.168.20.1").passed]).toEqual([true, false]);
  });

  it("the address is part of the question: the tags swapped over meet neither", () => {
    script("interface RTR-1 MSW-1 ip 192.168.20.1 vlan 10", "interface RTR-1 MSW-1 ip 192.168.10.1 vlan 20");
    expect(sub(10, "192.168.10.1").why).toEqual(["RTR-1's VLAN 10 sub-interface to MSW-1 has the address 192.168.20.1; the goal needs 192.168.10.1."]);
    expect(sub(20, "192.168.20.1").passed).toBe(false);
  });

  it("it must be live: a shut cable carries no interface", () => {
    script("interface RTR-1 MSW-1 ip 192.168.10.1 vlan 10");
    expect(sub(10, "192.168.10.1").passed).toBe(true);
    script("shut RTR-1 MSW-1");
    expect(sub(10, "192.168.10.1").why).toEqual(["RTR-1's cable to MSW-1 is shut down, so the interface on it is not up."]);
  });

  it("asked of a router, about a cable that exists", () => {
    expect(grade({ kind: "interface", router: "PC-A", peer: "MSW-1", ip: "192.168.10.10" }).why).toEqual(["PC-A is not a router, so it has no interfaces to ask about."]);
    expect(grade({ kind: "interface", router: "RTR-1", peer: "PC-A", ip: "192.168.10.1" }).why).toEqual(["No cable joins RTR-1 and PC-A."]);
    expect(grade({ kind: "interface", router: "RTR-9", peer: "MSW-1", ip: "192.168.10.1" }).why).toEqual(["There is no device called RTR-9."]);
  });

  it("import: a router, a peer, an address, and a tag in range when given", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "interface", label: "l", ...c });
    expect([valid({ router: "R", peer: "S", ip: "10.0.0.1" }), valid({ router: "R", peer: "S", ip: "10.0.0.1", vlan: 10 })]).toEqual([true, true]);
    for (const bad of [{ router: "R", peer: "S" }, { router: "R", ip: "10.0.0.1" }, { peer: "S", ip: "10.0.0.1" }, { router: "R", peer: "S", ip: "10.0.0" }, { router: "R", peer: "S", ip: "10.0.0.1", vlan: 0 }, { router: "R", peer: "S", ip: "10.0.0.1", vlan: 4095 }, { router: "R", peer: "S", ip: "10.0.0.1", vlan: "10" }]) {
      expect([JSON.stringify(bad), valid(bad)]).toEqual([JSON.stringify(bad), false]);
    }
  });
});

describe("a `vlan` goal: the access VLAN of the port a host is cabled to now", () => {
  const on = (host: string, vlan: number, sw = "MSW-1") => grade({ kind: "vlan", switch: sw, host, vlan });
  beforeEach(() => { exec("scenario load troubleshoot-vlan"); });

  it("reads the port the host is on: PC-A is on 10, PC-W on 20 until its port is fixed", () => {
    expect([on("PC-A", 10).passed, on("PC-W", 20).passed, on("PC-W", 10).passed]).toEqual([true, true, false]);
    expect(on("PC-W", 10).why).toEqual(["PC-W is on MSW-1 Ethernet2, an access port in VLAN 20; the goal needs VLAN 10."]);
    script("port MSW-1 Ethernet2 vlan 10");
    expect(on("PC-W", 10).passed).toBe(true);
  });

  it("follows the cable: a host moved to another port is asked about that port", () => {
    script("unlink PC-W MSW-1", "link MSW-1 PC-W 5 auto");
    expect(on("PC-W", 1).passed).toBe(true);                      // an unassigned port is VLAN 1
    expect(on("PC-W", 10).why).toEqual(["PC-W is on MSW-1 Ethernet5, an access port in VLAN 1; the goal needs VLAN 10."]);
  });

  it("a trunk port is in no one VLAN, and an unmanaged switch has none", () => {
    script("port MSW-1 Ethernet1 mode trunk");
    expect(on("PC-A", 10).why).toEqual(["PC-A is on MSW-1 Ethernet1, which is a trunk port; the goal needs an access port in VLAN 10."]);
    script("managed MSW-1 off");
    expect(on("PC-C", 10).why).toEqual(["MSW-1 is unmanaged, so its ports are in no VLAN; the goal needs PC-C on an access port in VLAN 10."]);
  });

  it("asked about a host cabled to that switch", () => {
    script("unlink PC-C MSW-1");
    expect(on("PC-C", 10).why).toEqual(["PC-C is not cabled to MSW-1."]);
    expect(on("PC-A", 10, "PC-C").why).toEqual(["PC-A is not cabled to PC-C."]);
    expect(on("PC-Z", 10).why).toEqual(["There is no device called PC-Z."]);
  });

  it("import: a switch, a host and a VLAN id in range", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "vlan", label: "l", ...c });
    expect(valid({ switch: "S", host: "A", vlan: 10 })).toBe(true);
    for (const bad of [{ switch: "S", host: "A" }, { switch: "S", vlan: 10 }, { host: "A", vlan: 10 }, { switch: "S", host: "A", vlan: 0 }, { switch: "S", host: "A", vlan: 4095 }, { switch: "S", host: "A", vlan: "10" }]) {
      expect([JSON.stringify(bad), valid(bad)]).toEqual([JSON.stringify(bad), false]);
    }
  });
});

describe("router-on-a-stick grades the two sub-interfaces and the two VLANs (V2)", () => {
  const unmet = (...lines: string[]) => {
    exec("scenario load router-on-a-stick");
    script(...lines);
    const said = exec("scenario check");
    return said.output!.filter(l => l.startsWith("✗")).map(l => l.slice(2));
  };
  const SUB10 = "RTR-1 has a VLAN 10 sub-interface with the gateway address 192.168.10.1", SUB20 = "RTR-1 has a VLAN 20 sub-interface with the gateway address 192.168.20.1";
  const ONE_VLAN = ["ip PC-B 192.168.10.20/24", "port MSW-1 Ethernet3 vlan 10"];

  it("the reviewer's case — one untagged interface, both PCs on VLAN 10 — credits neither sub-interface", () => {
    expect(unmet("interface RTR-1 MSW-1 ip 192.168.10.1", ...ONE_VLAN)).toEqual([SUB10, SUB20, "PC-B is on VLAN 20"]);
  });
  it("one tag", () => {
    expect(unmet("interface RTR-1 MSW-1 ip 192.168.10.1 vlan 10", ...ONE_VLAN)).toEqual([SUB20, "PC-B is on VLAN 20"]);
  });
  it("swapped tags", () => {
    expect(unmet("interface RTR-1 MSW-1 ip 192.168.20.1 vlan 10", "interface RTR-1 MSW-1 ip 192.168.10.1 vlan 20")).toEqual([SUB10, SUB20, "PC-A can reach PC-B", "PC-B can reach PC-A"]);
  });
  it("both correct tags, with the PCs still on one VLAN", () => {
    expect(unmet("interface RTR-1 MSW-1 ip 192.168.10.1 vlan 10", "interface RTR-1 MSW-1 ip 192.168.20.1 vlan 20", ...ONE_VLAN)).toEqual(["PC-B is on VLAN 20"]);
  });
  it("the reference solution", () => {
    expect(unmet("interface RTR-1 MSW-1 ip 192.168.10.1 vlan 10", "interface RTR-1 MSW-1 ip 192.168.20.1 vlan 20")).toEqual([]);
  });
});

describe("troubleshoot-vlan grades which VLAN each host is on (V6)", () => {
  const unmet = (...lines: string[]) => {
    exec("scenario load troubleshoot-vlan");
    script(...lines);
    return exec("scenario check").output!.filter(l => l.startsWith("✗")).map(l => l.slice(2));
  };
  const SALES = ["PC-A is on the Sales VLAN (10)", "PC-W is on the Sales VLAN (10)", "PC-C is on the Sales VLAN (10)"], GUEST = "PC-G is on the guest VLAN (20)";

  it("as loaded: PC-W is on the wrong VLAN and cannot reach its team", () => {
    expect(unmet()).toEqual(["PC-A can reach PC-W", "PC-W can reach PC-C", SALES[1]]);
  });
  it("the reviewer's case — the two VLAN ids swapped over — isolates the guest and is still wrong", () => {
    expect(unmet("port MSW-1 Ethernet1 vlan 20", "port MSW-1 Ethernet3 vlan 20", "port MSW-1 Ethernet4 vlan 10")).toEqual([SALES[0], SALES[1], SALES[2], GUEST]);
  });
  it("a partial fix plus the shortcut: PC-W corrected, then the guest moved off its VLAN to a third", () => {
    expect(unmet("port MSW-1 Ethernet2 vlan 10", "vlan MSW-1 add 30", "port MSW-1 Ethernet4 vlan 30")).toEqual([GUEST]);
  });
  it("the fix follows the cable: PC-W moved to a spare port that is put on VLAN 10", () => {
    expect(unmet("unlink PC-W MSW-1", "link MSW-1 PC-W 6 auto", "port MSW-1 Ethernet6 vlan 10")).toEqual([]);
  });
  it("the reference fix", () => {
    expect(unmet("port MSW-1 Ethernet2 vlan 10")).toEqual([]);
  });
});

// Release review V5. "Spanning tree is running on SW-3" read the SETTING, and
// stayed green with SW-3 powered off; and with the setting on, shutting one
// side of the triangle left no loop and nothing blocked. An `stp` goal asks the
// live question: the ring of switches is intact, each is a live bridge, and
// convergence has blocked a port on one of the ring's cables. Any root will do.
describe("an `stp` goal: a ring of live bridges with a port blocked by convergence", () => {
  const RING = { kind: "stp", ring: ["SW-1", "SW-2", "SW-3"] };
  const ON = ["stp SW-1 on", "stp SW-2 on", "stp SW-3 on"];
  beforeEach(() => { exec("scenario load spanning-tree"); });

  it("unmet while spanning tree is off, naming the first switch that runs none", () => {
    expect(grade(RING).why).toEqual(["Spanning tree is switched off on SW-1."]);
    script("stp SW-1 on", "stp SW-2 on");
    expect(grade(RING).why).toEqual(["Spanning tree is switched off on SW-3."]);
  });

  it("met when all three run it: one cable of the ring is blocked", () => {
    script(...ON);
    expect(grade(RING).passed).toBe(true);
    expect(state.links.filter(l => l.stpBlocked).length).toBe(1);
  });

  it("any valid root: whichever bridge is given the lowest priority", () => {
    for (const root of ["SW-1", "SW-2", "SW-3"]) {
      exec("scenario load spanning-tree");
      script(...ON, `stp ${root} priority 4096`);
      expect([root, grade(RING).passed]).toEqual([root, true]);
    }
  });

  it("a powered-off switch runs nothing, whatever its setting says", () => {
    script(...ON, "power SW-3 off");
    expect(grade({ kind: "config", device: "SW-3", field: "spanningTree", equals: true }).passed).toBe(true);    // the setting
    expect(grade(RING).why).toEqual(["SW-3 is powered off, so it runs no spanning tree and the ring is open."]);
  });

  it("an unmanaged switch runs none", () => {
    script(...ON, "managed SW-2 off");
    expect(grade(RING).why).toEqual(["SW-2 is unmanaged, and an unmanaged switch runs no spanning tree."]);
  });

  it("a shut or missing side opens the ring: there is no redundant path left to block", () => {
    script(...ON, "shut SW-2 SW-3");
    expect(grade(RING).why).toEqual(["The cable between SW-2 and SW-3 is shut down: the ring is open, so there is no redundant path for spanning tree to block."]);
    exec("scenario load spanning-tree");
    script(...ON, "unlink SW-3 SW-1");
    expect(grade(RING).why).toEqual(["No cable joins SW-3 and SW-1: the ring is open, so there is no redundant path for spanning tree to block."]);
  });

  it("asked of switches that exist", () => {
    expect(grade({ kind: "stp", ring: ["SW-1", "SW-2", "SW-9"] }).why).toEqual(["There is no device called SW-9."]);
    expect(grade({ kind: "stp", ring: ["PC-A", "SW-1", "SW-2"] }).why).toEqual(["PC-A is not a switch, so it runs no spanning tree."]);
  });

  it("import: a ring of three or more distinct names", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "stp", label: "l", ...c });
    expect([valid({ ring: ["A", "B", "C"] }), valid({ ring: ["A", "B", "C", "D"] })]).toEqual([true, true]);
    for (const bad of [{}, { ring: "A" }, { ring: ["A", "B"] }, { ring: ["A", "B", "A"] }, { ring: ["A", "B", 3] }, { ring: ["A", "B", ""] }]) {
      expect([JSON.stringify(bad), valid(bad)]).toEqual([JSON.stringify(bad), false]);
    }
  });
});

describe("spanning-tree grades a live, converged triangle (V5)", () => {
  const unmet = (...lines: string[]) => {
    exec("scenario load spanning-tree");
    script(...lines);
    return exec("scenario check").output!.filter(l => l.startsWith("✗")).map(l => l.slice(2));
  };
  const ON = ["stp SW-1 on", "stp SW-2 on", "stp SW-3 on"];
  const BLOCKS = "The triangle is intact and spanning tree blocks one redundant port";
  it("the reviewer's cases: enabled on all three, then SW-3 powered off, or one side shut", () => {
    expect(unmet(...ON, "power SW-3 off")).toEqual([BLOCKS]);
    expect(unmet(...ON, "shut SW-2 SW-3")).toEqual([BLOCKS]);
  });
  it("a partial solution plus the shortcut: two enabled, one side shut", () => {
    expect(unmet("stp SW-1 on", "stp SW-2 on", "shut SW-2 SW-3")).toEqual(["Spanning tree is enabled on SW-3", BLOCKS]);
  });
  it("the reference solution", () => {
    expect(unmet(...ON)).toEqual([]);
  });
});

// Release review V7. `route … via ospf` asked how R1 learnt the way, and was
// met by the slow direct link with R2 left out of OSPF altogether — in an
// exercise whose point is that OSPF chooses by cost. `nextHop` names the
// neighbour the chosen route must go through.
describe("a `route` goal with `nextHop`: which neighbour the chosen route goes through", () => {
  const ospf = (router: string, ...networks: string[]) => [`cli ${router} enable`, `cli ${router} configure terminal`, `cli ${router} router ospf`, ...networks.map(n => `cli ${router} network ${n} area 0`), `cli ${router} end`];
  const R1 = ospf("R1", "192.168.1.0/24", "10.0.12.0/24", "10.0.13.0/24");
  const R2 = ospf("R2", "10.0.12.0/24", "10.0.23.0/24");
  const R3 = ospf("R3", "10.0.23.0/24", "10.0.13.0/24", "192.168.3.0/24");
  const THROUGH_R2 = { kind: "route", router: "R1", to: "PC-C", via: "ospf", nextHop: "R2" };
  const unmet = (...lines: string[]) => {
    exec("scenario load ospf-single-area");
    script(...lines);
    return exec("scenario check").output!.filter(l => l.startsWith("✗")).map(l => l.slice(2));
  };
  const FAST = ["R1 sends traffic for PC-C's LAN through R2, the low-cost path", "R3 sends traffic for PC-A's LAN through R2, the low-cost path"];

  it("met when the route's next hop is an address of that neighbour", () => {
    exec("scenario load ospf-single-area");
    script(...R1, ...R2, ...R3);
    expect(grade(THROUGH_R2).passed).toBe(true);
    expect(grade({ ...THROUGH_R2, nextHop: "10.0.12.2" }).passed).toBe(true);          // or the address itself
  });

  it("the reviewer's case — R2 left out — learns the route by OSPF over the slow link: the right kind, the wrong way", () => {
    exec("scenario load ospf-single-area");
    script(...R1, ...R3);
    expect(grade({ kind: "route", router: "R1", to: "PC-C", via: "ospf" }).passed).toBe(true);
    expect(grade(THROUGH_R2).why).toEqual(["R1 reaches PC-C (192.168.3.10) by a route learnt by OSPF through R3 (192.168.3.0/24 via 10.0.13.3); the goal needs the route to go through R2."]);
  });

  // Review F3: the next hop was matched against every address written on R2.
  it("a powered-off R2 holding the next-hop address is not the way the traffic goes", () => {
    const wanted = unmet(...R1, ...R3, "interface R2 R1 ip 10.0.13.3/24", "interface R2 R3 ip 10.0.13.1/24", "power R2 off");
    expect(wanted).toEqual(FAST);
    expect(grade(THROUGH_R2).why).toEqual(["R1 reaches PC-C (192.168.3.10) by a route learnt by OSPF through R3 (192.168.3.0/24 via 10.0.13.3); the goal needs the route to go through R2."]);
    expect(grade({ ...THROUGH_R2, nextHop: "R3" }).passed).toBe(true);
    expect(grade({ ...THROUGH_R2, nextHop: "10.0.13.3" }).passed).toBe(true);      // a goal about the address is about the address
  });

  it("nor is a running R2 that has the address on another cable", () => {
    expect(unmet(...R1, ...R3, "interface R2 R1 ip 10.0.13.3/24", "interface R2 R3 ip 10.0.13.1/24")).toEqual(FAST);
  });

  it("a static route's neighbour is the running router at that address on the segment it leaves by", () => {
    const via = (nextHop: string) => grade({ kind: "route", router: "R1", to: "PC-C", via: "static", nextHop });
    exec("scenario load ospf-single-area");
    script("route R1 192.168.3.0/24 10.0.13.3");
    expect([via("R3").passed, via("R2").passed, via("10.0.13.3").passed]).toEqual([true, false, true]);
    script("interface R2 R1 ip 10.0.13.3/24", "power R3 off");
    expect(via("R2").why).toEqual(["R1 reaches PC-C (192.168.3.10) by a static route through 10.0.13.3 (192.168.3.0/24 via 10.0.13.3); the goal needs the route to go through R2."]);
    expect(via("R3").passed).toBe(false);
  });

  it("a RIP route's neighbour is the router it was learnt from, and an internet default goes through the cloud", () => {
    script("clear", "add router R1", "add router R2", "add switch S", "link R1 S", "link R2 S", "add computer B", "link R2 B", "ip B 10.2.0.2/24",
      "interface R1 S ip 10.0.0.1/24", "interface R2 S ip 10.0.0.2/24", "interface R2 B ip 10.2.0.1/24");
    for (const r of ["R1", "R2"]) script(`cli ${r} enable`, `cli ${r} configure terminal`, `cli ${r} router rip`, `cli ${r} network 10.0.0.0/8`, `cli ${r} end`);
    const by = (via: string, nextHop: string, to = "B") => grade({ kind: "route", router: "R1", to, via, nextHop }).passed;
    expect([by("rip", "R2"), by("rip", "10.0.0.2"), by("rip", "S")]).toEqual([true, true, false]);
    script("add internet ISP", "link R1 ISP", "interface R1 ISP ip 203.0.113.2/24");
    expect([by("static", "ISP", "8.8.8.8"), by("static", "R2", "8.8.8.8")]).toEqual([true, false]);
  });

  it("any one area will do: the exercise is about a single area, not its number", () => {
    const inArea1 = (lines: string[]) => lines.map(l => l.replace("area 0", "area 1"));
    expect(unmet(...inArea1([...R1, ...R2, ...R3]))).toEqual([]);
    expect(unmet(...R1, ...inArea1(R2), ...R3)).toEqual(FAST);
  });

  it("the kind is still asked first, and a connected route goes through nobody", () => {
    exec("scenario load ospf-single-area");
    expect(grade(THROUGH_R2).why).toEqual(["R1 has no route to PC-C (192.168.3.10); the goal needs a route learnt by OSPF."]);
    expect(grade({ kind: "route", router: "R1", to: "PC-A", via: "connected", nextHop: "R2" }).why).toEqual(["R1 reaches PC-A (192.168.1.10) by a directly connected network (192.168.1.0/24), which goes through no neighbour; the goal needs the route to go through R2."]);
    expect(grade({ ...THROUGH_R2, nextHop: "R9" }).why).toEqual(["There is no device called R9."]);
  });

  it("import: nextHop is optional text", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "route", router: "R", to: "A", via: "ospf", label: "l", ...c });
    expect([valid({}), valid({ nextHop: "R2" }), valid({ nextHop: "" }), valid({ nextHop: 2 })]).toEqual([true, true, false, false]);
  });

  it("ospf-single-area: without R2 the fast path is not there; with a partial R2 neither; the reference solution completes it", () => {
    expect(unmet(...R1, ...R3)).toEqual(FAST);
    expect(unmet(...R1, ...R3, ...ospf("R2", "10.0.12.0/24"))).toEqual(FAST);          // R2 speaks to R1 only
    expect(unmet(...R1, ...R2, ...R3)).toEqual([]);
  });
});

// Release review V8. A `macsec` goal asked that the link be encrypted; the
// capstone says the key comes FROM the 802.1X login, and a matching pre-shared
// key on both ends encrypted the link without it. `keying` asks how.
describe("a `macsec` goal with `keying`: how the link came to be encrypted", () => {
  const DERIVED = { kind: "macsec", a: "PC-1", b: "SW-1", keying: "derived" };
  const LOGIN = ["supplicant PC-1 emp01 Net$2024", "run dot1x PC-1"];
  const STATIC = ["macsec PC-1 SW-1 0123456789abcdef must", "macsec SW-1 PC-1 0123456789abcdef must"];
  beforeEach(() => { exec("scenario load secure-access"); });

  it("derived: met once the login has keyed the link", () => {
    expect(grade(DERIVED).passed).toBe(false);
    script(...LOGIN);
    expect(grade(DERIVED).passed).toBe(true);
    expect(grade({ ...DERIVED, keying: "static" }).why).toEqual(["The PC-1 ↔ SW-1 link is encrypted with a key derived from the 802.1X login; the goal needs a pre-shared key on both ends."]);
  });

  it("the reviewer's case — a matching pre-shared key on both ends — is encrypted, and not by the login", () => {
    script(...STATIC, ...LOGIN);
    expect(grade({ kind: "macsec", a: "PC-1", b: "SW-1" }).passed).toBe(true);           // encrypted: the plain question
    expect(grade(DERIVED).why).toEqual(["The PC-1 ↔ SW-1 link is encrypted with a pre-shared key; the goal needs both ends to derive the key from the 802.1X login."]);
    expect(grade({ ...DERIVED, keying: "static" }).passed).toBe(true);
  });

  it("not encrypted at all: the reason is the session's, whatever keying is asked", () => {
    script("macsec PC-1 SW-1 off", "macsec SW-1 PC-1 off");
    expect(grade(DERIVED).why).toEqual(["The PC-1 ↔ SW-1 link is not encrypted: neither end has a MACsec key."]);
  });

  it("import: keying is optional, and one of the two words", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "macsec", a: "A", b: "B", label: "l", ...c });
    expect([valid({}), valid({ keying: "derived" }), valid({ keying: "static" }), valid({ keying: "psk" }), valid({ keying: true })]).toEqual([true, true, true, false, false]);
  });

  it("secure-access: the pre-shared key then the login leaves the derived-key goal unmet; the reference solution completes it", () => {
    script(...STATIC, ...LOGIN);
    expect(exec("scenario check").output!.filter(l => l.startsWith("✗")).map(l => l.slice(2))).toEqual(["The PC-1 ↔ SW-1 link is encrypted with a MACsec key derived from the 802.1X login"]);
    exec("scenario load secure-access");
    script(...LOGIN);
    expect(exec("scenario check").ok).toBe(true);
  });
});

// Release review W1. A delivery goal checks that a flow got through — not how.
// "PC-1 can reach PC-2 through the authenticated port" showed green beside a
// port forced open: the label claimed what its goal never looked at. The
// mechanism has a goal of its own, and that one is red.
describe("a delivery goal's label says only what a delivery goal checks (W1)", () => {
  const DELIVERY = new Set(["ping", "tcp", "http", "dhcp", "dns"]);
  const CLAIMS = /authenticat|encrypt|over the (air|wifi)|established|through (the|r\d)|across the|by ospf|by rip|translat|vlan \d+|spanning tree/i;

  it("no built-in delivery goal names a mechanism in its label", () => {
    const claims = CURRICULUM.flatMap(s => s.checks.filter(c => DELIVERY.has(c.kind) && CLAIMS.test(c.label)).map(c => `${s.id}: ${c.label}`));
    expect(claims).toEqual([]);
  });

  it("port-auth-8021x forced open: the delivery goal is met and says only that; the authentication goal is not", () => {
    exec("scenario load port-auth-8021x");
    script("portauth SW-1 Ethernet1 force-authorized");
    const lines = exec("scenario check").output!;
    expect(lines).toContain("✓ PC-1 can reach PC-2");
    expect(lines).toContain("✗ PC-1 has authenticated on SW-1's 802.1X port");
  });

  it("secure-access with a pre-shared key: reachable is green, the derived key is red", () => {
    exec("scenario load secure-access");
    script("macsec PC-1 SW-1 0123456789abcdef must", "macsec SW-1 PC-1 0123456789abcdef must", "supplicant PC-1 emp01 Net$2024", "run dot1x PC-1");
    const lines = exec("scenario check").output!;
    expect(lines).toContain("✓ PC-1 can reach PC-2");
    expect(lines).toContain("✗ The PC-1 ↔ SW-1 link is encrypted with a MACsec key derived from the 802.1X login");
  });
});

// Review F6. Two names for one device were two devices to these goals.
describe("a state goal counts a device once", () => {
  it("a ring that names a switch twice is not a ring, whether by case or by id", () => {
    exec("scenario load spanning-tree");
    script("stp SW-1 on", "stp SW-2 on", "stp SW-3 on");
    const id = (name: string) => state.devices.find(d => d.name === name)!.id;
    expect(grade({ kind: "stp", ring: ["SW-1", "SW-2", "SW-3"] }).passed).toBe(true);
    expect(grade({ kind: "stp", ring: ["SW-2", "SW-3", id("SW-2"), id("SW-3")] }).why).toEqual(["SW-2 is named twice; a ring needs at least three different switches."]);
    expect(grade({ kind: "stp", ring: ["SW-1", "SW-2", id("SW-1")] }).why).toEqual(["SW-1 is named twice; a ring needs at least three different switches."]);
    const valid = (ring: string[]) => isValidScenarioCheck({ kind: "stp", ring, label: "l" });
    expect([valid(["A", "B", "C"]), valid(["A", "B", "a"])]).toEqual([true, false]);      // by case, refused at import
  });

  it("the block must be on a side of the ring: a square with a chord, and a doubled cable, still pass", () => {
    script("clear", ...["A", "B", "C", "D"].flatMap(n => [`add switch ${n}`, `managed ${n} on`]), "link A B", "link B C", "link C D", "link D A", "link A C");
    expect(grade({ kind: "stp", ring: ["A", "B", "C", "D"] }).passed).toBe(true);
    script("shut B C");                                                    // the chord still makes a loop, and has a blocked port — not this ring
    expect(state.links.some(l => l.stpBlocked)).toBe(true);
    expect(grade({ kind: "stp", ring: ["A", "B", "C", "D"] }).why).toEqual(["The cable between B and C is shut down: the ring is open, so there is no redundant path for spanning tree to block."]);
    expect(grade({ kind: "stp", ring: ["A", "C", "D"] }).passed).toBe(true);
  });

  it("a switch is not a host on itself", () => {
    script("clear", "add switch S", "managed S on", "add computer P", "link P S");
    expect(grade({ kind: "vlan", switch: "S", host: "S", vlan: 1 }).why).toEqual(["S is the switch itself; the goal needs a device cabled to it."]);
    expect(grade({ kind: "vlan", switch: "S", host: "P", vlan: 1 }).passed).toBe(true);
    script("add switch T", "managed T on", "link T S", "portauth S Ethernet1 auto");
    state.links[0].dot1xAuthorized = true;
    expect(grade({ kind: "dot1x", switch: "S", host: "P" }).passed).toBe(true);
    expect(grade({ kind: "dot1x", switch: "S", host: "S" }).why).toEqual(["S is not cabled to S."]);
    expect(grade({ kind: "vlan", switch: "S", host: "T", vlan: 1 }).passed).toBe(true);       // another switch on an access port is
  });
});
