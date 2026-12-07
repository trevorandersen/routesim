# `src/types.ts` — TypeScript interfaces

The single source of truth for the data model. No runtime code — only `interface`/`type` declarations imported across the codebase.

## Device model

- **`DeviceType`** = `"computer" | "laptop" | "kali" | "server" | "switch" | "router" | "firewall" | "hub" | "access-point" | "internet" | "ids" | "attacker" | "lan"`.
- **`Device`** — `id`, `type`, `name`, position/size, `config`, and optional flags (`hidden`, `poweredOff`, `collapsedBy`).
- **Per-type configs** — `ComputerConfig`, `ServerConfig`, `SwitchConfig`, `RouterConfig`, `FirewallConfig`, `IdsConfig`, `LanConfig` describe each device type's `config` shape (e.g. computer: `ipv4Address`/`ipSource` (static/dhcp/apipa)/`macAddress`/`arpTable`/`openPorts`/`dnsServerIp`; server **extends** the computer with the dnsmasq fields — `dnsmasqRunning`/`dnsRecords`/`dhcpRangeStart`/`dhcpRangeEnd`/`dhcpRouterIp`/`dhcpLeases`; switch: `managed`/`ethernetPorts`/`vlans`/`portVlans`/`mirror` (the SPAN session)/…; router: `role` (border/internal archetype)/`interfaces`/`staticRoutes`/`rip`/`natTranslations`/`portForwards` (static DNAT); firewall: `rules`/`policy`; ids: `idsRules` (raw Snort `local.rules` lines — named `idsRules`, not `rules`, to avoid colliding with `FirewallConfig.rules` in the superset) + `alerts` (the runtime fast-alert log, capped, **not serialised**); hub: just `ethernetPorts` (a layer-1 repeater, no tables); internet: just `ethernetPorts` (the cloud — an L3 transit that routes between connected routers by destination, no MAC table); lan: `anchorId`/`members`).
- **`DeviceConfig`** = `Partial<ComputerConfig & ServerConfig & SwitchConfig & RouterConfig & FirewallConfig & IdsConfig & HubConfig & LanConfig>` — a permissive superset where every field is optional. `Device.config` is typed as this.

> **Why a superset, not a discriminated union?** Most code accesses `device.config?.field` generically (e.g. in `engine.ts`, `inspector.ts`). A discriminated union would require narrowing at ~200 call sites. The all-optional superset gives real type-safety (typos and wrong field types are caught; `arpTable` is `ArpEntry[]`, not `any`) with **zero** churn at access sites. Where strictness helps, narrow explicitly.

## Supporting element types

`OspfConfig` / `OspfNetwork` / `OspfRoute` (OSPF: the configuration plus derived `learnedRoutes`; `RouterInterface.ospfCost` is the per-interface cost override; `RouteEntry.type` gains `"O"` with `ospfKind`), `ArpEntry`, `MacTableEntry`, `Vlan`, `DhcpLease`, `RouterInterface`, `Cidr` (an IPv4 CIDR parsed to integers — `net` (already masked) / `mask` / `prefix`; see utils.md), `RouteEntry` (now carrying `cidr: Cidr | null`, its network parsed once at table build so a lookup compares integers), `StaticRoute`, `RipRoute`, `RipConfig`, `PortMode`, `DnsRecord`, `NatEntry`, `PortForward` (a static destination-NAT rule — `proto:"tcp"`/`outsideIp`/`outsidePort`/`insideIp`/`insidePort`), `HttpInfo` (HTTP data on a TCP segment — a GET request or its response), `FirewallRule` (the netfilter rule — target/chain/protocol/src/dst/dport/… plus `states?: ConnState[]` (from `-m state --state` / `-m conntrack --ctstate`) and `rejectWith?: string` (from `--reject-with`, e.g. `"tcp-reset"`)), `ConnState` (`"new" | "established" | "related" | "invalid"` — the netfilter connection-tracking state; only `new`/`established` are ever assigned, while `related`/`invalid` parse in a rule but never match, a documented simplification), `ConntrackEntry` (`proto`/`srcIp`/`dstIp`/`srcPort`/`dstPort`/`established` — one tracked connection; the "original" direction is the first packet, a packet matching the swapped tuple is the reply), `MirrorSession` (`SwitchConfig.mirror` — `name`/`dest`/`sources?`, a managed-switch SPAN session).

## Port and interface records

The views `devices.ts` builds over a device's cables, typed so every reader (engine, inspector, canvas, simulation, commands) is checked against one shape:

- **`LinkedPort`** — `{ link, peer }`: one slot of `linkedPortsFor(id)`, the physical cable and the device at its far end. The list is `(LinkedPort | null)[]`, indexed by port (slot 0 = port 1) and sparse when an explicit port number skips a slot, so a reader tests a slot for `null` before using it.
- **`RouterInterface`** — one stored router interface (`RouterConfig.interfaces`): `peerId` (the cabled peer, or `""` for a port with no cable, keyed by `name`), `type`, `ipv4Address`/`prefixLength`, `macAddress`, its own `arpTable`/`dhcpLeases`, `vlanTag` (a sub-interface) and `natRole`. `routerInterfaceFor(router, peerId, vlanTag?)` finds or makes the entry facing a peer and always returns one; `routerInterfaceForName(router, name, vlanTag?)` finds or makes the entry for an uncabled port, and returns `undefined` only when asked for a parked sub-interface that is not there (an overload types the untagged call as always found).
- **`NamedRouterIface`** — the named view `routerInterfacesWithNames` builds: the resolved port `name` (`Ethernet2`, `Ethernet1.10`), `type`, `peer`/`peerId` (`null`/`""` on a free port), the cable `link`, and the stored entry under `config`. Kept distinct from `RouterInterface` (the address sits under `.config`, not at the top level) so the two cannot be swapped on the routing hot path. `routerInterfaceByName` returns one, or `undefined` for a name the router has no port for.
- **`SwitchPort`** — one wired port of a switch-like device as `switchInterfacesWithNames` lists it: `name` (`Ethernet<n>`), `portNumber`, `peer`/`link` (`null` on a free port), and the port's `vlan`, `mode` (`PortMode`) and `nativeVlan`, each defaulted (1 / `"access"` / 1). Every port up to the device's capacity is listed, cabled or not.

The engine's router path (`processAtRouter` → `handleRouterArp`/`handleRouterDhcp`/`routeIpv4Frame`, NAT, DHCP allocation, ARP learning) takes the stored `RouterInterface[]` and the ingress/egress `RouterInterface` it resolves, and `routingLookup` returns `{ egressIface: RouterInterface, nextHopIp }`; the host-side helpers take the host's `DeviceConfig`.

## Frames & simulation

- **`EthernetFrame`** — `srcMac`/`dstMac`/`etherType`/`vlanTag`/`payload`. The payload is `ArpPayload | Ipv4Payload` (an L2 frame carries either ARP or IPv4; `Ipv4Payload.payload` is itself `IcmpPayload | DhcpPayload | TcpPayload | DnsPayload`). An ICMP **error** (type 11/3) carries `IcmpPayload.original` (**`IcmpOriginal`**: src/dst IP, proto, flow id) — the sim's equivalent of real ICMP quoting the offending datagram's header, and what lets a NAT router restore the error to the inside sender (see [nat.md](nat.md)).
- **`SimEvent`, `ActiveTransit`, `SimLogEntry`, `SimulationState`** — the queue, animated dots, log lines, and overall sim status used by `engine.ts`. `SimulationState.conntrack` is `Record<string, ConntrackEntry[]>` — connection tracking per filtering device (firewall/router), runtime only and reset each run. **`SimMode`** (`SimulationState["mode"]`) names the run-mode union once, for both run entry points.
- **`CaptureEntry`** — one packet-list row: running number, step, frame, endpoint device ids, link id (`sim.capture`).

## App state

- **`AppState`** — the shape of the `state` singleton.
- **`TerminalSession`** — one device CLI session (device id, mode machine, scrollback, history); **`DockState`/`DockTab`** — the bottom dock (`open`, `activeTab`, `height`, `logView`, `logFilter`, `captureView`, `compareBaseId`); **`LogFilter`** — the packet-list display filter (`protocols`/`device`/`expr`, see [packet-filter.md](packet-filter.md)); **`SavedCapture`** — an archived completed run's packet capture (for multi-run compare); **`ConsoleState`** — the command console's lines/history.
- **`DisplayOptions`, `DragState`, `PanDragState`, `InspectorResizeState`, `PortSelectionState`, `PortOption`, `MutationResult` / `LinkResult` (what a model-layer mutator returns — `{ ok, error?, message?, warnings[] }`, plus the link and `created` for `addLink`), `ConfigStore`, `FrameHistoryEntry`, `Link`, `Point`** — supporting state shapes (`Link` carries an optional `name`, `shutdown`, and `bandwidth`/`latency`/`loss`; `ActiveTransit` carries a `latencyFactor`).

## How it fits

Type-only module: it has no runtime cost (esbuild erases it) and no dependencies. Changing the data model starts here. Because esbuild doesn't type-check, type changes can't break the build — run `bunx tsc --noEmit` to validate.
