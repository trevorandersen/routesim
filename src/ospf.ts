/**
 * OSPF — the link-state internal routing protocol, the contrast to RIP's
 * distance-vector (routing.ts).
 *
 * RIP routers tell their neighbours what they can reach and how far away it
 * is; an OSPF router learns the whole map of its area and runs a shortest-path
 * calculation over it. So the model here is a graph, not rounds of updates:
 *
 *   1. ADJACENCIES. Two routers become neighbours over a segment when both run
 *      OSPF on an interface there (a `network … area …` statement covers its
 *      address), the interfaces are in the same subnet and the SAME AREA,
 *      neither is passive, the cable carries data, and their router ids differ.
 *   2. SPF. Within each area every router runs Dijkstra over the adjacencies,
 *      edge cost = the cost of the interface a packet leaves by. A network's
 *      cost is the path cost to a router on it plus that router's interface
 *      cost. The lowest total wins — a fast two-hop path beats a slow direct
 *      link, which RIP's hop count cannot express.
 *   3. AREAS. A router with interfaces in area 0 (the backbone) and another
 *      area is an area border router (ABR). It summarises each area's networks
 *      into the backbone, and the backbone's (and the other areas') into each
 *      area. Inter-area traffic therefore crosses area 0: an area with no ABR
 *      onto the backbone learns nothing from outside itself.
 *   4. THE DEFAULT. A router cabled to the internet cloud originates a default
 *      route into OSPF (as RIP's edge does), shown as an external (E2) route.
 *
 * Learned routes are derived state (like RIP's and STP's): cleared and
 * recomputed from the live topology at each convergence, never serialised.
 *
 * Deliberately simplified — see docs/src/ospf.md: convergence is instant (no
 * hello/dead timers, no LSA flooding or ageing to watch), one best path per
 * destination (no equal-cost multipath), no stub areas or virtual links, no
 * authentication, and the designated router is elected for display only.
 */
import type { Device, NamedRouterIface, OspfRoute, OspfRouteKind } from "./types";
import { state } from "./state";
import { routerInterfacesWithNames } from "./devices";
import { routerIfacesShareSegment } from "./simulation";
import { internetDefaultGateway } from "./routing";
import { prefixOf, parseIpv4, intToIpv4, cidrOf, cidrText, cachedCidr, cidrHas } from "./utils";

/** Cost = reference bandwidth / link bandwidth (FRR's default reference). */
export const OSPF_REFERENCE_MBPS = 100;
/** The cost of an interface whose link has no bandwidth set. */
export const OSPF_DEFAULT_COST = 10;
/** The metric an originated default is advertised with (an E2 metric does not
 *  grow with distance; the nearest originator is still the one chosen). */
export const OSPF_DEFAULT_ROUTE_METRIC = 10;
const BACKBONE = 0;
const DEFAULT_NET = "0.0.0.0/0";

/** `0`, `1` or dotted `0.0.0.1` → the area id as a number; null when invalid. */
export function parseOspfArea(token: string): number | null {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return n <= 0xffffffff ? n : null;
  }
  return parseIpv4(token);
}

/** The area id as FRR prints it: dotted (`0.0.0.0` is the backbone). */
export function ospfAreaText(area: number): string {
  return intToIpv4(area);
}

/** The cost OSPF charges for leaving by this interface. */
export function ospfInterfaceCost(iface: NamedRouterIface): number {
  const set = iface.config?.ospfCost;
  if (typeof set === "number" && set >= 1) return set;
  const mbps = iface.link?.bandwidth ?? 0;
  return mbps > 0 ? Math.max(1, Math.floor(OSPF_REFERENCE_MBPS / mbps)) : OSPF_DEFAULT_COST;
}

// ─── The topology as OSPF sees it ────────────────────────────────────────────

/** One cabled, addressed interface of an OSPF router. */
export interface OspfIface {
  iface: NamedRouterIface;
  name: string;
  ip: string;
  network: string;        // its connected network, "10.0.12.0/24"
  area: number | null;    // the area a `network` statement puts it in; null = OSPF does not run here
  cost: number;
  passive: boolean;
  up: boolean;            // the cable is not shut
}

/** A neighbour heard on one interface. */
export interface OspfNeighbour {
  router: OspfRouter;
  facing: OspfIface;      // the neighbour's interface on the segment
  via: OspfIface;         // this router's interface on the segment
}

export interface OspfRouter {
  index: number;
  device: Device;
  routerId: number;
  routerIdText: string;
  ifaces: OspfIface[];
  areas: number[];              // areas it has a live OSPF interface in, ascending
  isEdge: boolean;              // cabled to the internet cloud: originates the default
  connectedNets: Set<string>;   // never learned — it is already on them
  neighbours: OspfNeighbour[];
}

export interface OspfTopology {
  routers: OspfRouter[];
}

function runsOspf(device: Device): boolean {
  return device.type === "router" && !device.hidden && !device.poweredOff && Boolean(device.config?.ospf?.enabled);
}

function buildOspfRouter(device: Device, index: number): OspfRouter {
  const ospf = device.config!.ospf!;
  const named = routerInterfacesWithNames(device, true);   // OSPF only speaks on cabled interfaces
  const statements = (ospf.networks || []).map(n => ({ cidr: cachedCidr(n.network), area: n.area }));
  const passive = ospf.passiveInterfaces || [];
  const ifaces: OspfIface[] = [];
  const connectedNets = new Set<string>();
  let highest = 0;
  for (const iface of named) {
    const addr = parseIpv4(iface.config?.ipv4Address ?? "");
    if (addr === null || !iface.peer) continue;
    const network = cidrText(cidrOf(addr, prefixOf(iface.config)));
    connectedNets.add(network);
    if (addr > highest) highest = addr;
    // The most specific covering statement decides the area, as in FRR.
    let area: number | null = null;
    let bestPrefix = -1;
    for (const s of statements) {
      if (s.cidr !== null && cidrHas(s.cidr, addr) && s.cidr.prefix > bestPrefix) { area = s.area; bestPrefix = s.cidr.prefix; }
    }
    ifaces.push({
      iface, name: iface.name, ip: iface.config.ipv4Address!, network, area,
      cost: ospfInterfaceCost(iface), passive: passive.includes(iface.name), up: !iface.link?.shutdown,
    });
  }
  const explicit = parseIpv4(ospf.routerId ?? "");
  const routerId = explicit ?? highest;
  const areas = [...new Set(ifaces.filter(i => i.area !== null && i.up).map(i => i.area as number))].sort((a, b) => a - b);
  return {
    index, device, routerId, routerIdText: intToIpv4(routerId), ifaces, areas,
    isEdge: internetDefaultGateway(named) !== null, connectedNets, neighbours: [],
  };
}

// Do these two interfaces hear each other's hellos? A cable straight between
// two routers is its own segment; anything else is a bridged segment.
function onOneSegment(a: NamedRouterIface, b: NamedRouterIface): boolean {
  if (a.peer?.type === "router" || b.peer?.type === "router") {
    return Boolean(a.link) && a.link === b.link
      && (a.config.vlanTag ?? null) === (b.config.vlanTag ?? null);
  }
  return routerIfacesShareSegment(a, b);
}

// Why two interfaces on one segment are not neighbours — null when they are.
function adjacencyBlock(a: OspfRouter, ai: OspfIface, b: OspfRouter, bi: OspfIface): string | null {
  if (ai.area === null) return `no network statement on ${a.device.name} covers ${ai.name} (${ai.ip})`;
  if (bi.area === null) return `no network statement on ${b.device.name} covers its ${bi.name} (${bi.ip})`;
  if (ai.network !== bi.network) return `subnet mismatch (${ai.network} here, ${bi.network} on ${b.device.name})`;
  if (ai.area !== bi.area) return `area mismatch (area ${ai.area} here, area ${bi.area} on ${b.device.name})`;
  if (ai.passive) return `${ai.name} is a passive interface`;
  if (bi.passive) return `${b.device.name}'s ${bi.name} is a passive interface`;
  if (a.routerId === b.routerId) return `duplicate router id ${a.routerIdText}`;
  return null;
}

/** The OSPF routers and who neighbours whom, from the live topology. */
export function buildOspfTopology(): OspfTopology {
  const routers = state.devices.filter(runsOspf).map(buildOspfRouter);
  // Only interfaces in the same subnet and area can pair, so group by that
  // first: the (costly) segment query then runs only inside a group.
  const groups = new Map<string, { router: OspfRouter; iface: OspfIface }[]>();
  for (const router of routers) {
    for (const iface of router.ifaces) {
      if (iface.area === null || !iface.up || iface.passive) continue;
      const key = `${iface.network}|${iface.area}`;
      let group = groups.get(key);
      if (!group) groups.set(key, group = []);
      group.push({ router, iface });
    }
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        if (a.router === b.router || a.router.routerId === b.router.routerId) continue;
        if (!onOneSegment(a.iface.iface, b.iface.iface)) continue;
        a.router.neighbours.push({ router: b.router, facing: b.iface, via: a.iface });
        b.router.neighbours.push({ router: a.router, facing: a.iface, via: b.iface });
      }
    }
  }
  return { routers };
}

// ─── Shortest paths ──────────────────────────────────────────────────────────

interface Hop { nextHop: string; iface: string }
interface Candidate { cost: number; hop: Hop; kind: OspfRouteKind }

// Dijkstra from `src` over one area's adjacencies. Dense arrays indexed by
// router: the graphs are small, and this avoids a heap and any allocation per
// edge. `hop[v]` is the first step of the best path — what the route installs.
function shortestPaths(routers: OspfRouter[], area: number, src: number): { dist: number[]; hop: (Hop | null)[] } {
  const n = routers.length;
  const dist: number[] = new Array(n).fill(Infinity);
  const hop: (Hop | null)[] = new Array(n).fill(null);
  const done: boolean[] = new Array(n).fill(false);
  dist[src] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) {
      if (!done[i] && dist[i] !== Infinity && (u === -1 || dist[i] < dist[u])) u = i;
    }
    if (u === -1) break;
    done[u] = true;
    for (const nb of routers[u].neighbours) {
      if (nb.via.area !== area) continue;
      const v = nb.router.index;
      const d = dist[u] + nb.via.cost;
      if (d < dist[v]) {
        dist[v] = d;
        hop[v] = u === src ? { nextHop: nb.facing.ip, iface: nb.via.name } : hop[u];
      }
    }
  }
  return { dist, hop };
}

const KIND_RANK: Record<OspfRouteKind, number> = { intra: 0, inter: 1, external: 2 };

// Intra-area beats inter-area beats external, whatever the cost (OSPF's path
// preference); within a kind the lower cost wins, and the first found keeps a tie.
function offer(table: Map<string, Candidate>, network: string, cost: number, hop: Hop, kind: OspfRouteKind): void {
  const have = table.get(network);
  if (have && (KIND_RANK[have.kind] < KIND_RANK[kind] || (have.kind === kind && have.cost <= cost))) return;
  table.set(network, { cost, hop, kind });
}

const kindOf = (network: string, base: OspfRouteKind): OspfRouteKind => network === DEFAULT_NET ? "external" : base;

/**
 * Recompute every OSPF router's learned routes from the live topology.
 * Idempotent; every reader of `ospf.learnedRoutes` calls it first.
 */
export function runOspfConvergence(): { routers: number; adjacencies: number; routes: number } {
  // A router that stopped running OSPF (powered off, disabled) keeps nothing.
  for (const d of state.devices) {
    if (d.type === "router" && d.config?.ospf?.learnedRoutes?.length) d.config.ospf.learnedRoutes = [];
  }
  const { routers } = buildOspfTopology();
  if (routers.length === 0) return { routers: 0, adjacencies: 0, routes: 0 };
  const n = routers.length;

  // What each router itself puts into each area: its interface networks there
  // (passive ones included — passive stops hellos, not the advertisement), and
  // the default when it is the internet edge.
  const stubs = (router: OspfRouter, area: number): { network: string; cost: number }[] => {
    const out = router.ifaces.filter(i => i.area === area && i.up).map(i => ({ network: i.network, cost: i.cost }));
    if (router.isEdge) out.push({ network: DEFAULT_NET, cost: 0 });
    return out;
  };

  const areas = [...new Set(routers.flatMap(r => r.areas))].sort((a, b) => a - b);
  const paths = new Map<number, ({ dist: number[]; hop: (Hop | null)[] } | null)[]>();
  const tables: Map<string, Candidate>[] = routers.map(() => new Map());
  // Each router's own cost to every network of an area it is in (0-hop stubs
  // included) — what an ABR summarises out of that area.
  const areaCosts = new Map<number, Map<string, number>[]>();

  // 1. Intra-area routes.
  for (const area of areas) {
    const perRouter: ({ dist: number[]; hop: (Hop | null)[] } | null)[] = new Array(n).fill(null);
    const costs: Map<string, number>[] = routers.map(() => new Map());
    for (const router of routers) {
      if (!router.areas.includes(area)) continue;
      const sp = shortestPaths(routers, area, router.index);
      perRouter[router.index] = sp;
      for (let x = 0; x < n; x++) {
        if (sp.dist[x] === Infinity || !routers[x].areas.includes(area)) continue;
        for (const stub of stubs(routers[x], area)) {
          const cost = sp.dist[x] + stub.cost;
          const known = costs[router.index].get(stub.network);
          if (known === undefined || cost < known) costs[router.index].set(stub.network, cost);
          const hop = sp.hop[x];
          if (hop) offer(tables[router.index], stub.network, cost, hop, kindOf(stub.network, "intra"));
        }
      }
    }
    paths.set(area, perRouter);
    areaCosts.set(area, costs);
  }

  // 2. Inter-area routes, through the backbone. An ABR has a live interface in
  // area 0 and in at least one other area.
  const abrs = routers.filter(r => r.areas.includes(BACKBONE) && r.areas.length > 1);
  const backbone = paths.get(BACKBONE);
  if (backbone && abrs.length) {
    // 2a. Each ABR summarises its other areas into the backbone.
    const intoBackbone = new Map<number, Map<string, number>>();
    for (const abr of abrs) {
      const summary = new Map<string, number>();
      for (const area of abr.areas) {
        if (area === BACKBONE) continue;
        for (const [network, cost] of areaCosts.get(area)![abr.index]) {
          const known = summary.get(network);
          if (known === undefined || cost < known) summary.set(network, cost);
        }
      }
      intoBackbone.set(abr.index, summary);
    }
    // What each backbone router can reach across area 0 beyond area 0 itself.
    const viaBackbone: Map<string, number>[] = routers.map(() => new Map());
    for (const router of routers) {
      const sp = backbone[router.index];
      if (!sp) continue;
      for (const abr of abrs) {
        if (abr === router || sp.dist[abr.index] === Infinity) continue;
        const hop = sp.hop[abr.index]!;
        for (const [network, summaryCost] of intoBackbone.get(abr.index)!) {
          const cost = sp.dist[abr.index] + summaryCost;
          const known = viaBackbone[router.index].get(network);
          if (known === undefined || cost < known) viaBackbone[router.index].set(network, cost);
          offer(tables[router.index], network, cost, hop, kindOf(network, "inter"));
        }
      }
    }
    // 2b. Each ABR summarises the backbone (its own networks and what it
    // learned across it) into each of its other areas.
    for (const abr of abrs) {
      const outside = new Map<string, number>(areaCosts.get(BACKBONE)![abr.index]);
      for (const [network, cost] of viaBackbone[abr.index]) {
        const known = outside.get(network);
        if (known === undefined || cost < known) outside.set(network, cost);
      }
      for (const area of abr.areas) {
        if (area === BACKBONE) continue;
        const inArea = areaCosts.get(area)![abr.index];
        const perRouter = paths.get(area)!;
        for (const router of routers) {
          // An ABR takes inter-area routes from the backbone only.
          if (router === abr || abrs.includes(router)) continue;
          const sp = perRouter[router.index];
          if (!sp || sp.dist[abr.index] === Infinity) continue;
          const hop = sp.hop[abr.index]!;
          for (const [network, cost] of outside) {
            if (inArea.has(network)) continue;   // the area's own network: not summarised back into it
            offer(tables[router.index], network, sp.dist[abr.index] + cost, hop, kindOf(network, "inter"));
          }
        }
      }
    }
  }

  // 3. Install. Never a route to a network the router is on, and the internet
  // edge never learns a default (it has its own, toward the cloud).
  let routes = 0;
  let adjacencies = 0;
  for (const router of routers) {
    adjacencies += router.neighbours.length;
    const learned: OspfRoute[] = [];
    for (const [network, c] of tables[router.index]) {
      if (router.connectedNets.has(network)) continue;
      if (network === DEFAULT_NET && router.isEdge) continue;
      learned.push({
        network, nextHop: c.hop.nextHop, interface: c.hop.iface, cost: c.cost, kind: c.kind,
        metric: c.kind === "external" ? OSPF_DEFAULT_ROUTE_METRIC : c.cost,
      });
    }
    learned.sort((a, b) => a.cost - b.cost || (a.network < b.network ? -1 : a.network > b.network ? 1 : 0));
    router.device.config!.ospf!.learnedRoutes = learned;
    routes += learned.length;
  }
  return { routers: n, adjacencies: adjacencies / 2, routes };
}

// ─── What the show commands read ─────────────────────────────────────────────

export interface OspfNeighbourRow {
  routerId: string;
  name: string;
  address: string;      // the neighbour's interface address
  iface: string;        // this router's interface
  area: number;
  state: string;        // "Full/DR", "Full/Backup", "Full/DROther", "2-Way/DROther"
}

/** A router's neighbours, with the designated-router role each holds on its
 *  segment (highest router id is DR, next is the backup; every router forms a
 *  full adjacency with those two, and stays 2-Way with the rest). */
export function ospfNeighbours(router: Device, topology: OspfTopology = buildOspfTopology()): OspfNeighbourRow[] {
  const me = topology.routers.find(r => r.device === router);
  if (!me) return [];
  const rows: OspfNeighbourRow[] = [];
  for (const iface of me.ifaces) {
    const onSegment = me.neighbours.filter(nb => nb.via === iface);
    if (!onSegment.length) continue;
    const ids = [me.routerId, ...onSegment.map(nb => nb.router.routerId)].sort((a, b) => b - a);
    const [dr, bdr] = ids;
    const role = (id: number) => id === dr ? "DR" : id === bdr ? "Backup" : "DROther";
    const mine = role(me.routerId);
    for (const nb of onSegment) {
      const theirs = role(nb.router.routerId);
      const full = mine !== "DROther" || theirs !== "DROther";
      rows.push({
        routerId: nb.router.routerIdText, name: nb.router.device.name, address: nb.facing.ip,
        iface: iface.name, area: iface.area as number, state: `${full ? "Full" : "2-Way"}/${theirs}`,
      });
    }
  }
  return rows;
}

/**
 * Why a router that shares a segment with this one is NOT its neighbour — the
 * area mismatch, the missing network statement, the passive interface. Real
 * OSPF says nothing here (the hellos are simply ignored), which is what makes
 * a missing adjacency hard to debug; the simulator names the cause.
 */
export function ospfAdjacencyNotes(router: Device, topology: OspfTopology = buildOspfTopology()): string[] {
  const me = topology.routers.find(r => r.device === router);
  if (!me) return [];
  const notes: string[] = [];
  const others = state.devices.filter(d => d.type === "router" && d !== router && !d.hidden && !d.poweredOff);
  for (const mine of me.ifaces) {
    if (!mine.up) continue;
    for (const other of others) {
      const view = topology.routers.find(r => r.device === other);
      if (!view) {
        // Not running OSPF at all: worth saying only where it is a direct neighbour.
        const shares = routerInterfacesWithNames(other, true).some(i =>
          i.config?.ipv4Address && onOneSegment(mine.iface, i));
        if (shares && mine.area !== null) notes.push(`No adjacency with ${other.name} on ${mine.name}: ${other.name} is not running OSPF.`);
        continue;
      }
      for (const theirs of view.ifaces) {
        if (!theirs.up || !onOneSegment(mine.iface, theirs.iface)) continue;
        if (me.neighbours.some(nb => nb.via === mine && nb.facing === theirs)) continue;
        const why = adjacencyBlock(me, mine, view, theirs);
        if (why) notes.push(`No adjacency with ${other.name} on ${mine.name}: ${why}.`);
      }
    }
  }
  return notes;
}

/** Is this router an area border router (a live interface in area 0 and another area)? */
export function isOspfAbr(router: OspfRouter): boolean {
  return router.areas.includes(BACKBONE) && router.areas.length > 1;
}
