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

One user so far: spanning tree ([stp.md](stp.md)). Every other run (ping, DHCP, TCP…) still goes hop by hop with no clock, and each link's latency only stretches its animation.

**A clock belongs to the run that made it, and time does not pass between runs.** A spanning-tree run starts at 0 and its clock goes with it. Between runs the network simply has its settled tree, with no timers running and nothing growing old. A TCP run, when there is one, should be able to follow the same rule: it starts with no connections and ends with none kept.
