/**
 * The ports `nc -l` holds open. A listener belongs to the shell it was typed in
 * (TerminalSession.listeners), so it outlasts a run and goes with the tab, the
 * device or the network; nothing here is ever saved.
 *
 * A headless run (`run stream`, a scenario check) finds these ports open like
 * any other run, but only observes: it writes nothing in the shell and ends no
 * listener. See docs/src/netcat.md.
 */
import type { Device, NcListener, TerminalLine, TerminalSession } from "./types";
import { appendSessionLine, sessionFor, state, sync } from "./state";
import { DHCP_CLIENT_PORT, DHCP_SERVER_PORT, DNS_PORT, textOf } from "./transport/wire";
import { NO_SERVICE, serviceOn } from "./services/tcp-apps";

type Protocol = NcListener["protocol"];

export const listenersOf = (deviceId: string): readonly NcListener[] => sessionFor(deviceId)?.listeners ?? [];

/** The listener that would take a new client, or a datagram, on this port. */
export const listenerOn = (deviceId: string, protocol: Protocol, port: number): NcListener | undefined =>
  listenersOf(deviceId).find(l => l.protocol === protocol && l.port === port && l.client == null);

/** The listener that has the shell to itself until Ctrl+C. */
export const foregroundListener = (session: TerminalSession): NcListener | undefined => session.listeners?.find(l => !l.background);

/** The UDP ports a host's own services hold. */
export function udpServices(device: Device): { port: number; program: string }[] {
  const config = device.config;
  return [
    ...(device.type === "server" && config?.dnsmasqRunning !== false ? [{ port: DNS_PORT, program: "dnsmasq" }] : []),
    ...(device.type === "server" && config?.dnsmasqRunning !== false && config?.dhcpRangeStart ? [{ port: DHCP_SERVER_PORT, program: "dnsmasq" }] : []),
    ...(config?.ipSource === "dhcp" ? [{ port: DHCP_CLIENT_PORT, program: "dhclient" }] : []),
  ];
}

export const acceptsTcp = (device: Device, port: number): boolean =>
  !Array.isArray(device.config?.openPorts) || device.config.openPorts.includes(port);

/** The program that has this port, if one does: a port has room for one. */
export function portHolder(device: Device, protocol: Protocol, port: number): string | null {
  if (listenersOf(device.id).some(l => l.protocol === protocol && l.port === port)) return "nc";
  if (protocol === "udp") return udpServices(device).find(s => s.port === port)?.program ?? null;
  const service = acceptsTcp(device, port) ? serviceOn(port, device.config ?? {}, device.name).name : NO_SERVICE;
  return service === NO_SERVICE ? null : service;
}

export function addListener(session: TerminalSession, wanted: Omit<NcListener, "job" | "client">): NcListener {
  const listeners = (session.listeners ??= []);
  const listener: NcListener = { ...wanted, job: Math.max(0, ...listeners.map(l => l.job)) + 1, client: null };
  listeners.push(listener);
  return listener;
}

export function removeListener(session: TerminalSession, listener: NcListener): void {
  session.listeners = session.listeners?.filter(l => l !== listener);
}

/** A device that has lost its power has lost its programs. */
export function closeListenersOf(deviceId: string): void {
  const session = sessionFor(deviceId);
  if (session?.listeners?.length) session.listeners = [];
}

/** The run is over, and every connection with it: an `nc -l` that had its client is finished. */
export function endServedListeners(): void {
  for (const session of state.terminalSessions) {
    for (const l of session.listeners?.filter(l => l.client != null) ?? []) {
      removeListener(session, l);
      if (l.background) appendSessionLine(session, { kind: "muted", text: `[${l.job}]+  Done    ${l.command}` });
    }
  }
}

/** Show octets in a device's shell as text: a new line, or `line` again with more in it. */
export function showInShell(deviceId: string, received: string, line: TerminalLine | null = null): TerminalLine | null {
  const session = sessionFor(deviceId);
  if (!session) return null;
  const text = textOf(received).replace(/\n$/, "");
  if (line) line.text = text;
  else appendSessionLine(session, line = { kind: "", text });
  sync().syncTerminal();
  return line;
}
