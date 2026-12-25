import { connectionsOf } from "./tcp-run";
import { state, registerCallbacks, DEFAULT_THEME } from "./state";
import { registerDeviceCallbacks } from "./devices";
import { dom } from "./dom";
import { render, resizeCanvas, syncZoomLevel } from "./canvas";
import { syncPanel, syncOptionControls, syncNetworkPanel, setNetworkPanel, setInspectorWidth } from "./inspector";
import { syncTerminal, syncDock, openTerminalFor, canOpenTerminal } from "./terminal";
import { syncConsole } from "./console";
import { syncScenarioPanel } from "./scenario-ui";
import { setupUI, setTool, setTheme, syncCoordReadout, applyLevel } from "./ui";
import { loadDefaultConfig } from "./config";
import { networkEdited } from "./stp";
import { setupTutorial } from "./tutorial";
import { runConsoleCommand, runConsoleScript, exportTopologyScript } from "./commands";
import { stopSimulation } from "./engine";
import { syncSimLog } from "./simlog-view";
import { syncPortSelectionModal } from "./port-picker";
import { parseSettingsFromUrl, buildSettingsQuery } from "./settings-url";
import { routingPacketsSilentAt } from "./levels";
import { diagnoseRuntimeState } from "./diagnostics";
import * as io from "./io";
import { initAutosave, restoreAutosave, startAutosave } from "./autosave";

// Register the callback bridge so any module can trigger render/syncPanel/etc.
registerCallbacks({
  render,
  syncPanel,
  syncTerminal,
  resizeCanvas,
  syncScenarioPanel,
  syncCoordReadout,
  syncOptionControls,
  // Recompute the spanning tree, then redraw so blocked links/roles show live
  // (the sim path recomputes too — see startSimulation/runSimulationHeadless).
  recomputeStp: () => { networkEdited(); render(); },
  syncSimLog,
  stopSimulation,
  syncDock,
  syncPortPicker: syncPortSelectionModal,
});

// Register UI callbacks that devices.ts needs without circular imports.
// (A new cable no longer auto-boots a host — hosts stay unassigned until the
// user starts the simulation; see engine.startNetworkBoot, wired to Play.)
registerDeviceCallbacks({
  setTool,
  setNetworkPanel,
  openTerminal: (device) => { if (canOpenTerminal(device)) openTerminalFor(device); },
  stopSimulation,
});

// Wire all UI event listeners (ribbon, canvas, panels)
setupUI();
// Wire the faux-cursor tutorial (its launch button + control bar).
setupTutorial();

// Programmatic scripting / automation API — drive the simulator from the browser
// console or an external harness. See docs/scripting.md.
(window as any).routesim = {
  exec: (line: string) => runConsoleCommand(line),
  run: (script: string) => runConsoleScript(script),
  export: () => exportTopologyScript(),
  // (of the TCP connections, what each end knows — not its buffers and timers)
  snapshot: () => ({ devices: state.devices, links: state.links, simulation: { ...state.simulation, tcp: { connections: connectionsOf(state.simulation.tcp), outcome: state.simulation.tcp.outcome }, clock: state.simulation.clock && { now: state.simulation.clock.now } } }),
  diagnose: () => diagnoseRuntimeState(),
  exportConfig: io.exportConfig, importConfig: io.importConfig,
  exportScenarios: io.exportScenarios, importScenario: io.importScenario,
  exportScript: io.exportScript, importScript: io.importScript,
  exportLog: io.exportLog, importLog: io.importLog,
  // URL settings plumbing: inspect what the current query string would apply,
  // and build a shareable query string from the live settings.
  // A link that opens the current network (a Promise — the packing is async),
  // and the inverse: open the network a link's fragment carries.
  shareLink: () => io.buildShareLink(),
  openLink: (url: string) => io.openSharedNetwork(url.includes("#") ? url.slice(url.indexOf("#")) : url),
  urlSettings: () => parseSettingsFromUrl(window.location.search),
  settingsQuery: () => buildSettingsQuery(),
};

// Initialise the application (no network requests — defaults are built in).
function initialiseApp(): void {
  // Settings supplied via the URL query string override the built-in defaults
  // before any UI sync, so the controls render in their requested state.
  const urlSettings = parseSettingsFromUrl(window.location.search);
  Object.assign(state.options, urlSettings.options);
  if (urlSettings.speed != null) state.simulation.speed = urlSettings.speed;
  if (urlSettings.level) {
    state.level = urlSettings.level;
    // The level's default for the routing-protocol packets, unless the link says otherwise.
    if (urlSettings.options.silentOspf === undefined) state.options.silentOspf = routingPacketsSilentAt(urlSettings.level);
    if (urlSettings.options.silentRip === undefined) state.options.silentRip = routingPacketsSilentAt(urlSettings.level);
  }

  resizeCanvas();
  setInspectorWidth(state.inspectorWidth);
  state.pan = { x: dom.canvas.getBoundingClientRect().width / 2, y: dom.canvas.getBoundingClientRect().height / 2 };
  syncZoomLevel();
  setTheme(urlSettings.theme ?? DEFAULT_THEME);
  syncOptionControls();
  dom.simSpeed.value = String(state.simulation.speed);
  syncNetworkPanel();
  syncTerminal();
  syncConsole();
  syncScenarioPanel();
  loadDefaultConfig();
  // Autosave: note the built-in network (nothing worth keeping), then bring
  // back the last session if there is one. `?autosave=0|1` holds for this visit.
  initAutosave({ urlChoice: urlSettings.options.autosave });
  const restored = restoreAutosave({ keepInstantDns: urlSettings.options.instantDns !== undefined });
  syncOptionControls();
  startAutosave();
  applyLevel();   // the ribbon and scenario chooser offer what the learner level allows
  syncPanel();
  render();

  // Surface any unrecognised URL settings rather than dropping them silently.
  if (urlSettings.ignored.length) {
    dom.modeLabel.textContent = `Ignored unknown URL setting${urlSettings.ignored.length > 1 ? "s" : ""}: ${urlSettings.ignored.join(", ")}.`;
  }

  // A link that carries a network (`#net=…`) opens it over the default — or,
  // when a session was just restored, over that as an undo point: the link
  // wins, and one Undo returns to the learner's own work.
  void openLinkInAddressBar(restored);
  // The same link pasted into a tab that is already open only changes the
  // fragment — no reload — so listen for it. That load is an undo point.
  window.addEventListener("hashchange", () => { void openLinkInAddressBar(true); });
}

// Open the network in the address bar's fragment, then take the fragment out
// of the address bar: left there, a refresh would load the link's network
// again over whatever the learner has built since.
async function openLinkInAddressBar(undo: boolean): Promise<void> {
  if (!(await io.openSharedNetwork(window.location.hash, { undo }))) return;
  try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* sandboxed: leave it */ }
}

initialiseApp();
