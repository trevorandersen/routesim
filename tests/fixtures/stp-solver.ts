/**
 * The graph solver src/stp.ts used until bridges elected their own root: it
 * sees every bridge and cable at once and works the tree out directly. Kept
 * only to check settled trees against (tests/stp-bridge.test.ts); nothing in
 * src/ may use it, or the check would be of a thing against itself.
 */
import type { StpTopology, WireEnd } from "../../src/stp-network";

export interface SolvedBridge { root: string; cost: number; roles: Record<number, "root" | "designated" | "alternate"> }

export function solveSpanningTree({ bridges, wires }: StpTopology): Map<string, SolvedBridge> {
  const lower = (x: string, y: string) => {
    const a = bridges.get(x)!, b = bridges.get(y)!;
    return a.priority !== b.priority ? a.priority - b.priority : a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0;
  };
  const next = new Map<string, { own: WireEnd; far: WireEnd; wire: string }[]>([...bridges.keys()].map(id => [id, []]));
  for (const { id, a, b } of wires.values()) {
    next.get(a.bridge)!.push({ own: a, far: b, wire: id });
    next.get(b.bridge)!.push({ own: b, far: a, wire: id });
  }
  const solved = new Map<string, SolvedBridge>();
  for (const start of bridges.keys()) {
    if (solved.has(start)) continue;
    const component = [start];
    for (const id of component) for (const n of next.get(id)!) if (!component.includes(n.far.bridge)) component.push(n.far.bridge);
    const root = [...component].sort(lower)[0];
    solved.set(root, { root, cost: 0, roles: {} });
    const queue = [root];
    for (const id of queue) for (const n of next.get(id)!) {
      if (solved.has(n.far.bridge)) continue;
      solved.set(n.far.bridge, { root, cost: solved.get(id)!.cost + 1, roles: {} });
      queue.push(n.far.bridge);
    }
  }
  const rootWire = new Map<string, string>();
  for (const [id, mine] of solved) {
    const closer = next.get(id)!.filter(n => solved.get(n.far.bridge)!.cost === mine.cost - 1)
      .sort((x, y) => lower(x.far.bridge, y.far.bridge) || x.far.slot - y.far.slot || x.own.slot - y.own.slot);
    if (closer.length) rootWire.set(id, closer[0].wire);
  }
  for (const { id, a, b } of wires.values()) {
    const byCost = solved.get(a.bridge)!.cost - solved.get(b.bridge)!.cost;
    const [best, other] = (byCost || lower(a.bridge, b.bridge)) < 0 ? [a, b] : [b, a];
    solved.get(best.bridge)!.roles[best.slot] = "designated";
    solved.get(other.bridge)!.roles[other.slot] = rootWire.get(other.bridge) === id ? "root" : "alternate";
  }
  return solved;
}
