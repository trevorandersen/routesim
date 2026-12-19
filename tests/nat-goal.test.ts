// A `nat` goal: the graded connection was TRANSLATED by the named router
// (release review V3). The NAT exercise asked only that PC-A reach the server
// and that the server keep no route back — so cabling PC-A straight onto the
// server's network, without R1, completed it. The engine now reports the
// translations a run made (SimResult.nat: who translated which inside address
// onto which outside one, and who restored the replies), and the goal needs
// both halves, by that router, in THIS run: a translation left in the router's
// table by an earlier run, or a NAT-configured router the traffic does not
// cross, earns nothing.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { checkScenario, isValidScenarioCheck, type Scenario } from "../src/scenarios";
import { buildPingEvents, buildConnectEvents } from "../src/simulation";
import { runSimulationHeadless } from "../src/engine";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => { resetState(); exec("scenario load nat-gateway"); });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (...lines: string[]) => expect(runConsoleScript(lines.join("\n")).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const grade = (check: object) =>
  checkScenario({ id: "x", name: "X", objective: "", topology: { version: 1, devices: [], links: [] }, checks: [{ label: "l", ...check }] } as unknown as Scenario).checks[0];
const NAT = ["cli R1 enable", "cli R1 configure terminal", "cli R1 interface Ethernet1", "cli R1 ip nat inside", "cli R1 exit", "cli R1 interface Ethernet2", "cli R1 ip nat outside", "cli R1 end"];
const GOAL = { kind: "nat", from: "PC-A", to: "ISP-SRV", port: 80, router: "R1" };
const LABEL = "R1 translates PC-A's connection to the web server onto its public address";
const unmet = () => exec("scenario check").output!.filter(l => l.startsWith("✗")).map(l => l.slice(2));
// R1 keeps its cables and its NAT; PC-A is moved onto the server's network through a switch.
const BESIDE = ["add switch SW", "unlink R1 ISP-SRV", "link R1 SW", "link ISP-SRV SW", "unlink PC-A R1", "link PC-A SW", "ip PC-A 203.0.113.9/24"];

describe("the engine reports the translations a run made", () => {
  const connect = () => runSimulationHeadless(buildConnectEvents(dev("PC-A"), "203.0.113.10", 80) as never, dev("PC-A").id, "203.0.113.10", "tcp", 80);
  const ping = () => runSimulationHeadless(buildPingEvents(dev("PC-A"), "203.0.113.10") as never, dev("PC-A").id, "203.0.113.10", "ping");

  it("none without NAT", () => {
    expect(ping().nat).toEqual([]);
  });

  it("the outbound translation and the restored reply, by router, with the addresses", () => {
    script(...NAT);
    const r1 = dev("R1").id;
    const out = { routerId: r1, kind: "translated", insideIp: "192.168.1.10", outsideIp: "203.0.113.2", destIp: "203.0.113.10" };
    const back = { ...out, kind: "restored" };
    expect(ping()).toMatchObject({ success: true, nat: [{ ...out, protocol: "icmp" }, { ...back, protocol: "icmp" }] });
    const tcp = connect();
    expect(tcp.success).toBe(true);
    expect(tcp.nat![0]).toEqual({ ...out, protocol: "tcp" });
    expect(tcp.nat!.some(e => e.kind === "restored" && e.protocol === "tcp")).toBe(true);
  });

  it("each run reports only its own: after a translated run, one that does not cross the router reports nothing", () => {
    script(...NAT);
    expect(connect().nat!.map(e => e.kind)).toEqual(["translated", "restored", "translated"]);   // SYN out, SYN-ACK back, ACK out
    expect(dev("R1").config.natTranslations!.length).toBe(1);               // left in R1's table by that run
    script(...BESIDE);
    expect(dev("R1").config.natTranslations!.length).toBe(1);               // and still there when the next begins
    expect(connect()).toMatchObject({ success: true, nat: [] });
  });
});

describe("a `nat` goal", () => {
  it("unmet while nothing translates: the flow fails, and the reason is the flow's", () => {
    const g = grade(GOAL);
    expect(g.passed).toBe(false);
    expect(g.why).toEqual(["ISP-SRV: Cannot answer 192.168.1.10 — no route (no default gateway)"]);
  });

  it("met when R1 translates the connection out and restores it back", () => {
    script(...NAT);
    expect(grade(GOAL).passed).toBe(true);
    expect(grade({ ...GOAL, port: undefined }).passed).toBe(true);        // no port: a ping
  });

  it("the reviewer's case — PC-A cabled straight to the server, R1 unlinked — reaches it untranslated", () => {
    script("unlink PC-A R1", "unlink R1 ISP-SRV", "link PC-A ISP-SRV", "ip PC-A 203.0.113.9/24");
    expect(grade(GOAL).why).toEqual(["PC-A reached ISP-SRV, but not through R1's NAT: R1 translated nothing in this connection. The goal needs R1 to rewrite PC-A's source address to its own outside address."]);
  });

  it("a connected, NAT-configured R1 the traffic does not cross earns nothing — nor does its old table entry", () => {
    script(...NAT, "run connect PC-A 203.0.113.10 80", ...BESIDE);
    expect(dev("R1").config.natTranslations!.length).toBeGreaterThan(0);
    expect(grade(GOAL).passed).toBe(false);
  });

  it("the translation must be by the router named", () => {
    script(...NAT, "add router R9");
    expect(grade({ ...GOAL, router: "R9" }).why).toEqual(["PC-A reached ISP-SRV, but not through R9's NAT: R9 translated nothing in this connection. The goal needs R9 to rewrite PC-A's source address to its own outside address."]);
    expect(grade({ ...GOAL, router: "R7" }).why).toEqual(["There is no device called R7."]);
    expect(grade({ ...GOAL, router: "PC-A" }).why).toEqual(["PC-A is not a router, so it translates nothing."]);
  });

  it("it is about the named destination too: PC-A answering for the server's address is not it", () => {
    script(...NAT, "power ISP-SRV off", "ip PC-A 203.0.113.10/24");
    expect(grade(GOAL).why).toEqual(["PC-A answered itself: it holds ISP-SRV's address (203.0.113.10), so nothing was sent to ISP-SRV. The goal is about ISP-SRV."]);
  });

  it("grading leaves no translation behind", () => {
    script(...NAT);
    grade(GOAL);
    expect(dev("R1").config.natTranslations ?? []).toEqual([]);
  });

  it("import: a source, a destination, a router and an optional port", () => {
    const valid = (c: object) => isValidScenarioCheck({ kind: "nat", label: "l", ...c });
    expect([valid({ from: "A", to: "B", router: "R" }), valid({ from: "A", to: "B", router: "R", port: 80 })]).toEqual([true, true]);
    for (const bad of [{ from: "A", to: "B" }, { from: "A", router: "R" }, { to: "B", router: "R" }, { from: "A", to: "B", router: "R", port: 0 }, { from: "A", to: "B", router: "R", port: "80" }]) {
      expect([JSON.stringify(bad), valid(bad)]).toEqual([JSON.stringify(bad), false]);
    }
  });
});

describe("nat-gateway needs R1's translation (V3)", () => {
  it("as loaded, and with the reference solution", () => {
    expect(unmet()).toEqual(["PC-A can ping the ISP server", "PC-A can reach the web server (80)", LABEL]);
    script(...NAT);
    expect(unmet()).toEqual([]);
  });
  it("without R1: PC-A cabled straight to the server", () => {
    script("unlink PC-A R1", "unlink R1 ISP-SRV", "link PC-A ISP-SRV", "ip PC-A 203.0.113.9/24");
    expect(unmet()).toEqual([LABEL]);
  });
  it("the partial solution plus the shortcut: R1 configured and cabled, PC-A beside the server", () => {
    script(...NAT, ...BESIDE);
    expect(unmet()).toEqual([LABEL]);
  });
});
