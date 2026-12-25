/**
 * The spanning-tree run in the engine (src/stp-run.ts, src/stp.ts): BPDUs as
 * real frames on a clock, one bridge changing its mind at a time, and the tree
 * the rest of the simulator reads kept up with edits made before, during and
 * after. The protocol itself is tests/stp-bridge.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { animationTick, stepOnce, pauseSimulation, resumeSimulation, stopSimulation } from "../src/engine";
import type { SimResult } from "../src/engine";
import { buildConfigPayload, applyConfigWithoutUndo } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { runStpConvergence, networkEdited, isRootBridge, topologyBefore } from "../src/stp";
import { showSwitchSpanningTree } from "../src/terminal/switch";
import { stpHeldText } from "../src/canvas";
import { linkDataBlockReason } from "../src/devices";
import type { ConfigBpdu, Device } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";

const real = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
beforeAll(() => {
  registerNoopCallbacks({ recomputeStp: networkEdited });   // as in the app
  globalThis.requestAnimationFrame = () => 1;               // ticks are delivered by hand
  globalThis.cancelAnimationFrame = () => {};
});
afterAll(() => { globalThis.requestAnimationFrame = real.raf; globalThis.cancelAnimationFrame = real.caf; });
beforeEach(() => resetState());

const TRIANGLE = `
  add switch SW1 at 100 0
  add switch SW2 at 300 0
  add switch SW3 at 200 200
  managed SW1
  managed SW2
  managed SW3
  stp SW1 priority 4096
  stp SW2 priority 8192
  stp SW3 priority 12288
  link SW1 SW2 1 1
  link SW1 SW3 2 1
  link SW2 SW3 2 2
  add computer PC1 at 300 -100
  add computer PC2 at 200 300
  link PC1 SW2 1 3
  link PC2 SW3 1 3
  ip PC1 10.0.0.1/24
  ip PC2 10.0.0.2/24`;
const build = (script: string) => expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
const dev = (name: string): Device => state.devices.find(d => d.name === name)!;
const link = (a: string, b: string) => state.links.find(l => [l.from, l.to].sort().join() === [dev(a).id, dev(b).id].sort().join())!;
const port = (name: string, n: number) => dev(name).config!.stp!.ports![`Ethernet${n}`];
const rootOf = (name: string) => state.devices.find(d => d.config?.stp?.bridgeId === dev(name).config!.stp!.rootId)?.name;
const text = () => state.terminal.lines.map(l => l.text).join("\n");
/** Play the run on screen to its end, a sixtieth of a second at a time. */
function play(limit = 100_000): number {
  let now = performance.now(), ticks = 0;
  while (state.simulation.status === "running" && ticks++ < limit) animationTick(now += 16);
  expect(state.simulation.status).toBe("done");
  return ticks * 16;
}

describe("a spanning-tree run on the canvas", () => {
  it("steps to the frame that changed a switch's mind, and says which it was", () => {
    build(TRIANGLE);
    exec("stp");
    pauseSimulation();
    const said = ["SW1", "SW2", "SW3"].map(name => rootOf(name));
    expect(said).toEqual(["SW1", "SW2", "SW3"]);              // each claims itself, whatever was settled before
    expect(state.links.filter(l => l.stpBlocked).length).toBe(3);   // and nothing may carry data yet
    while (rootOf("SW3") === "SW3") stepOnce();
    const frame = state.simulation.capture.at(-1)!;
    expect(frame.toDeviceId).toBe(dev("SW3").id);
    expect((frame.frame.payload as ConfigBpdu).rootId).toBe(dev("SW1").config!.stp!.bridgeId!);
    expect(frame.at).toBe(10);
    expect(frame.outcome!.map(l => l.text)).toContain("0.01 s: It takes SW1 as the root, at cost 1, through Ethernet1");
    // What it sends next names that frame as its cause.
    const next = state.simulation.transits.filter(t => t.fromDeviceId === dev("SW3").id && t.cause === frame.no);
    expect(next.length).toBeGreaterThan(0);
  });

  it("plays to a settled tree, every state on the way shown, in a watchable time", () => {
    build(TRIANGLE);
    exec("stp");
    const seen = new Set<string>();
    let now = performance.now(), ms = 0;
    while (state.simulation.status === "running") {
      animationTick(now += 16); ms += 16;
      seen.add(`${port("SW3", 1).role} ${port("SW3", 1).state}`);
      for (const t of state.simulation.transits) { expect(t.progress).toBeGreaterThanOrEqual(0); expect(t.progress).toBeLessThanOrEqual(1); }
    }
    expect([...seen]).toEqual(["designated listening", "root listening", "root learning", "root forwarding"]);
    expect(ms).toBeLessThan(30_000);
    expect(text()).toContain("Spanning tree converged: the last change was at 30.02 s");
    expect(text()).toContain("Blocking ports: SW3 Ethernet2 (toward SW2)");
    expect(state.simulation.stpRun).toBeNull();
    expect(state.savedCaptures.length).toBe(1);
  });

  it("headless, animated, stepped and silent runs send the same BPDUs at the same times", () => {
    build(TRIANGLE);
    const wire = (rows: SimResult["trace"]) => rows!.map(r => `${r.at} ${dev("SW1").id === r.fromDeviceId ? 1 : dev("SW2").id === r.fromDeviceId ? 2 : 3} ${JSON.stringify(r.frame.payload)}`);
    const headless = exec("run stp").data as SimResult;
    const log = headless.log.map(l => l.summary);
    exec("stp"); play();
    expect(wire(state.simulation.capture)).toEqual(wire(headless.trace));
    expect(state.simulation.log.map(l => l.summary)).toEqual(log);
    exec("stp"); while (state.simulation.stpRun) stepOnce();
    expect(wire(state.simulation.capture)).toEqual(wire(headless.trace));
    state.options.silentStp = true;
    exec("stp");
    expect(state.simulation.transits).toEqual([]);
    play();
    state.options.silentStp = false;
    expect(state.simulation.capture).toEqual([]);
    expect(state.simulation.log.map(l => l.summary)).toEqual(log);
  });

  it("a slow cable delivers late: the fast way round is heard first", () => {
    build(TRIANGLE);
    link("SW1", "SW3").latency = 500;
    link("SW1", "SW2").latency = link("SW2", "SW3").latency = 1;
    const trace = (exec("run stp").data as SimResult).trace!.filter(r => r.toDeviceId === dev("SW3").id);
    const news = trace.filter(r => (r.frame.payload as ConfigBpdu).rootId === dev("SW1").config!.stp!.bridgeId);
    expect(news[0].fromDeviceId).toBe(dev("SW2").id);       // SW1's news, second hand
    expect([news[0].at, news.find(r => r.fromDeviceId === dev("SW1").id)!.at]).toEqual([2, 500]);
    expect(port("SW3", 1).role).toBe("root");               // but the direct cable still wins once it speaks
  });

  it("pausing holds its clock, and Stop puts the settled tree back", () => {
    build(TRIANGLE);
    exec("stp");
    let now = performance.now();
    for (let i = 0; i < 20; i++) animationTick(now += 16);
    pauseSimulation();
    const at = state.simulation.stpRun!.clock;
    for (let i = 0; i < 20; i++) animationTick(now += 1000);
    expect(state.simulation.stpRun!.clock).toBe(at);
    resumeSimulation();
    animationTick(now += 60_000);                            // the pause is not made up for
    expect(state.simulation.stpRun!.clock).toBe(at);
    stopSimulation();
    expect(state.simulation.stpRun).toBeNull();
    expect(state.links.filter(l => l.stpBlocked)).toEqual([link("SW2", "SW3")]);
    expect((exec("run ping PC1 PC2").data as SimResult).success).toBe(true);
  });

  it("with no BPDU getting across a cable, says the two ends disagree rather than showing the right answer", () => {
    build("add switch SW1 at 0 0\nadd switch SW2 at 200 0\nmanaged SW1\nmanaged SW2\nstp SW1 priority 4096\nlink SW1 SW2");
    link("SW1", "SW2").loss = 100;
    exec("stp");
    play();
    expect(state.simulation.stpOutcome).toMatchObject({ ok: false, roots: ["SW1", "SW2"] });
    expect(text()).toContain("SW1 and SW2 are cabled together but name different roots.");
    expect(text()).toContain("BPDUs were lost on the way");
  });

  it("an edit during a run happens to the switches in it", () => {
    build(TRIANGLE);
    exec("stp");
    while (port("SW3", 1).state !== "forwarding") stepOnce();
    expect(exec("shut SW1 SW3").ok).toBe(true);
    expect(state.simulation.stpRun).not.toBeNull();
    expect(port("SW3", 2)).toMatchObject({ role: "root", state: "listening" });
    expect(dev("SW3").config!.stp!.rootCost).toBe(2);
    expect(stpHeldText(link("SW2", "SW3"))).toBe("listening");
    expect(linkDataBlockReason(link("SW2", "SW3"))).toContain("SW3 Ethernet2 is listening, and not yet forwarding");
    while (state.simulation.stpRun) stepOnce();
    expect(state.simulation.stpOutcome).toMatchObject({ ok: true, blocked: [] });
    expect(state.simulation.log.some(l => l.action.includes("goes down"))).toBe(true);
  });

  it("deleting every switch during a run ends it", () => {
    build("add switch SW1 at 0 0\nadd switch SW2 at 200 0\nmanaged SW1\nmanaged SW2\nlink SW1 SW2");
    exec("stp");
    exec("delete SW1"); exec("delete SW2");
    if (state.simulation.status === "running") play();
    expect(state.simulation.stpRun).toBeNull();
  });
});

describe("stp replay — the last change again, from the tree as it was", () => {
  it("shows the backup path opening after a cable is shut, 30 s later", () => {
    build(TRIANGLE);
    exec("shut SW1 SW3");
    expect(stpHeldText(link("SW2", "SW3"))).toBe("blocked");   // nothing holds it back now
    const r = exec("run stp replay").data as SimResult;
    expect(r.stp).toMatchObject({ ok: true, roots: ["SW1"], blocked: [] });
    const log = r.log.map(l => l.action);
    expect(log[0]).toContain("0.00 s: The cable SW1–SW3 goes down");
    expect(log.some(l => l.includes("0.00 s: Its way to the root SW1 is now at cost 2, through Ethernet2"))).toBe(true);
    expect(log.some(l => l.includes("30.00 s: Ethernet2 is forwarding"))).toBe(true);
    expect(log.some(l => l.includes("claims to be the root"))).toBe(false);   // a repair, not an election
    exec("noshut SW1 SW3");
    const back = exec("run stp replay").data as SimResult;
    expect(back.stp!.blocked).toEqual([{ device: "SW3", port: "Ethernet2", peer: "SW2" }]);
  });

  it("works on the first change after a network is loaded", () => {
    build(TRIANGLE);
    const saved = JSON.parse(JSON.stringify(buildConfigPayload()));
    exec("clear");
    applyConfigWithoutUndo(normaliseConfig(saved));
    expect(exec("run stp replay").ok).toBe(false);
    exec("shut SW1 SW2");
    expect((exec("run stp replay").data as SimResult).log[0].action).toContain("SW1–SW2 goes down");
  });

  it("has nothing to show for a network that has not changed, and a scenario check's what-if is not a change", () => {
    build("add switch SW1 at 0 0\nmanaged SW1");
    expect(exec("stp replay").output!.join()).toContain("no change to replay");
    exec("clear");
    build(TRIANGLE);
    const was = topologyBefore();
    dev("SW2").config!.managed = false;              // as a check's what-if copy does, with no edit hook
    runStpConvergence();
    dev("SW2").config!.managed = true;
    runStpConvergence();
    expect(topologyBefore()).toBe(was);
  });
});

describe("the tree everything else reads", () => {
  it("names the end that blocks", () => {
    build(TRIANGLE);
    expect(stpHeldText(link("SW2", "SW3"))).toBe("blocked at SW3");
    expect(linkDataBlockReason(link("SW2", "SW3"))).toContain("SW3 Ethernet2 is an alternate port");
    expect(showSwitchSpanningTree(dev("SW3"))).toContain("the same root and cost, from a lower bridge ID");
  });

  it("reading it changes nothing", () => {
    build(TRIANGLE);
    exec("stp");
    for (let i = 0; i < 6; i++) stepOnce();
    const before = JSON.stringify([state.devices, state.links, state.simulation.stpRun!.net.now]);
    for (const name of ["SW1", "SW2", "SW3"]) showSwitchSpanningTree(dev(name));
    expect(JSON.stringify([state.devices, state.links, state.simulation.stpRun!.net.now])).toBe(before);
  });

  it("a new root moves the data path, so stale addresses are forgotten and the next ping gets through", () => {
    build(TRIANGLE);
    expect((exec("run ping PC1 PC2").data as SimResult).success).toBe(true);
    expect(dev("SW1").config!.macTable!.length).toBeGreaterThan(0);
    exec("stp SW3 priority 0");
    expect(isRootBridge(dev("SW3"))).toBe(true);
    expect((exec("run ping PC1 PC2").data as SimResult).success).toBe(true);
    exec("stp SW3 priority 12288");
    expect((exec("run ping PC1 PC2").data as SimResult).success).toBe(true);
  });

  it("two joined switches with one bridge ID are named, not run", () => {
    build("add switch SW1 at 0 0\nadd switch SW2 at 200 0\nmanaged SW1\nmanaged SW2\nlink SW1 SW2");
    dev("SW2").config!.macAddress = dev("SW1").config!.macAddress;
    const r = exec("run stp");
    expect(r.ok).toBe(false);
    expect(r.output!.join()).toContain("SW1 and SW2 have the same bridge ID");
  });

  it("a chain of 25 switches carries data as before, but its far end cannot keep the root, and the run says why", () => {
    const n = 25;
    build([
      ...Array.from({ length: n }, (_, i) => `add switch S${i} at ${i * 80} 0\nmanaged S${i}\nstp S${i} priority ${i ? 32768 : 4096}`),
      ...Array.from({ length: n - 1 }, (_, i) => `link S${i} S${i + 1}`),
      `add computer PC1 at 0 100\nadd computer PC2 at 2000 100\nlink PC1 S0\nlink PC2 S${n - 1}\nip PC1 10.0.0.1/24\nip PC2 10.0.0.2/24`,
    ].join("\n"));
    expect((exec("run ping PC1 PC2").data as SimResult).success).toBe(true);
    const r = exec("run stp").data as SimResult;
    expect(r.success).toBe(false);
    expect(r.diagnosis[0]).toStartWith("S19 is too far from the root.");
  });
});
