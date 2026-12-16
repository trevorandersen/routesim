# RouteSim implementation review · 16 December 2026

Reviewed `main` at `9567a17` against `9fe2dfc`, the [December findings](astra_review_20261214.md) and the [architecture plan](astra_architecture_20261215.md).

**Keep the changes. Fix the animated Undo regression before release.** Fable has addressed the original examples and substantially improved the topology and routing model. The resolution table tracks fixes to those examples. A broader claim that every surface now has the same semantics would be premature.

## What I verified

* I found all 25 resolution rows and their referenced commits in the 55-commit range. I ran the suite from a clean archive of the tip. All 2,326 tests in 98 files passed, including the 30 solution replays and existing performance budgets. Both documented TypeScript checks passed. A fresh build matched the checked-in HTML byte for byte, SHA-256 `b27606170c5f9dfa758e2a3e750bb6f6bec75e416b901fab04cc3134ae20bda1`.
* I ran additional probes against the real modules with the existing test harness. Animated probes used the real engine with animation scheduling stubbed and `stepOnce()` driving delivery until completion. I compared selected cases with earlier commits. I did not independently replay every original probe or repeat the browser walkthrough. All experiments and the prototype below ran outside the working checkout.
* The pause test change is reasonable. It samples a millisecond beyond the completion boundary and still requires delivery. The D21 repair is present. Nothing here calls for rewriting Git history.

## What to keep

The strongest changes give one piece of code authority over a decision. The physical graph and cable projection take data as arguments in `src/topology.ts`. Group cabling in `src/devices.ts:1776–1809` plans capacity before applying the edit. The group tests count real spanning-tree computations and observe intermediate panel state. Route construction, RIP and OSPF now share a rule for live interfaces. Switches check egress membership even for learned destinations. The warm/cold tests found a further real problem with renumbering. Continue these patterns.

The physical boundary remains partial. `syncView` still materialises proxy links in `state.links` (`src/devices.ts:1939–1960`). The same writable `Link` type still represents both things, and `isPhysicalLink` duplicates `isCable`. Keep the working projection. Migrate graph consumers to narrow queries as they change, then confine compatibility data to the drawing and file/API adapters. I would prioritise the following observed failures first.

## First release gate — protect history across time

### R1 · X4 removes the undo point of a run still in progress

**Confirmed regression between `24a61e0` and `9567a17`.** The intervening production change is `4d18eb1`. On a fresh network, run these commands one at a time.

```text
add computer A at 100 100
add server W at 500 100
link A W
ip W 10.0.0.1/24
cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
move W 400 400
dhcp A
```

Wait for A to obtain `10.0.0.50`, then undo once.

| Entry point | Undo depth before → after DHCP | W after one Undo | A after one Undo |
|---|---|---|---|
| Animated `dhcp A`, parent of X4 | 6 → 7 | (400, 400) | Unassigned |
| Animated `dhcp A`, current | 6 → 6 | **(500, 100)** | Unassigned |
| Shell `cli A dhclient`, current | 6 → 6 | **(500, 100)** | Unassigned |
| Headless `run dhcp A`, current | 6 → 7 | (400, 400) | Unassigned |

The preceding edit is undone as collateral. I also reproduced it on a two-PC group and on animated pings. In the ping case the previous edit was B's IP address. Undo erased it. A previously available redo branch also survived a run that subsequently changed state.

The engine records the before-state at launch (`src/engine.ts:167,663–666`). The shell and console invoke `retractEmptyUndo` as soon as the command returns (`src/terminal/core.ts:301`, `src/commands.ts:1471`, `src/state.ts:686–749`). At that point the first frame is still in flight. Equality of the snapshots says nothing about the edits the run will make.

**Small fix tested.** In a disposable copy I marked undo points as owned by an edit or a run. I exempted the engine's two run-owned pushes from command retraction. The single-host, shell, group and ping probes then preserved the prior edit, and all 2,326 existing tests passed. This was a feasibility test. Before shipping, add regression tests for completion, pause, cancel, preemption, nested `cli`, one undo per group, redo restoring the lease, and a self-ping that finishes synchronously with no changes. A blanket exemption can leave an empty entry for the last case. Give the engine explicit responsibility for deciding when a deferred action has finished and whether it changed anything.

### R2 · The exit test passes with all edits disabled

In a disposable copy I removed just the call to `make()` in `tests/surfaces-agree.test.ts:63`. **All five tests passed.** Fable's one-broken-surface experiment is compatible with this observation. The test can catch disagreement while missing shared failure.

The fixture saves a warm network, then calls `applyConfig` separately before each edit. That deliberately flushes learned switch entries (`src/config.ts:291–296`). S went from three dynamic entries to zero in the exact fixture. B still had two ARP entries. Comparing against the pre-load string at line 86 therefore proves that loading changed something. It cannot establish that the edit did anything or that it invalidated a switch entry.

Rewarm after each restore. Assert the specific mapping that should exist before the edit, the new authored value afterwards, and the expected invalidations and preserved entries. Compare the surfaces only after these assertions. A post-load baseline alone already passed all five real edits in my control. Keep two deliberate failure checks during development — skip all writes, then bypass invalidation on just one surface. Both mutations must fail.

### R3 · Importing a script still destroys redo on zero changes

With A addressed, move it and undo the move. Import a file containing just the same IP command, a comment, or the rejected `vlan A add 10`. All three left `networkSnapshot()` identical and changed undo/redo depths from 2/1 to 3/0. The next `redo` said “Redone.” and left A in place.

`src/io.ts:135–145` pushes before running the composite. Treat the import as one operation. Preserve history for empty, wholly rejected and unchanged imports. A partially successful script must retain its successful edits in one undo step. Include an explicit policy for an animated last line. Also report empty history accurately in `src/commands.ts:1113–1122`.

**Correction to the handover.** An unmanaged-switch VLAN command is rejected, and execution continues. I got `[true, false, true]` for management off, VLAN add, management on. `runConsoleScript` maps every line in `src/commands.ts:1482–1487`. A migration warning should say that a script can finish partially configured.

## Second release gate — preserve what the learner observes

### R4 · A repeated VLAN assignment changes the next packet path

On managed switch S, cable A, B and C in that order. Put all three access ports in VLAN 10 and give the PCs addresses on one /24. Run `cli S config vlan member add 10 Ethernet2` once, warm the network with `run ping A B`, then repeat that exact membership command. Compare with repeating `port S Ethernet2 vlan 10` on the same starting state.

| Repeated operation | MAC entries immediately after | Next Echo Request |
|---|---:|---|
| Console | 2 | Known unicast to Ethernet2 |
| SONiC shell | 1 | Flood to Ethernet2 and Ethernet3 |

Both pings succeed. C sees an extra copy in the second case. The shell kept both entries at `9fe2dfc`. The D09 invalidation in `src/terminal/switch.ts:346–379` runs even when the membership has not changed. The console already checks for equality at lines 251–260. X4 cannot detect this through history because dynamic entries are intentionally excluded from undo snapshots.

Share a port configuration operation that compares the intended and current settings **before** touching the table, history or views. Preserve SONiC's specific tagged/native semantics. Extend the surface test to equivalent access settings and repeated shell commands with a third host. Assert the egress ports and the unchanged MAC table. The warm/cold suite deliberately measures recipients accepting a packet, so it permits harmless extra copies. For two identically warm runs, those copies matter.

### R5 · Self-ping after a real DNS answer still fails

Cable A directly to server W. Give them `10.0.0.1/24` and `10.0.0.5/24`, set A's nameserver to W and turn Instant DNS off. Optionally install an alias with `cli W echo address=/myself/10.0.0.1 >> /etc/dnsmasq.conf`.

* `run ping A 10.0.0.1` succeeds.
* `run ping A A` and `run ping A myself` resolve to `10.0.0.1`, then fail after A sends an ARP request for its own address.
* A scenario ping to device A passes because device references are converted to addresses first. A check to the alias fails.

`src/simulation.ts:227–234` handles direct loopback. The DNS continuation in `src/handlers/host.ts:226–240,289–310` independently starts a flow and misses that decision. Share the decision made **after an IP is known**. Keep the DNS exchange visible, then complete locally with no ARP for self and no outgoing Echo Request. Exercise direct, instant and real DNS, successful and failed resolution, headless and animated runs. Preserve the intended distinction between a scenario device reference and a hostname.

## Smaller or policy-dependent follow-ups

| Case reproduced | Decision or fix |
|---|---|
| R6 · S has A and B in VLANs 10 and 20. Turn management off and save. Turning it back on directly keeps them isolated. Loading the save first and then turning it on lets them ping. This predates the patch series. | Decide whether disabling management suspends or resets configuration. I favour suspension because it preserves work. If suspended, preserve dormant settings on save and replay without applying them while off. If reset is intended, warn and make it undoable. See `src/devices.ts:979–991` and `src/config.ts:70–89`. |
| R7 · I imported a STATIC entry for B on Ethernet3, with B actually on Ethernet2. A ping originating at B rewrote the STATIC port to Ethernet2. | In `src/handlers/switch.ts:117–121` separate learned updates from authored entries. Keep the binding and explain any conflict. The new egress tests already treat STATIC entries as configuration. |
| R8 · A PC passes `managed == false` and a switch passes `openPorts == []` and `ipv4Address == null`. A PC correctly fails both expectations for `dnsmasqRunning`. | D13 enforces a field vocabulary. Decide whether an inapplicable field should ever satisfy a goal. I favour a failed check with a device-specific reason, evaluated against the actual device at check time. Distinguish applicability from an unset value in `src/scenarios.ts:121–168`. |
| R9 · `save __proto__` reports success. `load __proto__` then fails to parse JSON. | Use a Map or a dictionary with no inherited entries for named saves and an explicit existence check. Exercise arbitrary names and missing names in `src/commands.ts:1095–1110`. |
| R10 · An unreadable autosave plus a throwing `removeItem` produces “it was discarded” while the key remains. | Check the removal outcome on the restore error path in `src/autosave.ts:158–164` as the new opt-out path already does. |
| R11 · After a traced ping from A to B, `remove B` then `why` mixes B's name with “a removed device”. Clear and full replacement are covered. | Choose a policy for historical traces. I favour saving display names with the run and labelling it historical after an edit. Renaming or deleting a live device should not rewrite the explanation. See `src/commands.ts:1046–1056` and `tests/trace-lifetime.test.ts`. |

## Practical sequence

1. **Repair R1 and strengthen R2 first.** Add the failing tests before changing production code. Keep the deterministic pause test. Check in a small, repeatable gate that propagates every exit status, runs both type checks, the suite and the build, and checks the generated HTML and stamped docs against the candidate commit. A filter must never determine whether the suite passed. Exercise the gate once with a deliberately failing test in a disposable copy. Keep pushing separate from verification.
2. **Fix R3–R5 with short, independent commits.** Use the group edit as precedent. A synchronous operation can reject, make no change or apply an edit. A scheduled run has a lifetime beyond the command. Make that distinction explicit. Add focused browser checks for animated Undo and redo, a switch membership change, the invalid scenario import and the oversized Copy link message.
3. **Settle R6 before extending switching further.** Address R7–R11 with focused tests. Use typed device capabilities for both editing and grading. Introduce structured results in the migrated paths and retire the corresponding message-prefix checks in `src/commands.ts:67–71` and log parsing in `src/hints.ts:135` onwards incrementally.

The central design test for the next change is whether its owner knows **when the operation is complete and what is allowed to change**. An undo snapshot, a saved file, and a packet trace deliberately contain different information. Each is a useful test of its own contract. None is a complete test of all three.

## Resolution status

The record of what has been done about the findings; the review above is left as written. R6, R8 and R11 put a policy choice: each was settled the way the review favours.

| ID | Finding | Status | Commit |
|---|---|---|---|
| R1 | X4 removes the undo point of a run still in progress | Fixed | `04d782b` |
| R2 | The surfaces exit test passes with all edits disabled | Fixed | `16a8f29` |
| R3 | Importing a script that changes nothing destroys the redo history | Fixed | `9e3c66e` |
| R4 | A repeated SONiC VLAN assignment forgets learnt addresses | Fixed | `826a567` |
| R5 | A self-ping after a real DNS answer fails | Fixed | `05abcdf` |
| R6 | Saving an unmanaged switch loses its dormant VLAN configuration | Fixed | `7f97de0` |
| R7 | Learning overwrites a STATIC MAC entry | Fixed | `6b9a435` |
| R8 | A `config` check passes on a device that has no such field | Fixed | `00c1e86` |
| R9 | `save __proto__` reports success and cannot be loaded | Fixed | `112dfa6` |
| R10 | An unreadable autosave that cannot be removed is reported as discarded | Fixed | `fa235cc` |
| R11 | `why` loses the names of devices edited after the run | Fixed | `066abbe` |
