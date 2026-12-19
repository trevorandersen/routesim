// Saying again what is already so does nothing at all — and "nothing" includes
// what the network has LEARNT. SONiC's `config vlan member add` wrote the port's
// settings and forgot the addresses learnt on it without looking whether
// anything differed, so a repeated command made the next frame to a known host
// flood out of every port (review R4). The undo history cannot show this: a
// snapshot leaves learnt switch entries out on purpose.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, networkSnapshot } from "../src/state";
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
    "stp S on", "stp S off", "portauth S Ethernet3 auto", "portauth S Ethernet3 force-unauthorized", "portauth S Ethernet3 force-authorized", "noshut H2 S", "linkset H2 S latency 5", "linkset H2 S loss 0",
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

// The two port-control lines in the list above were `portauth S Ethernet3 on`
// and `… off`, which the command rejects — so the loop proved only that a
// refusal changes nothing (consolidation review 2). The valid modes are in the
// list now; here each is seen to be ACCEPTED, stored, and a no-op the second
// time, and the rejections are kept as what they are.
describe("a repeated 802.1X port-control mode", () => {
  for (const mode of ["auto", "force-authorized", "force-unauthorized"]) {
    it(`${mode}: accepted and stored once, then already so`, () => {
      const [undos] = depth();
      expect(ok(`portauth S Ethernet3 ${mode}`)).toBe(`S Ethernet3 802.1X port-control: ${mode}.`);
      expect(config("S").portAuth).toEqual({ Ethernet3: mode });
      expect(depth()).toEqual([undos + 1, 0]);
      const before = learnt(), stored = JSON.stringify(config("S"));
      expect(ok(`portauth S Ethernet3 ${mode}`)).toBe(`S Ethernet3 802.1X port-control is already ${mode}.`);
      expect({ learnt: learnt(), stored: JSON.stringify(config("S")), history: depth() }).toEqual({ learnt: before, stored, history: [undos + 1, 0] });
    });
  }

  it("the same mode again keeps the redo branch", () => {
    ok("portauth S Ethernet3 auto");
    ok("move H3 10 10");
    ok("undo");
    const history = depth();
    ok("portauth S Ethernet3 auto");
    expect(depth()).toEqual(history);
    expect(history[1]).toBe(1);
  });

  it("the same mode again does not end the port's session", () => {
    for (const line of ["add server RAD", "link RAD S", "ip RAD 10.0.0.53/24", "radius RAD user pw", "portauth S Ethernet2 auto", "supplicant H2 user pw", "run dot1x H2"]) ok(line);
    const cable = state.links.find(l => l.from === dev("H2").id || l.to === dev("H2").id)!;
    expect(cable.dot1xAuthorized).toBe(true);
    expect(ok("portauth S Ethernet2 auto")).toBe("S Ethernet2 802.1X port-control is already auto.");
    expect(cable.dot1xAuthorized).toBe(true);
    expect(ok("portauth S Ethernet2 force-authorized")).toContain("The port's 802.1X session was cleared");
    expect(cable.dot1xAuthorized).toBeUndefined();
  });

  for (const word of ["on", "off", "open", ""]) {
    it(`"${word}" is not a mode: refused, and nothing changes`, () => {
      ok("portauth S Ethernet3 auto");
      const before = learnt(), stored = JSON.stringify(config("S")), history = depth();
      const refused = exec(`portauth S Ethernet3 ${word}`);
      expect({ ok: refused.ok, said: refused.output }).toEqual({ ok: false, said: ["portauth mode: auto|force-authorized|force-unauthorized"] });
      expect({ learnt: learnt(), stored: JSON.stringify(config("S")), history: depth() }).toEqual({ learnt: before, stored, history });
    });
  }
});

// A host whose mask nobody stated uses /24 (prefixOf). Typing its own address
// back with "/24" changed nothing a learner could see, but it stored the 24 —
// so the network compared as edited: an undo point whose Undo did nothing
// visible, and a lost Redo. Every host of a built-in scenario is such a host.
// The same for a router interface. (Found in the browser check that followed
// consolidation review 2.)
describe("stating the mask that is already in effect changes nothing", () => {
  const bare = () => networkSnapshot({ selectedId: null, configuringId: null });
  const unchanged = (line: string) => {
    const before = bare(), history = depth(), known = learnt();
    const said = ok(line);
    expect({ line, same: bare() === before, history: depth(), learnt: learnt() === known }).toEqual({ line, same: true, history, learnt: true });
    return said;
  };

  it("a host given its address without a mask, then told /24", () => {
    ok("add computer X");
    ok("ip X 10.0.0.9");
    expect(config("X").prefixLength).toBeUndefined();
    expect(unchanged("ip X 10.0.0.9/24")).toBe("Assigned 10.0.0.9/24 to eth0.");
    unchanged("cli X ip addr add 10.0.0.9/24 dev eth0");
    expect(config("X").prefixLength).toBeUndefined();
  });

  it("a built-in scenario's host, whose mask is never stated", () => {
    ok("scenario load connect-lan");
    expect(config("PC-A").prefixLength).toBeUndefined();
    unchanged("ip PC-A 192.168.1.10/24");
    unchanged("cli PC-A ip addr add 192.168.1.10/24 dev eth0");
  });

  it("the redo branch survives it", () => {
    ok("scenario load connect-lan");
    ok("move PC-A 100 100");
    ok("undo");
    unchanged("ip PC-A 192.168.1.10/24");
    expect(ok("redo")).toBe("Redone.");
  });

  it("a different mask is a change, one Undo takes it back, and /24 after it is a change too", () => {
    ok("scenario load connect-lan");
    const start = bare(), [undos] = depth();
    ok("ip PC-A 192.168.1.10/16");
    expect([config("PC-A").prefixLength, depth()]).toEqual([16, [undos + 1, 0]]);
    ok("ip PC-A 192.168.1.10/24");
    expect([config("PC-A").prefixLength, depth()]).toEqual([24, [undos + 2, 0]]);
    unchanged("ip PC-A 192.168.1.10/24");
    ok("undo"); ok("undo");
    expect(bare()).toBe(start);
  });

  it("a router interface: by console, and from the router's own shell", () => {
    ok("scenario load static-routes");
    const iface = () => config("R1").interfaces!.find(i => i.peerId === dev("SW-A").id)!;
    expect([iface().ipv4Address, iface().prefixLength]).toEqual(["192.168.1.1", undefined]);
    unchanged("interface R1 SW-A ip 192.168.1.1/24");
    for (const line of ["enable", "configure terminal", "interface Ethernet1"]) ok(`cli R1 ${line}`);
    unchanged("cli R1 ip address 192.168.1.1/24");
    expect(iface().prefixLength).toBeUndefined();
    ok("interface R1 SW-A ip 192.168.1.1/30");
    expect(iface().prefixLength).toBe(30);
  });
});

