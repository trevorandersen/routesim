# Frame-driven spanning tree for RouteSim

Implementation brief for Fable · 19 December 2026 · reviewed at `57aac2f` · proposed, unimplemented

**Acceptance criterion.** Two switches start claiming to be root. Suppress every BPDU from the better bridge while keeping the wire up. Its neighbour must keep claiming itself as root. Deliver one superior BPDU and step once. The neighbour must change its mind, identify the received frame that caused the change and start advertising its new information. Repeat after the information expires. A correct final diagram alone cannot pass this test.

Build a bounded, classic 802.1D-style teaching model. Keep one tree across VLANs, unit path costs and direct wired links between participating managed switches. Retain RouteSim's immediate edge forwarding for other peers. Explain that a hub, unmanaged or STP-disabled switch in a cycle can leave an unprotected loop. Defer shared segments, RSTP handshakes, per-VLAN trees, custom timers and byte-level LLC encoding. No new dependencies.

## 1. Reproduce the lesson

I built this in the browser. PC-1 and PC-2 self-assigned APIPA addresses before I added the triangle. Clearing PC-2's ARP cache forced a broadcast. With unmanaged switches the same request crossed SW-2 ↔ SW-1 twice and the simulator reported a storm. Making all three managed blocked SW-2 ↔ SW-3. The ping reply traversed SW-1. Shutting SW-3 ↔ SW-1 moved the reply onto the previously blocked link. Both managed pings succeeded. Today the change is instantaneous.

For repeatable tests, pin bridge priorities A < B < C (4096, 8192, 12288). Wire A–B, A–C, B–C, PC-1–B and PC-2–C. Enable Auto-DHCP and APIPA fallback without a DHCP server. Obtain addresses from the hosts. Do not hardcode the browser's random addresses.

| Observation | Required evidence |
|---|---|
| Cold start | All three bridges initially advertise themselves. No bridge knows A won until it has local evidence. |
| Stable tree | A is root. B and C use A. B designates B–C, C blocks its end on the sender bridge ID tie-break. B's BPDUs still arrive at C. |
| Shut A–C | C discards only the failed port's information. Fresh B information gives C cost 2 immediately. C's B-facing port still needs two forward delays. |
| Probe during recovery | A fresh ARP from PC-2 cannot pass yet. Show the closed port, its state and remaining delay. After forwarding, the reply uses B–C. |
| Restore A–C | C learns the better path from A, blocks C–B before opening C–A and returns to cost 1. No circulating data frame. Neither PC renumbers. |

## 2. Replace the source of truth

[stp.ts](../src/stp.ts#L83) computes a whole graph. [buildStpEvents](../src/simulation.ts#L481) starts with the winners. [handleBpdu](../src/handlers/switch.ts#L27) reads the answer to decide which messages to relay. [beginRun](../src/engine.ts#L142) resets the answer again. Remove that cycle.

* Put a pure reducer in `src/stp-bridge.ts`. Its input is **one** bridge, its configured ports, local time and one local event. Its output is updated local state plus transmit, timer, forwarding and explanation effects. No global state imports, peer priorities, graph traversal or remote port roles. The adapter supplies local carrier and edge classification only.
* Use `src/stp.ts` as the runtime adapter. Own a bridge map, incident-port index, event queue and bounded evidence log outside device config. Reuse `bridgeMacOf`, actual Ethernet slot numbers including holes, and stable physical link identity. A port incarnation changes on removal, rebinding or carrier loss. A queued frame for an old incarnation cannot hit a replacement cable.
* Publish read-only snapshots into the existing derived `config.stp` fields and `link.stpBlocked` for consumers. Track per-end state separately. Keep administrative shutdown independent. Never seed a new election from a projection. Move the old solver to test fixtures for differential checks on healthy supported graphs, then remove its production imports. No oracle fallback on timeout.

Proposed minimum internal records, with all times in virtual milliseconds

```ts
type Bid = { priority: number, mac: string }
type Vector = { root: Bid, cost: number, sender: Bid, txPort: number }
type Received = {
  vector: Vector, frameId: string, receivedAt: number, expiresAt: number,
  age: number, hello: number, maxAge: number, delay: number
}
type Phase = "disabled" | "blocking" | "listening" | "learning" | "forwarding"
type Port = {
  slot: number, linkId: string, incarnation: number, received?: Received,
  role: StpRole, phase: Phase, phaseSince: number, nextTransition?: number,
  infoRevision: number, phaseRevision: number
}
type Bridge = {
  id: Bid, root: Bid, cost: number, rootPort?: number,
  ports: Map<number, Port>, helloRevision: number
}
```

Keep formatted IDs for display. Order priorities, canonical MAC bytes and numeric ports numerically, never locale-sort Ethernet10 before Ethernet2. Reject duplicate live bridge IDs in a participating component with an actionable diagnostic. Keep device IDs out of protocol comparisons.

## 3. Wire rules and local decisions

Extend [BpduPayload](../src/types.ts#L872) as a discriminated union. Configuration carries the vector, message age, max age, hello, forward delay, TC and TCA bits. TCN carries only its kind. Keep the group MAC, untagged frames and internal sentinel in [frame.ts](../src/frame.ts#L270). Label the sentinel as simulator metadata. Retain legacy capture rendering for missing fields. Each send gets a fresh frame ID. Parent event IDs belong in trace metadata only.

1. On cold start, initialise every bridge before delivering anything. Each claims itself at cost zero, starts participating ports designated/listening, and emits a configuration BPDU on every designated inter-switch port. A root repeats every hello. An isolated bridge elects itself locally.
2. On receipt, validate port incarnation, carrier, payload, timers and age. Consume link-local traffic before VLAN learning, flooding or normal data admission. Reject expired information without refreshing it. Compare the incoming vector to the stored advertisement on that port. Accept superior information, refresh equal information and replace changed information from the same designated sender and port even when worse. Ignore other inferior claims. A designated bridge answers an inferior claim with its own current information. Coalesce replies per port and timestamp.
3. Recompute locally. Compare self (own ID, zero cost) with each live external candidate ordered by root ID, advertised cost + 1, sender ID, sender port, local receiving port. Exclude self-originated candidates. The best external port is root. For each other participating port compare our advertised (root, local cost, own ID, transmit port) with the received vector **without** adding ingress cost. Designate when ours wins or no record exists. Otherwise block as alternate. Clear superseded remote information when taking designation. Record the first differing field and both values.
4. Apply blocking immediately, cancel obsolete transitions, then start newly eligible ports listening. Listening → learning → forwarding takes one forward delay per arrow. Keep progress across refreshes and eligible-to-eligible role changes. A blocked port never learns. A learning port may learn source MACs but cannot deliver user traffic. Direct carrier loss disables the port immediately and invalidates its record. A remote loss with carrier up is learned only through changed advertisements or expiry.
5. On a changed root, cost or designation, send updated configuration on designated ports. On every valid root-port refresh propagate fresh information downstream even when roles stay put. Non-roots cancel their own periodic hello. Age stored information against elapsed virtual time. Send zero age at the root, otherwise received age + elapsed residence + 1000 ms per relay. Suppress transmission at max age. Schedule expiry at receipt + max age − received age. A stale timer cannot erase a newer refresh. Never reset age to zero when recycling old root information.
6. For topology changes, invalidate local dynamic entries on a port leaving forwarding. Preserve static entries. In the first slice flush local dynamic entries on forwarding-set changes and document that simplification. For release, originate TCN on the root port for a non-edge forwarding change, retry every hello until acknowledged on that port. A designated receiver acknowledges on that segment with TCA and signals upstream. Root sets TC for max age + forward delay. Propagate TC downstream, shorten dynamic FDB ageing to forward delay while active, restore normal ageing on clear. Track last learned time per dynamic entry. Do not flood TCN as data or let periodic refreshes retrigger it.

Default hello 2 s, max age 20 s, forward delay 15 s. See [Cisco's classic STP timer reference](https://www.cisco.com/c/en/us/support/docs/lan-switching/spanning-tree-protocol/19120-122.html). These are protocol times, independent of animation speed. Fixed defaults and the one-second relay increment are teaching choices. A long path can exhaust the age budget. Report it, including the discarded advertisement and hop, without silently increasing max age.

## 4. One scheduler, two ways to observe it

Share the [transport proposal's queue contract](astra_transport_design_20261219.md#8-one-clock-and-one-delivery-path). If transport has not landed, extract the minimum generic scheduler first. No browser timers per switch. Order by virtual due time, priority and stable serial. At a timestamp apply committed carrier edits, then arrivals and local reactions, then information expiry, phase changes and scheduled sends. Batch simultaneous port closures before opening any port. Give every wire positive transit time. Use configured one-way latency, default 10 ms. Stable initial ordering uses bridge ID and physical port. Bound same-time work.

* **Explicit experiment.** `stp` and `run stp` cold-start the same reducer after admission. The builder returns intent, never an already delivered first frame. No preselected root as run owner. Pause freezes virtual time. Step advances to the next causal event and its local effects. Skip idle time with a visible clock jump. Allow a paused link edit and a one-shot ARP/ping probe against the current state without starting a second run. Keep the probe's outcome separate. A probe must never fast-forward its own path to forwarding.
* **Ordinary editing.** Start from the last settled runtime, apply just the local changes and drain silently to a bounded settlement for existing instant canvas feedback. Save the pre-edit checkpoint and edit for a proposed `stp replay` action. Replay on an isolated copy with the original event order and loss decisions. Label the overlay and restore the live view on exit. This lets a learner watch failover after clicking Shut. A cold election cannot demonstrate warm failover.
* **Ordinary traffic.** Reuse the settled snapshot across pings, DHCP, APIPA boot and scenario checks. No new election per command. Freeze idle protocol time between experiments. For clock-driven runs advance protocol deadlines alongside traffic until the requested observation completes. During migration legacy hop runs use a fixed settled view, explicitly labelled. For an active edit invalidate affected in-flight deliveries, never overwrite the running tree with an editor preview.
* **Wire admission.** Initial, triggered and periodic sends all pass through the same link checks, latency, capture and loss logic as later transmissions. Preserve powered-off and shut drops. BPDUs bypass STP data blocking on both ends. Match existing control-frame treatment for authentication. Recheck at arrival. Split [linkDataBlockReason](../src/devices.ts#L494) into sender and receiver checks so a learning receiver can see a frame before dropping it. Keep `link.stpBlocked` for display and reachability summaries. Keep `silentStp` purely presentational.
* **Loss.** Maintain seeded animated loss and documented headless omission with a result note. Add deterministic drop schedules keyed by directed link, BPDU kind and send ordinal for both runners. Never consume traffic RNG during editor preview. A silent preview assumes lossless links and says so. A failed experiment retains its own evidence until dismissed. Do not present preview results as observed convergence.

## 5. Decide when to stop without deciding the tree

A passive observer may inspect the graph to **verify** the outcome. It cannot send frames, select ports or repair bridge state. Check per connected component of up participating links after each batch.

1. Require one self-root and agreement on its ID. Every other bridge has one root port with live supporting information. Following these ports decreases cost by one per hop and reaches that root. Each segment has one designated end and a root or alternate peer with matching current information. All eligible ports forward and alternates block. The forwarding graph spans the component without a cycle. An isolated participant is a valid singleton. Zero participants is an explicit unavailable result.
2. Require no pending phase changes, unacknowledged topology notifications or non-periodic corrective sends. Require two consecutive fresh root advertisements propagated to every dependent root and alternate port since the last structural change, plus at least two hello periods of stable roles and phases. Use trace-only causality to distinguish refresh rounds. A singleton needs only local settlement. A finite TC ageing window may remain active. Show its deadline. Freeze future periodic work in the checkpoint. For scripted experiments extend the observation through the last requested fault, probe or expiry and restart the stability check there.
3. Bound a normal experiment at 120 virtual seconds after its last requested edit or fault and 250,000 dispatched events total as initial engineering limits. Include a same-time cap and cancellation checks. Test and tune against the benchmark fixtures. Give delayed, discordant, age-limited and budget-exhausted runs distinct diagnoses. Never promote a timeout to success or label repeated hellos a broadcast storm. Reserve storm detection for actual recirculating data. Exclude control renewals from the existing step cap and loop fingerprint.
4. Report status, component roots, blocked **port endpoints**, virtual elapsed time, last change, BPDU sends/deliveries/drops by kind, and the first unsatisfied condition with witness IDs. Count wire transmissions independently of timer events and UI steps. Keep existing `SimResult.success` and command `ok` consistent with this verdict. If data is unsafe show the observed state and diagnosis. Never fix it with a hidden graph pass.

## 6. Integration checklist

| Surface | Change |
|---|---|
| [Engine](../src/engine.ts#L347), [commands](../src/commands.ts#L901) | Replace the no-storm success predicate, first-event origin assumption and steps-as-BPDUs summary. Update animated finish, headless drain, silent dispatch, Stop and all empty-queue exits. Commands refused while busy leave state untouched. |
| [State](../src/state.ts#L641), [app](../src/app.ts#L34), [config](../src/config.ts#L296) | Replace unconditional convergence with change tracking and a single drain per committed edit. Preserve unrelated bridges. Invalidate on priority, MAC, participation, power, slot, cable or carrier changes. Move and rename preserve state. Import, reset, undo and redo rebuild from configuration, invalidate old generations and discard replay. |
| [Switch CLI](../src/terminal/switch.ts#L103), [scenario checks](../src/scenarios.ts#L770), [ring diagnostic](../src/stp.ts#L274) | Reads must be pure. Show current time and receiving port evidence. Grade in an isolated runtime including queues, forwarding database, counters and RNG. Restore on exceptions. Preserve existing ring fault checks and distinguish pending convergence from disabled STP. |
| [Types](../src/types.ts#L315), [normalisation](../src/normalise.ts), [switch handler](../src/handlers/switch.ts#L56) | Persist existing enabled, priority and base MAC only for STP. No received vectors, timers, phases or blocked state in JSON, autosave, scripts or Undo. Audit every forwarding check for listening and learning. Do not let BPDUs populate the MAC table. |
| [Canvas](../src/canvas.ts#L303), [inspector](../src/inspector.ts#L1131), [explanations](../src/explain.ts#L181) | Label the **end** that blocks. Show root, cost, role, phase, last BPDU, received age, expiry, next transition and the decisive comparison. Distinguish root origination, downstream advertisement, inferior reply, expiry and TCN. Keep keyboard-accessible equivalents and text alongside colour. |

Example Events row — “C Ethernet2 blocked at 0.020 s. Both paths advertise root A at cost 1. B's bridge ID is lower than C's. Inspect BPDU #17.” Link to the actual packet and previous decision. Timer rows link back to the frame or carrier event that armed them. Add time and cause to capture comparisons. Keep `stp` and `bpdu` filter tokens. Summarise repeated hellos without deleting packet evidence.

## 7. Delivery order and tests

Each slice should have a failing test before switching the caller. Keep incomplete paths internal until they can own the result end to end.

1. **Local causality.** Two bridges, then A–B–C. Test suppressed superior frames, delayed receipt, a worse update from the current designated sender, an ignored inferior competitor and lost refreshes. After the final accepted BPDU at time t with age a, expire exactly at t + 20000 − a. A valid refresh at that instant wins. Verify stale timers and old cable arrivals do nothing. A bridge two hops away cannot know the winning root before two deliveries.
2. **Cold election.** Add the triangle from §1, disconnected components, a diamond with equal-cost paths, numeric port tie-breaks, priority and MAC changes, gapped ports, collapsed LANs and a shut cable. Permute device and link array order with physical slots pinned. Compare settled healthy roles to the old solver. Drop every superior BPDU in one direction and require an explicit disagreement even if no data storm occurred. Drop one hello and require recovery without restarting forward delay.
3. **Data plane and warm edits.** At 14999, 15000, 29999 and 30000 ms from eligibility verify listening, learning, learning and forwarding respectively using probes just after timer processing. Verify source learning only in the latter two phases. Run §1 with cold and warm ARP. Compare immediate physical failure with missing BPDUs on a live wire. Test a powered-off root, restored lower-priority bridge, double flap, TCN retry after lost TCA, TC ageing and static MAC preservation. Keep the unmanaged storm as a negative control.
4. **Engine and teaching surfaces.** Compare normalised wire and decision traces between animated, paused/stepped, silent and headless runs with the same loss schedule. Exercise Stop mid-learning, busy rejection, preemption, capture replay, edit replay, import, Undo, repeated CLI inspection and throwing scenario checks. Assert no live timer leaks or mutation from reads. Add a bundled offline browser test of the APIPA lesson plus a manual keyboard walkthrough.
5. **Performance and release.** Preserve [existing STP coverage](../tests/stp.test.ts). Split [benchmarks](../tests/bench.test.ts) into cold election, single-link repair, unchanged reads and repeated traffic. Keep the 10/30-switch ring-with-chords fixtures. Record p99, wire events and peak queue size. Retain the old 500/2500 µs budgets as comparisons for the fast path. Measure and justify separate cold budgets before changing gates. Include a long chain that reaches max age. Cache only unchanged settled views. Bound capture memory and avoid rescanning every link per BPDU.

Run `bun test tests/stp.test.ts` plus new suites, `bun test`, both TypeScript checks from [CLAUDE.md](../CLAUDE.md), and `bash build.sh`. Run the repository gate `./gate.sh` unpiped for the final verdict. Exercise the generated HTML offline. Update [STP docs](../docs/src/stp.md), engine and timing docs, testing and benchmark maps, console help, in-app guide, README, CLAUDE.md and the standalone user guide. Call out the direct-link, edge, ageing, virtual-time and loss assumptions. Never hand-edit the generated bundle.

**Done when** a learner can stop on the exact frame that changed C's root port, predict when PC-2 can reach PC-1 again, and verify that prediction against a timestamped probe. Withholding that frame must change the trace and, until fresh evidence arrives, the decision.
