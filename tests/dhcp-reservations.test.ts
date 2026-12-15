// A DHCP server must not lease an address that is already somebody's. "Already
// somebody's" used to be worked out twice, differently, and incompletely: the
// dnsmasq server looked at devices' own addresses and forgot the gateway it
// hands out; a router looked at its own interfaces and devices' own addresses
// and forgot other routers' interfaces (review D07). Both now ask one function
// (reservedAddresses in handlers/dhcp.ts) for every address in use on the
// network the server is on — and only on that network, so two unconnected
// networks can use the same range.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { allocateDhcpIp, allocateServerDhcpIp } from "../src/handlers/dhcp";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok)).toEqual([]);
type Lease = { assignedIp?: string | null; assignedGateway?: string | null };
const dhcp = (client: string): Lease => { const d = exec(`run dhcp ${client}`).data as Lease | undefined; return { assignedIp: d?.assignedIp ?? null, assignedGateway: d?.assignedGateway ?? null }; };
const addresses = () => state.devices.flatMap(d => [d.config?.ipv4Address, ...(d.config?.interfaces ?? []).map(i => i.ipv4Address)]).filter(Boolean) as string[];
const duplicates = () => addresses().filter((ip, n, all) => all.indexOf(ip) !== n);

// A dnsmasq server D on 10.0.0.9 leasing 10.0.0.1 – 10.0.0.<last>, client C on the same switch.
function served(last = 25, routerOption: string | null = "10.0.0.1") {
  script(`
    add computer C at 100 100
    add server D at 500 100
    add switch S at 300 100
    link C S
    link D S
    ip D 10.0.0.9/24
    cli D echo dhcp-range=10.0.0.1,10.0.0.${last} >> /etc/dnsmasq.conf
    ${routerOption ? `cli D echo dhcp-option=option:router,${routerOption} >> /etc/dnsmasq.conf` : ""}
  `);
}

describe("a dnsmasq server does not lease what is in use (D07)", () => {
  it("the gateway it hands out is not also handed out as an address", () => {
    served();
    expect(dhcp("C")).toEqual({ assignedIp: "10.0.0.2", assignedGateway: "10.0.0.1" });
  });

  it("a router interface on the segment is in use, though it is not a device's own address", () => {
    served(25, null);
    script("add router R at 300 300\nlink R S\ninterface R S ip 10.0.0.1/24");
    expect(allocateServerDhcpIp(dev("D"), dev("C").config.macAddress)).toBe("10.0.0.2");
  });

  it("a static host is in use — also when a collapsed LAN or a workstation group hides it", () => {
    served();
    script("add computer X at 100 300\nlink X S\nip X 10.0.0.2/24\nadd computer Y at 100 400\nlink Y S\nip Y 10.0.0.3/24\ngroup Hidden Y");
    expect(allocateServerDhcpIp(dev("D"), dev("C").config.macAddress)).toBe("10.0.0.4");
    exec("collapse S");
    expect(allocateServerDhcpIp(dev("D"), dev("C").config.macAddress)).toBe("10.0.0.4");
  });

  it("the same range on a network no cable joins to this one is not in use here", () => {
    served();
    script("add computer Far at 100 600\nadd switch S9 at 300 600\nlink Far S9\nip Far 10.0.0.2/24");
    expect(dhcp("C").assignedIp).toBe("10.0.0.2");
    expect(duplicates()).toEqual(["10.0.0.2"]);                 // Far's, on its own network: not a collision
  });

  it("a client that asks again keeps its address", () => {
    served();
    expect(dhcp("C").assignedIp).toBe("10.0.0.2");
    expect(dhcp("C").assignedIp).toBe("10.0.0.2");
    expect(dev("D").config.dhcpLeases!.length).toBe(1);
  });

  it("but not once that address has become somebody else's: a static host, or the gateway", () => {
    served();
    expect(dhcp("C").assignedIp).toBe("10.0.0.2");
    script("add computer X at 100 300\nlink X S\nip X 10.0.0.2/24");
    expect(dhcp("C").assignedIp).toBe("10.0.0.3");
    exec("cli D echo dhcp-option=option:router,10.0.0.3 >> /etc/dnsmasq.conf");
    expect(dhcp("C")).toEqual({ assignedIp: "10.0.0.1", assignedGateway: "10.0.0.3" });   // .1 is free now; .2 is X's, .3 the gateway
  });

  it("a pool with nothing free leases nothing", () => {
    served(2);
    script("add computer X at 100 300\nlink X S\nip X 10.0.0.2/24");
    expect(allocateServerDhcpIp(dev("D"), dev("C").config.macAddress)).toBeNull();
    expect(dhcp("C")).toEqual({ assignedIp: null, assignedGateway: null });   // no offer: the client hears nothing
    expect(dev("C").config.ipv4Address ?? "").toBe("");
    expect(dev("D").config.dhcpLeases ?? []).toEqual([]);
  });
});

describe("a router does not lease what is in use (D07)", () => {
  // C, R1 and R2 on one switch, cabled in that order. R1 is .1; R2 sits on .100 —
  // the first address of R1's pool.
  const two = () => script(`
    add computer C at 100 100
    add switch S at 300 100
    add router R1 at 500 0
    add router R2 at 500 200
    link C S
    link R1 S
    link R2 S
    interface R1 S ip 10.0.0.1/24
    interface R2 S ip 10.0.0.100/24
  `);
  const offer = (router: string) => allocateDhcpIp(dev(router).config.interfaces!.find(i => i.peerId === dev("S").id)!, dev(router), dev("C").config.macAddress);

  it("another router's interface on the segment is not offered", () => {
    two();
    expect([offer("R1"), offer("R2")]).toEqual(["10.0.0.101", "10.0.0.101"]);
  });

  it("the client's lease collides with nothing", () => {
    two();
    const lease = dhcp("C");
    expect(lease.assignedIp).toBe("10.0.0.101");
    expect(duplicates()).toEqual([]);
  });

  it("the router's own interfaces, a static host and another client's lease are skipped; the asking client's own are not", () => {
    two();
    script("add computer X at 100 300\nlink X S\nip X 10.0.0.101/24\nadd computer C2 at 100 400\nlink C2 S");
    expect(dhcp("C").assignedIp).toBe("10.0.0.102");
    expect(dhcp("C2").assignedIp).toBe("10.0.0.103");
    expect(dhcp("C").assignedIp).toBe("10.0.0.102");            // renewal: its own binding is not "taken"
    expect(duplicates()).toEqual([]);
  });

  it("a network on the router's other side does not use up this one's pool", () => {
    two();
    script("add switch T at 700 0\nadd computer Z at 900 0\nlink R1 T\nlink Z T\ninterface R1 T ip 10.0.1.1/24\nip Z 10.0.0.101/24");
    expect(offer("R1")).toBe("10.0.0.101");                     // Z is beyond R1, on another segment
  });
});
