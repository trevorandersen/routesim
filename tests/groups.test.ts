// Workstation groups: one canvas element standing for a set of ordinary PCs,
// cabled one wire per workstation and drawn as a single aggregate line. The
// group is a stamp — every workstation is a real `computer` — so these tests
// check both halves: the presentation (one node, one line per switch, never
// stale) and that nothing about the network underneath is special.
import { describe, it, expect, beforeEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo } from "../src/state";
import { runConsoleCommand, runConsoleScript, exportTopologyScript } from "../src/commands";
import {
  addDevice, addLink, deleteLink, deleteSelection, getDevice, groupMembers, groupOf, groupCabling, aggregateCables,
  resizeGroup, ungroup, gatherGroup, collapseLan, expandLan, setDevicePower, isPoweredOff, isPhysicalLink,
  GROUP_DEFAULT_SIZE, GROUP_MAX_SIZE,
} from "../src/devices";
import { buildConfigPayload, applyConfig } from "../src/config";
import { aggregateLabel, groupLabelLines } from "../src/canvas";
import { diagnoseRuntimeState } from "../src/diagnostics";
import { normaliseConfig } from "../src/normalise";
import type { Device, Link } from "../src/types";

registerNoopCallbacks();

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const run = (line: string) => runConsoleCommand(line);
const visibleDevices = () => state.devices.filter(d => !d.hidden).map(d => d.name).sort();
const proxies = (): Link[] => state.links.filter(l => l.proxy);
const cables = (): Link[] => state.links.filter(isPhysicalLink);

// A group, a switch and a router with a DHCP-serving interface.
function office(): { group: Device; sw: Device } {
  expect(runConsoleScript(`
    add switch SW at 300 100
    add router R at 500 100
    link SW R
    interface R SW ip 10.0.0.1/24
    add group at 100 100
  `).filter(r => !r.ok)).toEqual([]);
  return { group: named("WG-1"), sw: named("SW") };
}

beforeEach(() => resetState());

describe("a workstation group is a stamp of ordinary PCs", () => {
  it("arrives with its workstations: real, hidden client PCs with ordinary names and their own MACs", () => {
    const group = addDevice("group", 100, 100);
    const members = groupMembers(group);
    expect(members.length).toBe(GROUP_DEFAULT_SIZE);
    expect(members.every(m => m.type === "computer" && m.hidden && m.collapsedBy === group.id)).toBe(true);
    expect(members.map(m => m.name)).toEqual(["PC-1", "PC-2", "PC-3", "PC-4", "PC-5", "PC-6", "PC-7", "PC-8"]);
    expect(new Set(members.map(m => m.config.macAddress)).size).toBe(GROUP_DEFAULT_SIZE);
    expect(members.every(m => groupOf(m) === group)).toBe(true);
    expect(visibleDevices()).toEqual(["WG-1"]);   // one element on the canvas
  });

  it("is one undo point, workstations included", () => {
    addDevice("switch", 300, 100, "SW");
    addDevice("group", 100, 100);
    undo();
    expect(state.devices.map(d => d.name)).toEqual(["SW"]);
  });

  it("a PC added afterwards takes the next free name", () => {
    addDevice("group", 100, 100);
    expect(addDevice("computer", 0, 0).name).toBe("PC-9");
  });
});

describe("connecting a group cables every workstation, drawn as one line", () => {
  it("makes one real cable per workstation and a single aggregate line", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    const result = addLink(group.id, named("SW").id);
    expect(result.ok).toBe(true);
    expect(result.created).toBe(true);
    expect(result.message).toBe("Cabled 8 workstations in WG-1 to SW, one cable each.");
    expect(result.warnings).toEqual([]);
    expect(cables().length).toBe(8);
    expect(cables().every(l => l.hidden)).toBe(true);
    expect(proxies().length).toBe(1);
    expect(aggregateCables(proxies()[0]).length).toBe(8);
    expect(result.link).toBe(proxies()[0]);
    expect(aggregateLabel(8)).toBe("×8 cables");
  });

  it("is one undo point", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    undo();
    expect(state.links).toEqual([]);
    expect(groupMembers(named("WG-1")).length).toBe(8);
  });

  it("takes only the switch's free ports, says how many are left, and the next switch takes the rest", () => {
    const { group, sw } = office();   // SW has 8 ports, one used by the router
    const first = addLink(group.id, sw.id);
    expect(first.message).toBe("Cabled 7 workstations in WG-1 to SW, one cable each.");
    expect(first.warnings).toEqual(["SW had 7 free ports, so 1 workstation in WG-1 has no cable yet — connect WG-1 to another switch, or give SW more ports."]);
    expect(groupCabling(group).uncabled.map(m => m.name)).toEqual(["PC-8"]);
    const sw2 = addDevice("switch", 300, 300, "SW2");
    const second = addLink(group.id, sw2.id);
    expect(second.message).toBe("Cabled 1 workstation in WG-1 to SW2, one cable each.");
    expect(proxies().length).toBe(2);   // one line per switch
    expect(groupCabling(group).peers.map(p => `${p.peer.name}:${p.cables.length}`)).toEqual(["SW:7", "SW2:1"]);
  });

  it("refuses with a reason: a full switch, a fully cabled group, a host, another group", () => {
    const { group, sw } = office();
    addLink(group.id, sw.id);
    addLink(group.id, addDevice("switch", 300, 300, "SW2").id);
    const before = state.undoStack.length;
    expect(addLink(group.id, addDevice("switch", 300, 500, "SW3").id).error).toBe("Every workstation in WG-1 is already cabled — remove that connection first to move it.");
    expect(addLink(group.id, addDevice("server", 0, 300, "SRV").id).error).toContain("SRV has a single NIC");
    const other = addDevice("group", 100, 500);
    expect(addLink(group.id, other.id).error).toContain("cannot be cabled to each other");
    expect(addLink(other.id, sw.id).error).toBe("SW has no free port — give it more ports, or connect WG-2 to another switch.");
    expect(state.undoStack.length).toBe(before + 3);   // the three adds; no refusal took an undo point
  });

  it("connecting again is a no-op that says so", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    const again = addLink(named("SW").id, group.id);
    expect(again.ok).toBe(true);
    expect(again.created).toBe(false);
    expect(again.message).toBe("WG-1 ↔ SW are already linked (8 cables).");
  });

  it("the link command and the Connect tool's result are the same mutator", () => {
    addDevice("switch", 300, 100, "SW");
    addDevice("group", 100, 100);
    expect(run("link WG-1 SW").output).toEqual(["Cabled 8 workstations in WG-1 to SW, one cable each."]);
  });
});

describe("the network underneath is ordinary", () => {
  it("a workstation pings by name and takes a DHCP lease like any PC", () => {
    office();
    run("link WG-1 SW");
    const lease = run("run dhcp PC-3");
    expect(lease.ok).toBe(true);
    expect(named("PC-3").config.ipv4Address).toMatch(/^10\.0\.0\.\d+$/);
    expect(run("run ping PC-3 10.0.0.1").output.join("\n")).toContain("reachable");
  });

  it("every workstation leases a different address", () => {
    office();
    run("link WG-1 SW");
    for (const member of groupMembers(named("WG-1")).slice(0, 7)) expect(run(`run dhcp ${member.name}`).ok).toBe(true);
    const addresses = groupMembers(named("WG-1")).slice(0, 7).map(m => m.config.ipv4Address);
    expect(new Set(addresses).size).toBe(7);
    expect(groupLabelLines(named("WG-1"), true)).toEqual(["8 workstations", "7 of 8 addressed"]);
  });

  it("a cable made by name joins the aggregate line; a workstation removed by name leaves the group", () => {
    const { group, sw } = office();
    run("link PC-2 SW");
    expect(proxies().length).toBe(1);
    expect(aggregateCables(proxies()[0]).length).toBe(1);
    expect(cables().find(l => l.from === named("PC-2").id || l.to === named("PC-2").id)!.hidden).toBe(true);
    run("remove PC-2");
    expect(groupMembers(group).map(m => m.name)).not.toContain("PC-2");
    expect(proxies()).toEqual([]);
    expect(sw).toBe(named("SW"));
  });

  it("leaves the runtime invariants intact", () => {
    office();
    run("link WG-1 SW");
    run("groupsize WG-1 12");
    expect(diagnoseRuntimeState()).toEqual([]);
  });
});

describe("removing", () => {
  it("deleting the aggregate line unplugs every workstation, as one undo point", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    expect(deleteLink(proxies()[0].id)).toBe(true);
    expect(state.links).toEqual([]);
    undo();
    expect(cables().length).toBe(8);
    expect(proxies().length).toBe(1);
  });

  it("unlink names the group", () => {
    addDevice("switch", 300, 100, "SW");
    addDevice("group", 100, 100);
    run("link WG-1 SW");
    expect(run("unlink WG-1 SW").ok).toBe(true);
    expect(state.links).toEqual([]);
  });

  it("deleting the group deletes its workstations and cables, as one undo point", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    state.selectedId = group.id;
    deleteSelection();
    expect(state.devices.map(d => d.name)).toEqual(["SW"]);
    expect(state.links).toEqual([]);
    undo();
    expect(groupMembers(named("WG-1")).length).toBe(8);
    expect(cables().length).toBe(8);
  });

  it("deleting the switch takes the line with it and leaves the workstations uncabled", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    run("remove SW");
    expect(state.links).toEqual([]);
    expect(groupCabling(group).uncabled.length).toBe(8);
  });
});

describe("the count", () => {
  it("grows onto the one switch it is cabled to, and shrinks from the end", () => {
    const sw = addDevice("switch", 300, 100, "SW");
    sw.config.ethernetPorts = 16;
    const group = addDevice("group", 100, 100);
    addLink(group.id, sw.id);
    expect(resizeGroup(group, 12).message).toBe("WG-1 now holds 12 workstations.");
    expect(aggregateCables(proxies()[0]).length).toBe(12);
    expect(resizeGroup(group, 3).ok).toBe(true);
    expect(groupMembers(group).map(m => m.name)).toEqual(["PC-1", "PC-2", "PC-3"]);
    expect(cables().length).toBe(3);
    undo();
    expect(groupMembers(named("WG-1")).length).toBe(12);
  });

  it("warns when the switch has no port for the new ones", () => {
    const sw = addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, sw.id);
    expect(resizeGroup(group, 10).warnings).toEqual(["SW has no free port for 2 of the new workstations — connect WG-1 to another switch, or give SW more ports."]);
    expect(groupCabling(group).uncabled.length).toBe(2);
  });

  it("refuses a count out of range and takes no undo point for no change", () => {
    const group = addDevice("group", 100, 100);
    const before = state.undoStack.length;
    expect(resizeGroup(group, 0).ok).toBe(false);
    expect(resizeGroup(group, GROUP_MAX_SIZE + 1).error).toBe(`A workstation group holds 1 to ${GROUP_MAX_SIZE} workstations.`);
    expect(resizeGroup(group, 8).message).toBe("WG-1 already holds 8 workstations.");
    expect(state.undoStack.length).toBe(before);
    expect(run("groupsize WG-1 4").output).toEqual(["WG-1 now holds 4 workstations."]);
    expect(run("groupsize WG-1 lots").ok).toBe(false);
  });
});

describe("ungroup and gather", () => {
  it("ungroup turns the group back into separate, visible PCs on their own cables", () => {
    addDevice("switch", 300, 100, "SW");
    const group = addDevice("group", 100, 100);
    addLink(group.id, named("SW").id);
    expect(ungroup(group).message).toBe("Ungrouped WG-1 into 8 PCs.");
    expect(state.devices.some(d => d.type === "group")).toBe(false);
    expect(state.devices.every(d => !d.hidden)).toBe(true);
    expect(state.links.length).toBe(8);
    expect(state.links.every(l => !l.hidden && !l.proxy)).toBe(true);
    const spots = new Set(state.devices.filter(d => d.type === "computer").map(d => `${d.x},${d.y}`));
    expect(spots.size).toBe(8);   // laid out, not stacked
    expect(run("undo").ok).toBe(true);
    expect(visibleDevices()).toEqual(["SW", "WG-1"]);
  });

  it("expand <group> is the console form", () => {
    addDevice("group", 100, 100);
    expect(run("expand WG-1").output).toEqual(["Ungrouped WG-1 into 8 PCs."]);
  });

  it("gather groups existing PCs, keeping their cables and addresses", () => {
    expect(runConsoleScript(`
      add switch SW at 300 100
      add computer A at 100 0
      add computer B at 100 200
      link A SW
      ip A 10.0.0.5/24
    `).filter(r => !r.ok)).toEqual([]);
    expect(run("group Lab A B").output).toEqual(["Grouped 2 PCs as Lab."]);
    const group = named("Lab");
    expect([group.x, group.y]).toEqual([100, 100]);
    expect(visibleDevices()).toEqual(["Lab", "SW"]);
    expect(aggregateCables(proxies()[0]).length).toBe(1);
    expect(named("A").config.ipv4Address).toBe("10.0.0.5");
  });

  it("gather refuses what is not a free client PC, with the reason", () => {
    addDevice("switch", 300, 100, "SW");
    addDevice("computer", 0, 0, "A");
    addDevice("group", 100, 100);
    expect(gatherGroup([named("SW")]).error).toBe("SW is not a client PC — a workstation group holds client PCs.");
    expect(gatherGroup([named("PC-1")]).error).toBe("PC-1 is already inside WG-1.");
    expect(gatherGroup([named("A")], "sw").error).toContain("already");
    expect(gatherGroup([]).ok).toBe(false);
  });
});

describe("with the rest of the tool", () => {
  it("a LAN collapsed around the group's switch takes the group in, and expanding restores it", () => {
    const { group, sw } = office();
    addLink(group.id, sw.id);
    expect(collapseLan(sw).ok).toBe(true);
    expect(visibleDevices()).toEqual(["R", "SW LAN"]);
    expect(expandLan(named("SW LAN")).ok).toBe(true);
    expect(visibleDevices()).toEqual(["R", "SW", "WG-1"]);
    expect(cables().filter(l => l.hidden).length).toBe(7);   // the workstations' cables stay folded into the line
    expect(proxies().length).toBe(1);
    expect(proxies()[0].hidden).toBeFalsy();
  });

  it("power is thrown on every workstation", () => {
    const group = addDevice("group", 100, 100);
    expect(setDevicePower(group, false).message).toBe("8 workstations in WG-1 powered off.");
    expect(isPoweredOff(group)).toBe(true);
    expect(groupMembers(group).every(m => m.poweredOff)).toBe(true);
    expect(setDevicePower(group, false).message).toBe("Every workstation in WG-1 is already powered off.");
    setDevicePower(group, true);
    expect(isPoweredOff(group)).toBe(false);
  });

  it("survives a JSON save and reload", () => {
    const { group, sw } = office();
    addLink(group.id, sw.id);
    run("run dhcp PC-1");
    const saved = JSON.parse(JSON.stringify(buildConfigPayload()));
    resetState();
    applyConfig(normaliseConfig(saved));
    const again = named("WG-1");
    expect(groupMembers(again).length).toBe(8);
    expect(visibleDevices()).toEqual(["R", "SW", "WG-1"]);
    expect(aggregateCables(proxies()[0]).length).toBe(7);
    expect(named("PC-1").config.ipv4Address).toMatch(/^10\.0\.0\./);
  });

  it("the script export replays to the same network", () => {
    const { group, sw } = office();
    addLink(group.id, sw.id);
    run("rename WG-1 \"Room 12\"");
    run("move \"Room 12\" 140 260");
    const script = exportTopologyScript();
    expect(script).toContain(`group "Room 12" PC-1 PC-2 PC-3 PC-4 PC-5 PC-6 PC-7 PC-8`);
    expect(script).not.toContain("add group");
    const shape = () => ({
      devices: state.devices.map(d => `${d.type} ${d.name} ${d.x},${d.y} ${d.hidden ? "hidden" : "shown"} ${d.config?.macAddress ?? ""}`).sort(),
      cables: cables().map(l => [getDevice(l.from)!.name, getDevice(l.to)!.name].sort().join("↔")).sort(),
      lines: proxies().length,
    });
    const before = shape();
    resetState();
    expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
    expect(shape()).toEqual(before);
  });

  it("dhcp on the group says why when no workstation can ask", () => {
    addDevice("group", 100, 100);
    const result = run("dhcp WG-1");
    expect(result.ok).toBe(false);
    expect(result.output[0]).toContain("each needs a cable and to be powered on");
  });
});
