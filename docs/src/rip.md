# RIP on the wire — `src/handlers/rip.ts`

RIP's routes are computed at once, from the configuration, by
`runRipConvergence` (`routing.ts` — see [engine.md](engine.md#routing--rip)).
This module is the **packets** that would carry the same knowledge: an animated
run of its own (sim mode `"rip"`) that a learner can watch on the canvas, step
through and open in the frame inspector. It shows how a distance-vector protocol
spreads routes hop by hop; it never writes the routing table.

| Start it with | What happens |
|---|---|
| console `rip` / `run rip` | **Cold start**: every RIP router begins with an empty table and multicasts a Request on each RIP interface |
| console `rip <router>` / `run rip <router>` | **Restart**: that router begins empty and asks; the others begin converged and answer |

## The messages

Both are real frames (`RipPayload`, UDP port 520, TTL 1 — `createRipFrame` in
frame.ts), so they cross switches (flooded as multicast), are ignored by the
hosts that hear them, face the data gate like any IP packet, match a firewall's
`-p udp` rules, and can be filtered in the packet list (`rip`, `udp`).

1. **Request** → `224.0.0.9`. A router that starts RIP asks the routers on each
   segment for their whole table.
2. **Response** (unicast, to the asker). Each RIP router that hears the Request
   answers with its table: its connected RIP networks at metric 1, everything it
   has learned at one hop more, and the default it originates when it is cabled
   to the internet cloud. Routes it learned on that very interface are left out
   — **split horizon** — and the log line says how many.
3. **Triggered update** → `224.0.0.9`. A router whose table changed tells its
   neighbours at once: a Response carrying only the routes that changed. Their
   tables may change in turn, so news travels **one hop per message, each a hop
   further away**, until a message changes nothing. An interface that has
   nothing to say — every changed route was learned there — stays quiet, and the
   log says why.

A router takes a route that is new, or one with a lower metric than the route it
holds; an equal or worse one changes nothing. It never learns a network it is
directly connected to — connected **now**, by a live interface (`liveConnected`
in `routing.ts`, the route table's own rule): when its cable to a network is
shut it is no longer on that network, and takes a neighbour's route to it
(review D05) — and an internet edge never learns a default (it has its
own way out). Each of these is stated in the receiver's log line, which is the
frame's "Why?" explanation.

**Who listens.** RIP runs on an interface only when a `network` statement covers
its address, and a `passive-interface` takes no part. A message arriving
anywhere else is **ignored with the reason**: the router is not running RIP, no
`network` statement covers the interface, the interface is passive, or the
source address is not on that interface's subnet.

## One set of rules for both

The exchange and the computation must reach the same tables, so they share their
rules rather than restating them: `ripSendsOn` / `ripListensOn` (which interface
takes part), `RipTopology.neighboursOn` (who hears what an interface sends —
the router at the far end of a cable, or every RIP router in the same subnet on
a shared segment), the connected advertisements and the originated default of a
`RipRouterView` are all exported by `routing.ts` and used by both. `advertise`
in this module produces the same list, in the same order, as
`buildRipAdvertisements` plus the split-horizon rule of `applyRipUpdates`.

## Rounds

Like the OSPF exchange ([ospf.md](ospf.md)), a RIP exchange runs in **rounds**
(`runsInRounds` in engine.ts): all the frames that arrived together are handled
before the next batch leaves, so routers on different links talk at the same
time. The animated and headless runs take the same rounds; stepping still
advances one frame at a time.

## The check at the end

The run keeps its own state (`sim.ripRun`: per router, the routes it has learned
in this exchange — network, metric, next hop, the interface it was heard on).
When it finishes, `ripExchangeOutcome` compares it with the tables the
configuration converges to, by **network and metric** (two equal-cost paths may
settle on different next hops, depending on which message arrived first). A
shortfall is named router by router — a route never learned, or held at a longer
metric because the update with the shorter path never arrived — with the reason
a cable carries no data when one does not. It becomes the run's `diagnosis`, and
the result says outright that the routing table is computed from the
configuration and so still lists the routes. The two views cannot disagree
silently.

**Silent RIP** (Settings → Silent protocols, `state.options.silentRip`,
`?silentrip=`) hides the packets: the exchange still runs and reports, with
nothing on the canvas or in the packet list. Like Silent OSPF its default
follows the **learner level** — on at Basic, off from Intermediate up
(`routingPacketsSilentAt` in levels.ts, applied when the level changes).

## API

- **`buildRipEvents(restart?)`** → `PingSetup | string` — seeds the run (the
  Requests, and `ripRun`), or returns why there is nothing to run. Converges
  first, so the tables it will be checked against are current. A cable that
  carries no data takes no Request.
- **`handleRipPacket(device, frame, ipv4, ingress)`** → `OutgoingFrame[]` —
  called by `processAtRouter` after its L2 admission check, in place of the
  routing decision.
- **`ripExchangeOutcome()`** → `RipExchangeOutcome | null` (`ok`, `routers`,
  `learned`, `expected`, `problems`); **`ripOutcomeLines(outcome)`** words it
  for the terminal and the console.

## Simplifications

| RouteSim | Real RIPv2 |
|---|---|
| Routes are computed from the configuration, before each run; the exchange is a run of its own, started by hand | Routes are whatever the messages delivered |
| No clock: nothing is periodic and nothing expires | A full update every 30 s; a route times out after 180 s and is garbage-collected after a further 120 s |
| A triggered update leaves at once, one per message that changed the table | Triggered updates are held back 1–5 s and merged |
| One Response carries the whole table | 25 routes per message |
| The advertised metric is the receiver's hop count (the sender adds the hop) | The receiver adds the cost of the interface the message arrived on |
| Split horizon only | Split horizon with poisoned reverse is common; route poisoning announces a lost route at metric 16 |
| A passive interface neither sends nor listens, matching the computation | A passive interface still listens |
| No authentication, no route tags, no next-hop field | All three exist in RIPv2 |

## Tests & benchmarks

`tests/rip-exchange.test.ts` covers the frames, a cold start (the same tables as
the computation on a chain, a triangle, a shared segment, an internet edge, and
rings with cross-links of 4 to 10 routers), hop-by-hop propagation, split
horizon, rounds, a stepped animated run, a restart, the refusals, each ignored
message and its reason, a reported shortfall, the console, and Silent RIP with
its level-driven default. `tests/bench.test.ts` budgets the headless exchange at
5 and 15 routers on the `ripStress` fixture and checks it reaches the full
converged tables there.
