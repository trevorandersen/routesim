# TCP — two ends that each know only their own half

A TCP connection is two records, one on each device, that agree only as far as
the segments between them have arrived. RouteSim models it that way: neither
end can see the other, so they can disagree, and the learner can watch it.

This is slices 4 and 5 of [Astra's transport design](../../reviews/astra_transport_design_20261219.md);
[transport.md](transport.md#status) has the state of all six.

| File | What it is |
|---|---|
| `src/transport/tcp.ts` | One end of one connection: a pure state machine |
| `src/transport/endpoint.ts` | The connections of one device, and which of them a segment is for |
| `src/services/tcp-apps.ts`, `src/services/http.ts` | The programs at each end, and HTTP as text in a stream |
| `src/handlers/tcp.ts` | The adapter: segments to frames, ARP, the log |
| `src/tcp-run.ts` | What one run keeps, and what came of it |
| `src/run-clock.ts` | The clock ([scheduler.md](scheduler.md)) |

The files in `transport/` and `services/` import neither `state` nor a clock, and
a connection has no way to reach its other end; `tests/architecture.test.ts` holds
them to it. **Never give a connection
anything it could not have learnt from a segment it received.**

## Using it

| Command | What it does |
|---|---|
| `connect <src> <dst> <port>` · `nc -z <host> <port>` | Opens a connection and leaves it open |
| `http <src> <host>` · `curl http://<host>` | One request, one response |
| `stream <src> <dst> <port> <text>` · `echo <text> \| nc <host> <port>` | Connects, sends the text, closes. Port 7 sends it back |
| `nc -l <port>` · `nc <host> <port>` | Opens a port in a terminal; connects to one, and types to it ([netcat.md](netcat.md)) |
| `sockets <host>` · `ss` (or `netstat`) | The ports a host has open, and its connections as **it** sees them |

`run connect`, `run http` and `run stream` do the same with no animation.

Options, at the end of a console line:

- **`mss <bytes>`** (`stream` only, 1–512) — how much one segment carries. `stream A B 7 HELLO mss 3` sends `HEL` and `LO`.
- **`lose <piece>[,<piece>…]`** — lose a segment on purpose, on the first link it crosses.

| Piece | Segment |
|---|---|
| `syn`, `syn-ack`, `ack` | The handshake. `ack` is a client's first segment with nothing in it: before a request there is none, because the acknowledgement goes with the data |
| `data`, `reply` | Data from the client; data from the server |
| `server-ack` | An acknowledgement from the server with no data in it |
| `fin`, `server-fin` | Each end's FIN |

`data` means the first; `data:2` the second; `data:all` every one, retransmissions
included. A piece the run never sent is reported, not passed over. Unlike a link's
`loss`, `lose` works in headless runs too, and always hits the same segment.

Clicking a packet shows **The two ends**: state, bytes sent and received, room in
the window, and what each is waiting for. It is drawn again at every step.

## Things to try

- **A half-open connection.** `connect A B 80`, pause, and step until B has sent
  its SYN-ACK and A has received it. A is ESTABLISHED, B is SYN-RECEIVED. `power B off`
  and go on: A still says ESTABLISHED, and `nc` reports success. Nobody told it.
- **A lost final ACK.** `run connect A B 80 lose ack` — B's SYN-ACK goes again
  after a second and A answers it again. With `ack:all`, B gives up and A never knows.
- **A gap.** `stream A B 7 HELLO mss 3 lose data` — B gets `LO` first, keeps it,
  goes on asking for byte 1, and gives the program all five bytes together.

## What is modelled

- The handshake, with 32-bit sequence numbers that wrap; initial ones are seeded.
- Data both ways, cumulative acknowledgement, reassembly of what arrives early.
- Flow control: the receiver's window, and probes while it is 0.
- Retransmission after 1 s, doubling, at most 3 times, then the end gives up.
- Closing each direction separately: FIN-WAIT, CLOSE-WAIT, CLOSING, LAST-ACK, TIME-WAIT.
- Reset: from a closed port (RST, ACK), from a REJECT rule, for a segment no
  connection takes. A reset is believed only at the exact sequence number expected.
- An ICMP Destination Unreachable ends an attempt to connect, not an open connection.
- One listener with many connections, told apart by both addresses and both ports.

Fixed values: segments of 512 bytes, buffers of 8192, at most 4 full segments
unacknowledged. A run sends at most 16384 bytes in 64 segments.

## What counts as success

- A connection is open when **both** ends hold it to be. The client's word is
  not enough, so a scenario's `tcp` goal is not met by a half-open connection.
  What `nc` prints is still what a real `nc` could know.
- `http` succeeds on the client's reading of the response.
- `stream` succeeds when the server's program has read every byte and, on port 7,
  the client has read them all back.

`SimResult.tcp` (`TcpOutcome`) holds both ends, when each side connected, what was
lost on purpose, and the transfer. `tcpProblems` puts a disagreement into words for
the diagnosis.

## What is simplified

- No congestion control, fast retransmit, selective acknowledgement, delayed
  acknowledgement, Nagle's algorithm, keepalive, window scaling or MSS option.
  The limit of 4 segments stands in for a congestion window.
- The timeout is fixed, not measured. On a path with a round trip over 1 s, the
  first segments are sent twice.
- A timer does not run while its segment waits for an ARP reply.
- Connections last as long as their run. TIME-WAIT is shown, not sat through.
- A device switched off loses its connections at the next thing that happens in
  the run. Switched off and on again between two steps, it keeps them.
- A port scan has no clock: its probes are never sent again.
- A connection from a host to itself opens at once, with nothing on the wire.
- Simultaneous open and urgent data are not modelled.

## Decisions worth knowing

- **HTTP is text in the stream.** No segment carries an HTTP object: `readMessage`
  reads the bytes when enough have arrived, so a request in three segments gets
  one response. `httpIn` is only what one segment shows, for the packet list and
  the sensor.
- **The note beside a segment is not on the wire.** `TcpPayload.note` says who
  sent it, for which connection, and which piece it is. It exists for the display,
  `lose`, and finding who refused; no connection reads it.
- **A held segment replaces its earlier copy** while an address is being looked up
  (`holdForArp`), so four tries at a missing host leave one packet waiting.
- **"Gives up" is a `sim-tcp` line, not a drop.** It is the consequence; the
  diagnosis is about the cause.

## Tests

`tests/tcp-connection.test.ts` runs two connections with no network: each loss,
40 shuffled orders, wrapping numbers, a shut window, closing, resets.
`tests/services.test.ts` covers the programs and HTTP. `tests/tcp-run.test.ts` is
the network: the half-open connection, each piece lost, NAT, and one order of
events whether animated at two speeds, stepped or headless.
