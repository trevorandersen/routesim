# ospf.ts — OSPF, the link-state internal routing protocol

OSPF is RouteSim's second internal routing protocol, and the contrast to RIP
(`routing.ts`). A RIP router tells its neighbours what it can reach and how many
hops away it is; an OSPF router learns the whole map of its area and runs a
shortest-path calculation over it. Three things follow that RIP cannot show:

- **Cost, not hop count.** A fast two-hop path beats a slow direct link.
- **Areas.** The map is per area; areas meet at the backbone (area 0).
- **Neighbours are explicit.** Two routers either form an adjacency or do not,
  and there is a table that says which.

It is part of the **Basic** learner level ("internal routing protocols").

## The model

`runOspfConvergence()` recomputes every OSPF router's `config.ospf.learnedRoutes`
from the live topology, in four steps.

1. **Adjacencies** (`buildOspfTopology`). Two routers are neighbours over a
   segment when both run OSPF on an interface there (a `network … area …`
   statement covers its address), the interfaces are in the **same subnet** and
   the **same area**, neither is passive, the cable carries data, and their
   router ids differ. A segment is a cable straight between two routers, or a
   bridged one (switch, hub, access point — `routerIfacesShareSegment`, the
   same query RIP uses), so routers joined through a core switch are all
   neighbours of each other.
2. **Shortest paths.** Within each area every router runs Dijkstra over the
   adjacencies; an edge costs what the interface a packet *leaves by* costs. A
   network's cost is the path cost to a router on it plus that router's
   interface cost. The first hop of the best path is the route's next hop.
3. **Areas.** A router with a live interface in area 0 and in another area is
   an **area border router (ABR)**. It summarises each of its other areas into
   the backbone, and the backbone (its own networks plus what it learned across
   it) into each other area. Routes learned that way are **inter-area** (`O IA`).
   Inter-area traffic therefore crosses area 0: two non-backbone areas that
   meet at a router with no area 0 interface exchange nothing — a faithful, and
   instructive, failure.
4. **The default.** A router cabled to the internet cloud originates a default
   route into OSPF, as RIP's edge does (FRR's `default-information originate`).
   The others learn it as an **external** route (`O E2`, metric 10); the nearest
   originator is the one chosen. The edge itself never learns a default.

Preference between kinds is OSPF's: intra-area beats inter-area beats external,
whatever the cost; within a kind the lower cost wins.

### Cost

`ospfInterfaceCost(iface)`:

1. `ip ospf cost <1-65535>` on the interface (`RouterInterface.ospfCost`), else
2. reference bandwidth ÷ the link's bandwidth — 100 Mbit/s ÷ `link.bandwidth`,
   minimum 1 (so a 2 Mbit/s link costs 50; 100 Mbit/s and faster cost 1), else
3. **10** for a link with no bandwidth set.

So the link inspector's Bandwidth field, otherwise metadata, decides OSPF's
paths. Cost is per direction: each end charges its own interface's cost.

### Router id

`ospf router-id A.B.C.D`, otherwise the highest address among the router's
cabled interfaces (there are no loopbacks). Two neighbours with the same router
id form no adjacency.

### Designated router

On each segment the highest router id is the DR and the next the backup; a
router is `Full` with those two and `2-Way` with the rest. This is computed for
`show ip ospf neighbor` only — it does not change the routes, as in real OSPF
(the DR reduces flooding, not reachability).

## In the routing table

`buildRoutingTable` installs OSPF routes as type `"O"` (with `ospfKind`) after
connected, static and the implicit internet default, and **before RIP**: where
both protocols offer a prefix, OSPF's administrative distance (110) beats RIP's
(120). `show ip route` prints them FRR's way:

```
O>* 192.168.3.0/24 [110/20] via 10.0.13.3, Serial2
O IA>* 192.168.4.0/24 [110/40] via 10.0.12.2, Serial1
O E2>* 0.0.0.0/0 [110/10] via 10.0.12.2, Serial1
```

## Derived state

Like RIP's learned routes and STP's port roles, `learnedRoutes` is **derived**:
cleared and recomputed at each convergence, not serialised (`config.ts` writes
only `enabled` / `routerId` / `networks` / `passiveInterfaces`; `normaliseOspfConfig`
never reads routes from a file) and not stored in undo snapshots
(`persistentDevice`). **Every reader converges first**: `beginRun` before each
run, and the router's `show ip route` / `show ip ospf` commands. A new reader
of `learnedRoutes` must do the same.

## Configuration (FRRouting)

```
R1# configure terminal
R1(config)# router ospf
R1(config-router)# network 10.0.12.0/24 area 0
R1(config-router)# network 192.168.1.0/24 area 0
R1(config-router)# passive-interface Ethernet1
R1(config-router)# ospf router-id 1.1.1.1
R1(config-router)# exit
R1(config)# interface Serial1
R1(config-if)# ip ospf cost 50
```

| Command | Mode | Effect |
|---|---|---|
| `router ospf` / `no router ospf` | config | Enable the process and enter `config-router`; remove it |
| `network A.B.C.D/M area <id>` / `no network …` | config-router | Run OSPF on the interfaces the network covers, in that area (a number or dotted). The most specific covering statement decides. Repeating a network with a different area moves it |
| `passive-interface <if>` / `no passive-interface <if>` | config-router | Advertise the interface's network but form no neighbour on it (a LAN with no other router) |
| `ospf router-id A.B.C.D` / `no ospf router-id` | config-router | Set or clear the router id |
| `ip ospf cost <1-65535>` / `no ip ospf cost` | config-if | Override the bandwidth-derived cost |
| `show ip ospf` | any | The process: router id, areas and their interfaces with costs, ABR / default-originating status |
| `show ip ospf neighbor` | any | The neighbour table — and why a router on the same segment is *not* a neighbour |
| `show ip route ospf` | any | The OSPF routes installed |

`network` and `passive-interface` are spelt the same under `router rip`; the
mode says which protocol is meant (`routerOspfCommand` runs first and answers
only in `ospf` mode). Each command validates before taking an undo point and
reports a no-op without one. The script export replays all of it through `cli`.

## Failure is a lesson

Real OSPF is silent about a missing adjacency: mismatched hellos are simply
ignored. `ospfAdjacencyNotes(router)` names the cause for every router that
shares a segment but is not a neighbour, and `show ip ospf neighbor` prints
them beneath the table:

```
% No adjacency with R2 on Serial1: area mismatch (area 0 here, area 1 on R2).
```

Causes named: no covering `network` statement (either end), subnet mismatch,
area mismatch, a passive interface (either end), a duplicate router id, and a
neighbour that is not running OSPF at all.

## Deliberately simplified

| Simulated | Real OSPF |
|---|---|
| Convergence is instant, before each run | Hello/dead timers, database exchange, LSA flooding and ageing |
| No OSPF packets on the wire | Hello, DBD, LSR, LSU, LSAck (IP protocol 89) |
| One best path per destination | Equal-cost multipath |
| DR/BDR by highest router id, for display | Priority, and no pre-emption of a sitting DR |
| Every area is a normal area | Stub, totally-stubby and NSSA areas; virtual links |
| The default is always originated at the internet edge | `default-information originate`, redistribution, E1/E2 choice |
| No authentication | Simple and cryptographic authentication |
| Hello parameters cannot mismatch | Hello/dead interval, MTU and network-type mismatches block an adjacency |

## Tests and benchmark

`tests/ospf.test.ts` covers cost selection, rerouting, adjacency rules and their
notes, DR election, single- and multi-area routing (including the no-backbone
failure), precedence over RIP, the originated default, the shell, and the
script/JSON round-trips. `tests/bench.test.ts` budgets `runOspfConvergence` on
the same ring-with-cross-links fixture RIP uses.
