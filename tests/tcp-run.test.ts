/**
 * TCP in the simulated network: the two ends of a connection on their own
 * devices, with real frames between them. (The protocol itself, with no network,
 * is tests/tcp-connection.test.ts.)
 */
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { animationTick, pauseSimulation, resumeSimulation, runSimulationHeadless, stepOnce, stopSimulation } from "../src/engine";
import type { SimResult } from "../src/engine";
import { buildConnectEvents } from "../src/simulation";
import { connectionsOf } from "../src/tcp-run";
import { packetColumns } from "../src/frame";
import { sessionFor } from "../src/state";
import { renderTcpEnds } from "../src/inspector";
import { setSeedOverride } from "../src/prng";
import type { CaptureEntry } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => { resetState(); setSeedOverride(null); });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const LAN = "add computer A\nadd switch S\nadd server B\nlink A S\nlink B S\nip A 10.0.0.1/24\nip B 10.0.0.2/24";
const ROUTED = "add computer A\nadd router R\nadd server B\nlink A R\nlink R B\ninterface R A ip 10.0.0.254/24\ninterface R B ip 10.0.1.254/24\nip A 10.0.0.1/24\nip B 10.0.1.2/24\ngateway A 10.0.0.254\ngateway B 10.0.1.254";
const run = (line: string) => { const r = exec(line); return { ok: r.ok, said: r.output, r: r.data as SimResult }; };
const states = () => Object.fromEntries(connectionsOf(state.simulation.tcp).map(end => [end.device, end.state]));
const rows = (entries: CaptureEntry[] | null) => (entries ?? []).map(e => `${dev("A") && state.devices.find(d => d.id === e.fromDeviceId)!.name}: ${packetColumns(e.frame).info}`);
const said = () => state.simulation.log.map(l => `${l.deviceName}: ${l.action}`);

// Animated runs, with the browser's frame callbacks in this file's hands.
function animated<T>(body: (frame: (ms?: number) => void) => T): T {
  const g = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
  const saved = { r: g.requestAnimationFrame, c: g.cancelAnimationFrame };
  g.requestAnimationFrame = () => 1; g.cancelAnimationFrame = () => {};
  let wall = 1000;
  try { return body((ms = 16) => animationTick(wall += ms)); } finally { g.requestAnimationFrame = saved.r; g.cancelAnimationFrame = saved.c; }
}
const play = (frame: (ms?: number) => void) => { for (let i = 0; state.simulation.status !== "done"; i++) { if (i > 200_000) throw new Error("never ends"); frame(); } };
const step = () => { for (let i = 0; state.simulation.status !== "done"; i++) { if (i > 5000) throw new Error("never ends"); stepOnce(); } };

describe("two ends that need not agree", () => {
  it("the server loses power after its SYN-ACK: the client is connected, the server is not, and the run fails", () => {
    script(LAN);
    exec("run ping A B");                                  // so that no ARP is in the way
    animated(() => {
      exec("connect A B 80");
      pauseSimulation();
      for (let i = 0; states().B !== "SYN-RECEIVED"; i++) { expect(i).toBeLessThan(10); stepOnce(); }
      expect(states()).toEqual({ A: "SYN-SENT", B: "SYN-RECEIVED" });
      stepOnce(); stepOnce();
      expect(states()).toEqual({ A: "ESTABLISHED", B: "SYN-RECEIVED" });
      exec("power B off");
      step();
    });
    expect(state.simulation.tcpSuccess).toBe(false);
    expect(state.simulation.tcp.outcome).toMatchObject({ acceptedAt: null, client: { state: "ESTABLISHED" }, server: { state: "CLOSED", ending: "aborted" } });
    expect(state.simulation.diagnosis.join()).toContain("Only one end is connected: A got the SYN-ACK");
    expect(said()).toContain("B: B is powered off — its TCP connection is gone, and nobody has been told");
    const terminal = sessionFor(dev("A").id)?.lines ?? state.terminal.lines;
    expect(terminal.map(l => l.text).join("\n")).toContain("succeeded!");   // all nc can know
  });

  it("a final ACK lost once is made good by the SYN-ACK coming again", () => {
    script(LAN);
    const { ok, r } = run("run connect A B 80 lose ack");
    expect(ok).toBe(true);
    expect(r.tcp).toMatchObject({ lost: ["ack:1"], notLost: [], client: { state: "ESTABLISHED", resent: 0 }, server: { state: "ESTABLISHED", resent: 1 } });
    expect(r.tcp!.acceptedAt!).toBeGreaterThan(r.tcp!.connectedAt! + 900);
  });

  it("a final ACK lost every time leaves the server without a connection", () => {
    script(LAN);
    const { ok, r, said } = run("run connect A B 80 lose ack:all");
    expect([ok, r.success, r.refused, r.responderId]).toEqual([false, false, false, null]);
    expect(said[0]).toMatch(/^connect B:80: open at one end only — \d+ steps$/);
    expect(r.tcp).toMatchObject({ client: { state: "ESTABLISHED" }, server: { state: "CLOSED", ending: "timeout", resent: 3 } });
  });

  it("a SYN-ACK that never arrives leaves the client without one", () => {
    script(LAN);
    const { r, said } = run("run connect A B 80 lose syn-ack:all");
    expect(r.tcp).toMatchObject({ connectedAt: null, client: { ending: "timeout" }, server: { ending: "timeout" } });
    expect(said.join("\n")).toContain("its SYN-ACK never reached A");
  });

  it("a firewall that drops SYNs is asked four times, and the client gives up after 15 s", () => {
    script("add computer A\nadd firewall F\nadd server B\nlink A F\nlink F B\nip A 10.0.0.1/24\nip B 10.0.0.2/24\ncli F iptables -A FORWARD -p tcp -j DROP");
    const { ok, r } = run("run connect A B 80");
    expect(ok).toBe(false);
    expect(r.tcp).toMatchObject({ server: null, elapsed: 15040, client: { resent: 3 } });   // (40 ms of ARP first)
    expect(r.log.filter(l => l.action.startsWith("Firewall DROP")).length).toBe(4);
  });
});

describe("a transfer", () => {
  it("HELLO in segments of three, the first lost: kept, asked for again, delivered in order", () => {
    script(LAN);
    const { ok, r, said } = run("run stream A B 7 HELLO mss 3 lose data");
    expect(ok).toBe(true);
    expect(said[0]).toMatch(/^stream B:7: 5 of 5 bytes delivered to B and echoed back in \d+ ms \(1 retransmission\) — \d+ steps$/);
    expect(said[1]).toBe("At the end: A TIME-WAIT, B CLOSED");
    const log = r.log.filter(l => l.deviceName === "B").map(l => l.action);
    const at = (text: string) => log.findIndex(line => line.includes(text));
    expect(at("bytes 4–5, ahead of a gap — kept, still expecting 1")).toBeGreaterThan(-1);
    expect(at("bytes 1–3, which fills the gap — next expected: 6")).toBeGreaterThan(at("ahead of a gap"));
    expect(rows(r.trace!).filter(line => line.startsWith("A: [Retransmission]")).length).toBe(1);
  });

  for (const piece of ["syn", "syn-ack", "ack", "data", "data:2", "server-ack", "reply", "fin", "server-fin", "data,fin,server-ack"]) {
    it(`arrives whole when ${piece} is lost`, () => {
      const port = piece === "server-ack" ? 9 : 7;         // an echo carries its acknowledgement; a port that says nothing sends it bare
      script(ROUTED);
      const text = "The quick brown fox jumps over the lazy dog";
      const { ok, r } = run(`run stream A B ${port} "${text}" mss 16 lose ${piece}`);
      expect({ ok, lost: r.tcp!.lost.length, transfer: r.tcp!.transfer }).toEqual({ ok: true, lost: piece.split(",").length, transfer: { sent: 43, delivered: 43, complete: true, echoed: port === 7 || null } });
      expect([r.tcp!.client.state, r.tcp!.server!.state]).toEqual(["TIME-WAIT", "CLOSED"]);
    });
  }

  it("the whole of the largest text a run takes, both ways, through a window smaller than it", () => {
    script(ROUTED);
    const { ok, r } = run(`run stream A B 7 "${"0123456789abcdef".repeat(1024)}"`);
    expect(ok).toBe(true);
    expect(r.tcp!.transfer).toEqual({ sent: 16384, delivered: 16384, complete: true, echoed: true });
    expect(r.storm).toBe(false);
  });

  it("another port takes the bytes and answers nothing; a closed one refuses", () => {
    script(`${LAN}\nports B 7,9`);
    expect(run("run stream A B 9 hi").r.tcp!.transfer).toEqual({ sent: 2, delivered: 2, complete: true, echoed: null });
    const refused = run("run stream A B 10 hi");
    expect([refused.ok, refused.r.refused, refused.r.refusedBy]).toEqual([false, true, dev("B").id]);
  });

  it("to itself needs no wire", () => {
    script(LAN);
    const { ok, r } = run("run stream B B 7 hello");
    expect([ok, r.trace, r.tcp!.transfer!.echoed]).toEqual([true, [], true]);
  });

  it("says so when it was asked to lose something it never sent, and refuses what it cannot do", () => {
    script(LAN);
    expect(run("run stream A B 7 hi lose data:9").said).toContain("Not lost, because the run never sent it: data:9.");
    for (const bad of ["run stream A B 7 hi lose banana", "run stream A B 7 hi mss 0", "run stream A B 7 hi mss 600", "run stream A B 7 two words", `run stream A B 7 ${"x".repeat(65)} mss 1`, `stream A B 7 ${"x".repeat(17000)}`, "run connect A B 80 mss 3", "stream A B 7"]) expect({ bad, ok: exec(bad).ok }).toEqual({ bad, ok: false });
  });

  it("names a server through DNS first, on the same clock", () => {
    script(`${LAN}\nadd server NS\nlink NS S\nip NS 10.0.0.53/24\nnameserver A 10.0.0.53`);
    state.options.instantDns = false;
    const { ok, r } = run("run stream A B 7 hello");
    expect([ok, r.resolvedIp]).toEqual([true, "10.0.0.2"]);
    expect(r.tcp!.connectedAt!).toBeGreaterThan(40);
  });
});

describe("HTTP is what the stream says", () => {
  it("a request in pieces gets one response, through a port-forward", () => {
    script("add computer C\nadd router R\nadd server W\nlink C R\nlink R W\ninterface R C ip 203.0.113.1/24\ninterface R W ip 10.0.0.254/24\nip C 203.0.113.9/24\nip W 10.0.0.2/24\ngateway C 203.0.113.1\ngateway W 10.0.0.254\nweb W on Inside");
    const cli = ["enable", "configure terminal", "interface Ethernet1", "ip nat outside", "exit", "interface Ethernet2", "ip nat inside", "exit", "ip nat inside source static tcp 10.0.0.2 80 203.0.113.1 80"];
    script(cli.map(line => `cli R ${line}`).join("\n"));
    const { ok, r } = run("run http C 203.0.113.1");
    expect({ ok, status: r.httpStatus, by: r.responderId }).toEqual({ ok: true, status: 200, by: dev("W").id });
    expect(r.tcp!.server!.local).toBe("10.0.0.2:80");       // each end names the other by the address it sees
    expect(r.tcp!.client.remote).toBe("203.0.113.1:80");
    expect(state.simulation.httpServerTitle).toBe("Inside");
  });

  it("a request longer than one segment is answered once, when all of it is there", () => {
    script(`${LAN}\nweb B on`);
    const { ok, r } = run(`run http A B/${"long/".repeat(150)}`);
    expect(ok).toBe(true);
    expect(r.log.filter(l => l.action.includes("waits for the rest")).length).toBe(1);
    expect(r.trace!.filter(e => packetColumns(e.frame).info.startsWith("HTTP/1.1 200")).length).toBe(2);   // two wires, one response
  });
});

describe("losing a piece on purpose", () => {
  it("works for a page too, with or without a path, and is an error when misspelt", () => {
    script(`${LAN}\nweb B on`);
    for (const line of ["run http A B lose reply", "run http A B /x lose reply"]) expect({ line, lost: run(line).r.tcp!.lost }).toEqual({ line, lost: ["reply:1"] });
    expect([exec("run http A B lose repply").ok, exec("http A B / lose").ok]).toEqual([false, false]);
  });

  it("explains a connection that never had an answer", () => {
    script(LAN);
    expect(run("run connect A B 80 lose syn:all").said).toContain("A sent its SYN 4 times and had no answer: this run was asked to lose it.");
    exec("power B off");                                    // one of the four was lost on purpose; that is not why
    expect(run("run connect A B 80 lose syn").said.join("\n")).not.toContain("asked to lose it");
  });

  it("a link's own loss is made good by sending again", () => {
    script(`${LAN}\nlinkset B S loss 30`);
    exec("run ping A B");
    let whole = 0;
    for (let seed = 1; seed <= 20; seed++) {
      setSeedOverride(seed);
      animated(() => { exec("stream A B 7 hello"); step(); });
      whole += Number(state.simulation.tcp.outcome!.transfer!.complete);
    }
    expect(whole).toBeGreaterThanOrEqual(17);               // one try alone would manage about 70 in 100, twice over
  });
});

describe("one listener, two clients", () => {
  it("has a connection with each, though both use the same source port", () => {
    script(`${LAN}\nadd computer C\nlink C S\nip C 10.0.0.3/24`);
    setSeedOverride(5);
    const from = (name: string) => { const setup = buildConnectEvents(dev(name), "10.0.0.2", 80); if (typeof setup === "string") throw new Error(setup); return runSimulationHeadless(setup, dev(name).id, "10.0.0.2", "tcp", 80); };
    const a = from("A").tcp!, c = from("C").tcp!;
    expect(a.client.local.split(":")[1]).toBe(c.client.local.split(":")[1]);
    expect([a.server!.remote, c.server!.remote]).toEqual([a.client.local, c.client.local]);
  });
});

describe("animated, stepped and headless", () => {
  const lines = ["stream A B 7 HELLO mss 3 lose data", "connect A B 80 lose ack", "connect A B 81", "http A B"];
  for (const line of lines) {
    it(`the same things happen in the same order: ${line}`, () => {
      // (the opening send is step 1 of an animated run and not counted in a headless one)
      const story = (how: "headless" | "step" | number) => {
        resetState();
        script(`${ROUTED}\nweb B on\nports B 7,80\nlinkset R B latency 45`);
        setSeedOverride(11);
        if (how === "headless") exec(`run ${line}`);
        else animated(frame => {
          exec(line);
          state.simulation.speed = how === "step" ? 500 : how;
          if (how === "step") step(); else play(frame);
        });
        const s = state.simulation;
        const names = new Map(state.devices.map(d => [d.id, d.name]));
        const entries = how === "headless" ? s.trace! : s.capture;
        const plain = (text: string) => text.replace(/(?:[0-9A-F]{2}:){5}[0-9A-F]{2}/g, "MAC");   // (new devices, new cards)
        return { log: s.log.map(l => plain(`${l.deviceName}: ${l.action}`)), packets: entries.map(e => plain(`${names.get(e.fromDeviceId)}: ${packetColumns(e.frame).info}`)), elapsed: s.tcp.outcome!.elapsed, ends: [s.tcp.outcome!.client.state, s.tcp.outcome!.server?.state] };
      };
      const headless = story("headless");
      expect(headless.packets.length).toBeGreaterThan(5);
      expect(story("step")).toEqual(headless);
      expect(story(900)).toEqual(headless);
      expect(story(60)).toEqual(headless);
    });
  }

  it("a wait with nothing on the wire is skipped, not sat through", () => {
    script(LAN);
    animated(frame => {
      exec("connect A B 80 lose syn:all");
      state.simulation.speed = 100;
      let frames = 0;
      while (state.simulation.status !== "done") { frame(); if (++frames > 2000) throw new Error("too long"); }
      expect(frames * 16).toBeLessThan(2000);              // 15 s of waiting in under 2 s
    });
  });

  it("a paused run stays where it is, and goes on from there", () => {
    script(LAN);
    animated(frame => {
      exec("connect A B 80");
      for (let i = 0; i < 5; i++) frame();
      pauseSimulation();
      const before = state.simulation.transits.map(t => t.progress);
      for (let i = 0; i < 50; i++) frame(1000);
      expect(state.simulation.transits.map(t => t.progress)).toEqual(before);
      resumeSimulation();
      frame(60_000);
      expect(state.simulation.transits.map(t => t.progress)).toEqual(before);   // the pause is not made up for
      play(frame);
    });
    expect(state.simulation.tcpSuccess).toBe(true);
  });

  it("Stop leaves nothing behind, and a new run starts afresh", () => {
    script(LAN);
    animated(() => {
      exec("stream A B 7 hello");
      stepOnce(); stepOnce(); stepOnce(); stepOnce();
      expect(connectionsOf(state.simulation.tcp).length).toBeGreaterThan(0);
      stopSimulation();
    });
    expect([connectionsOf(state.simulation.tcp), state.simulation.clock, state.simulation.transits]).toEqual([[], null, []]);
    run("run connect A B 80"); run("run connect A B 80");
    expect(connectionsOf(state.simulation.tcp).length).toBe(2);
    run("run ping A B");
    expect(connectionsOf(state.simulation.tcp)).toEqual([]);
  });

  it("silent ARP and DNS take no animation time, and change nothing else", () => {
    script(ROUTED);
    state.options.silentArp = true;
    animated(frame => { exec("connect A B 80"); play(frame); });
    expect(state.simulation.tcpSuccess).toBe(true);
    expect(state.simulation.capture.every(e => e.frame.payload.type === "ipv4")).toBe(true);
  });
});

describe("waiting for an address", () => {
  it("a segment is timed from when it leaves, and is not sent again while an ARP is out", () => {
    script(`${ROUTED}\nlinkset A R latency 800`);          // the ARP alone takes 1.6 s
    const { ok, r } = run("run connect A B 80");
    expect(ok).toBe(true);
    const sent = rows(r.trace!).filter(line => line.startsWith("A:") && line.includes("[SYN]"));
    expect(sent.length).toBe(2);                            // once, and once more: 1 s is less than the round trip
    expect(sent[1]).toContain("[Retransmission]");
  });

  it("an address nobody has: one SYN waits, and the run says so", () => {
    script(ROUTED);
    const near = run("run connect A 10.0.0.77 80");
    expect(near.r.diagnosis!.length).toBe(1);
    expect(near.r.diagnosis![0]).toContain("ARP for 10.0.0.77 got no reply — 1 queued TCP SYN never sent");
    const far = run("run connect A 10.0.1.77 80");          // the router holds one copy, though the SYN came four times
    expect(far.r.diagnosis!.length).toBe(1);
    expect(far.r.diagnosis![0]).toContain("1 queued TCP SYN never sent");
    expect(far.r.tcp!.client.resent).toBe(3);
  });
});

describe("what a learner sees", () => {
  it("sockets and ss list the ports and the connections, from each end", () => {
    script(`${LAN}\nports B 7,22`);
    run("run connect A B 22");
    expect(exec("sockets B").output.map(l => l.replace(/10\.0\.0\.1:\d+/, "A").split(/\s{2,}/))).toEqual([
      ["Proto", "State", "Unacked", "Local", "Peer", "Program"], ["tcp", "LISTEN", "*:7", "*:*", "echo"], ["tcp", "LISTEN", "*:22", "*:*"],
      ["tcp", "ESTABLISHED", "0", "10.0.0.2:22", "A", "no service"], ["udp", "UNCONN", "*:53", "*:*", "dnsmasq"]]);
    exec("cli A ss -tan");
    const shell = (sessionFor(dev("A").id)?.lines ?? []).map(l => l.text).join("\n");
    expect(shell).toMatch(/ESTABLISHED +0 +10\.0\.0\.1:\d+ +10\.0\.0\.2:22 +nc/);
    expect(exec("sockets S").ok).toBe(false);
  });

  it("an inspected packet's panel is drawn again after each step, and no other panel is", () => {
    script(LAN);
    exec("run ping A B");
    let drawn = 0;
    registerNoopCallbacks({ syncPanel: () => { drawn++; } });
    try {
      animated(() => {
        exec("connect A B 80");
        const frame = state.simulation.transits[0].frame;
        drawn = 0;
        stepOnce();
        expect(drawn).toBe(0);
        state.inspectedFrame = frame;
        stepOnce(); stepOnce();
        expect(drawn).toBe(2);
      });
    } finally { registerNoopCallbacks(); }
  });

  it("echo text | nc sends the text", () => {
    script(LAN);
    animated(() => { exec(`cli A echo "two words" | nc B 7`); step(); });
    expect(state.simulation.tcp.outcome!.transfer).toMatchObject({ sent: 9, complete: true, echoed: true });
    expect((sessionFor(dev("A").id)?.lines ?? []).map(l => l.text).join("\n")).toContain("9 of 9 bytes delivered to B and echoed back");
  });

  it("the inspector sets the two ends side by side, while they differ", () => {
    script(LAN);
    exec("run ping A B");
    animated(() => {
      exec("connect A B 80");
      const syn = state.simulation.transits[0].frame;
      expect(renderTcpEnds(syn)).toContain("No other end yet");
      stepOnce(); stepOnce(); stepOnce(); stepOnce();
      const html = renderTcpEnds(syn);
      expect(html).toMatch(/<th scope="col">A<\/th><th scope="col">B<\/th>/);
      expect(html).toMatch(/State<\/th><td>ESTABLISHED<\/td><td>SYN-RECEIVED<\/td>/);
      expect(html).toContain("sends again in");
      step();
      expect(renderTcpEnds(syn)).toContain("when the run ended");
      exec("run connect A B 80");
      expect(renderTcpEnds(syn)).toBe("");                 // another run's connection is not this packet's
    });
  });
});
