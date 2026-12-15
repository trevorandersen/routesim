// How a target becomes an address is ONE rule (resolveTarget, simulation.ts),
// asked by the builders and by the hint code. The builders resolved a device
// name straight to its address when Instant DNS is on; the hint code, handed
// the same name, assumed a real lookup and diagnosed THAT — so a ping by name
// that died at a router with no route was blamed on the pinging host's missing
// nameserver, which it never needed (review D15). The same failure must get
// the same diagnosis whether the target is typed as an address or as a name.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { resolveTarget } from "../src/simulation";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => { resetState(); state.options.instantDns = true; });

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
const cause = (line: string) => (exec(line).output ?? []).filter(l => l.startsWith("Likely cause:")).join(" | ");

// The reviewer's network: A — R, A's gateway is R; B is elsewhere, on a subnet R has no route to.
function noRoute() {
  script(`
    add computer A at 100 100
    add router R at 300 100
    add computer B at 700 100
    add switch S at 500 300
    link A R
    link B S
    interface R A ip 10.0.0.1/24
    ip A 10.0.0.2/24
    gateway A 10.0.0.1
    ip B 10.0.1.2/24
  `);
}

describe("the same failure gets the same diagnosis by address and by name (D15)", () => {
  it("no route at the router: neither form mentions a nameserver", () => {
    noRoute();
    const byAddress = cause("run ping A 10.0.1.2");
    const byName = cause("run ping A B");
    expect(byAddress).not.toBe("");
    expect(byAddress).not.toContain("nameserver");
    expect(byName).toBe(byAddress);
  });

  it("TCP and HTTP by name likewise", () => {
    noRoute();
    expect(cause("run tcp A B 80")).toBe(cause("run tcp A 10.0.1.2 80"));
    expect(cause("run http A B")).toBe(cause("run http A 10.0.1.2"));
    expect(cause("run tcp A B 80")).not.toContain("nameserver");
  });

  it("a VLAN split on one switch: by name as by address", () => {
    script(`
      add computer A at 100 100
      add computer B at 500 100
      add switch S at 300 100
      managed S on
      link A S
      link B S
      ip A 10.0.0.1/24
      ip B 10.0.0.2/24
      port S Ethernet2 vlan 10
    `);
    expect(cause("run ping A 10.0.0.2")).toContain("different VLANs");
    expect(cause("run ping A B")).toBe(cause("run ping A 10.0.0.2"));
  });

  it("a target with no address is named as that, not as a lookup problem", () => {
    noRoute();
    exec("add computer C");
    const result = exec("run ping A C");
    expect(result.ok).toBe(false);
    expect(result.output!.join(" ")).toContain("C: eth0 has no IPv4 address.");
    expect(result.output!.join(" ")).not.toContain("nameserver");
  });
});

describe("when a real lookup is needed, the nameserver hint is still given", () => {
  it("Instant DNS off and no nameserver: the host cannot look the name up", () => {
    noRoute();
    state.options.instantDns = false;
    expect(cause("run ping A B")).toBe("Likely cause: A has no nameserver configured, so it cannot look up B.");
  });

  it("Instant DNS on, but the name is no device's: it needs a lookup, and says so", () => {
    noRoute();
    expect(cause("run ping A intranet")).toBe("Likely cause: A has no nameserver configured, so it cannot look up intranet.");
  });
});

describe("resolveTarget: the one rule", () => {
  it("an address is itself; a device name is its address with Instant DNS; otherwise a lookup, or nothing", () => {
    noRoute();
    const a = dev("A");
    expect(resolveTarget(a, "10.0.1.2")).toEqual({ via: "address", ip: "10.0.1.2" });
    expect(resolveTarget(a, " b ")).toMatchObject({ via: "instant", ip: "10.0.1.2" });
    exec("add computer C");
    expect(resolveTarget(a, "C")).toMatchObject({ via: "unaddressed" });
    expect(resolveTarget(a, "intranet")).toEqual({ via: "none" });
    exec("nameserver A 10.0.0.53");
    expect(resolveTarget(a, "intranet")).toEqual({ via: "dns" });
    state.options.instantDns = false;
    expect(resolveTarget(a, "B")).toEqual({ via: "dns" });
    expect(resolveTarget(a, "10.0.1.2")).toEqual({ via: "address", ip: "10.0.1.2" });
  });
});
