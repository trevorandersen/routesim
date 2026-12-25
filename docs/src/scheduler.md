# `src/clock.ts` — virtual time

A queue of things due to happen, taken in order of when. It exists because spanning tree cannot be modelled without it: a BPDU lands after 10 ms, a hello goes out every 2 s and a port opens after 30 s, and those have to come out in that order whatever the Speed setting, and with no animation at all.

`EventQueue<T>` holds items of whatever type its owner likes:

- **`schedule(at, priority, item)`** — due at `at`, in virtual milliseconds. An event due before the present throws: it would mean a mistake in the caller, and quietly reordering time would hide it.
- **`take()`** — the next event, moving `now` to when it was due. Only this moves the clock.
- **`nextTime()`**, **`size`**, **`now`** — for a caller that wants to look before it takes (the animation does).

Order is due time, then priority (lower first), then the order things were scheduled in. So two runs that schedule the same things get them back in the same order. A binary heap; adding or taking one of *n* costs log *n*.

It knows nothing of wall time, frames, devices or `state` (`tests/architecture.test.ts` checks that it imports nothing).

## What it deliberately leaves out

There is no cancelling. An owner that sets a timer and then changes its mind gives the thing a revision number and ignores a timer that carries an old one, which is how `stp-bridge.ts` does it. Deleting from the middle of a heap is more code, and the stale timer would still have to be recognised in the case where both fall due at the same instant.

## Who uses it, and how long time lasts

Spanning tree ([stp.md](stp.md)), and every TCP run: `connect`, `http` and `stream`, with the ARP and DNS before them ([tcp.md](tcp.md)). Ping, DHCP, a lookup on its own, the routing exchanges and attacks still go hop by hop with no clock, and each link's latency only stretches their animation.

**A clock belongs to the run that made it, and time does not pass between runs.** A run starts at 0 and its clock goes with it. Between runs the network has its settled tree and no connections, with no timers running and nothing growing old.

## `src/run-clock.ts` — the clock of a TCP run

`RunClock` is an `EventQueue` of two kinds of thing, a frame that lands and a timer that expires, together with where the animation has got to. In a live run ([netcat.md](netcat.md#a-live-run)) somebody typing is a third cause: `resume` puts it at the moment shown, or, with nothing in flight, at the last one there was, however long ago that was on the wall.

- **Two times.** `now` is when the last thing happened. `shown` is the moment being drawn. Only `now` decides anything, so animated at any speed, stepped and headless runs do the same things in the same order.
- **Links.** A frame takes the link's latency to cross, or 10 ms if none is set (`linkDelay`). Frames going the same way on one wire start at least 2 ms apart, so a burst shows as separate dots. That gap is not a model of bandwidth.
- **At the same instant, what lands comes before what expires.** An acknowledgement that arrives just in time counts.
- **Waiting is skipped.** When nothing is on a wire, the animation goes almost straight to the next timer, so nobody sits through the 15 s a connection takes to give up.
- **Stale timers** are recognised by their revision, as above, and are not a step.
