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
