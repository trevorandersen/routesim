# `src/state.ts` — Global state, undo, callback registry

The heart of the app. Holds the single mutable `state` object, the cross-module callback registry, the undo system, and static data (tool copy, colours, device icons, built-in topologies).

## Key exports

### The state singleton
- **`state: AppState`** — one mutable object holding everything: `devices`, `links`, `configStore`, selection (`selectedId`, `selectedLinkId`, `configuringId`), the active `tool`, view transform (`pan`, `scale`), interaction state (`drag`, `panDrag`, `pointer`, `inspectorResize`, `portSelection`), display `options`, `theme`, the `undoStack`, the `simulation` sub-state, and the dock/terminal model — `terminalSessions` (one `TerminalSession` per open device CLI, in tab order), `terminal` (the active session pointer all CLI handlers write to), `dock` (`open`/`activeTab`/`height`/`logView`/`logFilter`/`captureView`/`compareBaseId` — the packet-list display filter and multi-run capture view), `savedCaptures` (archived completed runs, for the side-by-side compare), and `console`.

### Terminal sessions
- **`freshTerminalSession(deviceId)`** — a blank session (empty scrollback/history, exec mode).
- **`dropTerminalSessions(deviceIds | null)`** — drop the sessions for deleted devices (or all of them on a topology load), repairing the active pointer and closing the dock when the terminal tab empties.

### Callback registry
- **`registerCallbacks(cb)` / `sync()`** — the bridge that lets any module call `sync().render()`, `sync().syncPanel()`, `sync().syncTerminal()`, `sync().resizeCanvas()` without importing `canvas.ts`/`inspector.ts`/`terminal/`. Wired in `app.ts`; no-op'd in tests. See [architecture.md](../architecture.md).

### Undo system
- **`networkSnapshot()`** — serialises only the persistent network (`devices`, `links`). It stores a device's configuration and what it has **learnt from traffic** (ARP caches, DHCP leases, NAT translations), but nothing **derived from the topology**: RIP `learnedRoutes` (stored as `[]`), the spanning tree's `bridgeId`/`rootId`/`rootCost`/`ports`, a bridge's non-`STATIC` MAC entries (`persistentDevice`), each link's `stpBlocked`, and the per-link `frameHistory`. Those are recomputed for the restored topology, so two snapshots of the same network compare equal whatever has run in between (review R58) — the equality checks in `pushUndoSnapshot`, `redo`, the field-focus capture and the tutorial's exit depend on that. Devices with nothing derived are stored without a copy. The snapshot also records the two things a *load* changes besides the topology — `activeScenarioId` and `options.instantDns` (forced off by `loadScenario`, on by `loadTopology`) — and `restoreSnapshot` puts them back and calls the `syncScenarioPanel` / `syncOptionControls` bridges, so undoing a scenario load deactivates the scenario and returns the learner's name-resolution mode with their network (review R78; before this the goal banner stayed up over the wrong network). A setting toggled by hand rides along with the next undo point, like the selection does.
- **`pushUndo()` / `pushUndoSnapshot(snap)`** — push the current (or a pre-captured) snapshot onto an 80-deep stack.
- **`undoMark()` / `retractEmptyUndo(mark)`** — *an edit that changes nothing leaves no undo point* (review X4). A mutator takes its undo point **before** it changes anything, so it cannot know the change will be none: `ip A 10.0.0.1/24` on a host that already has that address pushed a snapshot identical to the present — a dead Undo — and pushing empties the redo stack. Rather than teach ~126 call sites to look first, the two places a typed command **enters** (`runConsoleCommand`, and `runTerminalCommand` for a device shell) bracket it: `const mark = undoMark(); … retractEmptyUndo(mark)`. If the command took exactly one undo point and the network is still what that point holds, the point is withdrawn and what it cost is put back — the redo stack, and the oldest entry if the stack was full. "Still the same network" is compared by value when two snapshots have the same length (re-setting a value can rebuild an object with its keys in another order); a command that took several points, or none, is left alone. The inspector's text fields already behave this way through `captureUndoOnFocus` (push only if the snapshot changed); its buttons and selects still call `pushUndo` directly. Tested in `tests/noop-undo.test.ts`.
- **`pushRunUndo()` / `settleRunUndo()`** — the same question for an animated **run**, whose point belongs to the engine (review R1). "Did anything change?" can only be answered when the operation is *over*: an edit is over when its command returns, a run long after. The X4 check ran at the command's return, with the first frame still in flight, so `dhcp A` lost its point — and the next Undo took back the learner's previous edit along with the lease. Now `beginRun` (and a network boot, once for the whole chain) takes the point with `pushRunUndo`, no command can withdraw it, and the engine calls `settleRunUndo` when the run has finished, been stopped or been preempted, or when the boot chain has drained: a run that changed nothing (a warm ping, a host pinging itself) gives its point and the redo history back. Selecting another device meanwhile is not a change. An edit made during a run takes the point over; `undo()`/`redo()` drop all claims *before* cancelling a live run, so Undo during a run is for that run's own point. A run started inside a composite change (an imported script) inherits the composite's one point and settles it at its own end. `undo()` and `redo()` return whether there was anything to do. Tested in `tests/run-undo.test.ts`.
- **`captureUndoOnFocus(input)`** — used by the inspector: captures a snapshot when a text field gains focus, so a whole edit is one undo step (not one per keystroke).
- **`captureUndoOnFocusWithin(container, selector)`** — the delegated form, bound once on a stable container through the bubbling `focusin`/`focusout`, so it covers inputs the container re-renders (the router interface rows).
- **`restoreSnapshot()` / `undo()`** — pop and apply; `syncUndoButton()` toggles the toolbar button's enabled state. `restoreSnapshot` calls `linksChanged()` **before** `syncPanel`, so the spanning tree is recomputed for the restored cabling before the inspector draws from it (the snapshot carries no roles).

### Static data
- **`toolCopy`** — per-tool label + hint strings shown in the header.
- **`colors`** — shared palette names used by `canvas.ts`. (Per-device icon paths live in `device-registry.ts` as `DEVICE_SPECS[type].iconPaths`.)
- **`defaultConfig`, `vlanRoasConfig`, `routerMeshConfig`** — the three built-in topologies offered in the topology chooser (Basic Network, VLAN Router-on-a-Stick, 5-Router Partial Mesh).

## How it fits

Almost every module imports `state`. Mutations are made directly on `state.*`; the convention is to follow a mutation with the appropriate `sync().*()` call (and `pushUndo()` first if it's an undoable edit). Reassigning `state.devices`/`state.links` (rather than mutating in place) is what the `devices.ts` lookup indexes detect to invalidate themselves.

## Notes

- `state` mixes persistent and transient data deliberately — the undo system, not the type, decides what's persistent (via `networkSnapshot`).
- The built-in topology objects here are raw (un-normalised); they pass through `normaliseConfig` before being applied.


## Undo can be refused: `undoBlockReason()`

`undo()` and `redo()` return without acting while `undoBlockReason()` is non-null. There are two causes. The tutorial (`state.tutorialActive`): its single undo snapshot is the only copy of the learner's network, so the stack is frozen until it exits (see [tutorial.md](tutorial.md)). And an open **port dialog** (`state.portSelection`): it holds the ids of the two devices it is about to cable, and an undo behind it could remove one — Confirm then made a cable to a device that no longer existed, and the saved file was rejected on load ("Link 1 references a missing device", review R31). `restoreSnapshot` also clears `state.portSelection` and calls the optional `syncPortPicker` callback, so a restore reached any other way takes the dialog down with the network it belonged to (`applyConfigWithoutUndo` does the same for a load). Callers that report to the user — the console's `undo`/`redo`, the keyboard shortcut — ask for the reason and show it rather than failing silently.

## Lifecycle: an active run is torn down before the topology is replaced

`SyncCallbacks` carries **`stopSimulation`** — the engine's own run teardown (animation loop, boot queue, transport pill, queues, conntrack), bridged because `state.ts` cannot import `engine.ts`. **`undo()` and `redo()`** call it first when a run is running or paused (`cancelActiveRun`). The hand-rolled block `undo` used to carry stopped the *status* but not the animation loop, the boot queue, or the transport pill — and `redo` had no guard at all (reproduced: redo mid-run left a transit in flight over a replaced topology). Note that starting an animated run pushes an undo entry of its own (so the tables a run learns can be undone — except a network-boot run: `startNetworkBoot` pushes one entry for the whole Play press, not one per booted host) and, like any push, clears the redo stack — so redo-during-a-run is unreachable through the UI; the guard is defence.

## Fresh state factories

`freshOptions()`, `freshDockState()`, `freshSimulationState()` and `freshTerminalSession()` each return a new default object. The initial `state` is built from them, and so is the tests' baseline (`resetState` in `tests/helpers.ts`) — one definition of "default", so the test reset cannot drift from the app (it used to carry its own copy of the simulation literal, cast `as any`, with a different `autoPlay` and a dozen fields missing; review R113). They are function declarations so the `state` literal can call them.

## Sessions and the dock, as data

`sessionFor(deviceId)`, `appendSessionLine(session, line)` (capped at 120 lines) and `showDock(tab)` live here so that any layer can write to a terminal session or open a dock pane without importing the terminal UI — the engine uses them to report a run's result and to open the Sim Log when a run starts. `showDock` redraws the dock chrome through the optional `syncDock` callback. `terminal/core.ts` re-exports `sessionFor` and builds `terminalLineFor`/`openDock` on the same state.

## Derived-state invalidation: `linksChanged`

A bridge's MAC table is learnt state derived from the cabling it was learnt over, so it is invalidated whenever that cabling changes (review R1). **`linksChanged(deviceIds?)`** is the one hook for "the cabling changed": it calls **`flushLearnedMacs(deviceIds)`**, then the `recomputeStp` bridge (spanning tree + render). It is fired from every link-change site — `addLink`, `deleteLink`, `toggleLinkShutdown`, `deleteSelection` (the removed device's neighbours) ([devices.ts](devices.md)), the `shut`/`noshut` console commands, the link inspector's shut toggle — and with no ids from `restoreSnapshot` (undo/redo). LAN collapse/expand do **not** fire it: collapse hides cables, it doesn't unplug them (review R4); `applyConfigWithoutUndo` ([config.ts](config.md)) calls `flushLearnedMacs()` directly beside its own STP convergence.

- **Why every entry, not just the changed port.** Implicit ports are numbered densely, so removing one cable renames every later port on that switch; and a host moved to another switch is still "behind" the old port on every bridge in between. Hosts' ARP caches stay warm, so no broadcast would re-learn it — the frame used to be dropped as "dest port is ingress" or misdelivered.
- **Which bridges.** Every device reached from the given ones over the **physical** graph (`reach` over `physicalAdjacency` in [topology.md](topology.md)): every real cable counts, shut or hidden included — under-flushing strands unicast — and **no drawn line does**. The lines a workstation group or a collapsed LAN draws used to be walked too, so an edit on one network emptied the table of an unconnected switch that merely shared a group with it, and its next frame flooded to hosts that should never have seen it (review X1): over-flushing is not free. The walk stops at routers and the internet cloud (the same L3 boundary `l2Reachable` uses). This mirrors a real topology-change flush (802.1D TCN shortens ageing across the broadcast domain; 802.1w TC flushes). Omit `deviceIds` to flush every bridge.
- **What is kept.** Only learnt `DYNAMIC` entries go; `STATIC` entries are configuration. A device with no table (hub, internet cloud) is untouched.
- **Backstop.** `processAtSwitch` treats an entry naming a port with no cable as stale — forgets it, logs why, and floods as unknown unicast ([engine.md](engine.md)).

Covered by `tests/mac-flush.test.ts`; benchmarked as `flushLearnedMacs — 30 switches`.

**`restoreSnapshot`** now drops terminal sessions whose device the restored topology lacks (`dropTerminalSessions` with just those ids), so undoing an add cannot leave a tab — or the active terminal — pointing at a vanished device. It also calls the `syncTerminal` bridge: the open shell's prompt is drawn from the restored devices (its hostname), and a router CLI mode that pointed at configuration the restore removed is reconciled there (`reconcileRouterSession`, [terminal.md](terminal.md); review R33). `tests/lifecycle.test.ts` pins all of this with `diagnoseState`.

## Captures and the run trace end with their network

`resetCaptureState()` drops everything recorded about past runs — the live capture, the saved captures, the inspected frame, **and `simulation.trace`**, the frames a headless `run` keeps for `why`. Every path that replaces the network calls it: Clear (`clearNetwork`), a load or import (`applyConfigWithoutUndo`), undo and redo (`restoreSnapshot`). The trace is what `why` reads first, and it was the one thing missed: after Clear, `why` still explained the previous network's last run, naming "a removed device" on an empty canvas (review D20). An ordinary edit or a look around does not clear it — the trace is cleared by the next run. Pinned by `tests/trace-lifetime.test.ts`.
