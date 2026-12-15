// A switch forwards a frame out of a port only if that port carries the frame's
// VLAN — on EVERY path. Flooding always checked; a known destination went
// straight to the port its entry named, even after that port had been moved to
// another VLAN: the request crossed the VLAN boundary and only the reply failed,
// so the ping's verdict hid it (review D09). Three things are pinned:
//   1. the egress check on known unicast (a stale entry put there by hand, so
//      no invalidation helps);
//   2. a VLAN / mode / trunk edit forgets what was learnt on that port;
//   3. learning is per VLAN — one address seen in two VLANs has two entries.
// What matters is what REACHED the far host, so that is what is asserted.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
type Run = { success: boolean; log: { deviceName: string; action: string }[]; trace: { frame: { dstMac: string; vlanTag: number | null; payload: { type: string } }; fromDeviceId: string; toDeviceId: string }[] };
const run = (line: string) => exec(line).data as Run;
const reached = (r: Run, name: string) => r.trace.filter(t => t.toDeviceId === dev(name).id).map(t => t.frame.payload.type);
const said = (r: Run, name: string) => r.log.filter(l => l.deviceName === name).map(l => l.action).join("\n");
const table = (name: string) => (dev(name).config.macTable ?? []).map(e => `${e.macAddress} ${e.port} vlan ${e.vlan} ${e.type}`).sort();
const learnt = (name: string, port: string) => (dev(name).config.macTable ?? []).filter(e => e.port === port).length;

const MA = "02:00:00:00:00:0A", MB = "02:00:00:00:00:0B";
// A on Ethernet1 and B on Ethernet2 of managed switch S, both in VLAN 1, and one ping to warm every cache.
function warm() {
  script(`
    add computer A at 100 100
    add computer B at 500 100
    add switch S at 300 100
    managed S on
    link A S
    link B S
    ip A 10.0.0.1/24
    ip B 10.0.0.2/24
    mac A ${MA}
    mac B ${MB}
  `);
  expect(run("run ping A 10.0.0.2").success).toBe(true);
  expect(table("S")).toEqual([`${MA} Ethernet1 vlan 1 DYNAMIC`, `${MB} Ethernet2 vlan 1 DYNAMIC`]);
}

describe("known unicast is checked at egress like any other frame (D09)", () => {
  it("control — no edit: the second ping goes straight to B, known unicast", () => {
    warm();
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(true);
    expect(reached(r, "B")).toEqual(["ipv4"]);
    expect(said(r, "S")).toContain("→ Ethernet2 (known unicast)");
  });

  it("a stale entry naming a port in another VLAN is not followed: nothing reaches B", () => {
    warm();
    // Move the port WITHOUT the mutator, so the learnt entry stays behind.
    dev("S").config.portVlans = { Ethernet2: 10 };
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(false);
    expect(reached(r, "B")).toEqual([]);
    expect(said(r, "S")).toContain(`Stale MAC entry ${MB} → Ethernet2 — that port does not carry VLAN 1 now`);
    expect(table("S")).toEqual([`${MA} Ethernet1 vlan 1 DYNAMIC`]);   // and it is forgotten
  });

  it("a STATIC entry naming such a port is ignored, and kept (it is configuration)", () => {
    warm();
    dev("S").config.macTable = dev("S").config.macTable!.map(e => e.macAddress === MB ? { ...e, type: "STATIC" } : e);
    dev("S").config.portVlans = { Ethernet2: 10 };
    const r = run("run ping A 10.0.0.2");
    expect(reached(r, "B")).toEqual([]);
    expect(table("S")).toContain(`${MB} Ethernet2 vlan 1 STATIC`);
  });

  it("a trunk that no longer allows the VLAN is not followed either", () => {
    warm();
    dev("S").config.portModes = { Ethernet2: "trunk" };
    dev("S").config.trunkAllowedVlans = { Ethernet2: [20] };
    const r = run("run ping A 10.0.0.2");
    expect(reached(r, "B")).toEqual([]);
    expect(said(r, "S")).toContain("that port does not carry VLAN 1 now");
  });
});

describe("a port edit forgets what was learnt on that port (D09)", () => {
  it("the reviewer's case: port S Ethernet2 vlan 10 — the request never reaches B, warm as cold", () => {
    warm();
    expect(exec("port S Ethernet2 vlan 10").ok).toBe(true);
    expect(table("S")).toEqual([`${MA} Ethernet1 vlan 1 DYNAMIC`]);   // A's entry, on an untouched port, stays
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(false);
    expect(reached(r, "B")).toEqual([]);
    expect(said(r, "S")).toContain("(none) (unknown unicast)");        // flooded in VLAN 1: no other port is in it
  });

  for (const [what, line] of [
    ["mode trunk", "port S Ethernet2 mode trunk"],
    ["the switch going unmanaged", "managed S off"],
  ] as const) {
    it(`${what} forgets it too`, () => {
      warm();
      const before = learnt("S", "Ethernet2");
      const result = exec(line);
      if (!result.ok) throw new Error(`${line}: ${(result.output ?? []).join(" ")}`);
      expect(before).toBe(1);
      expect(learnt("S", "Ethernet2")).toBe(0);
    });
  }

  it("removing a VLAN returns its ports to VLAN 1 and forgets what they learnt in it", () => {
    warm();
    exec("port S Ethernet1 vlan 10");
    exec("port S Ethernet2 vlan 10");
    expect(run("run ping A 10.0.0.2").success).toBe(true);
    expect(table("S")).toEqual([`${MA} Ethernet1 vlan 10 DYNAMIC`, `${MB} Ethernet2 vlan 10 DYNAMIC`]);
    expect(exec("vlan S del 10").ok).toBe(true);
    expect(table("S")).toEqual([]);
    expect(run("run ping A 10.0.0.2").success).toBe(true);            // both back in VLAN 1
  });

  it("a trunk's allowed list: narrowing it forgets what the trunk no longer carries, and only that", () => {
    warm();
    exec("port S Ethernet2 mode trunk");                               // B on a trunk, untagged = native VLAN 1
    expect(run("run ping A 10.0.0.2").success).toBe(true);
    expect(learnt("S", "Ethernet2")).toBe(1);
    const narrowed = exec("port S Ethernet2 allowed add 20");          // the first entry narrows "all" to VLAN 20 alone
    if (!narrowed.ok) throw new Error((narrowed.output ?? []).join(" "));
    expect(table("S")).toEqual([`${MA} Ethernet1 vlan 1 DYNAMIC`]);
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(false);
    expect(reached(r, "B")).toEqual([]);
    exec("port S Ethernet2 allowed add 1");                            // widening forgets nothing
    expect(table("S")).toEqual([`${MA} Ethernet1 vlan 1 DYNAMIC`]);
    expect(run("run ping A 10.0.0.2").success).toBe(true);
  });

  it("moving the port back makes the pair reachable again", () => {
    warm();
    exec("port S Ethernet2 vlan 10");
    exec("port S Ethernet2 vlan 1");
    const r = run("run ping A 10.0.0.2");
    expect(r.success).toBe(true);
    expect(reached(r, "B")).toEqual(["ipv4"]);
  });

  it("a static entry survives a port edit", () => {
    warm();
    dev("S").config.macTable = dev("S").config.macTable!.map(e => e.macAddress === MB ? { ...e, type: "STATIC" } : e);
    exec("port S Ethernet2 vlan 10");
    expect(table("S")).toContain(`${MB} Ethernet2 vlan 1 STATIC`);
  });
});

describe("learning is per VLAN (D09)", () => {
  it("one address seen in two VLANs has two entries, and neither displaces the other", () => {
    // VLANs are separate networks, so the same address may appear in two of
    // them. A and C share one; A and B are in VLAN 10, C and D in VLAN 20.
    const SHARED = "02:00:00:00:00:5A";
    script(`
      add switch S at 300 100
      add computer A at 100 0
      add computer B at 500 0
      add computer C at 100 200
      add computer D at 500 200
      managed S on
      link A S
      link B S
      link C S
      link D S
      port S Ethernet1 vlan 10
      port S Ethernet2 vlan 10
      port S Ethernet3 vlan 20
      port S Ethernet4 vlan 20
      ip A 10.0.10.1/24
      ip B 10.0.10.2/24
      ip C 10.0.20.1/24
      ip D 10.0.20.2/24
      mac A ${SHARED}
      mac C ${SHARED}
    `);
    expect(run("run ping B 10.0.10.1").success).toBe(true);
    expect(run("run ping D 10.0.20.1").success).toBe(true);
    expect(table("S").filter(e => e.startsWith(SHARED))).toEqual([
      `${SHARED} Ethernet1 vlan 10 DYNAMIC`,
      `${SHARED} Ethernet3 vlan 20 DYNAMIC`,
    ]);
    // Warm, and VLAN 20's traffic has been through since: B's ping to A is still
    // known unicast to Ethernet1 — keyed by address alone, VLAN 20's sighting had
    // overwritten the entry and this was flooded.
    const r = run("run ping B 10.0.10.1");
    expect(r.success).toBe(true);
    expect(said(r, "S")).toContain("→ Ethernet1 (known unicast)");
    expect(said(r, "S")).not.toContain("unknown unicast");
    expect(reached(r, "C")).toEqual([]);
  });
});
