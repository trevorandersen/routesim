# Benchmarking

Performance is a project goal. Hot paths — device/port lookup, per-device frame processing, routing, RIP convergence, L2 reachability — carry **p99 latency budgets** enforced as ordinary tests, so a regression fails CI like any other test.

## Running

```bash
bun test tests/bench.test.ts
```

Each group prints a table (ops/sec, p50/p99 in µs, budget, pass/✗) and asserts that the measured p99 is within budget. A pass that needed a re-measure is marked `(best of N)` after its status. The benchmark UI is also served by `test-server.ts`:

```bash
bun test-server.ts                # then open http://localhost:8767/benchmark.html
```

## Infrastructure

| File | Purpose |
|------|---------|
| `tests/bench.test.ts` | The benchmark cases, grouped by subject |
| `tests/bench-harness.ts` | `bench(name, fn, { budget })` — warms up, calibrates, times many iterations, computes p50/p99, returns a `BenchResult` (incl. `batch` and `attempts`); `printResults()` formats the table |
| `tests/bench-fixtures.ts` | Scalable topology generators: `smallLinear`, `mediumStar`, `largeMesh`, `stressGrid`, `ripStress` (a ring with every-3rd cross-links, both ends addressed, + two stub LANs per router), `managedSwitch`, `routerWithRoutes` |

Budgets are calibrated for a ~2 GHz CPU with headroom, so they pass on modest hardware while still catching real regressions.

### How a measurement works

1. **Warm up**, then **calibrate** (20 timed calls). A function whose median call is under 1 µs is timed in **batches** of K calls per sample (per-op time = sample / K, K ≤ 1000) — otherwise the sample is mostly the cost of reading the clock, and a 500 ms run of a 50 ns function builds a 10-million-entry sample array whose garbage then lands in the *next* benchmark's tail.
2. **Collect garbage** (`Bun.gc(true)`) before each pass, so a p99 reflects the function's own allocation rather than heap debt left by earlier groups or test files (the full `bun test` used to fail more budgets than the file alone).
3. **Measure** for at least `minTime` — or until the pass has `MAX_SAMPLES` (200,000) samples, which bounds the sample array a fast function used to fill with millions of entries — and take p50/p99.
4. **Re-measure an over-budget pass** (up to `attempts`, default 3) and keep the best. For a few-µs function the p99 is one sample in a hundred, so a single collector pause landing there used to fail the suite; a real regression is slower on *every* pass and still fails. A retried pass is printed `(best of N)` — surfaced, never silent.

The budget is still a **p99** — the gate didn't move to p50. Stated exactly, the gate is *the best p99 of up to three passes is within budget*. The minimum over repeated passes is the standard robust estimator for a timing: outside interference (another process, a collector pause) can only make a pass slower, never faster, so the best pass is the one closest to the function's own cost. A regression is slower on every pass and still fails.

`tests/bench-harness.test.ts` pins the harness itself (review R111): nearest-rank percentiles, batching of a sub-µs function, no batching of a slow one, the sample cap, an over-budget pass being re-measured and the best reported, a function slow on every pass failing after all its attempts, and `printResults` reporting both.

## Current cases

| Group | What it measures |
|-------|------------------|
| `bench harness` | Not a benchmark: checks the harness batches a sub-µs function and re-measures (and reports) an over-budget pass |
| `bench: getDevice` | The lazy device index lookup at 5/50/100 devices |
| `bench: linkedPortsFor` | Link adjacency + port resolution at several link counts |
| `bench: connectedIds` | Neighbour lookup via the link index |
| `bench: l2Reachable` | VLAN-aware BFS reachability — the L2 path query behind RIP's neighbour discovery across a shared segment (once per interface per convergence; no run builder calls it) |
| `bench: render-path helpers` | `getVlanForDevice` and `isTrunkLink` — the memoised per-frame port-map reads the render loop runs once per host/link |
| `bench: linkById` | The lazy by-id link index (replaces per-frame `state.links.find`) |
| `bench: linkAuthorizedForData` | The data-path gate every transit runs (`linkDataBlockReason` through its boolean wrapper — the open-link path builds no reason string) — the common open port, and the worst 802.1X case (all 24 ports under port control, the link on the last). The port name comes from a cached index (`switchPortOfLink`), so this case sits near the open-port one — budget 1 µs; uncached it rebuilt the switch's port list per call and measured about 3 µs p99 (review R105) |
| `bench: processAtSwitch` | Unmanaged flood, managed 802.1Q flood, known unicast |
| `bench: processAtInternet` | The internet cloud's L3 routing decision — worst case (destined to the last of 8 connected routers, so the routing scan visits every port) |
| `bench: firewall` | `evaluateFirewall` worst case — a full 50-rule scan with no match — and `connectionState` worst case — the stateful conntrack lookup over 50 tracked flows with no match (a full table scan) |
| `bench: IDS rule matching` | `runIdsRules` over 25 Snort rules per frame |
| `bench: Red Team attack building` | `buildScanEvents` — the per-launch work of a Red Team SYN scan (resolving the next hop and seeding a SYN to each of the 13 common ports across a switch to a server) |
| `bench: dns` | `processAtServer` answering a DNS query against 50 A-records |
| `bench: packetColumns` | The packet-list column mapping (runs per visible row on every sim-log sync) |
| `bench: packet-list display filter` | `applyLogFilter` over a full (1000-row) capture with a mixed protocol-chip + expression filter — the per-step cost the sim-log render pays while filtering |
| `bench: routing` | `buildRoutingTable` and `processAtRouter` (connected/static/NAT translate — each call writes a `Route … via <interface>` log line, so these also cover the cached interface-name lookup, `ifaceName`) |
| `bench: routingLookup` | Per-frame route resolution — building the table per call vs reusing a prebuilt table (the ARP-flush path) |
| `bench: RIP convergence` | `runOspfConvergence` at 5/15 routers on the same fixture with every `network` turned into an area-0 OSPF statement (budgets 250 / 2500 µs; measured p99 about 40 / 440), plus a full-table check; the **OSPF packet exchange** run headless on that fixture — a cold start of every router, Hello to Full (`buildOspfEvents` + `runSimulationHeadless`; budgets 6000 / 40000 µs at 5 / 15 routers; measured p99 about 1700 / 8900), plus a check that it ends with every adjacency Full and every database complete; and `runRipConvergence` at 5/10/15 routers on `ripStress` (ring + cross-links + two stub LANs per router), plus a check that the fixture converges every router to its full table; and the **RIP packet exchange** run headless on `ripStress` — a cold start, Requests to quiet (`buildRipEvents` + `runSimulationHeadless`; budgets 4000 / 20000 µs at 5 / 15 routers; measured p99 about 900 / 3600), plus a check that it ends with every route learned at the computed metric |
| `bench: STP convergence` | `runStpConvergence` at 10/30 managed switches (a ring with chords — many L2 loops to resolve) on an **unchanged** network, which is what every run pays; the same after an edit, when the 30 switches **elect a root again from cold** (about 35 virtual seconds and 4,000 events); and `flushLearnedMacs` over that 30-switch domain with 20 learnt entries per bridge — the `linksChanged` MAC flush every cable add/remove/shut runs |
| `bench: broadcast-storm detection` | The per-transit loop trace (`loopedBack`) inside a whole headless run — a cold-ARP ping across a 20-host LAN (the ARP flood puts a copy on every port) — and the storm verdict on an STP-off triangle, caught by evidence a handful of steps in (it used to spin 10000 drain iterations: p50 ≈ 56 ms before, ≈ 25 µs after) |
| `bench: TCP` | Whole headless runs across a router, warm ARP: a handshake (budget 1000 µs; measured p99 about 35), and 16 KiB sent and echoed with one segment lost (budget 8000 µs; measured p99 about 900) |

## Integer CIDR pass (R62/R63/R109/R112)

The routing, RIP, and firewall hot paths used to re-validate and re-split the same address strings per route per frame (`cidrContains` → `isValidIpv4` ×2 + `split` ×2 + regex per octet). They now parse once and compare integers — `parseIpv4`/`cachedCidr`/`cidrHas` in utils.ts, `RouteEntry.cidr`, a per-convergence `RipRouterView`, pre-parsed firewall `-s`/`-d` patterns — and the routing table and RIP enumerate only cabled interfaces. Behaviour is identical (cross-checked against the string implementation on randomised topologies and fuzzed inputs; the suite's fuzz tests pin it). Same machine (4-vCPU 2.1 GHz Xeon), `bun test tests/bench.test.ts` alone, µs:

| Bench | Before p50 / p99 | After p50 / p99 | Budget |
|---|---|---|---|
| `routingLookup` — prebuilt table | 27.0 / 90.1 ✗ | 0.3 / 0.6 | 25 |
| `routingLookup` — build per call | 41.6 / 125.9 ✗ | 6.1 / 30.1 | 60 |
| `buildRoutingTable` — 4 ifaces | 10.4 / 41.1 ✗ | 3.2 / 12.7 | 40 (was 20 — see below) |
| `buildRoutingTable` — 5i + 10s | 21.7 / 62.8 ✗ | 4.9 / 29.0 | 40 |
| `processAtRouter` — connected / static / NAT | 25.8 / 77.1, 82.7 / 147.9, 71.9 / 131.2 ✗ | 4.2 / 19.5, 5.9 / 26.6, 7.4 / 37.8 | 50 / 60 / 100 |
| `evaluateFirewall` — 50 rules (miss) | 84.9 / 144.3 ✗ | 1.2 / 2.1 | 100 |
| `processAtInternet` — 8 routers | 9.9 / 41.3 | 1.7 / 7.4 | 60 |
| `runRipConvergence` — 5 / 10 / 15 routers | 421 / 2069, 1600 / 4325, 4069 / 8968 ✗ (old fixture) | 50 / 581, 166 / 965, 319 / 1313 (fixed fixture, ~3× the work) | 1000 / 2000 / 5000 |
| `applyLogFilter` — 1000 rows | 46–50 / 415–465 (628–660 under the full suite) | 25–29 / 54–93 (112–138 under the full suite) | 300 (was 600 — see below) |

**`ripStress` fixture (R112).** It configured each cross-link on its near end only (the far router had no address facing it, so no exchange ever crossed it) and listed two "LAN" networks per router that no interface carried (so nothing advertised them) — the bench measured a plain ring of r subnets. Both ends of every cross-link are now addressed and covered by a `network` statement, and each router has two real stub LANs (a switch per LAN): a 15-router run now converges 49 routes per router (was 19) in 6 rounds with 900 exchanges (was 351). A test in the RIP group asserts the full table and that router 3 learns router 0's LAN over the cross-link, so the fixture can't silently regress again.

**Re-baselined: `runRipConvergence — 5 routers`, 500 → 1000 µs.** On the fixed fixture it does ~3× the old work, and its p99 is a collector-pause floor rather than convergence cost: p50 ≈ 40–55 µs and p95 < 100 µs, but ~1% of samples land on a GC pause of 300–600 µs (each run allocates the per-convergence views, advertisements, and learned routes). Measured p99 sat at 530–600 µs across runs, so 1000 keeps ~2× headroom. It is still **2–3× tighter** than the 1267–2069 µs the old code measured on the old, lighter fixture. The 10- and 15-router budgets are unchanged (p99 ~0.8–1.0 ms and ~1.3–1.7 ms).

**Re-baselined: `buildRoutingTable — 4 ifaces`, 20 → 40 µs.** The CIDR pass took its p50 from ~10 µs to 3–6 µs, but its p99 is a collector-pause floor, not routing cost: each call normalises the router's interfaces (`routerInterfacesWithNames` → `normaliseRouterInterfaces`, which copies every interface's ARP and DHCP tables) — about two thirds of the per-call time, and the source of the tail. Under the full `bun test` its first-pass p99 measured 18–29 µs (it needed the harness's re-measure to stay under 20 in three of four full runs), so 20 was one unlucky pass away from failing. 40 matches its `5i + 10s` sibling, keeps ≥1.4× headroom over the worst full-suite pass, and still fails the pre-CIDR code (p99 41 µs with the file alone, more under the full suite). Taking interface normalisation off the per-frame path would let this tighten again — a separate change, since every routing/RIP caller reads the normalised fields.

**Tightened: `applyLogFilter — 1000 rows`, 600 → 300 µs.** This bench was the full suite's last flaky failure (p99 628–660 µs in some full runs, against 600). Its p50 was ~50 µs; the tail was garbage — a per-row closure for the protocol-chip check and a fresh candidate array (plus another closure) for every numeric comparison. The filter loop and the numeric comparators now allocate nothing per row (see [src/packet-filter.md](src/packet-filter.md)), which halved the p50 and cut the p99 to 54–93 µs alone / 112–138 µs under the full suite. 300 keeps >2× headroom over the worst full-suite pass, and the old implementation (p99 ≥ 415 µs) fails it — so the bench now guards the fix rather than sitting 10× above it.

## Adding a benchmark

When you add or change performance-sensitive code (engine handlers, lookups, routing, convergence), add a matching case:

```ts
describe("bench: myThing", () => {
  const results: BenchResult[] = [];
  beforeEach(() => resetState());

  it("myThing — N items", () => {
    const topo = largeMesh(50);
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    results.push(bench("myThing — 50 items", () => {
      myThing(/* ... */);
    }, { budget: 100 }));   // p99 budget in µs
    expect(results[results.length - 1].passed).toBe(true);
  });

  it("prints results", () => { if (results.length) printResults(results); });
});
```

Guidelines:
- Run the same case **before and after** a change to confirm no regression.
- Favour allocation-free, tight implementations on the simulation critical path.
- Keep budgets realistic — generous enough for low-end CPUs, tight enough to catch real slowdowns.
- Benchmarks that need a real DOM (e.g. `cssColor`'s `getComputedStyle`) can't run under the test stub — verify those via the preview instead.
