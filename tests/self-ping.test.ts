// A host pinging its own address succeeds without a frame leaving it — and that
// is a SUCCESS, whoever asks. The builder used to answer with a string (the
// ping statistics), and every caller reads a string as a refusal: the console's
// `run ping A A` printed "1 received, 0% packet loss" beside `ok: false`, a
// scenario's `ping` check from A to A failed and a `ping-fail` check on the
// same pair passed (review D14). A self-ping is now a run like any other — one
// with no frames — and ends as a success through the same code as the rest.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, sessionFor } from "../src/state";
import { setLinkShutdown } from "../src/devices";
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
  type Wire = { frame: { payload: { type: string; operation?: string; targetIp?: string; payload?: { type: string; body?: { type: string } } } } };
  const wire = (entries: Wire[]) => [...new Set(entries.map(({ frame: { payload: p } }) => p.type === "arp" ? (p.operation === "request" ? `who has ${p.targetIp}` : "arp reply") : p.payload!.body?.type ?? p.payload!.type))];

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

// The third way a flow meets the host's own address: as its NAMESERVER. A
// server that names itself ARPed for its own address and could resolve nothing
// with Instant DNS off, while a neighbour using the same server was answered.
// Its own dnsmasq answers it, by the rules a neighbour's query meets, and only
// what follows the lookup goes on the wire.
describe("a server that is its own nameserver", () => {
  type Wire = { frame: { payload: { type: string; operation?: string; targetIp?: string; payload?: { type: string; body?: { type: string } } } } };
  const wire = (entries: unknown) => [...new Set((entries as Wire[]).map(({ frame: { payload: p } }) => p.type === "arp" ? (p.operation === "request" ? `who has ${p.targetIp}` : "arp reply") : p.payload!.body?.type ?? p.payload!.type))];
  const network = (type = "server", extra: string[] = [], peer = "computer") => {
    resetState();
    const lines = [`add ${type} A`, `add ${peer} B`, "link A B", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24", "nameserver A 10.0.0.1", ...extra];
    expect(runConsoleScript(lines.join("\n")).filter(r => !r.ok).map(r => r.output!.join(" "))).toEqual([]);
    state.options.instantDns = false;
  };
  const said = () => state.simulation.log.map(l => `${l.deviceName}: ${l.action}`).join("\n");
  const terminal = () => (sessionFor(dev("A").id)?.lines ?? []).map(l => l.text).join("\n");
  // Run a command's animated form to its end, one step at a time.
  const animate = (line: string) => {
    const raf = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
    const saved = { r: raf.requestAnimationFrame, c: raf.cancelAnimationFrame };
    raf.requestAnimationFrame = () => 1; raf.cancelAnimationFrame = () => {};
    try {
      const result = exec(line);
      for (let i = 0; state.simulation.status !== "done" && i < 200; i++) stepOnce();
      expect(state.simulation.status).toBe("done");
      return result;
    } finally { raf.requestAnimationFrame = saved.r; raf.cancelAnimationFrame = saved.c; }
  };

  it("run resolve: the host's own service answers, with nothing on the wire", () => {
    network();
    const result = exec("run resolve A B");
    expect([result.ok, result.output![0]]).toEqual([true, "resolve B: 10.0.0.2 — 0 steps"]);
    expect(state.simulation.trace).toEqual([]);
    expect(said()).toContain("A: 10.0.0.1 is this host's own address — A's own dnsmasq takes the query for B, nothing is sent on the wire");
    expect(said()).toContain("A: DNS query: B → 10.0.0.2");
  });

  it("ping, nc and curl by name end as they do by address, headless and animated — to a neighbour and to itself", () => {
    const outcome = () => { const s = state.simulation; return { ping: s.pingSuccess, tcp: s.tcpSuccess, refused: s.tcpRefused, http: s.httpSuccess, ip: s.pingTargetIp, from: s.pingResponderIp, resolved: s.dnsResolvedIp }; };
    const none = { ping: false, tcp: false, refused: false, http: false };
    for (const [name, ip] of [["B", "10.0.0.2"], ["A", "10.0.0.1"]]) {
      const flows: [string, string, string[], object][] = [
        [`run ping A ${name}`, `ping A ${name}`, [], { ping: true }],
        [`run connect A ${name} 22`, `connect A ${name} 22`, [`ports ${name} 22`], { tcp: true }],
        [`run connect A ${name} 23`, `connect A ${name} 23`, [`ports ${name} 22`], { refused: true, from: null }],
        [`run http A ${name}`, `cli A curl ${name}`, [`web ${name} on`], { tcp: true, http: true }],
      ];
      for (const [headless, animated, setup, want] of flows) {
        const expected = { ...none, ip, from: ip, resolved: ip, ...want } as ReturnType<typeof outcome>;
        const wanted = name === "A" ? [] : ["who has 10.0.0.2", "arp reply", headless.includes("ping") ? "icmp" : "tcp"];
        network("server", setup, "server");
        const run = exec(headless);
        expect({ line: headless, ok: run.ok, got: outcome(), wire: wire(state.simulation.trace) }).toEqual({ line: headless, ok: !("refused" in want), got: expected, wire: wanted });
        network("server", setup, "server");
        animate(animated);
        expect({ line: animated, got: outcome(), wire: wire(state.simulation.capture) }).toEqual({ line: animated, got: expected, wire: wanted });
      }
    }
  });

  it("the same zone as a neighbour is served: a record first, any case, then host names — and NXDOMAIN", () => {
    const records = ["cli A echo address=/www.corp/10.0.0.2 >> /etc/dnsmasq.conf", "cli A echo address=/b/10.0.0.99 >> /etc/dnsmasq.conf", "nameserver B 10.0.0.1"];
    for (const [name, address] of [["WWW.corp", "10.0.0.2"], ["B", "10.0.0.99"], ["A", "10.0.0.1"], ["nobody", null]] as const) {
      for (const asker of ["A", "B"]) {
        network("server", records);
        const result = exec(`run resolve ${asker} ${name}`);
        expect({ asker, name, ok: result.ok, address: state.simulation.dnsResolvedIp }).toEqual({ asker, name, ok: address != null, address });
      }
    }
    network();
    expect(exec("run ping A nobody").ok).toBe(false);
    expect(said()).toContain("NXDOMAIN");
    expect([state.simulation.trace, said().includes("ARP")]).toEqual([[], false]);
    animate("cli A nslookup nobody");
    expect(terminal()).toContain("** server can't find nobody: NXDOMAIN");
    expect(terminal()).toContain("Likely cause: A has no record for nobody.");
  });

  it("a stopped dnsmasq answers nobody, its own host included, and says so", () => {
    network("server", ["cli A systemctl stop dnsmasq"]);
    for (const line of ["run resolve A B", "run ping A B"]) {
      const result = exec(line);
      expect(result.ok).toBe(false);
      expect(result.output!.join("\n")).toContain("Likely cause: dnsmasq is stopped on A");
      expect(said()).toContain("dnsmasq is not running");
      expect(state.simulation.trace).toEqual([]);
      expect(state.simulation.pingUnreachableFrom).toBeNull();
    }
    animate("cli A nslookup B");
    expect(terminal()).toContain("connection timed out");
  });

  it("a plain host that names itself has no DNS service: connection refused", () => {
    network("computer");
    const result = exec("run resolve A B");
    expect(result.ok).toBe(false);
    expect(result.output!.join("\n")).toContain("A's nameserver 10.0.0.1 is A, which runs no DNS service.");
    expect(said()).toContain("A runs no DNS service (UDP/53 closed) — connection refused by A itself, nothing is sent on the wire");
    expect([state.simulation.trace, state.simulation.pingUnreachableFrom]).toEqual([[], "10.0.0.1"]);
    animate("cli A nslookup B");
    expect(terminal()).toContain(";; communications error to 10.0.0.1#53: connection refused");
    expect(exec("run ping A B").ok).toBe(false);
  });

  it("what follows the lookup takes the ordinary path: through the gateway, or refused for want of one", () => {
    network("server", ["cli A echo address=/far/10.9.0.5 >> /etc/dnsmasq.conf"]);
    expect(exec("run ping A far").ok).toBe(false);
    expect(said()).toContain("Network is unreachable (no default gateway) — the ping to 10.9.0.5 is not sent");
    expect(state.simulation.trace).toEqual([]);
    exec("gateway A 10.0.0.2");
    exec("run ping A far");
    expect(wire(state.simulation.trace)).toContain("who has 10.0.0.2");
  });

  it("no usable cable: the lookup and a ping to itself still work, and a ping to B says what is in the way", () => {
    const cases: [string, () => void, string][] = [
      ["unplugged", () => { state.links = []; }, "no link"],
      ["shut", () => { setLinkShutdown(state.links[0], true); }, "administratively down"],
      ["peer off", () => { exec("power B off"); }, "B, at the other end of"],
    ];
    for (const [how, cut, reason] of cases) {
      for (const warm of [false, true]) {
        network();
        if (warm) expect(exec("run ping A B").ok).toBe(true);
        cut();
        expect([how, exec("run resolve A B").ok, exec("run ping A A").ok]).toEqual([how, true, true]);
        if (how === "unplugged") expect(exec("run resolve A nobody").output!.join("\n")).toContain("Likely cause: A has no record for nobody.");
        const result = exec("run ping A B");
        const text = result.output!.join("\n");
        expect([how, result.ok, text.includes("Network is unreachable ("), text.includes(reason), text.includes("got no reply")]).toEqual([how, false, true, true, false]);
        expect(state.simulation.trace).toEqual([]);
        animate("cli A ping B");
        expect(terminal()).toContain(reason);
        expect(state.simulation.capture).toEqual([]);
      }
    }
  });

  it("`why` on the first frame starts from the lookup that led to it", () => {
    network();
    expect(exec("run ping A B").ok).toBe(true);
    const why = exec("why 1").output!.join("\n");
    expect(why).toContain("DNS: B is 10.0.0.2");
    expect(why).toContain("No ARP entry for 10.0.0.2");
  });

  it("controls: B still asks the same server over the wire, and traceroute and a `dns` check work from A", () => {
    network("server", ["nameserver B 10.0.0.1"]);
    expect(exec("run ping B A").ok).toBe(true);
    expect(wire(state.simulation.trace)).toEqual(["who has 10.0.0.1", "arp reply", "dns", "icmp"]);
    expect(exec("traceroute A B").ok).toBe(true);
    expect(grade({ kind: "dns", from: "A", name: "B", ip: "10.0.0.2", label: "" }, { kind: "dns", from: "A", name: "nobody", label: "" })).toEqual([true, false]);
  });
});
