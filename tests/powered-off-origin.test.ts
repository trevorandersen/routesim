// A powered-off machine sends nothing. The engine has always dropped what
// ARRIVES at one, and the builders refused a powered-off NEIGHBOUR — but the
// origin of a run was never asked. `run ping A …` from a powered-off A put A's
// ARP request (cold) or the Echo Request itself (warm) on the wire: B learnt
// A's address and answered, and only the frame coming BACK was dropped at A
// (review D16). The origin is now refused before anything is built, and the
// engine holds the same rule as an invariant (a frame whose sender is powered
// off is not carried), so no builder can forget it.
//
// What is asserted is what the rest of the network saw: no frame, no cache, no
// lease — not merely that the run failed.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runSimulationHeadless } from "../src/engine";
import { buildPingEvents, buildConnectEvents, buildHttpEvents, buildResolveEvents, buildDhcpEvents } from "../src/simulation";
import { createIcmpEchoRequest } from "../src/frame";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
// Everything the OTHER devices hold that a frame from A could have changed.
const others = () => JSON.stringify(state.devices.filter(d => d.name !== "A").map(d => ({
  name: d.name, arp: d.config.arpTable ?? [], macs: d.config.macTable ?? [], leases: d.config.dhcpLeases ?? [],
  ifaces: (d.config.interfaces ?? []).map(i => ({ arp: i.arpTable ?? [], leases: i.dhcpLeases ?? [] })),
})));
const REFUSAL = "A is powered off — power it on before it can send anything.";

// A and a server W (DNS name `web`, DHCP pool, HTTP) on a switch.
function lan() {
  script(`
    add computer A at 100 100
    add server W at 500 100
    add switch S at 300 100
    link A S
    link W S
    ip A 10.0.0.1/24
    ip W 10.0.0.2/24
    nameserver A 10.0.0.2
    cli W echo address=/web/10.0.0.2 >> /etc/dnsmasq.conf
    cli W echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
  `);
}
const RUNS = ["run ping A 10.0.0.2", "run tcp A 10.0.0.2 80", "run http A 10.0.0.2", "run ping A web", "run dns A web", "run dhcp A", "traceroute A 10.0.0.2"];

describe("a powered-off origin sends nothing (D16)", () => {
  for (const temperature of ["cold", "warm"] as const) {
    it(`${temperature}: every kind of run is refused, and no other device's cache, table or lease changes`, () => {
      lan();
      if (temperature === "warm") for (const line of RUNS.filter(l => !l.startsWith("run dhcp"))) exec(line);
      expect(exec("power A off").ok).toBe(true);
      const before = others();
      for (const line of RUNS) {
        const result = exec(line);
        expect([line, result.ok]).toEqual([line, false]);
        expect([line, (result.output ?? []).join(" ").includes(REFUSAL)]).toEqual([line, true]);
        expect([line, others()]).toEqual([line, before]);
      }
    });
  }

  it("the builders themselves refuse, before any other complaint about the host", () => {
    lan();
    exec("power A off");
    const a = dev("A");
    for (const built of [buildPingEvents(a, "10.0.0.2"), buildConnectEvents(a, "10.0.0.2", 80), buildHttpEvents(a, "10.0.0.2"), buildResolveEvents(a, "web"), buildDhcpEvents(a)]) {
      expect(built).toBe(REFUSAL);
    }
    a.config.ipv4Address = "";                                        // also unaddressed: power is still the first thing wrong
    expect(buildPingEvents(a, "10.0.0.2")).toBe(REFUSAL);
  });

  it("the engine holds the rule too: a frame handed to it from a powered-off sender is not carried", () => {
    lan();
    exec("run ping A 10.0.0.2");                                      // warm, so a hand-built Echo Request needs no ARP
    exec("power A off");
    const a = dev("A"), s = dev("S"), w = dev("W");
    const link = state.links.find(l => [l.from, l.to].includes(a.id) && [l.from, l.to].includes(s.id))!;
    const frame = createIcmpEchoRequest(a.config.macAddress!, w.config.macAddress!, "10.0.0.1", "10.0.0.2", 64, null, 1);
    const before = others();
    const result = runSimulationHeadless({ events: [{ type: "frame_arrive", frame, deviceId: s.id, fromDeviceId: a.id, linkId: link.id }], pendingArp: {} }, a.id, "10.0.0.2", "ping");
    expect(result.success).toBe(false);
    expect(result.log.map(l => `${l.deviceName}: ${l.action}`)).toEqual(["A: A is powered off — it sends nothing (ICMP Echo not sent)"]);
    expect(others()).toBe(before);
  });

  it("control: powered back on, the same runs work", () => {
    lan();
    exec("power A off");
    exec("power A on");
    for (const line of ["run ping A 10.0.0.2", "run ping A web", "run dhcp A"]) expect([line, exec(line).ok]).toEqual([line, true]);
  });

  it("control: a powered-off NEIGHBOUR is still named as before", () => {
    lan();
    exec("power S off");
    expect(buildPingEvents(dev("A"), "10.0.0.2")).toContain("S, at the other end of");
  });
});

describe("the other originators (D16)", () => {
  it("a powered-off laptop does not probe for its access point", () => {
    script(`
      add access-point AP at 300 100
      add laptop L at 100 100
      ssid AP Lab
      ssid L Lab
      link L AP
    `);
    exec("power L off");
    const before = JSON.stringify(dev("AP").config);
    const result = exec("run associate L");
    expect(result.ok).toBe(false);
    expect((result.output ?? []).join(" ")).toContain("L is powered off — power it on before it can send anything.");
    expect(JSON.stringify(dev("AP").config)).toBe(before);
  });
});
