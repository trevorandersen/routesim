// A router interface is ONE (peer, VLAN tag) pair — the parent of a port is the
// entry with no tag, and "no tag" never means "any tag" (review D03, D04).
// Every surface that names an interface must reach the same entry, whatever
// order the entries were made in.
import { prefixOf } from "../src/utils";
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { registerNoopCallbacks, resetState } from "./helpers";
import { state, undo } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript, exportTopologyScript } from "../src/commands";
import { routerInterfaceFor } from "../src/devices";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import type { Device, RouterInterface } from "../src/types";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const named = (name: string): Device => state.devices.find(d => d.name === name)!;
const rows = (router = "R"): RouterInterface[] => named(router).config.interfaces || [];
const row = (tag: number | null, router = "R") => rows(router).find(i => (i.vlanTag ?? null) === tag);
const summary = (router = "R") => rows(router).map(i => `${i.vlanTag ?? "parent"}=${i.ipv4Address || "-"}/${i.ipv4Address ? prefixOf(i) : "-"}`).sort();   // the mask in effect: an unstated one is /24, and is not stored
const all = (...lines: string[]) => { for (const line of lines) { const r = exec(line); expect([line, r.ok, r.output.join(" ")]).toEqual([line, true, r.output.join(" ")]); } };
const cabled = () => all("add router R", "add switch S", "link R S");

describe("the parent and a sub-interface are separate entries, in either order (D03)", () => {
  it("console: the sub-interface first, then the parent", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("console: the parent first, then the sub-interface", () => {
    cabled();
    all("interface R S ip 10.0.0.1/24", "interface R S ip 10.0.10.1/24 vlan 10");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("the two entries are distinct interfaces: their own MAC, NAT role, OSPF cost and tables", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "cli R enable", "cli R configure terminal", "cli R interface Ethernet1.10", "cli R ip nat inside", "cli R ip ospf cost 7", "cli R end",
      "interface R S ip 10.0.0.1/24");
    const sub = row(10)!, parent = row(null)!;
    expect([sub.natRole, sub.ospfCost, sub.ipv4Address]).toEqual(["inside", 7, "10.0.10.1"]);
    expect([parent.natRole, parent.ospfCost, parent.ipv4Address]).toEqual([undefined, undefined, "10.0.0.1"]);
    expect(parent.macAddress).not.toBe(sub.macAddress);
  });

  it("undoing the parent's address leaves the sub-interface as it was", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    undo();
    expect(summary()).toEqual(["10=10.0.10.1/24"]);
  });

  it("router shell: `interface Ethernet1` beside an existing Ethernet1.10 configures the parent", () => {
    cabled();
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1.10", "cli R ip address 10.0.10.1/24", "cli R exit",
      "cli R interface Ethernet1", "cli R ip address 10.0.0.1/24", "cli R ip nat outside", "cli R end");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
    expect([row(10)!.natRole, row(null)!.natRole]).toEqual([undefined, "outside"]);
  });

  it("router shell: the other order", () => {
    cabled();
    all("cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R ip address 10.0.0.1/24", "cli R exit",
      "cli R interface Ethernet1.10", "cli R ip address 10.0.10.1/24", "cli R end");
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("`no ip address` on the parent clears the parent only", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24",
      "cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R no ip address", "cli R end");
    expect(row(10)!.ipv4Address).toBe("10.0.10.1");
    expect(row(null)!.ipv4Address).toBe("");
  });

  it("the lookup the inspector uses: no tag finds the parent, or makes one — never a tagged sibling", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10");
    const sub = row(10)!;
    const parent = routerInterfaceFor(named("R"), named("S").id, undefined);
    expect(parent.vlanTag).toBeNull();
    expect(parent.ipv4Address).toBe("");
    expect(parent).not.toBe(sub);
    expect(routerInterfaceFor(named("R"), named("S").id, null)).toBe(row(null)!);        // found again, not made twice
    expect(routerInterfaceFor(named("R"), named("S").id, 10).ipv4Address).toBe("10.0.10.1");
    expect(rows().length).toBe(2);
  });

  it("a saved network that lists the sub-interface first survives the script export and replay", () => {
    cabled();
    all("interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24");
    const saved = JSON.parse(JSON.stringify(buildConfigPayload()));
    const router = saved.devices.find((d: { name: string }) => d.name === "R");
    router.config.interfaces.sort((a: { vlanTag: number | null }) => a.vlanTag != null ? -1 : 1);
    expect(router.config.interfaces[0].vlanTag).toBe(10);
    resetState();
    applyConfig(normaliseConfig(saved));
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
    const script = exportTopologyScript();
    resetState();
    expect(runConsoleScript(script).filter(r => !r.ok)).toEqual([]);
    expect(summary()).toEqual(["10=10.0.10.1/24", "parent=10.0.0.1/24"]);
  });

  it("three entries on one port each keep their address", () => {
    cabled();
    all("interface R S ip 10.0.20.1/24 vlan 20", "interface R S ip 10.0.10.1/24 vlan 10", "interface R S ip 10.0.0.1/24", "interface R S ip 10.0.20.2/24 vlan 20");
    expect(summary()).toEqual(["10=10.0.10.1/24", "20=10.0.20.2/24", "parent=10.0.0.1/24"]);
  });
});

// D04: which interface a frame belongs to is decided by its tag, every time —
// not only when the port happens to carry more than one entry. And an ordinary
// host NIC is not a VLAN interface: it takes untagged frames only.
describe("a frame reaches the interface that carries its tag, or is dropped with the reason (D04)", () => {
  const ping = (line: string) => exec(line);
  const arpOf = (tag: number | null, router = "R") => (row(tag, router)?.arpTable || []).map(e => e.ipv4Address);
  const hostArp = (name: string) => (named(name).config.arpTable || []).map(e => e.ipv4Address);
  const drops = () => state.simulation.log.filter(e => e.kind === "sim-drop").map(e => `${e.deviceName}: ${e.action}`);

  const hostOnSubInterface = (...extra: string[]) => all("add computer A", "add router R", "link A R", "ip A 10.0.0.2/24", "gateway A 10.0.0.1",
    "interface R A ip 10.0.0.1/24 vlan 10", ...extra);

  it("an untagged host cabled to a VLAN-only router port gets no answer, and the router learns nothing from it", () => {
    hostOnSubInterface();
    const result = ping("run ping A 10.0.0.1");
    expect(result.ok).toBe(false);
    expect(drops()[0]).toBe("R: Dropped ARP Req — it arrived untagged on Ethernet1, which has only the sub-interface for VLAN 10 (an untagged frame belongs to the port's own address)");
    expect(arpOf(10)).toEqual([]);
    expect(hostArp("A")).toEqual([]);
    // The post-mortem quotes the drop, and the hint names the mismatch.
    expect(result.output.slice(1, 3)).toEqual([
      "ARP for 10.0.0.1 got no reply — 1 queued ICMP Echo never sent: the ARP for 10.0.0.1 (this host's default gateway) was dropped on the way — R's Ethernet1 answers only for VLAN 10 and the frame arrived untagged",
      "Likely cause: A is in VLAN 1, but 10.0.0.1 is R's sub-interface for VLAN 10.",
    ]);
  });

  it("the same with two sub-interfaces: the rejection does not depend on how many there are", () => {
    hostOnSubInterface("interface R A ip 10.0.20.1/24 vlan 20");
    expect(ping("run ping A 10.0.0.1").ok).toBe(false);
    expect(drops()[0]).toBe("R: Dropped ARP Req — it arrived untagged on Ethernet1, which has only the sub-interfaces for VLAN 10, 20 (an untagged frame belongs to the port's own address)");
    expect([arpOf(10), arpOf(20)]).toEqual([[], []]);
  });

  it("DHCP is not offered across the mismatch either", () => {
    all("add computer A", "add router R", "link A R", "interface R A ip 10.0.0.1/24 vlan 10");
    const result = ping("run dhcp A");
    expect(result.ok).toBe(false);
    expect(named("A").config.ipv4Address || "").toBe("");
    expect(row(10)!.dhcpLeases).toEqual([]);
    expect(result.output).toContain("Likely cause: A is in VLAN 1, but R leases addresses only on its sub-interface for VLAN 10.");
  });

  it("the port's own (untagged) address still answers an untagged host — beside a sub-interface too", () => {
    all("add computer A", "add router R", "link A R", "ip A 10.0.0.2/24", "interface R A ip 10.0.0.1/24");
    expect(ping("run ping A 10.0.0.1").ok).toBe(true);
    all("interface R A ip 10.0.10.1/24 vlan 10");
    expect(ping("run ping A 10.0.0.1").ok).toBe(true);
    expect(arpOf(null)).toEqual(["10.0.0.2"]);
    expect(arpOf(10)).toEqual([]);
  });

  // A host on an access port in VLAN `access`, a trunk to the router, and one
  // sub-interface for VLAN `sub` holding the host's gateway address.
  const stick = (access: number, sub: number) => all("add computer A", "add switch S", "add router R", "managed S on", "link A S", "link S R",
    `vlan S add ${access}`, `port S Ethernet1 vlan ${access}`, "port S Ethernet2 mode trunk", "ip A 10.0.0.2/24", "gateway A 10.0.0.1", `interface R S ip 10.0.0.1/24 vlan ${sub}`);

  it("a trunk that carries the sub-interface's VLAN works", () => {
    stick(10, 10);
    expect(ping("run ping A 10.0.0.1").ok).toBe(true);
    expect(arpOf(10)).toEqual(["10.0.0.2"]);
  });

  it("a frame tagged for a VLAN the port has no sub-interface for is dropped — and teaches the other sub-interface nothing", () => {
    stick(10, 30);
    const result = ping("run ping A 10.0.0.1");
    expect(result.ok).toBe(false);
    expect(drops()).toContain("R: Dropped ARP Req [V10] — it is tagged VLAN 10 and Ethernet1 has no sub-interface for that VLAN (it has VLAN 30)");
    expect(arpOf(30)).toEqual([]);
    expect(result.output[1]).toContain("was dropped on the way — R's Ethernet1 has no sub-interface for VLAN 10");
    expect(result.output[2]).toBe("Likely cause: A is in VLAN 10, but 10.0.0.1 is R's sub-interface for VLAN 30.");
  });

  it("an ordinary host NIC drops a tagged frame, with the reason", () => {
    // B sits on a TRUNK port: frames from VLAN 10 reach it tagged.
    all("add computer A", "add computer B", "add switch S", "managed S on", "link A S", "link B S", "vlan S add 10", "port S Ethernet1 vlan 10", "port S Ethernet2 mode trunk",
      "ip A 10.0.0.1/24", "ip B 10.0.0.2/24");
    const result = ping("run ping A 10.0.0.2");
    expect(result.ok).toBe(false);
    expect(drops()[0]).toBe("B: Dropped ARP Req [V10] — it is tagged VLAN 10, and B's network card is not a VLAN interface (a host belongs on an access port, which removes the tag)");
    expect(hostArp("B")).toEqual([]);                      // nothing learned from a frame it did not take
    expect(result.output[1]).toContain("was dropped on the way — it reached B still tagged VLAN 10, and a host's network card takes untagged frames only");
  });

  it("…but takes the trunk's native VLAN, which arrives untagged", () => {
    all("add computer A", "add computer B", "add switch S", "managed S on", "link A S", "link B S", "port S Ethernet2 mode trunk", "ip A 10.0.0.1/24", "ip B 10.0.0.2/24");
    expect(ping("run ping A 10.0.0.2").ok).toBe(true);
  });

  it("a server's services are behind the same card: a tagged DHCP Discover is not served", () => {
    all("add computer A", "add server D", "add switch S", "managed S on", "link A S", "link D S", "vlan S add 10", "port S Ethernet1 vlan 10", "port S Ethernet2 mode trunk",
      "ip D 10.0.0.9/24", "cli D echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf");
    expect(ping("run dhcp A").ok).toBe(false);
    expect(named("D").config.dhcpLeases || []).toEqual([]);
    expect(drops()[0]).toContain("D: Dropped DHCP");
  });
});
