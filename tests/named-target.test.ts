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
      expect(check.why).toEqual(["A holds B's address (10.0.0.2) itself, so nothing is sent to B. The goal is about B."]);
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
    const NOTE = "A holds B's address (10.0.0.2) itself, so nothing is sent to B. The goal is about B. This does not show that the flow is blocked.";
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
    expect(said.output!.join("\n")).toContain("PC-A holds ISP-SRV's address (203.0.113.10) itself, so nothing is sent to ISP-SRV.");
  });

  it("connect-lan: PC-A given the powered-off PC-B's address", () => {
    script("scenario load connect-lan", "link PC-A Switch-1", "link PC-B Switch-1", "power PC-B off", "ip PC-A 192.168.1.20/24");
    const said = check();
    expect(said.ok).toBe(false);
    expect(said.output!.filter(l => l.startsWith("✗"))).toEqual(["✗ PC-A can ping PC-B"]);
  });
});

// Review F2: the device a goal names was dropped from the question when it had
// no address, and an answer was compared with it only when the flow succeeded.
describe("a goal that names a device with no address", () => {
  // NS answers for the NAME B with its own address.
  beforeEach(() => {
    script(...LAB, "add server NS", "link NS S", "ip NS 10.0.0.53/24", "web NS on", "nameserver A 10.0.0.53", "cli NS echo address=/B/10.0.0.53 >> /etc/dnsmasq.conf", "cli B ip addr flush dev eth0");
    state.options.instantDns = false;
  });
  const WHY = "B has no IP address, so nothing can be sent to it. The goal is about B.";

  it("does not become a goal about a DNS record of the same name", () => {
    expect(exec("run ping A B").ok).toBe(true);      // true of the name, as DNS has it
    for (const check of grade({ kind: "ping", from: "A", to: "B" }, { kind: "tcp", from: "A", to: "B", port: 80 }, { kind: "http", from: "A", to: "B" })) {
      expect(check).toEqual({ label: "l", passed: false, why: [WHY] });
    }
  });

  it("shows no block either, powered or not, with or without a guard", () => {
    script("managed S on");
    for (const power of ["on", "off"]) {
      script(...(power === "off" ? ["power B off"] : []));
      for (const goal of [{ kind: "ping-fail" }, { kind: "ping-fail", blockedBy: "S" }, { kind: "tcp-fail", port: 80 }]) {
        expect(one({ from: "A", to: "B", ...goal })).toEqual({ label: "l", passed: false, note: `${WHY} This does not show that the flow is blocked.` });
      }
    }
  });

  it("a `nat` and an `alert` goal say the same", () => {
    script("add router R");
    expect(one({ kind: "nat", from: "A", to: "B", router: "R" }).why).toEqual([WHY]);
    expect(one({ kind: "alert", from: "A", to: "B", contains: "x" }).why).toEqual([WHY]);
  });

  it("a router named as the target is looked up by name, and must be the one that answers", () => {
    script("add router R", "link R S", "interface R S ip 10.0.0.254/24", "cli NS echo address=/R/10.0.0.254 >> /etc/dnsmasq.conf");
    expect(one({ kind: "ping", from: "A", to: "R" }).passed).toBe(true);
    script("add router Q", "cli NS echo address=/Q/10.0.0.3 >> /etc/dnsmasq.conf");
    expect(one({ kind: "ping", from: "A", to: "Q" }).why).toEqual(["C answered for 10.0.0.3, not Q: the goal is about Q."]);
  });
});

describe("a refusal is the named device's only when that device refused", () => {
  beforeEach(() => script(...LAB));
  const goal = { kind: "tcp-fail", from: "A", to: "B", port: 80 };

  it("the engine says whose closed port it was", () => {
    script("ports B closed");
    const a = dev("A");
    const connect = (ip: string) => runSimulationHeadless(buildConnectEvents(a, ip, 80) as never, a.id, ip, "tcp", 80);
    expect(connect("10.0.0.2")).toMatchObject({ refused: true, refusedBy: dev("B").id, responderId: null });
    script("ports A closed");
    expect(connect("10.0.0.1")).toMatchObject({ refused: true, refusedBy: a.id, steps: 0 });
    expect(connect("10.0.0.3")).toMatchObject({ success: true, refusedBy: null });
  });

  it("B's own closed port meets a bare goal", () => {
    script("ports B closed");
    expect(one(goal).passed).toBe(true);
  });

  it("the source refusing itself does not", () => {
    script("ip A 10.0.0.2/24", "ports A closed");
    expect(one(goal)).toEqual({ label: "l", passed: false, note: "A holds B's address (10.0.0.2) itself, so nothing is sent to B. The goal is about B. This does not show that the flow is blocked." });
  });

  it("a third device refusing for B does not", () => {
    script("power B off", "ip C 10.0.0.2/24", "ports C closed");
    expect(one(goal)).toEqual({ label: "l", passed: false, note: "C refused the connection for 10.0.0.2, not B: the goal is about B. This does not show that the flow is blocked." });
    expect(one({ ...goal, to: "10.0.0.2" }).passed).toBe(true);      // a goal about the address is about whoever holds it
  });

  it("a filter that rejects on the way is a block, not another device's answer", () => {
    script("add firewall FW", "unlink B S", "link S FW", "link FW B", "cli FW iptables -A FORWARD -p tcp --dport 80 -j REJECT");
    const a = dev("A");
    expect(runSimulationHeadless(buildConnectEvents(a, "10.0.0.2", 80) as never, a.id, "10.0.0.2", "tcp", 80)).toMatchObject({ refused: true, refusedBy: null });
    expect(one({ ...goal, blockedBy: "FW" }).passed).toBe(true);
  });
});

describe("the follow-up review's exercises", () => {
  it("connect-lan: a DNS record for the powered-off, unaddressed PC-B completes nothing", () => {
    script("scenario load connect-lan", "link PC-A Switch-1", "link PC-B Switch-1", "cli PC-B ip addr flush dev eth0", "power PC-B off", "add server D", "link D Switch-1",
      "ip D 192.168.1.53/24", "nameserver PC-A 192.168.1.53", "cli D echo address=/PC-B/192.168.1.53 >> /etc/dnsmasq.conf");
    const said = exec("scenario check");
    expect(said.ok).toBe(false);
    expect(said.output!.filter(l => l.startsWith("✗"))).toEqual(["✗ PC-A can ping PC-B"]);
  });

  it("nat-gateway: PC-A refusing itself is not ISP-SRV being blocked", () => {
    script("scenario load nat-gateway", "ip PC-A 203.0.113.10/24", "ports PC-A closed");
    expect(one({ kind: "tcp-fail", from: "PC-A", to: "ISP-SRV", port: 80 })).toMatchObject({ passed: false });
  });
});
