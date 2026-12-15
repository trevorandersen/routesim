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
   the backbone, and into each other area everything it reaches from outside
   that area: the backbone (its own networks plus what it learned across it)
   **and the networks of its own other non-backbone areas** — a summary for
   each intra-area route of every attached area except the one the summary goes
   into (RFC 2328 §12.4.3), never an area's own network back into it. Routes
   learned that way are **inter-area** (`O IA`). So a single ABR attached to
   areas 0, 1 and 2 joins area 1 to area 2 by itself. (It used not to: the
   outbound summary was built from area 0 and from *other* ABRs' summaries, so
   the only border router between two areas told neither about the other —
   review D06.) What still fails, faithfully and instructively, is two
   non-backbone areas that meet at a router with **no** area 0 interface: it is
   not a border router, and they exchange nothing.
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

A cable straight between two routers is a **point-to-point** link: the two are
always `Full`, and nobody is elected (`Full/-` in the neighbour table). A
**shared segment** — routers joined through a switch, hub or access point —
elects one: the highest router id is the DR and the next the backup; a router is
`Full` with those two and `2-Way` with the rest (`ospfSegmentRoles`,
`ospfAdjacencyIsFull`). The election does not change the routes, as in real OSPF
(the DR reduces flooding, not reachability) — it decides who synchronises with
whom in the packet exchange below.

## On the wire: the packet exchange

The routes above are computed at once. The **packets** that would carry the
same knowledge are a separate, animated run — `src/handlers/ospf.ts`, sim mode
`"ospf"` — that a learner can watch on the canvas, step through, and open in
the frame inspector. It shows how a link-state database comes to be shared; it
never writes the routing table.

| Start it with | What happens |
|---|---|
| console `ospf` / `run ospf` | **Cold start**: every OSPF router knows only its own LSAs and multicasts a Hello on each OSPF interface |
| console `ospf <router>` / `run ospf <router>`, or the router shell's `clear ip ospf process` | **Restart**: that router starts cold, with a new instance (sequence number 2) of its LSAs; the others start converged |

The five packet types are real frames (`OspfPayload`, IPv4 protocol 89, TTL 1 —
`createOspfFrame`), so they cross switches (flooded as multicast), are ignored
by the hosts that hear them, face the data gate like any IP packet, and can be
filtered in the packet list (`ospf`).

1. **Hello** → `224.0.0.5`. A router that hears a Hello from a valid neighbour
   records it (**Init**) and answers with a Hello that lists it. When a router
   sees *itself* in a neighbour's Hello the two are **2-Way**. A Hello is
   answered at once only when it brought news (a new neighbour, or one that
   stopped listing us), so two routers never answer each other's answers.
   A Hello from a router that is not a valid neighbour is **ignored with the
   reason** — area or subnet mismatch, a passive interface, no covering
   `network` statement, a duplicate router id (`ospfAdjacencyBlock`).
2. **Database Description** (unicast). Neighbours that must synchronise go to
   **ExStart**; both open as master with an empty description, the **higher
   router id** stays master, the other adopts its sequence number and describes
   its database — the *headers* of the LSAs it holds (**Exchange**). The master
   describes its own; the slave echoes the sequence number.
3. **Link State Request / Update / Acknowledgement.** Each asks for the LSAs it
   lacks (**Loading**), receives them whole, and acknowledges them. With
   nothing left to ask for, the adjacency is **Full**.
4. **Flooding.** A router that installs an LSA it did not hold sends it on, out
   every interface in the LSA's scope that has a synchronised neighbour. An LSA
   already held is acknowledged and not flooded again. On a shared segment a
   DROther floods to `224.0.0.6` (the DR and the backup only), and the DR
   floods it back out to the segment.

**LSAs and scope** (`ospfDatabase`): a **router** LSA per router and area (its
networks there, their cost, and the routers it hears on each), a **summary** LSA
for each network an area border router advertises into an area, and an
**external** LSA for the default an internet edge originates. Router and summary
LSAs stay inside their area; the external one floods through the whole domain.
`show ip ospf database` prints what a router holds.

**Rounds.** Every other run handles one frame at a time. A routing-protocol
exchange runs in **rounds** (`runsInRounds` in engine.ts): all the frames that
arrived together are handled before the next batch leaves, so routers on
different links talk at the same time, as real ones do. The animated and the
headless run take the same rounds. Stepping (the Step button) still advances one
frame at a time.

**The check at the end.** The run keeps its own state (`sim.ospfRun`: neighbour
states and a link-state database per router). When it finishes,
`ospfExchangeOutcome` compares it with what the configuration converges to:
every expected adjacency `Full` (or `2-Way` between DROthers), and every router
holding every LSA it should, the restarted router's at their new sequence
number. A shortfall — a frame lost on a lossy link, a cable that carries no data
(MACsec, 802.1X, spanning tree), a filter between two routers — is printed
router by router, becomes the run's `diagnosis`, and says outright that the
routing table is computed from the configuration and so still lists the routes.
The two views cannot disagree silently.

**Silent OSPF** (Settings → Silent protocols, `state.options.silentOspf`,
`?silentospf=`) hides the packets like the other silent switches: the exchange
still runs and reports, with nothing on the canvas or in the packet list. Its
default follows the **learner level** — on at Basic, off from Intermediate up
(`routingPacketsSilentAt` in levels.ts, applied when the level changes).

## In the routing table

A router never installs an OSPF route to a network it is connected to — connected
**now**, by a live interface (`isLiveInterface` in `routing.ts`, the route
table's own rule). A shut interface stays in the router's interface list (down)
but its network leaves the never-learn set, so the router takes the path a
neighbour offers; it used to be kept there while the route table dropped the
connected route, leaving the network reachable by neither (review D05).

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
| `show ip ospf database` | any | The LSAs the router holds, by area: router, summary and external link states |
| `clear ip ospf process` | privileged, config | Restart the process: the neighbours drop it and the adjacencies form again, packet by packet (an animated run) |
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
| Routes are computed from the configuration, before each run | Routes are computed from the database the packets built |
| The packet exchange is a run of its own, started by hand | Hellos every 10 s, a dead timer, LSA refresh and ageing |
| A router's LSA is complete from the start, and an ABR holds its summaries from the start | A router re-issues its LSA (a higher sequence number) each time an adjacency changes, and an ABR computes summaries once it has routes |
| A restarted router returns with sequence number 2 | It learns its old sequence number from its neighbours, then issues the next one |
| No network (type 2) or ASBR-summary (type 4) LSAs: a router LSA lists the routers it hears on each network | The DR originates a network LSA for a shared segment |
| An update is acknowledged at once, directly to its sender; nothing is retransmitted | Delayed, multicast acknowledgements; unacknowledged LSAs are retransmitted |
| One Database Description carries all the headers | Several, chained by the More bit, when they do not fit one packet |
| One best path per destination | Equal-cost multipath |
| DR/BDR by highest router id, known as soon as a neighbour is 2-Way | Priority, a wait timer, and no pre-emption of a sitting DR |
| A direct router cable is point-to-point; anything bridged is a broadcast segment | The network type is configurable per interface |
| Every area is a normal area | Stub, totally-stubby and NSSA areas; virtual links |
| The default is always originated at the internet edge | `default-information originate`, redistribution, E1/E2 choice |
| No authentication | Simple and cryptographic authentication |
| Hello parameters cannot mismatch | Hello/dead interval, MTU and network-type mismatches block an adjacency |

## Tests and benchmark

`tests/ospf.test.ts` covers cost selection, rerouting, adjacency rules and their
notes, DR election, single- and multi-area routing (including the no-backbone
failure), precedence over RIP, the originated default, the shell, and the
script/JSON round-trips. `tests/ospf-exchange.test.ts` covers the packet
exchange: the frames themselves, a cold start on point-to-point links and on a
shared segment (DR, backup, DROthers, `224.0.0.6`), areas and the external
default, a restart, the ignored-Hello reasons, the reported shortfall, the
database and its show command, the console and shell front doors, and Silent
OSPF with its level-driven default. `tests/bench.test.ts` budgets
`runOspfConvergence` and the headless packet exchange on the same
ring-with-cross-links fixture RIP uses.
