# RouteSim architecture review · 15 December 2026

Based on `main` at `9fe2dfc` and the 21 findings in `astra_review_20261214.md`. This is a design recommendation. The experiments below used local probes and a disposable copy of the source.

**Keep the current layering. Give each rule one owner and make callers use it.** The strongest recurring problem is that several modules can each decide what the same object means, change it, and tell the learner what happened. Those decisions can disagree even when the import graph is clean and the entire test suite passes.

I would start with the distinction between a cable and a line on the screen. It gives a small, testable way to improve edit handling, model integrity, performance and learner feedback at the same time. Ship the four urgent corrections from the December review without waiting for a wider redesign.

## What the last round of refactoring got right

The November work gives good precedents. `DEVICE_SPECS` now owns capability roles, `occupiedPorts` resolves competing port claims, and `beginRun` owns simulation preemption. The engine and per-device handlers have a clear dependency direction. The bundled application, scenario solutions, seeded runs, browser API and benchmark budgets give a practical way to change internals safely.

The gap is between the **dependency graph** and **who makes decisions**. `tests/architecture.test.ts:75–119` checks import paths. It cannot tell whether the inspector and a router shell interpret an empty field the same way, whether a callback can observe half an edit, or whether a drawing participates in a network calculation. Each of those needs a behavioral contract.

For example, `docs/architecture.md:260–262` says all editing surfaces converge on the same mutations. The inspector resolves an interface and sets the address directly in `src/inspector.ts:838–861`. The console and router shell go through `setRouterInterfaceIp` in `src/terminal/router.ts:289–299`. Different text entry behavior is useful. The decision about which interface changes belongs in one place.

## Three experiments that expose the problem

These are follow-up observations, separate from the original defect count.

### 1. A view operation changes packet delivery

Create two disconnected networks. A is on S1. B, C and D are on S2 in that cable order, with addresses `10.0.0.1`, `.2` and `.3` on a /24. Compare two runs, adding `group Lab A B` in just one. In both, ping B to C to warm the tables, run `shut A S1` and repeat the ping.

| Observation | Separate PCs | A and B grouped |
|---|---|---|
| Dynamic MAC entries on S2 before shutdown | 2 | 2 |
| Dynamic MAC entries on S2 after shutdown | 2 | 0 |
| Next Echo Request leaves S2 on | Ethernet2 | Ethernet2 and Ethernet3 |
| Ping result | Success | Success |
| Runtime diagnostics | Clean | Clean |

D receives a copy in the grouped case. A passing ping and clean diagnostics conceal a different lesson about switching. The physical network was identical.

`flushLearnedMacs` in `src/state.ts:602–633` builds adjacency from every link. The proxy lines make the walk cross Lab from S1 to S2. On an isolated copy I skipped proxy edges in that walk alone. Both runs then retained two entries and forwarded only to C. All 2,014 existing tests passed on the experimental copy. That establishes a local cause. It still leaves every future graph walk responsible for remembering the same exclusion.

### 2. One undo entry can contain many observable partial edits

I counted callbacks around one `link Lab S` on a managed 24-port switch, using the real spanning-tree computation and counters in place of the views. Unlink produced the same counts.

| Workstations connected | Undo entries added | Spanning-tree computations | Panel sync requests |
|---:|---:|---:|---:|
| 1 | 1 | 1 | 2 |
| 8 | 1 | 8 | 9 |
| 24 | 1 | 24 | 25 |

For eight PCs the panel saw cable counts `1, 2, 3, 4, 5, 6, 7, 8, 8`. I counted synchronous calls. Browser paints and elapsed time were outside this measurement. `asOneChange` suppresses inner undo entries, while `connectGroup` calls the entire public `addLink` operation for every PC. Each invokes group maintenance, MAC invalidation, spanning-tree convergence and panel synchronization. The application callback also renders the canvas (`src/devices.ts:506–527,1398–1402,1495–1507`, `src/app.ts:31–35`).

This is a correctness concern even on a fast machine. A panel, observer or future validation step can act on a state the user never intended to commit.

### 3. An accepted command can have the wrong meaning or no effect

* `add computer A` followed by `vlan A add 10` reports success and adds switch configuration to a PC. Diagnostics stay clean. The exported topology is unchanged. This is a sibling of D17. The switch operation validates a VLAN ID without first requiring a switch (`src/commands.ts:380–388`, `src/terminal/switch.ts:202–217`).
* On a fresh canvas run `add computer A`, `ip A 10.0.0.1/24`, `move A 330 400` and `undo`. Repeat the identical `ip` command. I compared `networkSnapshot()` before and after. The strings were equal, but undo depth grew from two to three and redo depth fell from one to zero. `redo` then reported success without restoring the move (`src/terminal/host.ts:46–57`, `src/state.ts:693–705`).

The distinction between rejected, unchanged and applied matters independently of the message displayed. Tests already check that rejected commands preserve redo. Add the same guarantee for unchanged commands.

## Recommended boundaries

| Decision | Owner | December findings |
|---|---|---|
| Which devices, ports and links exist, and which edits are legal? | Topology and device operations | D03, D10, D17, D19 |
| What represents them on the canvas, and which real objects does a gesture target? | Layout and selection | D11, D12, D19 |
| Can this interface carry this frame or contribute this prefix? | Network queries and protocol rules | D04–D09, D16 |
| Which state survives saving, replacing a network or finishing a run? | Snapshot, storage and session lifecycle functions | D01, D02, D18, D20, D21 |
| What happened, how is it graded and how should it be explained? | Typed operation results, scenario evaluator and presenters | D02, D13–D15 |

These are responsibilities. They can be introduced as ordinary TypeScript functions inside the existing application. Keep the single offline HTML build and the synchronous packet engine.

### Separate the physical network from its layout

Workstation groups have two jobs. They record an ordered set of real PCs for actions such as resize, delete and DHCP. They also hide PCs on the canvas. A collapsed LAN, by contrast, represents a region of the drawing. Removing the LAN node expands it. Sharing a generic container deletion rule between these two would be unsafe.

* Store one authoritative, validated membership list for each workstation group. Build the reverse lookup from it. Validate distinct PCs, exclusive ownership and size after resolving imported IDs. Resolve deletion from validated membership alone.
* Compute LAN membership from physical adjacency with explicit stopping rules. Map physical endpoints to visible owners for drawing. Combine edges with the same visible endpoints, omit internal edges, and retain the underlying cable IDs for selection and packet highlighting. A group spanning disjoint networks must never make either switch reachable from the other. Initially refuse a collapse that cannot be represented faithfully.
* Give network algorithms a physical adjacency API. Keep hidden physical cables and wireless associations. Provide separate queries for structural connections and live forwarding. A shut cable still occupies a port. A display edge occupies none.
* Make a canvas line a separate type with no writable `shutdown` field. Resolve a gesture or console request to physical targets before calling an edit. For a group, I recommend `shut` and `noshut` apply to all represented cables. Show a mixed state when some are down. For ambiguous LAN actions, offer the physical cables or ask for expansion. Those are proposed interaction choices.

**Migration.** First put read-only queries in a module below `state.ts` and `devices.ts` that accepts network data as arguments. This avoids a new import cycle. Move MAC invalidation and LAN discovery first. While legacy proxies still exist, test that physical queries exclude them. Then derive the lines for canvas and inspector, preserve selection by stable target IDs, and rebuild legacy view data when loading older files. Keep existing file and browser API compatibility through adapters until callers have migrated.

The important step is to change what a caller **can see**. For example, give the function that discovers affected switches a list of changed IDs and a query such as `physicalNeighbours(id)`. It can then decide where to stop at a router. It has no reason to import global state or know that groups exist. Test the neighbour query with hidden, shut and proxy links. Test the switch walk with a tiny graph and no editor at all. This separates the two rules and makes it clear which one broke.

### Give each logical edit a commit point

Today callers coordinate validation, undo, mutation, invalidation and redraw. I counted 122 source lines calling `pushUndo()` across 15 files. Several operations already do the right thing individually. The repeated decision is what makes the next omission likely.

Start with a small function for one family of edits. For a group link, an operation should proceed in this order.

1. **Resolve and plan.** Look up the group and real target, validate roles and reserve ports in a local plan. Preserve the documented behavior when only some PCs fit. The plan lists the exact members to connect and warnings for the remainder.
2. **Return early when rejected or unchanged.** Preserve both history stacks. Let the caller clear a transient gesture or show a message independently.
3. **Apply the planned edits together.** Capture the before-state once. Use internal primitives that do not push undo, call UI hooks or recompute derived state. Stage the affected records until the plan is valid, or restore on failure. A flag suppressing undo provides no rollback.
4. **Reconcile once.** Repair selection and session references, invalidate affected learned entries and recompute required derived state. Include both sides of a removed bridge or cable. Publish one history entry and one view refresh after the state is consistent.

A script is a sequence of commands with observable intermediate reads. Preserve the current behavior of reporting rejected lines and continuing. A `show` or `run` in the middle must see the preceding configuration. Batch one logical edit at a time, even when several edits share one undo entry. Keep keystroke drafts and the inspector's focus-based undo grouping in the UI.

**Acceptance test.** For the 24-PC example, require the same physical assignments, warnings and one-step undo, at most one spanning-tree recomputation and no intermediate panel state. Verify partial capacity, a repeated request, and undo followed by an unchanged edit.

### Model identity and capability explicitly at the point of use

`DeviceConfig` in `src/types.ts:512` is a partial intersection of every device's configuration. This is convenient for generic readers. It also permits a VLAN table on a PC and a host address on a router. The existing strict TypeScript settings cannot rule out those combinations.

Start by narrowing **writers**. Use the existing role registry when resolving a host, switch or router. Return a typed target or a rejection before entering the edit. Let the console, inspector and device shell parse their respective syntax and pass the same validated intent to an operation outside `terminal/`. Preserve an editable but broken lab. A wrong gateway or an access/trunk mismatch is a valuable exercise. A PC with a switch-only configuration field is a model error.

Use an explicit key for router interfaces. For example, within one router the following alternatives cover current attachment rules.

```ts
type InterfaceKey =
  | { kind: "cabled", peerId: string, vlanTag: number | null }
  | { kind: "parked", portName: string, vlanTag: number | null }
```

The parent has `vlanTag: null`. It never means “any tag.” Resolve an omitted tag once at the input boundary. Split read-only lookup from creation. Use the same equality rule in configuration, packet ingress, route lookup and script export. Ingress must never create an interface or fall back to a tagged sibling when there is only one candidate. Keep the current pinned and implicit port naming rules. If parallel links to a peer are added later, revisit the cabled key then.

**Acceptance test.** Apply the parent and VLAN edits in both orders through console, shell and inspector. Verify both identities, addresses and roles after unplug, reattach and script replay. Send untagged frames with one and two tagged rows and require the same rejection and unchanged ARP tables. A previous isolated stricter-ingress experiment passed all 30 solutions and 2,014 tests.

### Share network facts while keeping protocol decisions separate

Several different questions currently use similar words such as “connected” or “up.” Combining all of them into one `isActive` predicate would create another source of disagreement.

| Question | Shared fact or policy | Keep separate |
|---|---|---|
| Is a port occupied? | Real attachment and media, including a shut cable | Layout visibility and forwarding |
| Is a prefix directly connected for routing? | Cabled, addressed and administratively up, as in `src/routing.ts:27–34` | RIP activation, OSPF area and passive settings |
| Is a frame eligible for delivery? | Origin power, applicable link gates, actual VLAN representation, receiving NIC and destination MAC | Broadcast, multicast, control traffic and explicit monitor copies |
| Is an address reserved for DHCP? | Enumerate hosts, interfaces, router option and relevant lease owners within the allocation domain | Pool bounds, client renewal and offer ordering |

D05 follows from three separate computations of connected prefixes. Build the live prefix set once per router per convergence and use it in the routing table, RIP and OSPF. A passive interface can still contribute a prefix. Give the DHCP allocators a shared enumeration of reservations, with an explicit scope so independent networks can reuse addresses.

For D08–D09, **a learned entry proposes an output port. Current port rules decide whether the frame may leave it.** Index switch learning by VLAN and MAC, recheck membership for both learned unicast and flooding, and invalidate affected dynamic entries on VLAN, port-mode and MAC changes. Keep static configuration separate. Avoid a blanket flush on every edit. It changes observable learning and hides exactly the warm-cache cases worth teaching.

D06 is a useful limit on this argument. Summary generation is an OSPF algorithm problem. `ospfDatabase` uses `converge(summaries)`, and the exchange checks the resulting expected database (`src/ospf.ts:470–499`, `src/handlers/ospf.ts:521–546`). An omitted summary can be missing from both the expected and actual sets. The exchange can truthfully report synchronization and still leave a route absent. Test the explicitly expected prefix, next hop and packet path for a small topology. Keep the documented distinction between the protocol model and the animated exchange.

### Make feedback a rendering of evidence

`src/commands.ts:68–71` derives success from message prefixes. `src/simulation.ts:204–206` returns a successful self-ping as a string that callers interpret as a refusal. `src/hints.ts:123–155` parses log prose to identify causes. Editing a sentence can change application behavior.

* For edits, distinguish `rejected`, `unchanged` and `applied`. Carry the affected IDs, warnings and a stable reason code where relevant. Preserve the current public `CommandResult` shape with an adapter.
* For flows, distinguish a setup refusal, an immediate result and a scheduled run. A self-ping is a completed result with zero frames. Keep reachability separate from whether a command was valid. A valid failed ping should still satisfy an appropriate negative scenario check.
* Carry the original target, actual resolved address and resolution method. Record the decisive event with structured fields, for example `no-route` with router ID and destination. Let the log, `why` and hints explain the same evidence. Keep heuristic hints for ambiguous failures and label them as such. A dropped copy in a flood is insufficient to declare the whole flow failed.
* Validate scenario expectations as data. Require a known checkable field, an explicit expected value and a comparison appropriate to that field. A set of listening ports and an ordered ruleset have different equality semantics. Preserve legitimate false, zero and empty expectations.

Introduce reason codes beside current prose for the affected cases first. Require a test showing that changing the display text leaves verdicts and diagnoses intact. Avoid rewriting every protocol log in one change.

### Define what survives each lifecycle transition

`buildConfigPayload`, `networkSnapshot`, script export and grading all select different parts of mutable state. Some differences are intentional. A single universal serializer would lose important distinctions.

| Lifetime | Examples | Suggested policy |
|---|---|---|
| Authored network and layout | Devices, ports, interface settings, group membership, positions | Save detached values. Validate relationships on import and rebuild view edges. |
| Learned or session state | ARP entries, DHCP bindings, authenticated links | Specify retention separately for undo, file, autosave and script. Preserve the existing reauthentication requirement on portable restore. |
| Derived state | STP roles, dynamic routes, lookup indexes | Recompute from defined inputs. Invalidate only when those inputs change. |
| Run evidence | Pending frames, headless trace, captures and explanations | Associate with the run and network it describes. Clear incompatible references on replacement. |
| Editor state | Selection, drafts, current tool, dock | Reconcile on removal and explicitly choose what undo restores. |

Have named saves take a detached snapshot immediately. Keep the browser API contract explicit. `routesim.snapshot()` exposes live references for observation (`docs/scripting.md:18`, `src/app.ts:62`). A caller retaining that result will see subsequent edits. Reserve a distinct function for capturing detached values and test that a later nested edit leaves those values untouched.

Make share encoding and decoding enforce the same uncompressed byte limit. Separate autosave preference, latest write outcome and presence of an older stored value. Choose the user message once from those facts. Keep import validation in two stages, first decoding individual records and then validating cross-record relationships before replacing the network.

Centralize the common teardown for load, Clear and undo, with explicit options for differences such as scenario state and surviving terminal sessions. Grading currently saves and restores live configs and frame histories (`src/scenarios.ts:432–479`). As a later change, run a whole check set in a private simulation context so DHCP can affect a subsequent DNS check without changing the learner's network. Only pursue that extraction after the lifetime rules are tested. Avoid copying the entire topology on every frame.

## Implementation sequence and exit criteria

| Step | Deliverable | Evidence to move on |
|---|---|---|
| 1. Stabilize | Fix D01–D04 locally. Add regression tests for snapshot isolation, storage failure, precise identity and ingress. | Both interface orders agree. Failed writes stay visible. The 30 solution scripts still work. |
| 2. Pilot the design | Address D10–D12 and D19 together with physical adjacency, explicit display targets and one group edit commit. | Grouping preserves traces and group edits publish consistent state. Add the no-op and wrong-device tests as their writers migrate. |
| 3. Apply the shared queries | Address D05–D09 and D16. Fix D06 inside OSPF with independently specified expectations. | Compare route sets, next hops and received frames with warm and cold caches. Preserve benchmark budgets. |
| 4. Migrate remaining boundaries | Add typed outcomes, scenario validation, device-specific edits, script coverage and lifecycle checks for D13–D15, D17–D18 and D20–D21. | Equivalent operations agree across supported surfaces and replay. An old trace never explains a replacement topology. |

The implementation order groups related work. Each correction can still be reviewed and committed separately with a failing test first. Keep behavior-preserving extractions separate from changes to learner-visible semantics. Before expanding the design to another subsystem, check whether it removed a duplicated decision or made a previously expressible mistake impossible.

## How to keep the gains

* **Test transformations.** With a fixed seed and identical starting caches, compare the physical packet recipients and forwarding decisions before and after grouping or collapse. Compare stable identities and meaningful fields. Generated IDs, coordinates, animation timing and view labels may differ.
* **Test sequences.** Extend `src/stress.ts:52–95` beyond individual devices. Generate groups, split membership, port changes, shutdown, save, subsequent edit, load, undo and redo. Add ownership and proxy consistency checks to `src/diagnostics.ts`. Record the seed and reduce failing sequences to short regression cases.
* **Test independent expectations.** A serializer and its reader can both omit a field. A routing model and its visual exchange can agree on an incomplete answer. Check an explicit expected value or path in addition to comparing implementations.
* **Enforce boundaries gradually.** Keep the existing import tests. Once a family of operations has migrated, prevent its UI and shell adapters from reaching writable model internals. Start with narrow read-only inputs and operations that accept IDs. Keep real convergence in integration tests. The default no-op callback in `tests/helpers.ts:15–28` is appropriate for isolated tests but can conceal a missing or repeated computation.
* **Update the architecture map when each change lands.** In particular, `docs/architecture.md:202–217,260–262,385–391` describes some goals as universal guarantees. Snapshot restore currently parses its own trusted format in `src/state.ts:726–730`, while external normalization can throw in `src/normalise.ts:549–567`. State which path owns each guarantee and link its test.

**What I would defer.** A framework migration, a global immutable store, a general event bus, a complete rewrite of `DeviceConfig`, and splitting large files by line count. The existing single-page architecture can support these changes. The first milestone is simple. Adding another kind of visual grouping should require no changes in forwarding, MAC invalidation, route selection or DHCP.
