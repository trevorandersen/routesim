# RouteSim codebase review · 14 December 2026

Reviewed `main` at `9fe2dfc50269d6589be92daa02be5c970b7a55cd`. The package declares `0.8.1-alpha`. This revision includes the workstation groups change after that release. The working tree was clean at the start.

**I found 21 reproducible defects, including four I would fix before the next release.** Two can leave a learner without the saved network they expect. Two make router configuration or packet delivery depend on whether a second interface exists or which interface was configured first. All 2,014 existing tests passed. The extra probes below exercise cases outside those tests.

| Priority | Count | Meaning |
|---|---:|---|
| P1 | 4 | Lost work or a false connectivity result in an ordinary configuration |
| P2 | 13 | Incorrect forwarding, grading, diagnosis or topology handling under specific conditions |
| P3 | 4 | Narrow round-trip, selection or history defects with a practical workaround |

**Suggested order.** Fix D01–D02 together and add storage failure tests. Address D03–D04 with one definition of a router interface's identity. Next fix D05–D09 before relying on the simulator to demonstrate failover, address allocation or VLAN isolation. Fix D10–D12 together while workstation groups are new. D13–D17 cover grading, feedback and command validation. D18–D21 are smaller follow-ups.

## How to read the evidence

All findings describe the local simulator. For command sequences below, start on an empty canvas with default settings unless specified. Each inline command is a separate RouteSim console line. The longer examples can be pasted as scripts. Use a disposable workspace since several examples replace the network. Source references are relative to the repository root at the commit above. The [verification section](#verification-and-scope) distinguishes automated checks, manual code inspection and headless Chrome tests.

## P1 · Fix before release

### D01 · Editing a router changes a previously saved topology

`src/commands.ts:1073–1085` · `src/config.ts:94–107` · `src/terminal/router.ts:1289` · `src/terminal/iptables.ts:215–223`

`save` puts the payload object directly into the in-memory store. Several nested arrays and objects still belong to the live router. Subsequent commands append to those arrays or update policy entries in place. Loading the old save silently brings back the later edits.

```text
add router R
cli R enable
cli R configure terminal
cli R router rip
cli R network 10.0.0.0/24
save before
cli R network 192.168.1.0/24
load before
```

Both Bun and Chrome returned **two** RIP networks after loading `before`. The save contained one when made. In a separate test I saved a router with FORWARD set to DROP, changed it to ACCEPT and loaded the save. The DROP setting was gone. This affects the named console store. JSON export serializes immediately.

**Fix and test.** Store a detached copy at save time, for example by serializing to text and using `parseConfig` on load. Test two saves separated by mutations, then mutate a restored copy and reload each name. Cover RIP networks, passive interfaces and router policy.

### D02 · Autosave claims success when storage rejects the change

`src/autosave.ts:63–65,83–110,159–177` · `tests/autosave.test.ts:216–243`

With autosave off, make an edit and enable autosave against a store whose `setItem` throws. `saveNow()` returns `failed` and sets a warning. The toggle handler immediately replaces it with “Autosave is on — this network is kept in this browser between visits.” The one-time warning flag then suppresses further warnings while writes keep failing. I reproduced the success message in Chrome with a simulated write failure. Closing the page can lose the edits.

The reverse path has the same reporting problem. With a successfully saved session, make `removeItem` fail for `AUTOSAVE_KEY` and turn autosave off. The UI says it removed the session. The injected store still contains it.

**Fix and test.** Make the toggle report the write or removal outcome. Keep the preference, the result of the last save and the existence of an older copy distinct. Preserve the failure message through subsequent unsuccessful polls, clear it after recovery and test failed deletion separately.

### D03 · Configuring an untagged router port overwrites its first VLAN

`src/devices.ts:1668–1692` · `src/terminal/router.ts:289–299` · `src/commands.ts:1625–1631`

```text
add router R
add switch S
link R S
interface R S ip 10.0.10.1/24 vlan 10
interface R S ip 10.0.0.1/24
```

Both assignments report success. The result is a single VLAN 10 entry at `10.0.0.1`. The original VLAN address is lost and the parent has no address. Reversing just the two assignments preserves both. The router shell's `interface Ethernet1` path also reproduced it. A valid JSON topology listing the subinterface first loses an address when exported to script and replayed.

**Fix and test.** Remove the peer-only fallback in `routerInterfaceFor`. Address a cabled interface by the exact pair of peer ID and nullable VLAN tag, creating the parent when absent. Test both orders and repeat through the router shell and script replay. Check the other fields on each interface as well as the address.

### D04 · A router accepts an untagged host on a VLAN-only interface

`src/handlers/router.ts:172–196,237–249` · `src/handlers/host.ts:27–40,103–118`

```text
add computer A
add router R
link A R
ip A 10.0.0.2/24
interface R A ip 10.0.0.1/24 vlan 10
run ping A 10.0.0.1
```

The ping **succeeds**. The four frames carry tags `untagged, 10, untagged, 10`. In a fresh topology with the same cable and router interface, DHCP also assigned the untagged PC `10.0.0.100`. Adding an unrelated VLAN 20 subinterface makes the original ping fail. The router checks tag equality only when there are multiple entries for the peer. The ordinary PC also consumes the tagged replies. With a managed switch I saw a VLAN 10 ARP request teach the router's sole VLAN 30 interface an address even though the reply could not return.

**Fix and test.** Match the ingress tag before processing ARP, DHCP or IP regardless of the number of interfaces. Require untagged traffic at ordinary host NICs unless the model explicitly configures a tagged NIC. Test one and two subinterfaces, a matching trunk, an untagged parent and a mismatched tag. Assert no ARP learning on rejected frames.

## P2 · Routing and frame delivery

### D05 · A shut interface prevents both RIP and OSPF from taking a backup route

`src/routing.ts:27–34,201–212,276` · `src/ospf.ts:130–146,391` · `src/handlers/rip.ts:288`

Connect R1 and R2 directly on `10.0.0.1/24` and `10.0.0.2/24`. Also attach both to switch S on `192.168.1.1/24` and `192.168.1.2/24`. Enable RIP on all interfaces and OSPF in area 0 using `0.0.0.0/0`. Run `shut R1 S` and reconverge.

R1's connected route to `192.168.1.0/24` disappears. Its adjacency to R2 survives, but **neither protocol installs a replacement**. Replacing `shut` with `unlink R1 S` produced an OSPF route of cost 20 and a RIP route of metric 1, both via `10.0.0.2`. OSPF wins in the combined table.

The route builder excludes shut interfaces, while both protocols still put their prefixes in `connectedNets` and refuse to learn them. **Fix and test** by sharing the live connected-prefix predicate. Exercise shut, restore, unplug and a second live local interface to the same prefix. Test actual next-hop selection as well as route counts.

### D06 · One OSPF border router cannot connect its two non-backbone areas

`src/ospf.ts:320–377` · `docs/src/ospf.md:32–38` · `tests/ospf.test.ts:275–305`

Use `A — L — M — R — B` with an extra switch S on M. Use /24 on every link. L and R are the hosts' respective gateways.

| Segment | Addresses in order | OSPF area |
|---|---|---:|
| A — L | `192.168.1.2` and `192.168.1.1` | 1 |
| L — M | `10.0.1.1` and `10.0.1.2` | 1 |
| M — R | `10.0.2.2` and `10.0.2.3` | 2 |
| R — B | `192.168.2.1` and `192.168.2.2` | 2 |
| M — S | `10.0.0.1` on M | 0 |

`run ospf` reports 2 of 2 adjacencies Full and all databases synchronized. L learns the backbone subnet but lacks `192.168.2.0/24`. `run ping A 192.168.2.2` fails at L. Moving the two area 2 segments to area 0 restores the ping in 16 steps.

M computes its own summaries into area 0. It skips itself when looking for a next hop through the backbone, then builds the summaries sent out of the backbone using only area 0 and other border routers. Its own other attached areas disappear from that calculation.

**Fix and test.** Include the border router's own reachable prefixes from its other areas when building each outbound summary, excluding the receiving area's own prefixes. Keep the existing no-backbone failure and two-border-router success tests. Add this one-border-router case and assert the inter-area routes, summary LSAs and ping in both directions.

### D07 · DHCP leases can collide with a gateway or a second router

`src/handlers/dhcp.ts:16–37,83–121` · `src/handlers/host.ts:367–397`

```text
add computer C
add server D
link C D
ip D 10.0.0.9/24
cli D echo dhcp-range=10.0.0.1,10.0.0.25 >> /etc/dnsmasq.conf
cli D echo dhcp-option=option:router,10.0.0.1 >> /etc/dnsmasq.conf
run dhcp C
```

The result was `assigned 10.0.0.1 (gw 10.0.0.1)`. Separately, I connected C, R1 and R2 to S in that order. R1 had `10.0.0.1/24` and R2 had `10.0.0.100/24`. R1 offered and recorded a lease of `10.0.0.100` for C, duplicating R2's live interface. R2 itself correctly offered `.101`.

The server scans top-level device addresses and omits the configured router option. The router scans its own interfaces and top-level addresses, missing other routers' interfaces. **Fix and test.** Share the address reservation logic. Reserve the configured gateway and relevant interface addresses in the allocation domain, then apply the existing client-renewal exception only to its own binding. Include these two cases, pool exhaustion and renewal after an address becomes reserved.

### D08 · A host answers frames for its old MAC address

`src/commands.ts:307–319` · `src/handlers/host.ts:38–60,96–117,145–150` · `src/devices.ts:943–958`

Cable A and B through S, assign `10.0.0.1/24` and `10.0.0.2/24` and run a successful ping. Change B's MAC with `mac B 02:00:00:00:AA:DD`, then repeat `run ping A 10.0.0.2`. A still uses the old MAC. The trace shows the old destination on both request hops, and B replies successfully. I also reproduced this with a stale ARP entry loaded from JSON.

The IP destination check is sufficient for the ordinary host handler to answer. Router ingress already checks the destination MAC. **Fix and test.** Reject foreign unicast before ordinary host or server processing, retaining the intended broadcast and multicast paths. Invalidate stale dynamic entries on a NIC address edit, as deletion already does. Test wrong-MAC delivery independently from cache refresh.

### D09 · A learned switch entry sends a frame into the wrong VLAN after a port edit

`src/terminal/switch.ts:250–269` · `src/handlers/switch.ts:108–136,142–177,200–216`

Cable A and B to managed S on Ethernet1 and Ethernet2 in VLAN 1. Give them `10.0.0.1/24` and `10.0.0.2/24` and ping once. Run `port S Ethernet2 vlan 10` and repeat the ping by IP. The log shows known unicast forwarding to Ethernet2 and B receiving the Echo Request. **The reply fails**, so the final ping verdict alone hides the defect. On a cold run the original request never reaches B.

Flooding checks each port's VLAN membership. A known destination goes straight to the cached port even after that port's membership changes. **Fix and test.** Recheck egress eligibility on every forwarding path, invalidate learned entries on membership or mode changes, and key learning by VLAN and MAC. Assert which frames actually reached B after a warm edit. Include trunk allow-list changes and a control with no edit.

## P2 · Workstation groups and collapsed LANs

### D10 · Removing an imported group can delete an unrelated visible router

`src/normalise.ts:489–491,549–581` · `src/config.ts:248–263` · `src/devices.ts:865–869,1405–1408,1524–1529,1553–1562`

Create `add group Lab` and `add router R`. Export JSON, append R's ID to `Lab.config.members` and leave R visible and unowned. Import the JSON and run `remove Lab`. The simulator accepted the file, displayed the router separately and then removed **every device**, including R. The command reported only “Removed Lab.”

Interactive grouping restricts members to distinct eligible PCs. Import accepts a list of strings, and deletion trusts any ID that resolves. The later cleanup in `syncGroups` runs after removal. **Fix and test.** Validate all membership references after building the ID map and before replacing the live network. Require distinct client PCs, one reciprocal owner, valid size and consistent visibility. Rebuild derived lines. Also guard destructive operations against unrelated members. Test stale, duplicate and shared IDs, a non-PC, and a valid group nested in a collapsed LAN.

### D11 · Link actions can change a drawing while leaving the cables live

`src/ui.ts:667–676` · `src/devices.ts:749–773,786–810,1018–1029,1442–1450` · `src/canvas.ts:280–287` · `src/commands.ts:155–168`

```text
add group Lab at 200 200
groupsize Lab 2
add switch S at 600 200
link Lab S
ip PC-1 10.0.0.1
ip PC-2 10.0.0.2
fit
```

Double-click the aggregate line. In Chrome the label read “Lab ↔ S is now administratively down (shut).” Only the proxy's flag changed. Both real cables stayed up and `run ping PC-1 PC-2` succeeded in eight steps. The canvas computes the displayed state from the real cables, so it also disagrees with the label.

A separate case affects LANs. Connect A to S and S to R. Give A `10.0.0.2` and R's facing interface `10.0.0.1`. After `collapse S as Small`, `unlink Small R` reports success and erases the line. The hidden S–R cable remains and A can still ping R.

**Fix and test.** Resolve a visible line to its physical cables before changing it. Apply a supported group operation as one undoable change. For ambiguous LAN operations, show the real cables or ask the user to expand the LAN. Refuse a change that would edit only a proxy. Test canvas, inspector, console, undo and actual reachability.

### D12 · Grouping workstations can merge disconnected LANs on screen or hide a real cable

`src/devices.ts:1219–1241,1255–1265,1590–1614,1624–1658` · `src/canvas.ts:273–277`

* **Extra members.** Build two disjoint pairs, A–S1 and B–S2. Run `group Lab A B` and `collapse S1`. The only visible node becomes `S1 LAN`, which also hides S2. The traversal walks the two proxy lines through Lab as though a group of PCs were a bridge. No cable joins the LANs.
* **Missing line.** Directly connect and address A and B. Run `group GA A` and `group GB B`. A ping succeeds in four steps, but the only cable is hidden and there is no proxy. `expand GA` exposes one endpoint without rebuilding the line to GB, so the canvas still skips it.

**Fix and test.** Compute LAN membership on the physical graph. Project cable endpoints to their visible owners when deriving aggregate lines, deduplicating each visible pair. If a group spanning multiple LANs cannot be represented, refuse the collapse with an explanation. Test split groups, directly cabled group members, expansion in both orders and invariant physical connectivity.

## P2 · Grading, feedback and command validation

### D13 · Imported configuration checks can pass missing values and fail identical lists

`src/scenarios.ts:23–25,113–121,143–154,261–268`

Give A `ports A 80,443`. Both checks below passed `scenarioIssue` when supplied in a scenario with valid metadata and topology.

```json
[
  {"kind":"config","device":"A","field":"openPorts","equals":[80,443],"label":"Ports"},
  {"kind":"config","device":"A","field":"ipv4Adress","label":"IP"}
]
```

The first check failed even though both printed values were `[80,443]`. The second passed despite the misspelled field and missing `equals`. The type requires `equals`, the validator omits it, and the evaluator uses JavaScript reference equality. Two absent values compare equal.

**Fix and test.** Require an explicit expectation. Define supported fields and value types. Compare supported JSON collections structurally or reject them at import with a clear error. Test missing versus explicit null, false, zero, empty values, equal arrays and a one-item difference. The current bundled configuration checks use scalar values.

### D14 · Successful self-pings score as failures

`src/simulation.ts:184–206` · `src/commands.ts:62–65,933–939` · `src/scenarios.ts:247–251,340–346,419–422` · `docs/scripting.md:26`

Run `add computer A`, `ip A 10.0.0.1` and `run ping A A`. The output reports one reply and 0% loss while the API returns `ok: false`. A scenario `ping` from A to A fails and a `ping-fail` check on the same pair passes. The builder uses a string for both immediate success and refusals. The callers treat every string as a refusal.

**Fix and test.** Return a distinct immediate-success result with a successful simulation result and zero wire frames. Cover self by name and IP in the console, script runner and both scenario check kinds. Keep a genuine refusal as a negative control.

### D15 · Instant DNS failures point learners at a nameserver they do not need

`src/simulation.ts:184–200,287–299` · `src/commands.ts:858–863,936–939` · `src/hints.ts:96–100,234–245`

With Instant DNS on, connect A to R on `10.0.0.2/24` and `10.0.0.1/24`. Set A's gateway to R. Give a separate B `10.0.1.2/24` and leave R without a route there. `run ping A B` sends the packet to R, then blames A's missing nameserver. `run ping A 10.0.1.2` correctly identifies the missing route. The same misleading hint occurred in the OSPF and VLAN cases above.

The builder resolves the device name immediately. The hint logic receives the original string and attempts DNS diagnosis before reading the forwarding log. **Fix and test.** Pass the actual destination and resolution method from setup to the hint code. Expect the same forwarding diagnosis for IP and instant name, while preserving a missing-nameserver hint when real DNS is needed.

### D16 · A powered-off host can still originate traffic

`src/simulation.ts:171–178,212,303,392,432,533–544` · `src/engine.ts:905–917`

Connect A and B directly, assign `10.0.0.1/24` and `10.0.0.2/24`, run `power A off` and then `run ping A 10.0.0.2`. B receives A's ARP request, learns A's address and replies. With a warm ARP cache B receives the actual Echo Request. Only the return frame is dropped at A.

The builder checks the peer's power, and the engine checks the receiving device. The initial sender is missed. **Fix and test.** Refuse a powered-off origin before building host traffic. Assert no frames and no cache or lease changes on peers for cold and warm pings, TCP, DNS and DHCP. Retain the explicit powered-off explanation.

### D17 · The console accepts address edits that disappear on save

`src/commands.ts:296–305,347–365` · `src/terminal/host.ts:46–57` · `src/terminal/router.ts:289–299` · `src/config.ts:64–75,88–94,223–230` · `docs/scripting.md:80–92`

* `add router R`, `add switch S`, `ip R 10.0.0.1` and `ip S 10.0.0.2` all succeed. These host fields disappear after `save net` and `load net`.
* With R and S still uncabled, `interface R S ip 10.0.0.1/24` also reports success. A peer-bound row appears in memory, but the exported interface list is empty and loading loses the address.

The host commands accept any resolved device. The peer-based router command doesn't establish a physical connection before creating a row. These differ from configuring a free port by name, which has a supported representation.

**Fix and test.** Check device capabilities and physical peer membership before taking an undo point. For unplugged ports, suggest the existing by-name interface workflow. Test invalid roles and missing cables, a hidden real cable in a collapsed LAN, a valid free port by name, and unchanged undo depth on rejection.

## P3 · Smaller defects

### D18 · Script export drops connected subinterfaces without an IP address

`src/commands.ts:1625–1631,1653–1682` · `src/normalise.ts:139–151`

On a cabled R–S pair, enter `interface Ethernet1.10` and `encapsulation dot1q 10` in R's configuration mode. Exit without assigning an IP, then export and replay the topology script. The original had a VLAN 10 row. The script contained only `clear`, the two devices and their cable. Replay finished successfully with no router interface rows.

**Fix and test.** Emit explicit creation of configured VLAN rows even without an IP, as the parked-port path already does. Replay empty, cost-only and fully addressed rows on cabled and uncabled ports. Check interface identities before and after replay.

### D19 · Shrinking a group leaves a dangling selection

`src/devices.ts:882–902,1522–1529,1660–1663` · `src/diagnostics.ts:33–45`

Run `add group Lab`, `select PC-8` and `groupsize Lab 2`. Both the Bun probe and Chrome's `routesim.diagnose()` reported “Selection references missing device” with the former PC's ID. Shrinking removes members and their sessions, but selection cleanup only covers an emptied group.

**Fix and test.** Reconcile selected, configured and pending endpoints and selected links against removed IDs in the shared deletion path. Clear the invalid selection or select the surviving group. Require clean diagnostics after shrink, undo and redo.

### D20 · Clear leaves the previous network's packet explanation accessible

`src/state.ts:717–724` · `src/engine.ts:333–346,439–454` · `src/devices.ts:964–986` · `src/commands.ts:1024–1041`

Run a successful `run ping A B` between two directly cabled hosts, then `clear` and `why`. With zero devices present, `why` still returns “Why frame 4 of 4 in the last run?” and refers to “a removed device.” The capture reset clears the live and archived lists but misses `simulation.trace`, which `why` reads first.

**Fix and test.** Clear the headless trace when resetting captures on topology replacement. Check Clear, load, undo and redo. Retain the trace during ordinary inspection of an unchanged topology.

### D21 · The share encoder creates links its decoder refuses

`src/share-link.ts:22,79–104,136` · `src/io.ts:188–190,218–229,250–259`

I created two devices and a cable, gave the cable a highly compressible name of `SHARE_MAX_BYTES` repeated characters through `linkset`, then called `buildShareLink` and `openSharedNetwork` with its fragment. A **5,930-character** URL came back, below the 8,000-character warning threshold. Opening that exact fragment failed because the decoded JSON exceeded 4 MiB. This is a synthetic limit test. The shipped examples were well below the limit.

**Fix and test.** Check the encoded UTF-8 byte length against the read limit before compression or plain encoding. Direct oversized networks to file export. Exercise both token formats at the limit and one byte over it, including multibyte text. Keep the existing decoder limit.

## Verification and scope

| Check | Observed result |
|---|---|
| `bun test` | **2,014 passed, 0 failed**, 69,015 assertions in 81 files, 30.96 seconds. Includes architecture, benchmark, stress, bundle and local test-server policy tests. |
| `bunx --package typescript tsc --noEmit` | Passed, exit 0 |
| `bunx --package typescript tsc --noEmit -p tsconfig.tests.json` | Passed, exit 0 |
| `bash build.sh` in a clean archive of HEAD | Passed. Rebuilt `rs-web.html` was byte-identical to the tracked file. SHA-256 `64b2ad321e713af9e949a8af54f05f6154f6874e4f6ece319decfb3604947abe`. |
| Headless Chrome with a temporary profile | The local build booted with clean diagnostics. A temporary test script exercised the public API, dispatched a double-click on the canvas line and simulated a rejected storage write. Confirmed D01, D02, D11 and D19. |
| Targeted Bun probes | Used the repository's preload and state helpers, the console, packet engine, configuration APIs, injected stores and scenario checker. Reproduced all 21 findings. The probes ran on a temporary copy and were not added to the source tree. |

Bun 1.3.14, esbuild 0.28.0 and TypeScript 7.0.2 were used. TypeScript ran from a temporary cache. Chrome emitted headless display timing warnings and exited successfully with the probe results. The review adds only this Markdown report.

### Curriculum replay

I ran each of the 30 checked-in solution scripts, evaluated its original goals, saved the solved state, then graded against the same scenario definition after each independent restore. The JSON path also reached a stable serialized payload on a second load. Script grading used the original checks explicitly because a topology script need not select a scenario.

| State evaluated | Passed immediately | Passed after renewing the two live sessions |
|---|---:|---:|
| Original solution | 30/30 | Already passed |
| JSON configuration | 28/30 | 30/30 |
| Exported console script | 28/30 | 30/30 |
| Autosave restore with an in-memory store | 28/30 | 30/30 |
| Shared link | 28/30 | 30/30 |

The two exceptions were `port-auth-8021x` and `secure-access` every time. Running the existing `run dot1x PC-1` step again made both pass on every path. The credentials survived. An authenticated link is live session state. I would explain the need to authenticate again on restore and retain the current separation between saved configuration and active authorization.

### What changed since earlier reviews

I checked the [September report](astra_review_20260908.md) against today's implementation and suite. The earlier failures have specific fixes or regression coverage. The new cases above are narrower than a claim that those fixes failed across the board.

| September IDs | Current evidence |
|---|---|
| F01–F03, F11 | Import bounds, physical peer selection under collapse, operational script replay and device-specific payload tests pass. D01, D03, D10 and D18 concern separate snapshot, ordering, membership and empty-interface cases. |
| F04–F08 | The suite covers longest-prefix egress, real-prefix DHCP pools, the return gateway, explicit port identity and RIP activation. D05 and D07 exercise alternate paths and competing address owners. |
| F09–F10 | Same-identity port correlation and first animated transmission loss tests pass. |
| F12–F14 | Check validation and import rollback, active-run teardown on Clear and test-server restrictions are present. D13 and D20 exercise additional state that those paths leave unchecked. |

The [November review](2026-11-review.md) records 117 resolved items. I used it for comparison and checked current behavior independently. I did not individually replay all 117 historical cases. The import-graph tests verify that handlers never import the engine and that the engine does not import the UI or device shells. They also confirm that the two documented cycles stay within the application and terminal layers.

### What to test next

1. **Test the full sequence of a change.** Extend `src/stress.ts:53–93` to generate groups, resize, split across switches, collapse, expand, edit while selected, undo and replay. Verify unique ownership, visible lines derived from physical cables and valid selections after each step. The current generator excludes groups from its ordinary device choices.
2. **Check delivered packets alongside final verdicts.** D08 and D09 need assertions on destination MAC, VLAN and recipient logs. For routing, check the forwarding table, the exchange outcome and a real packet separately. OSPF and RIP deliberately compute their tables separately from the exchange animation. I confirmed that a tagged router on an access port can have a predicted neighbor while the exchange fails, and changing the port to a trunk makes the exchange and ping succeed. The distinction is documented in `docs/src/ospf.md:133–139` and `docs/src/rip.md:69–78`. I excluded that difference from the defect count.
3. **Keep a small browser test for persistence and gestures.** Exercise a storage refusal, the actual group-line double-click and a reload. Keep the Bun tests for the larger scenario matrix, where failures are easier to isolate.

This was a repository-wide review with targeted source inspection across topology, routing, packet handling, configuration, commands and shells, scenarios, UI, storage, build and test tooling. It does not certify every line or every browser. The browser smoke test used synthetic events and a simulated storage failure. I did not test real quota exhaustion, touch devices, screen readers, Safari, Firefox or long-running multi-tab use. The tests and probes establish behavior in the local teaching simulator.

## Resolution status

This section is the record of what has been fixed; the findings above are left as written (only the two links to earlier reviews were repointed when the report moved into `reviews/`). X1–X4 are the follow-up observations in [the architecture review](astra_architecture_20261215.md) ("Three experiments that expose the problem"), tracked here beside the 21 findings.

| ID | Finding | Status | Commit |
|---|---|---|---|
| D01 | Editing a router changes a previously saved topology | Fixed | `72deb14` |
| D02 | Autosave claims success when storage rejects the change | Fixed | `77c9439` |
| D03 | Configuring an untagged router port overwrites its first VLAN | Fixed | `4ff771a` |
| D04 | A router accepts an untagged host on a VLAN-only interface | Fixed | `8fed60c` |
| D05 | A shut interface prevents RIP and OSPF from taking a backup route | Fixed | `a23bba2` |
| D06 | One OSPF border router cannot connect its two non-backbone areas | Fixed | `b4a6d96` |
| D07 | DHCP leases can collide with a gateway or a second router | Fixed | `5eaf3b0` |
| D08 | A host answers frames for its old MAC address | Fixed | `0427bbb` |
| D09 | A learned switch entry sends a frame into the wrong VLAN after a port edit | Fixed | `0b4c38c` |
| D10 | Removing an imported group can delete an unrelated visible router | Fixed | `6aaea86` |
| D11 | Link actions can change a drawing while leaving the cables live | Fixed | `1ec8e45` |
| D12 | Grouping workstations can merge disconnected LANs on screen or hide a real cable | Fixed | `5143fa4` |
| D13 | Imported configuration checks can pass missing values and fail identical lists | Fixed | `1b89917` |
| D14 | Successful self-pings score as failures | Fixed | `0307ebd` |
| D15 | Instant DNS failures point learners at a nameserver they do not need | Fixed | `749b767` |
| D16 | A powered-off host can still originate traffic | Fixed | `dfc340c` |
| D17 | The console accepts address edits that disappear on save | Fixed | `19e91d5` |
| D18 | Script export drops connected subinterfaces without an IP address | Fixed | `cb8eec8` |
| D19 | Shrinking a group leaves a dangling selection | Fixed | `2aa58df` |
| D20 | Clear leaves the previous network's packet explanation accessible | Fixed | `9b0d2a9` |
| D21 | The share encoder creates links its decoder refuses | Fixed | `5d3afce` |
| X1 | Grouping two PCs on unconnected switches makes an edit on one flush the other's learned MAC table | Fixed | `3a6ef0c` |
| X2 | One group link runs the spanning tree and the panel sync once per workstation, showing partial states | Fixed | `6df6f4d` |
| X3 | A switch-only command (`vlan`) is accepted on a PC | Fixed | `19e91d5` |
| X4 | An edit that changes nothing takes an undo point and empties the redo stack | Fixed | `4d18eb1` |
