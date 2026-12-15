import { state } from "./state";
import type { AppState, Device, Link } from "./types";
import { isContainer } from "./device-registry";
import { projectCables, pairKey } from "./topology";

/**
 * Fast, read-only consistency checks for browser automation and bug reports.
 * An empty array means the live model has no structural problems.
 */
export function diagnoseState(app: AppState): string[] {
  const issues: string[] = [];
  const deviceIds = new Set<string>();
  const linkIds = new Set<string>();

  for (const device of app.devices) {
    if (!device.id) issues.push("A device has an empty id.");
    else if (deviceIds.has(device.id)) issues.push(`Duplicate device id: ${device.id}.`);
    deviceIds.add(device.id);

    if (!Number.isFinite(device.x) || !Number.isFinite(device.y)) {
      issues.push(`Device ${device.id || "(unknown)"} has non-finite coordinates.`);
    }
  }

  for (const link of app.links) {
    if (!link.id) issues.push("A link has an empty id.");
    else if (linkIds.has(link.id)) issues.push(`Duplicate link id: ${link.id}.`);
    linkIds.add(link.id);

    if (!deviceIds.has(link.from)) issues.push(`Link ${link.id} has missing endpoint ${link.from}.`);
    if (!deviceIds.has(link.to)) issues.push(`Link ${link.id} has missing endpoint ${link.to}.`);
    if (link.from === link.to) issues.push(`Link ${link.id} connects ${link.from} to itself.`);
  }

  issues.push(...diagnoseContainers(app.devices, app.links));

  const checkDeviceRef = (label: string, id: string | null) => {
    if (id && !deviceIds.has(id)) issues.push(`${label} references missing device ${id}.`);
  };
  checkDeviceRef("Selection", app.selectedId);
  checkDeviceRef("Configuration panel", app.configuringId);
  checkDeviceRef("Link start", app.linkStartId);
  checkDeviceRef("Active terminal", app.terminal.deviceId);
  for (const session of app.terminalSessions) checkDeviceRef("Terminal session", session.deviceId);

  if (app.selectedLinkId && !linkIds.has(app.selectedLinkId)) {
    issues.push(`Selection references missing link ${app.selectedLinkId}.`);
  }

  if (!Number.isFinite(app.pan.x) || !Number.isFinite(app.pan.y)) {
    issues.push("Canvas pan contains a non-finite value.");
  }
  if (!Number.isFinite(app.scale) || app.scale <= 0) issues.push("Canvas scale is not positive and finite.");

  const sim = app.simulation;
  // Completed runs are historical records and may legitimately outlive an
  // endpoint edit. Active work, queues, and transits must only reference the
  // live topology.
  if (sim.status === "running" || sim.status === "paused") {
    checkDeviceRef("Simulation origin", sim.originDeviceId);
  }
  if (!Number.isFinite(sim.speed) || sim.speed <= 0) issues.push("Simulation speed is not positive and finite.");
  if (!Number.isFinite(sim.stepIndex) || sim.stepIndex < 0) issues.push("Simulation step index is invalid.");

  for (const event of sim.events) {
    checkDeviceRef("Queued event target", event.deviceId);
    checkDeviceRef("Queued event source", event.fromDeviceId);
    if (event.linkId && !linkIds.has(event.linkId)) issues.push(`Queued event references missing link ${event.linkId}.`);
  }

  for (const transit of sim.transits) {
    checkDeviceRef("Transit source", transit.fromDeviceId);
    checkDeviceRef("Transit target", transit.toDeviceId);
    if (!linkIds.has(transit.linkId)) issues.push(`Transit references missing link ${transit.linkId}.`);
    if (!Number.isFinite(transit.progress) || !Number.isFinite(transit.startTime)) {
      issues.push(`Transit on ${transit.linkId} has invalid animation values.`);
    }
  }

  if (sim.status === "running" || sim.status === "paused") {
    for (const capture of sim.capture) {
      checkDeviceRef("Capture source", capture.fromDeviceId);
      checkDeviceRef("Capture target", capture.toDeviceId);
      if (!linkIds.has(capture.linkId)) issues.push(`Capture references missing link ${capture.linkId}.`);
    }
  }

  return [...new Set(issues)];
}

/**
 * What is hidden in what, and the lines drawn for it.
 *
 * Ownership is recorded on both sides (a container lists what it holds; each
 * device names the container hiding it) and the lines are derived from the
 * cables, so both can be checked against themselves:
 *  - a hidden device is inside a container that exists, and a shown one is in none;
 *  - a workstation group's list and its PCs' marks agree, and it holds only client PCs;
 *  - every cable is marked shown or hidden as the projection of the cables says,
 *    there is exactly one line for each pair of shown elements joined by hidden
 *    cables and no other, and a line carries no state of its own.
 */
export function diagnoseContainers(devices: readonly Device[], links: readonly Link[]): string[] {
  const issues: string[] = [];
  const byId = new Map(devices.map(device => [device.id, device]));
  const label = (device: Device) => device.name || device.id;
  for (const device of devices) {
    const holder = device.collapsedBy ? byId.get(device.collapsedBy) : undefined;
    if (device.hidden && !holder) issues.push(`${label(device)} is hidden but inside no container that exists.`);
    if (device.hidden && holder && !isContainer(holder.type)) issues.push(`${label(device)} is hidden inside ${label(holder)}, which is not a container.`);
    if (!device.hidden && device.collapsedBy) issues.push(`${label(device)} is shown but marked as inside ${holder ? label(holder) : device.collapsedBy}.`);
    if (holder?.type === "group" && !(holder.config?.members ?? []).includes(device.id)) issues.push(`${label(device)} is marked as a workstation of ${label(holder)}, which does not list it.`);
    if (device.type !== "group") continue;
    const ids = device.config?.members ?? [];
    if (!ids.length) issues.push(`Workstation group ${label(device)} is empty.`);
    if (new Set(ids).size !== ids.length) issues.push(`Workstation group ${label(device)} lists a workstation twice.`);
    for (const id of ids) {
      const member = byId.get(id);
      if (!member) issues.push(`Workstation group ${label(device)} lists missing device ${id}.`);
      else if (member.type !== "computer" || member.collapsedBy !== device.id || !member.hidden) issues.push(`Workstation group ${label(device)} lists ${label(member)}, which is not one of its hidden client PCs.`);
    }
  }
  const { hidden, edges } = projectCables(devices, links);
  const wanted = new Map(edges.map(edge => [pairKey(edge.a, edge.b), edge]));
  const drawn = new Set<string>();
  for (const link of links) {
    const ends = `${byId.get(link.from)?.name ?? link.from} ↔ ${byId.get(link.to)?.name ?? link.to}`;
    if (!link.proxy) {
      if (!!link.hidden !== hidden.has(link)) issues.push(`Cable ${ends} is ${link.hidden ? "hidden" : "drawn"} but should be ${link.hidden ? "drawn" : "hidden"}.`);
      continue;
    }
    const key = pairKey(link.from, link.to);
    if (!wanted.has(key)) issues.push(`Line ${ends} stands for no cable.`);
    else if (drawn.has(key)) issues.push(`Line ${ends} is drawn twice.`);
    drawn.add(key);
    if (link.shutdown) issues.push(`Line ${ends} carries a shut flag of its own.`);
  }
  for (const [key, edge] of wanted) {
    if (!drawn.has(key)) issues.push(`Hidden cables between ${byId.get(edge.a)?.name ?? edge.a} and ${byId.get(edge.b)?.name ?? edge.b} have no line.`);
  }
  return issues;
}

export function diagnoseRuntimeState(): string[] {
  return diagnoseState(state);
}
