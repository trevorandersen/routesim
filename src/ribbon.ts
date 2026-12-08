/**
 * Ribbon tab switching + the scenario chooser options. Per-button click wiring
 * lives in ui.ts (setupUI) via data-action / data-tool / data-theme-id.
 */
import { scenarioAvailable, levelLabel, levelRank } from "./levels";
import { dom } from "./dom";
import { escapeHtml } from "./utils";
import { SCENARIOS } from "./scenarios";
import type { Scenario } from "./scenarios";
import { hasTag, scenarioTags, tagLabel, tagsInUse, UNTAGGED_LABEL } from "./scenario-tags";

export function setupRibbon(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLElement>(".ribbon-tab"));
  const panels = Array.from(document.querySelectorAll<HTMLElement>(".ribbon-panel"));
  const activate = (tab: string) => {
    tabs.forEach(t => t.classList.toggle("active", t.dataset.tab === tab));
    panels.forEach(p => p.classList.toggle("active", p.dataset.tab === tab));
  };
  tabs.forEach(t => t.addEventListener("click", () => activate(t.dataset.tab!)));
  renderScenarioOptions();
}

// Rebuilds the File-tab scenario chooser from the (possibly imported) registry,
// as a flyout menu: each tag the offered scenarios carry is a row that opens a
// submenu of the scenarios filed under it — the built-in vocabulary first, in
// its order (SCENARIO_TAGS), then any tag an imported scenario brought. A
// scenario with several tags is listed under each; one with none is listed
// under "Other" rather than dropped. Inside a submenu the scenarios run from
// Basic upwards, each naming its level in words. The open/close + submenu
// wiring lives in ui.ts (delegated on #scenarioMenu, so it survives this
// rebuild).
const RIGHT_CHEVRON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6l-6 6"></path></svg>`;

export function renderScenarioOptions(): void {
  // Only the scenarios the learner level offers (levels.ts), easiest first; the
  // sort is stable, so scenarios of one level keep the curriculum's order.
  const offered = SCENARIOS.filter(scenarioAvailable).sort((a, b) => levelRank(a.level) - levelRank(b.level));
  const item = (s: Scenario) =>
    `<button class="scenario-item" type="button" data-id="${escapeHtml(s.id)}"><span class="scenario-item-name">${escapeHtml(s.name)}</span>` +
    (s.level ? `<span class="scenario-level">${levelLabel(s.level)}</span>` : "") + `</button>`;
  const block = (label: string, scenarios: Scenario[]) => scenarios.length ? (
    `<button class="scenario-group" type="button" aria-haspopup="true" aria-expanded="false"><span>${escapeHtml(label)}</span>${RIGHT_CHEVRON}</button>` +
    `<div class="scenario-submenu" hidden>${scenarios.map(item).join("")}</div>`
  ) : "";

  let html = tagsInUse(offered).map(tag => block(tagLabel(tag), offered.filter(s => hasTag(s, tag)))).join("");
  html += block(UNTAGGED_LABEL, offered.filter(s => !scenarioTags(s).length));
  dom.scenarioMenu.innerHTML = html;
}
