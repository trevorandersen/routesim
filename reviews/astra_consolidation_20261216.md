# RouteSim consolidation review · 16 December 2026

Compared Fable’s handover at `6432982` with local `main` at `0140c20`. This supplements [the R1–R11 review](astra_followup_20261216.md). I would retain those resolutions. The highest priority now is to make the simulator agree with its grader about what happened.

## What held up

| Check | Result |
|---|---|
| Handover revision `6432982` | A separate `bun test` run reproduced 2,435 passes and zero failures. |
| Current `./gate.sh --candidate` in a clean local clone | Both type checks passed, 2,444 tests passed in 104 files, and the rebuild left the tree clean. The suite included 30 solution replays. |
| Deliberately skip all five edits in `tests/surfaces-agree.test.ts` in a second clone | All five cases failed. The full gate reported 2,439 passes and five failures and exited 1 even though the build succeeded. The original R2 defect is closed. |
| Original animated DHCP Undo and Redo sequence | The server stayed at (400, 400) after Undo and Redo brought back the lease. |
| Self-hosted DNS, Instant DNS off | A server using itself as nameserver failed to resolve my test record at the handover commit and succeeded at the tip. Commit `0140c20` covers this. |
| Unmanaged switch with port control | The port still blocked traffic after management was turned off and after a named save and reload. The user-facing suspension message is too broad. |

I used the real modules with the repository’s test helpers. For animated probes I stubbed animation scheduling, used the real stop and spanning-tree callbacks, and drove the engine with `stepOnce()`. I did not repeat the browser walkthrough. The following are additional cases. Their presence at the handover commit does not establish which earlier commit introduced them.

## 1. Fix the route decision after name resolution

**A failing network can pass the same ping goal if the target is written as a DNS name.** Use this small lab with Instant DNS off.

```text
add server W
add router R
link W R
ip W 10.0.0.1/24
interface R W ip 10.1.0.1/24
gateway W 10.1.0.1
nameserver W 10.0.0.1
cli W echo address=/target/10.1.0.1 >> /etc/dnsmasq.conf
run ping W 10.1.0.1
run ping W target
```

The literal address fails because the gateway is outside W’s subnet. The name resolves to that same address, W sends ARP for the off-subnet gateway, and the router replies. The named ping succeeds. With W and R on a switch and a separate DNS server D at `10.0.0.5/24`, I reproduced the mismatch at **both** revisions. On the current switch topology, scenario checks also returned fail by address and pass by name, with either server answering DNS. The newer commit exposes an existing problem through another path.

`src/simulation.ts:271–272,341–343` checks whether the gateway is reachable directly. `src/handlers/host.ts:274–290,356–379` makes the decision again after DNS and skips that check. R5 successfully shared the local answer. Share the next-hop decision too. A pure function taking the source settings and resolved address can return local, direct, gateway or unreachable with a reason. Keep frame construction and display in their respective callers.

**Acceptance.** Check literal IP, instant resolution, a local resolver and a remote resolver against the same valid and invalid gateways. Verify the verdict, learner-facing reason and absence of an ARP request for an invalid gateway. A remote DNS lookup can legitimately use frames of its own. Include TCP and HTTP, which also use this continuation.

## 2. Strengthen the grading criteria before changing switch policy

The bundled `port-auth-8021x` exercise asks a learner to authenticate a client. Its only goal is a ping (`src/scenario-library.ts:668–690`). I loaded the fresh exercise and confirmed it failed, then used the simulator’s manual port setting to allow traffic. The exercise passed with the switch still managed and no link reporting successful authentication. I reproduced this at both revisions. The reference solution test proves one correct route to success. It cannot rule out incorrect routes.

Require both an authenticated session on the intended client’s current controlled port and successful delivery. Check the current peer and port mode so that changing the topology or disabling the exercise’s prerequisite cannot earn credit. Keep a negative test in which the ping succeeds without authentication. The existing solution must still pass.

**Management policy.** I would preserve existing 802.1X behaviour for now and clarify the switch message. `src/devices.ts:265–269,979–992` and `src/commands.ts:544–566` treat port authentication independently. Existing labs in `tests/dot1x.test.ts` rely on it with management off. The current message says port settings do not apply. Name VLAN membership, trunks, spanning tree and mirroring explicitly, and say when port authentication remains active. If a later product decision ties authentication to management, address existing saved labs and require a fresh session on reactivation. First strengthen the exercise, or turning off management could become another unintended way to pass it.

In `tests/repeat-edit.test.ts:101` the two `portauth` repetitions use `on` and `off`. I confirmed both commands are rejected. Keep rejection tests and add valid repeated modes with explicit success assertions.

**A second grading ambiguity.** `ports B none` accepts any connection and `ports B closed` refuses every connection. I confirmed opposite results with `run connect A B 80`. Both configurations nevertheless pass both `openPorts == null` and `openPorts == []`. This is documented and tested in `docs/scenarios.md:59` and `tests/config-checks.test.ts:90–92`. It prevents authors from expressing the distinction that `docs/scripting.md:90` makes explicit. Treat this as a compatibility decision. I favour an explicit listening-policy check for unrestricted, closed or an exact set, preserving legacy expectations for imported exercises. Put applicability, defaults, comparison and display together in the field definition so the four rules evolve together.

## 3. Preserve history when commands overlap a run

**An unchanged edit while paused still loses redo.** Start with this sequence. Pause before the animated ping delivers its first frame.

```text
add computer A at 100 100
add computer B at 500 100
link A B
ip A 10.0.0.1/24
ip B 10.0.0.2/24
run ping A B
move B 700 300
undo
ping A B
pause
ip A 10.0.0.1/24
resume
```

After the ping finishes, run `redo`. The initial headless ping warmed the caches, so the animated run has nothing left to learn. Immediately before and after that run, `networkSnapshot()` was identical in every case below.

| While paused | Undo / redo depth after completion | Redo result |
|---|---|---|
| No intervening command or just `show A` | 5 / 1 | B returns to x = 700 |
| Repeat A’s current IP or B’s current position | 6 / 0 | Nothing to redo, B stays at x = 500 |
| Import a comment-only script | 6 / 0 | Same failure |

The identical IP also makes `why 1` say the network was edited. `pushUndoSnapshot` clears the run’s ownership before `pushSnapshot` checks for an identical top entry (`src/state.ts:695–724`). No new entry is made. The command therefore cannot retract one and the run no longer has its own point to settle.

**A refused Redo can also stop a run.** Start `dhcp A` from the original R1 lab and pause before delivery. With no redo available, type `redo`. I got “Nothing to redo.”, the run became idle, and the next Undo consumed an unchanged entry. `src/state.ts:931–937` cancels the run before looking for a redo entry.

Check availability before cancelling. Retain the pending run’s history and redo branch until a real edit takes ownership. Increment the edit counter only for effective changes. For genuine mid-run edits, explicitly choose whether to interrupt the run or support two separate undo steps. The existing interleaving test in `tests/run-undo.test.ts:229–238` permits one combined step and repeatedly undoes until the device is back. I observed one Undo remove a mid-run move and the DHCP lease together. Pin the intended intermediate state after **one** Undo.

## Suggested order

1. Unify next-hop validation and fix the authentication exercise. These can currently teach or grade the wrong result.
2. Fix the two history cases and test precisely what one Undo or Redo changes. Add paused runs to the existing sequence tests.
3. Clarify the scope of suspended settings, test valid repeated port-control commands, and settle how scenario authors distinguish closed from unrestricted listeners. Review other exercises that require a specific mechanism but only test reachability.
4. Rerun the candidate gate and a short browser check of the affected flows. I would resume feature work after these focused corrections. The useful next investment is a small counterexample alongside each reference solution, especially for goals that require a particular mechanism.

## Resolution status

The record of what has been done about the findings; the review above is left as written. The review numbers its sections, not its findings: the ids below are for this table.

| ID | Finding | Status | Commit |
|---|---|---|---|
| C1 | §1 — a ping refused by address passes by name: the route decision after name resolution | Fixed | `82d7d45` |
| C2 | §2 — the `port-auth-8021x` exercise passes without an authenticated session | Fixed | `57b8f98` |
| C3 | §3 — an unchanged edit while a run is paused loses redo, and counts as an edit | Fixed | `353e718` |
| C4 | §3 — a refused Redo stops a run | Fixed | `353e718` |
| C5 | §3 — one Undo after a genuine mid-run edit removes the edit and the run's result together | Fixed | `353e718` |
| C6 | §2 — the `managed off` message says port settings do not apply; port authentication still does | Fixed | `e5cedf9` |
| C7 | §2 — the repeated `portauth` tests use modes the command rejects | Fixed | `e5cedf9` |
| C8 | §2 — a `config` check cannot tell a closed listener from an unrestricted one | Fixed | `b94ee7a` |
| C9 | Order 3–4 — other exercises that require a mechanism but test only reachability; a counterexample beside each solution | Fixed | `a4e5e9e` |
