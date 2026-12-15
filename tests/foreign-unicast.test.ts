// A network card takes a frame addressed to ITS address, to broadcast, or to a
// group it listens to — and nothing else. A host used to answer any frame whose
// IP destination was its own, whatever the Ethernet destination: change a PC's
// MAC and a neighbour with the old MAC cached still got its ping answered, the
// trace showing the request delivered to an address no card on the wire holds
// (review D08). Routers already made this check at ingress.
//
// Two separate things are pinned, each without the other's help:
//   1. DELIVERY — a host drops unicast for another address (the stale entry is
//      put there by hand / by JSON, so no cache refresh is involved);
//   2. REFRESH — editing a card's address forgets what the network had learnt
//      about the old one, so the next packet asks again and succeeds.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, undo } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { applyConfig, buildConfigPayload } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
const mac = (name: string) => dev(name).config.macAddress!;
type Run = { success: boolean; log: { deviceName: string; action: string; kind: string }[]; trace: { frame: { srcMac: string; dstMac: string; payload: { type: string } }; fromDeviceId: string; toDeviceId: string }[] };
const run = (line: string) => exec(line).data as Run;
// What B's card was handed, and what B put on the wire, in one run.
const reached = (r: Run, name: string) => r.trace.filter(t => t.toDeviceId === dev(name).id).map(t => `${t.frame.payload.type} to ${t.frame.dstMac}`);
const sentBy = (r: Run, name: string) => r.trace.filter(t => t.fromDeviceId === dev(name).id).length;
const said = (r: Run, name: string) => r.log.filter(l => l.deviceName === name).map(l => l.action);
const arpOf = (name: string, ip: string) => dev(name).config.arpTable?.find(e => e.ipv4Address === ip)?.macAddress ?? null;

const OLD = "02:00:00:00:AA:01", NEW = "02:00:00:00:AA:DD";
// A and B on switch S (or, for `hub`, on a hub — every frame reaches every card).
function lan(middle: "switch" | "hub" = "switch") {
  script(`
    add computer A at 100 100
    add computer B at 500 100
    add ${middle} S at 300 100
    link A S
    link B S
    ip A 10.0.0.1/24
    ip B 10.0.0.2/24
    mac B ${OLD}
  `);
}

describe("a host drops unicast addressed to another card (D08: delivery)", () => {
  it("a stale ARP entry sends the ping to an address nobody holds: B is handed it, drops it, and sends nothing", () => {
    lan();
    dev("A").config.arpTable = [{ ipv4Address: "10.0.0.2", macAddress: "02:00:00:00:BE:EF" }];
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(false);
    expect(reached(r, "B")).toEqual(["ipv4 to 02:00:00:00:BE:EF"]);   // flooded: the switch has never seen that address
    expect(sentBy(r, "B")).toBe(0);
    expect(said(r, "B").join("\n")).toContain(`addressed to 02:00:00:00:BE:EF, not to this network card (${OLD})`);
    expect(said(r, "B").join("\n")).toContain("ARP entry for 10.0.0.2 is out of date");
  });

  it("the same from a file: a saved ARP cache naming the wrong address is not answered", () => {
    lan();
    expect(run("run ping A 10.0.0.2").success).toBe(true);
    const saved = JSON.parse(JSON.stringify(buildConfigPayload()));
    saved.devices.find((d: { name: string }) => d.name === "A").config.arpTable = [{ ipv4Address: "10.0.0.2", macAddress: "02:00:00:00:BE:EF" }];
    applyConfig(normaliseConfig(saved));
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(false);
    expect(sentBy(r, "B")).toBe(0);
  });

  it("TCP and a server's services are behind the same card", () => {
    script(`
      add computer A at 100 100
      add server W at 500 100
      add switch S at 300 100
      link A S
      link W S
      ip A 10.0.0.1/24
      ip W 10.0.0.2/24
    `);
    dev("A").config.arpTable = [{ ipv4Address: "10.0.0.2", macAddress: "02:00:00:00:BE:EF" }];
    for (const line of ["run tcp A 10.0.0.2 80", "run http A 10.0.0.2"]) {
      const r = run(line);
      expect(r.success).toBe(false);
      expect(sentBy(r, "W")).toBe(0);
    }
  });

  it("broadcast and correctly addressed unicast are taken as before", () => {
    lan();
    const r = run("run ping A 10.0.0.2");                             // cold: ARP broadcast, unicast reply, unicast ping
    expect(r.success).toBe(true);
    expect(reached(r, "B")).toEqual(["arp to FF:FF:FF:FF:FF:FF", `ipv4 to ${OLD}`]);
    expect(reached(r, "A")).toEqual([`arp to ${mac("A")}`, `ipv4 to ${mac("A")}`]);
  });

  it("on a hub a bystander is handed everyone's frames and says nothing about them, as before", () => {
    lan("hub");
    script("add computer C at 300 300\nlink C S\nip C 10.0.0.3/24");
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(true);
    expect(reached(r, "C").length).toBeGreaterThan(1);                // the hub repeats it all to C
    expect(sentBy(r, "C")).toBe(0);
    expect(said(r, "C").filter(a => /not to this network card/.test(a))).toEqual([]);   // not for C's IP either: no lesson in it
  });

  it("an attacker relaying intercepted traffic still receives what is addressed to its own card", () => {
    lan();
    script("add computer M at 300 300\nlink M S\nip M 10.0.0.9/24");
    dev("M").config.ipForward = true;
    dev("M").config.arpTable = [{ ipv4Address: "10.0.0.2", macAddress: OLD }];
    dev("A").config.arpTable = [{ ipv4Address: "10.0.0.2", macAddress: mac("M") }];   // A is poisoned: B's IP at M's card
    const r = run("run ping A 10.0.0.2");
    expect(sentBy(r, "M")).toBeGreaterThan(0);                        // M took the frame and relayed it
    expect(r.success).toBe(true);
  });
});

describe("editing a card's address forgets what was learnt about the old one (D08: refresh)", () => {
  const warm = () => { lan(); expect(run("run ping A 10.0.0.2").success).toBe(true); expect(arpOf("A", "10.0.0.2")).toBe(OLD); };

  for (const [how, edit] of [
    ["the console's mac", () => exec(`mac B ${NEW}`)],
    ["the shell's ip link", () => exec(`cli B ip link set dev eth0 address ${NEW}`)],
  ] as const) {
    it(`${how}: the neighbour's entry goes, the next ping asks again and uses the new address`, () => {
      warm();
      expect(edit().ok).toBe(true);
      expect(arpOf("A", "10.0.0.2")).toBeNull();
      expect((dev("S").config.macTable ?? []).filter(e => e.macAddress === OLD)).toEqual([]);
      const r = run("run ping A 10.0.0.2");
      expect(r.success).toBe(true);
      expect(reached(r, "B")).toEqual(["arp to FF:FF:FF:FF:FF:FF", `ipv4 to ${NEW}`]);
      expect(arpOf("A", "10.0.0.2")).toBe(NEW);
    });
  }

  it("a router's entry for the host goes too", () => {
    script(`
      add computer B at 500 100
      add router R at 300 100
      add computer A at 100 100
      link B R
      link A R
      interface R B ip 10.0.0.1/24
      interface R A ip 10.0.1.1/24
      ip B 10.0.0.2/24
      gateway B 10.0.0.1
      ip A 10.0.1.2/24
      gateway A 10.0.1.1
      mac B ${OLD}
    `);
    expect(run("run ping A 10.0.0.2").success).toBe(true);
    const entries = () => dev("R").config.interfaces!.flatMap(i => i.arpTable ?? []).filter(e => e.ipv4Address === "10.0.0.2").map(e => e.macAddress);
    expect(entries()).toEqual([OLD]);
    exec(`mac B ${NEW}`);
    expect(entries()).toEqual([]);
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(true);
    expect(reached(r, "B")).toEqual(["arp to FF:FF:FF:FF:FF:FF", `ipv4 to ${NEW}`]);
  });

  it("setting the same address again forgets nothing; undo brings the old address and the old entries back", () => {
    warm();
    exec(`mac B ${OLD}`);
    expect(arpOf("A", "10.0.0.2")).toBe(OLD);
    exec(`mac B ${NEW}`);
    undo();
    expect(mac("B")).toBe(OLD);
    expect(arpOf("A", "10.0.0.2")).toBe(OLD);
    expect(run("run ping A 10.0.0.2").success).toBe(true);
  });

  it("B's own cache is untouched: its neighbours have not changed", () => {
    warm();
    const before = JSON.stringify(dev("B").config.arpTable);
    exec(`mac B ${NEW}`);
    expect(JSON.stringify(dev("B").config.arpTable)).toBe(before);
  });
});
