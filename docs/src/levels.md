# levels.ts — learner levels

Scopes the tool to what a class has reached. Two independent choices, both in
**Settings → Learner level**:

- the **networking level** — Basic, Intermediate or Advanced, cumulative;
- the **cybersecurity track** — on or off, alongside any level (not a fourth level).

Together they decide which device tools the ribbon offers and which scenarios
the chooser lists. The default — Advanced with the track on — offers
everything, so nothing changes until a level is chosen.

| Level | Adds |
|---|---|
| **Basic** | Computer, server, basic switch, router, hub; cabling, ARP, addressing, static routes, internal routing protocols, DHCP/DNS as a client |
| **Intermediate** | Laptop and access point (WiFi), managed switch (VLANs, spanning tree, SPAN), the DNS / DHCP / web server presets, the border router (NAT) |
| **Advanced** | The internet cloud (multi-site, external routing) |
| **Cybersecurity track** | Firewall, Kali PC and Red Team actor at any level; the RADIUS server and IDS from Intermediate (both depend on a managed switch) |

## A view over what is offered, never over what works

The level hides; it does not disable. A loaded network that contains a device
above the level still runs and can still be inspected and configured; the
console and scripts can add any device (`add firewall …` works at Basic); an
imported scenario is always listed. The engine never reads the level.

## One default it sets

The level also chooses the starting position of the two routing-protocol
switches: **Silent OSPF** and **Silent RIP** (Settings → Silent protocols). A
Basic class meets a routing protocol as "the routers work out the path", so
their packets start hidden; from Intermediate up they start shown. `routingPacketsSilentAt(level)` is the rule;
`ui.setLearnerLevel` applies it when the level actually changes (choosing the
same level again leaves a hand-set switch alone), and `app.ts` applies it at
boot unless the URL says otherwise. It is a default, not a lock — each switch can
be flipped at any level, independently of the other, and the engine reads the
switches, never the level.

## The model

- `state.level: NetworkLevel` and `state.options.securityTrack: boolean` hold the choice. Neither is part of a topology, a share link's network or the undo history — it is a setting of the visit, like the theme. It is not remembered between visits; a class link carries it in the query string.
- `Need { level, security? }` — what an item requires. `TOOL_NEEDS` lists the ribbon tools that need more than Basic (an unlisted tool needs nothing); `SCENARIO_NEEDS` lists **every** built-in scenario.
- `needMet(need, level, securityTrack)` is the one pure rule: the level reaches the item's, and a track item needs the track on.
- `toolAvailable(tool)` / `scenarioAvailable(id)` apply it to the live state. `toolBlockReason(tool, label)` words the refusal a device hotkey shows on the status line; `describeLevel()` is the one-line summary the console prints.

## Where it is applied

- **Ribbon** — `ui.applyLevel()` sets `hidden` on unavailable menu items, on a split group with nothing left, on the caret of a group left with one variant, and on standalone tool buttons; a group whose face tool is hidden falls back to its first available variant; an armed tool that is no longer offered drops back to Select. `styles.css` forces `[hidden]` to win over the buttons' own `display` rules.
- **Scenario chooser** — `ribbon.renderScenarioOptions` filters by `scenarioAvailable`.
- **Hotkeys** — the device keys go through `ui.armTool`, which refuses with `toolBlockReason`.
- **Setting it** — the Settings select and checkbox, the console's `level` command, and the `level` / `security` URL parameters all end in `ui.setLearnerLevel`, which calls `applyLevel`.

## Adding to it

A new ribbon tool above Basic gets a row in `TOOL_NEEDS`. A new built-in
scenario **must** get a row in `SCENARIO_NEEDS`: `tests/levels.test.ts` fails
on a scenario with no row, and on one whose starting network holds a device
its stated level would hide.
