/**
 * UDP datagrams carry real ports, and every reader takes them from the same
 * header (src/transport/wire.ts): the client socket, PAT, connection tracking,
 * firewall rules, the IDS sensor, the packet filter and the inspector.
 * Slice 1 of reviews/astra_transport_design_20261219.md.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { runSimulationHeadless, processAtComputer } from "../src/engine";
import { buildResolveEvents, buildDhcpEvents } from "../src/simulation";
import type { SimResult } from "../src/engine";
import { natTranslateOutbound, natRestoreInbound } from "../src/handlers/nat";
import { createDnsQuery, createDnsResponse, createRipFrame, packetColumns, frameCalloutLines } from "../src/frame";
import { applicationOf, icmpOriginalOf, transportTuple } from "../src/transport/wire";
import { compileFilter } from "../src/packet-filter";
import { parseSnortRule, matchSnortRule } from "../src/snort";
import { renderNatTranslations } from "../src/inspector";
import { showRouterNatTranslations } from "../src/terminal/router";
import { ruleToNft } from "../src/terminal/nftables";
import { buildConfigPayload, parseConfig } from "../src/config";
import { setSeedOverride } from "../src/prng";
import type { DnsPayload, EthernetFrame, Ipv4Payload, NatEntry } from "../src/types";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => { registerNoopCallbacks(); (globalThis as Record<string, unknown>).requestAnimationFrame = () => 0; });
beforeEach(() => { resetState(); setSeedOverride(42); });
afterEach(() => setSeedOverride(null));

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => { for (const r of runConsoleScript(text)) expect(r.ok, r.output.join(" ")).toBe(true); };
const nameOf = (id: string | null) => state.devices.find(d => d.id === id)?.name;
const ip = (f: EthernetFrame) => f.payload as Ipv4Payload;
const lookup = (from: string, name: string, then: "ping" | "tcp" | null = null): SimResult => {
  const setup = buildResolveEvents(dev(from), name, then, then === "tcp" ? 80 : null);
  if (typeof setup === "string") throw new Error(setup);
  return runSimulationHeadless(setup, dev(from).id, name, then === "tcp" ? "tcp" : then === "ping" ? "ping" : "dns", then === "tcp" ? 80 : null, "the test", { trace: true });
};
const dnsRows = (r: SimResult) => r.trace!.filter(row => row.frame.payload.type === "ipv4" && applicationOf(ip(row.frame)).type === "dns")
  .map(row => ({ from: nameOf(row.fromDeviceId), to: nameOf(row.toDeviceId), src: transportTuple(ip(row.frame))!.srcPort, dst: transportTuple(ip(row.frame))!.dstPort, id: (applicationOf(ip(row.frame)) as DnsPayload).id }));

// PC1 behind R1's PAT; SRV is a public nameserver with no route to the private LAN.
const NAT_DNS = `add computer PC1
add router R1
add server SRV
link PC1 R1
link R1 SRV
ip PC1 192.168.1.10/24
gateway PC1 192.168.1.1
ip SRV 203.0.113.53/24
interface R1 PC1 ip 192.168.1.1
interface R1 SRV ip 203.0.113.2
cli R1 enable
cli R1 configure terminal
cli R1 interface Ethernet1
cli R1 ip nat inside
cli R1 exit
cli R1 interface Ethernet2
cli R1 ip nat outside
cli R1 end
nameserver PC1 203.0.113.53
cli SRV echo address=/web.corp/203.0.113.80 >> /etc/dnsmasq.conf`;

describe("a lookup through PAT: the port changes, the transaction id does not", () => {
  it("on each of the four legs", () => {
    script(NAT_DNS);
    const r = lookup("PC1", "web.corp");
    expect(r.success).toBe(true);
    const rows = dnsRows(r);
    const p = rows[0].src, q = rows[1].src, d = rows[0].id;
    expect(p).toBeGreaterThanOrEqual(30000);
    expect(q).not.toBe(p);
    expect(rows).toEqual([
      { from: "PC1", to: "R1", src: p, dst: 53, id: d },
      { from: "R1", to: "SRV", src: q, dst: 53, id: d },
      { from: "SRV", to: "R1", src: 53, dst: q, id: d },
      { from: "R1", to: "PC1", src: 53, dst: p, id: d },
    ]);
    expect(dev("R1").config.natTranslations).toMatchObject([{ protocol: "udp", insideIp: "192.168.1.10", insidePort: p, outsideIp: "203.0.113.2", outsidePort: q, destIp: "203.0.113.53", destPort: 53 }]);
    expect(r.nat).toMatchObject([{ kind: "translated", insidePort: p, outsidePort: q, destPort: 53 }, { kind: "restored", insidePort: p, outsidePort: q }]);
    // The two places that print the table show the same ports.
    for (const text of [showRouterNatTranslations(dev("R1")), renderNatTranslations(dev("R1"))]) {
      for (const endpoint of [`192.168.1.10:${p}`, `203.0.113.2:${q}`, "203.0.113.53:53"]) expect(text).toContain(endpoint);
    }
  });

  it("the packet callout flags the rewritten port", () => {
    script(NAT_DNS);
    const legs = lookup("PC1", "web.corp").trace!.filter(row => packetColumns(row.frame).protocol === "DNS");
    const changed = frameCalloutLines(legs[1].frame, legs[0].frame).flat().filter(t => t.changed).map(t => t.t);
    expect(changed).toContain(` ←:${transportTuple(ip(legs[1].frame))!.srcPort}`);
  });

  it("two clients that chose the same port and the same id each get their own answer back", () => {
    script(NAT_DNS);
    const r1 = dev("R1"), outside = r1.config.interfaces!.find(i => i.natRole === "outside")!;
    const ask = (src: string) => ip(createDnsQuery("a", "b", src, "203.0.113.53", "web.corp", 7, 64, null, 40000));
    const a = natTranslateOutbound(r1, ask("192.168.1.10"), outside)!, b = natTranslateOutbound(r1, ask("192.168.1.11"), outside)!;
    const portA = transportTuple(a)!.srcPort, portB = transportTuple(b)!.srcPort;
    expect(portA).not.toBe(portB);
    expect([(applicationOf(a) as DnsPayload).id, (applicationOf(b) as DnsPayload).id]).toEqual([7, 7]);
    const answer = (port: number, from = "203.0.113.53") => ip(createDnsResponse("b", "a", from, "203.0.113.2", "web.corp", "203.0.113.80", 7, 64, null, port));
    const back = (port: number) => natRestoreInbound(r1, answer(port), r1.config.interfaces!)!;
    expect([back(portA).dstIp, transportTuple(back(portA))!.dstPort]).toEqual(["192.168.1.10", 40000]);
    expect([back(portB).dstIp, transportTuple(back(portB))!.dstPort]).toEqual(["192.168.1.11", 40000]);
    // Not an answer to anything sent out: another host, another port.
    expect(natRestoreInbound(r1, answer(portA, "203.0.113.99"), r1.config.interfaces!)).toBeNull();
    expect(natRestoreInbound(r1, answer(portB + 50), r1.config.interfaces!)).toBeNull();
  });

  it("a port-unreachable error comes back through PAT, quoting the client's own port", () => {
    script(NAT_DNS + "\nadd computer PC9\nlink PC9 R1\nip PC9 198.51.100.9/24\ngateway PC9 198.51.100.1\ninterface R1 PC9 ip 198.51.100.1\ncli R1 enable\ncli R1 configure terminal\ncli R1 interface Ethernet3\ncli R1 ip nat outside\ncli R1 end\nnameserver PC1 198.51.100.9");
    const r = lookup("PC1", "web.corp");
    expect(r.success).toBe(false);
    const errors = r.trace!.map(row => row.frame.payload).filter(p => p.type === "ipv4" && p.payload.type === "icmp").map(p => (p as Ipv4Payload).payload);
    const client = dnsRows(r)[0].src;
    expect(errors[errors.length - 1]).toMatchObject({ icmpType: 3, code: 3, original: { proto: "udp", srcIp: "192.168.1.10", flowId: client, dstPort: 53 } });
    expect(r.unreachableFrom ?? state.simulation.pingUnreachableFrom).toBe("198.51.100.9");
  });
});

describe("the client takes only the answer to its own query", () => {
  const LAN = "add computer A\nadd server S\nlink A S\nip A 10.0.0.1/24\nip S 10.0.0.53/24\nnameserver A 10.0.0.53\ncli S echo address=/web.corp/10.0.0.80 >> /etc/dnsmasq.conf";
  const open = { serverIp: "10.0.0.53", srcPort: 41000, id: 7, name: "web.corp" };
  const reply = (over: Partial<{ from: string; name: string; id: number; port: number }>) => {
    const f = createDnsResponse("02:00:00:00:00:53", dev("A").config.macAddress!, over.from ?? "10.0.0.53", "10.0.0.1", over.name ?? "web.corp", "10.0.0.66", over.id ?? 7, 64, null, over.port ?? 41000);
    processAtComputer(dev("A"), f, dev("S").id);
    return state.simulation.dnsResolvedIp;
  };
  beforeEach(() => {
    script(LAN);
    Object.assign(state.simulation, { originDeviceId: dev("A").id, dnsName: "web.corp", dnsQuery: { ...open }, dnsResolvedIp: null, log: [] });
  });

  for (const [what, over] of Object.entries({ "another host": { from: "10.0.0.99" }, "another port": { port: 41001 }, "another transaction id": { id: 8 }, "another name": { name: "mail.corp" } })) {
    it(`not one with ${what}`, () => {
      expect(reply(over)).toBeNull();
      expect(state.simulation.log.map(l => l.action).join("\n")).toContain("ignored — ");
      expect(reply({})).toBe("10.0.0.66");   // the lookup is still open
    });
  }

  it("and only once", () => {
    expect(reply({})).toBe("10.0.0.66");
    state.simulation.dnsResolvedIp = null;
    expect(reply({})).toBeNull();
  });

  it("the connection opened after a lookup draws its port from the seeded stream, like one to a typed address", () => {
    const synPort = () => lookup("A", "web.corp", "tcp").trace!.map(row => row.frame.payload).flatMap(p => p.type === "ipv4" && p.payload.type === "tcp" && p.payload.flags === "syn" ? [p.payload.srcPort] : [])[0];
    script("cli S echo address=/self.corp/10.0.0.53 >> /etc/dnsmasq.conf\ncli S echo address=/web.corp/10.0.0.53 >> /etc/dnsmasq.conf");
    const first = synPort();
    expect(first).toBeGreaterThanOrEqual(30000);
    expect(synPort()).toBe(first);
    setSeedOverride(43);
    expect(synPort()).not.toBe(first);
  });
});

describe("one header, one answer: the firewall, the sensor, the filter and the inspector", () => {
  const query = createDnsQuery("a", "b", "10.0.0.1", "10.0.0.53", "web.corp", 7, 64, null, 41000);
  const answer = createDnsResponse("b", "a", "10.0.0.53", "10.0.0.1", "web.corp", "10.0.0.80", 7, 64, null, 41000);
  const row = (frame: EthernetFrame) => ({ no: 1, step: 0, frame, fromId: "a", toId: "s", fromName: "A", toName: "S", linkId: "l", macsec: false });
  const shown = (text: string, frame: EthernetFrame) => { const f = compileFilter(text); if (!f.ok) throw new Error(f.error); return f.test(row(frame)); };

  it("a firewall rule can name a UDP port", () => {
    const net = "add computer A\nadd firewall FW\nadd server S\nlink A FW\nlink FW S\nip A 10.0.0.1/24\nip S 10.0.0.53/24\nnameserver A 10.0.0.53\ncli S echo address=/web.corp/10.0.0.80 >> /etc/dnsmasq.conf";
    script(`${net}\ncli FW iptables -A FORWARD -p udp --dport 53 -j DROP`);
    expect(lookup("A", "web.corp").success).toBe(false);
    expect(exec("run ping A 10.0.0.53").ok).toBe(true);
    expect(ruleToNft(dev("FW").config.rules![0])).toBe("udp dport 53 drop");
    script("cli FW iptables -F FORWARD\ncli FW iptables -A FORWARD -p udp --dport 520 -j DROP");
    expect(lookup("A", "web.corp").success).toBe(true);
    // A stateful firewall lets the answer back, to the port that asked.
    script("cli FW iptables -F FORWARD\ncli FW iptables -P FORWARD DROP\ncli FW iptables -A FORWARD -m state --state ESTABLISHED -j ACCEPT\ncli FW iptables -A FORWARD -p udp --dport 53 -j ACCEPT");
    expect(lookup("A", "web.corp").success).toBe(true);
    expect(state.simulation.conntrack?.[dev("FW").id] ?? []).toMatchObject([{ proto: "udp", dstPort: 53, established: true }]);
  });

  it("the sensor matches the query's real source port, not 53 on both sides", () => {
    const hits = (rule: string, frame: EthernetFrame) => matchSnortRule(parseSnortRule(rule)!, frame);
    expect(hits('alert udp any any -> any 53 (msg:"q"; sid:1;)', query)).toBe(true);
    expect(hits('alert udp any any -> any 53 (msg:"q"; sid:1;)', answer)).toBe(false);
    expect(hits('alert udp any 53 -> any any (msg:"a"; sid:1;)', answer)).toBe(true);
    expect(hits('alert udp any 53 -> any any (msg:"a"; sid:1;)', query)).toBe(false);
  });

  it("udp.port, udp.srcport and udp.dstport filter datagrams, and tcp.port does not", () => {
    expect([shown("udp.port == 53", query), shown("udp.port == 53", answer)]).toEqual([true, true]);
    expect([shown("udp.srcport == 41000", query), shown("udp.srcport == 41000", answer)]).toEqual([true, false]);
    expect([shown("udp.dstport == 53", query), shown("tcp.port == 53", query)]).toEqual([true, false]);
  });

  it("DHCP is 68 to 67 and back; RIP is 520 both ways", () => {
    script("add computer A\nadd router R\nlink A R\ninterface R A ip 10.0.0.1/24");
    const setup = buildDhcpEvents(dev("A"));
    if (typeof setup === "string") throw new Error(setup);
    const r = runSimulationHeadless(setup, dev("A").id, "", "dhcp", null, "the test", { trace: true });
    expect(r.success).toBe(true);
    expect(r.trace!.map(t => transportTuple(ip(t.frame))!).map(t => `${t.srcPort}>${t.dstPort}`)).toEqual(["68>67", "67>68", "68>67", "67>68"]);
    const rip = createRipFrame("a", "b", "10.0.0.1", "224.0.0.9", { type: "rip", command: "request", routes: [] });
    expect(transportTuple(ip(rip))).toMatchObject({ srcPort: 520, dstPort: 520 });
  });

  it("an ICMP error quotes both ports", () => {
    expect(icmpOriginalOf(ip(query))).toEqual({ proto: "udp", srcIp: "10.0.0.1", dstIp: "10.0.0.53", flowId: 41000, dstPort: 53 });
  });
});

describe("saved translations", () => {
  const entry: NatEntry = { protocol: "udp", insideIp: "192.168.1.10", insidePort: 41000, outsideIp: "203.0.113.2", outsidePort: 20000, destIp: "203.0.113.53", destPort: 53 };
  const reload = (entries: NatEntry[]) => {
    script(NAT_DNS);
    dev("R1").config.natTranslations = entries;
    return parseConfig(JSON.stringify(buildConfigPayload())).devices.find(d => d.name === "R1")!.config!.natTranslations;
  };
  it("a UDP entry with its ports is kept", () => expect(reload([entry])).toEqual([entry]));
  it("one from an earlier version, holding a DNS id for a port, is dropped; TCP and ICMP entries stay", () => {
    const { destPort, ...old } = entry;
    const tcp: NatEntry = { ...old, protocol: "tcp" }, icmp: NatEntry = { ...old, protocol: "icmp" };
    expect(reload([old, tcp, icmp])).toEqual([tcp, icmp]);
  });
});
