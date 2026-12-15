// The physical-network queries (src/topology.ts): real cables only, read from
// data passed in. A drawn line — the stand-in for cables a collapsed LAN or a
// workstation group has hidden — is never part of the network, so nothing that
// reasons about the network may walk one. These tests pin the queries on tiny
// hand-made graphs, with no editor and no global state, and then the first
// rule that was moved onto them (which switches forget what they learnt).
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { isCable, physicalAdjacency, reach, visibleOwner, projectCables, pairKey } from "../src/topology";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state } from "../src/state";
import { runConsoleCommand as exec } from "../src/commands";
import type { Device, Link } from "../src/types";

const device = (id: string, more: Partial<Device> = {}): Device => ({ id, type: "computer", name: id, x: 0, y: 0, width: 10, height: 10, config: {}, ...more } as Device);
const cable = (from: string, to: string, more: Partial<Link> = {}): Link => ({ id: `${from}-${to}`, from, to, ...more });
const line = (from: string, to: string): Link => ({ id: `line:${from}-${to}`, from, to, proxy: true });
const sorted = (ids: Iterable<string>) => [...ids].sort();

describe("the physical graph", () => {
  it("a drawn line is not a cable; a shut or hidden cable still is", () => {
    expect(isCable(cable("a", "b"))).toBe(true);
    expect(isCable(cable("a", "b", { shutdown: true, hidden: true }))).toBe(true);
    expect(isCable(line("a", "b"))).toBe(false);
  });

  it("adjacency follows cables in both directions and never a line", () => {
    const adjacency = physicalAdjacency([cable("a", "b"), cable("b", "c", { shutdown: true }), cable("c", "d", { hidden: true }), line("a", "z"), line("z", "d")]);
    expect(sorted(adjacency.get("b")!)).toEqual(["a", "c"]);
    expect(sorted(adjacency.get("c")!)).toEqual(["b", "d"]);
    expect(adjacency.has("z")).toBe(false);
    expect(adjacency.get("a")).toEqual(["b"]);
  });

  it("reach stops at a device the rule will not expand through, but includes it", () => {
    // a — b — R — c — d, with R a boundary
    const adjacency = physicalAdjacency([cable("a", "b"), cable("b", "R"), cable("R", "c"), cable("c", "d")]);
    const notRouter = (id: string) => id !== "R";
    expect(sorted(reach(["a"], adjacency, notRouter))).toEqual(["R", "a", "b"]);
    expect(sorted(reach(["d"], adjacency, notRouter))).toEqual(["R", "c", "d"]);
    expect(sorted(reach(["R"], adjacency, notRouter))).toEqual(["R"]);            // a start is under the same rule
    expect(sorted(reach(["a", "d"], adjacency, notRouter))).toEqual(["R", "a", "b", "c", "d"]);
    expect(sorted(reach(["x"], adjacency, () => true))).toEqual(["x"]);            // an uncabled device reaches itself
  });

  it("two networks joined only by a drawn line are two networks", () => {
    const adjacency = physicalAdjacency([cable("a", "s1"), cable("b", "s2"), line("g", "s1"), line("g", "s2")]);
    expect(sorted(reach(["s1"], adjacency, () => true))).toEqual(["a", "s1"]);
  });
});

describe("the view of it", () => {
  const map = (...devices: Device[]) => new Map(devices.map(d => [d.id, d]));

  it("a shown device stands for itself; a hidden one is stood for by its outermost shown container", () => {
    const lan = device("lan", { type: "lan" });
    const group = device("group", { type: "group", hidden: true, collapsedBy: "lan" });
    const pc = device("pc", { hidden: true, collapsedBy: "group" });
    const byId = map(lan, group, pc);
    expect(visibleOwner(lan, byId)).toBe(lan);
    expect(visibleOwner(pc, byId)).toBe(lan);
    expect(visibleOwner(undefined, byId)).toBeUndefined();
  });

  it("broken ownership is shown nowhere rather than looping", () => {
    const orphan = device("orphan", { hidden: true });
    const gone = device("gone", { hidden: true, collapsedBy: "missing" });
    const a = device("a", { hidden: true, collapsedBy: "b" }), b = device("b", { hidden: true, collapsedBy: "a" });
    const byId = map(orphan, gone, a, b);
    expect([orphan, gone, a, b].map(d => visibleOwner(d, byId))).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("a cable between shown devices is drawn as itself", () => {
    const { hidden, edges } = projectCables([device("a"), device("b")], [cable("a", "b")]);
    expect(hidden.size).toBe(0);
    expect(edges).toEqual([]);
  });

  it("cables to the same two elements are one line that keeps its cables; a cable inside one container has none", () => {
    const devices = [device("g", { type: "group" }), device("p1", { hidden: true, collapsedBy: "g" }), device("p2", { hidden: true, collapsedBy: "g" }), device("p3", { hidden: true, collapsedBy: "g" }),
      device("s"), device("s2")];
    const links = [cable("p1", "s"), cable("p2", "s"), cable("p3", "s2"), cable("p1", "p2"), cable("s", "s2")];
    const { hidden, edges } = projectCables(devices, links);
    expect(edges.map(e => [pairKey(e.a, e.b), e.cables.map(c => c.id)])).toEqual([[pairKey("g", "s"), ["p1-s", "p2-s"]], [pairKey("g", "s2"), ["p3-s2"]]]);
    expect([...hidden].map(([link, by]) => `${link.id}:${by}`)).toEqual(["p1-s:g", "p2-s:g", "p3-s2:g", "p1-p2:g"]);   // p1-p2 is inside g: hidden, no line
  });

  it("two containers cabled to each other get a line between them", () => {
    const devices = [device("ga", { type: "group" }), device("gb", { type: "group" }), device("a", { hidden: true, collapsedBy: "ga" }), device("b", { hidden: true, collapsedBy: "gb" })];
    const { edges } = projectCables(devices, [cable("a", "b")]);
    expect(edges.map(e => pairKey(e.a, e.b))).toEqual([pairKey("ga", "gb")]);
  });

  it("existing lines are ignored: the projection is derived from cables alone", () => {
    const devices = [device("g", { type: "group" }), device("p", { hidden: true, collapsedBy: "g" }), device("s"), device("t")];
    const { edges } = projectCables(devices, [cable("p", "s"), line("g", "t"), line("g", "s")]);
    expect(edges.map(e => pairKey(e.a, e.b))).toEqual([pairKey("g", "s")]);
  });
});

// Review X1 (the architecture review's first experiment): a workstation group
// holding PCs on two switches that share no cable drew a line to each, and the
// walk that decides which switches forget their learnt MACs followed those
// lines — so an edit on one network emptied the other's table, and its next
// frame flooded to a host that should never have seen it.
describe("which switches forget what they learnt follows cables, not the drawing (X1)", () => {
  beforeAll(() => registerNoopCallbacks());
  beforeEach(() => resetState());
  const named = (name: string) => state.devices.find(d => d.name === name)!;
  const learnt = (name: string) => (named(name).config.macTable || []).filter(e => e.type !== "STATIC").length;
  const build = (grouped: boolean) => {
    for (const line of ["add computer A", "add computer B", "add computer C", "add computer D", "add switch S1", "add switch S2",
      "link A S1", "link B S2", "link C S2", "link D S2", "ip B 10.0.0.1/24", "ip C 10.0.0.2/24", "ip D 10.0.0.3/24",
      ...(grouped ? ["group Lab A B"] : []), "run ping B 10.0.0.2"]) expect([line, exec(line).ok]).toEqual([line, true]);
  };
  const floodsAtS2 = () => state.simulation.log.filter(e => e.deviceName === "S2" && /Flood/.test(e.action)).map(e => e.action);
  const reachedD = () => state.simulation.log.some(e => e.deviceName === "D");

  for (const grouped of [false, true]) {
    it(`${grouped ? "with A and B grouped" : "with separate PCs"}: shutting A's cable on S1 leaves S2's table alone`, () => {
      build(grouped);
      expect(learnt("S2")).toBe(2);
      expect(exec("shut A S1").ok).toBe(true);
      expect(learnt("S2")).toBe(2);
      expect(exec("run ping B 10.0.0.2").ok).toBe(true);
      expect(floodsAtS2()).toEqual([]);
      expect(reachedD()).toBe(false);            // D never sees a frame between B and C
    });
  }

  it("a real cable between the two switches does carry the flush across", () => {
    build(true);
    exec("link S1 S2");
    exec("run ping B 10.0.0.2");
    expect(learnt("S2")).toBe(2);
    exec("shut A S1");
    expect(learnt("S2")).toBe(0);
  });
});
