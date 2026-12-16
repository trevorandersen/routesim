// Saying again what is already so does nothing at all — and "nothing" includes
// what the network has LEARNT. SONiC's `config vlan member add` wrote the port's
// settings and forgot the addresses learnt on it without looking whether
// anything differed, so a repeated command made the next frame to a known host
// flood out of every port (review R4). The undo history cannot show this: a
// snapshot leaves learnt switch entries out on purpose.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const config = (name: string) => dev(name).config;
const learnt = () => JSON.stringify(state.devices.map(d => [d.name, d.config.macTable ?? [], d.config.arpTable ?? [], (d.config.interfaces ?? []).map(i => i.arpTable ?? [])]));
const depth = () => [state.undoStack.length, state.redoStack.length];
const ok = (line: string) => { const r = exec(line); expect({ line, ok: r.ok, said: r.ok ? "" : r.output.join(" ") }).toEqual({ line, ok: true, said: "" }); return r.output.join("\n"); };

// The switch ports a run's frames LEFT by: how far each frame was carried.
function egress(line: string): string[] {
  ok(line);
  return state.simulation.trace!.filter(t => t.fromDeviceId === dev("S").id).map(t => state.devices.find(d => d.id === t.toDeviceId)!.name).sort();
}

// Three hosts on one switch; H3 is the bystander a flood would reach.
beforeEach(() => {
  resetState();
  expect(runConsoleScript(`
    add switch S at 300 200
    managed S on
    add computer H1 at 100 100
    add computer H2 at 100 300
    add computer H3 at 500 200
    link H1 S
    link H2 S
    link H3 S
    ip H1 10.0.0.1/24
    ip H2 10.0.0.2/24
    ip H3 10.0.0.3/24
    vlan S add 10
    port S Ethernet1 vlan 10
    port S Ethernet2 vlan 10
    port S Ethernet3 vlan 10
    run ping H1 H2
  `).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
  expect(config("S").macTable).toHaveLength(2);
});

describe("a repeated VLAN command forgets nothing (R4)", () => {
  it("the next ping is still delivered to its one port, by console and by SONiC shell alike", () => {
    expect(egress("run ping H1 H2")).toEqual(["H1", "H2"]);
    for (const line of ["port S Ethernet2 vlan 10", "cli S config vlan member add 10 Ethernet2"]) {
      const before = learnt(), history = depth();
      expect(ok(line)).toContain("already");
      expect({ line, learnt: learnt(), history: depth() }).toEqual({ line, learnt: before, history });
      expect({ line, ports: egress("run ping H1 H2") }).toEqual({ line, ports: ["H1", "H2"] });
    }
  });

  it("a command that does change the port still forgets what was learnt on it, the same either way", () => {
    const after = (line: string) => {
      ok(line);
      const result = { vlan: config("S").portVlans, table: config("S").macTable!.map(e => e.port) };
      ok("undo");
      ok("run ping H1 H2");
      expect(config("S").macTable).toHaveLength(2);
      return result;
    };
    ok("vlan S add 20");
    const byConsole = after("port S Ethernet2 vlan 20"), byShell = after("cli S config vlan member add 20 Ethernet2");
    expect(byConsole).toEqual({ vlan: { Ethernet1: 10, Ethernet2: 20, Ethernet3: 10 }, table: ["Ethernet1"] });
    expect(byShell).toEqual(byConsole);
  });

  it("tagged membership: becomes a trunk once, then repeating it does nothing", () => {
    ok("vlan S add 20");
    expect(ok("cli S config vlan member add -t 20 Ethernet2")).toContain("Added Ethernet2 as a tagged member of VLAN 20.");
    const c = config("S");
    expect([c.portModes, c.trunkNativeVlans, c.trunkAllowedVlans, c.portVlans]).toEqual([{ Ethernet2: "trunk" }, { Ethernet2: 10 }, { Ethernet2: [20] }, { Ethernet1: 10, Ethernet3: 10 }]);
    const before = learnt(), history = depth();
    expect(ok("cli S config vlan member add -t 20 Ethernet2")).toContain("already a tagged member of VLAN 20");
    expect(ok("cli S config vlan member add 10 Ethernet2")).toContain("already an untagged member of VLAN 10");
    expect([learnt(), depth()]).toEqual([before, history]);
    ok("cli S config vlan member del 20 Ethernet2");                // the last tagged member: an access port again, in its native VLAN
    expect([config("S").portModes, config("S").portVlans]).toEqual([{}, { Ethernet1: 10, Ethernet2: 10, Ethernet3: 10 }]);
  });

  it("a setting that is only stored — an access port's trunk native — disturbs nothing learnt", () => {
    const before = learnt();
    ok("port S Ethernet2 native 10");
    expect(config("S").trunkNativeVlans).toEqual({ Ethernet2: 10 });
    expect(learnt()).toBe(before);
  });
});

describe("the same for every other setting", () => {
  const twice = [
    "ip H2 10.0.0.2/24", "gateway H2 10.0.0.254", "nameserver H2 10.0.0.53", "mac H2 02:00:00:00:00:22",
    "managed S on", "vlan S add 10", "vlan S add 30 Staff", "port S Ethernet3 mode trunk", "port S Ethernet3 native 10", "port S Ethernet3 allowed add 10",
    "stp S on", "stp S off", "portauth S Ethernet3 on", "portauth S Ethernet3 off", "noshut H2 S", "linkset H2 S latency 5", "linkset H2 S loss 0",
    "cli S config vlan member add -t 10 Ethernet3", "cli S config vlan member del 10 Ethernet3",
    "cli H2 ip addr add 10.0.0.2/24 dev eth0",
  ];
  for (const line of twice) {
    it(line, () => {
      exec(line);                                                 // now it is so, whatever it was before
      exec("run ping H1 H2");                                     // warm again
      const before = learnt(), history = depth();
      expect(config("S").macTable).toHaveLength(2);
      exec(line);                                                 // accepted or refused: either way, nothing
      expect({ learnt: learnt(), history: depth() }).toEqual({ learnt: before, history });
    });
  }
});
