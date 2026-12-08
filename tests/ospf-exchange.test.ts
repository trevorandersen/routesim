/**
 * OSPF on the wire (src/handlers/ospf.ts): the animated packet exchange —
 * Hellos, the database exchange, link-state requests / updates /
 * acknowledgements and flooding — for every router starting cold and for one
 * router restarting; its end state checked against the database the
 * configuration converges to; the Silent OSPF switch and the learner level
 * that sets its default; the console and router-shell front doors.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runSimulationHeadless, buildOspfEvents, ospfExchangeOutcome, isSilentFrame, stepOnce, stopSimulation } from "../src/engine";
import type { SimResult } from "../src/engine";
import { ospfDatabase, ospfLsaKey, ospfNeighbours } from "../src/ospf";
import { packetColumns, frameLabel, frameGlyph, createOspfFrame, OSPF_ALL_ROUTERS_IP, OSPF_ALL_ROUTERS_MAC, OSPF_DESIGNATED_IP } from "../src/frame";
import { frameMatchesToken } from "../src/packet-filter";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { setLearnerLevel } from "../src/ui";
import { routingPacketsSilentAt } from "../src/levels";
import { buildSettingsQuery, parseSettingsFromUrl } from "../src/settings-url";
import type { OspfPayload, Ipv4Payload, CaptureEntry } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const nameOf = (id: string) => state.devices.find(d => d.id === id)?.name ?? "?";
const script = (text: string) => {
  const rejected = runConsoleScript(text).filter(r => !r.ok);
  expect(rejected).toEqual([]);
};
const ospf = (router: string, ...networks: string[]) => [
  `cli ${router} enable`, `cli ${router} configure terminal`, `cli ${router} router ospf`,
  ...networks.map(n => { const [net, area] = n.split("@"); return `cli ${router} network ${net} area ${area ?? 0}`; }),
  `cli ${router} end`,
].join("\n");
const out = (router: string, line: string) => (exec(`cli ${router} ${line}`).output || []).join("\n");

// Run the exchange headless, keeping its frames.
function exchange(restart?: string): SimResult {
  const setup = buildOspfEvents(restart ? dev(restart) : undefined);
  if (typeof setup === "string") throw new Error(setup);
  return runSimulationHeadless(setup, setup.events[0].fromDeviceId!, "", "ospf", null, "the test", { trace: true });
}
const ospfOf = (row: CaptureEntry) => ((row.frame.payload as Ipv4Payload).payload as OspfPayload);
const packets = (r: SimResult, kind: OspfPayload["packet"]) => r.trace!.filter(row => ospfOf(row).packet === kind);
const logText = (r: SimResult) => r.log.map(e => `${e.deviceName}: ${e.action}`).join("\n");
// What each router ended the run holding / believing.
const lsdbOf = (name: string) => Object.keys(state.simulation.ospfRun!.routers[dev(name).id].lsdb).sort();
const neighbourStates = (name: string) => Object.values(state.simulation.ospfRun!.routers[dev(name).id].neighbours)
  .map(n => `${n.name} ${n.state}`).sort();

// A triangle of routers on direct (point-to-point) cables, all in area 0.
function triangle() {
  script(`
    add router R1 at -300 0
    add router R2 at 0 -200
    add router R3 at 300 0
    link R1 R2
    link R2 R3
    link R1 R3
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R1 R3 ip 10.0.13.1/24
    interface R3 R1 ip 10.0.13.3/24
    ${ospf("R1", "10.0.12.0/24", "10.0.13.0/24")}
    ${ospf("R2", "10.0.12.0/24", "10.0.23.0/24")}
    ${ospf("R3", "10.0.23.0/24", "10.0.13.0/24")}
  `);
}

// Four routers and a PC on one switch: a shared segment, which elects a DR.
function sharedSegment() {
  script(`
    add switch CORE at 0 0
    add router R1 at -300 0
    add router R2 at 300 0
    add router R3 at 0 300
    add router R4 at 0 -300
    add computer PC1 at 300 300
    link R1 CORE
    link R2 CORE
    link R3 CORE
    link R4 CORE
    link PC1 CORE
    interface R1 CORE ip 10.0.0.1/24
    interface R2 CORE ip 10.0.0.2/24
    interface R3 CORE ip 10.0.0.3/24
    interface R4 CORE ip 10.0.0.4/24
    ip PC1 10.0.0.50/24
    ${ospf("R1", "10.0.0.0/24")}
    ${ospf("R2", "10.0.0.0/24")}
    ${ospf("R3", "10.0.0.0/24")}
    ${ospf("R4", "10.0.0.0/24")}
  `);
}

// A chain R1—R2—R3—R4: area 1 on the left, the backbone in the middle, area 2 on the right.
function threeAreas() {
  script(`
    add router R1 at -450 0
    add router R2 at -150 0
    add router R3 at 150 0
    add router R4 at 450 0
    link R1 R2
    link R2 R3
    link R3 R4
    interface R1 R2 ip 10.0.12.1/24
    interface R2 R1 ip 10.0.12.2/24
    interface R2 R3 ip 10.0.23.2/24
    interface R3 R2 ip 10.0.23.3/24
    interface R3 R4 ip 10.0.34.3/24
    interface R4 R3 ip 10.0.34.4/24
    ${ospf("R1", "10.0.12.0/24@1")}
    ${ospf("R2", "10.0.12.0/24@1", "10.0.23.0/24@0")}
    ${ospf("R3", "10.0.23.0/24@0", "10.0.34.0/24@2")}
    ${ospf("R4", "10.0.34.0/24@2")}
  `);
}

describe("OSPF packets — the frames themselves", () => {
  it("an OSPF packet rides IPv4 protocol 89 with TTL 1, and reads as OSPF in the packet list", () => {
    const frame = createOspfFrame("02:00:00:00:00:01", OSPF_ALL_ROUTERS_MAC, "10.0.0.1", OSPF_ALL_ROUTERS_IP,
      { type: "ospf", packet: "hello", routerId: "10.0.0.1", area: 0, network: "10.0.0.0/24", neighbours: [] });
    const ip = frame.payload as Ipv4Payload;
    expect([ip.protocol, ip.ttl, frame.etherType]).toEqual([89, 1, 0x0800]);
    const cols = packetColumns(frame);
    expect(cols).toMatchObject({ src: "10.0.0.1", dst: "224.0.0.5", protocol: "OSPF", tone: "ospf" });
    expect(cols.info).toBe("Hello  Router 10.0.0.1, Area 0.0.0.0, neighbours: none yet");
    expect(frameLabel(frame)).toBe("OSPF Hello");
    expect(frameGlyph(frame)).toBe("O");   // never colour alone
  });

  it("the display filter knows the protocol: ospf matches, and it is not udp, tcp or icmp", () => {
    const frame = createOspfFrame("02:00:00:00:00:01", "02:00:00:00:00:02", "10.0.0.1", "10.0.0.2",
      { type: "ospf", packet: "dbd", routerId: "10.0.0.1", area: 0, init: true, more: true, master: true, seq: 1000, headers: [] });
    const row = { no: 1, step: 1, frame, fromId: "a", toId: "b", fromName: "R1", toName: "R2", linkId: "l", macsec: false };
    expect(frameMatchesToken(row, "ospf")).toBe(true);
    expect(frameMatchesToken(row, "ip")).toBe(true);
    expect(["udp", "tcp", "icmp", "stp"].some(t => frameMatchesToken(row, t))).toBe(false);
    expect(packetColumns(frame).info).toContain("seq 1000 [I, M, MS], no LSAs");
  });
});

describe("OSPF exchange — every router starts cold", () => {
  it("a triangle: Hellos, the database exchange and the updates bring every adjacency to Full", () => {
    triangle();
    const r = exchange();
    expect(r.success).toBe(true);
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, routers: 3, full: 3, expected: 3, lsas: 3, problems: [] });
    // Every router holds every router's LSA, and sees both neighbours Full.
    for (const name of ["R1", "R2", "R3"]) {
      expect(lsdbOf(name)).toEqual(["0|router|10.0.13.1|10.0.13.1", "0|router|10.0.23.2|10.0.23.2", "0|router|10.0.23.3|10.0.23.3"]);
      expect(neighbourStates(name).every(s => s.endsWith(" full"))).toBe(true);
    }
    // All five packet types crossed the wire.
    for (const kind of ["hello", "dbd", "lsr", "lsu", "lsack"] as const) expect(packets(r, kind).length).toBeGreaterThan(0);
  });

  it("the first frames are Hellos to 224.0.0.5 listing no neighbour; the answers list the sender", () => {
    triangle();
    const r = exchange();
    const hellos = packets(r, "hello");
    const first = hellos.filter(row => row.step === 0);
    expect(first.length).toBe(6);   // one per OSPF interface
    for (const row of first) {
      const ip = row.frame.payload as Ipv4Payload;
      expect([ip.dstIp, row.frame.dstMac, ospfOf(row).neighbours]).toEqual([OSPF_ALL_ROUTERS_IP, OSPF_ALL_ROUTERS_MAC, []]);
    }
    const answer = hellos.find(row => nameOf(row.fromDeviceId) === "R2" && nameOf(row.toDeviceId) === "R1" && row.step > 0)!;
    expect(ospfOf(answer).neighbours).toEqual(["10.0.13.1"]);   // R1's router id
    expect(logText(r)).toContain("R2: Hello from R1 (router id 10.0.13.1) on Serial1: a new neighbour in the same subnet (10.0.12.0/24) and area (0.0.0.0) — state Init");
  });

  it("the higher router id is master of the database exchange, and the slave adopts its sequence number", () => {
    triangle();
    const r = exchange();
    const text = logText(r);
    expect(text).toContain("R1: R2 has the higher router id (10.0.23.2 > 10.0.13.1), so it is master");
    expect(text).toContain("R2: R1 also opens as master, but this router has the higher router id");
    // R1 → R2: the slave's description carries the master's sequence number and no MS flag.
    const reply = packets(r, "dbd").find(row => nameOf(row.fromDeviceId) === "R1" && nameOf(row.toDeviceId) === "R2" && !ospfOf(row).init)!;
    const opening = packets(r, "dbd").find(row => nameOf(row.fromDeviceId) === "R2" && nameOf(row.toDeviceId) === "R1" && ospfOf(row).init)!;
    expect(ospfOf(reply).seq).toBe(ospfOf(opening).seq);
    expect(ospfOf(reply).master).toBe(false);
    expect(ospfOf(reply).headers!.map(h => h.id)).toEqual(["10.0.13.1"]);
    // The database exchange is unicast, neighbour to neighbour.
    expect((reply.frame.payload as Ipv4Payload).dstIp).toBe("10.0.12.2");
  });

  it("a router asks only for what it lacks, and an LSA it already holds is acknowledged but not flooded again", () => {
    triangle();
    const r = exchange();
    for (const row of packets(r, "lsr")) expect(ospfOf(row).headers!.every(h => h.advRouter !== ospfOf(row).routerId)).toBe(true);
    const text = logText(r);
    expect(text).toMatch(/Link State Update from R\d: 1 LSA already held, so not flooded again — acknowledging/);
    expect(text).toMatch(/Flooding 1 new LSA out Serial\d to R\d/);
    // Every update is acknowledged.
    expect(packets(r, "lsack").length).toBe(packets(r, "lsu").length);
  });

  it("routers on different links talk at the same time: the exchange runs in rounds, not one frame at a time", () => {
    triangle();
    const r = exchange();
    const rounds = new Set(r.trace!.map(row => row.step)).size;
    expect(r.trace!.length).toBeGreaterThan(40);
    expect(rounds).toBeLessThan(15);
    // A point-to-point link elects nobody: the neighbour table says Full/-.
    expect(ospfNeighbours(dev("R1")).map(n => n.state)).toEqual(["Full/-", "Full/-"]);
    expect(logText(r)).toContain("Serial1 is a point-to-point link (no designated router is elected)");
  });

  it("a shared segment: everyone synchronises with the DR and the backup; two DROthers stay 2-Way", () => {
    sharedSegment();
    const r = exchange();
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, routers: 4, full: 5, expected: 5 });
    expect(neighbourStates("R1")).toEqual(["R2 2-way", "R3 full", "R4 full"]);   // R4 is the DR, R3 the backup
    expect(neighbourStates("R4")).toEqual(["R1 full", "R2 full", "R3 full"]);
    for (const name of ["R1", "R2", "R3", "R4"]) expect(lsdbOf(name).length).toBe(4);
    const text = logText(r);
    expect(text).toContain("Neither is the designated router (10.0.0.4) or the backup on this segment, so they stay 2-Way");
    // A Hello that follows an election names the DR and the backup.
    const later = packets(r, "hello").find(row => (ospfOf(row).neighbours ?? []).length > 0)!;
    expect([ospfOf(later).dr, ospfOf(later).bdr]).toEqual(["10.0.0.4", "10.0.0.3"]);
  });

  it("on a shared segment a DROther floods to the designated routers (224.0.0.6), and the DR passes it on", () => {
    sharedSegment();
    // A second network behind R1, so R1 has something to flood onto the segment.
    script(`
      add router R5 at -600 0
      link R1 R5
      interface R1 R5 ip 10.0.15.1/24
      interface R5 R1 ip 10.0.15.5/24
      cli R1 configure terminal
      cli R1 router ospf
      cli R1 network 10.0.15.0/24 area 0
      cli R1 ospf router-id 1.1.1.1
      cli R1 end
      ${ospf("R5", "10.0.15.0/24")}
    `);
    const r = exchange();
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, routers: 5 });
    const toDesignated = packets(r, "lsu").filter(row => (row.frame.payload as Ipv4Payload).dstIp === OSPF_DESIGNATED_IP);
    expect(toDesignated.length).toBeGreaterThan(0);
    expect(toDesignated.every(row => ospfOf(row).routerId === "1.1.1.1" || ospfOf(row).routerId === "10.0.0.2")).toBe(true);   // only DROthers send there
    const text = logText(r);
    expect(text).toContain("is addressed to the designated routers (224.0.0.6); on Ethernet1 this router is neither the DR nor the backup — ignored");
    expect(text).toMatch(/R4: Flooding \d new LSAs? back out Ethernet1 as the designated router/);
    expect(lsdbOf("R2").length).toBe(5);   // the other DROther got R5's LSA through the DR
  });

  it("a switch floods the routers' multicast, and a host on the segment takes no notice of it", () => {
    sharedSegment();
    const text = logText(exchange());
    expect(text).toMatch(/CORE: Flood OSPF Hello → .*\(multicast\)/);
    expect(text).toContain("PC1: OSPF Hello is OSPF, for the routers on this segment (224.0.0.5) — a host does not listen for it, ignored");
  });

  it("LSAs stay inside their area: an internal router of area 1 never holds the backbone's router LSAs", () => {
    threeAreas();
    exchange();
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, routers: 4, full: 3, expected: 3 });
    const r1 = lsdbOf("R1");
    expect(r1.every(key => key.startsWith("1|"))).toBe(true);
    expect(r1.filter(key => key.includes("|router|")).length).toBe(2);          // R1 and R2, the area's two routers
    expect(r1).toContain("1|summary|10.0.34.0/24|10.0.23.2");                   // the far area, summarised by the ABR
    expect(lsdbOf("R2").some(key => key.startsWith("0|router|"))).toBe(true);  // the ABR holds both areas
  });

  it("the internet edge's default is an external LSA that floods through the whole domain", () => {
    threeAreas();
    script(`
      add internet NET at 450 300
      link R4 NET
      interface R4 NET ip 203.0.113.2/30
    `);
    exchange();
    expect(ospfExchangeOutcome()!.ok).toBe(true);
    for (const name of ["R1", "R2", "R3", "R4"]) expect(lsdbOf(name)).toContain("as|external|0.0.0.0/0|203.0.113.2");
  });

  it("the animated run reaches the same end, stepped one frame at a time", () => {
    const raf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
    try {
      triangle();
      expect(exec("ospf").output!.join(" ")).toContain("OSPF exchange started.");
      let guard = 0;
      while (state.simulation.status !== "done" && guard++ < 500) stepOnce();
      expect(state.simulation.status).toBe("done");
      expect(ospfExchangeOutcome()).toMatchObject({ ok: true, full: 3 });
      expect(state.simulation.capture.every(row => packetColumns(row.frame).protocol === "OSPF")).toBe(true);
      expect(state.simulation.capture.length).toBeGreaterThan(40);
      const result = state.terminal.lines.map(l => l.text).join("\n");   // the terminal on screen: a cold start has no one origin
      expect(result).toContain("OSPF converged: 3 routers, 3 of 3 adjacencies Full, every link-state database synchronised (3 LSAs).");
      // The saved capture is labelled as an OSPF run that succeeded.
      expect(state.savedCaptures[state.savedCaptures.length - 1].label).toMatch(/ospf .*✓$/);
    } finally {
      stopSimulation();
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
    }
  });
});

describe("OSPF exchange — one router restarts", () => {
  it("its neighbours drop it to Init, the adjacencies re-form, and its new LSA floods to every router", () => {
    triangle();
    const cold = exchange();
    const r = exchange("R1");
    expect(r.success).toBe(true);
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, full: 3, expected: 3 });
    const text = logText(r);
    expect(text).toContain("R2: Hello from R1 (router id 10.0.13.1) no longer lists this router (10.0.23.2): it has restarted, so the adjacency drops from Full back to Init");
    // Only R1 opened with a Hello, and the run is shorter than a cold start.
    expect(r.trace!.filter(row => row.step === 0).every(row => nameOf(row.fromDeviceId) === "R1")).toBe(true);
    expect(r.trace!.length).toBeLessThan(cold.trace!.length);
    // R1 comes back with instance 2 of its LSA; every router ends up holding it.
    for (const name of ["R1", "R2", "R3"]) {
      const lsdb = state.simulation.ospfRun!.routers[dev(name).id].lsdb;
      expect(lsdb["0|router|10.0.13.1|10.0.13.1"].seq).toBe(2);
      expect(lsdb["0|router|10.0.23.2|10.0.23.2"].seq).toBe(1);
    }
    // R2 and R3 never lost each other.
    expect(text).not.toMatch(/R3: Hello from R2/);
  });

  it("a router that is not the restarted one's neighbour still receives the new LSA, by flooding", () => {
    threeAreas();
    script(`
      cli R3 configure terminal
      cli R3 router ospf
      cli R3 no network 10.0.34.0/24 area 2
      cli R3 network 10.0.34.0/24 area 0
      cli R3 end
      cli R4 configure terminal
      cli R4 router ospf
      cli R4 no network 10.0.34.0/24 area 2
      cli R4 network 10.0.34.0/24 area 0
      cli R4 end
    `);
    const r = exchange("R2");
    expect(r.success).toBe(true);
    expect(state.simulation.ospfRun!.routers[dev("R4").id].lsdb["0|router|10.0.23.2|10.0.23.2"].seq).toBe(2);
    expect(logText(r)).toMatch(/R3: Flooding \d new LSAs? out Serial2 to R4/);
  });

  it("refuses a device that is not an OSPF router, and says when there is nothing to run", () => {
    triangle();
    script("add computer PC9 at 0 300\nadd router R9 at 0 500");
    expect(buildOspfEvents(dev("PC9"))).toBe("PC9 is not a router.");
    expect(buildOspfEvents(dev("R9"))).toBe("R9 is not running OSPF (or is powered off).");
    resetState();
    expect(buildOspfEvents()).toContain("No router is running OSPF.");
  });
});

describe("OSPF exchange — when it cannot converge, it says why", () => {
  it("an area mismatch: the Hello is ignored with the reason, and no adjacency is expected", () => {
    triangle();
    script(`
      cli R3 configure terminal
      cli R3 router ospf
      cli R3 no network 10.0.13.0/24 area 0
      cli R3 network 10.0.13.0/24 area 1
      cli R3 end
    `);
    const r = exchange();
    expect(logText(r)).toContain("R1: OSPF Hello from R3 (router id 10.0.23.3) on Serial2 ignored — area mismatch (area 0 here, area 1 on R3). No adjacency forms here");
    const outcome = ospfExchangeOutcome()!;
    expect(outcome).toMatchObject({ ok: true, full: 2, expected: 2 });
    expect(outcome.notes.join("\n")).toContain("R1: No adjacency with R3 on Serial2: area mismatch");
  });

  it("a router not running OSPF ignores the Hello; one with no network statement on the link says so", () => {
    triangle();
    script(`
      cli R2 configure terminal
      cli R2 no router ospf
      cli R2 end
      cli R3 configure terminal
      cli R3 router ospf
      cli R3 no network 10.0.13.0/24 area 0
      cli R3 end
    `);
    const text = logText(exchange());
    expect(text).toContain("R2: OSPF Hello from router 10.0.13.1: R2 is not running OSPF, so it does not listen for it — ignored");
    expect(text).toContain("R3: OSPF Hello from R1 (router id 10.0.13.1) on Serial2 ignored — no network statement on R3 covers Serial2 (10.0.13.3)");
    expect(ospfExchangeOutcome()).toMatchObject({ ok: true, expected: 0 });
  });

  it("packets that cannot cross are reported: the adjacency the configuration expects never forms", () => {
    triangle();
    // A must-secure MACsec end facing a bare peer blocks data on R1—R2; the
    // route computation still counts the two as neighbours.
    script("macsec R1 R2 s3cret must");
    const r = exchange();
    expect(r.success).toBe(false);
    const outcome = ospfExchangeOutcome()!;
    expect(outcome.ok).toBe(false);
    expect(outcome.problems).toContain("R1: the adjacency with R2 on Serial1 never started (no Hello arrived) — it should reach Full. R1 ↔ R2 failed MACsec — R1 requires MACsec but R2 has none configured");
    expect(r.diagnosis).toEqual(outcome.problems);
    // The other two adjacencies still formed, and R1 and R2 still share every LSA through R3.
    expect(outcome.full).toBe(2);
    expect(lsdbOf("R1").length).toBe(3);
    const lines = exec("run ospf").output!;
    expect(lines[0]).toMatch(/^ospf: exchange incomplete: 3 routers, 2 of 3 adjacencies Full\. \(\d+ steps\)$/);
    expect(lines.join("\n")).toContain("The routing table is computed from the configuration, not from these packets");
  });
});

describe("the link-state database (ospfDatabase)", () => {
  it("lists a router LSA per router and area, the ABRs' summaries, and who holds each", () => {
    threeAreas();
    const db = ospfDatabase();
    const kinds = db.lsas.map(lsa => `${lsa.area}|${lsa.kind}|${lsa.id}|${lsa.advRouter}`).sort();
    expect(kinds.filter(k => k.includes("|router|")).length).toBe(6);   // R1, R4: one area each; R2, R3: two
    expect(kinds).toContain("0|summary|10.0.12.0/24|10.0.23.2");        // R2 summarises area 1 into the backbone
    expect(kinds).toContain("1|summary|10.0.23.0/24|10.0.23.2");        // … and the backbone into area 1
    expect(kinds).toContain("2|summary|10.0.12.0/24|10.0.34.3");        // R3 carries area 1's network on into area 2
    const held = db.holders.get(dev("R4").id)!;
    expect([...held].every(key => key.startsWith("2|"))).toBe(true);
    // A router LSA lists the networks the router is on, their cost and who it hears there.
    const r2 = db.lsas.find(lsa => lsa.kind === "router" && lsa.area === 0 && lsa.advRouter === "10.0.23.2")!;
    expect(r2.links).toEqual([{ network: "10.0.23.0/24", cost: 10, neighbours: ["10.0.34.3"] }]);
    expect(ospfLsaKey(r2)).toBe("0|router|10.0.23.2|10.0.23.2");
  });

  it("show ip ospf database prints what the router holds, by area", () => {
    threeAreas();
    const text = out("R2", "show ip ospf database");
    expect(text).toContain("OSPF Router with ID (10.0.23.2)");
    expect(text).toContain("Router Link States (Area 0.0.0.0)");
    expect(text).toContain("Router Link States (Area 0.0.0.1)");
    expect(text).toContain("Summary Link States (Area 0.0.0.1)");
    expect(text).toMatch(/10\.0\.23\.0\/24\s+10\.0\.23\.2\s+0x80000001\s+10/);
    expect(out("R2", "sh ip os da")).toContain("Router Link States");   // abbreviates like the rest
    script("add router R9 at 0 400");
    expect(out("R9", "show ip ospf database")).toContain("OSPF is not enabled");
  });
});

describe("the console and the router shell", () => {
  it("run ospf reports the converged exchange; run ospf <router> restarts that one", () => {
    triangle();
    const all = exec("run ospf");
    expect(all.ok).toBe(true);
    expect(all.output![0]).toMatch(/^ospf: converged: 3 routers, 3 of 3 adjacencies Full, every link-state database synchronised \(3 LSAs\)\. \(\d+ steps\)$/);
    const one = exec("run ospf R1");
    expect(one.ok).toBe(true);
    expect(exec("run ospf PC").ok).toBe(false);
    expect(exec("ospf R1 R2").output!.join(" ")).toContain("Usage: ospf");
  });

  it("ospf with nothing to run says how to enable OSPF, and takes no undo point", () => {
    script("add router R1 at 0 0");
    const undoDepth = state.undoStack.length;
    const result = exec("ospf");
    expect(result.ok).toBe(false);
    expect(result.output!.join(" ")).toContain("No router is running OSPF. In a router's terminal: configure terminal, router ospf, network <subnet> area 0.");
    expect(state.undoStack.length).toBe(undoDepth);
  });

  it("clear ip ospf process needs privileged mode and a running OSPF process", () => {
    triangle();
    script("add router R9 at 0 400");
    expect(out("R9", "clear ip ospf process")).toContain("% Privileged mode required");
    exec("cli R9 enable");
    expect(out("R9", "clear ip ospf process")).toContain("% OSPF is not enabled on this router.");
  });
});

describe("Silent OSPF and the learner level", () => {
  const hello = () => createOspfFrame("02:00:00:00:00:01", OSPF_ALL_ROUTERS_MAC, "10.0.0.1", OSPF_ALL_ROUTERS_IP,
    { type: "ospf", packet: "hello", routerId: "10.0.0.1", area: 0, neighbours: [] });

  it("the switch hides OSPF packets and nothing else", () => {
    expect(isSilentFrame(hello())).toBe(false);
    state.options.silentOspf = true;
    expect(isSilentFrame(hello())).toBe(true);
    state.options.silentOspf = false;
    state.options.silentDns = true;
    expect(isSilentFrame(hello())).toBe(false);
  });

  it("a silent animated run still converges and reports, with nothing in the packet list", () => {
    const raf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
    try {
      triangle();
      state.options.silentOspf = true;
      expect(exec("ospf").output!.join(" ")).toContain("Silent OSPF is on, so the packets are not shown");
      let guard = 0;
      while (state.simulation.status !== "done" && guard++ < 500) stepOnce();
      expect(ospfExchangeOutcome()!.ok).toBe(true);
      expect(state.simulation.capture).toEqual([]);
    } finally {
      stopSimulation();
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
    }
  });

  it("the level sets the default: silent at Basic, shown from Intermediate up", () => {
    expect([routingPacketsSilentAt("basic"), routingPacketsSilentAt("intermediate"), routingPacketsSilentAt("advanced")]).toEqual([true, false, false]);
    expect(state.options.silentOspf).toBe(false);   // the default level is Advanced
    setLearnerLevel({ level: "basic" });
    expect(state.options.silentOspf).toBe(true);
    setLearnerLevel({ level: "intermediate" });
    expect(state.options.silentOspf).toBe(false);
  });

  it("the default is only a default: a switch flipped by hand survives until the level changes", () => {
    setLearnerLevel({ level: "basic" });
    state.options.silentOspf = false;                 // the learner turns the packets on
    setLearnerLevel({ level: "basic" });              // the same level again changes nothing
    setLearnerLevel({ securityTrack: false });        // nor does the security track
    expect(state.options.silentOspf).toBe(false);
    setLearnerLevel({ level: "advanced" });
    state.options.silentOspf = true;
    setLearnerLevel({ level: "basic" });
    expect(state.options.silentOspf).toBe(true);
  });

  it("a settings link carries the switch only when it differs from what its level implies", () => {
    setLearnerLevel({ level: "basic" });
    expect(buildSettingsQuery()).toBe("level=basic");
    state.options.silentOspf = false;
    expect(buildSettingsQuery()).toBe("silentospf=0&level=basic");
    setLearnerLevel({ level: "advanced" });
    state.options.silentOspf = true;
    expect(buildSettingsQuery()).toBe("silentospf=1");
    expect(parseSettingsFromUrl("?level=basic&silentospf=0")).toMatchObject({ level: "basic", options: { silentOspf: false } });
  });
});

afterAll(() => resetState());
