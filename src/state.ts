import { newTcpRun } from "./tcp-run";
import type { AppState, Device, DockTab, TerminalLine, TerminalSession } from "./types";
import { shiftToPositive } from "./normalise";
import { freshNameCounters } from "./device-registry";
import { physicalAdjacency, reach, endsBroadcastDomain } from "./topology";

export type SyncCallbacks = {
  render: () => void;
  syncPanel: () => void;
  syncTerminal: () => void;
  resizeCanvas: () => void;
  syncScenarioPanel: () => void;
  syncCoordReadout: () => void;
  syncOptionControls: () => void;
  recomputeStp: () => void;   // recompute the spanning tree for live canvas/inspector display (also runs at sim start); link changes reach it through linksChanged()
  syncSimLog: () => void;     // rebuild the sim-log dock pane (packet list / event log)
  // The engine's own run teardown (stops the animation loop, boot queue, transport
  // pill, queues, conntrack). Bridged because state.ts cannot import engine.ts;
  // every path that replaces the topology under a live run calls this first.
  stopSimulation?: () => void;
  // Redraw the dock chrome (tab strip, pane visibility) after showDock changes
  // it. Bridged so the engine can open the Sim Log without importing the dock.
  syncDock?: () => void;
  // Bring the port-picker dialog in line with state.portSelection (closes it
  // when the selection is gone). Bridged: state.ts cannot import the dialog.
  syncPortPicker?: () => void;
};

// Available colour themes. The id is written to `<html data-theme>` and matched
// by a CSS block in styles.css; the first entry is the default (applied at boot).
export interface ThemeOption { id: string; label: string }
export const THEMES: ThemeOption[] = [
  { id: "warm-light", label: "Warm Light" },
  { id: "dark", label: "Dark" },
  { id: "blueprint", label: "Blueprint" },
];
export const DEFAULT_THEME = THEMES[0].id;

let _cb: SyncCallbacks;

export function registerCallbacks(cb: SyncCallbacks) {
  _cb = cb;
}

export function sync(): SyncCallbacks {
  return _cb;
}

// ── Fresh pieces of state ─────────────────────────────────────────────────────
// The app's initial state is built from these, and so is the tests' baseline
// (tests/helpers.ts resetState) — one definition of "default". The test reset
// used to carry its own hand-written copy of the simulation literal, cast `as
// any`, which had drifted from the real one (a different autoPlay, a dozen
// missing fields), and it left options, name counters and the pinned seed
// alone, so one test file's settings leaked into the next (review R113).
// Function declarations (hoisted), because `state` below is built from them.

export function freshOptions(): AppState["options"] {
  return {
    showDeviceNames: true,
    showIpAddresses: true,
    showMacAddresses: true,
    packetCallouts: false,
    networkPanelOpen: false,
    autoDhcp: false,
    apipaFallback: false,
    securityTrack: true,
    silentArp: false,
    silentDhcp: false,
    silentDns: false,
    silentWifi: false,
    silentStp: false,
    silentOspf: false,
    silentRip: false,
    instantDns: true,
    autosave: true
  };
}

export function freshDockState(): AppState["dock"] {
  return {
    open: false,
    activeTab: "terminal",
    height: 280,
    logView: "packets",
    logFilter: { protocols: [], device: "", expr: "" },
    captureView: "live",
    compareBaseId: ""
  };
}

export function freshSimulationState(): AppState["simulation"] {
  return {
    status: "idle",
    mode: "ping",
    events: [],
    log: [],
    capture: [],
    trace: null,
    run: null,
    transits: [],
    pendingArp: {},
    tcp: newTcpRun(),
    udp: null,
    talks: null,
    clock: null,
    speed: 1000,
    autoPlay: true,
    stepIndex: 0,
    originDeviceId: null,
    pingTargetIp: null,
    pingSuccess: false,
    pingTtl: 64,
    pingResponderIp: null,
    answeredBy: null,
    responderId: null,
    refusedBy: null,
    pingTimeExceeded: false,
    pingUnreachableFrom: null,
    tcpSuccess: false,
    tcpRefused: false,
    tcpTargetPort: null,
    httpPath: "/",
    httpSuccess: false,
    httpStatus: null,
    httpStatusText: null,
    httpServerTitle: null,
    headless: false,
    dnsName: null,
    dnsQuery: null,
    dnsResolvedIp: null,
    resolveThen: null,
    dhcpOfferTaken: false,
    dhcpSuccess: false,
    dhcpAssignedIp: null,
    dhcpAssignedGateway: null,
    wifiAssociated: false,
    dot1xAuthorized: false,
    dot1xFailure: null,
    ospfRun: null,
    stpRun: null,
    stpOutcome: null,
    ripRun: null,
    wifiFailure: null,
    originBlocked: null,
    stormDetected: false,
    diagnosis: [],
    arpDrops: {},
    scanOpen: [],
    scanClosed: [],
    sweepLive: [],
    arpPoisoned: [],
    conntrack: {},
    natEvents: [],
    dnatSessions: {},
    loopTrace: new Set(),
    wireSteps: 0
  };
}

export const state: AppState = {
  tool: "select",
  devices: [],
  links: [],
  selectedId: null,
  selectedLinkId: null,
  configuringId: null,
  linkStartId: null,
  pointer: null,
  drag: null,
  panDrag: null,
  pan: { x: 0, y: 0 },
  scale: 1,
  theme: DEFAULT_THEME,
  level: "advanced",
  inspectorWidth: 320,
  inspectorResize: null,
  terminal: {
    deviceId: null,
    mode: "exec",
    interfacePeerId: null,
    interfaceVlanTag: null,
    interfaceName: null,
    lines: [],
    history: [],
    historyIndex: -1
  },
  terminalSessions: [],
  dock: freshDockState(),
  console: {
    lines: [],
    history: [],
    historyIndex: -1
  },
  activeScenarioId: null,
  options: freshOptions(),
  nameCounters: freshNameCounters(),
  configStore: freshConfigStore(),
  undoStack: [],
  redoStack: [],
  inspectedFrame: null,
  inspectedCapture: null,
  savedCaptures: [],
  isApplyingCompositeChange: false,
  tutorialActive: false,
  simulation: freshSimulationState(),
  portSelection: null
};

// The networks kept by `save <name>`. Keyed by names learners choose, so it has
// no prototype: `__proto__` is a name like any other (review R9).
export function freshConfigStore(): AppState["configStore"] {
  return { version: 1, configs: Object.create(null) };
}

// A blank terminal session. `deviceId: null` is the detached placeholder shown
// when no device terminal is attached (or an open attempt failed).
export function freshTerminalSession(deviceId: string | null = null): TerminalSession {
  return {
    deviceId,
    mode: "exec",
    interfacePeerId: null,
    interfaceVlanTag: null,
    interfaceName: null,
    lines: [],
    history: [],
    historyIndex: -1,
  };
}

// ── Terminal sessions and the dock, as data ───────────────────────────────────
// A session's scrollback and the dock's open/active-tab are plain state. These
// three helpers let any layer write to them — the engine reports a run's result
// into the origin device's session and opens the Sim Log when a run starts —
// without importing the terminal UI (which imports the engine: that pair was
// the import cycle engine.ts sat in the middle of).

// The session attached to a device, if one is open.
export function sessionFor(deviceId: string | null | undefined): TerminalSession | undefined {
  if (!deviceId) return undefined;
  return state.terminalSessions.find(s => s.deviceId === deviceId);
}

// Append a line to a session's scrollback (capped at 120 lines).
export function appendSessionLine(session: TerminalSession, line: TerminalLine): void {
  session.lines.push(line);
  if (session.lines.length > 120) session.lines.splice(0, session.lines.length - 120);
}

// Open the dock on a pane, then redraw its chrome through the bridge.
export function showDock(tab: DockTab): void {
  state.dock.open = true;
  state.dock.activeTab = tab;
  sync().syncDock?.();
}

// Drop terminal sessions (all of them, or those for the given device ids) and
// repair the active pointer/dock. Lives here so devices.ts and config.ts can
// clean up without importing the terminal layer.
export function dropTerminalSessions(deviceIds: string[] | null = null): void {
  const doomed = deviceIds === null
    ? new Set(state.terminalSessions.map(s => s.deviceId))
    : new Set(deviceIds);
  state.terminalSessions = state.terminalSessions.filter(s => !doomed.has(s.deviceId));
  if (doomed.has(state.terminal.deviceId)) {
    state.terminal = state.terminalSessions[state.terminalSessions.length - 1] ?? freshTerminalSession();
    if (state.terminalSessions.length === 0 && state.dock.activeTab === "terminal") {
      state.dock.open = false;
    }
  }
}

export const toolCopy: Record<string, [string, string]> = {
  select: ["Select and move devices", "Drag devices to arrange the network."],
  computer: ["Add client PC", "Click the canvas to place a client PC."],
  group: ["Add workstation group", "Click the canvas to place a group of PCs as one element, then connect it to a switch to cable them all."],
  laptop: ["Add laptop", "Click the canvas to place a WiFi laptop (associate it to an access point)."],
  kali: ["Add Kali PC", "Click the canvas to place a Kali Linux workstation — drive nmap / arpspoof by hand from its terminal."],
  server: ["Add server", "Click the canvas to place a server (DNS/DHCP via dnsmasq)."],
  "dns-server": ["Add DNS server", "Click the canvas to place a DNS server (dnsmasq — add A-records to resolve names)."],
  "dhcp-server": ["Add DHCP server", "Click the canvas to place a DHCP server (dnsmasq — set a dhcp-range to hand out addresses)."],
  "radius-server": ["Add RADIUS server", "Click the canvas to place a RADIUS server (the 802.1X authentication back-end — add user accounts)."],
  "web-server": ["Add web server", "Click the canvas to place a web server (listening on TCP/80)."],
  switch: ["Add switch", "Click the canvas to place a switch."],
  "managed-switch": ["Add managed switch", "Click the canvas to place a managed switch."],
  connect: ["Connect devices", "Click one device, then another to cable them (auto-picks free ports; Shift-click the second to choose ports)."],
  router: ["Add internal router", "Click the canvas to place an internal/core router (interior forwarding)."],
  "border-router": ["Add border router", "Click the canvas to place a border/edge router (faces the outside — pair it with NAT + a firewall)."],
  internet: ["Add internet", "Click the canvas to place the internet cloud — connect several routers (each on its own public subnet) and it routes between them by destination, presenting a default gateway to each."],
  firewall: ["Add firewall", "Click the canvas to place a firewall."],
  ids: ["Add IDS", "Click the canvas to place a Snort IDS sensor (cable it to a switch SPAN/monitor port)."],
  attacker: ["Add Red Team host", "Click the canvas to place a Red Team (Kali) host that launches simulated attacks against a target."],
  hub: ["Add hub", "Click the canvas to place a hub (a layer-1 repeater)."],
  "access-point": ["Add access point", "Click the canvas to place a WiFi access point (bridges associated laptops to the wired LAN)."],
  configure: ["Configure device", "Click a device to edit its static configuration."]
};

export const colors = {
  selected: "#f0b429"
};

export const defaultConfig = {
  version: 1,
  devices: [
    { id: "pc-a1", type: "computer", name: "PC-A1", x: -560, y: -300, config: { ipv4Address: "192.168.10.11", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:00:00:10:11" } },
    { id: "pc-a2", type: "computer", name: "PC-A2", x: -560, y: -150, config: { ipv4Address: "192.168.10.12", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:00:00:10:12" } },
    { id: "sw-a", type: "switch", name: "Access-SW-A", x: -360, y: -225, config: { managed: false, ethernetPorts: 8 } },
    { id: "pc-b1", type: "computer", name: "PC-B1", x: -560, y: 130, config: { ipv4Address: "192.168.10.21", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:00:00:10:21" } },
    { id: "pc-b2", type: "computer", name: "PC-B2", x: -560, y: 280, config: { ipv4Address: "192.168.10.22", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:00:00:10:22" } },
    { id: "sw-b", type: "switch", name: "Access-SW-B", x: -360, y: 205, config: { managed: false, ethernetPorts: 8 } },
    { id: "sw-core", type: "switch", name: "Core-SW", x: -80, y: -10, config: { managed: false, ethernetPorts: 8 } },
    { id: "router", type: "router", name: "Router", x: 210, y: -10, config: { interfaces: [
      { peerId: "sw-core", type: "ethernet", ipv4Address: "192.168.10.1" },
      { peerId: "sw-c", type: "ethernet", ipv4Address: "192.168.30.1" }
    ] } },
    { id: "pc-c1", type: "computer", name: "PC-C1", x: 540, y: -110, config: { ipv4Address: "192.168.30.11", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:00:00:30:11" } },
    { id: "pc-c2", type: "computer", name: "PC-C2", x: 540, y: 90, config: { ipv4Address: "192.168.30.12", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:00:00:30:12" } },
    { id: "sw-c", type: "switch", name: "Access-SW-C", x: 360, y: -10, config: { managed: false, ethernetPorts: 8 } }
  ],
  links: [
    { from: "pc-a1", to: "sw-a" },
    { from: "pc-a2", to: "sw-a" },
    { from: "pc-b1", to: "sw-b" },
    { from: "pc-b2", to: "sw-b" },
    { from: "sw-a", to: "sw-core" },
    { from: "sw-b", to: "sw-core" },
    { from: "sw-core", to: "router" },
    { from: "pc-c1", to: "sw-c" },
    { from: "pc-c2", to: "sw-c" },
    { from: "sw-c", to: "router" }
  ]
};

export const vlanRoasConfig = {
  version: 1,
  devices: [
    // Router with sub-interfaces for VLANs 10, 20, 30
    { id: "rtr", type: "router", name: "Router", x: 300, y: 0, config: {
      ethernetPorts: 4, serialPorts: 2,
      interfaces: [
        { peerId: "sw-core", type: "ethernet", ipv4Address: "192.168.10.1", vlanTag: 10 },
        { peerId: "sw-core", type: "ethernet", ipv4Address: "192.168.20.1", vlanTag: 20 },
        { peerId: "sw-core", type: "ethernet", ipv4Address: "192.168.30.1", vlanTag: 30 }
      ]
    }},
    // Core switch — all trunks
    { id: "sw-core", type: "switch", name: "Core-SW", x: 40, y: 0, config: {
      managed: true, ethernetPorts: 8,
      vlans: [{ id: 1, name: "default" }, { id: 10, name: "Sales" }, { id: 20, name: "Engineering" }, { id: 30, name: "Servers" }],
      portVlans: {},
      portModes: { Ethernet1: "trunk", Ethernet2: "trunk", Ethernet3: "trunk", Ethernet4: "trunk" },
      trunkNativeVlans: {},
      trunkAllowedVlans: {}
    }},
    // Edge switch A — VLAN 10
    { id: "sw-a", type: "switch", name: "Edge-SW-A", x: -250, y: -320, config: {
      managed: true, ethernetPorts: 8,
      vlans: [{ id: 1, name: "default" }, { id: 10, name: "Sales" }, { id: 20, name: "Engineering" }, { id: 30, name: "Servers" }],
      portVlans: { Ethernet2: 10, Ethernet3: 10 },
      portModes: { Ethernet1: "trunk" },
      trunkNativeVlans: {},
      trunkAllowedVlans: {}
    }},
    // Edge switch B — VLAN 20
    { id: "sw-b", type: "switch", name: "Edge-SW-B", x: -250, y: 0, config: {
      managed: true, ethernetPorts: 8,
      vlans: [{ id: 1, name: "default" }, { id: 10, name: "Sales" }, { id: 20, name: "Engineering" }, { id: 30, name: "Servers" }],
      portVlans: { Ethernet2: 20, Ethernet3: 20 },
      portModes: { Ethernet1: "trunk" },
      trunkNativeVlans: {},
      trunkAllowedVlans: {}
    }},
    // Edge switch C — VLAN 30 + trunk to unmanaged switch D
    { id: "sw-c", type: "switch", name: "Edge-SW-C", x: -250, y: 320, config: {
      managed: true, ethernetPorts: 8,
      vlans: [{ id: 1, name: "default" }, { id: 10, name: "Sales" }, { id: 20, name: "Engineering" }, { id: 30, name: "Servers" }],
      portVlans: { Ethernet2: 30, Ethernet3: 30 },
      portModes: { Ethernet1: "trunk", Ethernet4: "trunk" },
      trunkNativeVlans: {},
      trunkAllowedVlans: {}
    }},
    // Edge switch D — unmanaged (passes through VLAN 30 traffic transparently)
    { id: "sw-d", type: "switch", name: "Edge-SW-D", x: -520, y: 560, config: {
      managed: false, ethernetPorts: 8
    }},
    // PCs — VLAN 10 (Sales)
    { id: "pc-a1", type: "computer", name: "PC-A1", x: -520, y: -395, config: { ipv4Address: "192.168.10.11", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:0A:00:01:01" }},
    { id: "pc-a2", type: "computer", name: "PC-A2", x: -520, y: -245, config: { ipv4Address: "192.168.10.12", gatewayIpv4Address: "192.168.10.1", macAddress: "02:00:0A:00:01:02" }},
    // PCs — VLAN 20 (Engineering)
    { id: "pc-b1", type: "computer", name: "PC-B1", x: -520, y: -75, config: { ipv4Address: "192.168.20.11", gatewayIpv4Address: "192.168.20.1", macAddress: "02:00:14:00:01:01" }},
    { id: "pc-b2", type: "computer", name: "PC-B2", x: -520, y: 75, config: { ipv4Address: "192.168.20.12", gatewayIpv4Address: "192.168.20.1", macAddress: "02:00:14:00:01:02" }},
    // PCs — VLAN 30 (Servers) on Edge-SW-C
    { id: "pc-c1", type: "computer", name: "PC-C1", x: -520, y: 245, config: { ipv4Address: "192.168.30.11", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:1E:00:01:01" }},
    { id: "pc-c2", type: "computer", name: "PC-C2", x: -520, y: 395, config: { ipv4Address: "192.168.30.12", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:1E:00:01:02" }},
    // PCs — VLAN 30 (Servers) on Edge-SW-D (unmanaged)
    { id: "pc-d1", type: "computer", name: "PC-D1", x: -760, y: 460, config: { ipv4Address: "192.168.30.21", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:1E:00:02:01" }},
    { id: "pc-d2", type: "computer", name: "PC-D2", x: -760, y: 610, config: { ipv4Address: "192.168.30.22", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:1E:00:02:02" }},
    { id: "pc-d3", type: "computer", name: "PC-D3", x: -760, y: 760, config: { ipv4Address: "192.168.30.23", gatewayIpv4Address: "192.168.30.1", macAddress: "02:00:1E:00:02:03" }}
  ],
  links: [
    // Core-SW to Router (trunk)
    { from: "sw-core", to: "rtr" },
    // Core-SW to edge switches (trunk)
    { from: "sw-core", to: "sw-a" },
    { from: "sw-core", to: "sw-b" },
    { from: "sw-core", to: "sw-c" },
    // Edge-SW-A to PCs (access VLAN 10)
    { from: "sw-a", to: "pc-a1" },
    { from: "sw-a", to: "pc-a2" },
    // Edge-SW-B to PCs (access VLAN 20)
    { from: "sw-b", to: "pc-b1" },
    { from: "sw-b", to: "pc-b2" },
    // Edge-SW-C to PCs (access VLAN 30)
    { from: "sw-c", to: "pc-c1" },
    { from: "sw-c", to: "pc-c2" },
    // Edge-SW-C to Edge-SW-D (trunk carrying VLAN 30)
    { from: "sw-c", to: "sw-d" },
    // Edge-SW-D to PCs (unmanaged, transparently carries VLAN 30)
    { from: "sw-d", to: "pc-d1" },
    { from: "sw-d", to: "pc-d2" },
    { from: "sw-d", to: "pc-d3" }
  ]
};

export const routerMeshConfig = {
  version: 1,
  devices: [
    // ── Routers ──────────────────────────────────────────────────────
    // R1 — central hub, LAN on 192.168.1.0/24
    { id: "r1", type: "router", name: "R1", x: -80, y: -60, config: {
      ethernetPorts: 4, serialPorts: 4,
      interfaces: [
        { peerId: "sw1", type: "ethernet", ipv4Address: "192.168.1.1", macAddress: "02:a1:00:00:01:01" },
        { peerId: "r2",  type: "serial",   ipv4Address: "10.0.12.1",   macAddress: "02:a1:00:00:02:01" },
        { peerId: "r3",  type: "serial",   ipv4Address: "10.0.13.1",   macAddress: "02:a1:00:00:03:01" },
        { peerId: "r4",  type: "serial",   ipv4Address: "10.0.14.1",   macAddress: "02:a1:00:00:04:01" }
      ],
      staticRoutes: [
        { network: "192.168.2.0/24", nextHop: "10.0.12.2" },
        { network: "192.168.4.0/24", nextHop: "10.0.14.2" },
        { network: "10.0.25.0/24",   nextHop: "10.0.12.2" },
        { network: "10.0.34.0/24",   nextHop: "10.0.13.2" },
        { network: "10.0.45.0/24",   nextHop: "10.0.14.2" }
      ]
    }},
    // R2 — east, LAN on 192.168.2.0/24
    { id: "r2", type: "router", name: "R2", x: 380, y: -60, config: {
      ethernetPorts: 4, serialPorts: 4,
      interfaces: [
        { peerId: "sw2", type: "ethernet", ipv4Address: "192.168.2.1", macAddress: "02:a2:00:00:01:01" },
        { peerId: "r1",  type: "serial",   ipv4Address: "10.0.12.2",   macAddress: "02:a2:00:00:02:01" },
        { peerId: "r5",  type: "serial",   ipv4Address: "10.0.25.2",   macAddress: "02:a2:00:00:03:01" }
      ],
      staticRoutes: [
        { network: "192.168.1.0/24", nextHop: "10.0.12.1" },
        { network: "192.168.4.0/24", nextHop: "10.0.25.5" },
        { network: "10.0.13.0/24",   nextHop: "10.0.12.1" },
        { network: "10.0.14.0/24",   nextHop: "10.0.12.1" },
        { network: "10.0.34.0/24",   nextHop: "10.0.12.1" },
        { network: "10.0.45.0/24",   nextHop: "10.0.25.5" }
      ]
    }},
    // R3 — southwest, transit-only
    { id: "r3", type: "router", name: "R3", x: -300, y: 180, config: {
      ethernetPorts: 4, serialPorts: 4,
      interfaces: [
        { peerId: "r1", type: "serial", ipv4Address: "10.0.13.2", macAddress: "02:a3:00:00:01:01" },
        { peerId: "r4", type: "serial", ipv4Address: "10.0.34.3", macAddress: "02:a3:00:00:02:01" }
      ],
      staticRoutes: [
        { network: "192.168.1.0/24", nextHop: "10.0.13.1" },
        { network: "192.168.2.0/24", nextHop: "10.0.13.1" },
        { network: "192.168.4.0/24", nextHop: "10.0.34.4" },
        { network: "10.0.12.0/24",   nextHop: "10.0.13.1" },
        { network: "10.0.14.0/24",   nextHop: "10.0.13.1" },
        { network: "10.0.25.0/24",   nextHop: "10.0.13.1" },
        { network: "10.0.45.0/24",   nextHop: "10.0.34.4" }
      ]
    }},
    // R4 — south, LAN on 192.168.4.0/24
    { id: "r4", type: "router", name: "R4", x: 80, y: 280, config: {
      ethernetPorts: 4, serialPorts: 4,
      interfaces: [
        { peerId: "sw4", type: "ethernet", ipv4Address: "192.168.4.1", macAddress: "02:a4:00:00:01:01" },
        { peerId: "r1",  type: "serial",   ipv4Address: "10.0.14.2",   macAddress: "02:a4:00:00:02:01" },
        { peerId: "r3",  type: "serial",   ipv4Address: "10.0.34.4",   macAddress: "02:a4:00:00:03:01" },
        { peerId: "r5",  type: "serial",   ipv4Address: "10.0.45.4",   macAddress: "02:a4:00:00:04:01" }
      ],
      staticRoutes: [
        { network: "192.168.1.0/24", nextHop: "10.0.14.1" },
        { network: "192.168.2.0/24", nextHop: "10.0.45.5" },
        { network: "10.0.12.0/24",   nextHop: "10.0.14.1" },
        { network: "10.0.13.0/24",   nextHop: "10.0.34.3" },
        { network: "10.0.25.0/24",   nextHop: "10.0.45.5" }
      ]
    }},
    // R5 — southeast, transit-only
    { id: "r5", type: "router", name: "R5", x: 380, y: 200, config: {
      ethernetPorts: 4, serialPorts: 4,
      interfaces: [
        { peerId: "r2", type: "serial", ipv4Address: "10.0.25.5", macAddress: "02:a5:00:00:01:01" },
        { peerId: "r4", type: "serial", ipv4Address: "10.0.45.5", macAddress: "02:a5:00:00:02:01" }
      ],
      staticRoutes: [
        { network: "192.168.1.0/24", nextHop: "10.0.25.2" },
        { network: "192.168.2.0/24", nextHop: "10.0.25.2" },
        { network: "192.168.4.0/24", nextHop: "10.0.45.4" },
        { network: "10.0.12.0/24",   nextHop: "10.0.25.2" },
        { network: "10.0.13.0/24",   nextHop: "10.0.25.2" },
        { network: "10.0.14.0/24",   nextHop: "10.0.45.4" },
        { network: "10.0.34.0/24",   nextHop: "10.0.45.4" }
      ]
    }},
    // ── Switches ─────────────────────────────────────────────────────
    { id: "sw1", type: "switch", name: "SW1", x: -320, y: -60, config: { managed: false, ethernetPorts: 8 } },
    { id: "sw2", type: "switch", name: "SW2", x: 600, y: -60, config: { managed: false, ethernetPorts: 8 } },
    { id: "sw4", type: "switch", name: "SW4", x: 80, y: 510, config: { managed: false, ethernetPorts: 8 } },
    // ── PCs — Subnet 192.168.1.0/24 (R1/SW1) ────────────────────────
    { id: "pc-a1", type: "computer", name: "PC-A1", x: -520, y: -150, config: { ipv4Address: "192.168.1.11", gatewayIpv4Address: "192.168.1.1", macAddress: "02:00:01:00:01:11" } },
    { id: "pc-a2", type: "computer", name: "PC-A2", x: -520, y: 20, config:  { ipv4Address: "192.168.1.12", gatewayIpv4Address: "192.168.1.1", macAddress: "02:00:01:00:01:12" } },
    // ── PCs — Subnet 192.168.2.0/24 (R2/SW2) ────────────────────────
    { id: "pc-b1", type: "computer", name: "PC-B1", x: 800, y: -150, config: { ipv4Address: "192.168.2.11", gatewayIpv4Address: "192.168.2.1", macAddress: "02:00:02:00:01:11" } },
    { id: "pc-b2", type: "computer", name: "PC-B2", x: 800, y: 20, config:  { ipv4Address: "192.168.2.12", gatewayIpv4Address: "192.168.2.1", macAddress: "02:00:02:00:01:12" } },
    // ── PCs — Subnet 192.168.4.0/24 (R4/SW4) ────────────────────────
    { id: "pc-d1", type: "computer", name: "PC-D1", x: -100, y: 600, config: { ipv4Address: "192.168.4.11", gatewayIpv4Address: "192.168.4.1", macAddress: "02:00:04:00:01:11" } },
    { id: "pc-d2", type: "computer", name: "PC-D2", x: 260, y: 600, config:  { ipv4Address: "192.168.4.12", gatewayIpv4Address: "192.168.4.1", macAddress: "02:00:04:00:01:12" } }
  ],
  links: [
    // LAN connections
    { from: "sw1", to: "r1" },
    { from: "sw2", to: "r2" },
    { from: "sw4", to: "r4" },
    { from: "pc-a1", to: "sw1" },
    { from: "pc-a2", to: "sw1" },
    { from: "pc-b1", to: "sw2" },
    { from: "pc-b2", to: "sw2" },
    { from: "pc-d1", to: "sw4" },
    { from: "pc-d2", to: "sw4" },
    // Serial links between routers (partial mesh)
    { from: "r1", to: "r2" },
    { from: "r1", to: "r3" },
    { from: "r1", to: "r4" },
    { from: "r3", to: "r4" },
    { from: "r2", to: "r5" },
    { from: "r4", to: "r5" }
  ]
};

// Campus WiFi: two SSIDs separated by VLAN. A staff SSID (secured) lives on
// VLAN 10 and a guest SSID (open) on VLAN 20, each broadcast by its own access
// point whose wired uplink is an access port in that VLAN. A managed core switch
// trunks every VLAN to a router-on-a-stick gateway, which routes between them
// (and hands out DHCP per VLAN). A shared DNS/file server sits on its own
// Servers VLAN 30 and is reachable from both staff and guest. A FORWARD rule on
// the gateway gives the classic guest isolation: guest clients can reach the
// gateway and the server, but not the staff subnet.
export const wifiVlanConfig = {
  version: 1,
  devices: [
    // Gateway — router-on-a-stick: a sub-interface per VLAN, plus guest isolation.
    { id: "wifi-rtr", type: "router", name: "Gateway", x: 60, y: -340, config: {
      ethernetPorts: 4, serialPorts: 2,
      interfaces: [
        { peerId: "wifi-core", type: "ethernet", ipv4Address: "10.0.10.1", vlanTag: 10 },
        { peerId: "wifi-core", type: "ethernet", ipv4Address: "10.0.20.1", vlanTag: 20 },
        { peerId: "wifi-core", type: "ethernet", ipv4Address: "10.0.30.1", vlanTag: 30 }
      ],
      // Guests may reach the gateway, the internet and the server — but not the
      // staff subnet. The server VLAN is deliberately left open to everyone.
      rules: [{ chain: "forward", target: "drop", src: "10.0.20.0/24", dst: "10.0.10.0/24" }]
    }},
    // Core switch — trunk to the gateway, an access port per AP and the server.
    { id: "wifi-core", type: "switch", name: "Core-SW", x: 60, y: -180, config: {
      managed: true, ethernetPorts: 8,
      vlans: [{ id: 1, name: "default" }, { id: 10, name: "Staff" }, { id: 20, name: "Guest" }, { id: 30, name: "Servers" }],
      portVlans: { Ethernet2: 10, Ethernet3: 20, Ethernet4: 30 },
      portModes: { Ethernet1: "trunk" },
      trunkNativeVlans: {},
      trunkAllowedVlans: {}
    }},
    // Shared server — VLAN 30, reachable from every VLAN via the gateway. Runs
    // dnsmasq with an A-record so all clients can resolve "server.lan".
    { id: "wifi-srv", type: "server", name: "Server", x: 360, y: -300, config: { ipv4Address: "10.0.30.10", gatewayIpv4Address: "10.0.30.1", macAddress: "02:00:0A:1E:00:0A", dnsmasqRunning: true, dnsRecords: [{ name: "server.lan", ip: "10.0.30.10" }] } },
    // Access points — one SSID each, uplinked into its VLAN's access port.
    { id: "ap-staff", type: "access-point", name: "Staff-AP", x: -180, y: 10, config: { managed: false, ethernetPorts: 1, ssid: "Staff", wifiPassword: "staff1234", macTable: [] } },
    { id: "ap-guest", type: "access-point", name: "Guest-AP", x: 300, y: 10, config: { managed: false, ethernetPorts: 1, ssid: "Guest", macTable: [] } },
    // Staff laptops — VLAN 10, joined to the secured "Staff" SSID; resolve via the server.
    { id: "lt-staff1", type: "laptop", name: "Staff-LT1", x: -280, y: 200, config: { ipv4Address: "10.0.10.11", gatewayIpv4Address: "10.0.10.1", macAddress: "02:00:0A:0A:00:11", dnsServerIp: "10.0.30.10", ssid: "Staff", wifiPassword: "staff1234" } },
    { id: "lt-staff2", type: "laptop", name: "Staff-LT2", x: -100, y: 200, config: { ipv4Address: "10.0.10.12", gatewayIpv4Address: "10.0.10.1", macAddress: "02:00:0A:0A:00:12", dnsServerIp: "10.0.30.10", ssid: "Staff", wifiPassword: "staff1234" } },
    // Guest laptop — VLAN 20, joined to the open "Guest" SSID; resolves via the server too.
    { id: "lt-guest", type: "laptop", name: "Guest-LT", x: 300, y: 200, config: { ipv4Address: "10.0.20.11", gatewayIpv4Address: "10.0.20.1", macAddress: "02:00:0A:14:00:11", dnsServerIp: "10.0.30.10", ssid: "Guest" } }
  ],
  links: [
    // Core-SW links first, in port order: Ethernet1 trunk → gateway, Ethernet2 (VLAN 10)
    // → Staff-AP, Ethernet3 (VLAN 20) → Guest-AP, Ethernet4 (VLAN 30) → Server.
    { from: "wifi-core", to: "wifi-rtr" },
    { from: "wifi-core", to: "ap-staff" },
    { from: "wifi-core", to: "ap-guest" },
    { from: "wifi-core", to: "wifi-srv" },
    // Wireless associations (laptop ↔ AP).
    { from: "ap-staff", to: "lt-staff1", wireless: true },
    { from: "ap-staff", to: "lt-staff2", wireless: true },
    { from: "ap-guest", to: "lt-guest", wireless: true }
  ]
};

// Keep all built-in topologies in positive coordinate space.
[defaultConfig, vlanRoasConfig, routerMeshConfig, wifiVlanConfig].forEach(c => shiftToPositive(c));

// --- Derived-state invalidation ---

// A bridge's MAC table is learnt state derived from the cabling it was learnt
// over: an entry names the port a source MAC arrived on. When that cabling
// changes the entry can lie — implicit ports are numbered densely, so removing
// one cable renames every later port on that switch, and a host moved to
// another switch is still "behind" the old port on every bridge in between.
// Hosts' ARP caches stay warm, so no broadcast would ever re-learn it. Real
// bridges flush the downed port and, on a topology change, age out the whole
// broadcast domain quickly (802.1D TCN / 802.1w TC flush); here every learnt
// (DYNAMIC) entry on every bridge in the affected L2 domain is dropped, so the
// next frame floods once and re-learns. STATIC entries are configuration and
// stay. Omit `deviceIds` to flush every bridge (load / undo / redo).
export function flushLearnedMacs(deviceIds?: readonly string[]): void {
  const flush = (device: Device | undefined) => {
    const table = device?.config?.macTable;
    if (Array.isArray(table) && table.length) device!.config!.macTable = table.filter(e => e.type === "STATIC");
  };
  if (!deviceIds) { state.devices.forEach(flush); return; }
  const byId = new Map(state.devices.map(d => [d.id, d]));
  // Two rules, kept apart (topology.ts owns the first):
  //  - what is cabled to what: every REAL cable counts, shut or hidden included
  //    (under-flushing strands unicast) — and no drawn line does. The lines a
  //    workstation group or collapsed LAN draws used to be walked too, so an
  //    edit on one network emptied the table of an unconnected switch that
  //    merely shared a group with it (review X1). Over-flushing is not free:
  //    the next frame floods to hosts that should never have seen it.
  //  - where to stop: a router or the internet cloud ends the broadcast domain
  //    (as in l2Reachable) — it is reached, never expanded through, so a
  //    change on one side leaves the other alone.
  for (const id of reach(deviceIds, physicalAdjacency(state.links), id => !endsBroadcastDomain(byId.get(id)))) flush(byId.get(id));
}

// The one hook for "the cabling changed": a link was added, removed, shut or
// un-shut, a device (and its links) went, or the whole topology was replaced.
// Invalidates everything derived from the cabling — learnt MAC tables, then the
// spanning tree (the recomputeStp bridge, which also re-renders). `deviceIds`
// are the devices whose links changed (both ends of a link); omit for "all".
export function linksChanged(deviceIds?: readonly string[]): void {
  flushLearnedMacs(deviceIds);
  sync().recomputeStp();
}

// --- Undo system ---

// A device as an undo snapshot stores it: its configuration and what it has
// learnt from traffic (ARP caches, DHCP leases, NAT translations), but nothing
// DERIVED from the topology — RIP's and OSPF's learned routes, the spanning tree's bridge
// id / root / port roles, and a bridge's dynamic MAC entries. Those are
// recomputed from the restored topology (RIP at each read and each run, STP and
// the MAC flush by restoreSnapshot's linksChanged), so storing them only made
// two snapshots of the same network compare unequal — a run that learnt nothing
// else still left a distinct undo point — and bloated every snapshot. Devices
// with nothing derived are stored as they are (no copy).
function persistentDevice(device: Device): Device {
  const config = device.config;
  if (!config) return device;
  let kept = config;
  if (config.rip?.learnedRoutes?.length) kept = { ...kept, rip: { ...config.rip, learnedRoutes: [] } };
  if (config.ospf?.learnedRoutes?.length) kept = { ...kept, ospf: { ...config.ospf, learnedRoutes: [] } };
  const stp = config.stp;
  if (stp && (stp.bridgeId !== undefined || stp.rootId !== undefined || stp.rootCost !== undefined || stp.ports !== undefined)) {
    const { bridgeId, rootId, rootCost, ports, ...stpConfig } = stp;
    kept = { ...kept, stp: stpConfig };
  }
  if (Array.isArray(config.macTable) && config.macTable.some((e) => e.type !== "STATIC")) {
    kept = { ...kept, macTable: config.macTable.filter((e) => e.type === "STATIC") };
  }
  return kept === config ? device : { ...device, config: kept };
}

export function networkSnapshot(selection: Selection = state): string {
  return JSON.stringify({
    devices: state.devices.map(persistentDevice),
    links: state.links.map(l => {
      const { frameHistory, stpBlocked, ...rest } = l;   // per-wire history and the derived STP block
      return rest;
    }),
    selectedId: selection.selectedId,
    configuringId: selection.configuringId,
    nameCounters: { ...state.nameCounters },
    // What a load changes besides the topology: the active scenario (its goal
    // banner belongs to the network it was loaded with) and the name-resolution
    // mode loadScenario/loadTopology force. Without them, undoing a scenario
    // load left the scenario — and its realistic-DNS setting — active over the
    // learner's own network.
    activeScenarioId: state.activeScenarioId,
    instantDns: state.options.instantDns
  });
}

// How many edits have been made to the network, so what was recorded before one
// can say so (`why`, review R11). A device moved on the canvas (`edit: false`)
// is an undo point and no edit: nothing about the network is different.
let edits = 0;
export function editCount(): number { return edits; }

export function pushUndo(edit = true): void {
  const before = edits;
  if (edit) edits++;
  if (state.isApplyingCompositeChange) return;
  const snapshot = networkSnapshot();
  const cost = pushUndoSnapshot(snapshot);
  if (cost) cost.edits = before;
  // No point was taken (the top of the stack already is this network — a run
  // in flight's, usually): remember what the counter was, in case the edit
  // comes to nothing (retractEmptyUndo).
  else if (unpushed?.mark !== undoPoints) unpushed = { mark: undoPoints, edits: before, snapshot, selection: currentSelection() };
}

// An undo point an EDIT takes (the engine takes a run's with pushRunUndo):
// `snapshot` is the network before the edit. Returns what taking it cost, or
// null when no entry was made — the top of the stack already holds it.
//
// While a run is in flight the top of the stack is usually the RUN's point,
// and an edit SHARES it rather than taking it away: the edit may come to
// nothing (the address the host already has), and the run must then still be
// able to give its point back when it ends. It used to lose it here — a
// repeated `ip`, a repeated `move` or a script of comments typed while a ping
// was paused left a dead Undo and no Redo (consolidation review 3). If the edit
// is real, the shared point is the edit's from then on, and the run takes a new
// one after it (splitRunUndo).
export function pushUndoSnapshot(snapshot: string): UndoPoint | null {
  let cost: UndoPoint | null = null;
  const earlier = runInFlight && runEditedFrom ? !sameBarSelection(runEditedFrom.snapshot, snapshot) : false;
  // An earlier edit under this run was real and has the run's point: this one
  // takes its own, and the run will take a new one when it next does anything.
  if (earlier) { runPoint = null; runEditCommitted = true; }
  if (runInFlight && !runEditedFrom) runEditedFrom = { snapshot, selection: currentSelection() };
  if (!(runPoint && topUndo() === runPoint.snapshot)) cost = pushSnapshot(snapshot);
  if (cost) { editPoint = cost; undoPoints++; }
  syncUndoButton();
  return cost;
}

const currentSelection = (): Selection => ({ selectedId: state.selectedId, configuringId: state.configuringId });

// What taking a point cost, so withdrawing it can put everything back: the redo
// stack, and the oldest entry if the stack was full.
interface UndoPoint { snapshot: string; selection: Selection; redo: string[]; dropped: string | undefined; edits?: number }
interface Selection { selectedId: string | null; configuringId: string | null }

// Null when the top of the stack already is this network (nothing was pushed).
function pushSnapshot(snapshot: string): UndoPoint | null {
  if (topUndo() === snapshot) return null;
  state.undoStack.push(snapshot);
  const dropped = state.undoStack.length > 80 ? state.undoStack.shift() : undefined;
  const redo = state.redoStack;
  state.redoStack = []; // a new mutation invalidates the redo branch
  return { snapshot, selection: { selectedId: state.selectedId, configuringId: state.configuringId }, redo, dropped };
}

const topUndo = (): string | undefined => state.undoStack[state.undoStack.length - 1];

// ── An undo point nothing happened after is withdrawn (reviews X4, R1) ───────
//
// A point is taken BEFORE the change, so whoever takes it cannot know the change
// will turn out to be none: `ip A 10.0.0.1/24` on a host that already has that
// address left a dead Undo and emptied the redo stack. The question "did
// anything change?" can be answered only when the operation is OVER, and there
// are two kinds of operation, with different ends:
//
//   An EDIT is over when its command returns. The places a typed command enters
//   (the console, a device shell) bracket it:
//       const mark = undoMark();  …run the command…  retractEmptyUndo(mark);
//
//   An animated RUN is over when the engine says so — long after the command
//   that started it has returned. Its point belongs to the engine: pushRunUndo
//   when the run begins, settleRunUndo when it has finished or been stopped (a
//   network boot: when the whole chain has). A command never withdraws it.
//   It once did: with the first frame still in flight the network was
//   unchanged, so `dhcp A` lost its point — and the Undo after it took back the
//   learner's PREVIOUS edit along with the lease (review R1).
//
// A point shared by both (an edit made while a run is in flight and nothing has
// changed yet; an edit command that starts a run) goes to whoever took it last.
let undoPoints = 0;                        // points taken by edits, ever — what undoMark reads
let editPoint: UndoPoint | null = null;    // the last one, while it may still be withdrawn
let runPoint: UndoPoint | null = null;     // the run in flight's, until it is over
let runInsideComposite = false;            // a run began under a composite change, which holds the only point
let runInFlight = false;                   // between pushRunUndo and the run's end, whether or not it took a point of its own
// The network before the first edit made under the run in flight — until the
// run's next step, where it is asked whether that edit changed anything.
let runEditedFrom: { snapshot: string; selection: Selection } | null = null;
// A real edit has COMMITTED under the run in flight since its last step: it was
// seen to have changed the network when the next edit began. That stays true
// whatever the later edits do — one that puts the value back is a second real
// edit, and the network being what it was before the first says nothing about
// what happened in between. Comparing only the two ends lost the run its next
// point: a server moved away and back while a DHCP request was paused left the
// lease to be undone together with the second move (release review V4).
let runEditCommitted = false;
// An edit that took no point because the top of the stack already held the
// network: what the edit counter was before it.
let unpushed: { mark: number; edits: number; snapshot: string; selection: Selection } | null = null;
let lastWithdrawn: UndoPoint | null = null; // how undo() sees that the run it cancelled gave its own point back

export function undoMark(): number {
  return undoPoints;
}

// True when the operation came to nothing and has left no point behind.
export function retractEmptyUndo(mark: number): boolean {
  // It took no point (it shared the one on top) — and if it changed nothing
  // either, it was not an edit: `why` must not say the network was edited.
  if (unpushed && undoPoints === mark) {
    const { mark: at, edits: before, snapshot, selection } = unpushed;
    unpushed = null;
    if (at !== mark || !sameNetwork(snapshot, networkSnapshot(selection))) return false;
    edits = before;
    if (runEditedFrom?.snapshot === snapshot) runEditedFrom = null;   // seen to end, and it changed nothing: the run's point is the run's alone
    return true;
  }
  if (undoPoints !== mark + 1 || !editPoint) return false;   // it took several points, none, or a run has it now
  // A composite change (an imported script) that started a run which is still
  // going is not over: the one point covers both, so the run settles it.
  if (runInsideComposite) { runPoint = editPoint; editPoint = null; runInsideComposite = false; return false; }
  if (!withdraw(editPoint)) return false;
  edits = editPoint.edits ?? edits;        // none of it was an edit after all
  editPoint = null;
  undoPoints = mark;
  return true;
}

export function pushRunUndo(): void {
  runInFlight = true;
  runEditedFrom = null;
  runEditCommitted = false;
  if (state.isApplyingCompositeChange) { runInsideComposite = true; return; }
  // If the network is already the top of the stack (the command that starts
  // this run took a point and has changed nothing), the run takes that one over.
  const top = editPoint && editPoint.snapshot === topUndo() ? editPoint : null;
  runPoint = pushSnapshot(networkSnapshot()) ?? top;
  editPoint = null;
  syncUndoButton();
}

// An edit was made while the run was in flight; the run is about to do more
// (the engine asks before each step of an animated run). If the edit changed
// nothing, nothing is different: the run still has its point. If it was REAL,
// the point the run shared with it is the edit's now, and what the run changes
// from here is a step of its own, taken after the edit — so one Undo takes back
// what the run did since, and the next takes back the edit. They used to come
// back together: a server moved while a DHCP request was in flight lost its
// move and the client's lease to a single Undo (consolidation review 3).
//
// "Real" is asked of the edits, not of the two ends: once one has committed
// (runEditCommitted) the run needs its new point even if a later edit put the
// network back as it was — and the point is taken at the network as the LATEST
// edit left it, which is what the rest of the run changes (release review V4).
export function splitRunUndo(): void {
  const from = runEditedFrom;
  if (!from) return;
  const committed = runEditCommitted;
  runEditedFrom = null;
  runEditCommitted = false;
  if (!runInFlight) return;
  if (!committed && sameNetwork(from.snapshot, networkSnapshot(from.selection))) return;
  runPoint = pushSnapshot(networkSnapshot());
  editPoint = null;   // the top is the run's: no command may withdraw it
  syncUndoButton();
}

// The run (or the whole boot chain) is over: did it change anything?
export function settleRunUndo(): void {
  const edit = runEditedFrom;
  splitRunUndo();   // an edit made after its last step
  const point = runPoint;
  runPoint = null;
  runInsideComposite = runInFlight = false;
  if (!point) return;
  // An edit that shares the point and has not been seen to end may be what is
  // stopping the run — loading a topology takes its undo point, stops the run,
  // and only then replaces the network. The point is that edit's to keep, or to
  // withdraw when its command returns.
  if (edit && topUndo() === point.snapshot && sameNetwork(edit.snapshot, networkSnapshot(edit.selection))) {
    point.edits = unpushed?.edits;
    unpushed = null;
    editPoint = point;
    undoPoints++;
    return;
  }
  withdraw(point);
}

// Take `point` back if it is still the top of the stack and the network is
// still what it holds. Which device is SELECTED is not a change: a learner
// clicks about while a run animates.
function withdraw(point: UndoPoint): boolean {
  if (topUndo() !== point.snapshot) return false;
  if (!sameNetwork(point.snapshot, networkSnapshot(point.selection))) return false;   // a real change
  state.undoStack.pop();
  if (point.dropped !== undefined) state.undoStack.unshift(point.dropped);
  state.redoStack = point.redo;
  lastWithdrawn = point;
  syncUndoButton();
  return true;
}

// Undo and redo move the stacks themselves: nothing may be withdrawn after them.
function releaseUndoPoints(): void {
  editPoint = runPoint = null;
  runInsideComposite = runInFlight = false;
  runEditedFrom = unpushed = null;
  runEditCommitted = false;
}

// Two snapshots of the same network, whatever is selected in each (a snapshot
// carries the selection, and a learner clicks about while a run animates).
function sameBarSelection(a: string, b: string): boolean {
  if (a === b) return true;
  const bare = (text: string): string => JSON.stringify({ ...JSON.parse(text), selectedId: null, configuringId: null });
  return sameNetwork(bare(a), bare(b));
}

// Two snapshots of the same network. Usually the same string; but a snapshot
// is JSON, and re-setting a value can rebuild an object with its keys in
// another order (a router interface's `prefixLength`, first appended and later
// written in its normalised place) — the same network, a different string. A
// reordering cannot change the length, so only equal-length strings are parsed
// and compared as values; a real edit of another length costs one comparison.
function sameNetwork(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const same = (x: unknown, y: unknown): boolean => {
    if (x === y) return true;
    if (!x || !y || typeof x !== "object" || typeof y !== "object" || Array.isArray(x) !== Array.isArray(y)) return false;
    if (Array.isArray(x)) return x.length === (y as unknown[]).length && x.every((v, i) => same(v, (y as unknown[])[i]));
    const kx = Object.keys(x), ky = Object.keys(y);
    return kx.length === ky.length && kx.every(k => Object.prototype.hasOwnProperty.call(y, k) && same((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
  };
  return same(JSON.parse(a), JSON.parse(b));
}

export function syncUndoButton(): void {
  (document.getElementById("undoButton") as HTMLButtonElement).disabled = state.undoStack.length === 0;
  const redoButton = document.getElementById("redoButton") as HTMLButtonElement | null;
  if (redoButton) redoButton.disabled = state.redoStack.length === 0;
}

// Drop the live + archived packet captures and reset the packet-list view.
// Every path that replaces or tears down the topology (load/import, Clear,
// undo/redo) calls this so neither the live nor saved captures can dangle
// against a gone network. (Mid-run paths reset the live capture themselves.)
// The trace a headless `run` leaves for `why` is a capture too, and the one
// `why` reads FIRST: it was missed here, so after Clear `why` still explained
// the last run of the network that had gone — "a removed device sent this…" on
// an empty canvas (review D20).
export function resetCaptureState(): void {
  state.simulation.capture = [];
  state.simulation.trace = null;
  state.savedCaptures = [];
  state.dock.captureView = "live";
  state.dock.compareBaseId = "";
  state.inspectedFrame = null;
  state.inspectedCapture = null;
}

export function restoreSnapshot(snapshot: string): void {
  const restored = JSON.parse(snapshot);
  state.devices = restored.devices;
  state.links = restored.links;
  // Terminal sessions for devices the restored topology lacks would otherwise
  // linger (and the active terminal could point at a vanished device).
  const gone = state.terminalSessions.map(s => s.deviceId).filter((id): id is string => !!id && !state.devices.some(d => d.id === id));   // state.devices is restored.devices now
  if (gone.length) dropTerminalSessions(gone);
  state.selectedId = restored.selectedId;
  state.configuringId = restored.configuringId;
  state.nameCounters = { ...freshNameCounters(), ...(restored.nameCounters || {}) };
  // The scenario and name-resolution mode that stood with this network (absent
  // from a snapshot built by hand: leave them as they are).
  if ("activeScenarioId" in restored) state.activeScenarioId = restored.activeScenarioId ?? null;
  if (typeof restored.instantDns === "boolean") state.options.instantDns = restored.instantDns;
  state.linkStartId = null;
  state.selectedLinkId = null;
  state.drag = null;
  state.panDrag = null;
  // A half-made cable belongs to the network that was just replaced.
  state.portSelection = null;
  sync().syncPortPicker?.();
  // The restored topology may not contain the devices/links the saved captures
  // reference — clear the capture archive so the packet list can't dangle.
  resetCaptureState();
  // A snapshot carries no derived state (persistentDevice): recompute the
  // spanning tree for the restored cabling — which ports block, who is root —
  // before anything renders from it (also flushes any MAC entry a hand-built
  // snapshot carried, and renders the canvas). RIP converges at its readers.
  linksChanged();
  sync().syncPanel();
  sync().syncSimLog();
  sync().syncScenarioPanel();
  sync().syncOptionControls();
  // An open shell renders from the restored devices too: the prompt carries the
  // hostname, and a router CLI mode can point at configuration this restore
  // just removed (syncTerminal reconciles it — terminal/router.ts).
  sync().syncTerminal();
}

// Undo/redo replace the topology; an active run must be torn down first,
// through the engine's own stopSimulation (bridged). The hand-rolled teardown
// that lived here stopped the status but not the animation loop, the boot
// queue, or the transport pill — and redo had no guard at all.
function cancelActiveRun(): void {
  if (state.simulation.status === "running" || state.simulation.status === "paused") sync().stopSimulation?.();
}

// Why undo/redo are refused right now, or null when they are available.
//
// The tutorial takes ONE snapshot of the learner's network, then clears the
// canvas and runs its demo as a composite change (no further undo points). An
// undo during the demo would pop that one snapshot and put the learner's
// network back on the canvas — and the demo's next Back/Replay would then clear
// it with pushes suppressed, leaving it in neither undo nor redo. So the stack
// is frozen while the tutorial is up; every caller (shortcut, ribbon, console)
// goes through undo()/redo() and surfaces this reason.
export function undoBlockReason(): string | null {
  if (state.tutorialActive) return "Undo and redo are paused while the tutorial plays — exit the tutorial first; one Undo then brings your own network back.";
  // The port dialog holds the ids of the two devices it is about to cable. An
  // undo behind it could remove one, and Confirm then made a cable to a device
  // that no longer existed — a file that would not load again (review R31).
  if (state.portSelection) return "Undo and redo are paused while the port dialog is open — choose the ports or cancel first.";
  return null;
}

// Returns false when there was nothing to undo (or it is refused right now).
//
// Whether there is anything to undo or redo is asked FIRST: a refused Undo or
// Redo changes nothing, so it must not stop a run either. `redo` with nothing
// to redo used to cancel a paused run and strand its undo point (consolidation
// review 3).
export function undo(): boolean {
  if (undoBlockReason()) return false;
  if (!state.undoStack.length) return false;
  // A run in flight is what this Undo takes back. Stopping it settles its
  // point: if it had changed nothing, the point is withdrawn — and that was the
  // Undo (the history is as it was before the run, redo branch included).
  // An edit made under it is another matter: that is what Undo takes back.
  const runs = runInFlight ? runPoint : null;
  lastWithdrawn = null;
  cancelActiveRun();
  const runGaveItsPointBack = runs !== null && lastWithdrawn === runs;
  releaseUndoPoints();
  if (runGaveItsPointBack) return true;
  const snapshot = state.undoStack.pop();
  if (!snapshot) return false;
  state.redoStack.push(networkSnapshot()); // so redo can return here
  if (state.redoStack.length > 80) state.redoStack.shift();
  restoreSnapshot(snapshot);
  syncUndoButton();
  return true;
}

export function redo(): boolean {
  if (undoBlockReason()) return false;
  if (!state.redoStack.length) return false;   // nothing to redo: a run in flight carries on
  releaseUndoPoints();
  cancelActiveRun();
  const snapshot = state.redoStack.pop();
  if (!snapshot) return false;
  // Re-entering this state must land on the undo stack without clearing redo.
  if (state.undoStack[state.undoStack.length - 1] !== networkSnapshot()) {
    state.undoStack.push(networkSnapshot());
    if (state.undoStack.length > 80) state.undoStack.shift();
  }
  restoreSnapshot(snapshot);
  syncUndoButton();
  return true;
}

function beginUndoCapture(input: HTMLElement): void {
  if (!input.dataset.undoSnapshot) input.dataset.undoSnapshot = networkSnapshot();
}

function endUndoCapture(input: HTMLElement): void {
  const snapshot = input.dataset.undoSnapshot;
  delete input.dataset.undoSnapshot;
  if (snapshot && snapshot !== networkSnapshot()) {
    edits++;
    pushUndoSnapshot(snapshot);
  }
}

export function captureUndoOnFocus(input: HTMLInputElement): void {
  input.addEventListener("focus", () => beginUndoCapture(input));
  input.addEventListener("blur", () => endUndoCapture(input));
}

// The delegated form of captureUndoOnFocus, for inputs a container re-renders
// (the router interface rows): bound once on the stable container, it covers
// every current and future `selector` match via the bubbling focusin/focusout.
export function captureUndoOnFocusWithin(container: HTMLElement, selector: string): void {
  const match = (event: Event): HTMLElement | null =>
    (event.target as HTMLElement | null)?.closest<HTMLElement>(selector) ?? null;
  container.addEventListener("focusin", event => {
    const input = match(event);
    if (input) beginUndoCapture(input);
  });
  container.addEventListener("focusout", event => {
    const input = match(event);
    if (input) endUndoCapture(input);
  });
}
