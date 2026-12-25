# Netcat: ports a learner opens by hand, and typing into them

`nc -l` opens a port in a host's terminal and shows what arrives, as it does on
Linux. `nc <host> <port>` connects to it, and then either end types to the
other. `echo … | nc` sends one text and is done. All of it works over TCP and,
with `-u`, over UDP.

| File | What it is |
|---|---|
| `src/terminal/nc.ts` | `nc`'s arguments; `jobs`, `kill %<job>` |
| `src/listeners.ts` | The ports held open, and who has a port already |
| `src/services/tcp-apps.ts` (`Netcat`) | The program at either end of a TCP connection |
| `src/talks.ts` | Who is typing to whom in a live run, and what a shell shows of it |
| `src/handlers/nc.ts` | What `nc` does to a live run: open, send a line, Ctrl+D, Ctrl+C |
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
nc PC2 5000
```

Now a line typed in either terminal appears in the other.

| Command | What it does |
|---|---|
| `nc -l <port>` | Opens a TCP port. It ends with its first client, or at Ctrl+C |
| `nc -l -k <port>` | Goes on listening after each client |
| `nc -l -u <port>` | Opens a UDP port. Only Ctrl+C ends it |
| `nc -l <port> &` | Leaves the shell free. `jobs` lists it, `kill %1` closes it |
| `nc <host> <port>` | Connects, and sends what is typed, a line at a time |
| `nc -u <host> <port>` | The same over UDP: each line is one datagram |
| Ctrl+D, on an empty line | Nothing more to send. What arrives is still shown |
| Ctrl+C | Ends this `nc` |
| `nc -z <host> <port>` | Connects, and closes at once: is the port open? |
| `echo <text> \| nc <host> <port>` | Sends text over a TCP connection |
| `echo <text> \| nc -u <host> <port>` | Sends text as one UDP datagram |
| `nc -p <port> …` | Chooses the client's own port |
| `ss -tulnp` | The open ports, and the program behind each |

Flags may be run together (`-lku`), and `nc -l -p 5000` means `nc -l 5000`. From
the console: `cli PC2 nc -l 5000` opens a port, `cli PC2 hello` types at it, and
`cli PC2 ^D` and `cli PC2 ^C` are the two keys;
`udp <src> <dst> <port> <text>` and `run udp …` send a datagram.

## A live run

`nc <host> <port>` starts a run in mode `"live"`. It is one ordinary animated run
with a clock ([scheduler.md](scheduler.md)), except that it does not end when the
wires fall quiet: while somebody could still type, **its clock stands still**
(`waitingForTyping`), and the next line leaves at that same moment. A lunch break
in mid-conversation takes no virtual time, and sets off no timer.

- **Each `nc` with somebody to talk to is a `Talk`** (`sim.talks`), tied to its
  shell. What is typed there goes to it: the prompt reads `(nc)`, and the shell's
  history and completion are off. `actInRun` (engine.ts) makes a typed line, a
  Ctrl+D or a Ctrl+C one step of the run, so Pause, Step, Why? and the packet list
  work as they do for anything else.
- **Another `nc` may join**, over either protocol, with connections of its own.
  Any other command that needs the simulator is refused while the run lasts, and a
  headless run stops it, as it stops any animated run.
- **It ends** when no `nc` could still send anything, or at Stop. Nothing of it
  outlives the run. A stopped run sends no FIN: both shells are told that.

| What happens | On the wire | What the other end learns |
|---|---|---|
| Ctrl+D | FIN, after everything typed | It has nothing more to send. A client may type on; an `nc -l` ends, as OpenBSD's does |
| Ctrl+C | FIN: the host closes for the program | The same. If it types again, the answer is RST |
| Power off, a new address | Nothing | Nothing, until it sends and is not answered |
| A cut cable | The line again after 1, 2 and 4 s, then no more | Nothing |
| Ctrl+D or Ctrl+C over UDP | Nothing | Nothing |

Pause before typing to mend a cable between two retransmissions: with nothing
else to wait for, the clock skips from one to the next.

Over UDP an `nc -l` answers whoever sent to it last. Over TCP an `nc -l -k` with
several clients sends what is typed to all of them, as Nmap's `ncat` does.

A request typed at a web server gets its page: `GET / HTTP/1.1`, then an empty
line. `nc` ends lines with a bare LF, which the server accepts (RFC 9112 §2.2).

`sockets <host>` in the console lists a connection while its own terminal is busy.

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
first SYN comes, and leaves the shell when that client has finished.

## A UDP run

Mode `"udp"`; `sim.udp` (`UdpSend`) holds the datagram and who read it (`readBy`).
The run succeeds when a program has read it, which is what the simulator knows and
not what the sender does. It has no clock: there is nothing to wait for.
`SimResult.refused` is true when the destination itself answered Port Unreachable.

The body is `{ type: "bytes", data }`, octets as in `TcpPayload.data`. NAT,
connection tracking, firewall rules, the sensor (`content:` reads the text) and the
packet filter need nothing new, since they read ports from the datagram's header.

## What is simplified

- `echo` adds no newline: `echo hello` is 5 bytes. A typed line has one: `hello` is 6.
- A real `nc -u -l` keeps to its first sender. This one shows everybody's.
- A real `nc -l -k` takes its clients one after another. This one takes them together.
- An `nc` that joins a live run needs an address, or a name that takes no lookup.
- A connection in TIME-WAIT is forgotten with its run.
- A datagram holds at most 1472 bytes: packets are not fragmented.
- Any user may open a port below 1024.
- Port-forwarding on a router is for TCP only.
- A datagram to a service that does not understand it (`nc -u` to dnsmasq) is ignored.

## Tests

`tests/netcat.test.ts` (ports, one-off messages) and `tests/live.test.ts` (conversations).
