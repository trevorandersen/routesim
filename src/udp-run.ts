/**
 * What came of a run's UDP datagram: what `nc -u` can know, and then what the
 * simulator saw. The two are kept apart because the sender is told nothing.
 * Pure. See docs/src/netcat.md.
 */
import type { SimulationState } from "./types";

type Sent = Pick<SimulationState, "udp" | "dnsName" | "dnsResolvedIp" | "pingTargetIp" | "pingUnreachableFrom" | "originBlocked">;

/** Whether the port itself was the one to refuse, and not a filter on the way. */
export const portRefused = (sim: Sent): boolean => !!sim.udp && !sim.udp.readBy && sim.pingUnreachableFrom != null && sim.pingUnreachableFrom === sim.pingTargetIp;

export function datagramReport(sim: Sent): string[] {
  const { udp, dnsName, pingTargetIp: ip, pingUnreachableFrom: refusedBy } = sim;
  if (!udp) return [];
  if (dnsName && !sim.dnsResolvedIp) return [`nc: getaddrinfo for host "${dnsName}" port ${udp.dstPort}: Name or service not known`];
  if (sim.originBlocked) return [`nc: ${sim.originBlocked}`];
  const size = udp.data.length;
  const sent = `One UDP datagram of ${size} byte${size === 1 ? "" : "s"}, from port ${udp.srcPort} to ${ip} port ${udp.dstPort}.`;
  if (udp.readBy) return [sent, `${udp.readBy.program} on ${udp.readBy.device} received it. The sender is not told: UDP has no acknowledgement.`];
  if (refusedBy) return [sent, `nc: Connection refused — ${refusedBy} answered ICMP Port Unreachable.`];
  return [sent, "It did not arrive. The sender is not told: UDP has no acknowledgement, and nothing sends it again."];
}
