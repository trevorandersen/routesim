// An edit that changes nothing is not an edit: it takes no undo point and the
// redo history survives it (review X4).
//
// A mutator takes its undo point BEFORE it changes anything, so it cannot know
// the change will turn out to be none — `ip A 10.0.0.1/24` on a host that
// already has that address pushed a snapshot identical to the present, and
// pushing empties the redo stack. Rather than teach each of ~126 call sites to
// look first, the two places a typed command enters (the console and a device
// shell) check afterwards: if exactly one undo point was taken and the network
// is still what that point holds, the point is withdrawn and the redo stack
// put back (state.ts: undoMark / retractEmptyUndo).
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, networkSnapshot, undo, redo, pushUndo } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const depth = () => [state.undoStack.length, state.redoStack.length];

describe("an edit that changes nothing leaves the undo history alone (X4)", () => {
  it("the reviewer's sequence: repeating an identical `ip` keeps the redo, and redo restores the move", () => {
    script("add computer A\nip A 10.0.0.1/24\nmove A 330 400");
    exec("undo");
    expect([dev("A").x, dev("A").y]).not.toEqual([330, 400]);
    const before = { snapshot: networkSnapshot(), depth: depth() };
    expect(exec("ip A 10.0.0.1/24").ok).toBe(true);
    expect({ snapshot: networkSnapshot(), depth: depth() }).toEqual(before);
    expect(exec("redo").ok).toBe(true);
    expect([dev("A").x, dev("A").y]).toEqual([330, 400]);
  });

  // One network; each line is typed twice. The first time it is an edit (one
  // undo point). The second time it changes nothing: no undo point, redo kept.
  const REPEATS = [
    "ip A 10.0.0.1/24", "gateway A 10.0.0.254", "nameserver A 10.0.0.53", "mac A 02:00:00:00:00:0a", "ports A 80,443",
    "ssid AP Cafe secretpw", "managed S on", "vlan S add 10", "vlan S add 10 Sales", "port S Ethernet1 vlan 10", "port S Ethernet2 mode trunk",
    "port S Ethernet2 allowed add 10", "port S Ethernet2 native 10", "stp S priority 4096", "stp S off", "mac S 02:00:00:00:00:0b",
    "interface R S ip 10.0.0.254/24", "interface R S ip 10.0.10.1/24 vlan 10", "route R 10.5.0.0/24 10.0.0.2", "role R border",
    "rulelang R nftables", "web SRV on Intranet", "portcount S 12", "power B off", "move A 40 50", "rename B Bee", "shut A S", "linkset A S latency 5",
    "cli A ip addr add 10.0.0.7/24 dev eth0", "cli R enable", "cli R configure terminal", "cli R interface Ethernet1", "cli R ip address 10.0.0.254/24", "cli R ip nat inside", "cli R end",
  ];
  it(`${REPEATS.length} commands typed twice: the second time takes no undo point and keeps the redo`, () => {
    script("add computer A at 100 100\nadd computer B at 100 200\nadd server SRV at 100 300\nadd switch S at 300 200\nadd router R at 500 200\nadd access-point AP at 300 400\nlink A S\nlink B S\nlink SRV S\nlink R S\nlink AP S");
    const grew: string[] = [], lostRedo: string[] = [], changed: string[] = [], refused: string[] = [];
    for (const line of REPEATS) {
      const first = exec(line);
      if (!first.ok) { refused.push(`${line} → ${first.output.join(" ")}`); continue; }
      // Leave something to redo, so losing it shows.
      pushUndo(); dev("SRV").x += 1; undo();
      const before = { snapshot: networkSnapshot(), undo: state.undoStack.length, redo: state.redoStack.length };
      const second = exec(line);
      // (By value: re-setting a value may rebuild an object with its keys in another order.)
      if (!Bun.deepEquals(JSON.parse(networkSnapshot()), JSON.parse(before.snapshot))) { changed.push(line); continue; }   // not idempotent: a real edit
      if (state.undoStack.length !== before.undo) grew.push(`${line}${second.ok ? "" : " (refused)"}`);
      if (state.redoStack.length !== before.redo) lostRedo.push(line);
    }
    expect({ refused, grew, lostRedo }).toEqual({ refused: [], grew: [], lostRedo: [] });
    expect(changed).toEqual([]);                                                      // every one of these is idempotent
  });

  it("a real edit still takes exactly one undo point and clears the redo; undo then restores it", () => {
    script("add computer A\nip A 10.0.0.1/24\nmove A 330 400");
    exec("undo");
    const [undoDepth] = depth();
    expect(exec("ip A 10.0.0.2/24").ok).toBe(true);
    expect(depth()).toEqual([undoDepth + 1, 0]);
    exec("undo");
    expect(dev("A").config.ipv4Address).toBe("10.0.0.1");
  });

  it("a full undo stack is not shortened by an edit that changes nothing", () => {
    script("add computer A\nip A 10.0.0.1/24");
    for (let i = 0; i < 90; i++) exec(`move A ${i} ${i}`);
    expect(state.undoStack.length).toBe(80);
    const stack = [...state.undoStack];
    expect(exec("ip A 10.0.0.1/24").ok).toBe(true);
    expect(state.undoStack).toEqual(stack);                                           // the oldest entry is still there
  });

  it("the same in a device's own shell (reached through `cli`)", () => {
    script("add computer A\ncli A ip addr add 10.0.0.1/24 dev eth0\nmove A 330 400");
    exec("undo");
    const before = depth();
    exec("cli A ip neigh flush all");                                                 // nothing cached: nothing to flush
    exec("cli A ip addr add 10.0.0.1/24 dev eth0");
    expect(depth()).toEqual(before);
  });
});
