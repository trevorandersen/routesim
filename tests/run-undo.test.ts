// The undo point of an animated run belongs to the RUN, and is settled when the
// run is over — not when the command that started it returns (review R1).
//
// The check that withdraws an empty undo point (review X4) ran as the command
// returned, with the first frame still in flight: the network was unchanged, so
// the run's point was withdrawn, the run then changed the network, and the next
// Undo took back the learner's PREVIOUS edit together with the lease.
//
// The runs here are the real animated ones, driven by stepOnce() with the frame
// clock stubbed, so every test sees the moment between "the command returned"
// and "the run is over".
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state, networkSnapshot } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { openTerminalFor, runTerminalCommand } from "../src/terminal";
import { stepOnce, pauseSimulation, resumeSimulation, stopSimulation, startNetworkBoot } from "../src/engine";
import { registerNoopCallbacks, resetState } from "./helpers";

type Frames = { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
const frames = globalThis as unknown as Frames;
let raf: unknown, caf: unknown;
beforeAll(() => {
  registerNoopCallbacks({ stopSimulation });                   // Undo cancels a live run through this bridge, as in the app
  raf = frames.requestAnimationFrame; caf = frames.cancelAnimationFrame;
  frames.requestAnimationFrame = () => 1;
  frames.cancelAnimationFrame = () => {};
});
afterAll(() => { frames.requestAnimationFrame = raf; frames.cancelAnimationFrame = caf; });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const ip = (name: string) => dev(name).config.ipv4Address || "";
const at = (name: string) => [dev(name).x, dev(name).y];
const depth = () => [state.undoStack.length, state.redoStack.length];
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const active = () => state.simulation.status === "running" || state.simulation.status === "paused";
function finish(): void {
  for (let i = 0; active(); i++) { if (i > 2000) throw new Error("the run never ended"); stepOnce(); }
}
const DHCP = `
  add computer A at 100 100
  add server W at 500 100
  link A W
  ip W 10.0.0.1/24
  cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
  move W 400 400`;
const PAIR = `
  add computer A at 100 100
  add computer B at 500 100
  link A B
  ip A 10.0.0.1/24
  ip B 10.0.0.2/24`;

beforeEach(() => resetState());

describe("a run that changes the network owns one undo point, and only that (R1)", () => {
  const starts: [string, () => void][] = [
    ["console: dhcp A", () => { expect(exec("dhcp A").ok).toBe(true); }],
    ["console: cli A dhclient", () => { exec("cli A dhclient"); }],
    ["A's own terminal: dhclient", () => { openTerminalFor(dev("A")); runTerminalCommand("dhclient"); }],
    ["headless: run dhcp A", () => { expect(exec("run dhcp A").ok).toBe(true); }],
  ];
  for (const [name, start] of starts) {
    it(`${name} — one Undo takes back the lease and not the edit before it; Redo brings the lease back`, () => {
      script(DHCP);
      const [before] = depth();
      start();
      finish();
      expect(ip("A")).toBe("10.0.0.50");
      expect(depth()).toEqual([before + 1, 0]);
      expect(exec("undo").ok).toBe(true);
      expect([ip("A"), at("W")]).toEqual(["", [400, 400]]);
      expect(exec("redo").ok).toBe(true);
      expect([ip("A"), at("W")]).toEqual(["10.0.0.50", [400, 400]]);
    });
  }

  it("an animated ping: Undo forgets the ARP it learnt and keeps B's address", () => {
    script(PAIR);
    const cold = networkSnapshot(), [before] = depth();
    exec("ping A B");
    expect(active()).toBe(true);
    expect(depth()[0]).toBe(before + 1);                       // held while the run is in flight, changed or not
    finish();
    expect(dev("A").config.arpTable).toHaveLength(1);
    expect(depth()).toEqual([before + 1, 0]);
    exec("undo");
    expect(networkSnapshot()).toBe(cold);
    expect(ip("B")).toBe("10.0.0.2");
  });

  it("a run that changes the network ends the redo branch, as an edit does", () => {
    script(`${DHCP}\nundo`);
    expect(depth()[1]).toBe(1);
    exec("dhcp A");
    finish();
    expect(ip("A")).toBe("10.0.0.50");
    expect(depth()[1]).toBe(0);
  });

  for (const how of ["dhcp G", "Play"]) {
    it(`a chain of leases (${how}) is one undo point for all of them`, () => {
      script(`
        add switch S at 300 100
        add server W at 500 100
        add computer A at 100 100
        add computer B at 100 300
        link A S
        link B S
        link W S
        ip W 10.0.0.1/24
        cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
        group G A B
        move W 400 400`);
      state.options.autoDhcp = true;                            // what Play boots with
      const [before] = depth();
      if (how === "Play") expect(startNetworkBoot()).toBe(true); else expect(exec(how).ok).toBe(true);
      finish();
      expect([ip("A"), ip("B")].sort()).toEqual(["10.0.0.50", "10.0.0.51"]);
      expect(depth()).toEqual([before + 1, 0]);
      exec("undo");
      expect([ip("A"), ip("B"), at("W")]).toEqual(["", "", [400, 400]]);
    });
  }
});

describe("a run that changes nothing leaves the history as it was (R1, X4)", () => {
  // Every case starts with something to redo.
  const withRedo = (setup: string) => { script(`${setup}\nmove A 330 410\nundo`); return depth(); };

  it("a host pinging itself — over before the command returns", () => {
    const before = withRedo(PAIR);
    for (const line of ["ping A A", "cli A ping 10.0.0.1"]) {
      exec(line);
      expect(active()).toBe(false);
      expect(depth()).toEqual(before);
    }
    exec("redo");
    expect(at("A")).toEqual([330, 410]);
  });

  it("a second ping over warm ARP caches — withdrawn when it ends, not before", () => {
    script(`${PAIR}\nrun ping A B`);
    const before = withRedo("");
    exec("ping A B");
    expect(depth()).toEqual([before[0] + 1, 0]);
    finish();
    expect(depth()).toEqual(before);
  });

  it("a DHCP request nobody answers, with no fallback address", () => {
    state.options.apipaFallback = false;
    const before = withRedo("add computer A at 100 100\nadd switch S at 300 100\nlink A S");
    exec("dhcp A");
    finish();
    expect(ip("A")).toBe("");
    expect(depth()).toEqual(before);
    });

  it("selecting another device while it runs is not a change", () => {
    script(`${PAIR}\nrun ping A B`);
    const before = withRedo("");
    exec("ping A B");
    exec("select B");
    finish();
    expect(depth()).toEqual(before);
  });

  it("a full history keeps its oldest entry", () => {
    script(`${PAIR}\nrun ping A B`);
    for (let i = 0; i < 90; i++) exec(`move A ${i} ${i}`);
    const stack = [...state.undoStack];
    expect(stack).toHaveLength(80);
    exec("ping A B");
    finish();
    expect(state.undoStack).toEqual(stack);
  });
});

describe("a run that does not finish", () => {
  it("pausing settles nothing; resuming and finishing does", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    pauseSimulation();
    expect(depth()[0]).toBe(before + 1);
    resumeSimulation();
    finish();
    exec("undo");
    expect([ip("A"), at("W")]).toEqual(["", [400, 400]]);
  });

  it("stopped before anything changed: the point goes and the redo is back", () => {
    script(`${PAIR}\nmove A 330 410\nundo`);
    const before = depth();
    exec("ping A B");
    stopSimulation();
    expect(depth()).toEqual(before);
  });

  it("stopped after it had changed something: the point stays, and undoes exactly that", () => {
    script(PAIR);
    const cold = networkSnapshot(), [before] = depth();
    exec("ping A B");
    while (active() && networkSnapshot() === cold) stepOnce();
    expect(active()).toBe(true);
    stopSimulation();
    expect(depth()[0]).toBe(before + 1);
    exec("undo");
    expect(networkSnapshot()).toBe(cold);
  });

  it("preempted by a headless run", () => {
    script(`${PAIR}\nmove A 330 410\nundo`);
    const before = depth();
    exec("ping A B");
    expect(exec("run ping B A").ok).toBe(true);                 // stops the animation; a headless ping takes no point
    expect(depth()).toEqual(before);
  });

  it("Undo while it is in flight cancels the run and takes back only what it did", () => {
    script(PAIR);
    const cold = networkSnapshot();
    exec("ping A B");
    expect(exec("undo").ok).toBe(true);
    expect(active()).toBe(false);
    expect(networkSnapshot()).toBe(cold);                       // nothing had changed: B keeps its address
  });

  it("an edit while it is in flight keeps its own point", () => {
    script(PAIR);
    const [before] = depth();
    exec("ping A B");
    expect(exec("move B 700 300").ok).toBe(true);
    finish();
    expect(depth()[0]).toBeGreaterThanOrEqual(before + 1);
    while (at("B")[0] === 700) expect(exec("undo").ok).toBe(true);
    expect([ip("A"), ip("B"), at("B")]).toEqual(["10.0.0.1", "10.0.0.2", [500, 100]]);
  });

  it("replacing the network while it is in flight: one Undo brings the network back", () => {
    script(PAIR);
    exec("ping A B");
    expect(exec("topology basic").ok).toBe(true);
    expect(state.devices.some(d => d.name === "A")).toBe(false);
    exec("undo");
    expect([ip("A"), ip("B")]).toEqual(["10.0.0.1", "10.0.0.2"]);
  });
});
