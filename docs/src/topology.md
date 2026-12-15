# topology.ts — questions about the network, asked of data

Read-only queries over devices and links **passed in as arguments**. The module
imports nothing at run time (pinned by `tests/architecture.test.ts`), so it sits
below `state.ts`, `devices.ts` and `normalise.ts`, and all three use it.

## Why it exists

`links` stores two different things side by side: the real cables (and wireless
associations), and the **lines** the canvas draws in place of the cables a
collapsed LAN or a workstation group has hidden (`proxy: true`). A line is a
drawing. Nothing that reasons about the network — which devices a change can
affect, where a LAN ends, what a frame can reach — may walk one.

That rule used to be a habit each caller had to remember (`isPhysicalLink`,
`!link.hidden`, …), and each new walk was a chance to forget it: the December
review's X1, D11 and D12 are all one walk or one edit that followed a line. Here
the rule is the only thing a caller can get: a function that is handed
`physicalAdjacency(links)` never sees a line, and a function that takes its data
as arguments cannot reach `state` to find one.

Two separate rules are kept separate, so a test can tell which one broke:

- **what is cabled to what** — this module;
- **where a walk stops** — the caller's, passed in as `expandsThrough` (a router
  ends a broadcast domain; a LAN ends at its routers).

## The physical graph

- **`isCable(link)`** — a real connection, not a drawn line. A cable that is
  shut, or hidden inside a container, is still a cable.
- **`physicalAdjacency(links)`** — who is cabled to whom, both directions, over
  cables only. This is *structure* (what occupies a port, what a cabling change
  can touch), not what currently forwards: shut and hidden cables are included.
- **`reach(start, adjacency, expandsThrough)`** — every device reached from
  `start`. A device the rule refuses is still *reached* but not expanded
  through; the start devices are under the same rule.
- **`endsBroadcastDomain(device)`** — a router or the internet cloud: a frame
  flooded on one side is never seen on the other. The one statement of that
  rule; hosts and bridges do not end a domain.
- **`broadcastDomain(entry, devices, adjacency)`** — every device on the
  broadcast domain reached from `entry`, as cabled, including the routers at its
  edge (reached, never walked through). Pass a host or bridge on the domain, or
  for a router's interface the device at the far end of that interface's cable.
  Structure again — a shut cable or a VLAN does not divide it — so it answers
  what *could* share the segment, not what a given frame reaches.

## The view of it

- **`visibleOwner(device, byId)`** — the element that stands for a device on the
  canvas: itself when shown, otherwise the outermost container it is hidden
  inside. `undefined` for broken ownership (no container, a missing one, a loop).
- **`projectCables(devices, links)`** → `{ hidden, edges }` — how the cables
  appear, derived from the cables and from which devices are hidden in which
  container, and from nothing else (existing lines are ignored). A cable between
  two shown devices is drawn as itself. Any other cable is hidden, each end is
  mapped to its visible owner, and cables that then join the same two elements
  are combined into **one** `DisplayEdge { a, b, cables }` that keeps the cables
  it stands for. A cable inside a single container has no line.
- **`pairKey(a, b)`** — the order-free key of a pair of elements.

## Who uses it

- `state.ts` — `flushLearnedMacs` (which switches forget what they learnt when
  the cabling changes) walks `reach(…)` over `physicalAdjacency`, stopping at
  routers and the internet cloud (review X1).
- `handlers/dhcp.ts` — `addressesInUse` (what a DHCP server must not lease) is
  the addresses held on `broadcastDomain(…)` from the server: each host's own
  address and each router interface that faces the domain (review D07).
- `devices.ts` — `collectLanMembers` (what collapsing a switch would hide) is
  `reach(…)` from the switch stopping at routers, then `visibleOwner` to map
  what it found onto the canvas; `syncView` is `projectCables` applied to the
  live network — it marks each cable shown or hidden and keeps exactly one
  line per pair of shown elements (review D12). `cablesBehind(link)` reads the
  cables a line stands for from the same projection.

Tested by `tests/topology.test.ts` on hand-made graphs with no editor and no
global state.
