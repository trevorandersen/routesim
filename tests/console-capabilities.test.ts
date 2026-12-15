// An edit the console accepts is an edit the save keeps.
//
// A console command names ANY device, so each configuring verb asks whether the
// device has the setting before touching it (settingRefusal / routerPeerRefusal,
// devices.ts). Without that, `ip <router> …`, `vlan <pc> add 10` and `interface
// <router> <uncabled peer> ip …` all answered "done", stored a value nothing
// reads, and the save dropped it (review D17, X3).
//
// The sweep below runs every configuring verb against every kind of device and
// holds two rules, so a verb added later is covered without anyone remembering:
//   · accepted  ⇒ if it changed the device, it changed what is saved;
//   · refused   ⇒ nothing changed: not the device, the save, or the undo history.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { USER_ADDABLE_TYPES } from "../src/device-registry";
import { settingRefusal } from "../src/devices";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const saved = () => JSON.stringify(buildConfigPayload());
const reload = () => applyConfig(normaliseConfig(JSON.parse(saved())));
const history = () => `${state.undoStack.length}/${state.redoStack.length}`;

// Every kind of device the console can add — a switch twice, because a managed
// switch has settings an unmanaged one does not.
const KINDS: { kind: string; make: string }[] = [
  ...USER_ADDABLE_TYPES.filter(t => t !== "group").map(t => ({ kind: t as string, make: `add ${t} X at 100 100` })),
  { kind: "managed switch", make: "add switch X at 100 100\nmanaged X on" },
];

// Every verb that sets something ON a device (X), cabled to switch P; Q has no cable to X.
const VERBS = [
  "ip X 10.9.9.9/24", "gateway X 10.9.9.1", "nameserver X 10.9.9.53", "mac X 02:00:00:00:00:99", "ssid X net secretpw",
  "supplicant X alice pw", "portauth X Ethernet1 force-authorized", "radius X alice pw", "ports X 80,443",
  "macsec X P abcdef0123456789abcdef0123456789", "interface X P ip 10.9.9.1/24", "interface X Q ip 10.9.8.1/24", "route X 10.5.0.0/24 10.9.9.2",
  "vlan X add 10", "port X Ethernet1 vlan 10", "port X Ethernet1 mode trunk", "managed X on", "role X border", "rulelang X nftables",
  "stp X off", "stp X priority 4096", "mirror X Ethernet2 Ethernet1", "web X on Hello",
  'idsrule X alert tcp any any -> any 80 (msg:"x"; sid:1;)', "redteam X target 10.9.9.9", "portcount X 6", "power X off",
];

describe("every configuring verb × every kind of device (D17, X3)", () => {
  const accepted: Record<string, string[]> = {};
  for (const { kind, make } of KINDS) {
    it(`${kind}: accepted edits reach the save; refused ones change nothing`, () => {
      for (const verb of VERBS) {
        resetState();
        script(`${make}\nadd switch P at 300 100\nadd switch Q at 300 300`);
        exec("link X P");                                                 // (a laptop is wireless and takes no cable — it stays uncabled)
        state.redoStack = [JSON.stringify({ marker: "redo" })];         // a refusal must leave this alone too
        const before = { device: JSON.stringify(dev("X").config), saved: saved(), history: history() };
        const result = exec(verb);
        const after = { device: JSON.stringify(dev("X").config), saved: saved(), history: history() };
        if (result.ok) {
          (accepted[verb.split(" ")[0]] ??= []).push(kind);
          if (after.device !== before.device) expect({ kind, verb, kept: after.saved !== before.saved }).toEqual({ kind, verb, kept: true });
        } else {
          expect({ kind, verb, ...after }).toEqual({ kind, verb, ...before });
        }
      }
    });
  }

  // Which kinds take which setting — pinned, so widening one is a decision.
  it("the settings each kind of device has", () => {
    const hosts = KINDS.map(k => k.kind).filter(k => ["computer", "server", "laptop", "kali", "attacker"].includes(k));
    expect(hosts.length).toBeGreaterThanOrEqual(3);
    for (const verb of ["ip", "gateway", "nameserver"]) expect(accepted[verb]).toEqual(hosts);
    expect(accepted.mac).toEqual([...hosts, "managed switch"].sort((a, b) => KINDS.findIndex(k => k.kind === a) - KINDS.findIndex(k => k.kind === b)));
    expect(accepted.vlan).toEqual(["managed switch"]);
    expect(accepted.port).toEqual(["managed switch", "managed switch"]);       // both `port` verbs
    expect(accepted.interface).toEqual(["router"]);                            // …and only towards P, its cabled peer
  });
});

describe("the refusals say what to do instead", () => {
  it("the reviewer's four commands", () => {
    script("add router R\nadd switch S");
    const depth = history();
    expect(exec("ip R 10.0.0.1").output).toEqual(["R (Router) is not a host — an IP address, gateway and nameserver are set on a computer, laptop or server. A router's addresses belong to its interfaces: interface R <neighbour> ip <addr/prefix>."]);
    expect(exec("ip S 10.0.0.2").output).toEqual(["S (Switch) is not a host — an IP address, gateway and nameserver are set on a computer, laptop or server."]);
    expect(exec("interface R S ip 10.0.0.1/24").output).toEqual(["R has no cable to S, so it has no interface facing S. Cable them first (link R S) — or give a free port its address by name in R's shell: cli R enable, cli R configure terminal, cli R interface Ethernet1, cli R ip address 10.0.0.1/24."]);
    expect(history()).toBe(depth);
    expect(dev("R").config.ipv4Address ?? "").toBe("");
    expect(dev("R").config.interfaces ?? []).toEqual([]);
  });

  it("a switch-only verb on a PC, and on a switch that is not managed", () => {
    script("add computer A\nadd switch S");
    expect(exec("vlan A add 10").output).toEqual(["A (Client PC) is not a switch — VLANs and port settings belong to a managed switch."]);
    expect(exec("port A Ethernet1 mode trunk").ok).toBe(false);
    expect(exec("vlan S add 10").output).toEqual(["S is an unmanaged switch, which has no VLANs or port settings — turn its management plane on first (managed S on)."]);
    expect(exec("mac S 02:00:00:00:00:01").output).toEqual(["S is an unmanaged switch, which has no address of its own — turn its management plane on first (managed S on)."]);
    script("managed S on\nvlan S add 10\nmac S 02:00:00:00:00:01");
    const kept = JSON.parse(saved()).devices.find((d: { name: string }) => d.name === "S").config as { macAddress: string; vlans: { id: number }[] };
    expect([kept.macAddress, kept.vlans.some(v => v.id === 10)]).toEqual(["02:00:00:00:00:01", true]);
  });

  it("`interface` on a host points at `ip`; `mac` on a router says where its MACs are", () => {
    script("add computer A\nadd router R\nadd switch S\nlink A S");
    expect(exec("interface A S ip 10.0.0.1/24").output).toEqual(['A (Client PC) is not a router — "interface" gives a router\'s interface its address. For a host: ip A <addr/prefix>.']);
    expect(exec("mac R 02:00:00:00:00:02").output).toEqual(["R (Router) has no MAC address to set — set one on a host or a managed switch. A router's interfaces each have their own."]);
  });

  it("settingRefusal is null exactly where the setting exists", () => {
    script("add computer A\nadd router R\nadd switch S\nadd switch M\nmanaged M on");
    const table = (setting: Parameters<typeof settingRefusal>[1]) => ["A", "R", "S", "M"].filter(n => settingRefusal(dev(n), setting) === null);
    expect([table("host-address"), table("mac"), table("vlan"), table("router-interface")]).toEqual([["A"], ["A", "M"], ["M"], ["R"]]);
  });
});

describe("a router interface is where a cable is — drawn or not (D17)", () => {
  it("a real cable hidden inside a collapsed LAN still carries its interface, and the save keeps it", () => {
    script(`
      add router R at 100 100
      add switch S at 300 100
      add computer A at 500 60
      add computer B at 500 140
      link R S
      link A S
      link B S
      collapse S as Office
    `);
    expect(state.links.some(l => (l.from === dev("R").id && l.to === dev("S").id) || (l.to === dev("R").id && l.from === dev("S").id))).toBe(true);
    const depth = state.undoStack.length;
    expect(exec("interface R S ip 10.0.0.1/24").ok).toBe(true);                 // S is hidden; the cable is real
    expect(state.undoStack.length).toBe(depth + 1);
    const refusal = exec("interface R Office ip 10.0.0.9/24");                  // the LAN node is a drawing, not a peer
    expect(refusal.output).toEqual(["R has no cable to Office, so it has no interface facing Office. Office is a collapsed LAN: name the switch inside it that R is cabled to, or expand it."]);
    expect(state.undoStack.length).toBe(depth + 1);
    const before = saved();
    expect(before).toContain('"ipv4Address":"10.0.0.1"');
    reload();
    expect(saved()).toBe(before);
    expect(dev("R").config.interfaces!.map(i => i.ipv4Address)).toEqual(["10.0.0.1"]);
  });

  it("a free port takes its address by name (the workflow the refusal offers), and the save keeps it", () => {
    script("add router R\nadd switch S");
    expect(exec("interface R S ip 10.0.5.1/24").ok).toBe(false);
    script("cli R enable\ncli R configure terminal\ncli R interface Ethernet1\ncli R ip address 10.0.5.1/24\ncli R end");
    const before = saved();
    expect(before).toContain('"ipv4Address":"10.0.5.1"');
    reload();
    expect(saved()).toBe(before);
    // …and it comes up on the cable when one is plugged in.
    script("link R S");
    expect(exec("interface R S ip 10.0.6.1/24").ok).toBe(true);
    expect(dev("R").config.interfaces!.filter(i => i.peerId === dev("S").id).map(i => i.ipv4Address)).toEqual(["10.0.6.1"]);
  });

  it("an uncabled peer row is never created — not as an address, not as a sub-interface", () => {
    script("add router R\nadd switch S\nadd switch T\nlink R S");
    for (const cmd of ["interface R T ip 10.0.9.1/24", "interface R T ip 10.0.9.1/24 vlan 10"]) {
      const depth = history();
      expect(exec(cmd).ok).toBe(false);
      expect(history()).toBe(depth);
      expect((dev("R").config.interfaces ?? []).filter(i => i.peerId === dev("T").id)).toEqual([]);
    }
    expect(exec("interface R S ip 10.0.9.1/24 vlan 10").ok).toBe(true);
  });
});
