# A transport stack for RouteSim

**Proposed design by Astra · 19 December 2026, 17:04 AEST**

Implementation brief for Fable.

Give each IP endpoint a socket table. Let each end of a TCP connection know only what **it** has sent and received. Give UDP applications individually addressed datagrams. Let a learner pause a run and see why the two endpoints disagree.

Build this in RouteSim’s existing frame simulator. A TCP stream here is an ordered sequence of bytes carried by segments. The [roadmap’s Streams mode](../ROADMAP.md#L276) is a separate proposal for aggregate load and queueing. Neither requires the other. Everything here stays inside the offline HTML file. No real sockets or network requests.

**First deliverable.** Run a DNS lookup through PAT. Inspect the client socket, both sides of the router and the server socket. The port changes, the DNS transaction ID stays put, the answer returns to the right client, and the same facts appear in the inspector, packet filter, command result and scenario check. This is a small end-to-end test of the new boundary before TCP introduces timers.

**Reading path.** Start with the [delivery plan](#10-delivery-order-and-acceptance-gates). The design decisions are grouped under [device roles](#2-which-devices-participate), [ownership](#3-boundaries-and-dependencies), [socket API](#4-socket-and-wire-contracts), [services](#5-services-and-backwards-compatibility), [UDP](#6-udp-first), [TCP](#7-tcp-as-a-byte-stream), [virtual time](#8-one-clock-and-one-delivery-path) and [grading and controls](#9-evidence-grading-and-controls).

## 1. Why change it

I ran both experiments against the real modules at `c00aa76` and again at `2a72da2` on `origin/main`, which includes the named-target fix `53ceb45`. Both gave the same results. These experiments are starting fixtures.

* **TCP.** On a direct link with warm ARP, `connect A B 80`, `pause`, `step`, `step` leaves the final ACK in flight. Power off B and step once. The log records a dropped ACK while `tcpSuccess` remains true. [The client sets the flag on SYN-ACK](../src/handlers/host.ts#L170). At that moment the client can legitimately believe it is connected. The server has yet to accept the connection. Teach both facts.
* **UDP.** In the [DNS through NAT fixture](../tests/dns.test.ts#L516) with seed 42, the DNS ID across the four legs was `41027 → 20000 → 20000 → 41027`. [PAT](../src/handlers/nat.ts) currently uses that application ID as a port. [Connection tracking](../src/handlers/firewall.ts#L93) uses zeroes for UDP ports. [Packet inspection](../src/snort.ts#L196) assumes both DNS ports are 53. All three should read the same header.
* **Application boundaries.** [TCP, HTTP and DNS](../src/handlers/host.ts#L146) currently share a handler. Local connections repeat part of it in `answerOwnAddress`. The initial [TCP builder](../src/simulation.ts#L291) picks a seeded ephemeral port, while the post-DNS path derives one from the simulation step. A new application should never need to implement any of these decisions.
* **Evidence.** Preserve `SimResult.responderId` and the named-target tests introduced in `53ceb45`. Its run-wide `answeredBy` scratch value assumes one outstanding answer. Concurrent sockets require attribution on each accepted response. Coordinate with the [release review](astra_release_review_20261219.md) work on V1, V3 and V4. Reuse its public results and tests as they land.

## 2. Which devices participate

Add a transport capability in [the device registry](../src/device-registry.ts). Determine the role there and resolve the active local addresses from the live device. A CLI, a hostname, a physical port and an IP endpoint are independent capabilities.

| Role | Devices | Behaviour |
|---|---|---|
| Host | Every `isHost` type, including PCs, laptops, servers and the existing specialised hosts | One IPv4 stack per device. Active and passive TCP, UDP bindings, local delivery, client applications. Each member of a workstation group owns its own stack. |
| Host with services | Server, including the web-server preset | Same host stack. HTTP, DNS and DHCP register through the same service API as lab applications. A server can also be its own client. |
| Router | Router with live L3 interfaces | One stack across local addresses. Bind by local IP and, where required, stable interface identity including VLAN. Receive local unicast after translation and INPUT policy. Keep interface-scoped DHCP and RIP. Transit packets never create endpoint sockets on the router. |
| Forwarder or observer | Switch, AP, hub, transparent firewall, IDS sensor | No general IP endpoint in today's model. Forwarding, inspection and firewall connection tracking remain independent. If management IPs arrive, give that interface its own explicit local delivery path. |
| Special or visual | Internet cloud, collapsed LAN, workstation group | Preserve the cloud’s synthetic replies as labelled model behaviour. Containers have no transport state. Continue using the physical graph. |

Keep the existing adjacent RADIUS abstraction in [access.ts](../src/handlers/access.ts#L88) until switches have an addressed management interface and a route to the server. Do not claim those exchanges occupy live UDP sockets yet. OSPF remains IP protocol 89. ARP, STP, WiFi association and EAPOL stay outside transport.

## 3. Boundaries and dependencies

~~~mermaid
flowchart TD
  UI["Console, shells, inspector, scenarios"] --> Plan["Validated application intent"]
  Plan --> Engine["Engine and virtual event queue"]
  Engine --> Apps["Application actions and callbacks"]
  Apps --> Core["Socket table and TCP / UDP state machines"]
  Core -->|send IP payload| IP["Local IP output, route, ARP"]
  IP -->|local delivery| Input["Local IP input"]
  IP -->|wire| Wire["Existing link and forwarding path"]
  Wire -->|addressed to this device| Input
  Input --> Core
  Core -->|accepted, readable, EOF, error| Apps
  Core --> Facts["Per-flow observations"]
  Wire --> Facts
  Facts --> View["Results, grading, capture and explanation"]
~~~

Arrows describe actions. Implement callbacks as queued data so the dependency graph stays acyclic. The engine drives the queue. Handlers continue to return effects without importing the engine.

| Proposed owner | Responsibility | Keep out |
|---|---|---|
| `src/transport/wire.ts` | Header types, constructors, port and tuple extraction, ICMP quotation and relative sequence display helpers | Application policy, topology, global state |
| `src/transport/bindings.ts` | Derive effective listeners, bind conflicts, ephemeral allocation, inbound lookup | Packet transmission and GUI |
| `src/transport/tcp.ts` and `udp.ts` | Endpoint transitions, queues, timer requests and application notifications | Device lookup, DOM, commands, wall time, grading |
| `src/services/` | DNS, DHCP, HTTP and lab application state. Move one service at a time. | ARP, segment creation, retransmission |
| `src/handlers/local-ip.ts` | Adapter from admitted IP packets to sockets and from transport output to existing routing, ARP and link processing | Protocol state machines |
| `src/engine.ts` plus a small event queue module | Run ownership, virtual time, deterministic dispatch, cancellation, loss policy, completion | Decisions about TCP acceptance or application success |
| `src/transport/results.ts` | Reduce observations for a particular operation into typed outcomes | Scenario-specific pass rules or presentation strings |

Keep the core independent of `state.ts`, `devices.ts`, `engine.ts`, handlers, shells and UI. Pass it the addressed endpoint, time and any needed values. The engine adapter can use existing globals during migration. Extend [architecture tests](../tests/architecture.test.ts) to enforce this boundary. No second simulation loop.

### The three lifetimes

| Lifetime | Contents | Ownership |
|---|---|---|
| Network configuration | Addresses, existing service flags, TCP policy, explicit lab service declarations | Existing config, script export, Undo, saved files, autosave, share links |
| Live experiment | Per-device socket tables, TCP control blocks, byte buffers, UDP inboxes, requests, timer handles, operation IDs | One active engine run. Created after admission. Never included in `DeviceConfig`, `networkSnapshot()`, save files or topology scripts. |
| Recorded observation | Endpoint names at the time, transitions, relative sequence numbers, delivery counts, outcomes and forwarding facts | Immutable summaries with the existing run/capture lifetime. Retain after close for inspection. Never revive sockets on replay. |

Use an engine-owned `RunContext` with `Map<DeviceId, EndpointState>` created lazily. Keep private buffers out of the live object exposed by [`routesim.snapshot()`](../src/app.ts#L62). Expose a read-only projection. Clear it on exceptions as well as normal completion.

One top-level run may contain several simultaneous connections and many writes. Preserve [the single-run contract](../docs/scripting.md#L256). A normal `run connect` is a bounded experiment. On successful handshake, snapshot the two endpoints and end the observation there. Say “observation ended after handshake”. Releasing simulation memory generates no FIN or RST. A transfer experiment explicitly closes and shows the exchange. A configured service is available again in the next run.

For interactive lessons, add a **lab session** after the bounded experiments work. This is one longer-lived run with an input queue. A learner can open, write twice, read, half-close and finish without restarting the network. While waiting for input show `waiting for application` and freeze virtual time until Step, an explicit advance or another application action. Apply normal Stop and preemption semantics. Never let sockets survive accidentally across unrelated commands. Scenario checks run in their own disposable context under the existing run ownership rules.

## 4. Socket and wire contracts

Use a small typed interface. These are proposed shapes, with field names illustrative.

~~~ts
type Protocol = "tcp" | "udp"
type Address = { ip: string, port: number }
type Association = { protocol: Protocol, local: Address, remote: Address }
type Binding = {
  protocol: Protocol, ip: string | "*", port: number,
  interfaceId?: string, owner: string
}
type UdpBody =
  | DnsPayload | DhcpPayload | RipPayload
  | { type: "bytes", bytes: Uint8Array }
type UdpDatagram = {
  type: "udp", srcPort: number, dstPort: number, body: UdpBody
}
type TcpSegment = {
  type: "tcp", srcPort: number, dstPort: number,
  seq: number, ack?: number, window: number,
  syn: boolean, fin: boolean, rst: boolean, bytes: Uint8Array
}
~~~

`ack !== undefined` represents the ACK bit, including when its value is zero. Use one authoritative representation. Restrict IPv4 protocol 6 to TCP and 17 to UDP through discriminated types or validated constructors. Replace the direct DNS, DHCP and RIP alternatives in [`Ipv4Payload`](../src/types.ts#L769) as each moves. Provide `transportTuple(ip)` and `applicationOf(ip)` for the transition. Remove compatibility branches once producers and readers migrate. Keep decoded application data as display metadata only for TCP. UDP may retain typed application bodies because each message fits one datagram in this model. Report byte lengths only when an encoding defines them.

**Lookup and ownership**

1. Select the receiving physical device, validate power, NIC, VLAN, destination IP and local input policy. Resolve translated traffic using the tuple **as seen here**. The same connection can have a different tuple beyond a router.
2. Within that device, check an exact existing TCP association first. Only an opening SYN can create a child of a matching listener. The listener remains available to other clients. An accepted child uses the actual local address, even for a wildcard listener. Give each socket a stable ID and generation.
3. For UDP, match the local binding and any connected peer constraint. A UDP “connect” sets the default peer and receive filter. It sends no handshake. Keep separate queues for separate sockets.
4. Validate ordinary configured ports as integers 1–65535. An internal request for port 0 asks the allocator for a port. TCP and UDP may use the same number. Reject overlapping explicit wildcard and specific binds for one protocol in the first version. Distinct local IPs may reuse a port. Give interface-scoped system services explicit scopes. No implicit reuse options.
5. Allocate source ports once per socket from the existing seeded range 30000–49999. Pick a seeded starting point and scan deterministically, skipping effective explicit listeners, active bindings and reserved TCP tuples. Return a local allocation error on exhaustion. The legacy accept-any fallback reserves no ports. For self-connect skip the target port. Use the same allocator after real DNS and for literal targets.

**Application calls** are `listen`, `connect`, `accept`, `write`, `read`, `shutdownWrite`, `close`, `abort`, `bindUdp`, `sendTo` and `recvFrom`. Identify handles by run, device, socket and generation. Return typed outcomes such as accepted byte count, would-block, address-in-use or no-route. Notifications include connected, accepted child, readable, writable, EOF, datagram and error. Queue notifications once per change. A TCP write may accept only a prefix. A UDP send accepts a whole message or fails.

Every transition produces zero or more effects, such as `sendIp`, `setTimer`, `cancelTimer`, `notifyApp` and `observe`. For performance the reducer may mutate only the supplied private endpoint state. Tests should be able to drive it with a list of inputs, without booting the application. No recursive delivery between peers. Local traffic uses the same transitions through a queued IP loopback event, with zero Ethernet frames, zero ARP and zero wire steps. Preserve local DNS and genuine self-connect.

## 5. Services and backwards compatibility

Build one query, `effectiveBindings(device)`, for the stack, inspector, shell and operational grading. Return the service, protocol, address scope, port and reason for any inactive setting. Keep configuration checks distinct from operational checks. A powered-off server can have HTTP configured with no running listener.

| Input | Effective behaviour |
|---|---|
| Existing `openPorts` absent or `ports H none` | Preserve the teaching default of accepting an opening SYN on any otherwise unused TCP port. Show one “permissive TCP fallback” row. Never allocate 65,535 listeners. |
| `ports H closed` or `[]` | No incoming TCP listeners. Outbound clients can still receive replies. UDP is independent. |
| `ports H 80,443` | Only those TCP ports can accept. A port without an application uses a passive sink that accepts and consumes bytes without inventing an HTTP response. |
| `web H on` | Register HTTP on TCP/80 where policy permits. A closed or excluding list leaves the service visibly blocked. Preserve the existing distinction between successful connect and failed GET. |
| Server dnsmasq | Bind UDP/53 while running. Bind UDP/67 only with a usable pool and server address. Stopping it removes those bindings. Preserve the specific “dnsmasq is not running” reason. |
| DHCP client and router services | Temporary UDP/68 during acquisition, router UDP/67 per eligible ingress interface, RIP UDP/520 on participating routed interfaces. Preserve current role and protocol rules. |
| Explicit lab application | One declaration per protocol and port. `echo` returns the bytes, `sink` consumes them. Services on TCP still respect `ports`. Reject duplicate names for the same socket and conflicts with built-in services, including changes in the reverse order. |

Keep `listening` and `openPorts` in [scenario configuration checks](../docs/scenarios.md) compatible. For new explicit lab services add an optional sorted `labServices` array to host configuration. Validate it in one shared mutation and import path, including reserved system ports. Reserve TCP/80 on servers for HTTP, UDP/53 and UDP/67 on servers, and UDP/68 on DHCP clients. A generic TCP fallback never conflicts with a specific service. Keep UDP closed by default apart from system services. A future strict TCP default would need an explicit migration of bundled exercises and old saves.

Implement normalization, independent copies on save, JSON, named saves, autosave, share links, exported scripts, inspector and shell through the same policy. A refused or repeated edit preserves Redo. Reject invalid declarations with a specific explanation. Update [round-trip tests](../tests/roundtrip.test.ts). Keep all existing lab files usable.

## 6. UDP first

Follow [RFC 768](https://www.rfc-editor.org/rfc/rfc768.html) for the datagram boundary and [RFC 1122](https://datatracker.ietf.org/doc/html/rfc1122#section-4.1) for host delivery and errors.

* A single `sendTo` emits one datagram. A single `recvFrom` consumes at most one, with source address and port. A zero-length message is valid. Expose truncation and discard the unread suffix if the caller supplies too small a buffer. Preserve arrival order, duplicates and missing messages as experienced. No transport acknowledgements, reassembly of separate messages or automatic retries.
* A full receive queue drops that datagram and records the overflow. An eligible unicast to an unbound port produces ICMP Destination Unreachable, type 3 code 3. Suppress errors for broadcast, multicast, invalid sources and responses to ICMP errors. Extend [`IcmpPayload` and `IcmpOriginal`](../src/types.ts#L630) with code and quoted transport ports. Match an error only to the relevant local flow. If multiple messages share an indistinguishable tuple, report a socket-level error without guessing the message.
* Keep **sent**, **delivered to socket**, **consumed by application**, **reply received** and **ICMP error received** separate. The sender cannot know about a silent drop. A one-way send command reports local acceptance. The simulator can additionally show observed remote delivery. A request/reply experiment waits for the correct response or an application deadline.
* DNS uses an ephemeral port to UDP/53. Reply from 53 to that port. Match the resolver address, ports, question and transaction ID before continuing the pending operation. Keep NXDOMAIN distinct from timeout and port unreachable. Preserve Instant DNS as an explicit shortcut. See [RFC 1035 §4.2](https://www.rfc-editor.org/rfc/rfc1035#section-4.2) and [RFC 5452 §9.1](https://www.rfc-editor.org/rfc/rfc5452#section-9.1).
* DHCP uses 68 → 67 and 67 → 68. Allow an unaddressed client and interface-scoped broadcasts. Match the transaction, client identity, expected phase and selected server. One client’s offer must never satisfy another. Preserve first-offer selection, gateway/DNS options and existing lease allocation. RIP uses 520 → 520 for the existing router exchanges. Keep TTL, multicast membership, VLAN scope and routing rounds. See [RFC 2131 §4.1](https://www.rfc-editor.org/rfc/rfc2131#section-4.1) and [RFC 2453 §3.6](https://www.rfc-editor.org/rfc/rfc2453#section-3.6).

### Migration through the forwarding path

Introduce shared read-only decoders first. Migrate each packet family’s writers and readers together. DNS is the first switch-over. Search for direct `payload.type` tests, including silencing, colours, packet columns, callouts, explanations, diagnosis, terminal output, inspector, capture comparison, filtering, passive inspection and fixture builders. Run the [DNS](../tests/dns.test.ts), [packet filter](../tests/packet-filter.test.ts) and [stateful firewall](../tests/firewall-stateful.test.ts) suites after each family changes.

**First test to change.** In [the existing PAT case](../tests/dns.test.ts#L536), enable the headless trace, use seed 42 and inspect the four DNS packets in order. Let `p` be the allocated client port, `q` the outside port and `d` the transaction ID. Assert the following as well as the current resolved address. Read the actual ports from the packets. A test that merely finds a UDP entry in the table passes today.

| Leg | UDP ports | DNS ID |
|---|---|---|
| PC1 → R1 | p → 53 | d |
| R1 → SRV | q → 53 | d |
| SRV → R1 | 53 → q | d |
| R1 → PC1 | 53 → p | d |

The mapping must record `insidePort = p`, `outsidePort = q` and `destPort = 53`. This fixture uses disjoint allocator ranges. Also test independent selection of the port and ID by holding the ID fixed while changing the port. Do not impose an artificial rule that their numeric values must differ.

* **PAT.** Use protocol, inside IP/port, outside interface address and remote IP/port in the mapping. Reverse-match the outside IP/port and remote endpoint. Rewrite only addresses and transport ports. Preserve the DNS ID, DHCP transaction and TCP sequence space. Translate quoted headers for matching ICMP errors. Keep ICMP Echo’s existing identifier treatment independent. See [RFC 3022 §4](https://www.rfc-editor.org/rfc/rfc3022#section-4.0).
* **Existing state.** [RouteSim saves NAT translations](../src/config.ts#L112). Keep that contract for valid mappings. Old UDP entries lacking `destPort` encode DNS IDs. Discard just these incompatible dynamic entries on load, with a migration note. New UDP entries must carry a valid remote port. Do not infer a socket from a saved translation. Preserve static forwards and the existing TCP/ICMP migration rules. Bound translated port allocation and report exhaustion. Keep TCP DNAT working in both directions. UDP static forwarding can follow separately.
* **Firewall and router.** [Connection tracking](../src/handlers/firewall.ts#L86) reads both ports on both directions for TCP and UDP. Preserve the firewall's own notion of an established flow. It cannot certify endpoint acceptance. Update UDP port rule parsing, validation, display and export together with evaluation. Preserve the current router ordering of reverse PAT / DNAT before the local-versus-forward choice. Keep transit policy, TTL and ARP in the forwarding path. A router-local TCP refusal generates a valid reset. A router-local unbound UDP port follows the same ICMP rule as a host.
* **For every translation**, emit a structured observation with router ID, direction, before and after tuples and a correlation to the packet. Emit only when translation actually happened. Count a reused mapping used in this flow. Ignore an unused table row. This supplies the evidence for V3.

## 7. TCP as a byte stream

Use [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293.html) as the state-machine reference. Implement a documented teaching subset. The first complete teaching stack supports active/passive open, bidirectional ordered bytes, loss recovery, flow control, orderly close and reset. Reserve simultaneous open, TCP options and negotiated MSS, SACK, adaptive RTT estimation, ECN, full congestion control, checksums and IP fragmentation for later. Do not present measured throughput as realistic. [RFC 5681](https://www.rfc-editor.org/rfc/rfc5681.html) describes the congestion behaviours outside this first scope.

### State each end owns

Maintain a separate control block per connection **at each device**. Include the association, socket generation, state, original local and peer sequence numbers, `sndUna` (oldest unacknowledged byte), `sndNxt`, `rcvNxt`, peer window, bounded send and receive queues, out-of-order ranges, FIN positions and retry state. A listener owns a bounded backlog of children. It never changes into the first connection it accepts.

| Input | Local transition and output |
|---|---|
| Active open | Bind, choose seeded initial sequence `x`, send SYN, enter SYN-SENT. |
| SYN at a listener | Create a child in SYN-RECEIVED. Reply with SYN-ACK using `y` and ACK `x+1`. A duplicate SYN reuses that child and sequence. A closed port returns the matching reset. |
| Matching SYN-ACK at client | Validate the tuple and acknowledgement. Enter ESTABLISHED, report client-connected and send ACK `y+1`. A repeated SYN-ACK elicits another ACK without invoking the application twice. |
| Valid ACK at server | Move the child to ESTABLISHED and notify accept once. A valid ACK carrying the first data can complete the open and deliver bytes. An unrelated ACK creates nothing. |
| Data | Accept only in-window bytes. Trim already received ranges, queue gaps, release the contiguous prefix once and send a cumulative ACK. Pure ACKs never trigger an ACK loop. |
| Local write shutdown | Flush queued bytes, then send FIN. Enter FIN-WAIT-1 or LAST-ACK as appropriate. The other direction remains usable. |
| Peer FIN | Sequence it with the data. After all prior bytes, acknowledge it and report EOF after buffered bytes drain. Support CLOSE-WAIT, FIN-WAIT-2, CLOSING and TIME-WAIT, including crossed closes. |
| Reset, timeout or cancellation | Validate resets against the current association and state. Distinguish refusal during open, reset after open, retry exhaustion and user cancellation. Cancel outstanding timers and release the right child. Never reply to a reset with a reset. |

**Byte rules.** Use unsigned 32-bit sequence arithmetic with wrap-aware comparison and bounded distances below half the sequence space. SYN and FIN each consume one sequence number. ACK alone consumes none. Count encoded octets, including multibyte UTF-8. Never assume a write, segment or read equals one message. Retain unacknowledged bytes, advance only on a valid cumulative ACK and retransmit with the original sequence range and a fresh frame lineage. Keep the advertised receive window tied to free buffer space including out-of-order data. A read can reopen the window. Schedule a bounded persist probe if a window update is lost.

**Initial teaching defaults.** Use 512-byte data segments, 8 KiB send and receive buffers per direction, a maximum of four outstanding data segments further constrained by the peer window, and immediate cumulative ACKs. This fixed limit is a simulation simplification. Allow tests to lower segment sizes to demonstrate splitting. A transfer larger than a buffer must progress through partial writes, reads and writable notifications. Time out a stalled application separately.

**Application example.** Encode the existing HTTP GET and minimal response into bytes with a header terminator and byte-counted Content-Length. Use an incremental parser for RouteSim’s own [HTTP/1.1 subset](https://www.rfc-editor.org/rfc/rfc9112#section-2). Handle headers split between segments, multiple reads and a partial body. Acknowledge TCP data independently of HTTP parsing. Return a status only when the corresponding response is complete. Preserve the existing title, host, path, no-service and closed-port behaviour. A packet view can mark a fragment as HTTP data and annotate the frame that completed parsing. Never feed a synthetic `tcp.http` flag back into the server as proof of a request.

### A trace Fable can turn into a unit test

Use relative sequence numbers starting at 0. Force MSS 3, send the five bytes `HELLO` and drop the first data segment once.

| Event | Client | Server |
|---|---|---|
| SYN 0, SYN-ACK 0/1, ACK 1 | Established, next data starts at 1 | Established after ACK, expects 1 |
| Bytes [1,4) lost, [4,6) arrive | Retains all five bytes | Buffers `LO`, ACK 1, application reads nothing |
| Timer resends [1,4) | Same sequence, new frame | Releases `HELLO` once, ACK 6 |
| Delayed duplicate [1,4) | No second write | No second delivery, ACK 6 |
| Client FIN 6 | No further writes | ACK 7, EOF after read, may still reply |

Run the same payload as **two UDP messages** `HEL` and `LO` with the first lost. The application receives one datagram `LO`. No automatic retry. This paired demonstration is the best first learner-facing lesson.

## 8. One clock and one delivery path

The current [engine](../src/engine.ts#L956) finishes on empty frame queues and [Step](../src/engine.ts#L459) completes all in-flight transits. That will skip deadlines and incorrectly deliver later frames ahead of timers. Make the event queue authoritative for transport runs. Keep the legacy protocol rounds working during migration.

1. **Admission.** Builders validate and return an intent. Allocate live sockets, RNG state and timers only after `beginRun` accepts the run. A DNS continuation resumes its original operation. A refused second run changes nothing. Preserve the seeded PRNG and the separate link-loss stream.
2. **Order.** Use a min-queue ordered by integer virtual time, event priority and insertion serial. At equal time, process frame arrivals and the local actions they cause before timer expiry. Include local delivery, application actions, retransmission, persist, ARP deadline, application deadline and time-wait expiry. Stale events carry a run ID, socket generation and per-timer revision and are discarded. Bound same-time actions.
3. **Output.** Route every transmission, including the first frame, acknowledgements, retransmissions and locally generated errors, through the appropriate IP path. Reuse `hostRoute`, router lookup, existing NIC admission, ARP and VLAN handling. Coalesce ARP requests per device, egress interface/VLAN and next hop. Bound the pending queue and give it an expiry. Arm transport retransmission when the IP layer hands the packet to the link, including a subsequent simulated drop. A never-resolved ARP needs its own diagnosis and must not multiply queued retransmissions.
4. **Time.** Use configured one-way link latency in virtual milliseconds, default 10 ms. Zero-wire local actions consume no link time. The renderer interpolates progress between departure and arrival. Speed changes only the mapping to screen time. Silent frames can skip visible animation without altering ordering. Pause freezes deadlines. Step processes the next visible event and its immediate internal consequences. A timer-only wait can jump directly to expiry with an explanation. Headless drain runs the same queue iteratively without drawing or sleeping.
5. **Loss.** Keep [the documented headless policy](../ROADMAP.md#L386) of ignoring random link loss for standard checks. Add a deterministic test/lesson loss schedule keyed by direction, logical segment or message, and attempt number. Apply it through the existing link admission path in both modes. Document the active policy in the result. Compare modes only with identical impairment inputs.
6. **Recovery.** Start with one retransmission timer per sending half for its oldest unacknowledged range. Start at 1 s, double on expiry and permit three retransmissions. Restart on ACK progress, cancel when nothing remains outstanding. Duplicate ACKs do not postpone the deadline. Cover SYN, SYN-ACK, data and FIN. The first version borrows backoff from [RFC 6298](https://www.rfc-editor.org/rfc/rfc6298.html) and uses a fixed initial interval and teaching retry limit. Derive adaptive timing later. Make the application deadline longer than the intended recovery budget. Retain TIME-WAIT through a configurable simulated 2×MSL when the experiment continues.
7. **Completion.** The run ends when its requested observations are settled and required work has drained or a defined deadline is reached. A passive listener, cancelled timer or dormant TIME-WAIT record alone cannot keep a bounded run open. Recheck every empty-queue branch, including first-leg loss, `settleStep`, animation callbacks and `drainHeadless`. Keep historical `stepIndex` separate from virtual time. Count wire work separately from local actions. Preserve real loop detection. Hitting an experiment work limit reports resource exhaustion, never a fictitious broadcast storm.
8. **Teardown.** On Stop, preemption, thrown drain, clear, import, restore, Undo or Redo, dispose the owning runtime exactly once. On power loss, address removal or device deletion invalidate affected sockets and queued local work. A peer detects silence through its own timers. A link outage can recover before timeout. A move or rename leaves connections intact. Removing a listener stops new accepts. Existing children may finish. Reconcile bindings after committed edits before the next event. Preserve the engine’s Undo boundary including the [V4 reversal case](astra_release_review_20261219.md). Timers and byte counters never take Undo steps.

Suggested initial resource guards are 64 live sockets per device, 16 pending children per listener, 32 queued UDP messages per socket, 1,472 bytes per generic UDP message for a 1,500-byte IPv4 lab MTU, and a bounded global event and buffer budget. Start with 100,000 event dispatches and 8 MiB of live transport data per experiment. Reject excess explicitly and benchmark these limits. Keep capture retention capped independently. Avoid retaining entire streams or mutable socket references in packet history.

## 9. Evidence, grading and controls

Assign a stable operation ID to each request. Keep a separate observation ID for each flow, including a preceding DNS lookup, and a fresh identity per transmission attempt. Carry observation metadata beside the packet across forwarding copies, ARP queues, translation, explicit reply construction and local delivery. A receiving endpoint uses wire fields and its local state to accept a packet. Only then may the observer associate the response with an operation. A simulator ID must never make a packet acceptable.

| Question | Evidence to retain |
|---|---|
| Did the TCP handshake complete? | Client entered ESTABLISHED and the matching server child entered ESTABLISHED for the same attempt. Keep both timestamps and the actual accepting device ID. A recovered final ACK counts. |
| Did an application respond? | HTTP parser completed the matching response, or a matching UDP reply reached the originating socket. Record the actual responding device and application outcome. |
| Who received a datagram? | Receiving socket owner and message delivery event. Count repeated deliveries separately. Keep sender knowledge separate from the simulator's view. |
| Was PAT used on this connection? | Translation and matching return restoration at the required router on the evaluated flow. A preceding DNS exchange cannot satisfy a TCP goal. |

Expose a compact `FlowResult` with milestone times, selected local and remote tuples, responder ID, application result, byte/message counts, retries, translation evidence and a typed termination reason. Detailed transition timelines are optional for traced runs. Results must work when `trace` is absent. Keep existing `SimResult` fields derived from the selected operation for consumers. Replace writes to global `tcpSuccess` and `tcpRefused` with this projection.

* `connect` and scenario `tcp` currently promise a completed handshake. Require both ends. If only the client connected, explain which step is missing. A firewall-generated refusal and an endpoint refusal can both set `refused`, with separate origins. Preserve requested HTTP status grading. A closed listener, failed route, no HTTP service and application timeout are distinct.
* Named-device checks use the actual accepting or responding ID. An address or DNS target keeps its own semantics. Keep `blockedBy` comparisons isolated, each with a fresh transport runtime and the same starting network and seed. Missing devices, cancellations and resource limits cannot earn negative-goal credit.
* Add explicit `udp-delivered`, `udp-reply` and `tcp-transfer` goals. Specify sender, intended receiver, port and expected message or byte count as appropriate. Grade delivered content in tests. An enqueue alone cannot satisfy any of them.

**Proposed console surface.** Use the existing convention of an animated verb and a headless `run` form. Keep `connect`, `nc`, `http`, `curl`, `resolve` and `ports` working.

~~~text
service B tcp 9000 echo
service B udp 9000 echo
sockets B
run stream A B 9000 "HELLO"
run udp A B 9000 "HELLO" expect-reply
service B udp 9000 off
~~~

`service` edits saved declarations. `sockets` is read-only. `stream` sends a finite byte sequence then half-closes, with the echo service draining and returning it before closure. Report whether all bytes reached the receiver and separately whether the echo matched. `udp` without `expect-reply` reports a local send and any observed delivery. Expose equivalent actions in host terminals and the inspector. Support a read-only `ss` summary in host shells. Extend help, completion, script replay and the level-appropriate learner guide.

Show **Listening**, **Live sockets** and **Last run** separately. Display endpoint addresses, protocol, owning application, local state, buffered bytes or queued messages, next timer and retransmissions. Selecting a connection shows both endpoints side by side and highlights related packets across translations. Add UDP port filters alongside TCP, relative sequence/ACK, payload length and advertised window. Connect `why` to the original send, loss, timer expiry and retry. Escape all labels and payload previews, cap them, and preserve names from the time of capture.

## 10. Delivery order and acceptance gates

| Slice | Deliver together | Demonstration before moving on |
|---|---|---|
| 0 · Baseline | Record the two probes above, current script results and p99 budgets. Pin the V1/V3 public contracts as available. Add architecture guards. | Characterise today’s observations. Add changed expectations with their fixes. |
| 1 · UDP vertical slice | Shared tuple readers, ephemeral allocator, run-owned bindings, UDP envelope, DNS service and continuation, PAT, ICMP quotation, firewall, packet views and filters. | DNS through PAT preserves one ID on every hop. Two clients with the same ID reach the right sockets. An unrelated reply cannot complete a query. |
| 2 · Datagram services | DHCP, RIP, unicast sink/echo, service editing, UDP command, inspector and goals. Remove old top-level UDP application paths. | Two UDP sends remain two messages. A stopped service, closed port, network drop and healthy silent sink have distinct observations. No regressions in boot or routing rounds. |
| 3 · Scheduling | Virtual queue, common drain, cancellation, delivery correlation and deterministic loss fixture. | With identical impairments, animation at two speeds, manual Step and headless produce the same event order and virtual deadlines. Stop during an empty-wire wait leaves no work. |
| 4 · Stateful TCP | Control blocks, SYN and reset handling, handshake recovery, local delivery and per-endpoint results. Move HTTP opening to the new association. Until slice 5, pass existing typed HTTP messages only to an accepted child via a temporary adapter. | Repeat the power-off probe. One lost final ACK recovers on duplicate SYN-ACK. Permanent loss leaves the server unconfirmed. Two clients share one listener and cannot complete each other’s opens. |
| 5 · Streams | Segmentation, windows, reassembly, retransmission, shutdown, HTTP byte codec, lab echo and transfer goals. Retire legacy TCP delivery branches. | The paired HELLO lesson passes. A transfer exceeding the window survives delayed reads. Close independently in each direction. A split HTTP request produces one response through DNAT. |
| 6 · Interactive lab | Long-lived run with explicit socket actions, timing controls and socket history. | Two writes and a half-close on one connection, a concurrent datagram, and a second independent connection. Stop, Undo, scenario check and reload cannot leak any live state. |

Each slice includes its learner-facing explanation, tests and relevant docs. Keep the generated HTML reproducible. Run [the candidate gate](../gate.sh) and browser smoke tests on the built file. Preserve existing solution and counterexample replays, import/export, self-hosted DNS, seeded comparisons, IPv4 routing, router-on-a-stick, NAT, boot and paused-run Undo. Add [p99 benchmarks](../docs/benchmarking.md) for lookup, a cold/warm handshake, DNS through PAT, a multi-segment transfer and many idle listeners. Check memory returns to baseline after repeated cancellations.

**Regression tests worth writing first**

* Interleave two connections to the same service. Reorder response arrivals. Test identical port numbers on different protocols, identical private addresses in disconnected LANs, multiple VLANs, source-port exhaustion and timer generation reuse.
* Lose SYN, SYN-ACK, final ACK, first data, data ACK and FIN independently. Duplicate or reorder data and cross the sequence-number wrap. Check exact bytes at both applications and every intermediate state, including the absence of duplicate callbacks.
* Split a multibyte character across segments. Vary write sizes, segment sizes and read sizes independently. The final byte stream must stay identical. Run the same partitions through UDP and require the original datagram boundaries.
* Exercise `A → A`, `A → B` where B is off and shares A’s address, a third responder, DNS then HTTP, a translated error, and a router receiving traffic to its own address. Check outcomes with capture disabled.
* Save while paused. Restore without live buffers. Change a gateway away and back while paused and complete a run that changes persistent state. Assert each Undo and Redo individually. Compare snapshots around a check and around a warm run whose only changes were ephemeral.

**Definition of done.** A learner can pause between the second and third handshake packets, see two different endpoint states, explain why TCP recovered a missing byte range and UDP did not, and trace which application actually received the data. Those observations must agree across the engine, CLI, capture, inspector and grader.
