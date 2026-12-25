import type { RunClock } from "./run-clock";
import type { TcpRun } from "./tcp-run";
import type { StpRun, StpOutcome } from "./stp-run";

export type DeviceType = "computer" | "laptop" | "kali" | "server" | "switch" | "router" | "firewall" | "hub" | "access-point" | "internet" | "ids" | "attacker" | "lan" | "group";
export type PortMode = "access" | "trunk";

export interface Point {
  x: number;
  y: number;
}

export interface TerminalLine {
  kind: string;
  text: string;
  injected?: boolean;  // issued by the simulator (a GUI inspector edit), not typed by the user
}

// One terminal session per device: its own scrollback, command history, and
// CLI mode (the router mode machine lives here, so config mode survives
// switching tabs). `state.terminal` points at the active session; all open
// sessions live in `state.terminalSessions` (the dock's tab order).
export interface TerminalSession {
  deviceId: string | null;   // null = detached placeholder (open-failure messages)
  mode: string;
  interfacePeerId: string | null;
  interfaceVlanTag: number | null;
  // Router config-if on a port with NO cable: there is no peer to key by, so
  // the session holds the port's name (Ethernet3) instead. Null otherwise.
  interfaceName: string | null;
  lines: TerminalLine[];
  history: string[];
  historyIndex: number;
  listeners?: NcListener[];  // the ports `nc -l` holds open in this shell (listeners.ts)
}

// A port that `nc -l` holds open. It belongs to the shell it was typed in: it
// lasts from one run to the next, and is never part of the network, so it is
// not saved, exported or undone.
export interface NcListener {
  job: number;              // `[1]`, for `kill %1`
  protocol: "tcp" | "udp";
  port: number;
  keep: boolean;            // -k: goes on listening after its first client
  background: boolean;      // started with `&`: the shell stays usable
  command: string;          // as typed
  client: string | null;    // the TCP connection it is serving (without -k, its only one)
}

// An `nc` with somebody to talk to, in a live run (talks.ts). It belongs to the
// run, and takes what is typed in its device's shell.
export interface Talk {
  deviceId: string;
  protocol: "tcp" | "udp";
  port: number;                                // its own
  peer: { ip: string; port: number };          // over UDP, whoever sent last
  connection: string | null;                   // TCP: its end of the connection
  listener: NcListener | null;                 // the `nc -l` it came from; null for the one that connected
  open: boolean;                               // TCP: the handshake is done, as far as this end knows
  finished: boolean;                           // Ctrl+D: nothing more to send
  over: boolean;                               // the program has exited
}

export interface ConsoleState {
  lines: TerminalLine[];
  history: string[];
  historyIndex: number;
}

// The bottom dock: one resizable panel hosting the per-device terminal
// sessions (as tabs), the command console, and the sim log.
export type DockTab = "terminal" | "console" | "simlog";
export interface DockState {
  open: boolean;
  activeTab: DockTab;
  height: number;   // px, drag-resizable (drives --terminal-height)
  // Sim-log pane view: the Wireshark-style packet list, or the narrative
  // event log (MAC learns, routing decisions, verdicts).
  logView: "packets" | "events";
  // The packet-list display filter (three ANDed dimensions). See packet-filter.ts.
  logFilter: LogFilter;
  // Which capture the packet list shows: "live" (the running/most-recent
  // sim.capture) or a SavedCapture id. `compareBaseId` ("" = off) is the
  // baseline shown side-by-side on the left in compare mode.
  captureView: string;
  compareBaseId: string;
}

// A completed animated run's packet capture, archived so a later run can be
// compared against it (before/after). Runtime/session only — not serialised.
export interface SavedCapture {
  id: string;
  index: number;        // monotonic run ordinal, for stable labelling
  label: string;        // e.g. "#3 ping PC-A1 ✓"
  mode: string;         // the sim mode that produced it
  entries: CaptureEntry[];
}

// The sim-log packet-list display filter. `protocols` is the active protocol
// chips (OR within the set; empty = all), `device` a device id the frame must
// have crossed ("" = any), and `expr` a free-text Wireshark-style expression
// ("" = no constraint). All three are ANDed.
export interface LogFilter {
  protocols: string[];
  device: string;
  link?: string;   // a link id — a frame shows only if it crossed this wire (undefined/"" = any); set by the link inspector's "open in packet log" jump
  expr: string;
}

// The networking learner level (see levels.ts): cumulative.
export type NetworkLevel = "basic" | "intermediate" | "advanced";

export interface DisplayOptions {
  showDeviceNames: boolean;
  showIpAddresses: boolean;
  showMacAddresses: boolean;
  packetCallouts: boolean;   // draw a field callout beside each in-flight frame (off by default)
  networkPanelOpen: boolean;
  // Simulation-behaviour toggles (pedagogical): whether booting hosts attempt
  // DHCP, and whether a failed DHCP falls back to link-local APIPA.
  autoDhcp: boolean;
  apipaFallback: boolean;
  // Learner level: whether the cybersecurity track's tools and scenarios are
  // offered (on by default). The networking level itself is `state.level`.
  securityTrack: boolean;
  // "Silent" toggles: resolve these instantly with no animated frames or packet
  // rows — the engine still runs the exchange, it just isn't shown. Handy once a
  // learner understands the mechanism and wants the higher-layer flow uncluttered.
  silentArp: boolean;
  silentDhcp: boolean;
  silentDns: boolean;
  silentWifi: boolean;   // suppress the 802.11 association/auth frame animation
  silentStp: boolean;    // suppress the BPDU (spanning-tree) frame animation
  // Suppress the OSPF packets (Hello, database description, link-state
  // request/update/ack). Its default follows the learner level: on at Basic
  // (routes simply appear), off from Intermediate up (the exchange is watched).
  silentOspf: boolean;
  // Suppress the RIP packets (Request, Response). Same level-driven default.
  silentRip: boolean;
  // When on, a device *name* used as a target (e.g. `ping PC-A1`) resolves
  // straight to its IP with no DNS query — a built-in hosts file. When off, a
  // name needs a reachable DNS server (which auto-resolves device hostnames).
  // Defaults on for topologies, off when a scenario is loaded.
  instantDns: boolean;
  // Keep the network in this browser's localStorage and restore it on the next
  // visit (autosave.ts). On by default; the choice itself is remembered there.
  autosave: boolean;
}

export interface ArpEntry {
  ipv4Address: string;
  macAddress: string;
}

export interface MacTableEntry {
  vlan: string;
  macAddress: string;
  type: string;
  port: string;
}

export interface Vlan {
  id: number;
  name: string;
}

export interface DhcpLease {
  macAddress: string;
  ipv4Address: string;
}

export interface RouterInterface {
  peerId: string;
  type: string;
  name: string;
  ipv4Address: string;
  prefixLength?: number;  // subnet prefix for the interface network (default 24)
  macAddress: string;
  arpTable: ArpEntry[];
  dhcpLeases: DhcpLease[];
  vlanTag: number | null;
  natRole?: "inside" | "outside";  // Cisco-style `ip nat inside|outside` mark
  ospfCost?: number;               // `ip ospf cost <n>` — overrides the cost derived from the link bandwidth
}

// The "named view" of a router interface that `routerInterfacesWithNames` builds:
// the resolved port name + peer plus the underlying `RouterInterface` config.
// Distinct from the flat `RouterInterface` (address at top level vs under .config)
// so the two are not silently interchanged on the routing hot path.
export interface NamedRouterIface {
  name: string;
  type: string;
  peer: Device | null;
  peerId: string;
  config: Partial<RouterInterface>;
  link?: Link | null;   // the cable to the peer (so routing/RIP can honour link.shutdown)
}

// One slot of a device's port list as `linkedPortsFor` (devices.ts) builds it:
// the physical cable and the device at its far end. The list is indexed by port
// (slot 0 = port 1) and can be sparse — an explicit port number past an empty
// slot leaves a `null` gap — so readers index it and test for null.
export interface LinkedPort {
  link: Link;
  peer: Device;
}

// One wired port of a switch-like device as `switchInterfacesWithNames`
// (devices.ts) lists it: every port up to the device's capacity, cabled or
// not, with the VLAN settings keyed by its name.
export interface SwitchPort {
  name: string;          // Ethernet<n>
  portNumber: number;    // n, 1-based
  peer: Device | null;   // the device cabled here, or null for a free port
  link: Link | null;     // that cable (so status views can honour a shut link)
  vlan: number;          // access VLAN (1 when unset)
  mode: PortMode;        // "access" unless set to "trunk"
  nativeVlan: number;    // trunk native VLAN (1 when unset)
}

// An IPv4 CIDR parsed to integers (utils.ts: parseCidr/cachedCidr/cidrHas) —
// what the routing, RIP, and firewall hot paths compare instead of strings.
export interface Cidr {
  readonly net: number;      // network address, already masked (unsigned 32-bit)
  readonly mask: number;     // netmask (unsigned 32-bit), e.g. 0xffffff00 for /24
  readonly prefix: number;   // prefix length 0–32
}

export interface RouteEntry {
  network: string;       // "192.168.1.0/24"
  // `network` parsed once when the table is built (null if it isn't a valid
  // CIDR — such a route never matches), so a lookup compares integers.
  cidr: Cidr | null;
  nextHop: string;       // next-hop IP, or "" for connected
  interface?: string;    // egress interface name (for display)
  // Stable identity of a connected route's interface (derived names shift as
  // cables change), so routingLookup resolves the SELECTED route's own stored
  // interface rather than the first raw one whose subnet contains the target.
  peerId?: string;
  vlanTag?: number | null;
  type: "C" | "S" | "R" | "O"; // Connected, Static, RIP, OSPF
  ospfKind?: OspfRouteKind;    // an OSPF route's kind: intra-area, inter-area (IA) or external (E2)
  metric: number;        // 0=connected, 1=static, 2+=RIP
  neighbourId?: string;  // a learned route: the router it was learned from — who the next hop IS, as the protocol knows it (an address may be held by any device)
  inactive?: boolean;    // a static whose next hop is unreachable: listed, but never used to forward (R18)
}

export interface StaticRoute {
  network: string;
  nextHop: string;
}

export interface RipRoute {
  network: string;
  nextHop: string;
  interface?: string;
  metric: number;
  neighbourId?: string;  // the router whose update this is (RouteEntry.neighbourId)
}

export interface RipConfig {
  enabled: boolean;
  networks: string[];
  passiveInterfaces: string[];
  learnedRoutes: RipRoute[];
}

// OSPF (ospf.ts). A `network <cidr> area <n>` statement enables OSPF on the
// interfaces it covers and places them in that area. `learnedRoutes` is derived
// state, recomputed at each convergence and never serialised (like RIP's).
export type OspfRouteKind = "intra" | "inter" | "external";

export interface OspfNetwork {
  network: string;   // "10.0.12.0/24"
  area: number;      // the area id as a number (0 = the backbone)
}

export interface OspfRoute {
  network: string;
  nextHop: string;
  interface?: string;
  cost: number;          // the path cost SPF chose by
  metric: number;        // what the routing table shows: the cost, or an external route's fixed metric
  kind: OspfRouteKind;
  neighbourId?: string;  // the first router on the path SPF chose (RouteEntry.neighbourId)
}

export interface OspfConfig {
  enabled: boolean;
  routerId?: string;     // `ospf router-id` — otherwise the highest interface address
  networks: OspfNetwork[];
  passiveInterfaces: string[];
  learnedRoutes: OspfRoute[];
}

// --- Per-device config shapes (see normalise.ts) ---

export interface ComputerConfig {
  ipv4Address: string;
  prefixLength?: number;  // subnet prefix (default 24)
  // How the current address was assigned: hand-configured, leased via DHCP, or
  // self-assigned link-local after DHCP failed. A bare IP with no source reads
  // as static (e.g. built-in topologies). Cleared when the address is flushed.
  ipSource?: "static" | "dhcp" | "apipa";
  gatewayIpv4Address: string;
  macAddress: string;
  arpTable: ArpEntry[];
  // TCP listener model: undefined = accept connections on any port (permissive
  // teaching default); a list = only these ports answer SYN, others send RST.
  openPorts?: number[];
  // The resolver (/etc/resolv.conf nameserver). Set by hand or learned via
  // DHCP option 6. Empty/undefined = names cannot be resolved.
  dnsServerIp?: string;
  // 802.1X supplicant credentials — the identity/password the host presents to
  // an authenticator port. Absent = the host can't authenticate on an `auto` port.
  dot1x?: { identity: string; password: string };
  // IP forwarding (net.ipv4.ip_forward). On a host it relays a frame unicast to
  // its MAC but bound for another IP — what an arpspoof MITM needs to forward,
  // not black-hole, intercepted traffic. Off (absent) by default, as on Linux.
  ipForward?: boolean;
}

// One dnsmasq A-record: `address=/name/ip`.
export interface DnsRecord {
  name: string;
  ip: string;
}

// A server is a host (same L2/L3 endpoint behaviour as a computer) that also
// runs dnsmasq — DNS A-records plus DHCP, exactly like the real daemon: DHCP
// activates when a dhcp-range is set, and stopping the service stops both.
export interface ServerConfig extends ComputerConfig {
  dnsmasqRunning?: boolean;     // systemctl start/stop dnsmasq (default true)
  dnsRecords?: DnsRecord[];     // address=/name/ip lines
  dhcpRangeStart?: string;      // dhcp-range=<start>,<end> — presence enables DHCP
  dhcpRangeEnd?: string;
  dhcpRouterIp?: string;        // dhcp-option=option:router,<ip> (default: the server itself)
  dhcpLeases?: DhcpLease[];
  // RADIUS authentication server (the 802.1X back end): the user database an
  // authenticator validates supplicants against. Presence enables the service.
  radius?: { users: { identity: string; password: string }[] };
  // HTTP service: when enabled, the server answers an HTTP GET (on a listening
  // port, default 80) with 200 OK — the application layer riding the TCP
  // handshake. `httpTitle` is the served page's one-line body.
  httpEnabled?: boolean;
  httpTitle?: string;
}

// Spanning Tree (802.1D) per managed switch. `enabled` and `priority` are
// configuration (persisted, round-tripped through JSON/script). Everything else
// is *derived*: where the bridges' own exchange of BPDUs has got to (stp.ts),
// republished before each run and NOT serialised, like RIP's learnedRoutes.
export type StpRole = "root" | "designated" | "alternate" | "disabled";
export type StpState = "blocking" | "listening" | "learning" | "forwarding";
export interface StpPortInfo {
  role: StpRole;
  state: StpState;       // only a forwarding port carries data; listening and learning are seen only during an `stp` run
  opensAt?: number;      // when it will forward, on the run's clock (virtual ms), while it waits
  // The last BPDU it holds, and the first field in which that differs from what
  // this bridge would advertise there: why the port has the role it has.
  heard?: { root: string; cost: number; bridge: string; port: string; field?: "root" | "cost" | "sender" | "txPort" | "slot" };
}
export interface StpConfig {
  enabled: boolean;
  priority?: number;                     // bridge priority (default 32768); the high half of the bridge id
  bridgeId?: string;                     // derived: "priority.baseMAC"
  rootId?: string;                       // derived: the elected root's bridge id (=== bridgeId on the root)
  rootCost?: number;                     // derived: this bridge's least-cost path to the root (hops)
  ports?: Record<string, StpPortInfo>;   // derived: port name → role/state
}

export interface SwitchConfig {
  managed: boolean;
  ethernetPorts: number;
  // The switch's base MAC: the tie-break half of its spanning-tree bridge id.
  // Set from the name when the switch is added; absent on older saves, which
  // present an id-derived one (bridgeMacOf in utils.ts).
  macAddress?: string;
  macTable: MacTableEntry[];
  vlans?: Vlan[];
  portVlans?: Record<string, number>;
  portModes?: Record<string, PortMode>;
  trunkAllowedVlans?: Record<string, number[]>;
  trunkNativeVlans?: Record<string, number>;
  // 802.1X port control per port (the authenticator role). Absent / "force-authorized"
  // = open (today's behaviour); "auto" = require 802.1X; "force-unauthorized" = closed.
  portAuth?: Record<string, "auto" | "force-authorized" | "force-unauthorized">;
  // Spanning Tree on this managed switch (default enabled). See StpConfig.
  stp?: StpConfig;
  // Port mirroring (SPAN): copy traffic to a monitor port (where an IDS listens).
  mirror?: MirrorSession;
}

// A SPAN (port-mirroring) session on a managed switch: copy traffic from the
// source ports (or every port, when `sources` is empty/absent) to the `dest`
// monitor port. The monitor port carries only mirrored traffic — it is excluded
// from normal forwarding. Modelled on SONiC `config mirror_session span add`.
export interface MirrorSession {
  name: string;
  dest: string;        // monitor port, e.g. "Ethernet8"
  sources?: string[];  // mirrored source ports; empty/absent = all ports
}

// A passive Snort IDS sensor (network monitor). It attaches to a switch's SPAN
// monitor port, watches the mirrored copy of traffic, and raises alerts when a
// frame matches a rule — it is never in the data path, so it cannot drop. Rules
// are stored as raw Snort rule text (the `local.rules` file); alerts are runtime
// fast-format log lines (not serialised).
export interface IdsConfig {
  // `idsRules` (not `rules`) to avoid colliding with FirewallConfig.rules in the
  // permissive DeviceConfig superset.
  idsRules?: string[];   // Snort rule lines (local.rules)
  alerts?: string[];     // fast-alert log lines (runtime; not persisted)
}

// A "Red Team" host — a Kali Linux box that, when run, launches simulated
// attacks against a target: a TCP SYN port scan, an ICMP/ARP ping sweep, and
// gratuitous-ARP cache poisoning (MITM). It is a real host (IP/MAC/ARP), so it
// extends ComputerConfig; the attack behaviour is generated, not user-typed.
export type AttackKind = "scan" | "sweep" | "arp-spoof";
export interface AttackerConfig extends ComputerConfig {
  attackTarget?: string;   // scan target IP, or a sweep subnet/host
  attacks?: AttackKind[];  // which behaviours are enabled (autonomous on Play)
  spoofIp?: string;        // the IP to impersonate in an ARP-spoof (default: the gateway)
  attackLog?: string[];    // last run's findings (runtime; not persisted)
}

// One PAT (overload) translation: an inside flow mapped onto the router's
// outside interface address. `insidePort`/`outsidePort` hold the TCP source
// port, the ICMP sequence, or the DNS transaction id used as the flow identifier.
export interface NatEntry {
  protocol: "icmp" | "tcp" | "udp";
  insideIp: string;
  insidePort: number;
  outsideIp: string;
  outsidePort: number;
  destIp: string;
  destPort?: number;   // the remote endpoint's port (TCP and UDP) — matched on return so an unsolicited inbound to the PAT port from a different port is not let in (R72)
  lastStep?: number;   // runtime: the sim step a frame last created/used this entry (inspector flash, issue #2); not serialised
}

// One thing a router's PAT did to a packet DURING A RUN: it source-translated
// an inside address onto its outside one on the way out, or restored the inside
// address on a reply. A fact about that run's traffic (sim.natEvents,
// SimResult.nat) — unlike `natTranslations`, the router's table, which keeps
// entries from earlier runs. A scenario's `nat` goal reads these.
export interface NatEvent {
  routerId: string;
  kind: "translated" | "restored";
  protocol: NatEntry["protocol"];
  insideIp: string;
  insidePort: number;    // with outsidePort: which translation this is — a TCP / UDP port, or the ICMP echo sequence
  outsideIp: string;
  outsidePort: number;
  destIp: string;
  destPort?: number;     // TCP and UDP
}

// A static destination-NAT (port-forward): an outside-facing IP:port is
// published to an inside server. `ip nat inside source static tcp …`.
export interface PortForward {
  proto: "tcp";
  outsideIp: string;
  outsidePort: number;
  insideIp: string;
  insidePort: number;
}

export interface RouterConfig {
  ethernetPorts: number;
  serialPorts: number;
  // Placement archetype (teaching role): a "border"/edge router faces the
  // outside (the natural place for NAT + a firewall), an "internal"/core router
  // does interior forwarding only. Cosmetic + a default NAT-marking convenience;
  // absent = a plain (internal) router.
  role?: "border" | "internal";
  interfaces: RouterInterface[];
  staticRoutes?: StaticRoute[];
  rip?: RipConfig;
  ospf?: OspfConfig;
  natTranslations?: NatEntry[];   // live PAT table (interfaces carry natRole marks)
  portForwards?: PortForward[];   // static destination-NAT (port-forwarding) rules
  rules?: FirewallRule[];         // netfilter INPUT/FORWARD rules (always available)
  policy?: Record<string, "accept" | "drop">;
  ruleLang?: RuleLang;            // which language the shell view / form / export speak
}

export interface LanConfig {
  anchorId?: string;
  members: string[];
  absorbedLans?: string[];
}

// A workstation group (`type: "group"`) reuses `members`: the ids of the
// ordinary PCs it stands for on the canvas, in order. Nothing else is stored —
// the aggregate line to each switch is derived from the members' real cables
// (`syncView` in devices.ts).

// A transparent inline firewall: a 2-port node that bridges ARP and filters
// IPv4 on the FORWARD chain (first match wins, else the chain policy). Matches
// L3 fields plus TCP and UDP destination ports (`-p tcp --dport`, `-p udp --dport`). See
// docs/src/firewall.md.
export type FirewallTarget = "accept" | "drop" | "reject";
// The rule language a firewall/router presents its one netfilter ruleset in.
// Both front doors (the `iptables` and `nft` shells) always parse into the same
// FirewallRule model; this only picks the native-view, add-rule-form and script
// export dialect. Default (absent) is iptables. See docs/src/firewall.md.
export type RuleLang = "iptables" | "nftables";
// Connection-tracking state (netfilter conntrack). The model assigns only "new"
// (first packet of a flow) and "established" (return traffic of a flow we let
// out); "related"/"invalid" parse in a rule but are never assigned (a documented
// simplification — see docs/src/firewall.md).
export type ConnState = "new" | "established" | "related" | "invalid";
export interface FirewallRule {
  chain: string;                              // "forward" (v1); "input"/"output" reserved
  target: FirewallTarget;
  protocol?: "icmp" | "udp" | "tcp" | "all";  // default "all"
  src?: string;                               // IPv4 or CIDR
  dst?: string;                               // IPv4 or CIDR
  icmpType?: string;                          // e.g. "echo-request"
  dport?: number;                             // destination port (with protocol "tcp" or "udp")
  states?: ConnState[];                       // -m state --state / -m conntrack --ctstate
  rejectWith?: string;                        // REJECT response, e.g. "tcp-reset" | "icmp-port-unreachable"
}
// A tracked connection (one per device, runtime only). The "original" direction
// is the first packet; a packet matching the swapped tuple is the reply.
export interface ConntrackEntry {
  proto: string;                              // "tcp" | "udp" | "icmp" | "other"
  srcIp: string; dstIp: string;
  srcPort: number; dstPort: number;
  established: boolean;                        // a reply has been seen
}
export interface FirewallConfig {
  ethernetPorts: number;
  rules: FirewallRule[];
  policy: Record<string, "accept" | "drop">;  // chain → default policy
  ruleLang?: RuleLang;                         // native-view / form / export dialect
}

// A hub is a layer-1 repeater — a "legacy" device. No MAC table, no VLANs, no
// management: it copies every incoming frame out all other ports.
export interface HubConfig {
  ethernetPorts: number;
}

// WiFi association fields. On an access point, `ssid` is the network it
// broadcasts; on a laptop, the network it is configured to join. `wifiPassword`
// is the optional WPA2 PSK — empty/undefined means an open network.
export interface WifiConfig {
  ssid?: string;
  wifiPassword?: string;
}

// MACsec (802.1AE) per-link key, keyed by the peer device id (so it's naturally
// per-link and uniform across device types). Either a static pre-shared `cak`
// (both ends must match for the link to secure), or `derive` — the key is
// bootstrapped from a successful 802.1X exchange on the link (MKA), so no PSK is
// configured and the link only secures after authentication. `mode` "must" drops
// traffic when the link can't be secured; "should" falls back to plaintext.
export interface MacsecConfig {
  macsec?: Record<string, { cak?: string; mode: "must" | "should"; derive?: boolean }>;
}

// Permissive superset (every field optional) so existing `device.config?.x`
// access sites compile unchanged, while typos and wrong field types are caught.
// The strict per-type interfaces above type the normalise layer and the
// asComputer/asSwitch/asRouter/asLan accessors.
export type DeviceConfig = Partial<ComputerConfig & ServerConfig & SwitchConfig & RouterConfig & FirewallConfig & HubConfig & WifiConfig & MacsecConfig & IdsConfig & AttackerConfig & LanConfig>;

export interface DragState {
  id: string;
  dx: number;
  dy: number;
  undoSnapshot: string | null;
}

export interface PanDragState {
  startX: number;
  startY: number;
  panX: number;
  panY: number;
}

export interface InspectorResizeState {
  startX: number;
  startWidth: number;
}

export interface Device {
  id: string;
  type: DeviceType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  config: DeviceConfig;
  hidden?: boolean;
  poweredOff?: boolean;
  collapsedBy?: string;
}

export interface FrameHistoryEntry {
  step: number;
  frame: EthernetFrame;
  fromDeviceId: string;
  toDeviceId: string;
  timestamp: number;
}

export interface Link {
  id: string;
  from: string;
  to: string;
  name?: string;       // user-given name; unnamed links derive "A ↔ B" (linkName in devices.ts)
  wireless?: boolean;  // a WiFi association (laptop ↔ access point) rather than a cable
  dot1xAuthorized?: boolean; // an 802.1X `auto` port that has authenticated its supplicant (data allowed)
  stpBlocked?: boolean; // a Spanning Tree alternate port blocks data on this link (derived by stp.ts; not serialised)
  shutdown?: boolean;  // administratively down — present in the topology but carries no traffic
  bandwidth?: number;  // capacity in Mbps (the streams sim's input; metadata in packet mode)
  latency?: number;    // ms — slows this link's transit animation (a far/WAN link crawls)
  loss?: number;       // % drop probability applied per forwarded traversal (animated runs only)
  fromPort?: number;   // 1-based port number on the "from" device
  toPort?: number;     // 1-based port number on the "to" device
  hidden?: boolean;
  collapsedBy?: string;
  proxy?: boolean;
  frameHistory?: FrameHistoryEntry[];
}

// A serialised topology (the JSON export shape). Device/link config sub-objects
// are type-specific and re-normalised on load, so they stay loosely typed.
export interface SerialisedDevice {
  id: string;
  type: DeviceType;
  name: string;
  x: number;
  y: number;
  hidden?: boolean;
  poweredOff?: boolean;
  collapsedBy?: string;
  config?: Record<string, unknown>;
}
export interface SerialisedLink {
  from: string;
  to: string;
  name?: string;
  wireless?: boolean;   // a laptop ↔ access-point association (drawn dotted; not an ethernet port)
  shutdown?: boolean;
  bandwidth?: number;
  latency?: number;
  loss?: number;
  fromPort?: number;
  toPort?: number;
  hidden?: boolean;
  collapsedBy?: string;
  proxy?: boolean;
}
export interface SerialisedTopology {
  version: number;
  devices: SerialisedDevice[];
  links: SerialisedLink[];
}

export interface ConfigStore {
  version: number;
  configs: Record<string, string>;   // name → the saved network as JSON text (a snapshot; never a live object — D01)
}

// --- Frame-level simulation types ---

export interface ArpPayload {
  type: "arp";
  operation: "request" | "reply";
  senderMac: string;
  senderIp: string;
  targetMac: string;
  targetIp: string;
}

// The embedded original datagram of an ICMP error (types 11/3). Real ICMP
// carries the original IP header + first 8 bytes — enough to identify the flow
// the error refers to; this is the sim's equivalent. It is what lets a NAT
// router match the error to a translation and deliver it to the inside sender
// (traceroute from behind NAT depends on it).
export interface IcmpOriginal {
  srcIp: string;
  dstIp: string;
  proto: "icmp" | "tcp" | "udp";
  flowId: number;    // the icmp echo sequence, or the tcp / udp source port
  dstPort?: number;  // tcp / udp: the destination port (absent for icmp)
}

export interface IcmpPayload {
  type: "icmp";
  icmpType: 8 | 0 | 11 | 3;   // 8 = echo request, 0 = echo reply, 11 = time exceeded, 3 = dest unreachable
  code?: number;              // type 3: 3 = port unreachable (a closed UDP port, or a REJECT rule's default)
  sequence: number;
  original?: IcmpOriginal;    // errors (11/3) carry the offending datagram's summary
}

export type TcpFlags = "syn" | "syn-ack" | "ack" | "fin-ack" | "rst" | "rst-ack";

export interface TcpPayload {
  type: "tcp";
  srcPort: number;
  dstPort: number;
  flags: TcpFlags;
  seq: number;       // the first octet's sequence number (32 bits)
  ack: number;       // the next one expected; means nothing unless the flags include ACK
  window: number;    // how many more octets the sender can take
  data: string;      // octets, one character (0–255) each (transport/wire.ts)
  note?: TcpNoteOnWire;
}

// What the simulator writes beside a segment, for the reader only: nothing that
// receives a segment may decide anything by it. It crosses routers and NAT with
// the segment, which is how the far end of a connection is recognised when a
// result is reported.
export interface TcpNoteOnWire {
  by: string;          // the device that sent it (a firewall that answers for another device leaves this out)
  conn?: string;       // the connection, at the end that sent it
  iss?: number;        // the initial sequence numbers, to show relative ones
  irs?: number;
  again?: boolean;     // a retransmission
  piece?: string;      // "syn", "ack:1", "data:2", … on its first sending: what `lose` names
}

// How a run's own connection is to be made (console `stream`, `lose`): kept
// with the run, never with the network.
export interface ConnectionPlan {
  text?: string;       // octets to send (mode "stream")
  srcPort?: number;    // the client's port, when it was chosen (`nc -p`)
  mss?: number;        // the most data the client puts in one segment
  // Pieces to lose once each: from the client "syn", "ack:1", "data:2", "fin";
  // from the server "syn-ack", "server-ack:1", "reply:1", "server-fin". No
  // number means the first, and ":all" every one, retransmissions included.
  lose?: string[];
  talk?: "tcp" | "udp";   // a live run (mode "live"): what its first `nc` speaks
}

// An HTTP/1.1 message as read from the octets of a TCP stream, or from one
// segment of it (services/http.ts) — a GET request or its response.
export interface HttpInfo {
  kind: "request" | "response";
  method?: string;       // request: "GET"
  path?: string;         // request: "/"
  host?: string;         // request: the Host header
  status?: number;       // response: 200 / 404
  statusText?: string;   // response: "OK" / "Not Found"
  title?: string;        // response: the served page's one-line body
}

export interface DhcpPayload {
  type: "dhcp";
  messageType: "discover" | "offer" | "request" | "ack";
  transactionId: string;
  clientMac: string;
  assignedIp?: string;
  prefixLength?: number;  // subnet-mask option carried in Offer/ACK
  gatewayIp?: string;
  serverIp?: string;
  requestedIp?: string;
  dnsServerIp?: string;   // DNS-server option (6) carried in Offer/ACK
}

// A DNS exchange over UDP/53: one question (an A-record name), one answer
// (the address, or null = NXDOMAIN). `id` is the transaction identifier: the
// client matches the answer to its question by it, and nothing on the path
// changes it — a NAT router rewrites the datagram's source port, not this.
export interface DnsPayload {
  type: "dns";
  op: "query" | "response";
  id: number;
  name: string;
  address: string | null;
}

/** A client's open lookup: the socket it was sent from and what was asked. An
 *  answer is taken only from the nameserver asked, back to this port, with this
 *  id and name — a datagram that fails any of them answers some other query. */
export interface DnsQueryRecord {
  serverIp: string;
  srcPort: number;
  id: number;
  name: string;
  answered?: boolean;   // the first matching answer closes it
}

// ── OSPF packets (IP protocol 89) ────────────────────────────────────────────
// The five OSPF packet types, as they cross the wire in an animated `ospf` run
// (handlers/ospf.ts). Routes are still computed from the configuration
// (ospf.ts) — these packets are the picture of HOW a link-state database comes
// to be shared, not what the routing table is built from.

/** What kind of link-state advertisement: a router's own links (type 1), an
 *  area border router's summary of a network in another area (type 3), or an
 *  external route — here the originated default (type 5). */
export type OspfLsaKind = "router" | "summary" | "external";

/** One link in a router LSA: a network the router is on, and what it costs. */
export interface OspfLsaLink {
  network: string;        // "10.0.12.0/24"
  cost: number;
  neighbours: string[];   // router ids heard on that network (empty = a stub network)
}

/** The header that identifies one instance of an LSA — all a database
 *  description, a request or an acknowledgement carries. */
export interface OspfLsaHeader {
  kind: OspfLsaKind;
  id: string;           // link-state id: the router id (router LSA), or the network advertised
  advRouter: string;    // the router that originated it
  area: number | null;  // the area it floods in; null = the whole OSPF domain (external)
  seq: number;          // instance number: a higher one replaces a lower one
}

/** A whole LSA — a header plus its body. Only a link-state update carries these. */
export interface OspfLsa extends OspfLsaHeader {
  links?: OspfLsaLink[];   // router LSA
  metric?: number;         // summary / external LSA
}

export interface OspfPayload {
  type: "ospf";
  packet: "hello" | "dbd" | "lsr" | "lsu" | "lsack";
  routerId: string;        // the sender
  area: number;            // the area of the interface it left by
  // Hello
  network?: string;        // the sender's subnet on this interface (address + mask)
  neighbours?: string[];   // router ids the sender has heard on this interface
  dr?: string;             // designated router / backup, as interface addresses ("0.0.0.0" = none yet)
  bdr?: string;
  // Database description
  init?: boolean;          // I: the first packet of the exchange
  more?: boolean;          // M: more descriptions follow
  master?: boolean;        // MS: the sender claims to be master
  seq?: number;            // DD sequence number
  headers?: OspfLsaHeader[];   // database description, request, acknowledgement
  lsas?: OspfLsa[];        // link-state update
}

// ── RIP packets (UDP port 520) ───────────────────────────────────────────────
// RIPv2's two messages, as they cross the wire in an animated `rip` run
// (handlers/rip.ts). Routes are still computed from the configuration
// (runRipConvergence); this is the conversation that would carry them.

/** One route entry of a Response: a network and how many hops away the sender puts it for the receiver. */
export interface RipEntry {
  network: string;   // CIDR
  metric: number;    // 1–15 (16 = unreachable, never sent here)
}

export interface RipPayload {
  type: "rip";
  command: "request" | "response";
  // A Request asks for the whole table and carries no routes; a Response
  // carries the sender's routes (a full table, or only those that changed).
  routes: RipEntry[];
  triggered?: boolean;   // a Response sent because the table changed, not in answer to a Request
}

/** A UDP datagram: two ports, and one application message. UDP carries no
 *  connection, no sequence and no acknowledgement — each datagram stands alone. */
export interface UdpDatagram {
  type: "udp";
  srcPort: number;
  dstPort: number;
  body: UdpBody;
}
export type UdpBody = DnsPayload | DhcpPayload | RipPayload | BytesPayload;

/** Data with no protocol the simulator knows: what `nc -u` sends. */
export interface BytesPayload {
  type: "bytes";
  data: string;   // octets, one character (0–255) each, as in TcpPayload.data
}

/** The datagram a run is about (mode "udp"). */
export interface UdpSend {
  srcPort: number;
  dstPort: number;
  data: string;
  readBy: { device: string; program: string } | null;   // who took it; the sender is never told
}

/** The flow a host starts once a name it asked about has resolved. */
export type FollowOn = "ping" | "tcp" | "http" | "stream" | "udp" | "live";

export interface Ipv4Payload {
  type: "ipv4";
  srcIp: string;
  dstIp: string;
  ttl: number;
  protocol: number;   // 1 = ICMP, 6 = TCP, 17 = UDP (DHCP/DNS/RIP), 89 = OSPF
  payload: IcmpPayload | TcpPayload | UdpDatagram | OspfPayload;   // read a UDP message with applicationOf (transport/wire.ts)
}

// ── The animated RIP run's own state (mode "rip") ────────────────────────────
// What each router has learned *in this exchange*. Runtime only, built by
// buildRipEvents and dropped with the run; the routing table never reads it.

export interface RipRunRoute {
  network: string;
  metric: number;
  nextHop: string;   // the neighbour it was heard from
  iface: string;     // OUR interface it was heard on (split horizon keys on this)
}

export interface RipRunState {
  restart: string | null;                                    // device id of the one router restarting; null = every router starts cold
  routers: Record<string, Record<string, RipRunRoute>>;      // by device id, then by network
}

// ── The animated OSPF run's own state (mode "ospf") ──────────────────────────
// What each router knows *in this exchange*: the neighbours it has heard and
// how far each adjacency has got, and the LSAs it holds. Runtime only, built by
// buildOspfEvents and dropped with the run.

export type OspfNeighbourState = "init" | "2-way" | "exstart" | "exchange" | "loading" | "full";

export interface OspfRunNeighbour {
  routerId: string;
  name: string;            // the neighbour's device name, for log lines
  iface: string;           // OUR interface it was heard on
  ip: string;
  mac: string;
  state: OspfNeighbourState;
  master: boolean;         // are WE the master of this database exchange
  seq: number;             // the exchange's DD sequence number
  wanted: OspfLsaHeader[]; // LSAs the neighbour described that we still need
}

export interface OspfRunRouter {
  lsdb: Record<string, OspfLsa>;                   // by lsaKey
  neighbours: Record<string, OspfRunNeighbour>;    // by `${iface}|${routerId}`
}

export interface OspfRunState {
  restart: string | null;                    // device id of the one router restarting; null = every router starts cold
  routers: Record<string, OspfRunRouter>;    // by device id
}

// An 802.11 management / EAPOL frame exchanged between a laptop and its access
// point when it joins: discovery (probe), open-system authentication, the
// association, and — on a secured network — the WPA2 4-way key handshake.
export type Dot11Subtype =
  | "probe-req" | "probe-resp"
  | "auth-req" | "auth-resp"
  | "assoc-req" | "assoc-resp"
  | "eapol-start" | "eapol-m1" | "eapol-m2" | "eapol-m3" | "eapol-m4"
  | "deauth";   // the AP rejects the client (e.g. a WPA2 key mismatch — wrong password)

export interface Dot11Payload {
  type: "dot11";
  subtype: Dot11Subtype;
  ssid: string;
}

// An 802.1X port-authentication frame: EAP over LAN between the supplicant (host)
// and authenticator (switch port), and RADIUS between the authenticator and the
// authentication server. One reactive exchange, three roles.
export type Dot1xSubtype =
  | "eapol-start" | "eap-req-id" | "eap-resp-id"
  | "radius-request" | "radius-accept" | "radius-reject"
  | "eap-success" | "eap-failure";

export interface Dot1xPayload {
  type: "dot1x";
  subtype: Dot1xSubtype;
  identity?: string;   // the supplicant identity, carried through the exchange
  // The initiating host's MAC — the session key. Identities need not be unique;
  // correlating by identity alone validated one host's password and authorised
  // another host's port.
  supplicantMac?: string;
}

// A Spanning Tree (802.1D) BPDU exchanged between bridges. A Configuration BPDU
// carries the sender's view of the tree: the root it knows, its cost to that
// root, its own bridge and port id, and how old that news is. That is all a
// bridge ever learns of the network. A Topology Change Notification carries
// nothing but its kind. Real BPDUs are LLC-encapsulated to the bridge group
// address 01:80:C2:00:00:00 with no EtherType; we keep that faithful
// destination MAC and tag the frame with a sentinel EtherType (0x0802).
export type BpduPayload = ConfigBpdu | { type: "bpdu"; flavour: "tcn" };
export interface ConfigBpdu {
  type: "bpdu";
  flavour: "config";
  rootId: string;              // the root bridge id this BPDU advertises
  bridgeId: string;            // the sending bridge's id
  rootCost: number;            // the sending bridge's cost to the root
  portId: string;              // the sending port (e.g. "Ethernet2")
  // Times in ms. Absent on a capture saved before BPDUs carried them.
  messageAge?: number;         // since the root sent this news (+1 s for each bridge that passed it on)
  maxAge?: number;
  helloTime?: number;
  forwardDelay?: number;
  topologyChange?: boolean;    // forget learnt addresses
  topologyChangeAck?: boolean; // your notification arrived
}

export interface EthernetFrame {
  id: string;
  srcMac: string;
  dstMac: string;
  etherType: 0x0806 | 0x0800 | 0x888e | 0x0802;   // ARP, IPv4, 802.11/EAPOL/802.1X, or STP (BPDU sentinel)
  vlanTag: number | null;
  payload: ArpPayload | Ipv4Payload | Dot11Payload | Dot1xPayload | BpduPayload;
}

export interface SimEvent {
  type: "frame_arrive";
  frame: EthernetFrame;
  deviceId: string;
  fromDeviceId: string | null;
  linkId: string | null;
}

export interface ActiveTransit {
  frame: EthernetFrame;
  linkId: string;
  fromDeviceId: string;
  toDeviceId: string;
  progress: number;
  startTime: number;
  latencyFactor?: number;  // multiplies this dot's crossing time (per-link latency); 1 = normal
  silent?: boolean;        // a "silent" ARP/DHCP/DNS frame: delivered instantly, not drawn or captured
  prevFrame?: EthernetFrame;  // the frame this hop was derived from — for the callout's rewrite diff (issue #2)
  why?: ExplainLine[];        // the sender's reasons for this frame — carried onto its CaptureEntry
  cause?: number;             // capture `no` of the frame the sender was handling
  due?: { sent: number; lands: number };  // in a run with a clock (spanning tree): when it left and lands, in virtual ms
}

// One reason a device gave for what it did, as the "Why?" view shows it
// (explain.ts): who said it, the log line's kind (for its tone), and the text.
export interface ExplainLine { device: string; kind: string; text: string }

export interface SimLogEntry {
  step: number;
  deviceId: string;
  deviceName: string;
  action: string;
  kind: string;    // "sim-arp" | "sim-icmp" | "sim-learn" | "sim-forward" | "sim-drop"
  summary: string;
}

// One row of the Wireshark-style packet list: a frame captured as it crossed
// a wire (one entry per link traversal, like a capture point on every cable).
// The network a run ran on, as far as explaining the run later needs it. One
// object per run, shared by all its capture entries, so it lives exactly as
// long as they do.
export interface RunRecord {
  names: ReadonlyMap<string, string>;   // device id → its name when the run began
  edits: number;                        // editCount() then
}

export interface CaptureEntry {
  no: number;        // 1-based capture number (Wireshark's "No.")
  step: number;      // simulation step it was delivered on
  frame: EthernetFrame;
  fromDeviceId: string;
  toDeviceId: string;
  linkId: string;
  macsec?: boolean;  // traversed a MACsec-secured link — shown encrypted in the packet list
  // The "Why?" data (explain.ts), filled as the run goes and kept with the
  // entry so a saved capture explains itself too:
  why?: ExplainLine[];      // what the sender logged while deciding to send this frame
  outcome?: ExplainLine[];  // what the receiver logged while handling it
  cause?: number;           // capture `no` of the frame whose arrival made the sender act
  run?: RunRecord;
  at?: number;              // when it landed, in virtual ms from the start of the run (spanning-tree runs)
}

// The kind of run a simulation is — one name for the union both run entry
// points (startSimulation / runSimulationHeadless) take.
export type SimMode = SimulationState["mode"];

export interface SimulationState {
  status: "idle" | "running" | "paused" | "done";
  mode: "ping" | "dhcp" | "tcp" | "dns" | "http" | "associate" | "dot1x" | "stp" | "ospf" | "rip" | "attack" | "stream" | "udp" | "live";
  events: SimEvent[];
  log: SimLogEntry[];
  capture: CaptureEntry[];   // packet list (animated runs only; capped)
  // The frames of a TRACED headless run — the same rows the packet list would
  // hold, kept only so `why` can explain a console `run` (explain.ts). Null
  // unless the run asked for it; never shown in the packet list.
  trace: CaptureEntry[] | null;
  run: RunRecord | null;     // what this run's entries are recorded with; null for an unrecorded (untraced headless) run
  transits: ActiveTransit[];
  pendingArp: Record<string, EthernetFrame[]>;
  speed: number;
  autoPlay: boolean;
  stepIndex: number;
  originDeviceId: string | null;
  pingTargetIp: string | null;
  pingSuccess: boolean;
  pingTtl: number;
  pingResponderIp: string | null;   // who answered (echo reply, or a router's TTL-exceeded)
  // WHICH device answered the flow, as distinct from the address it answered
  // from: `answeredBy` is the device that last sent an answer to the flow's
  // request (an Echo Reply, a SYN-ACK, a RST from its own closed port, an HTTP
  // response); `responderId` is that device once the origin has accepted the
  // answer — null until the flow succeeds — and `refusedBy` that device once the
  // origin has been refused (null when a firewall's REJECT did the refusing). The origin itself, for an address of its own. A goal that names a
  // device compares this (scenarios.ts): an address can be held by anyone.
  answeredBy: string | null;
  responderId: string | null;
  refusedBy: string | null;
  pingTimeExceeded: boolean;         // the last answer was an ICMP Time-Exceeded
  pingUnreachableFrom: string | null; // who answered with an ICMP Destination Unreachable (a REJECT), if anyone
  tcp: TcpRun;                       // every TCP connection of the run, at both ends, and what the origin's came to
  udp: UdpSend | null;               // the datagram this run sends (mode "udp")
  talks: Talk[] | null;              // who is typing to whom (mode "live"); null in every other run
  clock: RunClock | null;            // virtual time, in the runs that have timers (TCP); null in the others
  tcpSuccess: boolean;               // three-way handshake completed at BOTH ends (modes "tcp", "http", "stream")
  tcpRefused: boolean;               // destination answered RST (port closed)
  tcpTargetPort: number | null;
  // HTTP (mode "http"): the GET path, and the response once it arrives.
  httpPath: string;
  httpSuccess: boolean;              // a 2xx response came back
  httpStatus: number | null;        // the response status code
  httpStatusText: string | null;
  httpServerTitle: string | null;   // the served page's one-line body
  headless: boolean;                 // running synchronously (no animation / terminal output)
  dnsName: string | null;            // name being resolved (DNS flows and ping/tcp/http-by-name)
  dnsQuery: DnsQueryRecord | null;   // the query this run's client sent on the wire: what an answer must match
  dnsResolvedIp: string | null;      // the answer, once the DNS response arrives
  resolveThen: FollowOn | null; // follow-on flow the origin starts after resolution
  dhcpOfferTaken: boolean;           // client accepted an Offer (ignore competing servers)
  dhcpSuccess: boolean;
  dhcpAssignedIp: string | null;
  dhcpAssignedGateway: string | null;
  wifiAssociated: boolean;           // the 802.11 association handshake completed (mode "associate")
  dot1xAuthorized: boolean;          // the 802.1X EAP exchange authorised the port (mode "dot1x")
  // Why the 802.1X login failed, stated by the handler that decided it (the
  // port is force-unauthorized, no RADIUS server, Access-Reject). Reset each
  // run; the post-mortem puts it in `diagnosis`.
  dot1xFailure: string | null;
  // Why an 802.11 association failed, stated by the AP that rejected it (a
  // probe whose SSID is not the one it broadcasts). Reset each run; the
  // post-mortem puts it in `diagnosis`, like dot1xFailure.
  wifiFailure: string | null;
  // Why the origin could not send the flow its own DNS service had resolved a
  // name for: no cable can carry it (engine openWith). Every other flow is
  // refused for this by its builder. Reset each run; the post-mortem puts it in
  // `diagnosis`.
  originBlocked: string | null;
  // The animated OSPF exchange's state (mode "ospf"); null in every other run.
  ospfRun: OspfRunState | null;
  // The animated spanning-tree run (mode "stp"), with the live bridges in it;
  // null in every other run and once it is over. `stpOutcome` is what it came to.
  stpRun: StpRun | null;
  stpOutcome: StpOutcome | null;
  // The animated RIP exchange's state (mode "rip"); null in every other run.
  ripRun: RipRunState | null;
  stormDetected: boolean;            // a frame came back round a switching loop (no spanning tree), or the run hit the storm backstop
  // The run's post-mortem (finishSimulation): plain-language reasons the origin's
  // flow failed that no single step could state — an ARP nobody answered (its
  // queued frames never sent), a broadcast storm. Empty when the run met its
  // goal, except for a storm. Reset each run; also on SimResult.
  diagnosis: string[];
  // Why ARP frames were dropped on the way this run, keyed by the address being
  // resolved (a request's targetIp, a reply's senderIp): the data-gate, shut-cable,
  // powered-off and loss reasons the post-mortem quotes instead of guessing "is
  // the address right?". `atOwner` = the frame was headed to a device owning that
  // address (the drop that certainly mattered, not a flooded copy). Reset each run.
  arpDrops: Record<string, { reason: string; atOwner: boolean }[]>;
  // Red-team attack run (mode "attack") findings: open/closed scanned ports and
  // live hosts a sweep discovered. Reset each run; reported in finishSimulation.
  scanOpen: number[];
  scanClosed: number[];
  sweepLive: string[];
  arpPoisoned: string[];   // names of devices whose ARP cache an arp-spoof run poisoned; reset each run
  // Netfilter connection tracking, per filtering device (firewall/router), reset
  // each run — drives stateful `-m state` rule matching. deviceId → flow entries.
  conntrack: Record<string, ConntrackEntry[]>;
  // Active DNAT (port-forward) sessions, per router, reset each run — records the
  // outside client of each forwarded connection so the *return* leg is matched
  // precisely (not just any traffic from the inside server's port). deviceId → sessions.
  natEvents: NatEvent[];             // the PAT translations and restores this run made, in order (handlers/nat.ts)
  dnatSessions: Record<string, { clientIp: string; clientPort: number; insideIp: string; insidePort: number; outsideIp: string; outsidePort: number }[]>;
  // Link ids already noted as "loss ignored" this headless run — loss is
  // animated-only (checks stay deterministic), and the divergence is surfaced
  // once per link in the events log rather than silently skipped.
  lossNoted?: Set<string>;
  // Broadcast-storm evidence, reset each run: every (frame lineage, wire,
  // direction, IPv4 TTL) a frame has crossed. Seeing one again means a copy came
  // back round an L2 loop — the storm verdict, identical on both paths.
  loopTrace: Set<string>;
  // Steps this run that put frames on the wire — the storm backstop counts these.
  wireSteps: number;
}

// What a model-layer mutator tells its caller. The model does not decide how a
// result is shown: the canvas puts it on the status line, the console returns
// it, a script import counts it. (Mutators used to write `dom.modeLabel`
// themselves and return void, so console, script and API callers saw a bare
// "Linked" whatever had actually happened.)
export interface MutationResult {
  ok: boolean;          // false = nothing was changed
  error?: string;       // why not (when !ok)
  message?: string;     // what happened, in the learner's words (when ok)
  warnings: string[];   // it happened, but not quite as asked — each says what and why
}

// addLink's result: the cable (new or already there) and whether this call made it.
export interface LinkResult extends MutationResult {
  link?: Link;
  created: boolean;
}

export interface PortOption {
  name: string;
  port: number;
  available: boolean;
  connectedTo: string | null;
}

export interface PortSelectionState {
  fromId: string;
  toId: string;
  fromPorts: PortOption[];
  toPorts: PortOption[];
  selectedFrom: number | null;
  selectedTo: number | null;
  showFromPicker: boolean;
  showToPicker: boolean;
}

export interface AppState {
  tool: string;
  devices: Device[];
  links: Link[];
  selectedId: string | null;
  selectedLinkId: string | null;
  configuringId: string | null;
  linkStartId: string | null;
  pointer: Point | null;
  drag: DragState | null;
  panDrag: PanDragState | null;
  pan: Point;
  scale: number;
  theme: string;
  level: NetworkLevel;                   // learner level — which tools and scenarios are offered (levels.ts)
  inspectorWidth: number;
  inspectorResize: InspectorResizeState | null;
  terminal: TerminalSession;            // the active session (see TerminalSession)
  terminalSessions: TerminalSession[];  // open sessions, in tab order
  dock: DockState;
  console: ConsoleState;
  activeScenarioId: string | null;
  options: DisplayOptions;
  nameCounters: Record<DeviceType, number>;
  configStore: ConfigStore;
  undoStack: string[];
  redoStack: string[];
  inspectedFrame: EthernetFrame | null;  // click-a-packet: frame shown in the inspector
  inspectedCapture: CaptureEntry | null; // selected packet-list row: cross-links the wire + endpoints on the canvas
  savedCaptures: SavedCapture[];         // archived completed runs (for multi-run compare)
  isApplyingCompositeChange: boolean;
  // The faux-cursor tutorial is on screen. While it is, undo/redo are refused
  // (see undoBlockReason in state.ts) and the global shortcuts are gated.
  tutorialActive: boolean;
  simulation: SimulationState;
  portSelection: PortSelectionState | null;
}
