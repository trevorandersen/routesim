/**
 * Netcat (docs/src/netcat.md): a port that `nc -l` holds open in a host's shell,
 * over TCP and UDP, what arrives there, and what the sender can know of it.
 */
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, sessionFor } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { animationTick, stepOnce, stopSimulation, pauseSimulation } from "../src/engine";
import type { SimResult } from "../src/engine";
import { buildConfigPayload } from "../src/config";
import { parseNc } from "../src/terminal/nc";
import { syncTerminal, closeSession } from "../src/terminal";
import { listenersOf } from "../src/listeners";
import { compileFilter, type FilterRow } from "../src/packet-filter";
import { parseSnortRule, matchSnortRule } from "../src/snort";
import { packetColumns, frameLabel } from "../src/frame";
import { MAX_DATAGRAM } from "../src/simulation";
import { setSeedOverride } from "../src/prng";
import { dom } from "../src/dom";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => { resetState(); setSeedOverride(7); });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const LAN = "add computer A\nadd switch S\nadd server B\nlink A S\nlink B S\nip A 10.0.0.1/24\nip B 10.0.0.2/24";
const ROUTED = "add computer A\nadd router R\nadd server B\nlink A R\nlink R B\ninterface R A ip 10.0.0.254/24\ninterface R B ip 10.0.1.254/24\nip A 10.0.0.1/24\nip B 10.0.1.2/24\ngateway A 10.0.0.254\ngateway B 10.0.1.254";
const run = (line: string) => { const r = exec(line); return { ok: r.ok, said: r.output, r: r.data as SimResult }; };
const shell = (name: string) => (sessionFor(dev(name).id)?.lines ?? []).map(l => l.text);
const log = () => state.simulation.log.map(l => `${l.deviceName}: ${l.action}`);
const open = (name: string) => listenersOf(dev(name).id).map(l => `${l.protocol} ${l.port}`);

function animated<T>(body: () => T): T {
  const g = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
  const saved = { r: g.requestAnimationFrame, c: g.cancelAnimationFrame };
  g.requestAnimationFrame = () => 1; g.cancelAnimationFrame = () => {};
  try { return body(); } finally { g.requestAnimationFrame = saved.r; g.cancelAnimationFrame = saved.c; }
}
// Type a line in a device's shell, and let the run it starts play out.
function type(name: string, line: string, how: "play" | "step" = "play"): string[] {
  return animated(() => {
    exec(`cli ${name} ${line}`);
    const before = shell(name).lastIndexOf(shell(name).filter(l => l.endsWith(line)).pop() ?? "");
    let wall = 1000;
    for (let i = 0; ["running", "paused"].includes(state.simulation.status); i++) {
      if (i > 100_000) throw new Error("never ends");
      if (how === "step") stepOnce(); else animationTick(wall += 16);
    }
    return shell(name).slice(before + 1);
  });
}

describe("nc -l over TCP", () => {
  it("shows what arrives, and ends with its first client", () => {
    script(`${LAN}\nports B closed`);
    expect(type("A", "nc -z B 5000").join()).toContain("Connection refused");
    type("B", "nc -l 5000");
    expect(open("B")).toEqual(["tcp 5000"]);                  // it outlasts the command, though the port list is closed
    const said = type("A", "echo hello there | nc B 5000");
    expect(said.join("\n")).toContain("11 of 11 bytes delivered to B");
    expect(shell("B").slice(-2)).toEqual(["Listening on TCP port 5000. Ctrl+C closes it.", "hello there"]);
    expect(log()).toContain('B: nc shows "hello there"');
    expect(open("B")).toEqual([]);
    expect(type("A", "echo again | nc B 5000").join()).toContain("Connection refused");
  });

  it("-k goes on listening, and shows each client's text on its own line", () => {
    script(LAN);
    type("B", "nc -lk 5000");
    type("A", "echo one | nc B 5000");
    type("A", "echo two | nc B 5000", "step");
    expect(shell("B").slice(-2)).toEqual(["one", "two"]);
    expect(open("B")).toEqual(["tcp 5000"]);
  });

  it("text that comes in several segments, one of them late, is one text", () => {
    script(LAN);
    exec("cli A ss");                                         // a shell of A's own, for A's result
    type("B", "nc -l 5000");
    animated(() => { exec('stream A B 5000 "naïve text" mss 3 lose data:2'); let w = 1000; while (state.simulation.status === "running") animationTick(w += 16); });
    expect(shell("B").slice(-1)).toEqual(["naïve text"]);
  });

  it("a probe, or a stopped run, ends it once it has its client — and not before", () => {
    script(LAN);
    type("B", "nc -l 5000");
    animated(() => {
      exec("connect A B 5000");
      stopSimulation();                                       // no SYN had got there
      expect(open("B")).toEqual(["tcp 5000"]);
      exec("stream A B 5000 hello");
      for (let i = 0; listenersOf(dev("B").id)[0].client == null; i++) { expect(i).toBeLessThan(40); pauseSimulation(); stepOnce(); }
      stopSimulation();
    });
    expect(open("B")).toEqual([]);
    type("B", "nc -l 5000");
    type("A", "nc -z B 5000");
    expect(open("B")).toEqual([]);
  });

  it("a headless run finds the port open and leaves the listener and its shell alone", () => {
    script(`${LAN}\nports B closed`);
    expect(run("run stream A B 5000 hello").r.refused).toBe(true);
    type("B", "nc -l 5000");
    const before = shell("B");
    const { ok, r } = run("run stream A B 5000 hello");
    expect(ok).toBe(true);
    expect(r.tcp!.server!.program).toBe("nc");
    expect(shell("B")).toEqual(before);
    expect(open("B")).toEqual(["tcp 5000"]);
  });

  it("a port that accepts with no program behind it says how to see the text", () => {
    script(LAN);
    expect(type("A", "echo hi | nc B 5000").join("\n")).toContain('Nothing on B reads port 5000: "nc -l 5000" in its terminal would show the text.');
  });

  it("-p chooses the client's port, for TCP and UDP", () => {
    script(LAN);
    type("B", "nc -lk 5000 &");
    type("A", "echo hi | nc -p 4000 B 5000");
    expect(state.simulation.tcp.outcome!.client.local).toBe("10.0.0.1:4000");
    type("A", "echo hi | nc -u -p 4001 B 5000");
    expect(state.simulation.udp!.srcPort).toBe(4001);
  });
});

describe("nc -u", () => {
  it("one datagram arrives and is shown; the sender is not told", () => {
    script(LAN);
    type("B", "nc -u -l 5000");
    const said = type("A", "echo hello | nc -u B 5000");
    expect(said.join("\n")).toMatch(/One UDP datagram of 5 bytes, from port \d+ to 10\.0\.0\.2 port 5000\.\nnc on B received it\. The sender is not told/);
    expect(shell("B").slice(-1)).toEqual(["hello"]);
    expect(open("B")).toEqual(["udp 5000"]);                  // UDP has no connection to end
    const data = state.simulation.capture.filter(e => packetColumns(e.frame).protocol === "UDP");
    expect(data.length).toBe(2);                              // A → S → B, and nothing comes back
    expect(packetColumns(data[0].frame).info).toMatch(/^\d+ → 5000 Len=5$/);
    expect(frameLabel(data[0].frame)).toBe("UDP data");
  });

  it("animated, stepped and headless runs come to the same", () => {
    script(ROUTED);
    type("B", "nc -lu 5000 &");
    const outcome = () => ({ udp: state.simulation.udp, log: log() });
    exec("run ping A B");                                     // so that every run starts with the same ARP tables
    type("A", "echo hello | nc -u B 5000"); const played = outcome();
    type("A", "echo hello | nc -u B 5000", "step");
    expect(outcome()).toEqual(played);
    expect(run("run udp A B 5000 hello").ok).toBe(true);
    expect(outcome()).toEqual(played);
    expect(shell("B").filter(l => l === "hello").length).toBe(2);
  });

  it("a port nobody listens on answers ICMP Port Unreachable, even where TCP would be accepted", () => {
    script(ROUTED);
    const { ok, said, r } = run("run udp A B 5000 hello");
    expect(ok).toBe(false);
    expect(r.refused).toBe(true);
    expect(said).toContain("nc: Connection refused — 10.0.1.2 answered ICMP Port Unreachable.");
    expect(said).toContain("Likely cause: Nothing listens on UDP port 5000 at B.");
    type("B", "nc -l 5000 &");                                // TCP 5000 is another port
    expect(run("run udp A B 5000 hello").ok).toBe(false);
    type("B", "nc -lu 5000 &");
    expect(open("B")).toEqual(["tcp 5000", "udp 5000"]);
    expect(run("run udp A B 5000 hello").ok).toBe(true);
  });

  it("a silent drop is reported as one: nothing came back, and nothing is sent again", () => {
    script(`${ROUTED}\ncli R enable\ncli R iptables -A FORWARD -p udp --dport 5000 -j DROP`);
    type("B", "nc -lu 5000 &");
    const { ok, said, r } = run("run udp A B 5000 hello");
    expect(ok).toBe(false);
    expect(r.refused).toBe(false);
    expect(said.join("\n")).toContain("It did not arrive. The sender is not told");
    expect(said.join("\n")).toContain("R's FORWARD rules drop this flow");
    expect(run("run stream A B 5000 hello").ok).toBe(true);   // the rule is for UDP only
  });

  it("the router itself refuses, and a host does so for its own address", () => {
    script(ROUTED);
    expect(run("run udp A 10.0.0.254 5000 x").said.join()).toContain("10.0.0.254 answered ICMP Port Unreachable");
    expect(run("run udp A A 5000 x").r.refused).toBe(true);
    type("A", "nc -lu 5000 &");
    type("A", "echo me | nc -u A 5000");
    expect(shell("A")).toContain("me");
    expect(state.simulation.capture).toEqual([]);
  });

  it("goes by name through a real lookup, and through PAT, whose translated port brings the refusal home", () => {
    script(`add computer PC1\nadd router R1\nadd server SRV\nlink PC1 R1\nlink R1 SRV\nip PC1 192.168.1.10/24\ngateway PC1 192.168.1.1\nip SRV 203.0.113.53/24\nnameserver PC1 203.0.113.53
interface R1 PC1 ip 192.168.1.1\ninterface R1 SRV ip 203.0.113.2\ncli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet1\ncli R1 ip nat inside\ncli R1 exit\ncli R1 interface Ethernet2\ncli R1 ip nat outside\ncli R1 end`);
    runConsoleScript("cli R1 configure terminal\ncli R1 ip nat inside source list 1 interface Ethernet2 overload\ncli R1 access-list 1 permit 192.168.1.0 0.0.0.255\ncli R1 end");
    state.options.instantDns = false;
    const refused = run("run udp PC1 SRV 5000 hello");
    expect(refused.r.nat!.length).toBeGreaterThan(0);
    expect(refused.r.refused).toBe(true);
    type("SRV", "nc -lu 5000 &");
    const sent = run("run udp PC1 SRV 5000 hello");
    expect(sent.r.resolvedIp).toBe("203.0.113.53");
    expect(sent.ok).toBe(true);
    expect(log().join()).toMatch(/SRV: UDP datagram from 203\.0\.113\.2:\d+ on port 5000/);
    expect(run("run udp PC1 nobody 5000 hello").said.join()).toContain('getaddrinfo for host "nobody" port 5000');
  });

  it("holds the largest datagram a packet carries and no more; an empty one is still a datagram", () => {
    script(LAN);
    type("B", "nc -lu 5000 &");
    expect(run(`run udp A B 5000 ${"x".repeat(MAX_DATAGRAM)}`).ok).toBe(true);
    expect(run(`run udp A B 5000 ${"x".repeat(MAX_DATAGRAM + 1)}`).said.join()).toContain("do not fit in one datagram");
    expect(run('run udp A B 5000 ""').ok).toBe(true);
  });

  it("services keep their ports: dnsmasq ignores what is not DNS, and nc on 53 takes a query it cannot answer", () => {
    script(`${LAN}\nadd computer C\nlink C S\nip C 10.0.0.3/24\nnameserver A 10.0.0.3`);
    expect(run("run udp A B 53 hello").said.join()).toContain("dnsmasq on B received it");
    type("C", "nc -lu 53 &");
    expect(run("run resolve A B").ok).toBe(false);
    expect(log().join()).toContain("nc has UDP port 53");
    expect(log().join()).not.toContain("ICMP Port Unreachable");
  });

  it("the sensor, the display filter and the firewall read its ports and its text", () => {
    script(LAN);
    type("B", "nc -lu 5000 &");
    const frame = run("run udp A B 5000 secret").r.trace!.map(e => e.frame).find(f => packetColumns(f).protocol === "UDP")!;
    const rule = parseSnortRule('alert udp any any -> any 5000 (msg:"seen"; content:"secret"; sid:1;)');
    expect(matchSnortRule(rule!, frame)).toBe(true);
    for (const [text, matches] of [["udp.dstport == 5000", true], ["udp", true], ["dns", false], ["udp.dstport == 53", false]] as const) {
      const filter = compileFilter(text);
      expect(filter.ok && filter.test({ no: 1, step: 1, frame, from: "A", to: "B", macsec: false } as unknown as FilterRow), text).toBe(matches);
    }
  });
});

describe("the shell", () => {
  it("a listener has its shell until Ctrl+C; & leaves it free, with jobs and kill", () => {
    script(LAN);
    type("B", "nc -l 5000");
    expect(exec("cli B ip addr").output.join()).toContain("nc has this shell while it listens on TCP port 5000");
    state.terminal = sessionFor(dev("B").id)!;
    syncTerminal();
    expect(dom.terminalInput.readOnly).toBe(true);
    expect(exec("cli B ^C").ok).toBe(true);
    expect(open("B")).toEqual([]);
    syncTerminal();
    expect(dom.terminalInput.readOnly).toBe(false);
    type("B", "nc -l 5000 &");
    type("B", "nc -lu 5000 &");
    syncTerminal();
    expect(dom.terminalInput.readOnly).toBe(false);
    expect(type("B", "jobs")).toEqual(["[1]  Running    nc -l 5000 &\n[2]  Running    nc -lu 5000 &"]);
    type("A", "nc -z B 5000");
    expect(shell("B").slice(-1)).toEqual(["[1]+  Done    nc -l 5000"]);
    expect(exec("cli B kill %2").ok).toBe(true);
    expect(exec("cli B kill %2").ok).toBe(false);
    expect(open("B")).toEqual([]);
  });

  it("refuses a port that is taken, and arguments it does not know", () => {
    script(`${LAN}\nweb B on`);
    const refusal = (line: string, name = "B") => { const r = exec(`cli ${name} ${line}`); expect(r.ok).toBe(false); return r.output[1]; };
    exec("cli B nc -l 5000 &");
    expect(refusal("nc -l 5000")).toBe("nc: Address already in use (nc has TCP port 5000)");
    expect(refusal("nc -l 80")).toBe("nc: Address already in use (web server has TCP port 80)");
    expect(refusal("nc -l 7")).toContain("echo has TCP port 7");
    expect(refusal("nc -lu 53")).toContain("dnsmasq has UDP port 53");
    expect(refusal("nc -p 5000 -z A 80")).toContain("nc has TCP port 5000");
    expect(refusal("nc -l 0")).toBe("nc: invalid port 0");
    expect(refusal("nc -l 70000")).toBe("nc: invalid port 70000");
    expect(refusal("nc -l 10.0.0.9 6000")).toContain("Cannot assign requested address");
    for (const line of ["nc", "nc -l", "nc B", "nc -x B 5", "nc -k B 5", "nc -l -e /bin/sh 5", "nc -zu B 5", "nc -u B 5 &", "echo x | nc -l 5", "echo x | nc -z B 5", "nc -z B 5 &", "nc -p"]) refusal(line, "A");
    expect(open("A")).toEqual([]);
  });

  it("a run started from the console is announced in the sender's shell, not in the one in front", () => {
    script(LAN);
    exec("cli A ss");
    exec("cli B nc -l 5000");                                 // B's shell is now the one in front
    animated(() => exec("stream A B 5000 hello"));
    expect(shell("A").slice(-1)).toEqual(["Sending 5 bytes to 10.0.0.2:5000 over TCP..."]);
    expect(shell("B").slice(-1)).toEqual(["Listening on TCP port 5000. Ctrl+C closes it."]);
    stopSimulation();
  });

  it("reads the flags in any of the usual spellings", () => {
    for (const text of ["-l -k -u 5000", "-lku 5000", "-ulk 5000", "-lkvn -u 5000"]) expect(parseNc(text)).toMatchObject({ listen: true, udp: true, keep: true, words: ["5000"] });
    expect(parseNc("-lvnp 5000")).toMatchObject({ listen: true, source: 5000, words: [] });
    expect(parseNc("-w1 -N B 80")).toMatchObject({ words: ["B", "80"] });
    expect(parseNc("-l 5000&")).toMatchObject({ background: true, words: ["5000"] });
  });

  it("ss chooses its rows by the usual letters", () => {
    script(`${LAN}\nports A closed`);
    exec("cli A nc -l 5000 &"); exec("cli A nc -lu 6000 &");
    const rows = (flags: string) => type("A", `ss ${flags}`)[0].split("\n").slice(1).map(l => l.split(/\s+/).filter(Boolean).join(" "));
    expect(rows("-tulnp")).toEqual(["tcp LISTEN *:5000 *:* nc", "udp UNCONN *:6000 *:* nc"]);
    expect(rows("-tl")).toEqual(["tcp LISTEN *:5000 *:* nc"]);
    expect(rows("-u")).toEqual(["udp UNCONN *:6000 *:* nc"]);
  });

  it("a listener is never part of the network: not saved, exported or undone, and gone with its device, shell, power or network", () => {
    script(LAN);
    const saved = JSON.stringify(buildConfigPayload()), exported = exec("export").output.join("\n");
    const undo = state.undoStack.length;
    exec("cli B nc -lk 5000 &");
    expect(state.undoStack.length).toBe(undo);
    expect(JSON.stringify(buildConfigPayload())).toBe(saved);
    expect(exec("export").output.join("\n")).toBe(exported);
    exec("power B off"); exec("power B on");
    expect(open("B")).toEqual([]);
    exec("cli B nc -lk 5000 &");
    closeSession(dev("B").id);
    expect(open("B")).toEqual([]);
    exec("cli B nc -lk 5000 &");
    const id = dev("B").id;
    exec("topology basic");
    expect(listenersOf(id)).toEqual([]);
  });
});
