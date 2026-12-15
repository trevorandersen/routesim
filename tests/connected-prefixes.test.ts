// What a router is connected to RIGHT NOW is one fact, and three computations
// used to hold their own copy of it: the route table (which leaves out an
// interface whose cable is shut), RIP and OSPF (which each kept the shut
// interface's prefix in their "I am already on this network, never learn it"
// set). So when a router's own interface to a network was shut, the connected
// route went — and both protocols refused the backup path a neighbour offered
// (review D05). All three now ask liveConnected (routing.ts).
//
// The expectations below are stated independently of the code under test: the
// routes a network engineer would write down for this topology by hand.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { buildRoutingTable, runRipConvergence, routingLookup } from "../src/routing";
import { runOspfConvergence } from "../src/ospf";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
const configure = (router: string, protocol: "rip" | "ospf") => [
  `cli ${router} enable`, `cli ${router} configure terminal`, `cli ${router} router ${protocol}`,
  protocol === "rip" ? `cli ${router} network 0.0.0.0/0` : `cli ${router} network 0.0.0.0/0 area 0`,
  `cli ${router} end`,
].join("\n");
const converge = () => { runRipConvergence(); runOspfConvergence(); };
// The routes for one prefix as `show ip route` lists them: "C Ethernet2", "O via 10.0.0.2", …
const routes = (router: string, network: string) => { converge(); return buildRoutingTable(dev(router)).filter(e => e.network === network && !e.inactive).map(e => e.type === "C" ? `C ${e.interface}` : `${e.type} via ${e.nextHop} metric ${e.metric}`); };
const learnt = (router: string, protocol: "rip" | "ospf", network: string) => { converge(); return ((dev(router).config![protocol]?.learnedRoutes ?? []) as { network: string; nextHop: string }[]).filter(r => r.network === network).map(r => r.nextHop); };
const nextHop = (router: string, to: string) => { converge(); return routingLookup(dev(router), to)?.nextHopIp ?? null; };
const pings = (from: string, to: string): boolean => (exec(`run ping ${from} ${to}`).data as { success?: boolean } | undefined)?.success === true;

// R1 and R2 are joined directly (10.0.0.0/24) and both sit on the LAN behind
// switch S (192.168.1.0/24). A is behind R1; H is on the LAN and uses R2.
function redundant(protocols: ("rip" | "ospf")[]) {
  script(`
    add router R1 at 100 100
    add router R2 at 500 100
    add switch S at 300 300
    add computer A at -100 100
    add computer H at 300 500
    link R1 R2
    link R1 S
    link R2 S
    link A R1
    link H S
    interface R1 R2 ip 10.0.0.1/24
    interface R2 R1 ip 10.0.0.2/24
    interface R1 S ip 192.168.1.1/24
    interface R2 S ip 192.168.1.2/24
    interface R1 A ip 172.16.0.1/24
    ip A 172.16.0.10/24
    gateway A 172.16.0.1
    ip H 192.168.1.10/24
    gateway H 192.168.1.2
    ${protocols.flatMap(p => [configure("R1", p), configure("R2", p)]).join("\n")}
  `);
}
const LAN = "192.168.1.0/24";

describe("a shut interface leaves its network to the backup path (D05)", () => {
  it("before the shut: connected, and nothing learnt for a network the router is on", () => {
    redundant(["rip", "ospf"]);
    expect(routes("R1", LAN)).toEqual(["C Ethernet1"]);
    expect([learnt("R1", "rip", LAN), learnt("R1", "ospf", LAN)]).toEqual([[], []]);
    expect(pings("A", "192.168.1.10")).toBe(true);
  });

  it("OSPF: shut R1's LAN cable and R1 reaches the LAN through R2, cost 20", () => {
    redundant(["ospf"]);
    expect(exec("shut R1 S").ok).toBe(true);
    expect(routes("R1", LAN)).toEqual(["O via 10.0.0.2 metric 20"]);
    expect(nextHop("R1", "192.168.1.10")).toBe("10.0.0.2");
    expect(pings("A", "192.168.1.10")).toBe(true);           // A → R1 → R2 → S → H, and back by H's gateway R2
  });

  it("RIP: the same, metric 1", () => {
    redundant(["rip"]);
    exec("shut R1 S");
    expect(routes("R1", LAN)).toEqual(["R via 10.0.0.2 metric 1"]);
    expect(nextHop("R1", "192.168.1.10")).toBe("10.0.0.2");
    expect(pings("A", "192.168.1.10")).toBe(true);
  });

  it("both: each protocol learns the route and OSPF's is the one installed", () => {
    redundant(["rip", "ospf"]);
    exec("shut R1 S");
    expect([learnt("R1", "rip", LAN), learnt("R1", "ospf", LAN)]).toEqual([["10.0.0.2"], ["10.0.0.2"]]);
    expect(routes("R1", LAN)).toEqual(["O via 10.0.0.2 metric 20"]);
  });

  it("a shut is treated as an unplugged cable is: the same routes either way", () => {
    redundant(["rip", "ospf"]);
    exec("shut R1 S");
    const shut = { table: routes("R1", LAN), rip: learnt("R1", "rip", LAN), ospf: learnt("R1", "ospf", LAN) };
    exec("noshut R1 S");
    exec("unlink R1 S");
    expect({ table: routes("R1", LAN), rip: learnt("R1", "rip", LAN), ospf: learnt("R1", "ospf", LAN) }).toEqual(shut);
  });

  it("restoring the cable restores the connected route and withdraws what was learnt", () => {
    redundant(["rip", "ospf"]);
    exec("shut R1 S");
    converge();
    exec("noshut R1 S");
    expect(routes("R1", LAN)).toEqual(["C Ethernet1"]);
    expect([learnt("R1", "rip", LAN), learnt("R1", "ospf", LAN)]).toEqual([[], []]);
    expect(nextHop("R1", "192.168.1.10")).toBe("192.168.1.10");   // on-link again
  });

  it("a second live interface on the same network keeps it connected: nothing is learnt for it", () => {
    redundant(["rip", "ospf"]);
    script(`
      add switch S2 at 100 300
      link S2 S
      link R1 S2
      interface R1 S2 ip 192.168.1.3/24
    `);
    exec("shut R1 S");
    expect(routes("R1", LAN)).toEqual(["C Ethernet3"]);        // still on the LAN, by its other port
    expect([learnt("R1", "rip", LAN), learnt("R1", "ospf", LAN)]).toEqual([[], []]);
    expect(pings("A", "192.168.1.10")).toBe(true);
  });

  it("R2, whose own cable is up, is unaffected throughout", () => {
    redundant(["rip", "ospf"]);
    exec("shut R1 S");
    expect(routes("R2", LAN)).toEqual(["C Ethernet1"]);
    expect([learnt("R2", "rip", LAN), learnt("R2", "ospf", LAN)]).toEqual([[], []]);
  });
});
