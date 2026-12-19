# RouteSim release review · 19 December 2026

I compared the 14 commits from the [consolidation baseline](astra_consolidation_20261216.md) at `0140c20` through `v0.9.0-alpha` at `c00aa76`. **Keep C1–C4 and C6–C8 closed. Reopen C5 and C9 for a focused maintenance release.** The original reproductions and the supplied counterexamples now behave as intended. Two broader promises still fail when operations are combined.

The most important examples are a lab that awards credit for reaching a powered-off server, a router lab that certifies two VLAN subinterfaces when there are none, and Undo changing a server’s gateway while removing a client’s lease. The original baseline also exhibits these failures in reachability and history. The new grading rules add specific incorrect feedback, including the two green subinterface claims. I found no reason to roll back the release.

## What I verified

| Check | Result |
|---|---|
| `./gate.sh --candidate` in a clean local clone of the tag | Both type checks passed. 2,624 tests passed, 0 failed, 77,272 assertions in 107 files. The rebuild left the checkout clean. |
| Checked-in `rs-web.html` SHA-256 | `016e86c535cd43a93864663cf2857a76cbbbaacc4c0c80ce3d13ff4c8621d4d9` |
| Exercise fixtures | 30 reference solutions and 21 counterexamples covering 14 exercises in the gate. [The runner](../tests/scenarios.test.ts#L130) accepts only successful setup steps, checks the exact set of failed goals and requires each to explain why. Keep it. |
| Independent probes | I exercised the real modules and also ran the inline script from the tagged HTML through `window.routesim` with the repository’s stub DOM. I repeated the main cases on `0140c20`. I did not run a graphical browser walkthrough. |

For animated probes I disabled frame scheduling and used the real engine, stop and STP callbacks. I checked the paused case using both resume and manual stepping. Each exercise below starts from a fresh load. All setup commands succeeded.

| Consolidation item | Assessment |
|---|---|
| C1 · next hop | **Closed.** With an off-subnet gateway, the literal target, self-hosted DNS and remote DNS all failed for the correct reason. The scenario agreed. No ARP went to the invalid gateway. [`hostRoute`](../src/utils.ts#L109) is a good model for sharing a decision. |
| C2 · 802.1X | **Closed.** Forcing the port open passes delivery and fails authentication. Small wording fix below. |
| C3–C4 · paused runs | **Closed.** Repeating the address, repeating the position and importing comments all left the warm ping at 5 Undo / 1 Redo, with no edit warning. Redo returned B to x = 700. A refused Redo left DHCP paused. |
| C5 · distinct history steps | **Partial.** A single move followed by a lease now takes two steps. Two moves that cancel each other expose a missing step. |
| C6–C7 · unmanaged switch and port modes | **Closed.** The message identifies suspended VLAN settings and continuing port control. All three legal repeated modes succeeded with unchanged snapshots. The suite also checks invalid modes separately. |
| C8 · listening policy | **Closed.** `none`, `closed` and `80` each matched exactly one of unrestricted, closed and `[80]`. Port 80 behaved accordingly. The older `openPorts` meaning is preserved. |
| C9 · grading the mechanism | **Partial.** The new checks reject the supplied alternatives. Six of the revised exercises below still accept work that omits an explicit part of the task. A seventh, `connect-lan`, illustrates a shared problem. |

The additional `18e2e59` change also makes sense. [`setPrefix`](../src/utils.ts#L82) avoids storing an already effective /24 solely because a user typed it. Numeric grading uses the effective prefix. The separate meaning of `null` is documented and tested.

## V1 · High · A different device can satisfy a named destination

~~~text
scenario load nat-gateway
power ISP-SRV off
scenario check
ip PC-A 203.0.113.10/24
scenario check
~~~

The first check fails as expected. The second awards all three goals while the server is still off. The address change alone also completes the fresh exercise. Running `run ping PC-A 203.0.113.10` and `run connect PC-A 203.0.113.10 80` reports success in **zero steps** in both cases. I also reproduced this in `connect-lan` by linking both PCs to Switch-1, turning off PC-B and assigning PC-A the address `192.168.1.20/24`.

[`pingSucceeds` and `tcpSucceeds`](../src/scenarios.ts#L575) reduce a named device to its current address. A local response then satisfies a goal about a distinct device. The simulator’s local response is correct for a literal address. The grader has lost the identity the author specified.

**Fix first.** Preserve the intended device ID for device references. Have the engine report the responding device ID alongside the outcome in [`SimResult`](../src/engine.ts#L477). Compare those IDs for named goals. Apply the same rule to [HTTP](../src/scenarios.ts#L474) and the isolation checks, distinguishing an invalid target from evidence that a policy blocked traffic. Keep true self-ping, address targets and DNS targets working. Test a third device answering for the destination as well as the source answering itself. A rule that rejects every zero-step run would break self-ping again.

## V2 · High · The router lab credits two absent subinterfaces

~~~text
scenario load router-on-a-stick
interface RTR-1 MSW-1 ip 192.168.10.1
ip PC-B 192.168.10.20/24
port MSW-1 Ethernet3 vlan 10
scenario check
~~~

All four goals pass. The router has exactly one interface with `vlanTag: null`. Both PCs are on VLAN 10. The switch floods an ARP request to the router, but the Echo Request and Reply travel between the PCs through MSW-1 alone. Adding `vlan 10` to the interface command also passes with VLAN 20 absent.

[Both goals](../src/scenario-library.ts#L92) ask whether a connected route exists to each PC’s **current** IP. [The evaluator](../src/scenarios.ts#L526) compares only the route type. One connected route now satisfies both. This is one extra command on top of the [existing counterexample](../scenario-counterexamples/router-on-a-stick.one-vlan-one-subnet.routesim.txt).

**Fix.** Check the two live bindings on the MSW-1 cable, VLAN 10 with `192.168.10.1` and VLAN 20 with `192.168.20.1`. Reuse [`liveConnected` and the route’s peer and tag](../src/routing.ts#L45). Verify that each PC is on its intended VLAN and keep both delivery checks. Test no tags, one tag, swapped tags and both correct tags with the PCs still on one VLAN.

## V3 · High · The NAT exercise can be completed without R1

This case survives a correct fix for V1. The client and server have distinct addresses, and the intended server really answers.

~~~text
scenario load nat-gateway
unlink PC-A R1
unlink R1 ISP-SRV
link PC-A ISP-SRV
ip PC-A 203.0.113.9/24
scenario check
~~~

[The three checks](../src/scenario-library.ts#L429) all pass with R1 disconnected. An empty gateway on the ISP server prevents one workaround. It cannot establish that R1 translated any packets.

**Fix.** Require evidence from the graded connection that R1 translated the private source onto its outside address and restored the return flow. [The router already observes both events](../src/handlers/router.ts#L371). Expose structured facts from that run and leave the display log free to change. Include a connected, configured R1 that the graded traffic bypasses. An old NAT entry or a translation from an earlier check must earn no credit.

## V4 · High · Undo merges a DHCP lease with the last of two real edits

Run on a fresh canvas. Pause before the first frame is delivered. The four `step` commands finish this exchange.

~~~text
clear
add computer A at 100 100
add server W at 500 100
link A W
ip W 10.0.0.1/24
cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
move W 400 400
dhcp A
pause
move W 600 600
move W 400 400
step
step
step
step
undo
~~~

| Point | Expected W position and A address | Observed |
|---|---|---|
| After DHCP | (400, 400), `10.0.0.50` | Same |
| First Undo | (400, 400), no lease | **(600, 600), no lease** |
| Second Undo | (600, 600), no lease | (400, 400), no lease |

Redo restores the move and the lease together on its second step. Only two entries were added. With moves to 600 then 500 the same test adds three, correctly. **This affects configuration too.** Set W’s gateway to `10.0.0.254` before DHCP, then change it to `.253` and back to `.254` in place of the two paused moves. One Undo removes the lease and changes W’s gateway to `.253`.

[`pushUndoSnapshot`](../src/state.ts#L720) gives up the shared run point when the second real edit starts. [`splitRunUndo`](../src/state.ts#L832) then compares with the network before the **first** edit. The final equality hides the two committed operations. This is why the [two-edit test](../tests/run-undo.test.ts#L442) and [randomised round trips](../tests/run-undo.test.ts#L514) pass. The former leaves a different network and the latter can reverse a wrongly combined step perfectly.

**Fix.** Let history record that a real edit committed since the last engine step, including a move. Once a commit has occurred, a second edit returning to the starting value cannot erase that fact. Use the state after the latest committed edit as the baseline for the remainder of the run. Preserve the existing withdrawal of a run that changes nothing. The trace edit counter excludes moves and is unsuitable for this decision. Keep the change local to history and test every intermediate Undo and Redo for a reversal, a repeat, two distinct edits, a stopped run and a completed run.

## V5–V8 · Medium · Match the stated lesson to the evidence

Each row produced `Scenario complete!`. Use the indicated fresh exercise, perform the edits, then run `scenario check`.

| ID and exercise | Accepted alternative | What to require |
|---|---|---|
| V5 · [`spanning-tree`](../src/scenario-library.ts#L768) | Enable STP on all three switches as in the solution, then `power SW-3 off`. The grader explicitly says spanning tree is running on SW-3. Alternatively, `shut SW-2 SW-3` after enabling all three. Both leave zero blocked links, versus one for the solution. | Keep `config.spanningTree` as the setting. Ask [`isStpParticipant`](../src/stp.ts#L27) about live bridges and check that the intact triangle has a redundant port blocked by convergence. Allow any valid root. |
| V6 · [`troubleshoot-vlan`](../src/scenario-library.ts#L302) | Set `port MSW-1 Ethernet1 vlan 20`, `port MSW-1 Ethernet3 vlan 20` and `port MSW-1 Ethernet4 vlan 10`. Sales and Guests are isolated with their assigned VLAN IDs reversed. | Query effective access VLANs for each currently attached peer. Keep the causal isolation test. |
| V7 · [`ospf-single-area`](../src/scenario-library.ts#L204) | Omit every `cli R2` line in the reference script. R2 has no OSPF configuration. R1 learns the slow direct route at cost 60. The solution uses R2 at cost 12. | If the three-router objective stands, verify R2 participates in area 0 and the expected path is selected. The protocol test itself is correct. |
| V8 · [`secure-access`](../src/scenario-library.ts#L741) | Give both ends of PC-1 ↔ SW-1 a matching static MACsec key in `must` mode **before** running the reference login. Authentication and encryption both succeed independently. | The capstone asks for a single exchange that also supplies the link key. Require both ends to use the derived mode and the live session to be secured. [`macsecState`](../src/devices.ts#L385) already distinguishes the modes internally. |

V7 and V8 are curriculum choices. If the alternate solutions are welcome, narrow the objectives and leave the general-purpose checks alone. V5 makes a directly false claim about a powered-off switch.

**Feedback wording.** In `port-auth-8021x`, `portauth SW-1 Ethernet1 force-authorized` correctly fails the login goal, yet the adjacent green line says “PC-1 can reach PC-2 through the authenticated port”. [The delivery label](../src/scenario-library.ts#L709) should say “PC-1 can reach PC-2”. Let the separate authentication result explain the session. Apply the same rule to the delivery label in `secure-access`.

## Suggested next steps

1. **Open a small maintenance milestone for V1–V4.** Start with failing tests for the probes and ship each fix with its regression test. The existing suite already has a good home for each. Qualify the broad [release claim](../ROADMAP.md#L9) and [exercise guide](../docs/scenarios.md#L195) to describe what is actually checked.
2. **Give each fact one owner.** Keep configuration and topology queries in the network model. Have the engine supply facts about the particular flow, initially the responder and PAT events. Let the grader compare those facts with the objective and explain any mismatch. Keep generic `ping`, `route` and `config` useful for imported exercises. Add specific requirements only where the lesson calls for them.
3. **Strengthen the test design.** Alongside the reference and the simple shortcut, try a partial solution plus the shortcut. For history, compare each step with the expected sequence of committed operations. A final-state or round-trip assertion misses the exact defects above. Retain all 30 solution replays and 21 existing counterexamples.
4. **Finish V5–V8 or revise the relevant objectives.** Rerun the candidate gate, then check the built app in a browser for the powered-off target, the two VLAN results, the authentication wording and paused DHCP Undo/Redo. Resume feature work once those contracts hold. I would keep the current architecture and avoid a general rewrite.

## Resolution status

The record of what has been done about the findings; the review above is left as written. V5–V8 are one section in the review and separate rows here; W1 is the "Feedback wording" paragraph.

| ID | Finding | Status | Commit |
|---|---|---|---|
| V1 | A different device can satisfy a named destination | Fixed | `53ceb45` |
| V2 | The router lab credits two absent subinterfaces | Fixed | `f05bbe6` |
| V3 | The NAT exercise can be completed without R1 | Fixed | `beb2334` |
| V4 | Undo merges a DHCP lease with the last of two real edits | Fixed | `7be5e44` |
| V5 | `spanning-tree` credits a powered-off bridge, and a triangle with no blocked port | Fixed | `dd4b55b` |
| V6 | `troubleshoot-vlan` accepts the two VLAN IDs reversed | Fixed | `19b2ac5` |
| V7 | `ospf-single-area` passes with R2 outside OSPF | Fixed | `e7af59f` |
| V8 | `secure-access` accepts a static MACsec key beside the login | Fixed | `20b363d` |
| W1 | Delivery labels say "through the authenticated port" when it is not | Fixed | `c883107` |
