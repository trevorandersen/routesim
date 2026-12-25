/**
 * A live run (docs/src/netcat.md): `nc` keeps a connection open, and what is
 * typed at either end goes to the other. What each shell shows, how each way of
 * ending looks from both ends, several conversations in one run, and that
 * nothing of it outlives the run.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { state, sessionFor, undo } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { animationTick, pauseSimulation, resumeSimulation, stepOnce, stopSimulation, waitingForTyping } from "../src/engine";
import { buildConfigPayload } from "../src/config";
import { closeSession, handleTerminalKeydown, submitTerminalCommand, syncTerminal } from "../src/terminal";
import { talksNow } from "../src/talks";
import { listenersOf } from "../src/listeners";
import { connectionsOf } from "../src/tcp-run";
import { readMessage } from "../src/services/http";
import { registerDeviceCallbacks } from "../src/devices";
import { setSeedOverride } from "../src/prng";
import { dom } from "../src/dom";
import { registerNoopCallbacks, resetState } from "./helpers";

const g = globalThis as unknown as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
const saved = { r: g.requestAnimationFrame, c: g.cancelAnimationFrame };
beforeAll(() => { registerNoopCallbacks({ stopSimulation }); registerDeviceCallbacks({ setTool() {}, setNetworkPanel() {}, stopSimulation }); });
beforeEach(() => { resetState(); setSeedOverride(7); g.requestAnimationFrame = () => 1; g.cancelAnimationFrame = () => {}; });
afterEach(() => { stopSimulation(); g.requestAnimationFrame = saved.r; g.cancelAnimationFrame = saved.c; });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const LAN = "add computer A\nadd switch S\nadd computer B\nadd computer C\nlink A S\nlink B S\nlink C S\nip A 10.0.0.1/24\nip B 10.0.0.2/24\nip C 10.0.0.3/24";
const ROUTED = "add computer A\nadd router R\nadd server B\nlink A R\nlink R B\ninterface R A ip 10.0.0.254/24\ninterface R B ip 10.0.1.254/24\nip A 10.0.0.1/24\nip B 10.0.1.2/24\ngateway A 10.0.0.254\ngateway B 10.0.1.254";
const shell = (name: string) => (sessionFor(dev(name).id)?.lines ?? []).map(l => l.text);
const last = (name: string) => shell(name).slice(-1)[0];
const log = () => state.simulation.log.map(l => `${l.deviceName}: ${l.action}`);
const status = () => state.simulation.status as string;
const ends = () => connectionsOf(state.simulation.tcp).map(e => `${e.device} ${e.state}`).sort();

let wall = 1000;
/** Let the run go on until it waits for typing, or is over. */
function settle(): void {
  for (let i = 0; status() === "running" && !waitingForTyping(); i++) {
    if (i > 100_000) throw new Error("never settles");
    animationTick(wall += 16);
  }
}
/** Type a line in a device's shell, and let what it sets off play out. */
function type(name: string, line: string): ReturnType<typeof exec> {
  const result = exec(`cli ${name} ${line}`);
  settle();
  return result;
}
function converse(flags = ""): void {
  type("B", `nc -l ${flags} 5000`);
  type("A", `nc ${flags.includes("u") ? "-u" : ""} B 5000`);
}

describe("a TCP conversation", () => {
  it("each end shows what the other typed, a line at a time, for as long as they like", () => {
    script(LAN);
    converse();
    expect(status()).toBe("running");
    expect(waitingForTyping()).toBe(true);
    expect(last("A")).toContain("Connected to 10.0.0.2 port 5000");
    expect(last("B")).toContain("10.0.0.1 has connected");
    type("A", "hello");
    type("B", "hi yourself");
    type("A", "one");
    type("A", "naïve ☃");
    expect(shell("B").slice(-4)).toEqual(["hello", "hi yourself", "one", "naïve ☃"]);
    expect(shell("A").slice(-4)).toEqual(["hello", "hi yourself", "one", "naïve ☃"]);
    expect(sessionFor(dev("A").id)!.lines.slice(-4).map(l => l.kind)).toEqual(["typed", "", "typed", "typed"]);
    expect(ends()).toEqual(["A ESTABLISHED", "B ESTABLISHED"]);
    expect(connectionsOf(state.simulation.tcp, dev("B").id)[0].received).toBe(6 + 4 + new TextEncoder().encode("naïve ☃\n").length);
    expect(state.simulation.capture.filter(c => c.frame.payload.type === "ipv4" && c.frame.payload.payload.type === "tcp" && c.frame.payload.payload.flags === "syn").length).toBe(2);   // one handshake, over two cables
  });

  it("the clock stands still while nobody types", () => {
    script(LAN);
    converse();
    const at = state.simulation.clock!.now;
    for (let i = 0; i < 500; i++) animationTick(wall += 1000);
    expect(state.simulation.clock!.now).toBe(at);
    type("A", "after a long lunch");
    expect(state.simulation.clock!.now - at).toBeLessThan(100);   // the old timers do not count
    expect(log().join("\n")).not.toContain("again");
  });

  it("Ctrl+D at the client half-closes; the listener has heard everything, and ends it", () => {
    script(LAN);
    converse();
    type("A", "bye");
    type("A", "^D");
    expect(status()).toBe("done");
    expect(ends()).toEqual(["A TIME-WAIT", "B CLOSED"]);
    expect(last("A")).toContain("Both ends have finished");
    expect(last("B")).toContain("Both ends have finished");
    expect(listenersOf(dev("B").id)).toEqual([]);
    expect(state.savedCaptures.slice(-1)[0].label).toContain("nc:5000 A→10.0.0.2 ✓");
  });

  it("Ctrl+D at the listener leaves the other direction open", () => {
    script(LAN);
    converse();
    type("B", "^D");
    expect(ends()).toEqual(["A CLOSE-WAIT", "B FIN-WAIT-2"]);
    expect(last("A")).toContain("nothing more to send");
    expect(type("B", "more").output.join()).toContain("its input has ended");
    type("A", "still here");
    expect(last("B")).toBe("still here");
    type("A", "^D");
    expect(status()).toBe("done");
    expect(ends()).toEqual(["A CLOSED", "B TIME-WAIT"]);
  });

  it("Ctrl+C at the listener: the client learns only that it has finished, until it types", () => {
    script(LAN);
    converse();
    type("B", "^C");
    expect(listenersOf(dev("B").id)).toEqual([]);
    expect(ends()).toEqual(["A CLOSE-WAIT", "B FIN-WAIT-2"]);
    expect(waitingForTyping()).toBe(true);
    expect(exec("cli B hostname").output.join()).toContain("B");         // its shell is free again
    type("A", "anyone?");
    expect(last("A")).toBe("nc: Connection reset by the other end");
    expect(shell("B")).not.toContain("anyone?");
    expect(status()).toBe("done");
  });

  it("a refused, an unanswered and an unread connection each say so", () => {
    script(`${LAN}\nports B closed`);
    exec("cli A ss");
    type("A", "nc B 5000");
    expect(shell("A").join("\n")).toContain("nc: connect to 10.0.0.2 port 5000 (tcp) failed: Connection refused");
    expect(shell("A").join("\n")).toContain("Likely cause");
    expect(status()).toBe("done");
    type("A", "nc 10.0.0.99 5000");
    expect(shell("A").join("\n")).toContain("failed: No route to host");
    expect(shell("A").join("\n")).toContain("ARP for 10.0.0.99 got no reply");
    expect(status()).toBe("done");
    exec("ports B none");
    type("A", "nc B 6000");
    expect(last("A")).toContain('"nc -l 6000" has to be running first');
    type("A", "^C");
    expect(status()).toBe("done");
  });

  it("Ctrl+C before there is an answer gives up, and reports no failure", () => {
    script(LAN);
    exec("cli A nc B 5000");
    expect(waitingForTyping()).toBe(false);
    exec("cli A ^C");
    settle();
    expect(status()).toBe("done");
    expect(shell("A").join("\n")).not.toContain("Likely cause");
    expect(shell("A").join("\n")).not.toContain("Connected to");
  });

  it("text typed before the connection is open waits for it", () => {
    script(LAN);
    type("B", "nc -l 5000");
    exec("cli A nc B 5000");
    exec("cli A early");
    settle();
    expect(last("B")).toBe("early");
  });

  it("a cable cut in mid-conversation: it is sent again, and then given up", () => {
    script(LAN);
    converse();
    exec("shut B S");
    type("A", "hello?");
    expect(log().filter(l => l.includes("again (try")).length).toBe(3);
    expect(last("A")).toContain("never acknowledged");
    expect(ends()).toEqual(["A CLOSED", "B ESTABLISHED"]);             // B has not been told
    expect(waitingForTyping()).toBe(true);
    type("B", "^C");
    expect(status()).toBe("done");
  });

  it("…and mended in time, it gets there", () => {
    script(LAN);
    converse();
    exec("shut B S");
    exec("cli A hello?");
    for (let i = 0; !log().some(l => l.includes("again (try 2")); i++) { expect(i).toBeLessThan(10_000); animationTick(wall += 16); }
    exec("noshut B S");
    settle();
    expect(last("B")).toBe("hello?");
  });

  it("switching a device off ends its nc, and tells nobody", () => {
    script(LAN);
    converse();
    exec("power B off");
    animationTick(wall += 16);
    expect(ends()).toEqual(["A ESTABLISHED", "B CLOSED"]);
    expect(status()).toBe("running");
    exec("power A off");
    animationTick(wall += 16);
    expect(status()).toBe("done");
  });

  it("an ARP cache emptied in mid-conversation is filled again", () => {
    script(LAN);
    converse();
    exec("cli C ss");
    dev("A").config.arpTable = [];
    type("A", "still there?");
    expect(last("B")).toBe("still there?");
    dev("A").config.arpTable = [];
    dev("B").config.arpTable = [];
    exec("shut B S");
    type("A", "lost");
    expect(last("A")).toContain("never acknowledged");                 // each try asks again, and none is answered
  });

  it("a server that is not nc answers what is typed: echo, and HTTP by hand", () => {
    script(`${LAN.replace("add computer B", "add server B")}\nweb B on "Hello from B"`);
    type("A", "nc B 7");
    type("A", "ping?");
    expect(shell("A").slice(-2)).toEqual(["ping?", "ping?"]);
    type("A", "^D");
    expect(status()).toBe("done");
    type("A", "nc B 80");
    type("A", "GET / HTTP/1.1");
    type("A", "Host: B");
    state.terminal = sessionFor(dev("A").id)!;
    dom.terminalInput.value = "";
    submitTerminalCommand({ preventDefault() {} } as unknown as Event);  // the empty line that ends a request
    settle();
    expect(shell("A").join("\n")).toContain("HTTP/1.1 200 OK");
    expect(last("A")).toContain("Hello from B");
    expect(readMessage("GET / HTTP/1.1\n\nrest")).toMatchObject({ state: "message", length: 16 });
  });

  it("works through NAT, and to the host itself", () => {
    script(`${ROUTED}\n${["enable", "configure terminal", "interface Ethernet1", "ip nat inside", "exit", "interface Ethernet2", "ip nat outside", "end"].map(l => `cli R ${l}`).join("\n")}`);
    runConsoleScript("cli R configure terminal\ncli R ip nat inside source list 1 interface Ethernet2 overload\ncli R access-list 1 permit 10.0.0.0 0.0.0.255\ncli R end");
    converse();
    type("A", "over the router");
    type("B", "and back");
    expect(shell("B").slice(-2)).toEqual(["over the router", "and back"]);
    expect(last("A")).toBe("and back");
    expect(shell("B").join("\n")).toContain("10.0.1.254 has connected");      // B never sees A's own address
    exec("stop");
    type("A", "nc -lk 7000 &");
    type("A", "nc 10.0.0.1 7000");
    type("A", "talking to myself");
    expect(shell("A").slice(-2)).toEqual(["talking to myself", "talking to myself"]);
    type("A", "^D");
    expect(status()).toBe("done");
  });

  it("looks a name up first, and says when there is none", () => {
    script(`${LAN.replace("add computer C", "add server C")}\nnameserver A 10.0.0.3`);
    state.options.instantDns = false;
    type("B", "nc -l 5000");
    exec("cli A nc B 5000");
    expect(exec("cli A too soon").ok).toBe(false);
    settle();
    type("A", "found you");
    expect(last("B")).toBe("found you");
    exec("stop");
    type("A", "nc nowhere 5000");
    expect(shell("A").join("\n")).toContain('getaddrinfo for host "nowhere" port 5000');
    expect(status()).toBe("done");
  });
});

describe("a UDP conversation", () => {
  it("each line is one datagram, and the listener answers whoever sent last", () => {
    script(LAN);
    converse("-u");
    expect(state.simulation.capture).toEqual([]);                      // nothing is sent to open it
    expect(type("B", "too early").ok).toBe(false);
    type("A", "hello");
    expect(last("B")).toBe("hello");
    type("B", "hi");
    expect(last("A")).toBe("hi");
    type("C", "nc -u B 5000");
    type("C", "me too");
    type("B", "to C");
    expect(last("C")).toBe("to C");
    expect(last("A")).toBe("hi");
    expect(exec("sockets A").output.join("\n")).toMatch(/udp +ESTAB +10\.0\.0\.1:\d+ +10\.0\.0\.2:5000 +nc/);
    type("A", "^C");
    type("C", "^C");
    expect(status()).toBe("done");
    expect(listenersOf(dev("B").id).length).toBe(1);                   // nobody told it they had gone
  });

  it("nobody listening: the first line is refused, and nc ends", () => {
    script(LAN);
    type("A", "nc -u B 5000");
    expect(status()).toBe("running");
    type("A", "hello");
    expect(last("A")).toBe("nc: Connection refused: 10.0.0.2 answered ICMP Port Unreachable");
    expect(status()).toBe("done");
  });

  it("a cut cable loses the line without a word, and the next one asks for the address again", () => {
    script(LAN);
    converse("-u");
    type("A", "one");
    exec("shut B S");
    type("A", "two");
    expect(last("A")).toBe("two");
    exec("noshut B S");
    type("A", "three");
    expect(shell("B").slice(-2)).toEqual(["one", "three"]);
    type("A", "x".repeat(1500));
    expect(last("A")).toContain("do not fit in one datagram");
  });

  it("an address nobody has is no route to host; Ctrl+D is not told to anybody", () => {
    script(LAN);
    type("A", "nc -u 10.0.0.99 5000");
    type("A", "hello");
    expect(shell("A").join("\n")).toContain("nc: No route to host");
    expect(status()).toBe("done");
    converse("-u");
    type("A", "last words");
    const frames = state.simulation.capture.length;
    type("A", "^D");
    expect(state.simulation.capture.length).toBe(frames);
    type("B", "noted");
    expect(last("A")).toBe("noted");
  });
});

describe("several conversations in one run (Astra's demonstration for this step)", () => {
  it("two writes and a half-close, a second connection, and a datagram between them", () => {
    script(LAN);
    type("B", "nc -lk 5000");
    type("C", "nc -u -l 6000 &");
    type("A", "nc B 5000");
    type("A", "first");
    type("C", "nc B 5000");                                            // joins, with a connection of its own
    type("A", "second");
    type("C", "from C");
    expect(shell("B").filter(l => ["first", "second", "from C"].includes(l))).toEqual(["first", "second", "from C"]);
    expect(ends()).toEqual(["A ESTABLISHED", "B ESTABLISHED", "B ESTABLISHED", "C ESTABLISHED"]);
    type("B", "to both");
    expect(last("A")).toBe("to both");
    expect(last("C")).toBe("to both");
    type("A", "^D");
    expect(ends()).toContain("A TIME-WAIT");
    expect(waitingForTyping()).toBe(true);
    type("A", "nc -u C 6000");                                         // its shell is free: UDP beside TCP
    type("A", "a datagram");
    expect(shell("C")).toContain("a datagram");
    type("C", "still connected");
    expect(last("B")).toBe("still connected");
    type("A", "^C");
    type("C", "^C");
    expect(status()).toBe("done");
    expect(listenersOf(dev("B").id).length).toBe(1);                   // -k
  });

  it("anything else waits its turn, and says for whom", () => {
    script(LAN);
    converse();
    expect(exec("ping C B").output.join()).toContain("An nc has a conversation open");
    expect(type("C", "echo x | nc B 5000").output.join()).toContain("An nc has a conversation open");
    expect(type("C", "nc nowhere 5000").ok).toBe(false);
    expect(waitingForTyping()).toBe(true);
    expect(exec("status").output[0]).toBe("simulation: running (an nc waits for typing)");
  });
});

describe("no live state outlives its run", () => {
  const clean = () => {
    expect(state.simulation.talks).toBeNull();
    expect(state.simulation.clock).toBeNull();
    expect(talksNow()).toEqual([]);
    expect(state.simulation.transits).toEqual([]);
  };

  it("Stop, Undo, a check, loading a network, and closing the tab", () => {
    script(LAN);
    converse();
    stopSimulation();
    clean();
    for (const name of ["A", "B"]) expect(last(name)).toContain("The run was stopped");
    expect(listenersOf(dev("B").id)).toEqual([]);

    converse();
    exec("run ping C B");                                              // a headless run needs the simulator
    clean();
    expect(shell("A").join("\n")).toContain("needed the simulator");

    converse();
    exec("move C 50 50");
    undo();
    clean();

    converse();
    closeSession(dev("A").id);                                         // the terminal is gone, and its nc with it
    expect(shell("B").length).toBeGreaterThan(0);
    settle();
    expect(status()).toBe("done");
    clean();

    converse();
    exec("clear");
    clean();
    expect(state.terminalSessions).toEqual([]);
  });

  it("whatever is typed, cut, killed or switched off, it settles, and shows nothing nobody typed", () => {
    for (let seed = 1; seed <= 40; seed++) {
      resetState();
      setSeedOverride(seed);
      let x = seed * 7919;
      const pick = <T,>(of: readonly T[]): T => of[(x = (x * 48271) % 2147483647) % of.length];
      script(`${LAN}\nports B closed`);
      const typed = new Set<string>();
      for (let i = 0; i < 60; i++) {
        const who = pick(["A", "B", "C"]), far = pick(["A", "B", "C"]), udp = pick(["", "-u"]);
        const text = `t${seed}-${i}`;
        const act = pick(["say", "say", "say", "say", "nc", "nc", "listen", "^C", "^D", "shut", "noshut", "noshut", "power", "arp", "pause", "stop"]);
        if (act === "say") { if (talksNow().some(t => t.deviceId === dev(who).id)) typed.add(text); exec(`cli ${who} ${text}`); }
        else if (act === "nc") exec(`cli ${who} nc ${udp} ${far} 5000`);
        else if (act === "listen") exec(`cli ${who} nc -lk ${udp} 5000 ${pick(["", "&"])}`);
        else if (act === "power") { exec(`power ${who} off`); if (pick([true, false])) settle(); exec(`power ${who} on`); }
        else if (act === "arp") dev(who).config.arpTable = [];
        else if (act === "pause") { pauseSimulation(); stepOnce(); resumeSimulation(); }
        else if (act === "stop") { if (pick([true, false, false])) stopSimulation(); }
        else if (act.startsWith("^")) exec(`cli ${who} ${act}`);
        else exec(`${act} ${who} S`);
        if (pick([true, true, false])) settle();
        if (status() !== "running" && status() !== "paused") clean();
      }
      settle();
      stopSimulation();
      clean();
      for (const s of state.terminalSessions) for (const l of s.lines.filter(l => l.kind === "")) {
        for (const word of l.text.split("\n").filter(w => /^t\d+-\d+$/.test(w))) expect(typed.has(word), `${seed}: ${word}`).toBe(true);
      }
    }
  });

  it("none of it is saved, and a finished one leaves nothing to undo but what it learnt", () => {
    script(LAN);
    const before = JSON.stringify(buildConfigPayload());
    converse();
    expect(JSON.stringify(buildConfigPayload())).not.toContain("talk");
    type("A", "^D");
    undo();
    expect(JSON.stringify({ ...buildConfigPayload(), exportedAt: 0 })).toBe(JSON.stringify({ ...JSON.parse(before), exportedAt: 0 }));
  });
});

describe("the shell of a live nc", () => {
  const key = (k: string, more = {}) => { let stopped = false; handleTerminalKeydown({ key: k, preventDefault: () => { stopped = true; }, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...more } as unknown as KeyboardEvent); return stopped; };
  const show = (name: string) => { state.terminal = sessionFor(dev(name).id)!; syncTerminal(); };

  it("takes typing, says where it goes, and keeps it out of the history", () => {
    script(LAN);
    converse();
    show("A");
    expect(dom.terminalInput.readOnly).toBe(false);
    expect(dom.terminalInput.placeholder).toContain("it goes to 10.0.0.2 port 5000");
    expect(dom.terminalPrompt.textContent).toBe("(nc)");
    dom.terminalInput.value = "  spaced  ";
    submitTerminalCommand({ preventDefault() {} } as unknown as Event);
    settle();
    expect(last("B")).toBe("  spaced  ");
    expect(sessionFor(dev("A").id)!.history).not.toContain("  spaced  ");
  });

  it("the shell in front says when nothing is moving any more, and keeps a half-typed line", () => {
    registerNoopCallbacks({ stopSimulation, syncTerminal });
    try {
      script(LAN);
      converse();
      show("A");
      exec("cli A hello");
      expect(dom.terminalInput.placeholder).toContain("Sending");
      dom.terminalInput.value = "half a li";
      settle();
      expect(dom.terminalInput.placeholder).toContain("Type a line");
      expect(dom.terminalInput.value).toBe("half a li");
    } finally {
      dom.terminalInput.value = "";
      registerNoopCallbacks({ stopSimulation });
    }
  });

  it("Ctrl+D counts only on an empty line", () => {
    script(LAN);
    converse();
    show("A");
    dom.terminalInput.value = "half a li";
    expect(key("d", { ctrlKey: true })).toBe(true);
    expect(talksNow().some(t => t.finished)).toBe(false);
    dom.terminalInput.value = "";
    key("d", { ctrlKey: true });
    settle();
    expect(status()).toBe("done");
    show("A");
    expect(dom.terminalPrompt.textContent).toBe("A$");
  });

  it("paused, what is typed moves on step by step", () => {
    script(LAN);
    converse();
    pauseSimulation();
    exec("cli A slowly");
    expect(state.simulation.transits.length).toBe(1);
    expect(shell("B")).not.toContain("slowly");
    stepOnce();
    stepOnce();
    expect(last("B")).toBe("slowly");
    for (let i = 0; i < 5; i++) stepOnce();
    expect(waitingForTyping()).toBe(true);
    expect(status()).toBe("paused");
    resumeSimulation();
    type("B", "at last");
    expect(last("A")).toBe("at last");
  });

  it("a long conversation is no broadcast storm", () => {
    script(LAN);
    converse();
    for (let i = 0; i < 400; i++) type(i % 2 ? "A" : "B", `line ${i}`);
    expect(state.simulation.stormDetected).toBe(false);
    expect(last("B")).toBe("line 399");
  });
});
