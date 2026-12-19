# `src/utils.ts` — Pure helpers

Small, dependency-free utility functions used everywhere. All are pure except the `cssColor` cache.

## Key exports

### Validation & formatting
- **`isValidIpv4`, `isValidMac`** — format validation.
- **`normaliseMacAddress`** — canonicalises MAC casing/separators.
- **`parseIpv4Token`** — parses `"192.168.1.10/24"` into `{ address, prefixLength }` (used by host/router IP commands).
- **`normaliseVlanId`** — parses/validates a VLAN id (1–4094) or returns null.
- **`clampPortCount`, `clampRouterPortCount`, `clampApPortCount`, `clampFirewallPortCount`** — clamp port counts to allowed ranges (switch-like 4–24, router 0–12, access point 1–4, firewall 2–8 — `FIREWALL_PORT_RANGE`). The firewall's is the one clamp the inspector, the `portcount` command, the normaliser and `wiredPortCapacity` share: they used to allow 2–8, 1–8 and the switch's 4–24 respectively, so a default two-port firewall came back from a save with four ports (review R92).

### IPv4 maths
- **`ipv4ToInt`, `intToIpv4`** — IPv4 ↔ integer conversion, the basis of the subnet maths below.
- **`parseIpv4(s)`** — validate *and* convert in one allocation-free pass (no regex, no split): the unsigned 32-bit value, or `null` when `s` isn't a valid address. Its rules are exactly the old string checks (four 1–3 digit decimal octets ≤ 255, no leading zeros) — `isValidIpv4` is now defined as `parseIpv4(s) !== null`, and `tests/utils.test.ts` fuzzes both against the original regex implementation.

### Integer CIDR (hot path)
A `Cidr` (`types.ts`: `{ net, mask, prefix }`, the network already masked) is a CIDR parsed once. The routing table, RIP convergence, and the firewall hold these, so a per-frame decision is an AND and a compare rather than re-validating and re-splitting the same strings per route per frame (R62/R63/R109 — `routingLookup` over 15 routes fell from ~27 µs to well under 1 µs).
- **`parseCidr(text)`** — `"a.b.c.d/len"` (or a bare address, read as /24) → `Cidr`, or `null` for a bad address; an unparseable length falls back to /24 exactly as `prefixLengthOfCidr` does, so the integer and string paths agree on every input.
- **`cachedCidr(text)`** — memoised `parseCidr`, keyed by the text (route networks and RIP `network` statements are a small, stable set), so a lookup after the first is a Map hit with no allocation. Keyed by value, never by the route/rule object, so an edited config can't read a stale parse; bounded (dropped wholesale at 4096 entries). Every caller shares the returned object — treat it as immutable.
- **`cidrHas(cidr, ip)`** — does the parsed CIDR contain the address integer?
- **`cidrOf(ip, prefixLength)`** / **`cidrText(cidr)`** — build a `Cidr` from an integer + length; print it as `networkOf` would (`"10.1.0.0/16"`).

### HTML
- **`escapeHtml`** — escapes a value for safe insertion into `innerHTML`. Used throughout `inspector.ts`/`terminal/` to neutralise device/interface/VLAN names.

### CSS colours (with cache)
- **`cssColor(name)`** — resolves a CSS custom property (e.g. `--pc-fill`) to its value.
- **`clearCssColorCache()`** — clears the cache.

> **Performance:** `cssColor` is called many times per device/link/frame in the render loop, and `getComputedStyle` forces a style recalc. The result is **memoised** in a `Map`; `clearCssColorCache()` is called from `setTheme` (`ui.ts`) so colours refresh when the theme changes (Warm Light / Dark / Blueprint). This avoids per-frame reflows.

### Subnet prefix maths
**`hostRoute(config, dstIp)`** is where a single-NIC host sends a packet: `{ via: "local" }` (its own address), `{ via: "direct", nextHop }` (on its subnet), `{ via: "gateway", nextHop }`, or `{ via: "unreachable", reason }` — `NO_GATEWAY` ("no default gateway", also for a gateway that is not an address) or `GATEWAY_OFF_SUBNET` ("gateway not on source subnet"), the words every caller prints in brackets. It is the **one** rule for everything a host originates or answers: the ping, connect and lookup builders (simulation.ts), the flow that starts once a name has resolved (`buildFollowOnFrames`), a reply (`hostReplyPath`) and a relayed frame (`forwardIntercepted`). The flow after a DNS answer used to decide this again without the off-subnet test, so a ping refused by address passed by name (consolidation review 1); `tests/host-route.test.ts` holds every way of naming a destination to the same verdict. A new sender of host traffic asks it rather than comparing subnets itself.

`sameSubnet(a, b, prefixLength)`, `networkOf(ip, prefixLength)`, `cidrContains(cidr, ip)`, `prefixLengthOfCidr(cidr)`, `clampPrefixLength(n)`, and `prefixOf(holder)` (reads a config/interface's `prefixLength`, defaulting to **/24**). All subnet decisions in the simulator go through these (or their integer forms above) — there is no hardwired /24 logic. `sameSubnet` and `cidrContains` are built on `parseIpv4`/`cachedCidr`, so even the string-level callers parse each address once.

**`setPrefix(holder, prefixLength)`** states a host's or an interface's prefix length, and is the one place that does: the console `ip` / `interface … ip`, the host and router shells, the inspector's interface field and a DHCP lease all come through it. A prefix already in effect is left as it is — including the /24 that an unstated one means. Storing that 24 changed only the stored form, but made the network compare as edited: retyping an address cost an undo point that undid nothing visible, and the Redo branch (every host in a built-in scenario has an unstated mask).

- **`internetGatewayIp(routerIp, prefixLength)`** — the address the **Internet cloud** presents as the gateway on a router's WAN subnet: the subnet's highest usable host (e.g. `.254` of a `/24`, or the other usable address of a `/30`), never colliding with the router's own address; `null` for a subnet too small to spare one (`/31`/`/32`) or an invalid router address (validated and converted in one `parseIpv4` pass, so callers need not pre-check it). The cloud answers ARP for it and `buildRoutingTable` (routing.ts) points the router's implicit default route at it. See [engine.md](engine.md).

## How it fits

A leaf module — it imports nothing from the app, so everything else can import it freely. The `cssColor` cache is the one stateful piece; its only invalidation point is the theme setter.
