# Netcat: ports a learner opens by hand

`nc -l` opens a port in a host's terminal and shows what arrives, as it does on
Linux. `echo … | nc` sends to it. Both work over TCP and, with `-u`, over UDP.

| File | What it is |
|---|---|
| `src/terminal/nc.ts` | `nc`'s arguments; `jobs`, `kill %<job>` |
| `src/listeners.ts` | The ports held open, and who has a port already |
| `src/services/tcp-apps.ts` (`NcServer`) | The program at the listening end of a TCP connection |
| `src/handlers/udp.ts` | Sending a datagram, and taking one in |
| `src/udp-run.ts` | What came of a datagram, in words |
| `src/sockets.ts` | `ss` and `sockets` |

## Using it

On PC2:

```
nc -l 5000
```

On PC1:

```
echo hello | nc PC2 5000
```

| Command | What it does |
|---|---|
| `nc -l <port>` | Opens a TCP port. It ends with its first client, or at Ctrl+C |
| `nc -l -k <port>` | Goes on listening after each client |
| `nc -l -u <port>` | Opens a UDP port. Only Ctrl+C ends it |
| `nc -l <port> &` | Leaves the shell free. `jobs` lists it, `kill %1` closes it |
| `echo <text> \| nc <host> <port>` | Sends text over a TCP connection |
| `echo <text> \| nc -u <host> <port>` | Sends text as one UDP datagram |
| `nc -p <port> …` | Chooses the client's own port |
| `ss -tulnp` | The open ports, and the program behind each |

Flags may be run together (`-lku`), and `nc -l -p 5000` means `nc -l 5000`. From
the console: `cli PC2 nc -l 5000` opens a port and `cli PC2 ^C` closes it;
`udp <src> <dst> <port> <text>` and `run udp …` send a datagram.

## TCP and UDP side by side

- **Nobody is listening.** TCP answers with a reset. UDP answers with ICMP Port Unreachable.
- **A firewall drops it silently.** TCP sends again, and then gives up. UDP says
  nothing, sends nothing again, and does not know.
- **It arrives.** TCP acknowledges it. UDP does not, so the result has two lines:
  what was sent, and then what the simulator saw that the sender could not.

A TCP port and a UDP port with the same number are two different ports.

A host with no `ports` list accepts a **TCP** connection on any port, whether or
not a program is there; the result then says that nothing reads it. `ports <host>
closed` leaves only what `nc -l` opens. A **UDP** port is closed unless a program has it.

## Where a listener lives

In the terminal session (`TerminalSession.listeners`), because that is where the
program runs. It outlasts a run, and goes with its tab, its device's power, the
device, or the network. It is not configuration: it is never saved, exported,
undone, or made by an undo.

**A headless run only observes.** `run stream`, `run udp` and a scenario check find
the port open, and `SimResult` says who read the data; but nothing is written in
the listener's shell and no listener ends.

An `nc -l` without `-k` stops listening once a client is connected, not when the
first SYN comes, and leaves the shell when the run is over.

## A UDP run

Mode `"udp"`; `sim.udp` (`UdpSend`) holds the datagram and who read it (`readBy`).
The run succeeds when a program has read it, which is what the simulator knows and
not what the sender does. It has no clock: there is nothing to wait for.
`SimResult.refused` is true when the destination itself answered Port Unreachable.

The body is `{ type: "bytes", data }`, octets as in `TcpPayload.data`. NAT,
connection tracking, firewall rules, the sensor (`content:` reads the text) and the
packet filter need nothing new, since they read ports from the datagram's header.

## What is simplified

- Typing into an open connection is not simulated, so `nc -l` cannot answer.
- `echo` adds no newline: `echo hello` is 5 bytes.
- A real `nc -u -l` keeps to its first sender. This one shows everybody's.
- A datagram holds at most 1472 bytes: packets are not fragmented.
- Any user may open a port below 1024.
- Port-forwarding on a router is for TCP only.
- A datagram to a service that does not understand it (`nc -u` to dnsmasq) is ignored.

## Tests

`tests/netcat.test.ts`.
