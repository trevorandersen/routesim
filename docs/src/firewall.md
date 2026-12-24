# Firewall — transparent inline packet filter

A `firewall` device is a **transparent, 2-port inline filter** modelled on Linux
**iptables**. You drop it onto a path (e.g. `PC — FW — switch`); it bridges ARP
and other control frames straight through, and evaluates every **IPv4** packet
against the **FORWARD chain** before forwarding it. It has no IP address and does
not route — it just passes or drops traffic.

There is no dedicated `firewall.ts`; the device is spread across the standard
"add a device type" seams plus two focused pieces:

- **Filtering** — `handlers/firewall.ts`: `processAtFirewall` (dispatch + forwarding),
  `evaluateFirewall` (first-match-wins over the chain's rules, else the chain
  policy), and `firewallRuleMatches` (the per-rule predicate). Logged as
  `Firewall ACCEPT/DROP/REJECT … (FORWARD[, new|established])` in the sim log.
  Evaluation is one pass over the rules (no filtered copy per frame) with the
  frame's src/dst parsed once (`parseIpv4`); each rule's `-s`/`-d` pattern is
  parsed once to a `Cidr` (exact IP = /32; the length read with `parseInt`, as
  before; an unparseable pattern never matches) and memoised by its text, so
  nothing is stored on — or serialised with — the rule. A 50-rule miss fell
  from ~85 µs to ~1.5 µs p50 (R109).
- **Connection tracking** — `handlers/firewall.ts`: `connectionState` classifies a frame as
  `new`/`established`, `trackConnection` records an accepted flow, and
  `rejectResponse` builds the RST / ICMP-unreachable a REJECT sends back. Gated
  by `firewallUsesConntrack` so a stateless ruleset pays nothing.
- **CLI** — `terminal/firewall.ts`: `runFirewallTerminalCommand` parses an iptables
  subset; `showFirewallRules` renders `iptables -L`.

## Data model (`types.ts`)

```ts
ConnState = "new" | "established" | "related" | "invalid"
FirewallRule  = { chain, target: accept|drop|reject, protocol?, src?, dst?, icmpType?, dport?, states?: ConnState[], rejectWith? }
FirewallConfig = { ethernetPorts, rules: FirewallRule[], policy: { forward: accept|drop } }   // ethernetPorts: 2–8 (clampFirewallPortCount), default 2
ConntrackEntry = { proto, srcIp, dstIp, srcPort, dstPort, established }   // runtime, per device, on SimulationState.conntrack
```

Normalised by `normaliseFirewallRules` / the firewall branch of
`normaliseDeviceConfig` (`normalise.ts`) — `states` + `rejectWith` round-trip
with the rest of the rule. The conntrack table is runtime only (reset each run).

## iptables CLI (FORWARD chain)

```
iptables -L [FORWARD] [--line-numbers]          list rules + policy
iptables -A FORWARD [match...] -j TARGET        append a rule
iptables -I FORWARD [pos] [match...] -j TARGET  insert a rule
iptables -D FORWARD <rulenum>                   delete rule N
iptables -P FORWARD ACCEPT|DROP                 default policy
iptables -F [FORWARD]                           flush rules
  matches: -s <ip/cidr>  -d <ip/cidr>  -p icmp|tcp|udp|all  --icmp-type <t>  --dport <port>
           -m state --state NEW,ESTABLISHED  (or -m conntrack --ctstate ...)
  targets: ACCEPT  DROP  REJECT [--reject-with tcp-reset|icmp-port-unreachable]
```

Scriptable via the console: `cli <fw> iptables -A FORWARD -p icmp -j DROP`. The
inspector's add-rule form mirrors this, including a **connection-state** dropdown.

## Scope (what filters today)

Matching covers **src/dst IP (CIDR), protocol (`icmp`/`tcp`/`udp`/`all`), ICMP
type, TCP or UDP destination port** (`-p tcp --dport 80`, `-p udp --dport 53` — exercised by the
`nc`/`connect` TCP traffic generator), and **connection state** (`-m state` /
`-m conntrack`).

## Stateful filtering (connection tracking)

The firewall tracks connections (netfilter conntrack), so a rule can match a
frame's **connection state** — the canonical "allow the replies, block new
inbound" pattern:

```
iptables -P FORWARD DROP
iptables -A FORWARD -m state --state ESTABLISHED,RELATED -j ACCEPT   # return traffic
iptables -A FORWARD -s 10.0.0.5 -j ACCEPT                            # this host may initiate
```

`connectionState(device, ipv4)` classifies each frame: **`new`** (the first
packet of a flow — no matching conntrack entry) or **`established`** (the reply
of a flow we already let out, matched on the swapped 5-tuple, or a later packet
of such a flow). On an ACCEPT, `trackConnection` records the flow so its reply
matches. The key is `(proto, srcIp, dstIp, srcPort, dstPort)` — TCP carries the
ports, and so does UDP; ICMP keys on the address pair.
**`related` is assigned to ICMP errors** — a Time-Exceeded or
Destination-Unreachable (ICMP type 11 / 3) is sourced by an intermediate router,
so its own tuple reads `new`, but `connectionState` matches the **embedded quoted
datagram** (`icmp.original`, the packet that triggered it) against the tracked
flows and returns `related`. So the canonical `ESTABLISHED,RELATED` accept rule
lets those errors back in, and **traceroute past a default-drop firewall still
shows its hops** (review R20) rather than `* * *`. **`invalid` is still never
assigned** (a documented simplification). Conntrack only runs when a rule uses `-m state`
(`firewallUsesConntrack`), so a stateless ruleset has no per-frame overhead.
NAT composes correctly: the un-NAT happens before the FORWARD chain, so both
directions present consistent tuples to conntrack.

## REJECT (vs DROP)

A **DROP** is silent — the sender times out. A **REJECT** sends a response so
the sender learns the connection was refused: a **TCP RST** for a TCP segment
(so a scan reads the port as *closed* and a `connect` reports *refused*), or an
**ICMP destination-unreachable** otherwise (`createIcmpDestUnreachable`,
`frame.ts`). The response goes back out the ingress; on the transparent firewall
it stands in for the target (src = the intended destination), on a router it
comes from the ingress interface. `--reject-with` parses for fidelity; the
response type follows the protocol.

## Routers are firewalls too

netfilter is always present on a router (a Linux box routing packets), so the
**router terminal accepts the same `iptables` commands** (privileged mode) on
two chains, via the shared engine in `src/terminal/iptables.ts`:

- **INPUT** — traffic addressed to the router itself, evaluated before the
  self-IP handling (e.g. drop pings *to* the gateway while still routing).
- **FORWARD** — routed traffic, evaluated after the routing decision (like
  netfilter), before NAT translation.

An empty ruleset with ACCEPT policies is a pass-through — no enable toggle
needed (this deliberately differs from the switches' managed/unmanaged split:
unmanaged switches are a distinct device class; un-firewalled Linux routers
are not). The transparent firewall device remains FORWARD-only.

## How it fits

`processAtFirewall` is dispatched from the engine's per-device step (alongside
`processAtComputer/Switch/Router`). It uses `linkedPortsFor` for its legs and,
like a switch, **learns the source MAC** on the ingress leg and forwards a known
unicast to just the learnt leg, flooding only a broadcast or an unknown unicast
(a learnt leg that is no longer cabled falls back to flood). For the common
2-port firewall this is a filtering pass-through; with three or more legs it no
longer behaves like a hub leaking unicast and ARP replies to every port (review
R93). The learning table (`config.macTable`, dynamic/not serialised) self-corrects
as MACs move, so no explicit flush is needed on a cable change. The inspector's `renderFirewallControls` panel
(routers: INPUT + FORWARD; firewall: FORWARD) lists each rule (deletable), a
per-chain default-policy select, and an add-rule form — target / protocol /
**connection-state** / src / dst / dport — writing the same `config.rules` the
iptables CLI does. Powered-off firewalls drop everything.


## nftables — the second front door (issue #1)

nftables has replaced iptables on current Linux and is the cleaner syntax to
learn first. `terminal/nftables.ts` is a second parser + printer over the **same**
`config.rules`/`config.policy` model, so a rule written in either language yields
an identical `FirewallRule` and the two native views can never disagree.

- **One model, two parsers.** An `nft` match clause is translated to the
  equivalent iptables match flags and handed to the **same `parseFirewallRule`**
  the `iptables` shell uses (`nftClauseToFlags`), so every field check (`dport`
  needs `tcp`, port range, `--icmp-type` needs `icmp`, …) lives in one place. A
  ruleset written with `nft` reads back under `iptables-save` and vice versa —
  proven both ways in `tests/nftables.test.ts`.
- **Both shells always accept either language.** `runNftCommand` and
  `runIptablesCommand` both run on the firewall (FORWARD) and the router (INPUT +
  FORWARD, privileged/config mode). The toggle below is presentation only, not a
  gate — a learner pasting either syntax works.
- **The toggle** `config.ruleLang` (`"iptables"` default, or `"nftables"`) picks
  the dialect the device *presents* its ruleset in: the inspector's native view
  (`nft list ruleset` ⇄ `iptables-save`/`-L`) and rule rows, and the script
  export. Set it with the console `rulelang <device> iptables|nftables`, the
  inspector's **Rule language** select, or on import; it round-trips via
  `buildConfigPayload` + `normaliseDeviceConfig`.
- **Printer.** `ruleToNft(rule)` is the inverse of the parser (one FirewallRule
  as its nft statement); `showNftRuleset(device, chains)` prints the whole
  `table inet filter { chain … { type … policy …; <statements> } }` exactly as
  `nft list ruleset` would, and the script export replays through it.

First cut (matching the engine's reach): family `inet`, table `filter`, the
`forward`/`input` chains, matches on `ip saddr`/`ip daddr`, `ip protocol` /
`tcp dport` / `udp dport` / `icmp type`, `ct state`, the accept/drop/reject verdicts (with
`reject with …`), and per-chain `policy` (via `nft add chain … { policy … ; }`).
nft **handles** are modelled as 1-based rule positions (`delete rule … handle N`).
Sets, maps, named tables and other families come later.

```
nft list ruleset
nft add rule inet filter forward tcp dport 22 accept
nft add rule inet filter forward ct state established,related accept
nft insert rule inet filter forward index 1 ip saddr 10.0.0.5 accept
nft delete rule inet filter forward handle 2
nft add chain inet filter forward { policy drop ; }
nft flush ruleset
```

## `ruleToIptables` — the parser's inverse

`terminal/iptables.ts` also exports **`ruleToIptables(rule)`**, which renders one `FirewallRule` as an `iptables -A CHAIN … -j TARGET` line that `runIptablesCommand` re-parses to the same rule (`-p`, `-s`, `-d`, `--icmp-type`, `--dport`, `-m state --state A,B`, `--reject-with`). The script export replays a device's netfilter state through it, `iptables-save`-style — a DROP policy and its allow-list used to be dropped from the export entirely, so a replayed firewall came back as an empty ACCEPT. The formatter and the parser live in the same module so they stay in step; `tests/firewall.test.ts` round-trips every field through both.


## The CLI validates what it stores

`parseFirewallRule` refuses a `-s`/`-d` that is not an IPv4 address or CIDR (`host/network "…" not found`, as iptables says), a `--dport` outside 1–65535, and `--icmp-type` without `-p icmp`. Each used to be accepted with "Appended", listed by `-L`, persisted — and never able to match a packet. A `--icmp-type` **value** is canonicalised the same way (review R21): `8`, `echo-request` and `8/0` all store the one canonical name the matcher compares against (`canonicalIcmpType`/`icmpTypeName` in `utils.ts` are the shared source of truth), `any` is a wildcard that matches every ICMP type, and a type the model can never carry — anything but echo-request (8), echo-reply (0), time-exceeded (11) or destination-unreachable (3) — is refused (`unknown ICMP type "…"`) rather than stored as an inert `type-N` rule. Before this, `--icmp-type 8` (the tutorial's own rule) was accepted and saved yet dropped nothing, because the stored `"8"` never equalled the matcher's `"echo-request"`. The inspector's add-rule form already validated; the CLI the firewall scenarios are taught through did not. The two are now **one parser**: `appendFirewallRule(device, chain, flags, allowed)` is the body of `iptables -A`, and the form calls it with its fields written as flags — so a rule either front door accepts is stored identically, and one either refuses is refused by both with the same message (`tests/inspector.test.ts`).


## Reads do not write

`runIptablesCommand` no longer defaults every chain's policy into `config.policy` (and `rules` into `config.rules`) on every command: `iptables -L` used to persist `policy: { forward: "accept", … }` noise into the JSON payload. Mutating operations materialise only the fields they touch; `evaluateFirewall` already treats a missing policy as ACCEPT.
