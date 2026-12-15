// Step 3's exit criterion, as a property: WHAT A NETWORK DOES MUST NOT DEPEND ON
// WHAT IT HAPPENED TO LEARN BEFORE THE LAST EDIT. The simulator has no clock, so
// nothing ever ages out: every edit that makes learnt state wrong has to
// invalidate it, and every decision has to hold whatever the tables say. The
// defects of review D08 (a host answering for its old address) and D09 (a
// switch forwarding into a port's new VLAN) were both a warm network behaving
// differently from the same network started cold.
//
// So: build a routed campus, keep it warm with traffic, make random edits, and
// after each one ask the same question twice — once as the network stands
// (warm), once after forgetting everything learnt (cold). The verdict, the set
// of hosts that took a packet addressed to them, and every router's routes must
// be the same.
import { describe, it, expect, beforeAll } from "bun:test";
import { state, undo } from "../src/state";
import { buildRoutingTable } from "../src/routing";
import { routerInterfacesWithNames } from "../src/devices";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { diagnoseState } from "../src/diagnostics";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
type Run = { success: boolean; trace: { frame: { dstMac: string; vlanTag: number | null; payload: { type: string; dstIp?: string } }; toDeviceId: string }[] };

// Two routers joined directly and through a shared LAN; a managed switch with
// two VLANs behind R1; hosts everywhere; RIP and OSPF on both routers.
const HOSTS = ["A1", "A2", "B1", "B2", "C1", "C2"];
const ADDRESS: Record<string, string> = { A1: "10.1.0.11", A2: "10.1.0.12", B1: "10.2.0.11", B2: "10.2.0.12", C1: "10.9.0.11", C2: "10.9.0.12" };
function campus() {
  resetState();
  const routing = (r: string) => ["rip", "ospf"].flatMap(p => [
    `cli ${r} enable`, `cli ${r} configure terminal`, `cli ${r} router ${p}`,
    p === "rip" ? `cli ${r} network 0.0.0.0/0` : `cli ${r} network 0.0.0.0/0 area 0`, `cli ${r} end`]).join("\n");
  const rejected = runConsoleScript(`
    add router R1 at 0 0
    add router R2 at 600 0
    add switch SA at -300 200
    add switch SB at 900 200
    add switch SC at 300 300
    managed SA on
    add computer A1 at -500 100
    add computer A2 at -500 300
    add computer B1 at 1100 100
    add computer B2 at 1100 300
    add computer C1 at 200 500
    add computer C2 at 400 500
    link R1 R2
    link R1 SA
    link R2 SB
    link R1 SC
    link R2 SC
    link A1 SA
    link A2 SA
    link B1 SB
    link B2 SB
    link C1 SC
    link C2 SC
    interface R1 R2 ip 10.0.0.1/24
    interface R2 R1 ip 10.0.0.2/24
    interface R1 SA ip 10.1.0.1/24
    interface R2 SB ip 10.2.0.1/24
    interface R1 SC ip 10.9.0.1/24
    interface R2 SC ip 10.9.0.2/24
    ${HOSTS.map(h => `ip ${h} ${ADDRESS[h]}/24\ngateway ${h} ${ADDRESS[h].replace(/\.\d+$/, h.startsWith("C") && h.endsWith("2") ? ".2" : ".1")}`).join("\n")}
    ${routing("R1")}
    ${routing("R2")}
  `).filter(r => !r.ok);
  expect(rejected).toEqual([]);
}

// Mulberry32: the test's own stream, so a failing seed replays.
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)], int: (n: number) => Math.floor(next() * n) };
}

const CABLES = [["R1", "R2"], ["R1", "SA"], ["R2", "SB"], ["R1", "SC"], ["R2", "SC"], ["A1", "SA"], ["B1", "SB"], ["C1", "SC"]] as const;
function randomEdit(r: ReturnType<typeof rng>): string {
  const host = r.pick(HOSTS), cable = r.pick(CABLES), port = `Ethernet${1 + r.int(3)}`;
  return r.pick([
    () => `shut ${cable[0]} ${cable[1]}`,
    () => `noshut ${cable[0]} ${cable[1]}`,
    () => `port SA ${port} vlan ${r.pick([1, 10, 20])}`,
    () => `port SA ${port} mode ${r.pick(["access", "trunk"])}`,
    () => `managed SA ${r.pick(["on", "off"])}`,
    () => `mac ${host} 02:00:00:00:${(16 + r.int(200)).toString(16).toUpperCase()}:${(16 + r.int(200)).toString(16).toUpperCase()}`,
    () => `power ${r.pick([...HOSTS, "SA", "SB", "SC", "R1", "R2"])} ${r.pick(["off", "on", "on"])}`,
    () => {
      // Renumber a host, possibly into another subnet — but never onto an address
      // in use: with a duplicate address, who answers is a race between two ARP
      // replies, so warm and cold may rightly differ (that lesson has its own tests).
      const ip = ADDRESS[r.pick(HOSTS)].replace(/\.\d+$/, `.${11 + r.int(6)}`);
      const taken = state.devices.some(d => d.config?.ipv4Address === ip || (d.config?.interfaces ?? []).some(i => i.ipv4Address === ip));
      return taken ? `gateway ${host} ${ADDRESS[host].replace(/\.\d+$/, ".1")}` : `ip ${host} ${ip}/24`;
    },
    () => `gateway ${host} ${ADDRESS[host].replace(/\.\d+$/, `.${1 + r.int(2)}`)}`,
    () => `interface R1 SA ip 10.1.0.${r.pick([1, 2, 254])}/24`,
  ])();
}

// Forget everything learnt: every ARP cache and every learnt switch entry.
function forgetEverything() {
  for (const d of state.devices) {
    if (d.config?.arpTable) d.config.arpTable = [];
    for (const i of d.config?.interfaces ?? []) if (i.arpTable) i.arpTable = [];
    if (d.config?.macTable) d.config.macTable = d.config.macTable.filter(e => e.type === "STATIC");
  }
}
const routes = () => state.devices.filter(d => d.type === "router").map(d => `${d.name}: ` + buildRoutingTable(d).filter(e => !e.inactive).map(e => `${e.network} ${e.type} ${e.nextHop || e.interface}`).sort().join(", ")).join("\n");
function ask(from: string, to: string) {
  const result = exec(`run ping ${from} ${to}`);
  const data = result.data as Run | undefined;
  // Who TOOK a packet: a host handed a data frame addressed to its own card and
  // its own IP address. (Not "was handed a frame" — a cold switch floods to
  // bystanders, which is right — and not "sent a reply": a host with its
  // gateway cached replies into a shut cable, where a cold one cannot resolve
  // the gateway at all. Both are faithful, and the verdict is the same.)
  const took = new Set<string>();
  for (const t of data?.trace ?? []) {
    const host = state.devices.find(d => d.id === t.toDeviceId);
    if (!host || host.poweredOff || !HOSTS.includes(host.name) || t.frame.payload.type !== "ipv4") continue;   // a powered-off host takes nothing
    if (t.frame.vlanTag != null) continue;                              // a host's card drops a tagged frame
    if (t.frame.dstMac === host.config.macAddress && t.frame.payload.dstIp === host.config.ipv4Address) took.add(host.name);
  }
  took.delete(from);
  return { verdict: data?.success ?? `refused: ${(result.output ?? [])[0]}`, answered: [...took].sort(), routes: routes() };
}

describe("a warm network behaves as the same network started cold", () => {
  for (let seed = 1; seed <= 40; seed++) {
    it(`seed ${seed}: 30 random edits, each followed by the same ping warm and cold`, () => {
      campus();
      const r = rng(seed);
      const history: string[] = [];
      for (let step = 0; step < 30; step++) {
        // Keep it warm: traffic between random pairs learns ARP and switch entries.
        for (let n = 0; n < 2; n++) exec(`run ping ${r.pick(HOSTS)} ${ADDRESS[r.pick(HOSTS)]}`);
        const edit = randomEdit(r);
        history.push(`${edit}${exec(edit).ok ? "" : "   (refused)"}`);
        const from = r.pick(HOSTS), to = ADDRESS[r.pick(HOSTS)];
        const warm = ask(from, to);
        forgetEverything();
        const cold = ask(from, to);
        if (JSON.stringify(warm) !== JSON.stringify(cold)) {
          throw new Error(`seed ${seed}, after step ${step}: ping ${from} → ${to}\n  warm: ${JSON.stringify(warm.verdict)} taken by [${warm.answered}]\n  cold: ${JSON.stringify(cold.verdict)} taken by [${cold.answered}]\n${warm.routes === cold.routes ? "" : `  routes differ:\n${warm.routes}\n  vs\n${cold.routes}\n`}  edits:\n    ${history.join("\n    ")}`);
        }
      }
      expect(diagnoseState(state)).toEqual([]);
    });
  }
});

// The property above found this one (seed 6, first edit): a router interface
// renumbered from .1 to .254 went on routing for hosts whose gateway was still
// .1, because they had its card cached under the old address — until a cache
// was cleared, when the same network stopped working. An address that moves
// takes the ARP entries naming it at that card along (assignIpv4, devices.ts).
describe("an address that changes takes its ARP entries with it", () => {
  const arp = (name: string, ip: string) => dev(name).config.arpTable?.find(e => e.ipv4Address === ip)?.macAddress ?? null;
  const ping = (from: string, to: string) => (exec(`run ping ${from} ${to}`).data as Run).success;

  it("a renumbered gateway: hosts still pointing at the old address lose it at once, warm as cold", () => {
    campus();
    expect(ping("A1", "10.2.0.11")).toBe(true);
    expect(arp("A1", "10.1.0.1")).not.toBeNull();
    expect(exec("interface R1 SA ip 10.1.0.254/24").ok).toBe(true);
    expect(arp("A1", "10.1.0.1")).toBeNull();
    expect(ping("A1", "10.2.0.11")).toBe(false);                      // its gateway, 10.1.0.1, is nobody now
    exec("gateway A1 10.1.0.254");
    expect(ping("A1", "10.2.0.11")).toBe(true);
  });

  it("a renumbered host: the entry for its old address goes, and the new address is found", () => {
    campus();
    expect(ping("A1", "10.1.0.12")).toBe(true);
    const card = dev("A2").config.macAddress!;
    expect(arp("A1", "10.1.0.12")).toBe(card);
    exec("ip A2 10.1.0.99/24");
    expect(arp("A1", "10.1.0.12")).toBeNull();
    expect(ping("A1", "10.1.0.12")).toBe(false);
    expect(ping("A1", "10.1.0.99")).toBe(true);
  });

  it("the shell's ip addr flush, and the router shell's no ip address, forget it too", () => {
    campus();
    expect(ping("A1", "10.1.0.12")).toBe(true);
    expect(ping("A1", "10.2.0.11")).toBe(true);                       // through the gateway, so it is cached too
    exec("cli A2 ip addr flush dev eth0");
    expect(arp("A1", "10.1.0.12")).toBeNull();
    expect(arp("A1", "10.1.0.1")).not.toBeNull();
    const port = routerInterfacesWithNames(dev("R1")).find(i => i.config.ipv4Address === "10.1.0.1")!.name;
    for (const line of ["enable", "configure terminal", `interface ${port}`, "no ip address", "end"]) exec(`cli R1 ${line}`);
    expect(dev("R1").config.interfaces!.some(i => i.ipv4Address === "10.1.0.1")).toBe(false);
    expect(arp("A1", "10.1.0.1")).toBeNull();
  });

  it("an entry naming the same address at ANOTHER card is someone else's and stays", () => {
    campus();
    expect(ping("A1", "10.1.0.12")).toBe(true);
    dev("A1").config.arpTable!.push({ ipv4Address: "10.1.0.77", macAddress: "02:00:00:00:77:77" });
    dev("A2").config.ipv4Address = "10.1.0.77";                        // A2 is now a second holder of .77, by another card
    exec("ip A2 10.1.0.12/24");
    expect(arp("A1", "10.1.0.77")).toBe("02:00:00:00:77:77");
  });

  it("setting the same address again forgets nothing; undo restores the address and the entries", () => {
    campus();
    expect(ping("A1", "10.1.0.12")).toBe(true);
    const card = dev("A2").config.macAddress!;
    exec("ip A2 10.1.0.12/24");
    expect(arp("A1", "10.1.0.12")).toBe(card);
    exec("ip A2 10.1.0.99/24");
    undo();
    expect(dev("A2").config.ipv4Address).toBe("10.1.0.12");
    expect(arp("A1", "10.1.0.12")).toBe(card);
  });

  it("a new DHCP lease: the neighbours forget the address the client had", () => {
    resetState();
    expect(runConsoleScript(`
      add computer P at 100 100
      add computer Q at 100 300
      add server D at 500 100
      add switch S at 300 100
      link P S
      link Q S
      link D S
      ip D 10.0.0.9/24
      ip P 10.0.0.7/24
      ip Q 10.0.0.8/24
      cli D echo dhcp-range=10.0.0.50,10.0.0.60 >> /etc/dnsmasq.conf
    `).filter(r => !r.ok)).toEqual([]);
    expect(ping("Q", "10.0.0.7")).toBe(true);
    expect(arp("Q", "10.0.0.7")).toBe(dev("P").config.macAddress!);
    expect(exec("run dhcp P").ok).toBe(true);
    expect(dev("P").config.ipv4Address).toBe("10.0.0.50");
    expect(arp("Q", "10.0.0.7")).toBeNull();
    expect(ping("Q", "10.0.0.50")).toBe(true);
  });
});
