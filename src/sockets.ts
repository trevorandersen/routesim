/**
 * `ss` and the console's `sockets`: what a host has open. Its `nc -l` and
 * service ports, the TCP ports it accepts on, and its connections in this run
 * or the last. See docs/src/netcat.md.
 */
import type { Device } from "./types";
import { state } from "./state";
import { listenersOf, portHolder, udpServices } from "./listeners";
import { connectionsOf, stateText } from "./tcp-run";
import { talksNow } from "./talks";

/** `ss -tuln`: t and u choose a protocol, l the listening ports only. The other letters change nothing here. */
export function socketsText(device: Device, flags = ""): string {
  const both = !flags.includes("t") && !flags.includes("u");
  const rows = [["Proto", "State", "Unacked", "Local", "Peer", "Program"]];
  const open = listenersOf(device.id).filter(l => l.client == null);
  if (both || flags.includes("t")) {
    const mine = open.filter(l => l.protocol === "tcp").map(l => l.port), ports = device.config?.openPorts;
    for (const port of mine) rows.push(["tcp", "LISTEN", "", `*:${port}`, "*:*", "nc"]);
    if (!Array.isArray(ports)) rows.push(["tcp", "LISTEN", "", "*:* (any port)", "*:*", ""]);
    else for (const port of ports) if (!mine.includes(port)) rows.push(["tcp", "LISTEN", "", `*:${port}`, "*:*", portHolder(device, "tcp", port) ?? ""]);
    if (!flags.includes("l")) {
      for (const end of connectionsOf(state.simulation.tcp, device.id)) rows.push(["tcp", stateText(end), `${end.unacknowledged}`, end.local, end.remote, end.program]);
    }
  }
  if (both || flags.includes("u")) {
    const held = [...open.filter(l => l.protocol === "udp").map(l => ({ port: l.port, program: "nc" })), ...udpServices(device)];
    for (const { port, program } of held) rows.push(["udp", "UNCONN", "", `*:${port}`, "*:*", program]);
    for (const t of flags.includes("l") ? [] : talksNow()) {
      if (t.protocol === "udp" && !t.listener && t.deviceId === device.id) rows.push(["udp", "ESTAB", "", `${device.config?.ipv4Address}:${t.port}`, `${t.peer.ip}:${t.peer.port}`, "nc"]);
    }
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => row[i].length)));
  return rows.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}
