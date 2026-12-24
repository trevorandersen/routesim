# RouteSim v0.9.1-alpha follow-up

**Astra · 19 December 2026 · Review of `c00aa76..58ce16d`**

The [previous review](astra_release_review_20261219.md) led to real improvements. All eight original reproductions and the W1 authentication wording case now behave as requested. Keep the Undo change. I would do a focused maintenance pass on interface enumeration and the evidence used to award credit. The most consequential failure affects forwarding in ordinary networks.

## Verification

| Check | Result |
|---|---|
| `./gate.sh --candidate` on the tag `58ce16d` in a clean local clone | Both type checks passed. 2,857 tests passed, 0 failed, 81,281 assertions in 110 files. The rebuild left a clean tree. I used the locally cached TypeScript 7.1.2 binary after the default Bun launcher failed to write its temporary directory. |
| Release fixtures and build | 30 solution scripts, 31 counterexample scripts. `git diff --check` clean. `rs-web.html` SHA-256 `6ab44886fea88c0a9df4399619656e0f0a366a41f800e9fcedab932c430ea8cf`. |
| Independent checks | I exercised the modules and ran the tagged HTML’s inline JavaScript through `window.routesim` with the test DOM. I did not drive a graphical browser. For custom goals I used `checkScenario` directly. |
| V1, V2, V3, V5–V8, W1 | The original duplicate-address, missing-tag, direct-cable, broken-ring, reversed-VLAN, missing-R2 and static-key examples all failed their intended goals. The forced-open port now shows plain reachability alongside the failed login. |
| V4 | I walked all three Undo and Redo steps for the paired moves and paired gateway changes during DHCP. First Undo removed only the lease in each case. [The sequence tests](../tests/run-undo-sequence.test.ts) check the intermediate states that round-trip tests missed. |

The release is a grader and history update. The [transport stack](astra_transport_design_20261219.md) and [frame-driven STP](astra_stp_design_20261219.md) are still design proposals. The new STP goal checks the current instantaneous model. I assessed it on that basis.

## F1 · Adding a tagged subinterface removes the parent’s connected route

**High.** Reproduced in the release HTML. On a fresh canvas run the following.

~~~text
add computer A
add router R
add computer B
link A R
link R B
ip A 10.0.0.2/24
ip B 10.2.0.2/24
gateway A 10.0.0.1
gateway B 10.2.0.1
interface R A ip 10.0.0.1/24
interface R B ip 10.2.0.1/24
run ping B 10.0.0.2
interface R A ip 10.1.0.1/24 vlan 10
run ping A 10.0.0.1
run ping B 10.0.0.2
cli R show ip route
~~~

B initially reaches A. Adding Ethernet1.10 leaves A able to ping Ethernet1 but breaks routing between A and B in both directions. `10.0.0.0/24` disappears from the route table. A custom `interface` goal for R → A, `ip: "10.0.0.1"`, with no VLAN, now says “R has no VLAN null sub-interface on its cable to A.”

The forwarding defect also reproduces at `c00aa76`. The new [interface goal](../src/devices.ts#L442) inherits it. [`routerInterfacesWithNames`](../src/devices.ts#L2233) drops every untagged row when any tagged row exists. [Routing](../src/routing.ts#L58) consumes that list. The receiving handler still recognises the stored parent. [The existing ingress test](../tests/interface-identity.test.ts#L156) checks that local reception works.

**Experiment.** In a disposable clone I included the configured, addressed parent in the same enumeration alongside its tagged children. All three connected routes then appeared, both forwarding directions worked and the new goal passed. The full `./gate.sh` passed with all 2,857 tests. This isolates the cause. The experiment did not cover every consumer of the interface list.

**Next step.** Fix the enumeration centrally. Count the cable once for port occupancy. Check both creation orders, a tag-only interface with no configured parent, shut/restore, script replay and the route table. Give a missing parent a specific explanation in [the grader](../src/scenarios.ts#L644).

## F2 · A device goal silently becomes a DNS goal

**High, V1 follow-up.** This completes `connect-lan` on the tagged build.

~~~text
scenario load connect-lan
link PC-A Switch-1
link PC-B Switch-1
cli PC-B ip addr flush dev eth0
power PC-B off
add server D
link D Switch-1
ip D 192.168.1.53/24
nameserver PC-A 192.168.1.53
cli D echo address=/PC-B/192.168.1.53 >> /etc/dnsmasq.conf
scenario check
~~~

The simulator correctly reports D as responder. [`flowTarget`](../src/scenarios.ts#L704) discards the resolved device when it lacks an address. The DNS answer therefore gets credit for PC-B. I confirmed this for custom ping, TCP and HTTP goals too. The fallback is explicit in the code and conflicts with [the documented device rule](../docs/scenarios.md#L52).

A second case affects imported exercises. Load `nat-gateway`, run `ip PC-A 203.0.113.10/24` and `ports PC-A closed`. A bare `tcp-fail` from PC-A to ISP-SRV on 80 passes. PC-A refused its own connection in zero steps. [Identity is checked only on success](../src/scenarios.ts#L743). Existing bundled isolation goals have a `blockedBy` guard.

**Next step.** Resolve device references independently of address availability. Preserve the target ID and report an unaddressed named host explicitly. Detect a local address collision before interpreting either success or refusal. Return a distinct invalid-target result for isolation checks. Retain literal-IP, actual DNS, deliberate self-connect and genuine failure cases. Prefer a returned outcome over the module-level `misdirected` flag.

## F3 · The OSPF goal can credit a powered-off R2

**Medium, V7 follow-up.** Starting with [the solution](../scenario-solutions/ospf-single-area.routesim.txt), omit all `cli R2` lines. Insert these before `scenario check`.

~~~text
interface R2 R1 ip 10.0.13.3/24
interface R2 R3 ip 10.0.13.1/24
power R2 off
~~~

All six goals pass. R2 has no OSPF configuration. R1’s route to `192.168.3.0/24` is still via R3 on Serial2 at cost 60. Both green path labels name R2. The setup deliberately duplicates addresses on different links. [`holds`](../src/scenarios.ts#L589) searches every configured interface on R2 regardless of adjacency or power.

**Next step.** Propagate the first-hop router ID from [the OSPF neighbour used by SPF](../src/ospf.ts#L241) to the selected route. Use that identity for device goals. Keep numeric next-hop checks as address comparisons. For a policy decision, replacing every area 0 with area 1 also passes with a working low-cost path. Require area 0 explicitly if it is assessed, or allow any one area in the objective.

## F4 · A translated DNS lookup can earn NAT credit for a direct LAN connection

**Medium, new `nat` check.** This affects imported goals with DNS targets. The bundled `nat-gateway` exercise uses an addressed device and its original bypass is closed.

With Instant DNS off, put A (`10.0.0.1/24`), B (`10.0.0.2/24`) and R’s inside interface (`10.0.0.254/24`) on one switch. Use R as A’s gateway. Connect R’s PAT outside interface (`203.0.113.2/24`) to DNS server D (`203.0.113.53/24`). Configure D as A’s resolver and set `local.test` to B’s IP. Grade this check.

~~~json
{"kind":"nat","from":"A","to":"local.test","port":80,"router":"R","label":"R translates the web connection"}
~~~

| Target | TCP/80 | Ping, omitting `port` |
|---|---|---|
| `local.test` | Incorrect pass | Incorrect pass |
| `B` or `10.0.0.2` | Correct failure | Correct failure |

The only NAT events were UDP to and from the resolver. Both application flows stayed on the LAN. [The evaluator](../src/scenarios.ts#L609) matches only router, source and direction. It ignores protocol and destination, which [the events already carry](../src/handlers/nat.ts#L32).

**Next step.** Match the requested protocol and final resolved address, and match the return to the same translation. Test a translated lookup followed by direct traffic and the inverse. When the transport work adds concurrent flows, retain a per-flow identity and the actual tuples so two different connections cannot satisfy one goal.

## F5 · The neighbouring VLAN exercise still accepts a missing VLAN

**Medium, existing curriculum gap.** This completes the exercise in the release HTML.

~~~text
scenario load vlan-segmentation
vlan MSW-1 add 10
port MSW-1 Ethernet1 vlan 10
port MSW-1 Ethernet2 vlan 10
scenario check
~~~

Engineering remains on default VLAN 1. Nobody created VLAN 20. [The lesson](../src/scenario-library.ts#L35) specifies both IDs. Reuse the four access-membership checks now used by `troubleshoot-vlan`, keeping the delivery and isolation checks. Include this partial solution as a counterexample.

## F6 · Two imported goals can count the same device twice

**Low.** Both examples passed structural validation and grading.

* Load `spanning-tree` and enable STP on all three switches. With SW-2 ↔ SW-3 blocked, a ring of `["SW-2","SW-3","sw-2","sw-3"]` passes. [Validation](../src/scenarios.ts#L358) deduplicates text, while [resolution](../src/scenarios.ts#L447) folds case and accepts IDs. Only two bridges occur. Require distinct resolved IDs and check the [actual ring edges](../src/stp.ts#L266) for a block.
* On a managed S with a PC attached on default VLAN 1, `{kind:"vlan", switch:"S", host:"S", vlan:1, label:"test"}` passes. [The link search](../src/devices.ts#L427) accepts S’s own end of any cable. Require distinct endpoints and match the opposite end explicitly.

**Small wording follow-up.** In the original one-VLAN `router-on-a-stick` example, the overall grade correctly fails but the green lines still say “VLAN 10 can reach VLAN 20” and the reverse. [Those checks](../src/scenario-library.ts#L96) only ping the PCs. Use their names, as in the W1 fix. [The label test](../tests/mechanism-goals.test.ts#L495) misses this phrasing.

## Handoff

1. Fix F1 at the shared interface list and add a bidirectional forwarding test. Avoid fixing only the scenario check.
2. Fix F2–F4 with explicit identities for the intended device, chosen neighbour and graded flow. Add the failing probes alongside positive controls. These corrections can ship before the transport redesign.
3. Reuse the new VLAN checks for F5, harden imported references for F6 and tighten the two labels. Keep the current history tests. Rerun the candidate gate and check the built UI for a mixed parent/tagged port and the failed grades.

No application changes were made in the shared checkout. The experimental change was confined to a disposable clone.

## Resolution status

Every finding was reproduced on `58ce16d` before it was fixed.

| ID | Finding | Status | Commit |
|---|---|---|---|
| F1 | Adding a tagged sub-interface removed the parent interface from the route table and every other reader of the interface list | Fixed | `faca580` |
| F2 | A goal naming a device with no address became a DNS goal; a self-refused connection earned isolation credit | Fixed | `917ebfd` |
| F3 | A `route` goal's `nextHop` credited a powered-off router that merely holds the next-hop address | Fixed | `83b1af9` |
| F4 | A translated DNS lookup earned `nat` credit for a connection that was not translated | Fixed | `7a1674c` |
| F5 | `vlan-segmentation` completed with Engineering left on VLAN 1 | Fixed | `5e06d3c` |
| F6 | A ring counted one switch twice; a `vlan` goal accepted a switch as its own host; two router-on-a-stick labels name VLANs a ping does not check | Fixed | `d620173` |
