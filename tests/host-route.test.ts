// A host's next hop is ONE decision (hostRoute, utils.ts), however the
// destination was named. The flow that starts once a DNS answer arrives used to
// decide it again and left out the test that the default gateway is on the
// host's own subnet: `ping 10.1.0.1` was refused and `ping target`, for the
// same address, ARPed for the unreachable gateway — and passed where a router
// happened to answer. A ping goal could be met by writing the target as a name
// (consolidation review 1). Every way of naming a destination is held here to
// the same verdict, the same reason, and no ARP for a gateway it cannot use.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { state, sessionFor } from "../src/state";
import { hostRoute, NO_GATEWAY, GATEWAY_OFF_SUBNET } from "../src/utils";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { runTerminalCommand, openTerminalFor } from "../src/terminal";
import { stepOnce, stopSimulation } from "../src/engine";
import { checkScenario, type Scenario } from "../src/scenarios";
import type { CaptureEntry } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";

const frames = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
let raf: unknown, caf: unknown;
beforeAll(() => {
  registerNoopCallbacks({ stopSimulation });
  raf = frames.requestAnimationFrame; caf = frames.cancelAnimationFrame;
  frames.requestAnimationFrame = () => 1; frames.cancelAnimationFrame = () => {};
});
afterAll(() => { frames.requestAnimationFrame = raf; frames.cancelAnimationFrame = caf; });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);

describe("hostRoute: local, direct, gateway, or unreachable with the reason", () => {
  const host = { ipv4Address: "10.0.0.1", prefixLength: 24, gatewayIpv4Address: "10.0.0.254" };
  it("its own address is local", () => expect(hostRoute(host, "10.0.0.1")).toEqual({ via: "local" }));
  it("an address on its subnet is direct", () => expect(hostRoute(host, "10.0.0.9")).toEqual({ via: "direct", nextHop: "10.0.0.9" }));
  it("another subnet goes to the gateway", () => expect(hostRoute(host, "10.2.0.1")).toEqual({ via: "gateway", nextHop: "10.0.0.254" }));
  it("an on-subnet address needs no gateway", () => expect(hostRoute({ ...host, gatewayIpv4Address: undefined }, "10.0.0.9").via).toBe("direct"));
  it("no gateway: unreachable", () => expect(hostRoute({ ...host, gatewayIpv4Address: undefined }, "10.2.0.1")).toEqual({ via: "unreachable", reason: NO_GATEWAY }));
  it("a gateway that is not an address: unreachable", () => expect(hostRoute({ ...host, gatewayIpv4Address: "gw" }, "10.2.0.1")).toEqual({ via: "unreachable", reason: NO_GATEWAY }));
  it("a gateway outside the subnet: unreachable", () => expect(hostRoute({ ...host, gatewayIpv4Address: "10.1.0.1" }, "10.2.0.1")).toEqual({ via: "unreachable", reason: GATEWAY_OFF_SUBNET }));
  it("the prefix decides what is on the subnet", () => {
    expect(hostRoute({ ...host, prefixLength: 25 }, "10.0.0.200")).toEqual({ via: "unreachable", reason: GATEWAY_OFF_SUBNET });
    expect(hostRoute({ ...host, prefixLength: 16 }, "10.0.9.9")).toEqual({ via: "direct", nextHop: "10.0.9.9" });
  });
});

// W and a DNS server D share a switch with router R; the web server T is on
// R's other network. "target" is T's address in both zones.
const LAB = `add server W
add server D
add server T
add switch S
add router R
link W S
link D S
link R S
link R T
ip W 10.0.0.1/24
ip D 10.0.0.5/24
interface R S ip 10.0.0.254/24
interface R T ip 10.2.0.254/24
ip T 10.2.0.1/24
gateway T 10.2.0.254
web T on
cli W echo address=/target/10.2.0.1 >> /etc/dnsmasq.conf
cli D echo address=/target/10.2.0.1 >> /etc/dnsmasq.conf`;

const GATEWAYS = [
  { label: "a valid gateway", command: "gateway W 10.0.0.254", gateway: "10.0.0.254", reason: null },
  { label: "a gateway outside the subnet", command: "gateway W 10.2.0.254", gateway: "10.2.0.254", reason: GATEWAY_OFF_SUBNET },
  { label: "no gateway", command: "", gateway: null, reason: NO_GATEWAY },
] as const;
// How the destination is written, and what resolves it.
const NAMINGS = [
  { label: "the literal address", target: "10.2.0.1", instant: false, nameserver: "" },
  { label: "a device name, Instant DNS on", target: "T", instant: true, nameserver: "" },
  { label: "a name its own DNS service resolves", target: "target", instant: false, nameserver: "nameserver W 10.0.0.1" },
  { label: "a name a remote nameserver resolves", target: "target", instant: false, nameserver: "nameserver W 10.0.0.5" },
] as const;
const FLOWS = [
  { kind: "ping", run: (t: string) => `run ping W ${t}`, check: (t: string) => ({ kind: "ping", from: "W", to: t }) },
  { kind: "tcp", run: (t: string) => `run connect W ${t} 80`, check: (t: string) => ({ kind: "tcp", from: "W", to: t, port: 80 }) },
  { kind: "http", run: (t: string) => `run http W ${t}`, check: (t: string) => ({ kind: "http", from: "W", to: t }) },
] as const;

type Run = { success: boolean; trace: CaptureEntry[] | null; diagnosis: string[] };
const arpTargets = (run: Run) => (run.trace ?? []).filter(e => e.fromDeviceId === dev("W").id && e.frame.payload.type === "arp" && e.frame.payload.operation === "request")
  .map(e => e.frame.payload.type === "arp" ? e.frame.payload.targetIp : "");

describe("the same gateway gives the same answer, however the destination is named", () => {
  for (const gw of GATEWAYS) for (const naming of NAMINGS) for (const flow of FLOWS) {
    it(`${flow.kind} to ${naming.label}, with ${gw.label}`, () => {
      resetState();
      script([LAB, gw.command, naming.nameserver].filter(Boolean).join("\n"));
      state.options.instantDns = naming.instant;
      const result = exec(flow.run(naming.target));
      const run = (result.data ?? { success: false, trace: [], diagnosis: [] }) as Run;
      const text = result.output!.join("\n");
      const arps = arpTargets(run);   // read before the next run starts
      expect(result.ok).toBe(gw.reason === null);
      const graded = checkScenario({ id: "t", title: "t", brief: "", checks: [{ ...flow.check(naming.target), label: "x" }] } as unknown as Scenario).checks[0];
      expect(graded.passed).toBe(gw.reason === null);
      if (gw.reason === null) {
        expect(arps).toContain(gw.gateway);
        return;
      }
      // The learner-facing reason, and the likely cause under it.
      expect(text).toContain(`Network is unreachable (${gw.reason})`);
      expect(text).toContain(gw.gateway
        ? `Likely cause: W's default gateway ${gw.gateway} is not on its own subnet (10.0.0.0/24)`
        : "Likely cause: W has no default gateway");
      // Nothing is ARPed for but a nameserver on W's own subnet: never the
      // gateway, never the destination.
      expect(arps.filter(ip => ip !== "10.0.0.5")).toEqual([]);
      expect(JSON.stringify(dev("T").config.arpTable ?? [])).toBe("[]");
    });
  }
});

describe("the lab from the review: a router that would answer the ARP", () => {
  beforeEach(() => {
    resetState();
    script(`add server W
add router R
link W R
ip W 10.0.0.1/24
interface R W ip 10.1.0.1/24
gateway W 10.1.0.1
nameserver W 10.0.0.1
cli W echo address=/target/10.1.0.1 >> /etc/dnsmasq.conf`);
    state.options.instantDns = false;
  });

  it("the address and the name that resolves to it fail alike, with the same reason", () => {
    for (const target of ["10.1.0.1", "target"]) {
      const result = exec(`run ping W ${target}`);
      expect(result.ok).toBe(false);
      expect(result.output!.join("\n")).toContain("Network is unreachable (gateway not on source subnet)");
      expect(result.output!.join("\n")).toContain("Likely cause: W's default gateway 10.1.0.1 is not on its own subnet");
      expect(arpTargets(result.data as Run ?? { success: false, trace: [], diagnosis: [] })).toEqual([]);
    }
    expect(JSON.stringify(dev("R").config.arpTable ?? [])).toBe("[]");   // R never heard from W
  });

  it("a ping goal cannot be met by writing the target as a name", () => {
    const checks = [{ kind: "ping", from: "W", to: "10.1.0.1", label: "a" }, { kind: "ping", from: "W", to: "target", label: "b" }];
    const graded = checkScenario({ id: "t", title: "t", brief: "", checks } as unknown as Scenario).checks;
    expect(graded.map(c => c.passed)).toEqual([false, false]);
  });

  it("the animated ping from W's own shell says why, in the words of the typed address", () => {
    openTerminalFor(dev("W"));
    runTerminalCommand("ping target");
    for (let i = 0; i < 200 && (state.simulation.status === "running" || state.simulation.status === "paused"); i++) stepOnce();
    const lines = sessionFor(dev("W").id)!.lines.map(l => l.text).join("\n");
    expect(lines).toContain("Network is unreachable (gateway not on source subnet)");
    expect(lines).toContain("Likely cause: W's default gateway 10.1.0.1 is not on its own subnet");
    expect(state.simulation.capture.filter(e => e.frame.payload.type === "arp")).toEqual([]);
  });

  it("with the gateway put right, both succeed", () => {
    script("interface R W ip 10.0.0.254/24\ngateway W 10.0.0.254\ncli W echo address=/target/10.0.0.254 >> /etc/dnsmasq.conf");
    expect(exec("run ping W 10.0.0.254").ok).toBe(true);
  });
});

describe("a reply follows the same rule", () => {
  it("a host whose gateway is outside its subnet cannot answer across subnets, and says so", () => {
    resetState();
    script([LAB, "gateway W 10.0.0.254", "gateway T 10.9.0.1"].join("\n"));
    const result = exec("run ping W 10.2.0.1");
    expect(result.ok).toBe(false);
    const log = (result.data as { log: { deviceName: string; action: string }[] }).log;
    expect(log.some(l => l.deviceName === "T" && l.action === "Cannot reply to 10.0.0.1 — gateway 10.9.0.1 is not on this host's subnet")).toBe(true);
  });
});
