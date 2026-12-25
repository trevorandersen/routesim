/**
 * Host (PC) terminal — a Linux-ish shell: ip addr/route, arp, ping, traceroute,
 * dhcp. Display/mutator helpers are shared with the inspector GUI.
 */
import type { Device, MutationResult } from "../types";
import { state, sync, pushUndo } from "../state";
import { isValidIpv4, isValidMac, normaliseMacAddress, parseIpv4Token, prefixOf, setPrefix } from "../utils";
import { normaliseArpTable, ensureConfig } from "../normalise";
import { buildPingEvents, buildDhcpEvents, buildResolveEvents, buildHttpEvents, parseHttpTarget, findPingTarget, hostnameToIp } from "../simulation";
import { startSimulation, runTraceroute, animatedRunBlockReason, STORM_DIAGNOSIS } from "../engine";
import { applyHostname, setMacAddress, assignIpv4 } from "../devices";
import { isHost } from "../device-registry";
import { terminalLine } from "./core";
import { readNc, runJobCommand } from "./nc";
import { socketsText } from "../sockets";
import { refusalHint, hintLine } from "../hints";
import type { FailedFlow } from "../hints";

export function showHostIp(device: Device): string {
  const ipv4 = device.config?.ipv4Address || "unassigned";
  const mac = device.config?.macAddress || "unassigned";
  const inetLine = device.config?.ipv4Address ? `    inet ${ipv4}/${prefixOf(device.config)} scope global eth0` : "    inet unassigned";
  return [
    "1: eth0: <BROADCAST,MULTICAST,UP> mtu 1500",
    `    link/ether ${mac} brd ff:ff:ff:ff:ff:ff`,
    inetLine
  ].join("\n");
}

export function showHostRoute(device: Device): string {
  const gateway = device.config?.gatewayIpv4Address;
  const hasAddress = !!device.config?.ipv4Address;
  // A configured gateway is only an installed route while eth0 has an address:
  // flushing the address drops its connected route, so Linux also drops the
  // default (its next hop is no longer reachable).
  return gateway && hasAddress ? `default via ${gateway} dev eth0` : "No default route configured.";
}

export function showHostArp(device: Device): string {
  const entries = normaliseArpTable(device.config?.arpTable || []);
  if (!entries.length) return "Address                  HWtype  HWaddress           Flags Mask            Iface";
  return [
    "Address                  HWtype  HWaddress           Flags Mask            Iface",
    ...entries.map((entry) => `${entry.ipv4Address.padEnd(24)}ether   ${entry.macAddress.padEnd(19)}C                     eth0`)
  ].join("\n");
}

export function setHostIp(device: Device, address: string): string {
  const parsed = parseIpv4Token(address);
  if (!parsed) return `Invalid IPv4 address: ${address}`;
  pushUndo();
  ensureConfig(device);
  assignIpv4(device.config, parsed.address);   // neighbours forget the address it had (devices.ts)
  device.config.ipSource = "static"; // hand-configured via the CLI
  setPrefix(device.config, parsed.prefixLength);   // one already in effect is left as it is (utils.ts)
  sync().syncPanel();
  sync().render();
  return `Assigned ${parsed.address}/${prefixOf(device.config)} to eth0.`;
}

export function flushHostIp(device: Device): string {
  if (!device.config?.ipv4Address) return "No IPv4 address configured on eth0.";
  pushUndo();
  ensureConfig(device);
  assignIpv4(device.config, "");
  delete device.config.ipSource; // unassigned again
  device.config.arpTable = [];
  sync().syncPanel();
  sync().render();
  return "Flushed IPv4 address and ARP table from eth0.";
}

// `ip neigh flush all` — drop every cached neighbour, so the next frame to each
// address ARPs afresh. The remedy for a stale entry: the simulator never ages
// ARP out, so a cache naming a MAC that changed would otherwise stick.
export function flushHostArp(device: Device): string {
  const count = device.config?.arpTable?.length ?? 0;
  if (!count) return "ARP cache is already empty.";
  pushUndo();
  device.config.arpTable = [];
  sync().syncPanel();
  return `Flushed ${count} ARP ${count === 1 ? "entry" : "entries"} from eth0.`;
}

// The TCP ports a host listens on — shared by the `ports` console command and
// the inspector's Listening ports field (which re-implemented it). `null` = no
// list (accept on any port); `[]` = listen on nothing (every SYN is refused);
// otherwise the given ports, each 1–65535.
export function setListeningPorts(device: Device, ports: number[] | null): MutationResult {
  if (!isHost(device.type)) return { ok: false, error: `${device.name} is not a host (only hosts listen on ports).`, warnings: [] };
  if (ports && !ports.every(p => Number.isInteger(p) && p >= 1 && p <= 65535)) {
    return { ok: false, error: "ports: each port must be an integer 1–65535.", warnings: [] };
  }
  pushUndo();   // AFTER validation — a rejected port list must not push undo / wipe redo
  ensureConfig(device);
  if (ports === null) {
    delete device.config.openPorts;
    sync().syncPanel();
    return { ok: true, message: `${device.name}: listening ports cleared (accepts on any port).`, warnings: [] };
  }
  device.config.openPorts = [...new Set(ports)];
  sync().syncPanel();
  return {
    ok: true, warnings: [],
    message: ports.length ? `${device.name} listening on ${device.config.openPorts.join(", ")}.` : `${device.name}: no listening ports (refuses every connection).`,
  };
}

export function setHostGateway(device: Device, address: string): string {
  const parsed = parseIpv4Token(address);
  if (!parsed) return `Invalid IPv4 address: ${address}`;
  pushUndo();
  ensureConfig(device);
  device.config.gatewayIpv4Address = parsed.address;
  sync().syncPanel();
  sync().render();
  return `Default gateway set to ${parsed.address}.`;
}

export function clearHostGateway(device: Device): string {
  if (!device.config?.gatewayIpv4Address) return "No default route configured.";
  pushUndo();
  ensureConfig(device);
  device.config.gatewayIpv4Address = "";
  sync().syncPanel();
  sync().render();
  return "Default route removed.";
}

export function setHostMac(device: Device, mac: string): string {
  const normalised = normaliseMacAddress(mac);
  if (!isValidMac(normalised)) return `Invalid MAC address: ${mac}`;
  pushUndo();
  setMacAddress(device, normalised);   // and what the network had learnt about the old one goes (review D08)
  sync().syncPanel();
  sync().render();
  return `eth0 link-layer address set to ${normalised}.`;
}

export function clearHostDns(device: Device): string {
  if (!device.config?.dnsServerIp) return "/etc/resolv.conf is already empty.";
  pushUndo();
  ensureConfig(device);
  delete device.config.dnsServerIp;
  sync().syncPanel();
  return "Cleared /etc/resolv.conf.";
}

// The resolver address (/etc/resolv.conf). Shared with the inspector GUI and
// the console `nameserver` command.
export function setHostDns(device: Device, address: string): string {
  const parsed = parseIpv4Token(address);
  if (!parsed) return `Invalid IPv4 address: ${address}`;
  // Re-stating the nameserver it already has changes nothing: no undo point.
  if (device.config?.dnsServerIp === parsed.address) return `nameserver ${parsed.address} > /etc/resolv.conf`;
  pushUndo();
  ensureConfig(device);
  device.config.dnsServerIp = parsed.address;
  sync().syncPanel();
  return `nameserver ${parsed.address} > /etc/resolv.conf`;
}

export function showResolvConf(device: Device): string {
  const ns = device.config?.dnsServerIp;
  return ns ? `nameserver ${ns}` : "# /etc/resolv.conf is empty (no nameserver configured)";
}

// A command that animates a run can't start while another one owns the
// simulator (engine beginRun) — say why, before building any frames (building
// reseeds the run PRNG under the in-flight run). Only the shell that started the
// run is read-only (terminal/core terminalBusy), so this is what refuses a run
// typed in any other device's shell, the console `cli` verb, or an injected command.
// A flow its builder refused to start: the refusal, then — where the refusal
// reports a symptom rather than the cause — what is most likely wrong.
function refuseFlow(host: Device, refusal: string, target: string, kind: FailedFlow["kind"], port: number | null = null): void {
  terminalLine("error", refusal);
  const cause = refusalHint(host, target, kind, port, refusal);
  if (cause) terminalLine("hint", hintLine(cause));
}

function refuseIfRunning(): boolean {
  const reason = animatedRunBlockReason();
  if (reason) terminalLine("error", reason);
  return reason != null;
}

export function runHostTerminalCommand(host: Device, command: string): void {
  const lower = command.toLowerCase();
  if (lower === "clear") {
    state.terminal.lines = [];
    return;
  }
  if (lower === "help") {
    terminalLine("muted", hostHelpLines().join("\n"));
    return;
  }
  if (lower === "ip" || lower === "ip addr" || lower === "ip address" || lower === "ip addr show" || lower === "ip address show" || lower === "ip addr show dev eth0" || lower === "ip address show dev eth0" || lower === "ip a") {
    terminalLine("", showHostIp(host));
    return;
  }

  if (lower === "ip route" || lower === "ip route show" || lower === "ip route show default" || lower === "ip r" || lower === "route" || lower === "route -n") {
    terminalLine("", showHostRoute(host));
    return;
  }

  if (lower === "arp" || lower === "arp -a" || lower === "arp -n" || lower === "ip neigh" || lower === "ip neigh show" || lower === "ip neighbour" || lower === "ip neighbour show") {
    terminalLine("", showHostArp(host));
    return;
  }

  const sockets = lower.match(/^(?:ss|netstat)(?:\s+-([a-z]+))?$/);
  if (sockets) {
    terminalLine("", socketsText(host, sockets[1]));
    return;
  }

  if (lower === "cat /etc/resolv.conf") {
    terminalLine("", showResolvConf(host));
    return;
  }

  // IP forwarding (net.ipv4.ip_forward) — a Linux kernel knob. With it on, the
  // host relays a frame unicast to its MAC but bound for another IP (an
  // arpspoof victim whose cache we poisoned), forwarding it to the true next
  // hop from its own unpoisoned ARP cache instead of dropping it — so a MITM
  // can read traffic without breaking it. Off by default, as on Linux.
  const fwWrite = command.match(/^sysctl\s+-w\s+net\.ipv4\.ip_forward\s*=\s*([01])$/i)
    || command.match(/^echo\s+([01])\s*>\s*\/proc\/sys\/net\/ipv4\/ip_forward$/i);
  if (fwWrite) {
    const on = fwWrite[1] === "1";
    pushUndo();
    ensureConfig(host);
    if (on) (host.config).ipForward = true; else delete (host.config).ipForward;
    sync().syncPanel();
    terminalLine("", `net.ipv4.ip_forward = ${on ? 1 : 0}`);
    return;
  }
  if (lower === "sysctl net.ipv4.ip_forward" || lower === "sysctl -n net.ipv4.ip_forward") {
    const on = !!(host.config)?.ipForward;
    terminalLine("", lower.includes("-n") ? `${on ? 1 : 0}` : `net.ipv4.ip_forward = ${on ? 1 : 0}`);
    return;
  }
  if (lower === "cat /proc/sys/net/ipv4/ip_forward") {
    terminalLine("", (host.config)?.ipForward ? "1" : "0");
    return;
  }

  const nsSetMatch = command.match(/^echo\s+['"]?nameserver\s+(\S+?)['"]?\s*>{1,2}\s*\/etc\/resolv\.conf$/i)
    || command.match(/^set\s+nameserver\s+(\S+)$/i);
  if (nsSetMatch) {
    const result = setHostDns(host, nsSetMatch[1]);
    terminalLine(result.startsWith("Invalid") ? "error" : "", result);
    return;
  }

  // Hostname — the box's own name, which is its canvas label, its prompt, and
  // the name it resolves as. `hostname`/`cat /etc/hostname` read it; `hostname
  // <name>`, `hostnamectl set-hostname <name>`, and `echo <name> > /etc/hostname`
  // set it (silently, like the real tools — the prompt then shows the new name).
  if (lower === "hostname" || lower === "cat /etc/hostname") {
    terminalLine("", host.name);
    return;
  }
  if (lower === "hostnamectl" || lower === "hostnamectl status") {
    const icon = host.type === "laptop" ? "computer-laptop" : host.type === "server" ? "server" : "computer";
    terminalLine("", [` Static hostname: ${host.name}`, `       Icon name: ${icon}`, `Operating System: Linux (RouteSim)`].join("\n"));
    return;
  }
  const hostnameSet = command.match(/^hostname\s+(\S+)$/i)
    || command.match(/^hostnamectl\s+set-hostname\s+(\S+)$/i)
    || command.match(/^echo\s+['"]?(\S+?)['"]?\s*>{1,2}\s*\/etc\/hostname$/i);
  if (hostnameSet) {
    const error = applyHostname(host, hostnameSet[1]);
    if (error) terminalLine("error", error);
    return;
  }

  const lookupMatch = command.match(/^(?:nslookup|host|dig)\s+(\S+)$/i);
  if (lookupMatch) {
    if (refuseIfRunning()) return;
    const result = buildResolveEvents(host, lookupMatch[1], null, null);
    if (typeof result === "string") {
      refuseFlow(host, result, lookupMatch[1], "dns");
    } else {
      startSimulation(result, host.id, lookupMatch[1], "dns");
    }
    return;
  }

  if (/^ip\s+(?:neigh|neighbour|neighbor)\s+flush\s+(?:all|dev\s+eth0)$/i.test(command)) {
    terminalLine("", flushHostArp(host));
    return;
  }

  const ipFlushMatch = command.match(/^ip\s+(?:addr|address)\s+flush\s+dev\s+eth0$/i);
  if (ipFlushMatch) {
    terminalLine("", flushHostIp(host));
    return;
  }

  const ipSetMatch = command.match(/^ip\s+(?:addr|address)\s+add\s+(\S+)\s+dev\s+eth0$/i) || command.match(/^ip\s+(?:addr|address)\s+(?:set|add)\s+(\S+)$/i) || command.match(/^set\s+ip\s+(\S+)$/i);
  if (ipSetMatch) {
    const result = setHostIp(host, ipSetMatch[1]);
    terminalLine(result.startsWith("Invalid") ? "error" : "", result);
    return;
  }

  const gatewayMatch = command.match(/^ip\s+route\s+(?:add|replace|change|set)\s+default\s+via\s+(\S+)(?:\s+dev\s+eth0)?$/i) || command.match(/^set\s+gateway\s+(\S+)$/i);
  if (gatewayMatch) {
    const result = setHostGateway(host, gatewayMatch[1]);
    terminalLine(result.startsWith("Invalid") ? "error" : "", result);
    return;
  }

  if (command.match(/^ip\s+route\s+(?:del|delete)\s+default(?:\s+dev\s+eth0)?$/i)) {
    terminalLine("", clearHostGateway(host));
    return;
  }

  const macSetMatch = command.match(/^ip\s+link\s+set\s+(?:dev\s+)?eth0\s+address\s+(\S+)$/i) || command.match(/^set\s+mac\s+(\S+)$/i);
  if (macSetMatch) {
    const result = setHostMac(host, macSetMatch[1]);
    terminalLine(result.startsWith("Invalid") ? "error" : "", result);
    return;
  }

  if (command.match(/^(?:rm\s+\/etc\/resolv\.conf|:\s*>\s*\/etc\/resolv\.conf|echo\s+-n\s*>\s*\/etc\/resolv\.conf)$/i)) {
    terminalLine("", clearHostDns(host));
    return;
  }

  if (lower === "dhcp" || lower === "dhclient") {
    if (refuseIfRunning()) return;
    const result = buildDhcpEvents(host);
    if (typeof result === "string") {
      refuseFlow(host, result, "", "dhcp");
    } else {
      startSimulation(result, host.id, "", "dhcp");
    }
    return;
  }

  if (runJobCommand(host, command)) return;

  // nc …, or echo <text> | nc … (nc.ts)
  const ncMatch = command.match(/^(?:echo\s+(?:-n\s+)?(?:"([^"]*)"|'([^']*)'|(.*?))\s*(\|)\s*)?nc(?:\s+(.*))?$/i);
  if (ncMatch) {
    const [, double, single, bare, pipe, args] = ncMatch;
    const flow = readNc(host, args ?? "", command, pipe ? double ?? single ?? bare : null);
    if (typeof flow === "string") terminalLine("error", flow);
    if (flow == null || typeof flow === "string" || refuseIfRunning()) return;
    const { setup, target, port, mode, udp } = flow();
    if (typeof setup === "string") refuseFlow(host, setup, target, udp ? "udp" : "tcp", port);
    else startSimulation(setup, host.id, resolvePingTargetIp(target), mode, port);
    return;
  }

  // curl / wget [flags] <url> [flags] — an HTTP GET over the TCP handshake.
  const httpMatch = command.match(/^(curl|wget)(?:\s+(.+))?$/i);
  if (httpMatch) {
    const tool = httpMatch[1].toLowerCase();
    // The first non-flag token is the URL (flags may sit before or after it).
    const url = (httpMatch[2] || "").trim().split(/\s+/).find(t => t && !t.startsWith("-")) || "";
    if (!url) { terminalLine("error", `${tool}: no URL specified`); return; }
    const { host: target, port, path } = parseHttpTarget(url);
    if (!target) { terminalLine("error", `${tool}: no URL specified`); return; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      terminalLine("error", `${tool}: (3) URL rejected: Port number was not a decimal number between 0 and 65535`);
      return;
    }
    if (refuseIfRunning()) return;
    const result = buildHttpEvents(host, target, port, path);
    if (typeof result === "string") {
      refuseFlow(host, result, target, "http", port);
    } else {
      startSimulation(result, host.id, resolvePingTargetIp(target), "http", port);
    }
    return;
  }

  const traceMatch = command.match(/^(?:traceroute|tracert)\s+(.+)$/i);
  if (traceMatch) {
    const result = runTraceroute(host, traceMatch[1].trim());
    if (typeof result === "string") {
      refuseFlow(host, result, traceMatch[1].trim(), "ping");
    } else {
      const lines = [`traceroute to ${result.targetIp}, 30 hops max`];
      for (const hop of result.hops) {
        lines.push(` ${String(hop.ttl).padStart(2)}  ${hop.ip || "* (no response)"}`);
      }
      if (result.storm) lines.push(STORM_DIAGNOSIS);
      else if (!result.reached) lines.push("(destination not reached within 30 hops)", ...(result.diagnosis ?? []));
      terminalLine(result.storm ? "error" : "", lines.join("\n"));
      if (result.hint) terminalLine("hint", hintLine(result.hint));
    }
    return;
  }

  const pingMatch = command.match(/^ping(?:\s+-c\s+\d+)?\s+(.+)$/i);
  if (pingMatch) {
    if (refuseIfRunning()) return;
    const targetText = pingMatch[1].trim();
    const result = buildPingEvents(host, targetText);
    if (typeof result === "string") {
      // Validation error or instant result (self-ping)
      if (result.startsWith("ping:")) refuseFlow(host, result, targetText, "ping");
      else terminalLine("", result);
    } else {
      const targetIp = resolvePingTargetIp(targetText);
      startSimulation(result, host.id, targetIp);
    }
    return;
  }

  terminalLine("error", `${command}: command not found`);
}

// Shared host command list — the server terminal appends its dnsmasq commands.
export function hostHelpLines(): string[] {
  return [
    "Commands:",
    "  ip addr show",
    "  ip addr add <ipv4>/24 dev eth0",
    "  ip addr flush dev eth0",
    "  ip route show",
    "  ip route add default via <ipv4> dev eth0",
    "  ip route del default",
    "  ip link set dev eth0 address <mac>",
    "  hostname [name]               (show / set the hostname)",
    "  hostnamectl set-hostname <name>",
    "  cat /etc/hostname",
    "  arp -n",
    "  ip neigh flush all            (clear the ARP cache)",
    "  cat /etc/resolv.conf",
    "  echo nameserver <ipv4> > /etc/resolv.conf",
    "  rm /etc/resolv.conf",
    "  ping <name|ipv4>",
    "  traceroute <name|ipv4>",
    "  nslookup <name>               (DNS lookup)",
    "  nc -z <name|ipv4> <port>      (TCP connection test)",
    "  nc [-u] <name|ipv4> <port>    (type to a host over TCP, or UDP; Ctrl+D: nothing more to send, Ctrl+C: end)",
    "  echo <text> | nc <name|ipv4> <port>  (send text over TCP; port 7 echoes it)",
    "  echo <text> | nc -u <name|ipv4> <port>  (send text as one UDP datagram)",
    "  nc -l [-u] [-k] <port> [&]    (open a TCP port, or with -u a UDP one, and show what arrives; Ctrl+C closes it)",
    "  jobs                          (the listeners started with &)",
    "  kill %<job>                   (close one of them)",
    "  curl http://<name|ipv4>[:port][/path]  (HTTP GET)",
    "  ss -tan                       (open ports and TCP connections; -u for UDP, -l for open ports only)",
    "  dhcp",
    "  clear"
  ];
}

// Commands the dispatcher above accepts that `help` does not list (another
// spelling of a listed one, or the help command itself). Tab completion offers
// them as first words, and completes their arguments as their help-listed
// twin's; a test runs each through the dispatcher, so one it stops accepting
// fails there. null = no twin (nothing to complete after it).
export const HOST_COMMAND_ALIASES: Readonly<Record<string, string | null>> = {
  help: null,
  tracert: "traceroute",
  host: "nslookup",
  dig: "nslookup",
  wget: "curl",
  netstat: "ss",
  dhclient: "dhcp",
  route: null,
};

// The address the run's success check compares replies against. Resolves a
// name exactly as the builders do (findPingTarget / the DNS auto-zone) — a
// private copy here once covered computer/server only, so `ping <laptop>` from
// a PC terminal started a run whose target was the literal name and could
// never report success although the frames flowed.
function resolvePingTargetIp(targetText: string): string {
  if (isValidIpv4(targetText)) return targetText;
  return findPingTarget(targetText)?.config?.ipv4Address || hostnameToIp(targetText) || targetText;
}
