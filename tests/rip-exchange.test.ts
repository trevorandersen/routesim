/**
 * RIP on the wire (src/handlers/rip.ts): the animated packet exchange — the
 * Request a router sends when it starts, the Responses that answer it, and the
 * triggered updates that carry each change one hop further — for every router
 * starting cold and for one router restarting; its end state checked against
 * the tables the configuration converges to (runRipConvergence); the Silent
 * RIP switch and the learner level that sets its default; the console front
 * door.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runSimulationHeadless, buildRipEvents, ripExchangeOutcome, isSilentFrame, stepOnce, stopSimulation, runRipConvergence } from "../src/engine";
import type { SimResult } from "../src/engine";
import { packetColumns, frameLabel, frameGlyph, frameColor, createRipFrame, RIP_GROUP_IP, RIP_GROUP_MAC } from "../src/frame";
import { frameMatchesToken } from "../src/packet-filter";
import { applicationOf } from "../src/transport/wire";
import { renderFramePanel } from "../src/inspector";
import { originReason } from "../src/explain";
import { dom } from "../src/dom";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { setLearnerLevel } from "../src/ui";
import { buildSettingsQuery, parseSettingsFromUrl } from "../src/settings-url";
import type { RipPayload, Ipv4Payload, CaptureEntry } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";
import { ripStress } from "./bench-fixtures";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const nameOf = (id: string) => state.devices.find(d => d.id === id)?.name ?? "?";
const script = (text: string) => {
  const rejected = runConsoleScript(text).filter(r => !r.ok);
  expect(rejected).toEqual([]);
};
const rip = (router: string, ...networks: string[]) => [
  `cli ${router} enable`, `cli ${router} configure terminal`, `cli ${router} router rip`,
  ...networks.map(n => `cli ${router} network ${n}`),
  `cli ${router} end`,
].join("\n");

// Run the exchange headless, keeping its frames.
function exchange(restart?: string): SimResult {
  const setup = buildRipEvents(restart ? dev(restart) : undefined);
  if (typeof setup === "string") throw new Error(setup);
  return runSimulationHeadless(setup, setup.events[0].fromDeviceId!, "", "rip", null, "the test", { trace: true });
}
const ripOf = (row: CaptureEntry) => (applicationOf(row.frame.payload as Ipv4Payload) as RipPayload);
const ipOf = (row: CaptureEntry) => row.frame.payload as Ipv4Payload;
const logText = (r: SimResult) => r.log.map(e => `${e.deviceName}: ${e.action}`).join("\n");
// What a router ended the run having learned: "network metric", sorted.
const learnedOf = (name: string) => Object.values(state.simulation.ripRun!.routers[dev(name).id])
  .map(route => `${route.network} ${route.metric}`).sort();
// What the configuration converges to, in the same form.
const computedOf = (name: string) => {
  runRipConvergence();
  return (dev(name).config.rip?.learnedRoutes ?? []).map(route => `${route.network} ${route.metric}`).sort();
};

// A chain R1—R2—R3—R4 with a LAN at each end (a PC on the left one).
function chain() {
  script(`
    add router R1 at -450 0
    add router R2 at -150 0
    add router R3 at 150 0
    add router R4 at 450 0
    add switch SW1 at -650 0
    add computer PC1 at -850 0
    add switch SW4 at 650 0
    link R1 R2
    link R2 R3
    link R3 R4
    link R1 SW1
    link PC1 SW1
    link R4 SW4
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R3 R4 ip 10.0.34.3/24
    interface R4 R3 ip 10.0.34.4/24
    interface R1 SW1 ip 10.1.0.1/24
    interface R4 SW4 ip 10.4.0.1/24
    ip PC1 10.1.0.10/24
    ${rip("R1", "10.0.12.0/24", "10.1.0.0/24")}
    ${rip("R2", "10.0.12.0/24", "10.0.23.0/24")}
    ${rip("R3", "10.0.23.0/24", "10.0.34.0/24")}
    ${rip("R4", "10.0.34.0/24", "10.4.0.0/24")}
  `);
}

// A triangle of routers, each with a LAN: two paths to everything.
function triangle() {
  script(`
    add router R1 at -300 0
    add router R2 at 0 -200
    add router R3 at 300 0
    add switch SW1 at -500 0
    add switch SW2 at 0 -400
    add switch SW3 at 500 0
    link R1 R2
    link R2 R3
    link R1 R3
    link R1 SW1
    link R2 SW2
    link R3 SW3
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R1 R3 ip 10.0.13.1/24
    interface R3 R1 ip 10.0.13.3/24
    interface R1 SW1 ip 10.1.0.1/24
    interface R2 SW2 ip 10.2.0.1/24
    interface R3 SW3 ip 10.3.0.1/24
    ${rip("R1", "10.0.12.0/24", "10.0.13.0/24", "10.1.0.0/24")}
    ${rip("R2", "10.0.12.0/24", "10.0.23.0/24", "10.2.0.0/24")}
    ${rip("R3", "10.0.23.0/24", "10.0.13.0/24", "10.3.0.0/24")}
  `);
}

// Three routers on one core switch, each with a LAN behind it.
function sharedSegment() {
  script(`
    add switch CORE at 0 0
    add router R1 at -300 0
    add router R2 at 300 0
    add router R3 at 0 300
    add switch SW1 at -500 0
    add switch SW2 at 500 0
    add switch SW3 at 0 500
    link R1 CORE
    link R2 CORE
    link R3 CORE
    link R1 SW1
    link R2 SW2
    link R3 SW3
    interface R1 CORE ip 10.0.0.1/24
    interface R2 CORE ip 10.0.0.2/24
    interface R3 CORE ip 10.0.0.3/24
    interface R1 SW1 ip 10.1.0.1/24
    interface R2 SW2 ip 10.2.0.1/24
    interface R3 SW3 ip 10.3.0.1/24
    ${rip("R1", "10.0.0.0/24", "10.1.0.0/24")}
    ${rip("R2", "10.0.0.0/24", "10.2.0.0/24")}
    ${rip("R3", "10.0.0.0/24", "10.3.0.0/24")}
  `);
}

describe("RIP packets", () => {
  const request = () => createRipFrame("02:00:00:00:00:01", RIP_GROUP_MAC, "10.0.0.1", RIP_GROUP_IP, { type: "rip", command: "request", routes: [] });
  const response = (triggered = false) => createRipFrame("02:00:00:00:00:01", "02:00:00:00:00:02", "10.0.0.1", "10.0.0.2",
    { type: "rip", command: "response", triggered, routes: [{ network: "10.1.0.0/24", metric: 1 }, { network: "0.0.0.0/0", metric: 2 }] });

  it("ride UDP to the RIP routers' group with TTL 1, so they never leave the segment", () => {
    const frame = request();
    const ipv4 = frame.payload as Ipv4Payload;
    expect(frame.dstMac).toBe("01:00:5E:00:00:09");
    expect(ipv4).toMatchObject({ dstIp: "224.0.0.9", protocol: 17, ttl: 1 });
  });

  it("read as RIPv2 in the packet list, with a glyph as well as a colour", () => {
    expect(packetColumns(request())).toMatchObject({ protocol: "RIPv2", info: "Request  whole routing table", tone: "rip" });
    expect(packetColumns(response()).info).toBe("Response  2 routes: 10.1.0.0/24 metric 1, default (0.0.0.0/0) metric 2");
    expect(packetColumns(response(true)).info).toStartWith("Response (triggered update)  2 routes:");
    expect([frameLabel(request()), frameLabel(response())]).toEqual(["RIP Request", "RIP Response"]);
    expect(frameGlyph(request())).toBe("R");
    expect(frameColor(request())).toBe("#c08457");
  });

  it("match the rip and udp filter tokens, and no other protocol's", () => {
    const row = { no: 1, step: 0, frame: request(), fromId: "a", toId: "b", fromName: "R1", toName: "R2", linkId: "l", macsec: false };
    expect(frameMatchesToken(row, "rip")).toBe(true);
    expect(frameMatchesToken(row, "udp")).toBe(true);
    expect(frameMatchesToken(row, "ip")).toBe(true);
    expect(frameMatchesToken(row, "ospf")).toBe(false);
    expect(frameMatchesToken(row, "dns")).toBe(false);
  });
});

describe("RIP packets in the frame inspector", () => {
  it("a Response lists its command, ports and one row per route", () => {
    renderFramePanel(createRipFrame("02:00:00:00:00:01", RIP_GROUP_MAC, "10.0.0.1", RIP_GROUP_IP,
      { type: "rip", command: "response", triggered: true, routes: [{ network: "10.1.0.0/24", metric: 2 }, { network: "0.0.0.0/0", metric: 3 }] }));
    const html = dom.detailsPanel.innerHTML;
    expect(html).toContain("17 (UDP)");
    expect(html).toContain("520 (RIP)");
    expect(html).toContain("2 (Response) — a triggered update: only the routes that changed");
    expect(html).toContain("<th>Route 1</th><td>10.1.0.0/24 metric 2</td>");
    expect(html).toContain("<th>Route 2</th><td>default (0.0.0.0/0) metric 3</td>");
  });

  it("the opening Request has a reason for the Why? chain", () => {
    expect(originReason(createRipFrame("02:00:00:00:00:01", RIP_GROUP_MAC, "10.0.0.1", RIP_GROUP_IP, { type: "rip", command: "request", routes: [] })))
      .toBe("RIP starts on this interface (a network statement covers it) — multicasting a Request to 224.0.0.9 to ask the RIP routers on the segment for their routing tables");
  });

  it("a Request says what it asks for", () => {
    renderFramePanel(createRipFrame("02:00:00:00:00:01", RIP_GROUP_MAC, "10.0.0.1", RIP_GROUP_IP, { type: "rip", command: "request", routes: [] }));
    expect(dom.detailsPanel.innerHTML).toContain("<th>Asks for</th><td>the whole routing table</td>");
  });
});

describe("RIP exchange — every router starts cold", () => {
  it("ends with the tables the configuration converges to", () => {
    chain();
    const r = exchange();
    expect(r.success).toBe(true);
    expect(ripExchangeOutcome()).toMatchObject({ ok: true, routers: 4, learned: 12, expected: 12, problems: [] });
    for (const name of ["R1", "R2", "R3", "R4"]) expect(learnedOf(name)).toEqual(computedOf(name));
    expect(learnedOf("R1")).toEqual(["10.0.23.0/24 1", "10.0.34.0/24 2", "10.4.0.0/24 3"]);
  });

  it("opens with a Request from every RIP interface, answered directly by each neighbour", () => {
    chain();
    const r = exchange();
    const opening = r.trace!.filter(row => row.step === 0);
    expect(opening.every(row => ripOf(row).command === "request" && ipOf(row).dstIp === RIP_GROUP_IP)).toBe(true);
    expect(opening.map(row => `${nameOf(row.fromDeviceId)}>${nameOf(row.toDeviceId)}`).sort())
      .toEqual(["R1>R2", "R1>SW1", "R2>R1", "R2>R3", "R3>R2", "R3>R4", "R4>R3", "R4>SW4"]);
    // The answer is unicast to the asker and carries the whole table.
    const answer = r.trace!.find(row => ripOf(row).command === "response" && !ripOf(row).triggered && nameOf(row.fromDeviceId) === "R1")!;
    expect(ipOf(answer).dstIp).toBe("10.0.12.2");
    expect(ripOf(answer).routes).toEqual([{ network: "10.0.12.0/24", metric: 1 }, { network: "10.1.0.0/24", metric: 1 }]);
    expect(logText(r)).toContain("R1: Request from R2 (10.0.12.2) on Serial1: it asks for the whole routing table — answering it directly with 2 routes (10.0.12.0/24, 10.1.0.0/24)");
  });

  it("news travels one hop per triggered update, each a hop further away", () => {
    chain();
    const r = exchange();
    // R4's LAN: R3 hears it from R4 at 1, tells R2 (2), who tells R1 (3).
    const carrying = r.trace!.filter(row => ripOf(row).triggered && dev(nameOf(row.fromDeviceId)).type === "router"
      && ripOf(row).routes.some(e => e.network === "10.4.0.0/24"));
    expect(carrying.map(row => `${nameOf(row.fromDeviceId)}>${nameOf(row.toDeviceId)} ${ripOf(row).routes.find(e => e.network === "10.4.0.0/24")!.metric}`))
      .toEqual(["R3>R2 2", "R2>R1 3", "R1>SW1 4"]);
    expect(carrying.every(row => ipOf(row).dstIp === RIP_GROUP_IP)).toBe(true);
    const steps = carrying.map(row => row.step);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(new Set(steps).size).toBe(3);
    const text = logText(r);
    expect(text).toContain("R2: Triggered update from R3 on Serial2 (1 route): installed 10.4.0.0/24 (metric 2) via 10.0.23.3");
    expect(text).toContain("R2: The table changed, so R2 tells its neighbours at once (a triggered update, to 224.0.0.9): 1 changed route out Serial1, each one hop further; nothing out Serial2 — the route was learned there (split horizon)");
  });

  it("split horizon: a route is never advertised back out the interface it was learned on", () => {
    chain();
    const r = exchange();
    for (const row of r.trace!) {
      if (nameOf(row.fromDeviceId) !== "R2" || nameOf(row.toDeviceId) !== "R3") continue;
      // R2 learned R3's and R4's networks on the link to R3: they never go back that way.
      expect(ripOf(row).routes.map(e => e.network)).not.toContain("10.4.0.0/24");
      expect(ripOf(row).routes.map(e => e.network)).not.toContain("10.0.34.0/24");
    }
  });

  it("runs in rounds: routers on different links talk at the same time", () => {
    chain();
    const r = exchange();
    const steps = [...new Set(r.trace!.map(row => row.step))];
    expect(steps.length).toBeLessThan(8);                            // a handful of rounds, not one step per frame
    expect(r.trace!.filter(row => row.step === steps[1]).length).toBeGreaterThan(4);
  });

  it("a shorter path replaces a longer one, and an equal one changes nothing", () => {
    triangle();
    const r = exchange();
    expect(ripExchangeOutcome()!.ok).toBe(true);
    for (const name of ["R1", "R2", "R3"]) expect(learnedOf(name)).toEqual(computedOf(name));
    // Every LAN is one hop from every other router: nothing is learned at metric 2.
    expect(learnedOf("R1")).toEqual(["10.0.23.0/24 1", "10.2.0.0/24 1", "10.3.0.0/24 1"]);
    expect(logText(r)).toMatch(/already known at an equal or better metric/);
  });

  it("matches the computed tables on rings with cross-links of every size from 4 to 10 routers", () => {
    for (let n = 4; n <= 10; n++) {
      resetState();
      const topo = ripStress(n);
      state.devices = topo.devices as typeof state.devices;
      state.links = topo.links as typeof state.links;
      const r = exchange();
      const outcome = ripExchangeOutcome()!;
      expect(outcome.problems, `${n} routers`).toEqual([]);
      expect(r.success, `${n} routers`).toBe(true);
      expect(outcome.learned).toBe(outcome.expected);
      expect(outcome.expected).toBeGreaterThan(n * 3);
    }
  });

  it("on a shared segment every router hears every other, through the switch", () => {
    sharedSegment();
    const r = exchange();
    expect(ripExchangeOutcome()).toMatchObject({ ok: true, routers: 3, learned: 6, expected: 6 });
    expect(learnedOf("R1")).toEqual(["10.2.0.0/24 1", "10.3.0.0/24 1"]);
    expect(logText(r)).toContain("CORE: Flood RIP Request → Ethernet2, Ethernet3 (multicast)");
    // A route learned from one router on the segment is not offered back onto it.
    expect(r.trace!.filter(row => ripOf(row).triggered && nameOf(row.toDeviceId) === "CORE")).toEqual([]);
  });

  it("a host on the LAN hears the multicast and takes no notice", () => {
    chain();
    const text = logText(exchange());
    expect(text).toContain("SW1: Flood RIP Request → Ethernet2 (multicast)");
    expect(text).toContain("PC1: RIP Request is RIP, for the routers on this segment (224.0.0.9, UDP port 520) — a host does not listen for it, ignored");
  });

  it("the internet edge originates a default; another edge keeps its own", () => {
    chain();
    script(`
      add internet NET at 0 300
      link R1 NET
      link R2 NET
      interface R1 NET ip 198.51.100.2/30
      interface R2 NET ip 203.0.113.2/30
    `);
    const r = exchange();
    expect(ripExchangeOutcome()!.ok).toBe(true);
    for (const name of ["R1", "R2", "R3", "R4"]) expect(learnedOf(name)).toEqual(computedOf(name));
    // R3 and R4 learn a way out, one hop further each; neither edge takes the other's.
    expect(learnedOf("R3")).toContain("0.0.0.0/0 1");
    expect(learnedOf("R4")).toContain("0.0.0.0/0 2");
    for (const edge of ["R1", "R2"]) expect(learnedOf(edge).some(route => route.startsWith("0.0.0.0/0"))).toBe(false);
    expect(logText(r)).toContain("the default route ignored — this router has its own way out to the internet");
  });

  it("the animated run reaches the same end, stepped one frame at a time", () => {
    const raf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
    try {
      chain();
      expect(exec("rip").output!.join(" ")).toContain("RIP exchange started.");
      let guard = 0;
      while (state.simulation.status !== "done" && guard++ < 500) stepOnce();
      expect(state.simulation.status).toBe("done");
      expect(ripExchangeOutcome()).toMatchObject({ ok: true, learned: 12 });
      expect(state.simulation.capture.every(row => packetColumns(row.frame).protocol === "RIPv2")).toBe(true);
      expect(state.simulation.capture.length).toBeGreaterThan(20);
      const result = state.terminal.lines.map(l => l.text).join("\n");   // the terminal on screen: a cold start has no one origin
      expect(result).toContain("RIP converged: 4 routers, 12 routes learned — every routing table matches the one computed from the configuration.");
      expect(state.savedCaptures[state.savedCaptures.length - 1].label).toMatch(/rip .*✓$/);
    } finally {
      stopSimulation();
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
    }
  });
});

describe("RIP exchange — one router restarts", () => {
  it("it alone asks, and its neighbours' answers rebuild its table in one exchange", () => {
    chain();
    const cold = exchange();
    const r = exchange("R2");
    expect(r.success).toBe(true);
    expect(ripExchangeOutcome()!.ok).toBe(true);
    expect(r.trace!.filter(row => row.step === 0).every(row => nameOf(row.fromDeviceId) === "R2" && ripOf(row).command === "request")).toBe(true);
    expect(r.trace!.length).toBeLessThan(cold.trace!.length);
    expect(learnedOf("R2")).toEqual(computedOf("R2"));
    expect(learnedOf("R2")).toEqual(["10.0.34.0/24 1", "10.1.0.0/24 1", "10.4.0.0/24 2"]);
  });

  it("a neighbour leaves out what it learned through the restarted router, and says so", () => {
    chain();
    const r = exchange("R2");
    const fromR1 = r.trace!.find(row => nameOf(row.fromDeviceId) === "R1" && ripOf(row).command === "response")!;
    expect(ripOf(fromR1).routes.map(e => e.network)).toEqual(["10.0.12.0/24", "10.1.0.0/24"]);
    expect(logText(r)).toContain("R1: Request from R2 (10.0.12.2) on Serial1: it asks for the whole routing table — answering it directly with 2 routes (10.0.12.0/24, 10.1.0.0/24); 3 routes learned on Serial1 itself are left out (split horizon: a route is never advertised back the way it came)");
    // The others already hold what R2 then passes on.
    expect(logText(r)).toMatch(/R3: Triggered update from R2 on Serial1 \(1 route\): 1 route already known at an equal or better metric — the table is unchanged/);
  });

  it("refuses a device that is not a RIP router, and says when there is nothing to run", () => {
    chain();
    script("add router R9 at 0 500");
    expect(buildRipEvents(dev("PC1"))).toBe("PC1 is not a router.");
    expect(buildRipEvents(dev("R9"))).toBe("R9 is not running RIP (or is powered off).");
    resetState();
    expect(buildRipEvents()).toContain("No router is running RIP.");
  });
});

describe("RIP exchange — what stops it, and what it says", () => {
  it("a router not running RIP ignores the Request; one with no network statement on the link says so", () => {
    chain();
    script(`
      cli R2 configure terminal
      cli R2 no router rip
      cli R2 end
      cli R3 configure terminal
      cli R3 router rip
      cli R3 no network 10.0.34.0/24
      cli R3 end
    `);
    const text = logText(exchange());
    expect(text).toContain("R2: RIP Request from 10.0.12.1: R2 is not running RIP, so nothing listens on UDP port 520 — ignored");
    expect(text).toContain("R3: RIP Request from R4 on Serial2 ignored — RIP is not enabled on Serial2: no network statement covers its address 10.0.34.3");
    // The configuration converges to the same nothing, so the exchange is complete.
    expect(ripExchangeOutcome()).toMatchObject({ ok: true, expected: 0 });
    expect(exec("run rip").output![0]).toMatch(/^rip: 3 routers asked for routes, and none had anything to learn/);
  });

  it("a passive interface neither sends nor listens", () => {
    chain();
    script(`
      cli R2 configure terminal
      cli R2 router rip
      cli R2 passive-interface Serial2
      cli R2 end
    `);
    const r = exchange();
    expect(r.trace!.some(row => nameOf(row.fromDeviceId) === "R2" && nameOf(row.toDeviceId) === "R3")).toBe(false);
    expect(logText(r)).toContain("R2: RIP Request from R3 on Serial2 ignored — Serial2 is a passive interface, so RIP neither sends nor listens there");
    expect(ripExchangeOutcome()!.ok).toBe(true);
    for (const name of ["R1", "R2", "R3", "R4"]) expect(learnedOf(name)).toEqual(computedOf(name));
    expect(learnedOf("R1")).toEqual(["10.0.23.0/24 1"]);
  });

  it("packets that cannot cross are reported: the route the configuration expects is never learned", () => {
    chain();
    // A must-secure MACsec end facing a bare peer blocks data on R3—R4; the
    // route computation still exchanges across that cable.
    script("macsec R3 R4 s3cret must");
    const r = exchange();
    expect(r.success).toBe(false);
    const outcome = ripExchangeOutcome()!;
    expect(outcome.ok).toBe(false);
    expect(outcome.problems).toContain("R1: never learned 1 route it should (10.4.0.0/24)");
    expect(outcome.problems).toContain("R4: never learned 3 routes it should (10.0.23.0/24, 10.0.12.0/24, 10.1.0.0/24). R3 ↔ R4 failed MACsec — R3 requires MACsec but R4 has none configured");
    expect(r.diagnosis).toEqual(outcome.problems);
    expect(outcome.learned).toBeLessThan(outcome.expected);
    const lines = exec("run rip").output!;
    expect(lines[0]).toMatch(/^rip: exchange incomplete: 4 routers, \d+ of 12 routes learned\. \(\d+ steps\)$/);
    expect(lines.join("\n")).toContain("The routing table is computed from the configuration, not from these packets");
  });

  it("a longer way round is named when the update with the shorter path never arrives", () => {
    triangle();
    script("macsec R1 R2 s3cret must");
    exchange();
    const outcome = ripExchangeOutcome()!;
    expect(outcome.ok).toBe(false);
    expect(outcome.problems.join("\n")).toContain("R1: holds 10.2.0.0/24 at metric 2 (the best path is 1) — the update carrying the shorter path never arrived");
  });
});

describe("the console", () => {
  it("run rip reports the converged exchange; run rip <router> restarts that one", () => {
    chain();
    const all = exec("run rip");
    expect(all.ok).toBe(true);
    expect(all.output![0]).toMatch(/^rip: converged: 4 routers, 12 routes learned — every routing table matches the one computed from the configuration\. \(\d+ steps\)$/);
    expect(exec("run rip R2").ok).toBe(true);
    expect(exec("run rip PC1").ok).toBe(false);
    expect(exec("rip R1 R2").output!.join(" ")).toContain("Usage: rip");
  });

  it("rip with nothing to run says how to enable RIP, and takes no undo point", () => {
    script("add router R1 at 0 0");
    const undoDepth = state.undoStack.length;
    const result = exec("rip");
    expect(result.ok).toBe(false);
    expect(result.output!.join(" ")).toContain("No router is running RIP. In a router's terminal: configure terminal, router rip, network <subnet>.");
    expect(state.undoStack.length).toBe(undoDepth);
  });

  it("the exchange leaves the routing table to the configuration", () => {
    chain();
    const before = computedOf("R1");
    exchange("R1");
    expect((dev("R1").config.rip?.learnedRoutes ?? []).map(route => `${route.network} ${route.metric}`).sort()).toEqual(before);
  });
});

describe("Silent RIP and the learner level", () => {
  const request = () => createRipFrame("02:00:00:00:00:01", RIP_GROUP_MAC, "10.0.0.1", RIP_GROUP_IP, { type: "rip", command: "request", routes: [] });

  it("the switch hides RIP packets and nothing else", () => {
    expect(isSilentFrame(request())).toBe(false);
    state.options.silentRip = true;
    expect(isSilentFrame(request())).toBe(true);
    state.options.silentRip = false;
    state.options.silentOspf = true;
    state.options.silentDns = true;
    expect(isSilentFrame(request())).toBe(false);
  });

  it("a silent animated run still converges and reports, with nothing in the packet list", () => {
    const raf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
    try {
      chain();
      state.options.silentRip = true;
      expect(exec("rip").output!.join(" ")).toContain("Silent RIP is on, so the packets are not shown");
      let guard = 0;
      while (state.simulation.status !== "done" && guard++ < 500) stepOnce();
      expect(ripExchangeOutcome()!.ok).toBe(true);
      expect(state.simulation.capture).toEqual([]);
    } finally {
      stopSimulation();
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
    }
  });

  it("the level sets the default with Silent OSPF's: silent at Basic, shown from Intermediate up", () => {
    expect(state.options.silentRip).toBe(false);   // the default level is Advanced
    setLearnerLevel({ level: "basic" });
    expect([state.options.silentRip, state.options.silentOspf]).toEqual([true, true]);
    setLearnerLevel({ level: "intermediate" });
    expect([state.options.silentRip, state.options.silentOspf]).toEqual([false, false]);
  });

  it("the default is only a default: a switch flipped by hand survives until the level changes", () => {
    setLearnerLevel({ level: "basic" });
    state.options.silentRip = false;                  // the learner turns the packets on
    setLearnerLevel({ level: "basic" });              // the same level again changes nothing
    setLearnerLevel({ securityTrack: false });        // nor does the security track
    expect(state.options.silentRip).toBe(false);
    expect(state.options.silentOspf).toBe(true);      // and the two switches are independent
  });

  it("a settings link carries the switch only when it differs from what its level implies", () => {
    setLearnerLevel({ level: "basic" });
    expect(buildSettingsQuery()).toBe("level=basic");
    state.options.silentRip = false;
    expect(buildSettingsQuery()).toBe("silentrip=0&level=basic");
    setLearnerLevel({ level: "advanced" });
    state.options.silentRip = true;
    expect(buildSettingsQuery()).toBe("silentrip=1");
    expect(parseSettingsFromUrl("?level=basic&silentrip=0")).toMatchObject({ level: "basic", options: { silentRip: false } });
  });
});

afterAll(() => resetState());
