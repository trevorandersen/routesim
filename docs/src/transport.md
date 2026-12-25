# Transport — UDP datagrams and the ports every reader shares

`src/transport/wire.ts` reads the transport header of an IPv4 packet. Everything
that needs a port asks it, so NAT, connection tracking, the firewall, the
sensor, the packet filter and the inspector cannot disagree about one.

This is the first slice of [Astra's transport design](../../reviews/astra_transport_design_20261219.md).
What is built, and what is not, is in [Status](#status).

## A UDP message is a datagram

```ts
UdpDatagram = { type: "udp", srcPort, dstPort, body: DnsPayload | DhcpPayload | RipPayload | BytesPayload }
```

| Service | Client → server | Server → client |
|---|---|---|
| DNS | *ephemeral* → 53 | 53 → *ephemeral* |
| DHCP | 68 → 67 | 67 → 68 |
| RIP | 520 → 520 | 520 → 520 |

The ephemeral port is drawn once per lookup from the run's seeded stream
(`ephemeralPort`, [prng.md](prng.md)), 30000–49999, as a TCP client's is.

Before this (v0.9.2 and earlier) a DNS message sat directly in the IPv4 packet
with no ports. PAT rewrote the DNS **transaction id** as if it were one,
connection tracking used port 0, and the sensor called both ports 53.

## Exports

- **`applicationOf(ipv4)`** — the body of a UDP datagram, otherwise the IP
  payload itself (ICMP, TCP, OSPF). Display code that asks "is this DNS?" uses
  it and never sees the envelope.
- **`transportTuple(ipv4)`** — protocol and both endpoints, or `null` for a
  packet with no ports.
- **`icmpOriginalOf(ipv4)`** — what an ICMP error quotes: addresses, protocol,
  and both ports (for an ICMP echo, its sequence).
- **`udpDatagram(srcPort, dstPort, body)`**, the port constants, and
  `UDP_SERVICE_NAMES` for display.

The module imports nothing at run time. `tests/architecture.test.ts` holds it to that.

## What follows from it

- **PAT changes the port and leaves the id.** The four legs of a lookup through
  a router keep one transaction id; the client's port changes on the way out and
  is restored on the way back. Two clients that happen to pick the same port and
  the same id still get their own answers. See [nat.md](nat.md).
- **A client takes only the answer to its own query** (`dnsAnswerMismatch`,
  `handlers/host.ts`): from the nameserver it asked, port 53, back to the port it
  sent from, with the same id and name, and only once. Anything else is logged as
  ignored, with the reason, and the lookup stays open.
- **An ICMP error about a datagram counts only if it quotes this lookup.**
- **Firewall rules take a UDP port**: `iptables … -p udp --dport 53`,
  `nft … udp dport 53`. Connection tracking keys UDP on both ports.
- **The packet filter has `udp.port`, `udp.srcport`, `udp.dstport`.**
- **Saved files.** A saved UDP translation with no destination port came from an
  earlier version and holds a DNS id where a port belongs. It is dropped on load;
  the next lookup makes a new one. TCP and ICMP entries are kept.

## Status

| Slice of the design | State |
|---|---|
| 1 · UDP vertical slice | Built, as above |
| 2 · Datagram services | DHCP and RIP carry real ports. `nc -u` sends datagrams and `nc -l -u` takes and answers them ([netcat.md](netcat.md)). A UDP echo service and UDP goals are not built |
| 3 · Scheduling | Built ([scheduler.md](scheduler.md)). Spanning tree and every TCP run use it, with the ARP and DNS that go before one. Ping, DHCP and a lookup on its own still go hop by hop with no clock |
| 4 · Stateful TCP | Built ([tcp.md](tcp.md)) |
| 5 · Streams | Built, as a run: `stream`, `echo … \| nc`, and `nc -l` to receive it. There is no scenario goal about a transfer |
| 6 · Interactive lab | Built ([netcat.md](netcat.md#a-live-run)): `nc <host> <port>` keeps its run open to type into, and more connections and UDP may join it. There is no command to advance the clock by hand, other than Step |
