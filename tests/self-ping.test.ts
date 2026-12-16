// A host pinging its own address succeeds without a frame leaving it — and that
// is a SUCCESS, whoever asks. The builder used to answer with a string (the
// ping statistics), and every caller reads a string as a refusal: the console's
// `run ping A A` printed "1 received, 0% packet loss" beside `ok: false`, a
// scenario's `ping` check from A to A failed and a `ping-fail` check on the
// same pair passed (review D14). A self-ping is now a run like any other — one
// with no frames — and ends as a success through the same code as the rest.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { buildPingEvents } from "../src/simulation";
import { runSimulationHeadless, stepOnce } from "../src/engine";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { checkScenario, type Scenario } from "../src/scenarios";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => {
  resetState();
  expect(runConsoleScript("add computer A\nadd computer B\nlink A B\nip A 10.0.0.1/24\nip B 10.0.0.2/24").filter(r => !r.ok)).toEqual([]);
});

const dev = (name: string) => state.devices.find(d => d.name === name)!;
type Result = { success: boolean; steps: number; ttl: number; trace?: unknown[]; log: { deviceName: string; action: string }[] };
const grade = (...checks: Scenario["checks"]) => checkScenario({ id: "t", title: "t", brief: "", checks } as unknown as Scenario).checks.map(c => c.passed);

describe("a host that pings itself succeeds, with nothing on the wire (D14)", () => {
  for (const target of ["A", "10.0.0.1"]) {
    it(`run ping A ${target}: ok, reachable, no frames`, () => {
      const result = exec(`run ping A ${target}`);
      const data = result.data as Result;
      expect(result.ok).toBe(true);
      expect(result.output![0]).toBe(`ping ${target}: reachable (ttl=64) — 0 steps`);
      expect(data.success).toBe(true);
      expect(data.trace ?? []).toEqual([]);
      expect(data.log.map(l => `${l.deviceName}: ${l.action}`)).toEqual(["A: 10.0.0.1 is this host's own address — answered by A itself, nothing is sent on the wire"]);
      expect(JSON.stringify(dev("B").config.arpTable ?? [])).toBe("[]");
    });
  }

  it("the builder returns a run, not a string; the engine ends it as a success", () => {
    const setup = buildPingEvents(dev("A"), "A");
    expect(typeof setup).toBe("object");
    if (typeof setup === "string") return;
    expect(setup.events).toEqual([]);
    const result = runSimulationHeadless(setup, dev("A").id, "10.0.0.1", "ping");
    expect([result.success, result.steps]).toEqual([true, 0]);
  });

  it("a script stops on a failure — and does not stop on a self-ping", () => {
    const results = runConsoleScript("run ping A A\nrun ping A 10.0.0.1\nrun ping A 10.0.0.2");
    expect(results.map(r => r.ok)).toEqual([true, true, true]);
  });

  it("scenario checks: `ping` A→A passes and `ping-fail` A→A fails, by name and by address", () => {
    for (const to of ["A", "10.0.0.1"]) {
      expect(grade(
        { kind: "ping", from: "A", to, label: "A reaches itself" },
        { kind: "ping-fail", from: "A", to, label: "A cannot reach itself" },
      )).toEqual([true, false]);
    }
  });

  it("the host's own shell, and the animated ping: the statistics are printed and the run is over at once", () => {
    const shell = exec("cli A ping 10.0.0.1");
    expect(shell.output!.join("\n")).toContain("1 packets transmitted, 1 received, 0% packet loss");
    expect(state.simulation.status).not.toBe("running");
    expect(exec("ping A A").ok).toBe(true);
    expect(state.simulation.status).not.toBe("running");               // no frame loop left spinning on nothing
    expect(state.simulation.transits).toEqual([]);
  });

  it("traceroute to itself reaches it", () => {
    const result = exec("traceroute A A");
    expect(result.ok).toBe(true);
  });

  it("an unaddressed host still cannot ping itself by name, and is told why (a genuine refusal)", () => {
    exec("add computer C");
    const result = exec("run ping C C");
    expect(result.ok).toBe(false);
    expect(result.output!.join(" ")).toContain("C: eth0 has no IPv4 address.");
    expect(grade({ kind: "ping", from: "C", to: "C", label: "C reaches itself" })).toEqual([false]);
  });

  it("a powered-off host does not answer itself either", () => {
    exec("power A off");
    expect(exec("run ping A A").ok).toBe(false);
  });

  it("control: pinging the neighbour is unchanged", () => {
    const result = exec("run ping A 10.0.0.2");
    expect(result.ok).toBe(true);
    expect((result.data as Result).steps).toBeGreaterThan(0);
    expect(grade({ kind: "ping", from: "A", to: "B", label: "" }, { kind: "ping-fail", from: "A", to: "B", label: "" })).toEqual([true, false]);
  });
});

// The same destination, learnt two ways: told at the start, or only once a
// nameserver has answered. The second went on to ARP for the host's own address
// — a question nobody else on the wire can answer — and failed (review R5).
describe("a host that looks its own name up, and then uses it (R5)", () => {
  const network = (extra: string[] = []) => {
    resetState();
    const lines = ["add server A", "add server NS", "add computer B", "add switch S", "link A S", "link NS S", "link B S", "ip A 10.0.0.1/24", "ip NS 10.0.0.53/24", "ip B 10.0.0.2/24", "nameserver A 10.0.0.53", "cli NS echo address=/myself/10.0.0.1 >> /etc/dnsmasq.conf", "cli NS echo address=/other/10.0.0.2 >> /etc/dnsmasq.conf", ...extra];
    expect(runConsoleScript(lines.join("\n")).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
  };
  // What crossed the wire, by protocol — and, for ARP, what was asked.
  type Wire = { frame: { payload: { type: string; operation?: string; targetIp?: string; payload?: { type: string } } } };
  const wire = (entries: Wire[]) => [...new Set(entries.map(({ frame: { payload: p } }) => p.type === "arp" ? (p.operation === "request" ? `who has ${p.targetIp}` : "arp reply") : p.payload!.type))];

  for (const target of ["A", "myself"]) {
    it(`real DNS, ${target}: the lookup is real frames, and nothing follows it`, () => {
      network();
      state.options.instantDns = false;
      const result = exec(`run ping A ${target}`);
      expect([result.ok, result.output![0].startsWith(`ping ${target}: reachable (ttl=64)`)]).toEqual([true, true]);
      expect(wire(state.simulation.trace as unknown as Wire[])).toEqual(["who has 10.0.0.53", "arp reply", "dns"]);
      expect(state.simulation.log.map(l => l.action)).toContain("10.0.0.1 is this host's own address — answered by A itself, nothing is sent on the wire");
      expect(Object.values(state.simulation.pendingArp).flat()).toEqual([]);
    });
  }

  it("direct address, Instant DNS and real DNS agree, headless and animated, for ping, nc and curl", () => {
    const outcome = () => { const s = state.simulation; return { ping: s.pingSuccess, tcp: s.tcpSuccess, refused: s.tcpRefused, http: s.httpSuccess, ip: s.pingTargetIp, from: s.pingResponderIp }; };
    const raf = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
    const saved = { r: raf.requestAnimationFrame, c: raf.cancelAnimationFrame };
    raf.requestAnimationFrame = () => 1; raf.cancelAnimationFrame = () => {};
    try {
      const flows: [string, string, string[], object][] = [
        ["ping", "ping A {}", [], { ping: true, tcp: false, refused: false, http: false }],
        ["nc, open", "connect A {} 22", ["ports A 22"], { ping: false, tcp: true, refused: false, http: false }],
        ["nc, closed", "connect A {} 23", ["ports A 22"], { ping: false, tcp: false, refused: true, http: false }],
        ["curl, web service on", "cli A curl {}", ["web A on"], { ping: false, tcp: true, refused: false, http: true }],
        ["curl, web service off", "cli A curl {}", ["web A off"], { ping: false, tcp: true, refused: false, http: false }],
      ];
      for (const [flow, command, setup, want] of flows) {
        for (const [how, target, instantDns] of [["address", "10.0.0.1", true], ["Instant DNS", "A", true], ["real DNS", "A", false]] as const) {
          for (const run of command.startsWith("cli") ? [""] : ["run ", ""]) {
            network(setup);
            state.options.instantDns = instantDns;
            const line = run + command.replace("{}", target);
            exec(line);
            for (let i = 0; state.simulation.status !== "done" && i < 200; i++) stepOnce();   // (a single step leaves the run paused)
            expect({ flow, how, line, status: state.simulation.status, got: outcome() }).toEqual({ flow, how, line, status: "done",
              got: { ...want, ip: "10.0.0.1", from: "refused" in want && want.refused ? null : "10.0.0.1" } as ReturnType<typeof outcome> });
          }
        }
      }
    } finally { raf.requestAnimationFrame = saved.r; raf.cancelAnimationFrame = saved.c; }
  });

  it("controls: an unknown name still fails at the lookup, and another host's name still goes out on the wire", () => {
    network();
    state.options.instantDns = false;
    expect(exec("run ping A nobody").ok).toBe(false);
    expect(state.simulation.pingSuccess).toBe(false);
    expect(exec("run ping A other").ok).toBe(true);
    expect(wire(state.simulation.trace as unknown as Wire[])).toContain("who has 10.0.0.2");
  });
});
