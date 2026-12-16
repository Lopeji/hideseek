# Handoff: hide and seek

Read this first. Last rewritten 2026-12-16 by the project-manager session. `PLAY.md` covers controls, servers, tests.
Each workstream's live state is in `docs/reports/<stream>.md` (Status / Done / In progress / Next steps / Decisions /
Open questions). If you are picking up after an interruption: read this file, then the report of your stream, then
`git status` and `git log`, and continue from "Next steps".

## What the owner wants

- A hide-and-seek game, humans against humans, in the browser, that is a faithful 1:1 remake of playing CS:GO:
  models, animations, hand placement, doors, sounds, movement, UI. Rebuild or check the game **as a whole**
  against the original; do not patch pieces.
- Map: Seek House 2016 (`seek_house`). Items: knife, Zeus, health shot, Bump Mine. Agents: seekers CT `ctm_gign`,
  hiders T `tm_phoenix`.
- Building it inside CS:GO as a server plugin was offered and declined.
- Work as a project manager with many parallel agents, each owning files; keep going without waiting when the owner
  steps away.

## Permission and assets

- The owner states written permission from Valve and from the Seek House author (Galactiq, Workshop 585629102), and
  wants the game files used **like any other asset and committed into this repo**. (Earlier no-commit rules are void.)
  If a written copy is provided, keep it in `docs/`.
- Load the real files; do not draw, model or animate imitations of Valve's content or screens.
- Game install folders are read-only. Stop only servers you started (the owner often runs `tools/serve.py` on 8000).

## Where things are

| What | Where |
|---|---|
| Project | `D:\projects\hideseek` (git, no remote; the PM session commits) |
| CS:GO install (legacy) | `D:\SteamLibrary\steamapps\common\csgo legacy\csgo` (pak01 VPKs; loose `scripts/items/items_game.txt`, `panorama/code.pbin`, `bin/*.dll`) |
| Map source | `C:\Program Files (x86)\Steam\steamapps\common\Counter-Strike Global Offensive\csgo\maps\workshop\585629102\seek_house_2016.bsp` |
| Owner's CS:GO config | `C:\Program Files (x86)\Steam\userdata\1078807774\730\local\cfg\config.cfg` |
| Extracted game files | `game/csgo/<Source path>`, from `game/manifest.txt` by `python tools/extract_game.py` (copies dependencies: materials, textures, $includemodels; reports gaps in `game/missing.txt`). Add a line and rerun to get more. |
| Converted files the browser loads | `web/maps`, `web/data`, `web/models`, `web/sounds`, `web/ui` (committed) |

## Tools

- `tools/vpk.py` VPK reader (`GameFiles` = loose folder + VPKs). `tools/extract_game.py` manifest extractor.
- `tools/cvars.py` reads cvar defaults from the game DLLs: `python tools/cvars.py <cvar ...>` or `-- --prefix cl_`.
- `tools/vbsp.py` map converter. `tools/srcmodel.py` MDL/VVD/VTX reader. `tools/srcanim.py` Source animation
  decoder (API at the top: `srcanim.load(mdl)`, sequences, activities, `pose()`, deltas, events; `python
  tools/srcanim.py <mdl>` lists bones/sequences/events). `tools/export_models.py` items and viewmodels.
  `tools/export_players.py` agents. `tools/export_sounds.py` game_sounds -> `web/data/sounds.json` + `web/sounds`
  (replaces copy_assets.py). `tools/glb.py` writer. `tools/serve.py` static server.
- Sound API (`web/js/sound.js`, by the rules stream): `createSound()`; `play(nameOrEntry, { pos, entity, local,
  volume, loop })`; `listener(eyePos, yawDeg)` per frame; `player(id, feetPos, onGround, horizSpeed, quiet, surface,
  { team, local, ducked, ladder })` per player per frame (footsteps, jump/land); `event('countdown'|'start'|
  'tenseconds'|'won'|'lost'|'end'|'tag')`; `volume`, `setConvar`, `loop`/`stop`, `unlock()` on a user gesture.
- Web: `web/js/game.js` main loop, `house.js` doors/teleports + `CS_MOVEMENT`, `viewmodel.js`, `players.js`,
  `materials.js`, `hud.js`, `sound.js`, `net.js`, `round.js`, `hullworld.js`. Movement: `web/vendor/cs-movement`
  (Apache-2.0; list changes in its MODIFICATIONS.txt). Server: `server/server.js` + `round.js`.

## Workstreams (started 2026-12-16)

| Stream | Report | Owns | Job |
|---|---|---|---|
| cleanup | `reports/cleanup.md` | — | **Done.** Removed corridors, arena/barrier editors, portals, setworld, water.js, GoldSrc shader path, knife.js. |
| map | `reports/map.md` | `tools/vbsp.py`, `test/vbsp.test.py`, `web/maps`, `web/data` (map), `hullworld.js`, door/world parts of `house.js`, map parts of `materials.js` | Rebuild map from game/csgo with real textures, model textures, skybox; animate doors from entity settings + sounds; fix "stuck in the basement" + auto-unstuck; teleports, breakables, ladders. Also: move hider spawns into `web/data/seek_house.json` (stop writing `web/arenas/`), drop unused `changes`/`landmarks`/`spawns` fields, remove GoldSrc support from `hullworld.js`. |
| viewmodel | `reports/viewmodel.md` | `tools/srcmodel.py`, `tools/srcanim.py`, `tools/export_models.py`, `web/models/v_*`/`w_*`, `viewmodel.js`, srcmodel/srcanim tests | Animation decoder; real viewmodels with bonemerged arms (tm_phoenix: `v_glove_fullfinger`, no sleeve; ctm_gign: `v_glove_hardknuckle_blue` + `v_sleeve_gign`, from client.dll's arm table) and all sequences; Source camera-space placement, bob, lag; sequence playback with animation sound events. |
| players | `reports/players.md` | `tools/export_players.py`, `web/models/players/*`, `players.js`, `test/players*` | Third-person agents with animsets, pose-parameter blends, aim matrix, held w_ model; network fields. |
| rules | `reports/rules.md`, `CSGO_AUDIT.md` | `CS_MOVEMENT` in `house.js`, `web/vendor/cs-movement`, `sound.js`, `tools/export_sounds.py`, `web/sounds`, `web/data/sounds.json`, `server/round.js` + item rules, csmove/items/sound/round/server tests | Audit every movement/item/view/sound value against the game (confirmed / changed / not checkable, with source) and fix; sound system from game_sounds; remove the non-CS mode (touch tagging, speed readout, full-bright key) and rewrite `server.test.mjs` on map brush data. |
| hud | `reports/hud.md` | `tools/pbin.py`, UI export tool, `web/ui/`, `hud.js`, HUD/menu markup+styles in `index.html`, `test/hud.test.mjs` | Panorama HUD from `code.pbin` layouts/CSS/icons and the Stratum2 fonts; scoreboard, killfeed, timers, item slots, menus, settings. |
| QA / integration | — | — | **Not started.** After the streams land: play the whole game in a browser against the owner's feedback list below, run every test, check multiplayer with 2+ clients. |

Shared files (`game.js`, `index.html`, `server/server.js`, `house.js`, `materials.js`): small targeted edits only,
re-read before editing, never revert others' changes. Agents do not run git checkout/reset/stash/commit; the PM commits.
Server ports per stream: cleanup 81xx, map 82xx, viewmodel 83xx, rules 84xx, players 85xx, hud 86xx.

## Decisions so far

- Defaults are the **owner's config values**; the game's own defaults are documented next to them in `CSGO_AUDIT.md`:
  sensitivity 0.6, m_yaw/m_pitch 0.022, viewmodel_fov 68, viewmodel_offset 2.5 / 0 / -1.5, viewmodel_presetpos 3,
  cl_righthand 1, cl_bob_lower_amt 21, cl_bobamt_lat 0.1, cl_bobamt_vert 0.14, cl_bobcycle 0.98, crosshair style 4
  size 1 gap -4 thickness 1 white alpha 255 no dot no T, volume 0.416, music volumes 0. (Game defaults:
  viewmodel_fov 54, offsets 0/0/0, presetpos 1, sensitivity 2.5.)
- Sound API (one function): `sound.play(nameOrEntry, { pos })` takes **game_sounds soundscript names unchanged**
  (e.g. `Weapon_Knife.Deploy`, `Healthshot.Thud`) or an entry object `{name, waves, volume, soundlevel, pitch}` (as the
  map writes for doors/breakables in `web/data/seek_house.json`); wave, volume, pitch, attenuation come from the
  scripts via `web/data/sounds.json`; `pos` gives Source falloff, none = local 2D.
- The local player's first-person item sounds come from viewmodel animation events
  (`createViewModel(THREE, GLTFLoader, { sound })`); the old timed equip/thud sounds in `game.js` go. Sounds other
  players hear come from network events (rules stream). Doors call the same API (map stream).
- Health shot: the inject sequence applies the heal at `AE_WPN_HEALTHSHOT_INJECT`, 0.65 s (76 frames at 40 fps);
  `SHOT.delay` was 1.5 — rules stream sets it from the game.
- Hide-and-seek rules (who gets which item, no tagging by touch, 60 s head start) are this game's own design; keep.

## Owner's open feedback (to be confirmed fixed in QA)

| Owner said | Stream |
|---|---|
| Map is OK | keep (map rebuild must not regress it) |
| UI is horrible | hud |
| Models in hands and their placement are horrible | viewmodel |
| Animations are goofy; use the given models | viewmodel, players |
| Bump Mine is not the original | viewmodel (real `v_bumpmine`/`w_eq_bumpmine` now available) |
| Stuck in the basement | map (fix + auto-unstuck) |
| Doors have no animation | map |

A browser renderer will differ from Source in lighting, reflections, particles and animation blending. Say so when
reporting, and compare against the owner's screenshots (none received yet).
