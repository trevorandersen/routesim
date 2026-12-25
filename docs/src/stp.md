# Spanning Tree (IEEE 802.1D)

Managed switches break their own loops. Each starts out claiming to be the root, tells its neighbours what it knows in BPDUs, believes a better claim when it hears one, and blocks a port when a neighbour can serve that cable better. Nothing else decides the tree: **if a switch knows who the root is, a BPDU told it.** Withhold that BPDU and the switch stays wrong.

This replaced a solver that looked at the whole network at once, worked out the answer, and then animated BPDUs that agreed with it. The design is Astra's ([`reviews/astra_stp_design_20261219.md`](../../reviews/astra_stp_design_20261219.md)); [Status](#status) says how much of it is built.

| File | What it is |
|---|---|
| `src/stp-bridge.ts` | One bridge. Given its own state and one local event (a BPDU, a timer, a cable up or down), it changes its state and says what to send, which timers to set and what it decided. Pure |
| `src/stp-network.ts` | Bridges, cables and the clock ([scheduler.md](scheduler.md)). Carries BPDUs between bridges, and judges from outside whether they have settled. Pure |
| `src/stp.ts` | The adapter: reads the topology out of `state`, lets the bridges settle, publishes the result |
| `src/stp-run.ts` | The run a learner watches: BPDUs as frames, decisions as sentences |

## What a bridge does

- **Compares** claims by root bridge ID, then cost to the root, then sender's bridge ID, then sender's port number, then its own port number. Lower wins each time. A bridge ID is the priority, then the base MAC. Every cable costs 1.
- **Believes** a better claim than the one it holds on that port, a repeat of it, and *any* change of story from the bridge it already believes there, even a worse one. It ignores other worse claims. On a port it speaks for itself, it answers a worse claim with its own.
- **Chooses** the best claim's port as its root port. On every other port it compares what it would send with what it hears: if its own is better it is **designated**, otherwise the port is an **alternate** and blocks.
- **Forgets** what it heard at receipt + 20 s − the age it arrived with. Each bridge that passes the root's news on adds 1 s to its age. A cable that goes down takes what was heard over it at once.
- **Waits**: a port that becomes eligible is listening for 15 s and learning for 15 s before it forwards. A port that must block does so immediately, before any other opens.
- **Reports** a port that opens or closes: it forgets learnt addresses and sends a Topology Change Notification toward the root every 2 s until it is acknowledged. The root then flags its BPDUs for 35 s, and each switch that sees the flag come on forgets its learnt addresses too.

A timer is never cancelled. It carries the revision of what it was set for, and is ignored if that has moved on. At one instant arrivals come first, then expiries, port changes and hellos, so a refresh that lands exactly when the old information expires still counts.

## When it has settled

`StpNetwork.verdict()` can see the whole network, which no bridge can, so it only watches: it sends nothing and repairs nothing. Settled means that for two hello periods no bridge has changed its mind, every eligible port forwards, no notification is unacknowledged, and the two ends of every cable agree on the root and on which of them speaks for it.

If the bridges go quiet and still disagree for longer than the maximum age, or are still changing after 120 virtual seconds (or 250,000 events), the run **fails and says why**. A timeout is never reported as success.

## The settled tree everything else reads

`runStpConvergence()` is called before every run, and `networkEdited()` after every edit (the `recomputeStp` callback). It reads the topology and, if that has changed, lets a fresh set of bridges settle on it: unseen, in virtual time, losing nothing. The answer is kept until the topology changes, so an ordinary run pays only for reading the topology. It is published into:

- `config.stp.{bridgeId, rootId, rootCost, ports}`, where each port has a role, a state, and the last BPDU it holds (`heard`) as the evidence for it;
- `link.stpBlocked`, true while either end is not forwarding. `linkDataBlockReason` ([devices.md](devices.md)) turns it into "SW3 Ethernet2 is an alternate port…", and the canvas into "STP blocked at SW3". Which *end* blocks is the lesson, so both name it.

All of it is derived: never saved, never in an undo snapshot. Only `enabled` and a non-default `priority` round-trip. Reading the tree (`show spanning_tree`, the inspector) changes nothing.

`networkEdited()` also forgets learnt MAC addresses when the blocked set changes. Changing a bridge priority used to move the data path and leave the old addresses in place, so the next ping was lost.

**Bridge MACs come from switch names** (`bridgeMacOf`), so the same script always builds the same tree.

## Watching it

| Command | What it shows |
|---|---|
| `stp` | From cold: every switch claiming to be the root |
| `stp replay` | The last change to the network again, from the tree as it was before it. Shut a cable, then replay it to watch the backup path open |
| `run stp`, `run stp replay` | The same without animation, with the verdict |

The three kinds of run (animated, stepped, headless) send the same BPDUs at the same times; a test compares them.

- **Time** is the bridges' own, shown on each log line and packet row. While BPDUs are crossing, the canvas runs at the rate that takes a 10 ms link one Speed setting to cross. With nothing crossing it skips to the next thing that matters.
- **Step** goes to the next thing that tells a switch something new.
- **Hellos that only repeat** what their receiver knows are in the packet list but not drawn: there are about fifteen rounds of them while the ports wait.
- **An edit during the run** happens to the switches in it, at that moment.
- **Why?** on a packet row gives what the receiver decided, and what made the sender send it.
- **Loss** applies to the animated run, as elsewhere. A run that fails because of it says so, and the canvas then goes back to the lossless tree.

## Choices made

**How long time lasts.** A run's clock starts at 0 and ends with the run. Between runs no time passes and nothing expires. [scheduler.md](scheduler.md) gives the rule for any later user.

**Long chains.** News of the root is dropped at 20 s and gains 1 s per switch, so it can be relied on across 20 switches in a row and no further. Beyond that the far switches keep losing the root and finding it again. The old solver had no such limit. A real network has it (it is why 802.1D recommends a diameter of 7), so it is kept and explained: `stp` fails and names the switch that is too far out. **A long chain still carries data**, since it has no loop to block. A ring large enough to put a switch more than 19 cables from the root is not protected.

## Not modelled

- One tree per switch, not one per VLAN. No RSTP. The timers and the cost of 1 cannot be changed.
- **A loop closed through a hub, an unmanaged switch, or a switch with spanning tree off is not broken.** BPDUs go only over a cable straight between two managed switches running it. A port to anything else forwards at once.
- Two joined switches with the same bridge ID cannot tell each other apart. `stp` refuses to run and names them; nothing repairs the tree.
- A real switch ages addresses faster throughout a topology change. Here they are forgotten once, when the flag comes on.
- The EtherType `0x0802` on a BPDU is this simulator's marker. A real BPDU has none.

## Status

| Slice of the design | State |
|---|---|
| 1 · Local causality, 2 · Cold election | Built. Settled trees are checked against the old solver (now only in `tests/fixtures/stp-solver.ts`) on several hundred random networks |
| 3 · Data plane and warm edits | Edits, repairs, topology changes and replay are built. **Sending a ping during a run is not:** one run owns the simulator at a time, so what a learner can see is that a port is not forwarding yet and when it will be |
| 4 · Engine and teaching surfaces | Built, except a scripted schedule of which BPDUs to drop (use link loss), and an offline browser test |
| 5 · Performance | Built: [benchmarks](../benchmarking.md) for a cold election and for an unchanged network |

## Exports

- **`stp.ts`** — `runStpConvergence()`, `networkEdited()`, `networkReplaced()` (a load), `readTopology()`, `topologyBefore()` (what `stp replay` starts from), `publishRun(run)`, `stpPortNotes(info)` (a port's evidence in words), `isStpParticipant`, `isRootBridge`, `bridgePriority`, `DEFAULT_BRIDGE_PRIORITY`, and `stpRingFault(ring)`: what stops a ring of switches being a place for spanning tree to work, or `null` when it is intact and one side of it is blocked (a scenario's `stp` goal).
- **`stp-run.ts`** — `StpRun` (the engine's `sim.stpRun` while one is on), `StpOutcome` (`sim.stpOutcome`, `SimResult.stp`), `stpOutcomeLines`, `seconds`.
- **`stp-network.ts`** — `StpNetwork`, `duplicateBridges`. **`stp-bridge.ts`** — the reducer's `powerOn`, `portUp`, `portDown`, `receive`, `timerExpired`, `configFor`, and the comparisons.
