/**
 * Per-run pseudo-random source for the simulation's ephemeral, protocol-visible
 * values — TCP source ports, DHCP transaction ids, attack scan ports.
 *
 * Determinism policy (see CLAUDE.md "Determinism & honest divergence"): by
 * default each run reseeds from the wall clock, so identical topologies still
 * produce *varying* traffic like the real world. Pin the seed with the console
 * `seed <n>` command and every run becomes bit-for-bit reproducible — the same
 * ports, ids, and NAT translations — which is what makes the saved-capture
 * Compare view a true before/after diff. `seed off` restores the clock default.
 *
 * mulberry32: a small, fast, dependency-free generator (no crypto guarantees,
 * none needed — this is teaching traffic, not security).
 */

let override: number | null = null;   // user-pinned seed, or null for the clock default
let currentSeed = 0;                   // the seed the current/last run actually used
let rng: () => number = mulberry32(1);

/**
 * The generator itself. Exported so a harness needing its *own* independent
 * stream (the stress runner) reuses this implementation rather than copying it
 * — it must not share the module-global `rng`, which every run builder reseeds.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function (): number {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pin the seed (reproducible runs) or clear the pin with null (clock default). */
export function setSeedOverride(seed: number | null): void {
  override = seed == null ? null : seed >>> 0;
}
export function getSeedOverride(): number | null { return override; }

/** The seed the current/last run used — what `seed <n>` would reproduce it. */
export function currentSimSeed(): number { return currentSeed; }

/**
 * Reseed for a new run — called once at the start of every simulation. Uses the
 * pinned seed if set, else the wall clock (so unpinned runs vary). Returns the
 * seed used, for the run's log line.
 */
export function seedSimRng(): number {
  currentSeed = override != null ? override : (Date.now() >>> 0);
  rng = mulberry32(currentSeed);
  return currentSeed;
}

/** Next float in [0, 1) from the current run's stream. */
export function simRandom(): number { return rng(); }

// Per-link packet loss draws from its OWN stream, reseeded when an animated run
// begins (engine.ts beginRun). Two reasons it is not the main stream: (1) not
// every animated run goes through a builder that reseeds — an 802.11
// association, an 802.1X exchange, a BPDU flood and an ARP-spoof draw no
// ephemeral values, so the main stream would be wherever the previous run left
// it; (2) a builder draws its ports/ids BEFORE the run starts, so reseeding the
// main stream at run start would replay those same numbers as loss decisions.
// The seed is mixed with a constant so the two streams never coincide.
let lossRng: () => number = mulberry32(0x9e3779b9);

/** Reseed the link-loss stream for a new animated run (pinned seed, else clock). */
export function seedLossRng(): void {
  const base = override != null ? override : (Date.now() >>> 0);
  lossRng = mulberry32((base ^ 0x9e3779b9) >>> 0);
}

/** Next float in [0, 1) from the run's link-loss stream. */
export function lossRandom(): number { return lossRng(); }

/** Next integer in [loInclusive, hiExclusive) from the current run's stream. */
export function simRandomInt(loInclusive: number, hiExclusive: number): number {
  return loInclusive + Math.floor(rng() * (hiExclusive - loInclusive));
}

/** A client's source port, drawn from the run's stream. TCP and UDP draw alike —
 *  a flow opened after a real lookup as much as one to a typed address. */
export function ephemeralPort(): number { return simRandomInt(30000, 50000); }
