/**
 * Terminal command dispatcher tests — the router/switch/computer command
 * parsing and the router mode state machine (exec → privileged → config →
 * interface/rip). These dispatchers had no coverage before; they are where
 * the WS3 decomposition landed.
 *
 * Note: ping/dhcp happy paths call startSimulation (an rAF loop that the test
 * preload's synchronous requestAnimationFrame would recurse on), so those are
 * exercised via their validation-error paths only.
 */
import { prefixOf } from "../src/utils";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { runConsoleScript, exportTopologyScript } from "../src/commands";
import { buildRoutingTable } from "../src/routing";
import { buildConfigPayload, applyConfigWithoutUndo } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { state, undo, redo } from "../src/state";
import { terminalPromptText, syncTerminal } from "../src/terminal";
import {
  runRouterTerminalCommand, runSwitchTerminalCommand, runTerminalCommand, runDeviceCommand, runHostTerminalCommand, setSwitchPortMode, showSwitchRunningConfig, showRouterRunningConfig } from "../src/terminal";
import { registerNoopCallbacks, resetState } from "./helpers";
import { basicTopology, routedTopology, vlanTopology } from "./fixtures";

beforeAll(() => registerNoopCallbacks());

function loadRouter() {
  const topo = routedTopology();
  state.devices = topo.devices as any;
  state.links = topo.links as any;
  const rtr = state.devices.find(d => d.id === "rtr")!;
  state.dock.open = true;
  state.terminal.deviceId = "rtr";
  state.terminal.mode = "exec";
  return rtr;
}

const hasError = () => state.terminal.lines.some(l => l.kind === "error");

describe("runRouterTerminalCommand — mode machine", () => {
  beforeEach(() => resetState());

  it("walks exec → privileged → config → interface/rip and back", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    expect(state.terminal.mode).toBe("privileged");
    runRouterTerminalCommand(rtr, "configure terminal");
    expect(state.terminal.mode).toBe("config");
    runRouterTerminalCommand(rtr, "interface Ethernet1");
    expect(state.terminal.mode).toBe("interface");
    expect(state.terminal.interfacePeerId).toBe("sw-a");
    runRouterTerminalCommand(rtr, "exit");
    expect(state.terminal.mode).toBe("config");
    runRouterTerminalCommand(rtr, "router rip");
    expect(state.terminal.mode).toBe("rip");
    expect(rtr.config.rip!.enabled).toBe(true);
    runRouterTerminalCommand(rtr, "exit");
    expect(state.terminal.mode).toBe("config");
    runRouterTerminalCommand(rtr, "end");
    expect(state.terminal.mode).toBe("privileged");
  });

  // R86 — the mode machine's faults.
  const say = (rtr: any, c: string) => { const n = state.terminal.lines.length; runRouterTerminalCommand(rtr, c); return state.terminal.lines.slice(n).map(l => l.text).join(" "); };

  it("`end` at user exec does not hand out privileged mode", () => {
    const rtr = loadRouter();
    expect(say(rtr, "end")).toContain("% Invalid input — end leaves configuration mode");
    expect(state.terminal.mode).toBe("exec");
    runRouterTerminalCommand(rtr, "enable");
    expect(say(rtr, "end")).toBe("");                       // already at privileged: nothing to leave
    expect(state.terminal.mode).toBe("privileged");
  });

  it("`disable` steps privileged back to user exec, and is refused from configuration", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "disable");
    expect(state.terminal.mode).toBe("exec");
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    expect(say(rtr, "disable")).toContain("leave configuration mode first");
    expect(state.terminal.mode).toBe("config");
    state.terminal.mode = "privileged";
    runRouterTerminalCommand(rtr, "disa");                  // abbreviates like any registered command
    expect(state.terminal.mode).toBe("exec");
  });

  it("`exit` at privileged exec logs out, as at user exec", () => {
    const rtr = loadRouter();
    state.terminalSessions = [state.terminal];
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "exit");
    expect(state.terminalSessions).toHaveLength(0);
  });

  it("the clear commands run only where the registry says", () => {
    const rtr = loadRouter();
    rtr.config.natTranslations = [{ protocol: "icmp", insideIp: "192.168.10.10", insidePort: 1, outsideIp: "192.168.20.1", outsidePort: 1, destIp: "192.168.20.10", destPort: 1 }] as any;
    rtr.config.rip = { enabled: true, networks: [], passiveInterfaces: [], learnedRoutes: [{ network: "10.9.0.0/24", nextHop: "192.168.20.2", interface: "Ethernet2", metric: 2 }] } as any;
    const depth = state.undoStack.length;
    expect(say(rtr, "clear ip nat translation *")).toBe("% Privileged mode required. Enter enable first.");
    expect(say(rtr, "clear ip rip database")).toBe("% Privileged mode required. Enter enable first.");
    state.terminal.mode = "interface"; state.terminal.interfacePeerId = "sw-a";
    expect(say(rtr, "clear ip nat translation *")).toContain("% Leave the sub-mode first");
    expect(say(rtr, "clear ip rip database")).toContain("% Leave the sub-mode first");
    expect(rtr.config.natTranslations).toHaveLength(1);
    expect(rtr.config.rip!.learnedRoutes).toHaveLength(1);
    expect(state.undoStack.length).toBe(depth);
    state.terminal.mode = "rip";
    expect(say(rtr, "clear ip nat translation *")).toContain("% Leave the sub-mode first");
    expect(say(rtr, "clear ip rip database")).not.toContain("%");     // the registry lists rip mode for this one
    expect(rtr.config.rip!.learnedRoutes).toHaveLength(0);
    state.terminal.mode = "privileged";
    expect(say(rtr, "clear ip nat translation *")).toBe("Cleared all NAT translations.");
    expect(rtr.config.natTranslations).toHaveLength(0);
  });

  it("conf t requires privileged mode", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "configure terminal"); // from exec
    expect(state.terminal.mode).toBe("exec");
    expect(hasError()).toBe(true);
  });
});

describe("runRouterTerminalCommand — config commands", () => {
  beforeEach(() => resetState());

  it("ip route adds a static route in config mode", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "ip route 10.0.0.0/24 192.168.1.1");
    expect(rtr.config.staticRoutes).toContainEqual({ network: "10.0.0.0/24", nextHop: "192.168.1.1" });
  });

  it("ip route is rejected outside config mode", () => {
    const rtr = loadRouter(); // mode exec
    runRouterTerminalCommand(rtr, "ip route 10.0.0.0/24 192.168.1.1");
    expect(rtr.config.staticRoutes ?? []).toHaveLength(0);
    expect(hasError()).toBe(true);
  });

  it("router rip + network + passive-interface populate rip config", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "router rip");
    runRouterTerminalCommand(rtr, "network 192.168.10.0/24");
    runRouterTerminalCommand(rtr, "passive-interface Ethernet1");
    expect(rtr.config.rip!.networks).toContain("192.168.10.0/24");
    expect(rtr.config.rip!.passiveInterfaces).toContain("Ethernet1");
  });
});

describe("runRouterTerminalCommand — interface commands", () => {
  beforeEach(() => resetState());

  it("ip address sets the selected interface IP", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "interface Ethernet1");
    runRouterTerminalCommand(rtr, "ip address 192.168.10.5/24");
    expect(rtr.config.interfaces!.some(i => i.ipv4Address === "192.168.10.5")).toBe(true);
  });

  it("encapsulation dot1q sets the interface vlan tag", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "interface Ethernet1");
    runRouterTerminalCommand(rtr, "encapsulation dot1q 10");
    expect(state.terminal.interfaceVlanTag).toBe(10);
  });

  it("ip address requires interface mode", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "ip address 192.168.10.5/24");
    expect(hasError()).toBe(true);
  });
});

describe("runRouterTerminalCommand — show & unknown", () => {
  beforeEach(() => resetState());

  it("show ip route returns output (no error)", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "show ip route");
    expect(state.terminal.lines.length).toBeGreaterThan(0);
    expect(hasError()).toBe(false);
  });

  it("unknown command reports an error", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "frobnicate the widgets");
    expect(state.terminal.lines.some(l => l.text.includes("Unknown command"))).toBe(true);
  });
});

describe("runRouterTerminalCommand — FRR additions", () => {
  beforeEach(() => resetState());

  it("network <ifname> enables RIP on the interface's connected subnet", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "interface Ethernet1");
    runRouterTerminalCommand(rtr, "ip address 192.168.10.1/24");
    runRouterTerminalCommand(rtr, "exit");
    runRouterTerminalCommand(rtr, "router rip");
    runRouterTerminalCommand(rtr, "network Ethernet1");
    expect(rtr.config.rip!.networks).toContain("192.168.10.0/24");
  });

  it("do <show> runs a show command from a config sub-mode", () => {
    const rtr = loadRouter();
    state.terminal.mode = "config";
    runRouterTerminalCommand(rtr, "router rip");
    runRouterTerminalCommand(rtr, "do show ip route");
    expect(hasError()).toBe(false);
    expect(state.terminal.lines.length).toBeGreaterThan(0);
  });

  it("show ip rip status and show ip route rip return output without error", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "show ip rip status");
    runRouterTerminalCommand(rtr, "show ip route rip");
    expect(hasError()).toBe(false);
  });

  it("ip neigh flush all clears every interface's ARP cache (privileged), undoably", () => {
    const rtr = loadRouter();
    rtr.config.interfaces![0].arpTable = [{ ipv4Address: "192.168.10.10", macAddress: "02:DE:AD:00:00:01" }];
    runRouterTerminalCommand(rtr, "ip neigh flush all");   // exec: refused
    expect(hasError()).toBe(true);
    expect(rtr.config.interfaces![0].arpTable).toHaveLength(1);
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "ip neigh flush all");
    expect(rtr.config.interfaces!.every(i => !i.arpTable?.length)).toBe(true);
    expect(state.terminal.lines.at(-1)!.text).toBe("Flushed 1 ARP entry.");
    runConsoleScript("undo");
    expect(state.devices.find(d => d.id === "rtr")!.config.interfaces![0].arpTable).toHaveLength(1);
  });
});

describe("runRouterTerminalCommand — abbreviation & context ?", () => {
  beforeEach(() => resetState());

  const mutedText = () => state.terminal.lines.filter(l => l.kind === "muted").map(l => l.text).join("\n");

  it("expands an unambiguous prefix (sh ip ro → show ip route)", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "sh ip ro");
    expect(hasError()).toBe(false);
    expect(state.terminal.lines.length).toBeGreaterThan(0);
  });

  it("abbreviates mode commands (en, conf t)", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "en");
    expect(state.terminal.mode).toBe("privileged");
    runRouterTerminalCommand(rtr, "conf t");
    expect(state.terminal.mode).toBe("config");
  });

  it("reports an ambiguous prefix", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "show ip r"); // route vs rip
    expect(state.terminal.lines.some(l => l.text.includes("Ambiguous"))).toBe(true);
  });

  it("? lists commands for the current mode", () => {
    const rtr = loadRouter();
    state.terminal.mode = "privileged";
    runRouterTerminalCommand(rtr, "?");
    expect(mutedText()).toContain("configure terminal");
  });

  it("partial ? completes the next tokens (show ip ?)", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "show ip ?");
    expect(mutedText()).toContain("show ip route");
  });

  it("do <abbrev show> works from a config sub-mode", () => {
    const rtr = loadRouter();
    state.terminal.mode = "rip";
    runRouterTerminalCommand(rtr, "do sh ip ro");
    expect(hasError()).toBe(false);
  });
});

describe("runSwitchTerminalCommand — SONiC", () => {
  beforeEach(() => resetState());

  function loadSwitch() {
    const topo = vlanTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    return state.devices.find(d => d.id === "msw")!;
  }

  it("rejects an unmanaged switch", () => {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    const sw = state.devices.find(d => d.id === "sw1")!;
    runSwitchTerminalCommand(sw, "config vlan add 10");
    expect(state.terminal.lines.some(l => l.text.includes("unmanaged"))).toBe(true);
  });

  it("config vlan add creates a VLAN", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    expect(msw.config.vlans!.some(v => v.id === 30)).toBe(true);
  });

  it("config vlan member add (untagged) sets the access VLAN", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    runSwitchTerminalCommand(msw, "config vlan member add 30 Ethernet4");
    expect(msw.config.portVlans!.Ethernet4).toBe(30);
  });

  it("config vlan member add -t (tagged) makes the port a trunk carrying the VLAN", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    runSwitchTerminalCommand(msw, "config vlan member add -t 30 Ethernet5");
    expect(msw.config.portModes!.Ethernet5).toBe("trunk");
    expect(msw.config.trunkAllowedVlans!.Ethernet5).toContain(30);
  });

  it("tagged add migrates an existing access VLAN to the trunk native", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    runSwitchTerminalCommand(msw, "config vlan add 40");
    runSwitchTerminalCommand(msw, "config vlan member add 30 Ethernet4");
    runSwitchTerminalCommand(msw, "config vlan member add -t 40 Ethernet4");
    expect(msw.config.portModes!.Ethernet4).toBe("trunk");
    expect(msw.config.trunkNativeVlans!.Ethernet4).toBe(30);
    expect(msw.config.trunkAllowedVlans!.Ethernet4).toContain(40);
  });

  it("config vlan member del removes an untagged membership", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    runSwitchTerminalCommand(msw, "config vlan member add 30 Ethernet4");
    runSwitchTerminalCommand(msw, "config vlan member del 30 Ethernet4");
    expect(msw.config.portVlans!.Ethernet4).toBeUndefined();
  });

  it("removing the last tagged member collapses the trunk back to access", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan add 30");
    runSwitchTerminalCommand(msw, "config vlan member add -t 30 Ethernet5");
    runSwitchTerminalCommand(msw, "config vlan member del 30 Ethernet5");
    expect(msw.config.portModes!.Ethernet5).toBeUndefined();
  });

  it("errors when adding a member to a non-existent VLAN (SONiC requires it first)", () => {
    const msw = loadSwitch();
    runSwitchTerminalCommand(msw, "config vlan member add 999 Ethernet4");
    expect(state.terminal.lines.some(l => l.kind === "error")).toBe(true);
  });
});

describe("runTerminalCommand — dispatch by device type", () => {
  beforeEach(() => resetState());

  it("dispatches to the router handler", () => {
    loadRouter();
    state.terminal.mode = "config";
    runTerminalCommand("ip route 10.0.0.0/24 192.168.1.1");
    const rtr = state.devices.find(d => d.id === "rtr")!;
    expect(rtr.config.staticRoutes).toContainEqual({ network: "10.0.0.0/24", nextHop: "192.168.1.1" });
  });

  it("dispatches a computer ip-addr command to setHostIp", () => {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    state.terminal.deviceId = "pc1";
    runTerminalCommand("ip addr add 10.0.0.5/24 dev eth0");
    const pc = state.devices.find(d => d.id === "pc1")!;
    expect(pc.config.ipv4Address).toBe("10.0.0.5");
  });

  it("reports a ping validation error (no simulation started)", () => {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    state.terminal.deviceId = "pc1";
    runTerminalCommand("ping nosuchhost");
    expect(state.terminal.lines.some(l => l.text.startsWith("ping:"))).toBe(true);
    expect(state.simulation.status).toBe("idle");
  });

  it("errors when no device is attached", () => {
    state.terminal.deviceId = null;
    runTerminalCommand("ip addr show");
    expect(state.terminal.lines.some(l => l.text.includes("No device"))).toBe(true);
  });
});

describe("a powered-off device has no working shell (R42)", () => {
  beforeEach(() => resetState());

  function open(name: string) {
    const device = state.devices.find(d => d.name === name)!;
    state.terminal = { ...state.terminal, deviceId: device.id, lines: [], mode: "exec" };
    return device;
  }

  it("refuses a host command with the reason, changes nothing and takes no undo point", () => {
    runConsoleScript(`
      add computer PC1 at 0 0
      ip PC1 10.0.0.1/24
    `);
    const pc = open("PC1");
    runConsoleScript("power PC1 off");
    const undoDepth = state.undoStack.length;
    const result = runTerminalCommand("ip addr add 10.0.0.9/24 dev eth0");
    expect(result.ok).toBe(false);
    expect(result.lines.map(l => l.text)).toEqual(["PC1 is powered off."]);
    expect(pc.config.ipv4Address).toBe("10.0.0.1");
    expect(state.undoStack.length).toBe(undoDepth);
    // A traceroute used to print thirty silent hops from a dead machine.
    expect(runTerminalCommand("traceroute 10.0.0.2").lines.map(l => l.text)).toEqual(["PC1 is powered off."]);
  });

  it("refuses a router's config commands too", () => {
    runConsoleScript("add router R1 at 0 0");
    const router = open("R1");
    state.terminal.mode = "config";
    runConsoleScript("power R1 off");
    expect(runTerminalCommand("ip route 10.9.0.0/24 10.0.0.2").ok).toBe(false);
    expect(router.config.staticRoutes || []).toEqual([]);
    expect(state.terminal.lines.map(l => l.text)).toEqual(["R1 is powered off."]);
  });

  it("still lets `clear` tidy the scrollback, and works again once powered on", () => {
    runConsoleScript("add computer PC1 at 0 0");
    const pc = open("PC1");
    runConsoleScript("power PC1 off");
    runTerminalCommand("ip addr show");
    expect(state.terminal.lines.length).toBe(1);
    expect(runTerminalCommand("clear").ok).toBe(true);
    expect(state.terminal.lines).toEqual([]);
    runConsoleScript("power PC1 on");
    expect(runTerminalCommand("ip addr add 10.0.0.9/24 dev eth0").ok).toBe(true);
    expect(pc.config.ipv4Address).toBe("10.0.0.9");
  });

  it("the console's `cli` verb reports the refusal", () => {
    runConsoleScript(`
      add computer PC1 at 0 0
      power PC1 off
    `);
    const results = runConsoleScript("cli PC1 ip addr add 10.0.0.9/24 dev eth0");
    expect(results[0].ok).toBe(false);
    expect(results[0].output).toEqual(["PC1 is powered off."]);
  });

  it("the input's placeholder says why the shell is dead", () => {
    runConsoleScript("add computer PC1 at 0 0");
    open("PC1");
    runConsoleScript("power PC1 off");
    syncTerminal();
    expect((document.getElementById("terminalInput") as HTMLInputElement).placeholder).toContain("PC1 is powered off");
  });
});

describe("host CLI — the inspector-set commands", () => {
  beforeEach(() => resetState());
  function pc() {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    state.terminal.deviceId = "pc1";
    return state.devices.find(d => d.id === "pc1")!;
  }

  it("ip link set sets the MAC; an invalid one errors and doesn't apply", () => {
    const d = pc();
    runTerminalCommand("ip link set dev eth0 address 02:00:00:00:00:AB");
    expect(d.config.macAddress).toBe("02:00:00:00:00:AB");
    const before = d.config.macAddress;
    runTerminalCommand("ip link set dev eth0 address not-a-mac");
    expect(d.config.macAddress).toBe(before); // unchanged
    expect(state.terminal.lines.some(l => l.kind === "error" && /Invalid MAC/.test(l.text))).toBe(true);
  });

  it("ip route del default clears the gateway; rm /etc/resolv.conf clears DNS", () => {
    const d = pc();
    d.config.gatewayIpv4Address = "10.0.0.1";
    d.config.dnsServerIp = "10.0.0.53";
    runTerminalCommand("ip route del default");
    runTerminalCommand("rm /etc/resolv.conf");
    expect(d.config.gatewayIpv4Address).toBe("");
    expect(d.config.dnsServerIp).toBeUndefined();
  });

  it("an invalid `ip addr add` surfaces the error instead of silently applying", () => {
    const d = pc();
    runTerminalCommand("ip addr add 192.168.1.999/24 dev eth0");
    expect(d.config.ipv4Address || "").not.toBe("192.168.1.999");
    expect(state.terminal.lines.some(l => l.kind === "error" && /Invalid/.test(l.text))).toBe(true);
  });

  it("ip neigh flush all empties the ARP cache, undoably", () => {
    const d = pc();
    d.config.arpTable = [{ ipv4Address: "192.168.1.1", macAddress: "02:DE:AD:00:00:01" }];
    runTerminalCommand("ip neigh flush all");
    expect(d.config.arpTable).toEqual([]);
    expect(state.terminal.lines.at(-1)!.text).toBe("Flushed 1 ARP entry from eth0.");
    runConsoleScript("undo");
    expect(state.devices.find(x => x.id === "pc1")!.config.arpTable).toHaveLength(1);
    runTerminalCommand("ip neigh flush dev eth0");
    runTerminalCommand("ip neigh flush all");
    expect(state.terminal.lines.at(-1)!.text).toBe("ARP cache is already empty.");
  });
});

describe("runDeviceCommand — simulator-issued (injected) commands", () => {
  beforeEach(() => resetState());

  it("runs the command on the device and flags the echo + output as injected", () => {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    const pc = state.devices.find(d => d.id === "pc1")!;
    runDeviceCommand(pc, "ip addr add 10.1.2.3/24 dev eth0");
    expect(pc.config.ipv4Address).toBe("10.1.2.3");      // the command applied
    const session = state.terminalSessions.find(s => s.deviceId === pc.id)!;
    // The echoed command and its output line are both flagged injected.
    expect(session.lines.length).toBeGreaterThanOrEqual(2);
    expect(session.lines.every(l => l.injected)).toBe(true);
    expect(session.lines[0].text).toContain("ip addr add 10.1.2.3/24 dev eth0");
  });
});

describe("router CLI — faithfulness fixes", () => {
  beforeEach(() => resetState());

  it("interface retargets directly from interface mode (no need to exit first)", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    runRouterTerminalCommand(rtr, "interface Ethernet1");
    expect(state.terminal.interfacePeerId).toBe("sw-a");
    state.terminal.lines = [];
    runRouterTerminalCommand(rtr, "interface Ethernet2"); // retarget while in interface mode
    expect(state.terminal.mode).toBe("interface");
    expect(state.terminal.interfacePeerId).toBe("sw-b");
    expect(hasError()).toBe(false);
  });

  it("enable is rejected from configuration mode", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    state.terminal.lines = [];
    runRouterTerminalCommand(rtr, "enable"); // not a config command
    expect(state.terminal.mode).toBe("config"); // unchanged
    expect(hasError()).toBe(true);
  });

  it("no ip route requires the prefix and matches the stored CIDR route", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    runRouterTerminalCommand(rtr, "ip route 10.0.0.0/24 192.168.10.2");
    expect((rtr.config.staticRoutes || []).length).toBe(1);
    state.terminal.lines = [];
    runRouterTerminalCommand(rtr, "no ip route 10.0.0.0"); // bare network — rejected
    expect(hasError()).toBe(true);
    expect((rtr.config.staticRoutes || []).length).toBe(1);
    runRouterTerminalCommand(rtr, "no ip route 10.0.0.0/24"); // with prefix — removes
    expect((rtr.config.staticRoutes || []).length).toBe(0);
  });

  it("RIP network with host bits is stored masked", () => {
    const rtr = loadRouter();
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    runRouterTerminalCommand(rtr, "router rip");
    runRouterTerminalCommand(rtr, "network 192.168.5.7/24");
    expect(rtr.config.rip!.networks).toContain("192.168.5.0/24");
    expect(rtr.config.rip!.networks).not.toContain("192.168.5.7/24");
  });
});

describe("hostname — a CLI device's name is its hostname", () => {
  beforeEach(() => resetState());

  function loadHost() {
    const topo = basicTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    state.dock.open = true;
    state.terminal.deviceId = "pc1";
    state.terminal.mode = "exec";
    return state.devices.find(d => d.id === "pc1")!;
  }

  it("`hostname <name>` renames the host (which is its canvas name)", () => {
    const pc = loadHost();
    runTerminalCommand("hostname web-01");
    expect(pc.name).toBe("web-01");
    expect(hasError()).toBe(false);
  });

  it("`hostname` with no args prints the current name", () => {
    const pc = loadHost();
    runTerminalCommand("hostname");
    expect(state.terminal.lines.some(l => l.text === pc.name)).toBe(true);
  });

  it("`hostnamectl set-hostname` and `echo > /etc/hostname` both set it", () => {
    const pc = loadHost();
    runTerminalCommand("hostnamectl set-hostname alpha");
    expect(pc.name).toBe("alpha");
    runTerminalCommand("echo beta > /etc/hostname");
    expect(pc.name).toBe("beta");
    expect(hasError()).toBe(false);
  });

  it("rejects an invalid hostname and leaves the name unchanged", () => {
    const pc = loadHost();
    const before = pc.name;
    runTerminalCommand("hostname _nope");   // can't start with a hyphen/underscore
    expect(pc.name).toBe(before);
    expect(hasError()).toBe(true);
  });

  it("router `hostname` renames it, but only in config mode", () => {
    const rtr = loadRouter();
    const before = rtr.name;
    runRouterTerminalCommand(rtr, "hostname R9");   // exec mode → refused
    expect(rtr.name).toBe(before);
    runRouterTerminalCommand(rtr, "enable");
    runRouterTerminalCommand(rtr, "configure terminal");
    runRouterTerminalCommand(rtr, "hostname R9");
    expect(rtr.name).toBe("R9");
  });

  it("switch `config hostname` renames it", () => {
    const topo = vlanTopology();
    state.devices = topo.devices as any;
    state.links = topo.links as any;
    state.terminal.deviceId = "msw";
    const sw = state.devices.find(d => d.id === "msw")!;
    runSwitchTerminalCommand(sw, "config hostname Core-SW");
    expect(sw.name).toBe("Core-SW");
  });
});

describe("router-on-a-stick from the FRR shell (sub-interfaces are created by naming them)", () => {
  function roas() {
    resetState();
    runConsoleScript("add router R1 at 0 0\nadd switch SW at 200 0\nmanaged SW on\nlink R1 SW");
    const r1 = state.devices.find(d => d.name === "R1")!;
    state.terminal = { deviceId: r1.id, mode: "config", interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    const run = (c: string) => { const n = state.terminal.lines.length; runRouterTerminalCommand(r1, c); return state.terminal.lines.slice(n).map((l: any) => l.text).join(" "); };
    const tagged = () => r1.config!.interfaces!.filter(i => i.vlanTag != null).map(i => `${i.vlanTag}=${i.ipv4Address}`).sort();
    return { r1, run, tagged };
  }
  it("base + encapsulation creates the .N sub-interface and leaves the base untagged", () => {
    const { r1, run, tagged } = roas();
    run("interface Ethernet1");
    run("encapsulation dot1q 10");
    expect(state.terminal.interfaceVlanTag).toBe(10);
    run("ip address 192.168.10.1/24");
    expect(tagged()).toEqual(["10=192.168.10.1"]);
    run("exit");
    expect(run("interface Ethernet1")).not.toContain("Unknown");   // the base is still enterable, untagged
    expect(state.terminal.interfaceVlanTag).toBeNull();
  });
  it("interface Ethernet1.20 creates a second sub-interface; the base stays enterable", () => {
    const { run, tagged } = roas();
    run("interface Ethernet1"); run("encapsulation dot1q 10"); run("ip address 192.168.10.1/24"); run("exit");
    expect(run("interface Ethernet1.20")).not.toContain("Unknown");
    run("ip address 192.168.20.1/24");
    expect(tagged()).toEqual(["10=192.168.10.1", "20=192.168.20.1"]);   // TWO sub-interfaces (this used to be impossible)
    run("exit");
    expect(run("interface Ethernet1")).not.toContain("Unknown");           // the base, even with sub-interfaces present
    expect(state.terminal.interfaceVlanTag).toBeNull();
  });
  it("encapsulation on a sub-interface retags it; a bogus name is still unknown", () => {
    const { run, tagged } = roas();
    run("interface Ethernet1.10"); run("ip address 192.168.10.1/24");
    run("encapsulation dot1q 30");
    expect(tagged()).toEqual(["30=192.168.10.1"]);
    expect(run("interface Ethernet9.5")).toContain("Unknown");
  });
  // R40: retagging used to create a second Ethernet1.10 with another subnet —
  // unselectable, and a later `ip address` overwrote the first.
  it("retagging a sub-interface onto a VLAN a sibling carries is refused, with no undo point", () => {
    const { run, tagged } = roas();
    run("interface Ethernet1.10"); run("ip address 192.168.10.1/24"); run("exit");
    run("interface Ethernet1.20"); run("ip address 192.168.20.1/24");
    const depth = state.undoStack.length;
    const out = run("encapsulation dot1q 10");
    expect(out).toContain("% VLAN 10 is already carried by sub-interface Ethernet1.10");
    expect(tagged()).toEqual(["10=192.168.10.1", "20=192.168.20.1"]);
    expect(state.terminal.interfaceVlanTag).toBe(20);              // still configuring .20
    expect(state.undoStack.length).toBe(depth);
    run("ip address 192.168.21.1/24");                             // …which edits .20, not .10
    expect(tagged()).toEqual(["10=192.168.10.1", "20=192.168.21.1"]);
  });
  it("re-stating the sub-interface's own VLAN is a no-op; a free VLAN still retags", () => {
    const { run, tagged } = roas();
    run("interface Ethernet1.10"); run("ip address 192.168.10.1/24");
    const depth = state.undoStack.length;
    expect(run("encapsulation dot1q 10")).toBe("Encapsulation is already 802.1Q VLAN 10.");
    expect(state.undoStack.length).toBe(depth);
    expect(run("encapsulation dot1q 30")).toContain("Encapsulation set to 802.1Q VLAN 30");
    expect(tagged()).toEqual(["30=192.168.10.1"]);
  });
  it("on the base, naming a VLAN that exists selects that sub-interface rather than duplicating it", () => {
    const { run, tagged } = roas();
    run("interface Ethernet1.10"); run("ip address 192.168.10.1/24"); run("exit");
    run("interface Ethernet1");
    run("encapsulation dot1q 10");
    expect(state.terminal.interfaceVlanTag).toBe(10);
    expect(tagged()).toEqual(["10=192.168.10.1"]);
  });
});

describe("terminal targets by name (G2-02) and `no network` symmetry (G2-04)", () => {
  let raf: any;
  beforeAll(() => { raf = (globalThis as any).requestAnimationFrame; (globalThis as any).requestAnimationFrame = () => 0; });
  afterAll(() => { (globalThis as any).requestAnimationFrame = raf; });
  it("`ping <laptop>` from a PC terminal targets the laptop's ADDRESS, not the literal name", () => {
    resetState();
    runConsoleScript("add computer PC at 0 0\nadd laptop L at 0 200\nadd access-point AP at 200 200\nadd switch SW at 200 0\nlink PC SW\nlink AP SW\nlink L AP\nip PC 10.0.0.5/24\nip L 10.0.0.6/24");
    state.options.instantDns = true;
    const pc = state.devices.find(d => d.name === "PC")!;
    state.terminal = { deviceId: pc.id, mode: "exec", interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    runHostTerminalCommand(pc, "ping L");
    expect(state.simulation.pingTargetIp).toBe("10.0.0.6");   // was "L"
  });
  it("`no network` removes exactly what `network` added, masked, and by interface name too", () => {
    resetState();
    runConsoleScript("add router R1 at 0 0\nadd switch SW at 200 0\nlink R1 SW\ninterface R1 SW ip 192.168.1.1/24");
    const r1 = state.devices.find(d => d.name === "R1")!;
    state.terminal = { deviceId: r1.id, mode: "rip", interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    r1.config!.rip = { enabled: true, networks: [], passiveInterfaces: [], learnedRoutes: [] } as any;
    runRouterTerminalCommand(r1, "network 192.168.1.5/24");
    expect(r1.config!.rip!.networks).toEqual(["192.168.1.0/24"]);
    runRouterTerminalCommand(r1, "no network 192.168.1.5/24");
    expect(r1.config!.rip!.networks).toEqual([]);                // used to stay ["192.168.1.0/24"]
    runRouterTerminalCommand(r1, "network Ethernet1");
    runRouterTerminalCommand(r1, "no network Ethernet1");
    expect(r1.config!.rip!.networks).toEqual([]);
    const n = state.terminal.lines.length;
    runRouterTerminalCommand(r1, "no network 10.9.0.0/16");
    expect(state.terminal.lines.slice(n).some((l: any) => /not a RIP network/.test(l.text))).toBe(true);
  });
});

describe("P3 sweep — switch shell", () => {
  const managed = () => {
    resetState();
    runConsoleScript("add switch SW at 0 0\nadd computer A at -200 0\nadd computer B at 200 0\nlink SW A\nlink SW B\nmanaged SW on\nvlan SW add 20");
    const sw = state.devices.find(d => d.name === "SW")!;
    state.terminal = { deviceId: sw.id, mode: "exec", interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    return sw;
  };
  it("a rejected mirror (unknown port) pushes no undo entry", () => {
    const sw = managed(); const before = state.undoStack.length;
    runSwitchTerminalCommand(sw, "config mirror_session span add MON Ethernet9");
    expect(state.undoStack.length).toBe(before);
  });
  it("deleting a non-member VLAN from a port pushes no undo entry and says so", () => {
    const sw = managed(); const before = state.undoStack.length; const n = state.terminal.lines.length;
    runSwitchTerminalCommand(sw, "config vlan member del 20 Ethernet1");
    expect(state.undoStack.length).toBe(before);
    expect(state.terminal.lines.slice(n).some((l: any) => /not a member/.test(l.text))).toBe(true);
  });
  it("`config vlan del` also clears trunk allow-lists and native VLANs referencing the VLAN", () => {
    const sw = managed();
    runSwitchTerminalCommand(sw, "config vlan member add -t 20 Ethernet1");
    runSwitchTerminalCommand(sw, "config vlan member add 20 Ethernet2");
    runSwitchTerminalCommand(sw, "config vlan del 20");
    expect(JSON.stringify(sw.config!.trunkAllowedVlans || {})).not.toContain("20");
    expect(JSON.stringify(sw.config!.trunkNativeVlans || {})).not.toContain("20");
    expect(JSON.stringify(sw.config!.portVlans || {})).not.toContain("20");
  });
  it("the running-config names a trunk carrying all VLANs instead of omitting it", () => {
    const sw = managed();
    setSwitchPortMode(sw, "Ethernet1", "trunk");          // no allow-list = all VLANs
    expect(showSwitchRunningConfig(sw)).toContain("Ethernet1: trunk carrying all VLANs");
  });
});

// R89: the listing began `hostname X`, a line the switch's own shell rejects.
describe("switch running-config is made of lines its shell accepts (R89)", () => {
  beforeEach(() => resetState());

  it("every non-comment line replays on a fresh switch without an error", () => {
    const cabling = `
      add switch SW1 at 0 0
      managed SW1
      add computer PC1 at 100 0
      add computer PC2 at 200 0
      link PC1 SW1
      link PC2 SW1
    `;
    runConsoleScript(cabling + `
      vlan SW1 add 10
      port SW1 Ethernet1 vlan 10
      stp SW1 priority 4096
    `);
    const listing = showSwitchRunningConfig(state.devices.find(d => d.name === "SW1")!).split("\n");
    expect(listing[0]).toBe("config hostname SW1");
    expect(listing.length).toBeGreaterThan(3);

    runConsoleScript("clear\n" + cabling.replace("add switch SW1", "add switch OTHER").replace(/SW1/g, "OTHER"));
    const fresh = state.devices.find(d => d.name === "OTHER")!;
    state.terminal = { ...state.terminal, deviceId: fresh.id, lines: [] };
    for (const line of listing.filter(l => !l.startsWith("#"))) {
      const result = runTerminalCommand(line);
      expect({ line, ok: result.ok }).toEqual({ line, ok: true });
    }
    expect(fresh.name).toBe("SW1");                              // the hostname line took effect
    expect(showSwitchRunningConfig(fresh).split("\n")).toEqual(listing);
  });

  it("a switch with nothing configured lists its hostname and a comment", () => {
    runConsoleScript("add switch SW1 at 0 0\nmanaged SW1");
    const sw = state.devices.find(d => d.name === "SW1")!;
    expect(showSwitchRunningConfig(sw)).toBe("config hostname SW1\n# (no VLAN configuration)");
  });
});

// R88: a command that changes nothing used to take an undo point (a dead Undo
// press) and clear the redo branch, and several reported a change ("Added VLAN
// 10", "Removed VLAN 999") that had not happened.
describe("a command that changes nothing takes no undo point and keeps redo (R88)", () => {
  beforeEach(() => {
    resetState();
    runConsoleScript(`
      add switch SW1 at 0 0
      managed SW1
      add computer PC1 at 100 0
      add router R1 at 200 0
      add attacker RT at 300 0
      link PC1 SW1
      link R1 SW1
      vlan SW1 add 10
      port SW1 Ethernet2 mode trunk
      port SW1 Ethernet2 allowed add 10
      stp SW1 off
      nameserver PC1 10.0.0.53
      redteam RT attacks scan,sweep
      add computer SPARE at 400 0
    `);
    runConsoleScript("undo");                     // leave something on the redo stack
  });

  // Each command must leave both stacks exactly as they were.
  const stacks = () => `${state.undoStack.length}/${state.redoStack.length}`;
  const unchanged = (run: () => unknown) => { const before = stacks(); expect(state.redoStack.length).toBeGreaterThan(0); run(); expect(stacks()).toBe(before); };
  const sw = () => state.devices.find(d => d.name === "SW1")!;
  const shell = (name: string, mode = "exec") => {
    const device = state.devices.find(d => d.name === name)!;
    state.terminal = { ...state.terminal, deviceId: device.id, lines: [], mode, interfacePeerId: null, interfaceVlanTag: null, interfaceName: null } as any;
    return (c: string) => { const n = state.terminal.lines.length; runTerminalCommand(c); return state.terminal.lines.slice(n).filter(l => l.kind !== "command").map(l => l.text).join(" "); };
  };

  it("the switch shell: an existing VLAN, a missing VLAN, STP already off", () => {
    const run = shell("SW1");
    unchanged(() => expect(run("config vlan add 10")).toBe("Error: Vlan10 already exists"));
    unchanged(() => expect(run("config vlan del 999")).toBe("Error: Vlan999 doesn't exist"));
    unchanged(() => expect(run("config spanning_tree disable")).toBe("Spanning tree is already disabled."));
    unchanged(() => expect(run("config mirror_session remove MON")).toBe("No mirror session is configured."));
    expect(sw().config.vlans!.map(v => v.id)).toEqual([1, 10]);
  });

  it("the console's switch verbs: the same value again", () => {
    unchanged(() => expect(runConsoleScript("vlan SW1 add 10")[0]).toEqual({ ok: true, output: ["VLAN 10 already exists."] }));
    unchanged(() => expect(runConsoleScript("vlan SW1 del 999")[0].ok).toBe(false));
    unchanged(() => runConsoleScript("stp SW1 off"));
    unchanged(() => runConsoleScript("port SW1 Ethernet2 mode trunk"));
    unchanged(() => runConsoleScript("port SW1 Ethernet1 vlan 1"));
    unchanged(() => runConsoleScript("port SW1 Ethernet2 native 1"));
    unchanged(() => runConsoleScript("port SW1 Ethernet2 allowed add 10"));
    unchanged(() => runConsoleScript("port SW1 Ethernet2 allowed remove 20"));
  });

  it("a host's nameserver, a router's `no ip address`, and a Red Team plan", () => {
    unchanged(() => runConsoleScript("nameserver PC1 10.0.0.53"));
    unchanged(() => runConsoleScript("redteam RT attacks scan,sweep"));
    const run = shell("R1", "config");
    run("interface Ethernet1");
    unchanged(() => run("no ip address"));
    run("exit"); run("interface Ethernet3");                 // a port with no cable
    unchanged(() => run("no ip address"));
    expect(state.devices.find(d => d.name === "R1")!.config.interfaces!.some(i => i.peerId === "")).toBe(false);
  });

  it("a real change still takes exactly one undo point and clears redo", () => {
    const depth = state.undoStack.length;
    expect(runConsoleScript("vlan SW1 add 20")[0].output).toEqual(["Added VLAN 20."]);
    expect(runConsoleScript("vlan SW1 add 20 Sales")[0].output).toEqual(["Renamed VLAN 20 to Sales."]);
    runConsoleScript("stp SW1 on");
    expect(state.undoStack.length).toBe(depth + 3);
    expect(state.redoStack.length).toBe(0);
  });
});

describe("P3 sweep — router shell", () => {
  const router = (mode: string) => {
    resetState();
    runConsoleScript("add router R1 at 0 0\nadd switch SW at 200 0\nlink R1 SW\ninterface R1 SW ip 10.0.0.1/24");
    const r1 = state.devices.find(d => d.name === "R1")!;
    state.terminal = { deviceId: r1.id, mode, interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    const run = (c: string) => { const n = state.terminal.lines.length; runRouterTerminalCommand(r1, c); return state.terminal.lines.slice(n).map((l: any) => l.text).join(" "); };
    return { r1, run };
  };
  it("iptables is refused in a sub-mode, as the registry advertises", () => {
    const { run } = router("config");
    run("interface Ethernet1");   // a real interface mode — one with no interface selected is reconciled away
    expect(run("iptables -L")).toContain("Leave the sub-mode");
  });
  it("removing a port-forward that does not exist is an error and pushes no undo", () => {
    const { run } = router("config"); const before = state.undoStack.length;
    expect(run("no ip nat inside source static tcp 10.0.0.5 80 203.0.113.1 80")).toContain("No port-forward");
    expect(state.undoStack.length).toBe(before);
  });
  // R84: `no passive-interface` compared the raw token, so a case variant
  // removed nothing, yet reported success and took an undo point.
  it("no passive-interface resolves the name as passive-interface does, and a no-op takes no undo point", () => {
    const { r1, run } = router("rip");
    r1.config!.rip = { enabled: true, networks: [], passiveInterfaces: [], learnedRoutes: [] } as any;
    run("passive-interface Ethernet1");
    let depth = state.undoStack.length;
    expect(run("passive-interface ethernet1")).toBe("Ethernet1 is already passive.");
    expect(state.undoStack.length).toBe(depth);
    expect(run("no passive-interface ETHERNET1")).toBe("Removed Ethernet1 from passive interfaces.");
    expect(r1.config!.rip!.passiveInterfaces).toEqual([]);
    expect(state.undoStack.length).toBe(depth + 1);
    depth = state.undoStack.length;
    expect(run("no passive-interface Ethernet1")).toBe("% Ethernet1 is not a passive interface on this router.");
    expect(run("no passive-interface Ethernet9")).toBe("% Ethernet9 is not a passive interface on this router.");
    expect(state.undoStack.length).toBe(depth);
  });

  // R85: `ip route` stored the prefix as typed, so `no ip route <network>` could
  // not remove it and a duplicate went undetected. (Fixed with the shared
  // static-route mutators, R37; pinned here from the shell.)
  it("ip route stores the masked network, so no ip route removes it and a duplicate is a no-op", () => {
    const { r1, run } = router("config");
    run("ip route 10.9.0.77/24 192.168.10.2");
    expect(r1.config!.staticRoutes).toEqual([{ network: "10.9.0.0/24", nextHop: "192.168.10.2" }]);
    const depth = state.undoStack.length;
    expect(run("ip route 10.9.0.200/24 192.168.10.2")).toContain("already configured");
    expect(r1.config!.staticRoutes).toHaveLength(1);
    expect(state.undoStack.length).toBe(depth);
    expect(run("no ip route 10.9.0.0/24")).toContain("Removed 1 static route");
    expect(r1.config!.staticRoutes).toEqual([]);
    run("ip route 10.9.0.0/24 192.168.10.2");
    expect(run("no ip route 10.9.0.31/24 192.168.10.2")).toContain("Removed 1 static route");   // host bits on the way out too
    expect(r1.config!.staticRoutes).toEqual([]);
  });

  it("passive-interface validates the interface and canonicalises its name", () => {
    const { r1, run } = router("rip");
    r1.config!.rip = { enabled: true, networks: [], passiveInterfaces: [], learnedRoutes: [] } as any;
    expect(run("passive-interface Ethernet9")).toContain("Unknown interface");
    run("passive-interface ethernet1");
    expect(r1.config!.rip!.passiveInterfaces).toEqual(["Ethernet1"]);
  });
  it("show running-config includes the static port-forwards", () => {
    const { r1, run } = router("config");
    run("ip nat inside source static tcp 10.0.0.5 80 203.0.113.1 8080");
    expect(showRouterRunningConfig(r1)).toContain("ip nat inside source static tcp 10.0.0.5 80 203.0.113.1 8080");
  });
});

// R33: a router session's CLI mode points at configuration (the RIP process, one
// sub-interface). Undo rewound that configuration but not the mode, so the next
// `network` dereferenced a RIP block that no longer existed (a TypeError that
// escaped the submit) and `ip address` silently recreated the undone
// sub-interface. The mode is now reconciled against the live router.
describe("router shell — a CLI mode whose target is gone falls back to config mode (R33)", () => {
  function shell() {
    resetState();
    runConsoleScript("add router R1 at 0 0\nadd switch SW at 200 0\nmanaged SW on\nlink R1 SW\ninterface R1 SW ip 10.0.0.1/24");
    const r1 = () => state.devices.find(d => d.name === "R1")!;   // undo replaces the device objects
    state.terminal = { deviceId: r1().id, mode: "config", interfacePeerId: null, interfaceVlanTag: null, lines: [], history: [], historyIndex: -1 } as any;
    state.terminalSessions = [state.terminal];
    const run = (c: string) => { const n = state.terminal.lines.length; runRouterTerminalCommand(r1(), c); return state.terminal.lines.slice(n).map((l: any) => l.text).join(" "); };
    return { r1, run };
  }

  it("undoing `router rip` leaves rip mode: `network` reports it instead of throwing", () => {
    const { r1, run } = shell();
    run("router rip");
    expect(state.terminal.mode).toBe("rip");
    undo();
    expect(r1().config!.rip?.enabled).toBeFalsy();
    let out = "";
    expect(() => { out = run("network 10.0.0.0/24"); }).not.toThrow();
    expect(state.terminal.mode).toBe("config");
    expect(out).toContain("RIP is no longer enabled on R1");
    expect(out).toContain("Enter router rip mode first");
    expect(r1().config!.rip?.networks ?? []).toEqual([]);   // nothing was configured behind the learner's back
  });

  it("every RIP sub-mode command survives the undo", () => {
    for (const cmd of ["network 10.0.0.0/24", "no network 10.0.0.0/24", "passive-interface Ethernet1", "no passive-interface Ethernet1"]) {
      const { run } = shell();
      run("router rip");
      undo();
      expect(() => run(cmd)).not.toThrow();
      expect(state.terminal.mode).toBe("config");
    }
  });

  it("redo brings the RIP process back, and `router rip` re-enters it", () => {
    const { r1, run } = shell();
    run("router rip");
    undo();
    run("exit");                       // reconciled to config, then exit → privileged
    redo();
    expect(r1().config!.rip?.enabled).toBe(true);
    run("configure terminal");
    run("router rip");
    run("network 10.0.0.0/24");
    expect(r1().config!.rip!.networks).toEqual(["10.0.0.0/24"]);
  });

  it("`no router rip` in a script, then a stale rip-mode session, is reconciled the same way", () => {
    const { r1, run } = shell();
    run("router rip");
    r1().config!.rip = { enabled: false, networks: [], passiveInterfaces: [], learnedRoutes: [] };   // disabled from elsewhere
    expect(run("network 10.0.0.0/24")).toContain("RIP is no longer enabled");
  });

  it("an undone sub-interface is not silently recreated by the next `ip address`", () => {
    const { r1, run } = shell();
    run("interface Ethernet1.20");     // naming it creates it (one undo point)
    expect(r1().config!.interfaces!.some(i => i.vlanTag === 20)).toBe(true);
    undo();
    expect(r1().config!.interfaces!.some(i => i.vlanTag === 20)).toBe(false);
    const out = run("ip address 192.168.20.1/24");
    expect(out).toContain("Sub-interface .20 no longer exists");
    expect(out).toContain("Interface mode required");
    expect(state.terminal.mode).toBe("config");
    expect(state.terminal.interfacePeerId).toBeNull();
    expect(r1().config!.interfaces!.some(i => i.vlanTag === 20)).toBe(false);
  });

  it("an interface command typed in config mode is answered as one, not expanded to iptables", () => {
    const { run } = shell();
    expect(run("ip address 10.0.0.9/24")).toBe("% Interface mode required.");
    expect(run("ip nat inside")).toBe("% Interface mode required.");
    expect(run("ipt -L")).not.toContain("Interface mode");   // a real abbreviation of iptables still expands
  });
  // R11: `ip` is not an abbreviation of `iptables`, so an ABBREVIATED interface
  // command in the wrong mode is diagnosed too (the fully spelled one already was).
  it("an abbreviated interface command in config or privileged mode is not rewritten as iptables", () => {
    const { run } = shell();
    for (const mode of ["config", "privileged"] as const) {
      state.terminal.mode = mode;
      expect(run("ip add 10.0.0.9/24")).toBe("% Interface mode required.");
      expect(run("ip addr 10.0.0.9/24")).toBe("% Interface mode required.");
      expect(run("ip nat in")).toBe("% Interface mode required.");
      expect(run("no ip addr")).toBe("% Interface mode required.");
      expect(run("ip")).not.toContain("iptables");
      state.terminal.mode = mode;
    }
    state.terminal.mode = "config";
    expect(run("ipt -L")).toContain("Chain");                  // three letters still abbreviate it
    expect(run("iptables -L")).toContain("Chain");
    expect(run("ip ro 10.9.0.0/24 192.168.10.2")).not.toContain("%");   // and `ip route` still abbreviates
  });

  // The port is the same port with or without its cable, so the shell stays on
  // it (it used to be thrown back to configuration mode mid-edit) and goes on
  // editing the one entry — never a phantom second interface.
  it("an unplugged cable leaves the shell on its port, configuring it by name", () => {
    const { r1, run } = shell();
    run("interface Ethernet1");
    const before = r1().config!.interfaces!.length;
    const mark = state.terminal.lines.length;
    runConsoleScript("unlink R1 SW");
    expect(state.terminal.lines.slice(mark).map(l => l.text).join(" ")).toContain("% Ethernet1 is no longer cabled — still configuring it.");
    expect(state.terminal.mode).toBe("interface");
    expect(state.terminal.interfacePeerId).toBeNull();
    expect(state.terminal.interfaceName).toBe("Ethernet1");
    const out = run("ip address 10.9.9.1/24");
    expect(out).toContain("Ethernet1 is not cabled — it stays down");
    expect(r1().config!.interfaces!.map(i => `${i.peerId ? "peer" : i.name}=${i.ipv4Address}`)).toEqual(["Ethernet1=10.9.9.1"]);
    expect(r1().config!.interfaces!.length).toBe(before);
    undo(); undo();                                                  // the address, then the unlink
    expect(run("ip address 10.0.0.9/24")).toContain("Ethernet1 is now cabled to SW");
    expect(r1().config!.interfaces!.find(i => i.peerId)!.ipv4Address).toBe("10.0.0.9");
  });

  it("a shell on a sub-interface follows it onto the unplugged port, and back onto the next cable", () => {
    const { r1, run } = shell();
    run("interface Ethernet1.10");
    run("ip address 192.168.10.1/24");
    runConsoleScript("unlink R1 SW");
    expect(state.terminal.mode).toBe("interface");
    expect({ name: state.terminal.interfaceName, tag: state.terminal.interfaceVlanTag }).toEqual({ name: "Ethernet1", tag: 10 });
    expect(run("ip address 192.168.10.254/24")).toContain("% Ethernet1.10 is not cabled");   // names the sub-interface
    expect(r1().config!.interfaces!.find(i => i.vlanTag === 10)).toMatchObject({ peerId: "", name: "Ethernet1", ipv4Address: "192.168.10.254" });
    // Retagging works on the unplugged port too (it is kept by the port's name).
    expect(run("encapsulation dot1q 20")).toContain("Encapsulation set to 802.1Q VLAN 20");
    expect(r1().config!.interfaces!.filter(i => i.peerId === "" && i.name === "Ethernet1").map(i => i.vlanTag)).toEqual([null, 20]);
    run("encapsulation dot1q 10");
    runConsoleScript("add switch SW2 at 200 200\nlink R1 SW2");
    expect(run("ip address 192.168.10.1/24")).toContain("Ethernet1.10 is now cabled to SW2");
    expect(state.terminal.interfaceVlanTag).toBe(10);
    const sw2 = state.devices.find(d => d.name === "SW2")!.id;
    expect(r1().config!.interfaces!.find(i => i.peerId === sw2 && i.vlanTag === 10)!.ipv4Address).toBe("192.168.10.1");
  });

  it("a live mode is left alone (no notice, no fallback)", () => {
    const { run } = shell();
    run("interface Ethernet1");
    const lines = state.terminal.lines.length;
    syncTerminal();
    expect(state.terminal.mode).toBe("interface");
    run("exit");
    run("router rip");
    syncTerminal();
    expect(state.terminal.mode).toBe("rip");
    expect(state.terminal.lines.slice(lines).some((l: any) => /back in configuration mode/.test(l.text))).toBe(false);
  });

  it("the prompt follows at the next render, and the notice is written once", () => {
    const { r1, run } = shell();
    run("router rip");
    expect(terminalPromptText(r1())).toBe("R1(config-router)#");
    undo();
    syncTerminal();                    // what restoreSnapshot's bridge call does in the app
    syncTerminal();
    expect(terminalPromptText(r1())).toBe("R1(config)#");
    expect(state.terminal.lines.filter((l: any) => /RIP is no longer enabled/.test(l.text)).length).toBe(1);
  });

  it("the console's `cli` echoes the reconciled prompt", () => {
    const { r1 } = shell();
    runTerminalCommand("router rip");
    undo();
    const n = state.terminal.lines.length;
    runTerminalCommand("network 10.0.0.0/24");
    const echoed = state.terminal.lines.slice(n).find((l: any) => l.kind === "command")!;
    expect(echoed.text).toBe("R1(config)# network 10.0.0.0/24");
    expect(r1().config!.rip?.enabled).toBeFalsy();
  });
});

// R39: an uncabled router port has no peer, and config-if was keyed by peer id
// alone — `interface Ethernet3` entered the mode, then every command in it
// answered "Interface mode required" (later: "no longer cabled", for a port
// that never was). The session now holds the port's name, and the commands
// edit the by-name entry the inspector's "not connected" rows use.
describe("router shell — config-if on a port with no cable (R39)", () => {
  function shell() {
    resetState();
    runConsoleScript("add router R1 at 0 0\nadd switch SW at 200 0\nlink R1 SW\ninterface R1 SW ip 10.0.0.1/24");
    const r1 = () => state.devices.find(d => d.name === "R1")!;   // undo replaces the device objects
    state.terminal = { deviceId: r1().id, mode: "config", interfacePeerId: null, interfaceVlanTag: null, interfaceName: null, lines: [], history: [], historyIndex: -1 };
    state.terminalSessions = [state.terminal];
    const run = (c: string) => { const n = state.terminal.lines.length; runRouterTerminalCommand(r1(), c); return state.terminal.lines.slice(n).map(l => l.text).join(" "); };
    const byName = (name: string) => (r1().config.interfaces || []).find(i => i.peerId === "" && i.name === name);
    return { r1, run, byName };
  }

  it("`ip address` addresses the unplugged port, says it stays down, and is undoable", () => {
    const { r1, run, byName } = shell();
    expect(run("interface Ethernet3")).toBe("");
    expect(state.terminal.mode).toBe("interface");
    expect(state.terminal.interfaceName).toBe("Ethernet3");
    const out = run("ip address 10.3.0.1/24");
    expect(out).not.toContain("Interface mode required");
    expect(out).toContain("Ethernet3 is not cabled");
    expect(state.terminal.mode).toBe("interface");
    expect([byName("Ethernet3")!.ipv4Address, prefixOf(byName("Ethernet3"))]).toEqual(["10.3.0.1", 24]);
    expect(showRouterRunningConfig(r1())).toContain("interface Ethernet3\n ip address 10.3.0.1/24");
    undo();
    expect(byName("Ethernet3")?.ipv4Address || "").toBe("");
  });

  it("`no ip address`, `ip nat` and a bad address all act on that port", () => {
    const { run, byName } = shell();
    run("interface ethernet3");                                    // names match ignoring case
    expect(run("ip address 10.3.0.999")).toContain("Invalid IPv4 address");
    run("ip address 10.3.0.1/24");
    expect(run("ip nat inside")).toContain("ip nat inside");
    expect(byName("Ethernet3")!.natRole).toBe("inside");
    expect(run("no ip address")).not.toContain("Interface mode required");
    expect(byName("Ethernet3")!.ipv4Address).toBe("");
  });

  it("naming a sub-interface on an unplugged port creates it (as FRR does), kept by the port's name, one undo step", () => {
    const { r1, run } = shell();
    const undoDepth = state.undoStack.length;
    const sub = (tag: number) => (r1().config.interfaces || []).find(i => i.peerId === "" && i.name === "Ethernet3" && i.vlanTag === tag);
    const out = run("interface Ethernet3.10");
    expect(out).toContain("Ethernet3.10 is not cabled — it stays down");   // why it will not carry traffic yet
    expect(out).not.toContain("Unknown interface");
    expect(state.terminal.mode).toBe("interface");
    expect({ name: state.terminal.interfaceName, tag: state.terminal.interfaceVlanTag }).toEqual({ name: "Ethernet3", tag: 10 });
    expect(sub(10)).toMatchObject({ peerId: "", name: "Ethernet3", vlanTag: 10, ipv4Address: "" });
    expect(state.undoStack.length).toBe(undoDepth + 1);
    run("ip address 10.3.10.1/24");
    expect(sub(10)!.ipv4Address).toBe("10.3.10.1");
    expect(showRouterRunningConfig(r1())).toContain("interface Ethernet3.10\n encapsulation dot1q 10\n ip address 10.3.10.1/24");
    // Naming it again selects it: nothing changes, so no undo point.
    const depth = state.undoStack.length;
    run("interface Ethernet3.10");
    expect(state.undoStack.length).toBe(depth);
    undo(); undo();                                                  // the address, then the sub-interface
    expect(sub(10)).toBeUndefined();
    expect(state.undoStack.length).toBe(undoDepth);
  });

  it("`encapsulation dot1q` on an unplugged port makes (or selects) the sub-interface, and retags one", () => {
    const { r1, run } = shell();
    const subs = () => (r1().config.interfaces || []).filter(i => i.peerId === "" && i.name === "Ethernet3").map(i => i.vlanTag);
    run("interface Ethernet3");
    const undoDepth = state.undoStack.length;
    const out = run("encapsulation dot1q 20");
    expect(out).toContain("now configuring sub-interface .20");
    expect(out).toContain("Ethernet3.20 is not cabled");
    expect(state.terminal.interfaceVlanTag).toBe(20);
    expect(subs()).toEqual([20]);
    expect(state.undoStack.length).toBe(undoDepth + 1);
    run("interface Ethernet3");
    run("encapsulation dot1q 20");                                   // it exists: selected, no undo point
    expect(state.terminal.interfaceVlanTag).toBe(20);
    expect(state.undoStack.length).toBe(undoDepth + 1);
    run("interface Ethernet3.30");
    expect(run("encapsulation dot1q 20")).toContain("VLAN 20 is already carried by sub-interface Ethernet3.20");
    expect(run("encapsulation dot1q 40")).toContain("Encapsulation set to 802.1Q VLAN 40");
    expect(subs().sort()).toEqual([20, 40]);
    expect(run("no encapsulation")).toContain("Encapsulation removed");   // no base entry yet: .40 becomes the base
    expect(subs().sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([null, 20]);
    run("interface Ethernet3.20");
    expect(run("no encapsulation")).toContain("The base interface already exists");
  });

  it("names that are not a sub-interface of a free port are still unknown", () => {
    const { run } = shell();
    const undoDepth = state.undoStack.length;
    expect(run("interface Ethernet99")).toContain("Unknown interface Ethernet99");
    expect(run("interface Ethernet99.10")).toContain("Unknown interface Ethernet99.10");
    expect(run("interface Ethernet3.5000")).toContain("Unknown interface Ethernet3.5000");
    run("interface Ethernet3.10");
    run("exit");
    expect(run("interface Ethernet3.10.5")).toContain("Unknown interface Ethernet3.10.5");   // not a sub of a sub
    expect(state.undoStack.length).toBe(undoDepth + 1);
  });

  it("a cable landing on the port brings a sub-interface made there up, keyed by its new peer", () => {
    const { r1, run } = shell();
    run("interface Ethernet2.10");
    run("ip address 192.168.10.1/24");
    run("end");
    const out = runConsoleScript("add switch SW2 at 200 200\nlink R1 SW2").pop()!.output.join(" ");
    expect(out).toContain("R1 Ethernet2 keeps its sub-interface .10.");
    const sw2 = state.devices.find(d => d.name === "SW2")!.id;
    expect(r1().config.interfaces!.find(i => i.vlanTag === 10)).toMatchObject({ peerId: sw2, name: "", ipv4Address: "192.168.10.1" });
  });

  it("retargeting to a cabled interface, `exit` and `end` drop the port name", () => {
    const { r1, run } = shell();
    run("interface Ethernet3");
    run("interface Ethernet1");
    expect(state.terminal.interfaceName).toBeNull();
    expect(state.terminal.interfacePeerId).toBe(state.devices.find(d => d.name === "SW")!.id);
    run("ip address 10.0.0.254/24");
    expect(r1().config.interfaces!.find(i => i.peerId)!.ipv4Address).toBe("10.0.0.254");
    run("interface Ethernet3");
    run("exit");
    expect(state.terminal.mode).toBe("config");
    expect(state.terminal.interfaceName).toBeNull();
    expect(run("ip address 10.9.9.9/24")).toContain("Interface mode required");   // truly outside the mode
  });

  it("a cable plugged into the port mid-session moves the session onto that interface", () => {
    const { r1, run } = shell();
    run("interface Ethernet2");
    runConsoleScript("add switch SW2 at 200 200\nlink R1 SW2");      // the next free port: Ethernet2
    const out = run("ip address 10.2.0.1/24");
    expect(out).toContain("Ethernet2 is now cabled to SW2");
    const sw2 = state.devices.find(d => d.name === "SW2")!.id;
    expect(state.terminal.interfacePeerId).toBe(sw2);
    expect(state.terminal.interfaceName).toBeNull();
    expect(r1().config.interfaces!.find(i => i.peerId === sw2)!.ipv4Address).toBe("10.2.0.1");
  });

  it("a port removed mid-session falls back to config mode and says so", () => {
    const { run } = shell();
    run("interface Ethernet4");
    expect(state.terminal.mode).toBe("interface");
    expect(runConsoleScript("portcount R1 2").every(r => r.ok)).toBe(true);
    const out = run("ip address 10.4.0.1/24");
    expect(out).toContain("Ethernet4 no longer exists on R1");
    expect(out).toContain("Interface mode required");
    expect(state.terminal.mode).toBe("config");
  });
});

// A router port can be configured before it is cabled (the inspector's "not
// connected" rows, the shell's `interface EthernetN`). That configuration used
// to be left behind when a cable was plugged in: the cabled interface came up
// blank and the address vanished from view.
describe("a router port configured before it is cabled keeps its configuration", () => {
  beforeEach(() => resetState());

  const router = () => state.devices.find(d => d.name === "R1")!;
  const id = (name: string) => state.devices.find(d => d.name === name)!.id;
  const iface = (peer: string) => router().config.interfaces!.find(i => i.peerId === id(peer) && i.vlanTag == null);
  const byName = (name: string) => router().config.interfaces!.find(i => i.peerId === "" && i.name === name);
  const configure = (port: string, ...lines: string[]) => runConsoleScript([
    "cli R1 enable", "cli R1 configure terminal", `cli R1 interface ${port}`, ...lines.map(l => `cli R1 ${l}`), "cli R1 end",
  ].join("\n")).filter(r => !r.ok);
  const start = () => runConsoleScript("add router R1 at 0 0\nadd computer PC1 at 200 0\nip PC1 10.3.0.10/24\ngateway PC1 10.3.0.1");

  it("the address, prefix, NAT role and MAC follow the port onto the cable, and the link says so", () => {
    start();
    expect(configure("Ethernet1", "ip address 10.3.0.1/25", "ip nat inside")).toEqual([]);
    const mac = byName("Ethernet1")!.macAddress;
    const linked = runConsoleScript("link PC1 R1")[0];
    expect(linked.output.join(" ")).toContain("R1 Ethernet1 keeps its address 10.3.0.1/25 and its NAT inside role.");
    expect(iface("PC1")).toMatchObject({ ipv4Address: "10.3.0.1", prefixLength: 25, natRole: "inside", macAddress: mac });
    expect(byName("Ethernet1")).toBeUndefined();                    // re-keyed, not copied
    expect(router().config.interfaces!.length).toBe(1);
  });

  it("the network then works with no further configuration", () => {
    start();
    configure("Ethernet1", "ip address 10.3.0.1/24");
    runConsoleScript("link PC1 R1");
    const r = runConsoleScript("run ping PC1 10.3.0.1")[0];
    expect(r.ok).toBe(true);
    const out = runConsoleScript("cli R1 show ip interface brief")[0].output.join("\n");
    expect(out).toMatch(/Ethernet1\s+10\.3\.0\.1\/24\s+up/);
  });

  it("undoing the cable puts the configuration back on the unplugged port", () => {
    start();
    configure("Ethernet1", "ip address 10.3.0.1/24");
    runConsoleScript("link PC1 R1");
    undo();
    expect(byName("Ethernet1")!.ipv4Address).toBe("10.3.0.1");
    expect(router().config.interfaces!.some(i => i.peerId !== "")).toBe(false);
  });

  it("only the port the cable lands on is adopted: an auto cable takes the lowest free port", () => {
    start();
    configure("Ethernet3", "ip address 10.3.0.1/24");
    expect(runConsoleScript("link PC1 R1")[0].output.join(" ")).not.toContain("keeps");   // it went to Ethernet1
    expect(byName("Ethernet3")!.ipv4Address).toBe("10.3.0.1");
    expect(iface("PC1")?.ipv4Address || "").toBe("");
    runConsoleScript("add computer PC2 at 200 200\nlink PC2 R1 1 3");                      // pinned to Ethernet3
    expect(iface("PC2")!.ipv4Address).toBe("10.3.0.1");
    expect(byName("Ethernet3")).toBeUndefined();
  });

  it("what the port showed wins over a stale entry from an earlier cable to the same peer", () => {
    start();
    runConsoleScript("link PC1 R1\ninterface R1 PC1 ip 192.168.9.1/24\nunlink PC1 R1");
    configure("Ethernet1", "ip address 10.3.0.1/24");
    runConsoleScript("link PC1 R1");
    expect(router().config.interfaces!.filter(i => i.peerId === id("PC1")).map(i => i.ipv4Address)).toEqual(["10.3.0.1"]);
  });

  it("a serial port between two routers is adopted the same way; an empty placeholder is dropped", () => {
    runConsoleScript("add router R1 at 0 0\nadd router R2 at 300 0");
    configure("Serial1", "ip address 172.16.0.1/30");
    configure("Ethernet2", "ip address 10.9.0.1/24", "no ip address");                     // touched, then emptied
    expect(runConsoleScript("link R1 R2")[0].output.join(" ")).toContain("R1 Serial1 keeps its address 172.16.0.1/30.");
    expect(iface("R2")!.ipv4Address).toBe("172.16.0.1");
    runConsoleScript("add computer PC1 at 0 200\nlink PC1 R1 1 2");
    expect(byName("Ethernet2")).toBeUndefined();
    expect(iface("PC1")?.ipv4Address || "").toBe("");
  });
});

// The other direction. A router interface's configuration belongs to the port:
// pull the cable (or delete what it was plugged into) and the address stays on
// the now-unplugged port — it used to read "unassigned", and came back only if
// the very same device was re-cabled.
describe("a router port keeps its configuration when its cable is removed", () => {
  beforeEach(() => resetState());

  const router = () => state.devices.find(d => d.name === "R1")!;
  const id = (name: string) => state.devices.find(d => d.name === name)!.id;
  const entries = () => router().config.interfaces!.map(i => `${i.peerId ? state.devices.find(d => d.id === i.peerId)!.name : `[${i.name}]`}${i.vlanTag != null ? `.${i.vlanTag}` : ""}=${i.ipv4Address}`).sort();
  const brief = () => runConsoleScript("cli R1 show ip interface brief")[0].output.join("\n");
  const start = () => runConsoleScript(`
    add router R1 at 0 0
    add computer PC1 at 200 0
    add computer PC2 at 200 200
    link PC1 R1 1 1
    link PC2 R1 1 2
    interface R1 PC1 ip 10.1.0.1/24
    interface R1 PC2 ip 10.2.0.1/25
  `);

  it("unlink: the address, prefix, NAT role and MAC stay on the port, which reads down", () => {
    start();
    runConsoleScript("cli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet1\ncli R1 ip nat inside\ncli R1 end");
    const mac = router().config.interfaces!.find(i => i.peerId === id("PC1"))!.macAddress;
    runConsoleScript("unlink PC1 R1");
    expect(entries()).toEqual(["PC2=10.2.0.1", "[Ethernet1]=10.1.0.1"]);
    const parked = router().config.interfaces!.find(i => i.name === "Ethernet1")!;
    expect(parked).toMatchObject({ peerId: "", natRole: "inside", macAddress: mac, arpTable: [] });
    expect(brief()).toMatch(/Ethernet1\s+10\.1\.0\.1\/24\s+down/);
    expect(buildRoutingTable(router()).map(r => r.network)).toEqual(["10.2.0.0/25"]);   // no connected route through a dead port
  });

  it("re-cabling the port — to the same device or another — brings it straight back up", () => {
    start();
    runConsoleScript("unlink PC1 R1\nadd computer PC3 at 400 0\nip PC3 10.1.0.30/24\ngateway PC3 10.1.0.1");
    const out = runConsoleScript("link PC3 R1 1 1")[0].output.join(" ");
    expect(out).toContain("R1 Ethernet1 keeps its address 10.1.0.1/24.");
    expect(entries()).toEqual(["PC2=10.2.0.1", "PC3=10.1.0.1"]);
    expect(runConsoleScript("run ping PC3 10.1.0.1")[0].ok).toBe(true);
  });

  it("deleting the device at the far end leaves the address on the port too", () => {
    start();
    runConsoleScript("remove PC2");
    expect(entries()).toEqual(["PC1=10.1.0.1", "[Ethernet2]=10.2.0.1"]);
    expect(router().config.interfaces!.find(i => i.name === "Ethernet2")!.prefixLength).toBe(25);
  });

  it("undo restores the cable and the peer-keyed entry", () => {
    start();
    runConsoleScript("unlink PC1 R1");
    undo();
    expect(entries()).toEqual(["PC1=10.1.0.1", "PC2=10.2.0.1"]);
  });

  it("auto-assigned cables renumber: the address lands on the port that is now free, and an auto re-cable picks it up", () => {
    runConsoleScript(`
      add router R1 at 0 0
      add computer PC1 at 200 0
      add computer PC2 at 200 200
      link PC1 R1
      link PC2 R1
      interface R1 PC1 ip 10.1.0.1/24
      interface R1 PC2 ip 10.2.0.1/24
    `);
    runConsoleScript("unlink PC1 R1");                           // PC2 becomes Ethernet1; Ethernet2 is the free port
    expect(entries()).toEqual(["PC2=10.2.0.1", "[Ethernet2]=10.1.0.1"]);
    expect(brief()).toMatch(/Ethernet1\s+10\.2\.0\.1\/24\s+up/);
    expect(brief()).toMatch(/Ethernet2\s+10\.1\.0\.1\/24\s+down/);
    runConsoleScript("link PC1 R1");                             // the lowest free port: Ethernet2
    expect(entries()).toEqual(["PC1=10.1.0.1", "PC2=10.2.0.1"]);
  });

  it("an interface with nothing configured leaves nothing behind", () => {
    runConsoleScript("add router R1 at 0 0\nadd computer PC1 at 200 0\nlink PC1 R1\ninterface R1 PC1 ip 10.1.0.1/24");
    runConsoleScript("cli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet1\ncli R1 no ip address\ncli R1 end\nunlink PC1 R1");
    expect(router().config.interfaces).toEqual([]);
  });

  it("sub-interfaces wait on the unplugged port and return with the next cable", () => {
    runConsoleScript(`
      add router R1 at 0 0
      add switch SW at 200 0
      managed SW
      link R1 SW
      interface R1 SW ip 192.168.10.1/24 vlan 10
      interface R1 SW ip 192.168.20.1/24 vlan 20
    `);
    runConsoleScript("unlink R1 SW");
    expect(entries()).toEqual(["[Ethernet1].10=192.168.10.1", "[Ethernet1].20=192.168.20.1"]);
    expect(brief()).toMatch(/Ethernet1\s+unassigned\s+down/);        // the bare port has no address of its own
    // …and its parked sub-interfaces are listed, down, not hidden until the next cable.
    expect(brief()).toMatch(/Ethernet1\.10\s+192\.168\.10\.1\/24\s+down/);
    expect(brief()).toMatch(/Ethernet1\.20\s+192\.168\.20\.1\/24\s+down/);
    expect(runConsoleScript("cli R1 show running-config")[0].output.join("\n")).toContain("interface Ethernet1.10\n encapsulation dot1q 10\n ip address 192.168.10.1/24");
    // An existing parked sub-interface can be selected and re-addressed, and a new one made there.
    expect(runConsoleScript("cli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet1.20\ncli R1 ip address 192.168.20.254/24").filter(r => !r.ok && !r.output.join(" ").includes("not cabled"))).toEqual([]);
    expect(entries()).toContain("[Ethernet1].20=192.168.20.254");
    expect(runConsoleScript("cli R1 interface Ethernet1.30")[0].output.join(" ")).toContain("Ethernet1.30 is not cabled");
    expect(entries()).toContain("[Ethernet1].30=");
    runConsoleScript("cli R1 interface Ethernet1.20\ncli R1 ip address 192.168.20.1/24\ncli R1 end");
    const out = runConsoleScript("add switch SW2 at 200 200\nlink R1 SW2").pop()!.output.join(" ");
    expect(out).toContain("R1 Ethernet1 keeps its sub-interfaces .10, .20, .30.");
    expect(entries()).toEqual(["SW2.10=192.168.10.1", "SW2.20=192.168.20.1", "SW2.30="]);
    expect(brief()).toMatch(/Ethernet1\.10\s+192\.168\.10\.1\/24\s+up/);
  });

  it("survives a JSON save and reload, and a script export and replay", () => {
    start();
    runConsoleScript("cli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet1\ncli R1 ip nat outside\ncli R1 end\nunlink PC1 R1");
    const before = entries();
    const script = exportTopologyScript();
    expect(script).toContain("cli R1 interface Ethernet1\ncli R1 ip address 10.1.0.1/24\ncli R1 ip nat outside\ncli R1 exit");
    const payload = JSON.parse(JSON.stringify(buildConfigPayload()));
    applyConfigWithoutUndo(normaliseConfig(payload));
    expect(entries()).toEqual(before);
    expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
    expect(entries()).toEqual(before);
    expect(router().config.interfaces!.find(i => i.name === "Ethernet1")!.natRole).toBe("outside");
  });
});
