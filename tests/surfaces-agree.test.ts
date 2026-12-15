// Step 4's exit test: the same edit gives the same network, whichever surface
// makes it. The console, a device's own shell and the inspector are three
// front ends to one set of mutators — so starting from the same WARM network
// (ARP caches and MAC tables filled by a ping), making the same edit through
// each must leave byte-identical saved configuration: the value itself, and
// everything the edit invalidates (what neighbours had learnt about the old
// address or the old card). A surface with its own copy of an edit shows here.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { state } from "../src/state";
import { buildConfigPayload, applyConfig } from "../src/config";
import { normaliseConfig } from "../src/normalise";
import { syncPanel } from "../src/inspector";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";
import { installMiniDom, typeInto, MiniEvent, type MiniElement } from "./mini-dom";

beforeAll(() => registerNoopCallbacks());

let mini: ReturnType<typeof installMiniDom>;
let warm = "";
beforeEach(() => {
  resetState();
  mini = installMiniDom();
  const built = runConsoleScript(`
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
    run ping A 10.0.0.3
    run ping A 10.0.1.2
    run ping B 10.0.1.2
  `);
  expect(built.filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
  warm = JSON.stringify(buildConfigPayload());
  expect(warm).toContain('"arpTable":[{');                       // it really is warm
});
afterEach(() => mini.uninstall());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const field = (selector: string): MiniElement => {
  const el = selector.startsWith("#") ? mini.panel.getElementById(selector.slice(1)) : mini.panel.querySelector(selector);
  if (!el) throw new Error(`${selector} not rendered`);
  return el;
};

// One edit, three ways. Each starts from the same warm network and returns what a save would hold.
function each(edit: { console: string[]; shell: [string, string[]]; inspector: [string, (ids: Record<string, string>) => string, string] }): Record<string, string> {
  const after = (make: () => void) => {
    applyConfig(normaliseConfig(JSON.parse(warm)));
    make();
    return JSON.stringify(buildConfigPayload());
  };
  const ids = () => Object.fromEntries(state.devices.map(d => [d.name, d.id]));
  return {
    console: after(() => { for (const line of edit.console) expect(exec(line).ok).toBe(true); }),
    shell: after(() => {
      for (const line of edit.shell[1]) {
        const typed = exec(`cli ${edit.shell[0]} ${line}`);
        expect({ line, ok: typed.ok, said: typed.ok ? "" : typed.output.join(" ") }).toEqual({ line, ok: true, said: "" });
      }
    }),
    inspector: after(() => {
      state.selectedId = dev(edit.inspector[0]).id;
      syncPanel();
      const input = field(edit.inspector[1](ids()));
      typeInto(input, edit.inspector[2]);
      input.dispatchEvent(new MiniEvent("change"));                // commit, as Enter or leaving the field does
    }),
  };
}

function agree(result: Record<string, string>): void {
  expect(result.console).not.toBe(warm);                          // the edit did something…
  expect(result.shell === result.console ? "same" : diff(result.console, result.shell)).toBe("same");
  expect(result.inspector === result.console ? "same" : diff(result.console, result.inspector)).toBe("same");
}
// Where two saves first differ — so a failure says what, not just that.
function diff(a: string, b: string): string {
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return `console …${a.slice(Math.max(0, i - 80), i + 60)}… ≠ …${b.slice(Math.max(0, i - 80), i + 60)}…`;
}

describe("the same edit, by console, shell and inspector, leaves the same network", () => {
  it("a host's address", () => {
    agree(each({
      console: ["ip A 10.0.0.9/24"],
      shell: ["A", ["ip addr add 10.0.0.9/24 dev eth0"]],
      inspector: ["A", () => "#selectedIpv4", "10.0.0.9/24"],
    }));
  });

  it("a host's default gateway", () => {
    agree(each({
      console: ["gateway A 10.0.0.254"],
      shell: ["A", ["ip route add default via 10.0.0.254 dev eth0"]],
      inspector: ["A", () => "#selectedGateway", "10.0.0.254"],
    }));
  });

  it("a host's nameserver", () => {
    agree(each({
      console: ["nameserver A 10.0.0.53"],
      shell: ["A", ["echo nameserver 10.0.0.53 > /etc/resolv.conf"]],
      inspector: ["A", () => "#selectedDns", "10.0.0.53"],
    }));
  });

  it("a host's network card (MAC) — and what the switch and the neighbours had learnt of the old one", () => {
    agree(each({
      console: ["mac A 02:00:00:00:00:aa"],
      shell: ["A", ["ip link set dev eth0 address 02:00:00:00:00:aa"]],
      inspector: ["A", () => "#selectedMac", "02:00:00:00:00:aa"],
    }));
  });

  it("a router interface's address — and the hosts that had the old one cached as their gateway", () => {
    agree(each({
      console: ["interface R S ip 10.0.0.254/24"],
      shell: ["R", ["enable", "configure terminal", "interface Ethernet1", "ip address 10.0.0.254/24", "end"]],
      inspector: ["R", ids => `.router-interface-ip[data-peer-id="${ids.S}"]`, "10.0.0.254/24"],
    }));
  });
});
