// A goal that names a DEVICE is about that device (release review V1). The
// grader reduced the name to the device's current address, so anything that
// answered for the address met the goal: give the client the server's address
// and it answers itself in zero steps — with the server powered off. The engine
// now says WHO answered a run (SimResult.responderId) and a goal that names a
// device compares. A goal that names an address, or a DNS name, is about the
// address, as before; and a device that pings itself by name still succeeds.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { checkScenario, type Scenario } from "../src/scenarios";
import { buildPingEvents, buildConnectEvents, buildHttpEvents } from "../src/simulation";
import { runSimulationHeadless } from "../src/engine";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (...lines: string[]) => expect(runConsoleScript(lines.join("\n")).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const grade = (...checks: object[]) =>
  checkScenario({ id: "x", name: "X", objective: "", topology: { version: 1, devices: [], links: [] }, checks: checks.map(c => ({ label: "l", ...c })) } as unknown as Scenario).checks;
const one = (check: object) => grade(check)[0];
const LAB = ["add switch S", "add server A", "add server B", "add server C", "link A S", "link B S", "link C S", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24", "ip C 10.0.0.3/24", "web B on"];

describe("the engine says who answered", () => {
  beforeEach(() => script(...LAB));
  const ping = (from: string, to: string) => runSimulationHeadless(buildPingEvents(dev(from), to) as never, dev(from).id, to, "ping");

  it("the device that sent the reply; the source itself for its own address; nobody when nothing came back", () => {
    expect(ping("A", "10.0.0.2")).toMatchObject({ success: true, responderId: dev("B").id });
    expect(ping("A", "10.0.0.1")).toMatchObject({ success: true, responderId: dev("A").id, steps: 0 });
    script("power B off");
    expect(ping("A", "10.0.0.2")).toMatchObject({ success: false, responderId: null });
  });

  it("a TCP connect and an HTTP GET name the device that accepted and served", () => {
    const a = dev("A");
    expect(runSimulationHeadless(buildConnectEvents(a, "10.0.0.2", 80) as never, a.id, "10.0.0.2", "tcp", 80)).toMatchObject({ success: true, responderId: dev("B").id });
    expect(runSimulationHeadless(buildHttpEvents(a, "10.0.0.2", 80, "/") as never, a.id, "10.0.0.2", "http", 80)).toMatchObject({ success: true, responderId: dev("B").id });
    expect(runSimulationHeadless(buildConnectEvents(a, "10.0.0.2", 81) as never, a.id, "10.0.0.2", "tcp", 81).responderId).toBe(dev("B").id);   // any port: B has no list
  });

  it("a router that answers for its own interface is the responder", () => {
    resetState();
    exec("scenario load static-routes");
    const a = dev("PC-A");
    expect(runSimulationHeadless(buildPingEvents(a, "192.168.1.1") as never, a.id, "192.168.1.1", "ping")).toMatchObject({ success: true, responderId: dev("R1").id });
  });
});

describe("a goal that names a device is met only by that device", () => {
  beforeEach(() => script(...LAB));
  const goals = [{ kind: "ping", from: "A", to: "B" }, { kind: "tcp", from: "A", to: "B", port: 80 }, { kind: "http", from: "A", to: "B" }];

  it("met while B itself answers", () => {
    expect(grade(...goals).map(c => c.passed)).toEqual([true, true, true]);
  });

  it("the source given B's address answers itself: not B, and the reason says so", () => {
    script("power B off", "ip A 10.0.0.2/24", "web A on");
    expect(exec("run ping A 10.0.0.2").output![0]).toBe("ping 10.0.0.2: reachable (ttl=64) — 0 steps");      // true of the address
    for (const check of grade(...goals)) {
      expect(check.passed).toBe(false);
      expect(check.why).toEqual(["A answered itself: it holds B's address (10.0.0.2), so nothing was sent to B. The goal is about B."]);
    }
  });

  it("a third device holding B's address answers: not B either", () => {
    script("power B off", "ip C 10.0.0.2/24", "web C on");
    expect(exec("run ping A 10.0.0.2").ok).toBe(true);
    for (const check of grade(...goals)) {
      expect(check.passed).toBe(false);
      expect(check.why).toEqual(["C answered for 10.0.0.2, not B: the goal is about B."]);
    }
  });

  it("a device that pings itself by name is that device", () => {
    expect(one({ kind: "ping", from: "A", to: "A" }).passed).toBe(true);
    expect(one({ kind: "tcp", from: "B", to: "B", port: 80 }).passed).toBe(true);
    expect(one({ kind: "http", from: "B", to: "B" }).passed).toBe(true);
  });

  it("a goal that names an ADDRESS is about the address: whoever holds it", () => {
    script("power B off", "ip C 10.0.0.2/24");
    expect(one({ kind: "ping", from: "A", to: "10.0.0.2" }).passed).toBe(true);
    script("ip A 10.0.0.9/24", "ip A 10.0.0.2/24");
    expect(one({ kind: "ping", from: "A", to: "10.0.0.2" }).passed).toBe(true);
  });

  it("a goal that names a DNS name is about what the name resolves to", () => {
    script("add server NS", "link NS S", "ip NS 10.0.0.53/24", "nameserver A 10.0.0.53", "cli NS echo address=/web.corp/10.0.0.2 >> /etc/dnsmasq.conf");
    state.options.instantDns = false;
    expect(grade({ kind: "ping", from: "A", to: "web.corp" }, { kind: "http", from: "A", to: "web.corp" }).map(c => c.passed)).toEqual([true, true]);
  });
});

describe("an isolation goal about a named device", () => {
  beforeEach(() => script("add switch S", "managed S on", "add computer A", "add computer B", "link A S", "link B S", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24"));

  it("the source answering itself is not the flow getting through — and no evidence that anything blocks it", () => {
    script("ip A 10.0.0.2/24");
    const NOTE = "A answered itself: it holds B's address (10.0.0.2), so nothing was sent to B. The goal is about B. Nothing was sent to it, so this does not show that the flow is blocked.";
    for (const goal of [{ kind: "ping-fail", from: "A", to: "B", blockedBy: "S" }, { kind: "ping-fail", from: "A", to: "B" }, { kind: "tcp-fail", from: "A", to: "B", port: 80 }]) {
      expect(one(goal)).toMatchObject({ passed: false, note: NOTE });      // with or without a guard named: an invalid target, not a block
    }
  });

  it("a flow that simply fails still meets a bare isolation goal", () => {
    script("power B off");
    expect(one({ kind: "ping-fail", from: "A", to: "B" }).passed).toBe(true);
  });

  it("a real block by the named device still passes", () => {
    script("vlan S add 10", "vlan S add 20", "port S Ethernet1 vlan 10", "port S Ethernet2 vlan 20");
    expect(one({ kind: "ping-fail", from: "A", to: "B", blockedBy: "S" }).passed).toBe(true);
  });
});

describe("the reviewer's exercises", () => {
  const check = () => exec("scenario check");
  it("nat-gateway: the client given the powered-off server's address completes nothing", () => {
    script("scenario load nat-gateway", "power ISP-SRV off");
    expect(check().ok).toBe(false);
    script("ip PC-A 203.0.113.10/24");
    const said = check();
    expect(said.ok).toBe(false);
    expect(said.output!.join("\n")).toContain("PC-A answered itself: it holds ISP-SRV's address (203.0.113.10), so nothing was sent to ISP-SRV.");
  });

  it("connect-lan: PC-A given the powered-off PC-B's address", () => {
    script("scenario load connect-lan", "link PC-A Switch-1", "link PC-B Switch-1", "power PC-B off", "ip PC-A 192.168.1.20/24");
    const said = check();
    expect(said.ok).toBe(false);
    expect(said.output!.filter(l => l.startsWith("✗"))).toEqual(["✗ PC-A can ping PC-B"]);
  });
});
