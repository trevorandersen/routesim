# Scenarios

A **scenario** is a guided challenge: an initial topology + config and a **goal** (a set of checks). The learner edits the network to satisfy the goal, then verifies it. Scenarios build on the topology system, the command engine, and the headless simulation runner.

## Using scenarios

- **GUI**: the File-tab **Scenarios** chooser — a **Load scenario…** button opens a flyout menu of topics (Switching, VLANs, Routing, NAT, DHCP, DNS, Web, Wireless, Firewalls, Security, Troubleshooting), each a submenu that flies out to the scenarios tagged with it, easiest first, each naming the level it needs. A scenario about two things is under both. Only the scenarios the learner level offers are listed ([levels.md](src/levels.md)). Loading a scenario resets the canvas to its initial state and shows a **goal banner** (top-left) with the objective and a checklist. Edit the network, then click **Check goal** — each check turns ✓/✗ and a "Scenario complete" message appears when all pass. The × dismisses the scenario.
- **Console / API**: `scenario list [level|tag]`, `scenario load <id>`, `scenario goal`, `scenario check` — available in the console panel, `window.routesim`, and scripts. `scenario check`'s `data` is the `ScenarioResult`; `scenario list`'s is the listed scenarios (`{ id, name, level, tags }`).

> Checking the goal runs the real headless simulation, so a `ping` check populates ARP/MAC tables and the Simulation Log — useful feedback on *how* the packet flowed.

**Undo across a load.** Loading a scenario is one undo point. Undo brings back the previous network *and* what stood with it: the scenario that was active then (none, or the one you switched away from) and the name-resolution mode — a scenario turns Instant DNS off, and undoing the load turns it back on if it was on. Redo returns the scenario, its network and its realistic DNS together. (`activeScenarioId` and `options.instantDns` are part of the undo snapshot — `networkSnapshot` in `state.ts`.) Dismissing a scenario is not an undo point; undoing back to an edit made while it was active shows its banner again.

## A scenario lasts as long as its network

Anything that replaces the network ends the scenario: loading a topology or another scenario, importing a config, opening a link (which brings its own scenario, if it was made in one — [share-link.md](src/share-link.md)) — and **Clear** (`clearNetwork`), which says so (`Cleared network — the scenario "…" ended with it`). Each is one undo point that carries the scenario, so Undo brings the network back with its goal.

## Data model (`src/scenarios.ts`)

```ts
interface Scenario {
  id: string;
  name: string;
  objective: string;          // shown in the banner
  topology: unknown;          // { version, devices, links } like a built-in topology — raw until normaliseConfig
  checks: ScenarioCheck[];    // the goal
  level?: "basic" | "intermediate" | "advanced";   // the networking level it needs; none stated = always listed
  tags?: string[];            // its topics — a chooser submenu each; "security" puts it on the cybersecurity track
  group?: string;             // older imports: a single category, read as the one tag when there are no tags
}

type ScenarioCheck =
  | { kind: "link";      a: string; b: string; label: string }              // a real cable exists between a and b (a collapsed LAN's hidden cables count; its proxy links don't)
  | { kind: "config";    device: string; field: string; equals: unknown; label: string }  // a listed field equals a value of its kind — see "Config checks"
  | { kind: "ping";      from: string; to: string; label: string }          // a ping from→to succeeds (headless)
  | { kind: "ping-fail"; from: string; to: string; blockedBy?: string; label: string }   // isolation: the ping must NOT succeed — because of `blockedBy`, when given
  | { kind: "tcp";       from: string; to: string; port: number; label: string }   // a TCP connect succeeds
  | { kind: "tcp-fail";  from: string; to: string; port: number; blockedBy?: string; label: string }   // the TCP connect must NOT succeed — because of `blockedBy`, when given
  | { kind: "http";      from: string; to: string; path?: string; status?: number; label: string }  // an HTTP GET returns 2xx (or the given status)
  | { kind: "dns";       from: string; name: string; ip?: string; label: string }  // the name resolves (optionally to a given address)
  | { kind: "dhcp";      host: string; label: string }                      // a DHCP request from host succeeds (headless)
  | { kind: "dot1x";     host: string; switch: string; label: string }      // host holds an authenticated 802.1X session on switch — see "Goals that ask for a mechanism"
  | { kind: "macsec";    a: string; b: string; keying?: "derived" | "static"; label: string }  // the cable between a and b is encrypted with MACsec now — and, with keying, by a key derived from the 802.1X login or by a pre-shared one
  | { kind: "route";     router: string; to: string; via: "connected" | "static" | "rip" | "ospf"; nextHop?: string; label: string }  // the route router uses towards to (a device or an address) is of this kind — and, with nextHop, goes through that neighbour (a device or an address)
  | { kind: "interface"; router: string; peer: string; ip: string; vlan?: number; label: string }  // router has a live interface on its cable to peer holding ip — the sub-interface tagged vlan, or the untagged parent
  | { kind: "nat";       from: string; to: string; port?: number; router: string; label: string }  // the connection gets through AND router's PAT translated it out and restored it back, in this run
  | { kind: "stp";       ring: string[]; label: string }  // the named switches (each cabled to the next, the last to the first) are live bridges on an intact ring, and convergence blocks a port on it
  | { kind: "vlan";      switch: string; host: string; vlan: number; label: string }  // host is cabled to switch on an access port in that VLAN, now
  | { kind: "alert";     from: string; to: string; port?: number; contains: string; label: string };  // a flow makes an IDS raise an alert containing the substring — an attacker `from` launches its port scan, otherwise a tcp connect (if port) or ping
```

Device references in checks/topology resolve by **name or id**. **A flow goal that names a device is about that device** (release review V1): `ping`, `tcp`, `http` and the two `…-fail` kinds send the flow to the address the device has now, and are met only when *that device* answers — the engine reports who answered a run (`SimResult.responderId`). A client given the server's address answers itself in zero steps; that is true of the address and is not the server (`PC-A holds ISP-SRV's address (203.0.113.10) itself, so nothing is sent to ISP-SRV.`). The device stays the subject when it has **no address** (review F2): a host without one cannot be sent anything and the goal says so, rather than following a DNS record of the same name to another machine; a router is looked up by name, and must be the one that answers. A `to` that is an address or a DNS name is about whoever holds or resolves to it, and a device that pings itself by name is that device. An **isolation** goal treats every such case — no address, the source holding the address, another device answering *or refusing* for it (`SimResult.refusedBy`) — as neither outcome: the question was never put to the device named, so the run is no evidence of a block, and it fails with a note saying so, with or without `blockedBy`. `checkScenario(scenario)` returns `{ id, name, passed, checks: [{ label, passed, note? }] }` — `passed` is true when every check passes. A failed check may carry a **`note`**: the reason, when the label alone would mislead. The banner shows it under the goal and `scenario check` prints it on the next line.


### Config checks

A `config` check is data from a file, so both halves are defined in `scenarios.ts` rather than left to JavaScript (review D13 — it used to read any property by name and compare with `===`, so a misspelt field with no `equals` **passed**, and `openPorts` equal to `[80,443]` could never pass).

**Which fields** (`CONFIG_CHECK_FIELDS`), and the kind of value each holds:

| Kind | Fields | `equals` |
|---|---|---|
| text | `ipv4Address`, `ipSource`, `gatewayIpv4Address`, `macAddress`, `dnsServerIp`, `dhcpRangeStart`, `dhcpRangeEnd`, `dhcpRouterIp`, `httpTitle`, `role`, `ruleLang`, `ssid`, `wifiPassword` | a string, compared exactly; `null` (or `""`) for "not set" |
| number | `prefixLength` | a number; `null` for "not set" — `0` is a value, not "not set". A host whose mask nobody stated uses /24, and reads as **24** to a goal that asks for a number; `null` still asks whether anyone stated one, and is met only while nothing is stored (stating the /24 already in effect stores nothing) |
| flag | `ipForward`, `dnsmasqRunning`, `httpEnabled`, `managed`, `spanningTree` | `true` or `false`. A flag nobody has touched reads as its default (`false`; for `dnsmasqRunning` and `spanningTree`, `true`). `spanningTree` belongs to a **managed** switch: it runs unless turned off (`stp <switch> off`), and an unmanaged switch has none to ask about |
| numbers | `openPorts` | a list of whole numbers compared as a **set** — order and repeats do not matter; `null` or `[]` for "none". **Kept for exercises written with it — prefer `listening`**: "none" is met both by a host with no list (it accepts any port) and by one with an empty list (it refuses every port), which are opposite |
| listening | `listening` | a host's listening policy, read from its ports: `"unrestricted"` (no list — a connection to any port is accepted, `ports <host> none`), `"closed"` (an empty list — every connection is refused, `ports <host> closed`; `[]` means the same), or the exact set of ports as a list. There is no "not set": `null` is refused at import |

**A field's four rules are stated together** (`CONFIG_KINDS` and `CONFIG_FIELDS` in `scenarios.ts`): which devices have it (*applies*), what it reads as when nobody has touched it (*default*), whether a stored value meets `equals` (*compare*), and how a value reads in a failed goal (*display*) — so a new field cannot be given three and inherit the fourth by accident. `listening` is why: `ports B none` and `ports B closed` behave oppositely, and both met `openPorts == null` and `openPorts == []` (consolidation review 2). A failed `listening` goal reads `B's listening policy is unrestricted (a connection to any port is accepted); the goal needs closed (every connection is refused).`

**The device must have the field** (each field's `holder`, review R8). A computer has no management to be off and a switch has no address to be missing, so `managed == false` on a PC or `ipv4Address == null` on a switch **fails**, with the reason (`A (Client PC) has no managed setting — that belongs to a switch…`); it used to pass, and a goal naming the wrong device was met by the mistake. Addresses, ports and forwarding belong to hosts; DHCP, DNS and web settings to a server; `managed` to a switch (and `macAddress` to a *managed* one as well as hosts); `role` to a router; `ruleLang` to a router or firewall; WiFi settings to a laptop or access point. It is asked when the goal is graded, not at import, because the learner may change the device meanwhile.

**`equals` is required.** A check that leaves it out is refused at import (`"x" check 2 has no "equals" — say what gatewayIpv4Address must be (null for "not set")`), as is a field that is not in the table (the message lists the ones that are) and an expectation of the wrong kind (`expects prefixLength to equal "24", but prefixLength holds a number…`). Structures (interfaces, tables, rules) are not readable by a `config` check — use a behavioural check (`ping`, `tcp`, `dhcp`, …) for those. Tested in `tests/config-checks.test.ts`.

### Isolation checks name their cause (`blockedBy`)

A bare `ping-fail`/`tcp-fail` passes on **any** failure, so a scenario built on one can be "solved" without the concept it teaches: closing the server's Telnet port satisfied *firewall-guard* with no firewall rule, re-subnetting the hosts satisfied *vlan-segmentation* with no VLAN, and renumbering the router satisfied *harden-gateway* with an empty INPUT chain.

`blockedBy: "<device>"` closes that. The check then needs two things: the flow fails **and** the same flow *would succeed with that device's policy removed*. The second half is a what-if run (`wouldSucceedWithout` in `scenarios.ts`): every device's config is swapped for a deep copy, the named device's policy is taken out, the flow is re-run headless, and the original configs are put back — so nothing the what-if learns or changes survives it. "Policy" is:

| Named device | What the what-if removes |
|---|---|
| firewall, router | every netfilter rule; all chain policies back to ACCEPT |
| switch | management (`managed: false`) — one flat broadcast domain, no VLANs |
| anything else | nothing — the check fails (that device cannot be the cause) |

A flow that is dead for another reason stays dead in the what-if, so the check fails with a note: *"It is blocked, but not by FW-1: with FW-1's rules out of the way it still fails, so something else is stopping it. The goal is to block it at FW-1."* A flow that simply gets through fails with no note — the label already says what is wrong.

**Every built-in isolation check names its device.** Give a new `ping-fail`/`tcp-fail` a `blockedBy` unless any failure genuinely satisfies the goal; the check without it is kept for imported scenarios and that rare case.

- `loadScenario(id)` → `applyConfig(normaliseConfig(topology))` + sets `state.activeScenarioId` + refreshes the banner. Loading a plain topology or clearing the network drops the active scenario.
- `sessionContext()` / `resumeSession(context, keepInstantDns?)` — what a saved or shared network remembers besides its devices and cables (the active scenario's id and Instant DNS), and putting it back over a network that has just been loaded. Autosave and shared links both use them; a scenario id this page does not know resumes nothing.
- `ping`/`dns`/`dhcp` checks reuse `buildPingEvents`/`buildResolveEvents`/`buildDhcpEvents` (simulation.ts) + `runSimulationHeadless` (engine.ts). A `ping`/`tcp` check whose `to` is neither a device nor an IP is a real hostname — the headless run performs the DNS resolution first, so name-based goals exercise the full resolver path.
- A `dot1x` check runs nothing: it reads the session (`dot1xSession`, devices.ts) — `host` cabled to `switch` **now**, on a port whose control mode is `auto` **now**, with a login on that cable that ended in EAP-Success. Each way of not being there has its own reason (not cabled, the port forced open or forced closed, not authenticated yet, a peer that is not a supplicant). A session is the cable's and is not saved: a re-cabled host, a port taken out of control (`portauth` ends the session) or a reloaded network must authenticate again.
- A `macsec` check reads the cable between `a` and `b` (`macsecSession`, devices.ts): met when both ends hold a key and agree — or, for keys derived from 802.1X, once the port has authenticated. Otherwise it says which: no cable, no key at either end, a should-secure key falling back to plaintext, or MACsec failed with the link's own reason (`S1 requires MACsec but S2 has none configured`). With **`keying`** it also asks **how**: `derived` needs both ends to take the key from the 802.1X exchange on the link, `static` a pre-shared key. A session says which (`macsecSession` returns `keying`), and an exercise about keying MACsec from the login is not done by typing the same key into both ends (release review V8): `The PC-1 ↔ SW-1 link is encrypted with a pre-shared key; the goal needs both ends to derive the key from the 802.1X login.`
- A `route` check asks **how** `router` reaches `to` — the longest match in its table (`routeTowards`, routing.ts) — after RIP and OSPF have converged the way they do before every run. It sends nothing. `to` is a device (its address is used) or an address. Unmet, it says what the router does instead: `R1 reaches PC-C (192.168.3.10) by a static route (192.168.3.0/24 via 10.0.12.2); the goal needs a route learnt by RIP.` With **`nextHop`** it also asks **which way**: the chosen route's next hop must **be** the neighbour named — the router a learned route was learned from, or for a static route the running router at that address on the segment the route leaves by (`routeNeighbour`, routing.ts; not any device with the address written on an interface, review F3) — or, given an address, must be that address. How a route was learnt does not say — leave the middle router out of OSPF and the end routers still learn each other's LANs by OSPF, over the slow direct link (release review V7): `R1 reaches PC-C (192.168.3.10) by a route learnt by OSPF through R3 (192.168.3.0/24 via 10.0.13.3); the goal needs the route to go through R2.`
- An `interface` check reads the router's interface on one cable (`routerInterfaceOn`, devices.ts): the sub-interface with that `vlan` tag, or the untagged parent when none is given, must hold exactly `ip` and its cable must be up. It is the answer to "which interface", which a `route … via connected` goal does not give: that one asks only whether *some* interface covers the destination's current address (release review V2). Unmet, it says what is there: `RTR-1 has no VLAN 20 sub-interface on its cable to MSW-1.`, or, for a goal about the port itself, that the port has only sub-interfaces.
- A `vlan` check reads the access VLAN of the port `host` is cabled to on `switch` **now** (`switchAccessVlan`, devices.ts; an unassigned port is VLAN 1). A trunk port, an unmanaged switch and a host that is not cabled there each fail with that reason. Isolation alone does not say which VLAN a host is in — two teams are as isolated with their ids swapped (release review V6).
- A `nat` check runs the connection (a TCP connect to `port`, or a ping without one) and needs three things of **that run**: it got through to the device named, `router` source-translated `from`'s address on the way out, and `router` restored it on the replies. The translation must be **that connection's** — its protocol, towards the address that answered, restored by the same table entry — so a DNS lookup translated on the way to a direct connection is not it (review F4). The engine reports both events as facts of the run (`SimResult.nat`, recorded where the translation happens in `handlers/nat.ts`); the goal reads those, never the display log and never the router's translation table, which belongs to whichever run last crossed it. So a router with PAT configured that the traffic goes round earns nothing: `PC-A reached ISP-SRV, but not through R1's NAT: R1 translated nothing in this connection.` (release review V3).
- An `stp` check asks the live question the `spanningTree` setting cannot (`stpRingFault`, stp.ts): every switch of `ring` is powered, managed and running spanning tree; each is joined to the next (and the last to the first) by a cable that is not shut; and after convergence one side of the ring is blocked. The switches must be different ones, however they are named (review F6). Which bridge is the root is not asked. The setting stays `true` on a switch that is powered off, and with one side of the ring shut there is no loop left to block (release review V5): `The cable between SW-2 and SW-3 is shut down: the ring is open, so there is no redundant path for spanning tree to block.`
- An `alert` check branches on its source. When `from` is an **attacker** (a Red Team host) it launches that host's **port scan** against `to` (`buildScanEvents(from, check.to)`, sim mode `"attack"`) — the burst of SYN probes is what an IDS rule matches; for any other source it falls back to a TCP connect when a `port` is given, else a ping. Either way the check first clears every sensor's runtime `alerts`, runs the flow headless, and passes when some IDS raised an alert containing `contains`.

## Level and tags

A scenario is classified in one place: on itself. There is no separate table of groups or of levels to keep in step.

- **`level`** — the networking level it needs: `basic`, `intermediate` or `advanced`. The chooser lists it once the learner level reaches that ([levels.md](src/levels.md)). A scenario that states none is always listed.
- **`tags`** — what it is about. Any number: *Troubleshoot: overzealous firewall* is `firewall`, `security` and `troubleshooting`, and is found under all three.

The built-in vocabulary is `SCENARIO_TAGS` in `src/scenario-tags.ts`, in the order the chooser shows it:

| Tag | Shown as | Tag | Shown as |
|---|---|---|---|
| `switching` | Switching | `web` | Web (HTTP) |
| `vlans` | VLANs | `wireless` | Wireless |
| `routing` | Routing | `firewall` | Firewalls |
| `nat` | NAT | `security` | Security |
| `dhcp` | DHCP | `troubleshooting` | Troubleshooting |
| `dns` | DNS | | |

**`security` is the one tag that does more than file a scenario**: it puts it on the cybersecurity track, so it is offered only while the track is on. A scenario whose starting network holds a security device (a firewall, an IDS, a Kali or Red Team host, a RADIUS server) must carry it, and its `level` must reach every device it starts with — `tests/levels.test.ts` fails otherwise.

Where the classification shows:

- **The chooser** has one submenu per tag in use, the vocabulary's first and in its order. Inside a submenu the scenarios run from Basic upwards, each with its level in words beside its name. A scenario with no tag is under **Other**.
- **`scenario list`** prints every scenario once, under its level, with its tags: `  wifi-dhcp — WiFi hotspot + DHCP [wireless, dhcp]`. `scenario list <tag>` or `scenario list <level>` narrows it (`scenario list firewall`, `scenario list basic`); a word that names neither is refused with the levels and tags there are. The console is not gated by the learner level, so it lists everything.

An **imported scenario** uses the same two fields. A tag that matches the vocabulary — by id or by the label shown, in any case — joins that submenu; any other text is a tag of its own, with its own submenu after the built-in ones (`"tags": ["routing", "Week 3"]`). Blank and repeated tags are dropped. A scenario exported before tags existed may carry a single `group` instead: it is read as its one tag. If an import states a level the current learner level does not reach, it still loads, and the status line says what the chooser is waiting for before it lists it.

The helpers are pure and in `src/scenario-tags.ts`: `scenarioTags(s)` (a scenario's tags, canonical), `hasTag(s, tag)`, `tagLabel(tag)`, `tagsInUse(scenarios)`. `scenarioNeed(s)` in `levels.ts` turns the level and the `security` tag into what the learner level is checked against.

## Adding a scenario

Add a `Scenario` to `src/scenario-library.ts` (data only) with its `level` and `tags`, and append it to `CURRICULUM`. That is the whole classification: the chooser and `scenario list` read it from the scenario. `tests/scenario-tags.test.ts` fails on a built-in with no level, no tag, or a tag outside the vocabulary (add a new topic to `SCENARIO_TAGS` first — a tag no built-in uses fails too). It joins `SCENARIOS` automatically — or register one at runtime via JSON import (`registerScenario`). Every built-in scenario has a runnable reference solution in [`scenario-solutions/`](../scenario-solutions/) (`<id>.routesim.txt`); `tests/scenarios.test.ts` runs each one to prove the scenario starts unsolved and is solvable, so add one for yours too.

```ts
{
  id: "my-scenario",
  level: "basic",
  tags: ["switching"],
  name: "My Scenario",
  objective: "Do the thing.",
  topology: { version: 1, devices: [ /* {id,type,name,x,y,config} */ ], links: [ /* {from,to} */ ] },
  checks: [
    { kind: "link", a: "PC-A", b: "Switch-1", label: "PC-A linked to Switch-1" },
    { kind: "ping", from: "PC-A", to: "PC-B", label: "PC-A can ping PC-B" },
  ],
}
```

It automatically appears in the chooser, the console (`scenario list/load`), and is checkable. Use distinct device ids (e.g. a per-scenario prefix) to avoid clashes. Give intermediate `link`/`config` checks before the final `ping` so the learner gets step-by-step feedback.

## Built-in scenarios

The curriculum is a progression from L2 basics to routing, services, security, and troubleshooting (`src/scenarios.ts` + `src/scenario-library.ts`). The Level and Tags columns are each scenario's own `level` and `tags` (`tests/scenario-tags.test.ts` holds this table to them):

| id | Name | Level | Tags | Goal |
|----|------|-------|------|------|
| `connect-lan` | Connect a LAN | Basic | `switching` | Link PC-A and PC-B to Switch-1 (both pre-addressed in `192.168.1.0/24`), then ping PC-B from PC-A. |
| `vlan-segmentation` | VLAN segmentation | Intermediate | `switching`, `vlans` | Put Sales on VLAN 10 and Engineering on VLAN 20 so the teams are isolated (`vlan` checks the four memberships, `ping-fail` checks prove isolation). |
| `router-on-a-stick` | Router on a stick | Intermediate | `vlans`, `routing` | Add dot1q sub-interfaces (192.168.10.1 / 192.168.20.1) so the VLANs route to each other over the trunk. |
| `static-routes` | Static routes | Basic | `routing` | Add a static route on each of two routers so the offices reach each other over the serial link. |
| `dhcp-service` | DHCP service | Basic | `dhcp` | Cable PC-A → SW-1 → R1 and obtain a lease from R1's 192.168.50.0/24 pool. |
| `ospf-single-area` | OSPF: link-state routing | Basic | `routing` | Enable OSPF in one area on a three-router triangle so the end LANs reach each other; the slow direct link makes OSPF route the long way round, by cost. |
| `rip-convergence` | RIP convergence | Basic | `routing` | Enable RIP (with the right `network` statements) on a 3-router chain so the end LANs converge. |
| `firewall-guard` | Firewall: allow SSH, block Telnet | Basic | `firewall`, `security` | Write iptables rules on FW-1 so Telnet (23) is blocked while SSH (22) and ping keep working. |
| `troubleshoot-gateway` | Troubleshoot: broken gateway | Basic | `routing`, `troubleshooting` | One-way reachability — find and fix PC-A's wrong default gateway. |
| `troubleshoot-vlan` | Troubleshoot: wrong VLAN | Intermediate | `switching`, `vlans`, `troubleshooting` | A re-cabled PC landed on the wrong access VLAN — find the misassigned port, with the guest PC-G on VLAN 20 kept apart from Sales (a `ping-fail` with `blockedBy`, so the "fix" cannot be to take the VLANs away). |
| `troubleshoot-firewall` | Troubleshoot: overzealous firewall | Basic | `firewall`, `security`, `troubleshooting` | The change blocked SSH (22) instead of Telnet (23) — inspect and fix the rules. |
| `troubleshoot-static-route` | Troubleshoot: bad static route | Basic | `routing`, `troubleshooting` | A typo'd next-hop broke inter-office routing — read `show ip route` and repair it. |
| `nat-gateway` | NAT gateway | Intermediate | `nat` | The ISP server has no route back to the LAN — configure PAT (`ip nat inside/outside`) so the private network reaches it. |
| `harden-gateway` | Harden the gateway | Basic | `firewall`, `security` | Drop pings to the router itself with the INPUT chain while traffic through it keeps flowing — INPUT vs FORWARD. |
| `dns-service` | Name service (DNS) | Intermediate | `dns` | Point PC-A at the nameserver (`/etc/resolv.conf`) and add a dnsmasq A-record so `web.corp` resolves, pings, and serves port 80 by name. |
| `troubleshoot-dns` | Troubleshoot: name vs address | Intermediate | `dns`, `troubleshooting` | The IP pings but the name doesn't — find and fix the stale A-record on the dnsmasq server. |
| `port-forward` | Publish a web server (port-forward) | Intermediate | `nat`, `web` | An outside client must reach the inside web server through R1's public IP. R1's NAT interfaces are marked, but no destination-NAT exists — add `ip nat inside source static tcp 10.0.0.80 80 203.0.113.1 80` so TCP 80 on the public address is forwarded to the inside server, and an `http` check (CLIENT → 203.0.113.1 → 200) passes. |
| `across-the-internet` | Reach a server across the internet | Advanced | `routing`, `nat`, `web` | Two sites on **separate public links** (203.0.113.0/30 and 198.51.100.0/30) meet over the **Internet cloud**, which routes between them and hands each router a default route. R2 already publishes WEB with a port-forward, but R1 isn't NAT'ing PC-A, so the reply can't get home. Mark R1's LAN interface `ip nat inside` and its internet interface `ip nat outside` — then an `http` check (PC-A → R2's public 198.51.100.1 → 200) passes. The capstone for NAT + port-forwarding + the internet's L3 routing. |
| `server-dhcp` | DHCP from the server | Intermediate | `dhcp`, `dns` | Enable `dhcp-range` on the dnsmasq server: the client leases address + nameserver (option 6) and reaches `web.corp` with zero manual config. |
| `web-service` | Publish a web page | Intermediate | `web` | PC-A can already open a TCP connection to WEB on port 80, but no web service is running, so an HTTP GET gets no reply. Start the service (`web WEB on`) so WEB answers with 200 OK — an `http` check proves it. |
| `wifi-join` | Join a WiFi network | Intermediate | `wireless` | Set the laptop's SSID + password to match the secured access point, then associate it so it reaches the wired server. |
| `troubleshoot-wifi` | Troubleshoot: wrong WiFi password | Intermediate | `wireless`, `troubleshooting` | A laptop is "associated" but offline — a wrong saved password leaves the link unauthenticated; re-join with the correct credentials. |
| `wifi-dhcp` | WiFi hotspot + DHCP | Intermediate | `wireless`, `dhcp` | Join an open guest hotspot and let the laptop pull an address from the DHCP server automatically, over the air. |
| `port-auth-8021x` | 802.1X port authentication | Intermediate | `switching`, `security` | Configure the host's supplicant credentials and authenticate (`run dot1x`) so the switch's `auto` port opens and carries data. Two goals: an authenticated session on that port (`dot1x`), and the ping — opening the port by hand delivers the ping and does not complete it. |
| `macsec-link` | MACsec the inter-switch trunk | Intermediate | `switching`, `security` | A must-secure trunk is down for want of a key — set the matching CAK on the other switch to bring the encrypted link up. |
| `secure-access` | Secure access (802.1X + MACsec) | Intermediate | `switching`, `security` | Capstone: one 802.1X exchange both authorises the port and derives its MACsec key (must-secure), bringing the encrypted link up. |
| `spanning-tree` | Break the loop (spanning tree) | Intermediate | `switching` | Three managed switches are wired in a triangle with STP disabled, so a redundant link loops broadcasts into a storm and PC-A can't reach PC-B — re-enable spanning tree on all three so the bridges block a port and clear the storm. |
| `ids-monitor` | Catch the intruder (IDS + SPAN) | Intermediate | `switching`, `security` | An attacker telnets to a server and an IDS is cabled to SW-1, but no SPAN session feeds it — set the switch's monitor port (`mirror SW-1 Ethernet3`) so the mirrored traffic reaches the sensor and the `alert` check fires. |
| `red-team-scan` | Detect the Red Team scan (IDS rule) | Intermediate | `security` | Red Team host RT-1 is set to port-scan SRV through SW-1, whose SPAN session already mirrors to IDS-1's monitor port (Ethernet3) — but the Snort sensor's rule set is empty, so the scan slips past. Author a Snort rule that flags the scan's Telnet probe (TCP 23) so IDS-1 alerts. Where `ids-monitor` teaches wiring the SPAN session, this teaches writing the detection rule. See [red-team.md](src/red-team.md). |
| `stateful-firewall` | Stateful firewall: browse out, block scans in | Basic | `firewall`, `security` | PC-A (inside) — FW-1 — SW-1 — { SRV (web server, TCP 80), RT (a Red Team host) }, with FW-1 starting wide open. Write a stateful FORWARD ruleset so PC-A can still reach SRV on 80 (its replies come back ESTABLISHED) while RT cannot open a new connection in to PC-A — the crux is a `-m state --state ESTABLISHED,RELATED -j ACCEPT` rule, since a plain default-drop would also break PC-A's own return traffic. A `tcp` check (PC-A → SRV:80) and a `tcp-fail` check (RT → PC-A:22) prove it. |

## Goals that ask for a mechanism

A `ping` goal is met by **anything** that delivers the ping. When the exercise is *how* the traffic gets through, that is not enough: `port-auth-8021x` asked the learner to authenticate and graded only a ping, so forcing the port open (`portauth SW-1 Ethernet1 force-authorized`) completed it with nobody having logged in (consolidation review 2). State the mechanism as a goal of its own, beside the delivery:

| The exercise teaches | State | Not only |
|---|---|---|
| 802.1X authentication | `dot1x` — a session on the host's current, controlled port | `ping` through the port |
| Link encryption | `macsec` — the cable is encrypted now | `ping` across it (a link with its key removed carries one too) |
| A routing protocol, or static routing | `route` with `via` — how the router reaches the far network | `ping` between the LANs (four static routes "solve" a RIP exercise) |
| Router sub-interfaces (router on a stick) | `interface` with `vlan` and `ip`, one per VLAN — and `vlan` for each host, so the VLANs are still two | `route … via connected` towards each host (one untagged interface covers both once they share a subnet) |
| Spanning tree breaking a loop | `stp` over the ring — live bridges, every side up, a port blocked by convergence | `config` `spanningTree` alone (a setting: true on a powered-off switch, and with no loop left to block) |
| Which VLAN a host belongs to | `vlan` — the access VLAN of its port | isolation alone (the ids swapped isolate just as well) |
| Address translation (PAT) | `nat` naming the router — evidence from the graded connection itself | reaching the server (cabled onto its network, the client reaches it with no router), or the router's `natRole` settings (configured is not used) |
| A policy that isolates | `ping-fail` / `tcp-fail` with `blockedBy` | a bare `ping-fail` (any failure passes) |
| A setting | `config` on the field | the traffic it enables |
| Keeping what was there | `config` on what must not be given up (the access point's password), or a `…-fail` with `blockedBy` (the guest VLAN stays apart) | the repaired flow alone |

**What this does and does not establish.** A mechanism goal checks the one fact it names, at the moment of grading: that this router's interface on this cable has this tag and address, that this run was translated by this router, that this ring has a port blocked. It refuses the shortcuts listed below, each of which is held by a counterexample script; it is not a proof that no other shortcut exists, and it does not look at how the learner got there. The first pass over the exercises (consolidation review 2, released as v0.9.0-alpha) left seven shortcuts open that a release review then found — a goal read a setting where it needed the live state (V5), a route's kind where it needed its path (V2, V7), an address where it needed a device (V1), a delivery where it needed evidence from the run (V3), an encrypted link where it needed how it was keyed (V8), and isolation where it needed the VLAN (V6). The rows marked with a review id are those.

Three rules came out of that:

- **Ask the live question, of whoever owns the fact.** A setting says what a device would do. Whether it is doing it — powered, cabled, converged, keyed — is a query in the network model (`stpRingFault`, `routerInterfaceOn`, `switchAccessVlan`, `macsecSession`, `dot1xSession`); what a particular flow went through is a fact the engine reports about that run (`SimResult.responderId`, `SimResult.nat`). The grader compares those facts with the objective and owns none of them.
- **A delivery goal's label says only what a delivery goal checks** (release review W1): "PC-1 can reach PC-2", never "… through the authenticated port" — that label showed green beside a port forced open. The mechanism has a goal of its own, with its own label, and `tests/mechanism-goals.test.ts` holds the built-in labels to this.
- **The generic goals stay generic.** `ping`, `route` and `config` mean what they always did, so an imported exercise is graded as before; the stricter questions are opt-in (`nextHop`, `keying`) or goals of their own (`interface`, `vlan`, `nat`, `stp`), added where a lesson calls for them. The one change every exercise gets is V1: a goal that names a device is about that device.

The built-in exercises were gone through for this: each row is an exercise a shortcut used to complete, the shortcut, and the goal that now refuses it. `firewall-guard` already refused its own (`blockedBy`) and gained only the counterexample.

| Exercise | Used to be completed by | Goal added |
|---|---|---|
| `secure-access` | removing the MACsec keys, then forcing the port open or authenticating in plaintext; or typing a matching pre-shared key into both ends before the login (release review V8) | `dot1x` PC-1 on SW-1; `macsec` PC-1 ↔ SW-1 with `keying: "derived"` |
| `macsec-link` | removing SW-1's key, or relaxing it to should-secure | `macsec` SW-1 ↔ SW-2 |
| `spanning-tree` | shutting or unplugging one side of the triangle — before or after enabling spanning tree — or powering a switch off (release review V5) | `config` `spanningTree == true` on each bridge (the setting), and `stp` over the ring SW-1, SW-2, SW-3 (live bridges, intact triangle, a port blocked) |
| `vlan-segmentation` | re-subnetting one team (already refused, by `blockedBy`); making VLAN 10 only and leaving Engineering on the default VLAN 1 (review F5) | `vlan` for each of the four PCs: 10, 10, 20, 20 |
| `static-routes` | running RIP | `route … via static` on each router |
| `rip-convergence`, `ospf-single-area` | static routes | `route … via rip` / `via ospf` on the two end routers |
| `ospf-single-area` | leaving R2 out of OSPF, so the only path is the slow direct link (release review V7); giving a powered-off R2 the next-hop addresses (review F3) | `route … via ospf` with `nextHop` R2 on the two end routers: the low-cost path is the one chosen |
| `router-on-a-stick` | putting both PCs in one VLAN and one subnet — and, after the first fix, adding one untagged router interface to that (release review V2) | `interface` RTR-1 → MSW-1 for VLAN 10 with 192.168.10.1 and for VLAN 20 with 192.168.20.1; `vlan` PC-A on 10 and PC-B on 20 |
| `nat-gateway` | giving the ISP server a gateway; cabling PC-A straight onto the server's network, with or without PAT configured on a router the traffic then goes round (release review V3) | `config` ISP-SRV `gatewayIpv4Address == null`, and `nat` PC-A → ISP-SRV:80 by R1 |
| any exercise whose delivery goal names a device (`connect-lan`, `nat-gateway`, …) | giving the source the destination's address, so it answers itself — with the destination powered off (release review V1) | none added: `ping` / `tcp` / `http` to a named device now need that device to be the one that answered |
| `wifi-join`, `troubleshoot-wifi` | taking the password off the access point | `config` AP-1 `wifiPassword` unchanged |
| `troubleshoot-vlan` | unmanaging the switch, moving Sales to the guest VLAN, or swapping the two VLAN ids over (release review V6) | a guest PC-G on VLAN 20, `ping-fail` PC-G → PC-A `blockedBy` MSW-1, and `vlan` for each host: Sales on 10, the guest on 20 |

Graded on the outcome alone, deliberately: the cabling, DHCP, DNS and web exercises (their goals already run the mechanism — a lease, a lookup, an HTTP GET), the port-forward pair (only a translation answers on the router's public address), the two IDS exercises (only a sensor that sees the traffic alerts), and `troubleshoot-gateway` / `troubleshoot-static-route` / `troubleshoot-dns`, where any repair that restores the service is a repair.

### Counterexamples

A reference solution proves one correct route to a pass; it cannot rule out the incorrect ones. [`scenario-counterexamples/`](../scenario-counterexamples/) holds the other half: `<id>.<what it tries>.routesim.txt`, a console script that loads the scenario, takes a shortcut round the mechanism, and ends with `scenario check`. Each names the goals it must leave unmet in `# must fail: <label>` lines. `tests/scenarios.test.ts` runs every one and requires that each step is accepted, that the exercise is **not** complete, that exactly the named goals fail (so the shortcut really does deliver what a weaker goal would have accepted) and that each failed goal says why. When an exercise's goal is a mechanism, add a counterexample for the obvious way round it.

Write three kinds for an exercise that grades a mechanism: the **reference solution** (it must pass), the **simple shortcut** (the mechanism skipped), and the **partial solution plus the shortcut** — the mechanism configured correctly and then gone round, or half of it configured and the other half faked (`nat-gateway.configure-nat-then-go-round-it`, `spanning-tree.enable-then-shut-a-link`, `secure-access.pre-shared-key`). The third kind is what the first pass lacked: a goal that reads configuration passes it, and only a goal that reads the live state or the run does not.

## Solution scripts (answer key)

Each scenario's worked solution is a runnable console script in
[`scenario-solutions/`](../scenario-solutions/) — `<id>.routesim.txt`. A script
loads its scenario, applies the fix, and checks the goal, so you can paste it into
the command console (the `>_` button) or run it with `routesim.run(<contents>)` to
see the answer play out. They double as the curriculum's test fixtures
(`tests/scenarios.test.ts` runs each), so they always match the live scenarios.


## A failed check says why

`CheckResult.why` holds the reasons a check failed, recorded by whichever step decided it: a builder's refusal, `explainFailedRun` over the headless run (the drops in order, then the post-mortem's diagnosis), or a direct statement for checks that run nothing (no cable between two devices, a field's actual value against the goal, an HTTP status, a sensor that raised nothing, a DHCP Discover nobody served). The goal banner lists them under the failed check and `scenario check` prints them as `why:` lines. `tests/explain.test.ts` loads every built-in scenario and asserts each check that fails at the start carries a reason. This is the explanation of *what happened*.

## …and what is most likely wrong

`CheckResult.hint` goes one step further ([hints.md](src/hints.md)): a nearest-cause probe over the failed flow names the most likely misconfiguration — "No device has PC-A's default gateway address 192.168.1.254.", "R1's static route to 192.168.2.0/24 points at next hop 10.0.0.5, an address no device has." — **the cause, never the answer**. It is absent when the failure already names its cause (an unauthenticated link, a switching loop) or no probe fits. The banner shows it as **Likely cause:** under the reasons. When you add a scenario, load it and read the hints its failing checks produce: `tests/hints.test.ts` pins the troubleshooting scenarios' hints to the faults they plant.

## Import validation

`importScenario` (io.ts) validates **everything `loadScenario` will touch before registering**: the topology (via `normaliseConfig`) *and* every check via **`isValidScenarioCheck`** (scenarios.ts) — a known `kind`, a `label`, and the fields that kind's evaluator and the goal banner read (`from`/`to`, a 1–65535 `port` for `tcp`/`tcp-fail`, `contains` for `alert`, …). A scenario with any invalid check is skipped, not registered. Previously only `Array.isArray(checks)` was checked, so `checks: [null]` registered fine and then threw `c.label` in the banner on every re-select — a permanently broken dropdown entry. If a validated scenario still fails to load, `unregisterScenario` rolls the registration back.

**The scenario's own fields and the optional check fields are typed too** (`scenarioIssue`, review R83): `id` and `name` must be non-empty text, `objective` must be text (a scenario without one registered, and `scenario goal` then threw printing it), `level` must be one of the three levels and `tags` a list of non-empty text when present, `group` must be text when present; an `http` check's `path` must be text and its `status` an integer 100–599 (a string `"200"` could never equal the status a run returns, so the check could never pass), a `dns` check's `ip` must be text, an `alert` check's `port` an integer 1–65535. A skipped scenario is named on the status line with the reason (`No valid scenarios in file — "x" needs an objective (text).`), instead of a bare "no valid scenarios". Replacing a built-in id stays allowed, as documented.


## Check tears an active run down first

The goal checks run headless simulations on the shared `state.simulation`. Pressing Check mid-run used to replace the learner's run silently (status "done", the checker's log, and `headless` left `true`); `runActiveScenarioCheck` then stopped the run itself through the `stopSimulation` bridge. That now lives in the engine, for every headless run: `runSimulationHeadless` goes through `beginRun`, which stops a running or paused animated run first (the Stop teardown) and says so in its terminal and on the status line — see [engine.md](src/engine.md#run-ownership). `runSimulationHeadless` also restores `headless = false` on exit: the flag belongs to the run, not to whatever comes after it.
