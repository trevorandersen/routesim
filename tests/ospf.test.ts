/**
 * OSPF (src/ospf.ts): link-state routing — adjacencies, shortest paths by
 * cost, areas and the backbone, the originated default — and its front doors:
 * the FRR router shell, the routing table, the script export and JSON.
 */
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, undo } from "../src/state";
import { runSimulationHeadless } from "../src/engine";
import { buildRoutingTable } from "../src/routing";
import { runOspfConvergence, ospfNeighbours, ospfAdjacencyNotes, parseOspfArea, ospfAreaText, ospfInterfaceCost, ospfDatabase } from "../src/ospf";
import { routerInterfacesWithNames } from "../src/devices";
import { buildPingEvents } from "../src/simulation";
import { runConsoleScript, runConsoleCommand as exec, exportTopologyScript } from "../src/commands";
import { buildConfigPayload, parseConfig, applyConfig } from "../src/config";
import { normaliseOspfConfig } from "../src/normalise";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => {
  const rejected = runConsoleScript(text).filter(r => !r.ok);
  expect(rejected).toEqual([]);
};
const learned = (name: string) => {
  runOspfConvergence();
  return (dev(name).config!.ospf?.learnedRoutes || [])
    .map(r => `${r.network} via ${r.nextHop} cost ${r.cost} ${r.kind}`).sort();
};
// `router ospf` with network statements: "10.0.12.0/24@0" = that network in area 0.
const ospf = (router: string, ...networks: string[]) => [
  `cli ${router} enable`, `cli ${router} configure terminal`, `cli ${router} router ospf`,
  ...networks.map(n => { const [net, area] = n.split("@"); return `cli ${router} network ${net} area ${area ?? 0}`; }),
  `cli ${router} end`,
].join("\n");
const cli = (router: string, ...lines: string[]) => lines.map(l => exec(`cli ${router} ${l}`));
const out = (router: string, line: string) => (exec(`cli ${router} ${line}`).output || []).join("\n");
const ping = (from: string, to: string) => {
  const src = dev(from);
  return runSimulationHeadless(buildPingEvents(src, to) as any, src.id, to, "ping");
};

// A triangle: R1—R2, R2—R3 and a direct R1—R3 link, a LAN and a PC on R1 and R3.
function triangle() {
  script(`
    add router R1 at -300 0
    add router R2 at 0 -200
    add router R3 at 300 0
    add computer PC1 at -500 0
    add computer PC3 at 500 0
    link R1 R2
    link R2 R3
    link R1 R3
    link PC1 R1
    link PC3 R3
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R1 R3 ip 10.0.13.1/24
    interface R3 R1 ip 10.0.13.3/24
    interface R1 PC1 ip 192.168.1.1/24
    interface R3 PC3 ip 192.168.3.1/24
    ip PC1 192.168.1.10/24
    ip PC3 192.168.3.10/24
    gateway PC1 192.168.1.1
    gateway PC3 192.168.3.1
    ${ospf("R1", "10.0.12.0/24", "10.0.13.0/24", "192.168.1.0/24")}
    ${ospf("R2", "10.0.12.0/24", "10.0.23.0/24")}
    ${ospf("R3", "10.0.23.0/24", "10.0.13.0/24", "192.168.3.0/24")}
  `);
}

// A chain R1—R2—R3—R4 with a LAN at each end; `areas` gives the area of each
// of the three inter-router links and the two LANs.
function chain(areas: { lan1: number; l12: number; l23: number; l34: number; lan4: number }) {
  script(`
    add router R1 at -450 0
    add router R2 at -150 0
    add router R3 at 150 0
    add router R4 at 450 0
    add computer PC1 at -650 0
    add computer PC4 at 650 0
    link R1 R2
    link R2 R3
    link R3 R4
    link PC1 R1
    link PC4 R4
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R3 R4 ip 10.0.34.3/24
    interface R4 R3 ip 10.0.34.4/24
    interface R1 PC1 ip 192.168.1.1/24
    interface R4 PC4 ip 192.168.4.1/24
    ip PC1 192.168.1.10/24
    ip PC4 192.168.4.10/24
    gateway PC1 192.168.1.1
    gateway PC4 192.168.4.1
    ${ospf("R1", `192.168.1.0/24@${areas.lan1}`, `10.0.12.0/24@${areas.l12}`)}
    ${ospf("R2", `10.0.12.0/24@${areas.l12}`, `10.0.23.0/24@${areas.l23}`)}
    ${ospf("R3", `10.0.23.0/24@${areas.l23}`, `10.0.34.0/24@${areas.l34}`)}
    ${ospf("R4", `10.0.34.0/24@${areas.l34}`, `192.168.4.0/24@${areas.lan4}`)}
  `);
}

describe("OSPF helpers", () => {
  it("parses an area as a number or dotted, and prints it dotted", () => {
    expect(parseOspfArea("0")).toBe(0);
    expect(parseOspfArea("51")).toBe(51);
    expect(parseOspfArea("0.0.0.1")).toBe(1);
    expect(parseOspfArea("backbone")).toBeNull();
    expect(parseOspfArea("-1")).toBeNull();
    expect(ospfAreaText(0)).toBe("0.0.0.0");
    expect(ospfAreaText(1)).toBe("0.0.0.1");
  });

  it("normalises a configuration: masked networks, bad entries dropped, learned routes never read", () => {
    const c = normaliseOspfConfig({
      enabled: true, routerId: "1.1.1.1",
      networks: [{ network: "10.0.12.7/24", area: 0 }, { network: "garbage", area: 0 }, { network: "10.1.0.0/16", area: "x" }, null],
      passiveInterfaces: ["Ethernet1"], learnedRoutes: [{ network: "9.9.9.0/24", nextHop: "1.2.3.4", cost: 1, metric: 1, kind: "intra" }],
    });
    expect(c).toEqual({ enabled: true, routerId: "1.1.1.1", networks: [{ network: "10.0.12.0/24", area: 0 }], passiveInterfaces: ["Ethernet1"], learnedRoutes: [] });
    expect(normaliseOspfConfig(null).enabled).toBe(false);
    expect(normaliseOspfConfig({ enabled: true, routerId: "nope" }).routerId).toBeUndefined();
  });
});

describe("OSPF chooses the lowest-cost path", () => {
  it("with equal costs everywhere, the direct link wins", () => {
    triangle();
    expect(learned("R1")).toEqual([
      "10.0.23.0/24 via 10.0.12.2 cost 20 intra",
      "192.168.3.0/24 via 10.0.13.3 cost 20 intra",
    ]);
    const r = buildRoutingTable(dev("R1")).find(e => e.network === "192.168.3.0/24")!;
    expect(r.type).toBe("O");
    expect(r.metric).toBe(20);
    expect(ping("PC1", "192.168.3.10").success).toBe(true);
  });

  it("a slow direct link loses to a faster two-hop path (which hop count cannot express)", () => {
    triangle();
    script(`
      linkset R1 R3 bandwidth 2
      linkset R1 R2 bandwidth 100
      linkset R2 R3 bandwidth 100
    `);
    // direct: 50 (100/2) + 10 LAN = 60; via R2: 1 + 1 + 10 = 12.
    expect(learned("R1")).toContain("192.168.3.0/24 via 10.0.12.2 cost 12 intra");
    const iface = routerInterfacesWithNames(dev("R1"), true).find(i => i.peer?.name === "R3")!;
    expect(ospfInterfaceCost(iface)).toBe(50);
  });

  it("ip ospf cost overrides the bandwidth-derived cost, one direction at a time", () => {
    triangle();
    cli("R1", "enable", "configure terminal", "interface Serial2", "ip ospf cost 500", "end");
    expect(learned("R1")).toContain("192.168.3.0/24 via 10.0.12.2 cost 30 intra");
    // R3's own cost toward R1 is unchanged: the return path still goes direct.
    expect(learned("R3")).toContain("192.168.1.0/24 via 10.0.13.1 cost 20 intra");
    expect(ping("PC1", "192.168.3.10").success).toBe(true);
    expect(out("R1", "show running-config")).toContain(" ip ospf cost 500");
    cli("R1", "configure terminal", "interface Serial2", "no ip ospf cost", "end");
    expect(learned("R1")).toContain("192.168.3.0/24 via 10.0.13.3 cost 20 intra");
  });

  it("reroutes when the best link is shut, and loses the route when the last path goes", () => {
    triangle();
    script("shut R1 R3");
    expect(learned("R1")).toContain("192.168.3.0/24 via 10.0.12.2 cost 30 intra");
    expect(ping("PC1", "192.168.3.10").success).toBe(true);
    script("shut R1 R2");
    expect(learned("R1")).toEqual([]);
    expect(ping("PC1", "192.168.3.10").success).toBe(false);
  });

  it("learned routes are derived: recomputed, not serialised, and not kept by a router that stops running OSPF", () => {
    triangle();
    runOspfConvergence();
    expect(dev("R1").config!.ospf!.learnedRoutes.length).toBe(2);
    const payload = JSON.stringify(buildConfigPayload());
    expect(payload).not.toContain("learnedRoutes");
    expect(payload).toContain('"area":0');
    script("power R1 off");
    runOspfConvergence();
    expect(dev("R1").config!.ospf!.learnedRoutes).toEqual([]);
    expect(learned("R3")).toEqual(["10.0.12.0/24 via 10.0.23.2 cost 20 intra"]);
  });
});

describe("OSPF adjacencies", () => {
  it("a network statement enables OSPF on the interfaces it covers — both ends are needed", () => {
    triangle();
    cli("R2", "enable", "configure terminal", "router ospf", "no network 10.0.12.0/24 area 0", "end");
    expect(ospfNeighbours(dev("R1")).map(n => n.name)).toEqual(["R3"]);
    expect(ospfAdjacencyNotes(dev("R1"))).toEqual([
      "No adjacency with R2 on Serial1: no network statement on R2 covers its Serial1 (10.0.12.2).",
    ]);
  });

  it("an area mismatch forms no adjacency, and the neighbour table says so", () => {
    triangle();
    cli("R2", "enable", "configure terminal", "router ospf", "network 10.0.12.0/24 area 1", "end");
    expect(ospfNeighbours(dev("R1")).map(n => n.name)).toEqual(["R3"]);
    const shown = out("R1", "show ip ospf neighbor");
    expect(shown).toContain("% No adjacency with R2 on Serial1: area mismatch (area 0 here, area 1 on R2).");
  });

  it("a subnet mismatch and a router not running OSPF are named too", () => {
    triangle();
    script("interface R2 R1 ip 10.0.99.2/24");
    cli("R2", "enable", "configure terminal", "router ospf", "network 10.0.99.0/24 area 0", "end");
    expect(ospfAdjacencyNotes(dev("R1"))).toContain("No adjacency with R2 on Serial1: subnet mismatch (10.0.12.0/24 here, 10.0.99.0/24 on R2).");
    cli("R3", "enable", "configure terminal", "no router ospf", "end");
    expect(ospfAdjacencyNotes(dev("R1"))).toContain("No adjacency with R3 on Serial2: R3 is not running OSPF.");
  });

  it("a passive interface forms no neighbour but its network is still advertised", () => {
    triangle();
    cli("R3", "enable", "configure terminal", "router ospf", "passive-interface Serial2", "end");
    expect(ospfNeighbours(dev("R1")).map(n => n.name)).toEqual(["R2"]);
    // 10.0.13.0/24 is R1's own; R2 still hears of it from both ends.
    expect(learned("R2")).toContain("10.0.13.0/24 via 10.0.12.1 cost 20 intra");
    expect(learned("R1")).toContain("192.168.3.0/24 via 10.0.12.2 cost 30 intra");
  });

  it("duplicate router ids form no adjacency", () => {
    triangle();
    cli("R1", "enable", "configure terminal", "router ospf", "ospf router-id 9.9.9.9", "end");
    cli("R2", "enable", "configure terminal", "router ospf", "ospf router-id 9.9.9.9", "end");
    expect(ospfNeighbours(dev("R1")).map(n => n.name)).toEqual(["R3"]);
    expect(ospfAdjacencyNotes(dev("R1"))).toContain("No adjacency with R2 on Serial1: duplicate router id 9.9.9.9.");
  });

  it("routers on one switched segment are all neighbours; the highest router id is the DR", () => {
    script(`
      add switch CORE at 0 0
      add router R1 at -300 0
      add router R2 at 300 0
      add router R3 at 0 300
      add router R4 at 0 -300
      link R1 CORE
      link R2 CORE
      link R3 CORE
      link R4 CORE
      interface R1 CORE ip 10.0.0.1/24
      interface R2 CORE ip 10.0.0.2/24
      interface R3 CORE ip 10.0.0.3/24
      interface R4 CORE ip 10.0.0.4/24
      ${ospf("R1", "10.0.0.0/24")}
      ${ospf("R2", "10.0.0.0/24")}
      ${ospf("R3", "10.0.0.0/24")}
      ${ospf("R4", "10.0.0.0/24")}
    `);
    const rows = ospfNeighbours(dev("R1"));
    expect(rows.map(r => `${r.name} ${r.state}`).sort()).toEqual(["R2 2-Way/DROther", "R3 Full/Backup", "R4 Full/DR"]);
    expect(ospfNeighbours(dev("R4")).every(r => r.state.startsWith("Full/"))).toBe(true);
  });
});

describe("OSPF areas", () => {
  it("one area: every router learns every network as intra-area", () => {
    chain({ lan1: 0, l12: 0, l23: 0, l34: 0, lan4: 0 });
    expect(learned("R1")).toEqual([
      "10.0.23.0/24 via 10.0.12.2 cost 20 intra",
      "10.0.34.0/24 via 10.0.12.2 cost 30 intra",
      "192.168.4.0/24 via 10.0.12.2 cost 40 intra",
    ]);
    expect(ping("PC1", "192.168.4.10").success).toBe(true);
  });

  it("two areas joined by an ABR on the backbone: the far area's networks arrive as inter-area", () => {
    // Area 1: LAN1, R1—R2.  Area 0: R2—R3, R3—R4, LAN4.  R2 is the ABR.
    chain({ lan1: 1, l12: 1, l23: 0, l34: 0, lan4: 0 });
    expect(learned("R1")).toEqual([
      "10.0.23.0/24 via 10.0.12.2 cost 20 inter",
      "10.0.34.0/24 via 10.0.12.2 cost 30 inter",
      "192.168.4.0/24 via 10.0.12.2 cost 40 inter",
    ]);
    expect(learned("R4")).toEqual([
      "10.0.12.0/24 via 10.0.34.3 cost 30 inter",
      "10.0.23.0/24 via 10.0.34.3 cost 20 intra",
      "192.168.1.0/24 via 10.0.34.3 cost 40 inter",
    ]);
    expect(out("R1", "show ip route")).toContain("O IA>* 192.168.4.0/24 [110/40] via 10.0.12.2, Serial1");
    expect(out("R2", "show ip ospf")).toContain("This router is an ABR");
    expect(ping("PC1", "192.168.4.10").success).toBe(true);
  });

  it("three areas through the backbone: area 1 reaches area 2 across area 0", () => {
    chain({ lan1: 1, l12: 1, l23: 0, l34: 2, lan4: 2 });
    expect(learned("R1")).toContain("192.168.4.0/24 via 10.0.12.2 cost 40 inter");
    expect(learned("R4")).toContain("192.168.1.0/24 via 10.0.34.3 cost 40 inter");
    expect(ping("PC1", "192.168.4.10").success).toBe(true);
  });

  it("two non-backbone areas with no area 0 between them exchange nothing", () => {
    // Area 1 | area 2 meet at R2, but there is no backbone: R2 is not an ABR.
    chain({ lan1: 1, l12: 1, l23: 2, l34: 2, lan4: 2 });
    expect(learned("R1")).toEqual([]);
    expect(learned("R4")).toEqual(["10.0.23.0/24 via 10.0.34.3 cost 20 intra"]);
    expect(ping("PC1", "192.168.4.10").success).toBe(false);
  });
});

// Review D06. A — L — M — R — B, with M also on a backbone LAN (switch S). L's
// side is area 1, R's side is area 2, and M is the ONLY border router: it sits
// in areas 0, 1 and 2. Every link costs 10, so the routes below are worked out
// by hand from the picture, not read back from the code:
//
//   from L:  10.0.2.0/24  = L→M (10) + M's interface on it (10)            = 20
//            192.168.2.0/24 = L→M (10) + M→R (10) + R's interface on it (10) = 30
//            10.0.0.0/24  = L→M (10) + M's backbone interface (10)          = 20
//   and the mirror image from R.
//
// A border router summarises into each area everything it reaches by another
// area — the backbone AND its other non-backbone areas (RFC 2328 §12.4.3: a
// summary for each intra-area route of the router's other areas). The summaries
// out of the backbone were built from area 0 and from OTHER border routers
// only, so M's own area 2 never reached area 1, and A could not ping B.
describe("one border router joins its two non-backbone areas (D06)", () => {
  function hub(farArea = 2) {
    script(`
      add computer A at -600 0
      add router L at -400 0
      add router M at 0 0
      add router R at 400 0
      add computer B at 600 0
      add switch S at 0 200
      link A L
      link L M
      link M R
      link R B
      link M S
      interface L A ip 192.168.1.1/24
      interface L M ip 10.0.1.1/24
      interface M L ip 10.0.1.2/24
      interface M R ip 10.0.2.2/24
      interface R M ip 10.0.2.3/24
      interface R B ip 192.168.2.1/24
      interface M S ip 10.0.0.1/24
      ip A 192.168.1.2/24
      gateway A 192.168.1.1
      ip B 192.168.2.2/24
      gateway B 192.168.2.1
    `);
    script(ospf("L", "192.168.1.0/24@1", "10.0.1.0/24@1"));
    script(ospf("M", "10.0.1.0/24@1", `10.0.2.0/24@${farArea}`, "10.0.0.0/24@0"));
    script(ospf("R", `10.0.2.0/24@${farArea}`, `192.168.2.0/24@${farArea}`));
  }
  const summariesFrom = (router: string) => {
    const db = ospfDatabase();
    return (db.originated.get(dev(router).id) ?? []).filter(l => l.kind === "summary")
      .map(l => `area ${l.area}: ${l.id} cost ${(l as { metric: number }).metric}`).sort();
  };

  it("each side learns the other's networks as inter-area routes through the border router", () => {
    hub();
    expect(learned("L")).toEqual([
      "10.0.0.0/24 via 10.0.1.2 cost 20 inter",
      "10.0.2.0/24 via 10.0.1.2 cost 20 inter",
      "192.168.2.0/24 via 10.0.1.2 cost 30 inter",
    ]);
    expect(learned("R")).toEqual([
      "10.0.0.0/24 via 10.0.2.2 cost 20 inter",
      "10.0.1.0/24 via 10.0.2.2 cost 20 inter",
      "192.168.1.0/24 via 10.0.2.2 cost 30 inter",
    ]);
    // The border router itself reaches both by intra-area routes, as before.
    expect(learned("M")).toEqual([
      "192.168.1.0/24 via 10.0.1.1 cost 20 intra",
      "192.168.2.0/24 via 10.0.2.3 cost 20 intra",
    ]);
  });

  it("the border router's summaries carry each area's networks into the other two, and never an area's own back into it", () => {
    hub();
    expect(summariesFrom("M")).toEqual([
      "area 0: 10.0.1.0/24 cost 10", "area 0: 10.0.2.0/24 cost 10", "area 0: 192.168.1.0/24 cost 20", "area 0: 192.168.2.0/24 cost 20",
      "area 1: 10.0.0.0/24 cost 10", "area 1: 10.0.2.0/24 cost 10", "area 1: 192.168.2.0/24 cost 20",
      "area 2: 10.0.0.0/24 cost 10", "area 2: 10.0.1.0/24 cost 10", "area 2: 192.168.1.0/24 cost 20",
    ]);
    expect([summariesFrom("L"), summariesFrom("R")]).toEqual([[], []]);   // neither is a border router
  });

  it("A and B ping each other", () => {
    hub();
    expect(ping("A", "192.168.2.2").success).toBe(true);
    expect(ping("B", "192.168.1.2").success).toBe(true);
    expect(out("L", "show ip route")).toContain("O IA>* 192.168.2.0/24 [110/30] via 10.0.1.2, Serial1");
  });

  it("control: with the far side in area 0 the same routes are there (the reviewer's working variant)", () => {
    hub(0);
    expect(learned("L")).toContain("192.168.2.0/24 via 10.0.1.2 cost 30 inter");
    expect(ping("A", "192.168.2.2").success).toBe(true);
  });

  it("control: without M's backbone interface there is no border router, and the areas exchange nothing", () => {
    hub();
    exec("unlink M S");
    expect(learned("L")).toEqual([]);
    expect(summariesFrom("M")).toEqual([]);
    expect(ping("A", "192.168.2.2").success).toBe(false);
  });
});

describe("OSPF and the routing table", () => {
  it("OSPF beats RIP for the same prefix; a static beats both", () => {
    triangle();
    for (const [r, nets] of [["R1", ["10.0.12.0/24", "10.0.13.0/24", "192.168.1.0/24"]], ["R2", ["10.0.12.0/24", "10.0.23.0/24"]], ["R3", ["10.0.23.0/24", "10.0.13.0/24", "192.168.3.0/24"]]] as const) {
      cli(r, "enable", "configure terminal", "router rip", ...nets.map(n => `network ${n}`), "end");
    }
    out("R1", "show ip route");   // converges both
    const viaOspf = buildRoutingTable(dev("R1")).filter(e => e.network === "192.168.3.0/24");
    expect(viaOspf.map(e => e.type)).toEqual(["O"]);
    script("route R1 192.168.3.0/24 10.0.12.2");
    expect(buildRoutingTable(dev("R1")).filter(e => e.network === "192.168.3.0/24").map(e => e.type)).toEqual(["S"]);
  });

  it("the internet edge originates a default the others learn as external; the edge itself learns none", () => {
    triangle();
    script(`
      add internet NET at 0 300
      link R2 NET
      interface R2 NET ip 203.0.113.2/30
    `);
    expect(learned("R1")).toContain("0.0.0.0/0 via 10.0.12.2 cost 10 external");
    expect(learned("R2").some(r => r.startsWith("0.0.0.0/0"))).toBe(false);
    expect(out("R1", "show ip route")).toContain("O E2>* 0.0.0.0/0 [110/10] via 10.0.12.2, Serial1");
  });
});

describe("OSPF in the router shell", () => {
  it("router ospf enters config-router; the commands validate and report no-ops without an undo point", () => {
    triangle();
    cli("R1", "enable", "configure terminal", "router ospf");
    expect(state.terminalSessions.find(s => s.deviceId === dev("R1").id)?.mode ?? state.terminal.mode).toBe("ospf");
    expect(out("R1", "network 10.0.12.0/24")).toContain("% Usage: network A.B.C.D/M area <id>");
    expect(out("R1", "network 10.0.12.0 area 0")).toContain("% Usage");
    expect(out("R1", "network 10.0.12.0/24 area zero")).toContain("% Usage");
    const before = state.undoStack.length;
    expect(out("R1", "network 10.0.12.0/24 area 0")).toContain("already in area 0");
    expect(out("R1", "passive-interface Nope9")).toContain("% Unknown interface");
    expect(out("R1", "ospf router-id 300.1.1.1")).toContain("% Usage: ospf router-id");
    expect(out("R1", "no network 10.9.9.0/24 area 0")).toContain("is not an OSPF network");
    expect(state.undoStack.length).toBe(before);
    expect(out("R1", "network 10.0.12.0/24 area 0.0.0.5")).toContain("Moved network 10.0.12.0/24 from area 0 to area 5");
    expect(state.undoStack.length).toBe(before + 1);
    undo();
    expect(dev("R1").config!.ospf!.networks.find(n => n.network === "10.0.12.0/24")!.area).toBe(0);
  });

  it("OSPF commands outside their mode say which mode they need", () => {
    triangle();
    cli("R1", "enable");
    expect(out("R1", "router ospf")).toContain("% Configuration mode required.");
    cli("R1", "configure terminal");
    expect(out("R1", "network 10.0.12.0/24 area 0")).toContain("% Enter router ospf mode first.");
    expect(out("R1", "ip ospf cost 5")).toContain("% Interface mode required.");
    cli("R1", "interface Serial1");
    expect(out("R1", "ip ospf cost 0")).toContain("% Usage: ip ospf cost <1-65535>");
  });

  it("the show commands: process, neighbours, routes, running-config", () => {
    triangle();
    cli("R1", "enable");
    const proc = out("R1", "show ip ospf");
    expect(proc).toContain("Router ID: 192.168.1.1");
    expect(proc).toContain("Area ID: 0.0.0.0 (Backbone)");
    expect(proc).toContain("Learned routes: 2");
    const nbrs = out("R1", "show ip ospf neighbor");
    expect(nbrs).toContain("Neighbor ID");
    expect(nbrs).toContain("10.0.12.2");
    expect(nbrs).toContain("Full/");
    expect(out("R1", "show ip route ospf")).toContain("O>* 192.168.3.0/24 [110/20] via 10.0.13.3, Serial2");
    const running = out("R1", "show running-config");
    expect(running).toContain("router ospf\n network 10.0.12.0/24 area 0");
    expect(out("R2", "show ip ospf")).toContain("Router ID: 10.0.23.2");
    cli("R3", "enable", "configure terminal", "no router ospf", "end");
    expect(out("R3", "show ip ospf")).toContain("OSPF is not enabled on this router.");
    expect(out("R3", "show ip ospf neighbor")).toContain("OSPF is not enabled on this router.");
  });

  it("abbreviations expand (sh ip os nei, net … area …)", () => {
    triangle();
    cli("R1", "en");
    expect(out("R1", "sh ip os nei")).toContain("Neighbor ID");
  });

  it("an undo that removes OSPF from under config-router drops the session back to config", () => {
    script("add router R1 at 0 0");
    cli("R1", "enable", "configure terminal", "router ospf");
    undo();
    expect(out("R1", "network 10.0.0.0/24 area 0")).toContain("% Enter router ospf mode first.");
  });
});

describe("OSPF round-trips", () => {
  it("the script export replays to the same OSPF configuration and routes", () => {
    chain({ lan1: 1, l12: 1, l23: 0, l34: 0, lan4: 0 });
    cli("R2", "enable", "configure terminal", "router ospf", "ospf router-id 2.2.2.2", "passive-interface Serial2", "exit", "interface Serial1", "ip ospf cost 7", "end");
    const before = ["R1", "R2", "R3", "R4"].map(learned);
    const exported = exportTopologyScript();
    expect(exported).toContain("cli R2 ospf router-id 2.2.2.2");
    expect(exported).toContain("cli R2 network 10.0.12.0/24 area 1");
    expect(exported).toContain("cli R2 ip ospf cost 7");
    resetState();
    script(exported);
    expect(["R1", "R2", "R3", "R4"].map(learned)).toEqual(before);
    expect(dev("R2").config!.ospf!.passiveInterfaces).toEqual(["Serial2"]);
  });

  it("JSON keeps the configuration and the interface cost", () => {
    triangle();
    cli("R1", "enable", "configure terminal", "interface Serial2", "ip ospf cost 500", "end");
    const before = learned("R1");
    const json = JSON.stringify(buildConfigPayload());
    resetState();
    applyConfig(parseConfig(json));
    expect(learned("R1")).toEqual(before);
    expect(before).toContain("192.168.3.0/24 via 10.0.12.2 cost 30 intra");
  });
});
