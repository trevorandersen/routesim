// Step 4's exit test: the same edit gives the same network, whichever surface
// makes it. The console, a device's own shell and the inspector are three
// front ends to one set of mutators.
//
// Agreement alone proves little: three surfaces that all do NOTHING agree. (The
// first version of this test passed with every edit disabled — review R2. It
// compared against the network as it was before a load, and the load itself had
// changed that.) So each edit, on each surface, is held to three things:
//   1. BEFORE it, the network really is warm: the facts the edit must disturb —
//      who has cached which address for whom, which port a switch learnt a card
//      on — are there. The network is re-warmed after every load, because a
//      load drops what switches had learnt.
//   2. AFTER it, the facts are exactly the ones before, less those the edit
//      invalidates, plus those it authors. Exactly: a fact that should have
//      survived and did not is a failure too.
//   3. Only then: what a save would hold is byte-identical across the surfaces.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { state } from "../src/state";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { prefixOf } from "../src/utils";
import { syncPanel } from "../src/inspector";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";
import { installMiniDom, typeInto, MiniEvent, type MiniElement } from "./mini-dom";

beforeAll(() => registerNoopCallbacks());

let mini: ReturnType<typeof installMiniDom>;
let built = "";
beforeEach(() => {
  resetState();
  mini = installMiniDom();
  const results = runConsoleScript(`
    add computer A at 100 100
    add computer B at 100 300
    add switch S at 300 200
    add router R at 500 200
    add computer C at 700 200
    link A S
    link B S
    link R S
    link R C
    ip A 10.0.0.2/24
    ip B 10.0.0.3/24
    interface R S ip 10.0.0.1/24
    interface R C ip 10.0.1.1/24
    ip C 10.0.1.2/24
    gateway A 10.0.0.1
    gateway B 10.0.0.1
    gateway C 10.0.1.1
  `);
  expect(results.filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
  built = JSON.stringify(buildConfigPayload());
});
afterEach(() => mini.uninstall());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const field = (selector: string): MiniElement => {
  const el = selector.startsWith("#") ? mini.panel.getElementById(selector.slice(1)) : mini.panel.querySelector(selector);
  if (!el) throw new Error(`${selector} not rendered`);
  return el;
};

// ── What is true of the network, as sentences ────────────────────────────────
// Cards are named by who had them BEFORE the edit, so a fact about a card that
// has since been replaced still reads as one (and shows up as left behind).
function cardNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const d of state.devices) {
    if (d.config.macAddress && d.type !== "switch") names.set(d.config.macAddress, `${d.name}'s card`);
    for (const i of d.config.interfaces ?? []) if (i.macAddress) names.set(i.macAddress, `${d.name}'s card to ${state.devices.find(p => p.id === i.peerId)?.name}`);
  }
  return names;
}
function facts(names: Map<string, string>): string[] {
  const out: string[] = [];
  const card = (mac: string) => names.get(mac) ?? mac;
  for (const d of state.devices) {
    const c = d.config;
    if (c.ipv4Address) out.push(`${d.name} is ${c.ipv4Address}/${prefixOf(c)}`);
    if (c.gatewayIpv4Address) out.push(`${d.name} gateway ${c.gatewayIpv4Address}`);
    if (c.dnsServerIp) out.push(`${d.name} nameserver ${c.dnsServerIp}`);
    if (c.macAddress && d.type !== "switch") out.push(`${d.name} uses ${card(c.macAddress)}`);
    for (const e of c.arpTable ?? []) out.push(`${d.name} cached ${e.ipv4Address} = ${card(e.macAddress)}`);
    for (const e of c.macTable ?? []) out.push(`${d.name} learnt ${card(e.macAddress)} on ${e.port}`);
    for (const i of c.interfaces ?? []) {
      const to = state.devices.find(p => p.id === i.peerId)?.name;
      if (i.ipv4Address) out.push(`${d.name} to ${to} is ${i.ipv4Address}/${prefixOf(i)}`);
      for (const e of i.arpTable ?? []) out.push(`${d.name} cached ${e.ipv4Address} = ${card(e.macAddress)}`);
    }
  }
  return out.sort();
}

interface Edit {
  console: string[];
  shell: [device: string, lines: string[]];
  inspector: [device: string, selector: (ids: Record<string, string>) => string, typed: string];
  /** Facts that must hold before the edit and must be gone after it. */
  gone: string[];
  /** Facts the edit authors. */
  added: string[];
}

function holds(edit: Edit): void {
  const surfaces: Record<string, () => void> = {
    console() { for (const line of edit.console) expect(exec(line).ok).toBe(true); },
    shell() {
      for (const line of edit.shell[1]) {
        const typed = exec(`cli ${edit.shell[0]} ${line}`);
        expect({ line, ok: typed.ok, said: typed.ok ? "" : typed.output.join(" ") }).toEqual({ line, ok: true, said: "" });
      }
    },
    inspector() {
      state.selectedId = dev(edit.inspector[0]).id;
      syncPanel();
      const input = field(edit.inspector[1](Object.fromEntries(state.devices.map(d => [d.name, d.id]))));
      typeInto(input, edit.inspector[2]);
      input.dispatchEvent(new MiniEvent("change"));                // commit, as Enter or leaving the field does
    },
  };
  const saves: Record<string, string> = {};
  for (const [surface, make] of Object.entries(surfaces)) {
    applyConfig(normaliseConfig(JSON.parse(built)));
    for (const ping of ["run ping A 10.0.0.3", "run ping A 10.0.1.2", "run ping B 10.0.1.2"]) expect(exec(ping).ok).toBe(true);
    const names = cardNames(), before = facts(names);
    expect({ surface, warm: before.filter(f => / cached | learnt /.test(f)) }).toEqual({ surface, warm: WARM });
    expect({ surface, missing: edit.gone.filter(f => !before.includes(f)) }).toEqual({ surface, missing: [] });
    expect({ surface, alreadyThere: edit.added.filter(f => before.includes(f)) }).toEqual({ surface, alreadyThere: [] });
    make();
    expect({ surface, facts: facts(names) }).toEqual({ surface, facts: [...before.filter(f => !edit.gone.includes(f)), ...edit.added].sort() });
    saves[surface] = JSON.stringify(buildConfigPayload());
  }
  for (const surface of ["shell", "inspector"]) expect(saves[surface] === saves.console ? "same" : diff(saves.console, saves[surface])).toBe("same");
}
// Where two saves first differ — so a failure says what, not just that.
function diff(a: string, b: string): string {
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return `console …${a.slice(Math.max(0, i - 80), i + 60)}… ≠ …${b.slice(Math.max(0, i - 80), i + 60)}…`;
}

// What the three pings teach this network — stated, so "warm" is not taken on trust.
const WARM: string[] = [
  "A cached 10.0.0.1 = R's card to S", "A cached 10.0.0.3 = B's card",
  "B cached 10.0.0.1 = R's card to S", "B cached 10.0.0.2 = A's card",
  "C cached 10.0.1.1 = R's card to C",
  "R cached 10.0.0.2 = A's card", "R cached 10.0.0.3 = B's card", "R cached 10.0.1.2 = C's card",
  "S learnt A's card on Ethernet1", "S learnt B's card on Ethernet2", "S learnt R's card to S on Ethernet3",
];

describe("the same edit, by console, shell and inspector, leaves the same network", () => {
  it("a host's address — neighbours forget the old one; the switch still knows the card", () => holds({
    console: ["ip A 10.0.0.9/24"],
    shell: ["A", ["ip addr add 10.0.0.9/24 dev eth0"]],
    inspector: ["A", () => "#selectedIpv4", "10.0.0.9/24"],
    gone: ["A is 10.0.0.2/24", "B cached 10.0.0.2 = A's card", "R cached 10.0.0.2 = A's card"],
    added: ["A is 10.0.0.9/24"],
  }));

  it("a host's default gateway — nothing anybody learnt is disturbed", () => holds({
    console: ["gateway A 10.0.0.254"],
    shell: ["A", ["ip route add default via 10.0.0.254 dev eth0"]],
    inspector: ["A", () => "#selectedGateway", "10.0.0.254"],
    gone: ["A gateway 10.0.0.1"],
    added: ["A gateway 10.0.0.254"],
  }));

  it("a host's nameserver — likewise", () => holds({
    console: ["nameserver A 10.0.0.53"],
    shell: ["A", ["echo nameserver 10.0.0.53 > /etc/resolv.conf"]],
    inspector: ["A", () => "#selectedDns", "10.0.0.53"],
    gone: [],
    added: ["A nameserver 10.0.0.53"],
  }));

  it("a host's network card — the switch and the neighbours forget the old card, and only it", () => holds({
    console: ["mac A 02:00:00:00:00:aa"],
    shell: ["A", ["ip link set dev eth0 address 02:00:00:00:00:aa"]],
    inspector: ["A", () => "#selectedMac", "02:00:00:00:00:aa"],
    gone: ["A uses A's card", "B cached 10.0.0.2 = A's card", "R cached 10.0.0.2 = A's card", "S learnt A's card on Ethernet1"],
    added: ["A uses 02:00:00:00:00:AA"],
  }));

  it("a router interface's address — the hosts behind it forget their gateway; the far side is untouched", () => holds({
    console: ["interface R S ip 10.0.0.254/24"],
    shell: ["R", ["enable", "configure terminal", "interface Ethernet1", "ip address 10.0.0.254/24", "end"]],
    inspector: ["R", ids => `.router-interface-ip[data-peer-id="${ids.S}"]`, "10.0.0.254/24"],
    gone: ["R to S is 10.0.0.1/24", "A cached 10.0.0.1 = R's card to S", "B cached 10.0.0.1 = R's card to S"],
    added: ["R to S is 10.0.0.254/24"],
  }));
});
