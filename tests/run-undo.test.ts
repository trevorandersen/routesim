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
import { state, networkSnapshot, undo, redo } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { runImportedScript } from "../src/io";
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
const arp = (name: string) => (dev(name).config.arpTable || []).length;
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

  it("an edit while it is in flight keeps its own point: one Undo takes back the edit, no more", () => {
    script(PAIR);
    const [before] = depth();
    const cold = networkSnapshot();
    exec("ping A B");
    expect(exec("move B 700 300").ok).toBe(true);
    finish();
    // A step for the move, and one for what the ping learnt after it.
    expect(depth()).toEqual([before + 2, 0]);
    expect(exec("undo").ok).toBe(true);
    expect([at("B"), arp("A")]).toEqual([[700, 300], 0]);       // the ping's ARP entries are gone; B is still where it was put
    expect(exec("undo").ok).toBe(true);
    expect(networkSnapshot()).toBe(cold);
    expect(depth()).toEqual([before, 2]);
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

// ── Commands that overlap a run (consolidation review 3) ─────────────────────
//
// While a run is in flight the top of the undo stack is the run's point. A
// command typed in that time used to take it away — whether or not the command
// changed anything — and a refused Redo stopped the run outright.

// The review's sequence: caches warm, B's move undone (so there is a Redo), an
// animated ping paused before its first frame is delivered.
const WARM = `${PAIR}
  run ping A B
  move B 700 300
  undo`;
const bare = () => networkSnapshot({ selectedId: null, configuringId: null });   // which device is selected is not the network
const comments = () => { runImportedScript("# nothing to run\n\n# still nothing"); };
const UNCHANGED: [string, () => void][] = [
  ["nothing at all", () => {}],
  ["a read-only command", () => { exec("show A"); }],
  ["A's address, again", () => { expect(exec("ip A 10.0.0.1/24").ok).toBe(true); }],
  ["B's position, again", () => { expect(exec("move B 500 100").ok).toBe(true); }],
  ["a script of comments", comments],
  ["A's address again, from its own shell", () => { openTerminalFor(dev("A")); runTerminalCommand("ip addr add 10.0.0.1/24 dev eth0"); }],
  ["a refused command", () => { expect(exec("ip A not-an-address").ok).toBe(false); }],
  ["a refused Redo", () => { expect(exec("redo").ok).toBe(false); }],
];

describe("a command that changes nothing, typed while a run is paused, leaves the history alone", () => {
  for (const [what, act] of UNCHANGED) {
    it(`${what}: the run still gives its point back, and Redo returns B`, () => {
      script(WARM);
      const before = bare();
      expect(depth()).toEqual([5, 1]);
      exec("ping A B");
      exec("pause");
      act();
      expect(state.simulation.status).toBe("paused");            // none of them stops the run
      exec("play");
      finish();
      expect(bare()).toBe(before);                               // warm caches: the ping learnt nothing
      expect(depth()).toEqual([5, 1]);
      expect(exec("why 1").output!.join("\n")).not.toContain("has been edited");
      expect(exec("redo").output).toEqual(["Redone."]);
      expect(at("B")).toEqual([700, 300]);
    });

    it(`${what}: the same when the run is stopped instead of resumed`, () => {
      script(WARM);
      exec("ping A B");
      exec("pause");
      act();
      exec("stop");
      expect(depth()).toEqual([5, 1]);
      expect(exec("redo").ok).toBe(true);
      expect(at("B")).toEqual([700, 300]);
    });
  }

  // The hosts above were given "/24" when they were addressed. One that was not
  // uses /24 all the same, and being told so is no edit either — it used to
  // store the 24, and so count as one (every built-in scenario's hosts are such).
  it("the mask a host already uses, stated for the first time: the same", () => {
    script(`
      add computer A at 100 100
      add computer B at 500 100
      link A B
      ip A 10.0.0.1
      ip B 10.0.0.2
      run ping A B
      move B 700 300
      undo`);
    const before = bare(), history = depth();
    expect(history[1]).toBe(1);
    exec("ping A B");
    exec("pause");
    expect(exec("ip A 10.0.0.1/24").output).toEqual(["Assigned 10.0.0.1/24 to eth0."]);
    expect(state.simulation.status).toBe("paused");
    exec("play");
    finish();
    expect(bare()).toBe(before);
    expect(depth()).toEqual(history);
    expect(exec("why 1").output!.join("\n")).not.toContain("has been edited");
    expect(exec("redo").output).toEqual(["Redone."]);
    expect(at("B")).toEqual([700, 300]);
  });

  it("the same once the run has changed something: the run keeps its one point", () => {
    script(PAIR);
    const cold = networkSnapshot();
    const [before] = depth();
    exec("ping A B");
    while (arp("B") === 0) stepOnce();                           // B has learnt A: the network is no longer the run's snapshot
    exec("pause");
    expect(exec("ip A 10.0.0.1/24").ok).toBe(true);
    comments();
    exec("play");
    finish();
    expect(depth()).toEqual([before + 1, 0]);
    expect(exec("undo").ok).toBe(true);
    expect(networkSnapshot()).toBe(cold);
  });
});

describe("a refused Undo or Redo does not stop a run", () => {
  it("Redo with nothing to redo: the DHCP request carries on, and Undo then takes back only the lease", () => {
    script(DHCP);
    exec("dhcp A");
    exec("pause");
    const stacks = depth();
    expect(exec("redo")).toMatchObject({ ok: false, output: ["Nothing to redo."] });
    expect(redo()).toBe(false);                                  // the shortcut and the ribbon button call this
    expect(state.simulation.status).toBe("paused");
    expect(depth()).toEqual(stacks);
    exec("play");
    finish();
    expect(ip("A")).toBe("10.0.0.50");
    expect(exec("undo").ok).toBe(true);
    expect([ip("A"), at("W")]).toEqual(["", [400, 400]]);
    expect(exec("redo").ok).toBe(true);
    expect(ip("A")).toBe("10.0.0.50");
  });

  it("Undo with nothing to undo leaves a run alone too", () => {
    script(PAIR);
    exec("ping A B");
    exec("pause");
    state.undoStack = [];                                        // as when the history is empty
    expect(undo()).toBe(false);
    expect(state.simulation.status).toBe("paused");
  });

  it("Undo while a run that has changed nothing is paused: the run goes, and the history is as it was before it", () => {
    script(WARM);
    const before = networkSnapshot();
    exec("ping A B");
    exec("pause");
    expect(exec("undo").ok).toBe(true);
    expect(active()).toBe(false);
    expect(networkSnapshot()).toBe(before);
    expect(depth()).toEqual([5, 1]);                             // not a step of the learner's own
    expect(exec("redo").ok).toBe(true);
    expect(at("B")).toEqual([700, 300]);
  });
});

describe("a real edit made while a run is in flight is a step of its own", () => {
  it("a server moved while a DHCP request is paused: one Undo takes back the lease, the next the move", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    exec("pause");                                               // before the Discover is delivered
    expect(exec("move W 600 600").ok).toBe(true);
    exec("play");
    finish();
    expect([ip("A"), at("W")]).toEqual(["10.0.0.50", [600, 600]]);
    expect(depth()).toEqual([before + 2, 0]);

    expect(exec("undo").ok).toBe(true);
    expect([ip("A"), at("W")]).toEqual(["", [600, 600]]);         // the intermediate state: moved, no lease
    expect(exec("undo").ok).toBe(true);
    expect([ip("A"), at("W")]).toEqual(["", [400, 400]]);
    expect(exec("undo").ok).toBe(true);
    expect(at("W")).toEqual([500, 100]);                         // the move made before the run, by itself

    expect(exec("redo").ok).toBe(true);
    expect(exec("redo").ok).toBe(true);
    expect([ip("A"), at("W")]).toEqual(["", [600, 600]]);
    expect(exec("redo").ok).toBe(true);
    expect([ip("A"), at("W")]).toEqual(["10.0.0.50", [600, 600]]);
  });

  it("an edit after the run has begun to change things: still two steps, and the second is the network before the run", () => {
    script(DHCP);
    const cold = networkSnapshot();
    const [before] = depth();
    exec("dhcp A");
    stepOnce(); stepOnce();
    expect(exec("gateway W 10.0.0.254").ok).toBe(true);
    finish();
    expect(ip("A")).toBe("10.0.0.50");
    expect(depth()).toEqual([before + 2, 0]);
    expect(exec("undo").ok).toBe(true);
    expect([ip("A"), dev("W").config.gatewayIpv4Address]).toEqual(["", "10.0.0.254"]);
    expect(exec("undo").ok).toBe(true);
    expect(networkSnapshot()).toBe(cold);
  });

  it("two edits while paused are two steps", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    exec("pause");
    exec("move W 600 600");
    exec("gateway W 10.0.0.254");
    exec("play");
    finish();
    expect(depth()).toEqual([before + 3, 0]);
    exec("undo");
    expect([ip("A"), at("W"), dev("W").config.gatewayIpv4Address]).toEqual(["", [600, 600], "10.0.0.254"]);
    exec("undo");
    expect([at("W"), dev("W").config.gatewayIpv4Address || ""]).toEqual([[600, 600], ""]);
    exec("undo");
    expect(at("W")).toEqual([400, 400]);
  });

  it("an edit, then the run stopped: one step, the edit's", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    exec("pause");
    exec("move W 600 600");
    exec("stop");
    expect(depth()).toEqual([before + 1, 0]);
    exec("undo");
    expect(at("W")).toEqual([400, 400]);
  });

  it("an edit after which the run changes nothing more leaves one step", () => {
    script(WARM);
    exec("ping A B");
    exec("pause");
    exec("move B 600 200");
    exec("play");
    finish();
    expect(depth()).toEqual([6, 0]);                             // a real edit ends the redo branch, as it does without a run
    exec("undo");
    expect(at("B")).toEqual([500, 100]);
  });

  it("Undo while paused after a real edit takes back the edit, and the run with it", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    exec("pause");
    exec("move W 600 600");
    expect(exec("undo").ok).toBe(true);
    expect(active()).toBe(false);
    expect([ip("A"), at("W")]).toEqual(["", [400, 400]]);
    expect(depth()).toEqual([before, 1]);
    expect(exec("redo").ok).toBe(true);
    expect(at("W")).toEqual([600, 600]);
  });

  it("an imported script that edits while a run is paused is one step, before the run's", () => {
    script(DHCP);
    const [before] = depth();
    exec("dhcp A");
    exec("pause");
    runImportedScript("move W 600 600\ngateway W 10.0.0.254");
    exec("play");
    finish();
    expect(depth()).toEqual([before + 2, 0]);
    exec("undo");
    expect([ip("A"), at("W")]).toEqual(["", [600, 600]]);
    exec("undo");
    expect([at("W"), dev("W").config.gatewayIpv4Address || ""]).toEqual([[400, 400], ""]);
  });
});

// Whatever is typed around a run, in whatever order: an Undo that says it undid
// something changed the network or ended a run, and a Redo puts back exactly
// what the Undo took.
describe("random sequences of edits, runs, pauses, Undo and Redo keep the history honest", () => {
  const STEPS: ((pick: (n: number) => number) => string)[] = [
    pick => `ip A 10.0.0.${1 + pick(2)}/24`,
    pick => `move B ${500 + 100 * pick(2)} 100`,
    pick => `gateway B ${["10.0.0.254", "10.0.0.253"][pick(2)]}`,
    () => "ping A B", () => "ping A B",
    () => "pause", () => "play", () => "stop",
    () => "#step", () => "#step", () => "#finish",
    () => "#comments",
    () => "show A",
    () => "undo", () => "undo", () => "redo",
  ];
  for (const seed of Array.from({ length: 24 }, (_, i) => i + 1)) {
    it(`seed ${seed}`, () => {
      let x = seed * 2654435761 >>> 0;
      const pick = (n: number) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return Math.floor(x / 4294967296 * n); };
      script(PAIR);
      const said: string[] = [];
      for (let i = 0; i < 150; i++) {
        const line = STEPS[pick(STEPS.length)](pick);
        said.push(line);
        const wasActive = active(), was = bare(), stacks = depth();
        if (line === "#step") { if (active()) stepOnce(); continue; }
        if (line === "#finish") { finish(); continue; }
        if (line === "#comments") { comments(); expect([bare(), said.slice(-6)]).toEqual([was, said.slice(-6)]); continue; }
        const result = exec(line);
        if (line === "undo" && result.ok) {
          // Never an Undo that does nothing: it changed the network, or it ended a run.
          expect([bare() !== was || (wasActive && !active()), said.slice(-8)]).toEqual([true, said.slice(-8)]);
          if (!wasActive) {
            const undone = bare();
            expect(exec("redo").ok).toBe(true);
            expect([bare() === was, said.slice(-8)]).toEqual([true, said.slice(-8)]);
            expect(exec("undo").ok).toBe(true);
            expect(bare()).toBe(undone);
          }
        }
        if ((line === "undo" || line === "redo") && !result.ok) {
          expect([bare(), depth(), active()]).toEqual([was, stacks, wasActive]);   // a refusal changes nothing, and stops nothing
        }
        if (line === "redo" && result.ok) expect([bare() !== was, said.slice(-8)]).toEqual([true, said.slice(-8)]);
      }
      finish();
    });
  }
});
