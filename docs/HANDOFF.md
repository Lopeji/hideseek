# Handoff: hide and seek

Read this first. Written 2026-12-16. `ASSETS_NEEDED.md` lists files; `PLAY.md` covers controls, servers, tests.

## What the owner wants

- A hide-and-seek game, humans against humans, in the browser, that looks and feels like playing CS:GO ("1:1":
  models, animations, hand placement, doors, sounds, movement, UI).
- Map: Seek House 2016 (`seek_house`). Items: knife, Zeus, health shot, boost pads (Bump Mine for now).
  Player agent models.
- Building it inside CS:GO as a server plugin was offered and declined.
- Use subagents to keep context small; keep going without waiting when they step away.

## Your first jobs

1. **Check the current logic against CS:GO** (owner's request). Use the game's own data, not memory, and fix
   what differs. Report each value as confirmed, changed or not checkable.
   - Movement (`CS_MOVEMENT` in `web/js/house.js`): run 250, walk 52%, crouch 34%, accelerate 5.5, air 12,
     friction 5.2, stopspeed 80, gravity 800, jump impulse 301.99, hull 72/54, eye 64/46, stamina **off**,
     no auto bunny hop, no fall damage. Also duck timing, air strafing, ladders, water.
   - Items: knife 40/65 front, 90/180 back; Zeus 190 units, 30 s recharge; health shot +50, 1.2x speed 4 s,
     45 s; Bump Mine 2 charges, 25 s, arms after 0.6 s; speed by item: knife 250, Zeus 220, mine 245.
   - View: sensitivity 2 at 0.022 deg a count, FOV 90 horizontal at 4:3, viewmodel FOV and offsets
     (`web/js/viewmodel.js` uses a fixed 50 vertical and hand-set poses).
   - Sounds: which file for which event, volume, falloff, footstep timing. Doors: speed, direction, sounds.
   - Where to look: `scripts/items/items_game.txt` and `scripts/game_sounds*.txt` in `pak01`; engine settings
     from the owner's console (`cvarlist`, or `find sv_`).
   - Hide-and-seek rules (who gets which item, no tagging by touch, 60 s head start) are this game's own
     design. Keep them unless the owner says otherwise.
2. Finish the owner's open feedback (table below).
3. Remove leftover code from an earlier direction that `game.js` and `server.js` still import: corridors
   (`connectors*.js`), arena editor (`arenaadmin.js`), invisible-barrier editor (`barrierview.js`), see-through
   doorways (`portals.js`, `portalmath.js`), multi-map worlds (`setworld.js`, check the server first), water,
   the GoldSrc shader path in `materials.js`, `knife.js`, and the matching UI in `index.html` and `serve.py`.

## Permission and limits

- The owner states they have permission from Valve to use the original game files (told to us 2026-12-16).
  It is recorded as stated; no written copy is in the project. If there is one, keep it in `docs/`.
- Agents may read, extract and convert the game files the owner provides or points to, for this project.
- Load what is in those files. Do not draw, model or animate your own imitations of Valve's content or screens.
  Where a file is missing, hold the model still or use a plainly original stand-in, and list the file as missing.
- Seek House belongs to its author (Steam Workshop 585629102, by Galactiq). Its page carries a copyright notice
  and grants no reuse. Valve's permission does not cover it.
- Keep assets on this machine. Do not publish, host or commit them without asking. `.gitignore` covers them;
  check `git status` before any commit.
- Game install folders are read-only. Commit only when asked. Stop only servers you started (the owner often
  has `tools/serve.py` on port 8000).

## Where things are

| What | Where |
|---|---|
| Project | `~\projects\hideseek` (git initialised, nothing committed, no remote) |
| Owner's asset archive | `assets.7z`, unpacked to `maps_src/cs/assets/` (7-Zip: `C:\Program Files\7-Zip\7z.exe`) |
| Map file | `maps_src/csgo/x/seek_house.bsp` |
| Full CS:GO `csgo` folder | **not provided yet; ask for the path.** C: is nearly full, so likely another drive |

## Code map

- `tools/vbsp.py` map converter (reads VTF; no VPK reader yet). `tools/srcmodel.py` MDL/VVD/VTX reader.
  `tools/export_models.py` items and players. `tools/glb.py` writer.
- `web/js/game.js` main loop. `house.js` doors, teleports, movement values. `viewmodel.js` first-person items.
  `players.js` other players. `materials.js` shaders. `hud.js`, `sound.js`.
- `server/server.js` + `round.js` run matches.

## State

Built by agents and passing their tests; the owner has not accepted it. A browser fix pass was stopped partway,
so nothing below is confirmed fixed.

| Owner said | State |
|---|---|
| Map is OK | keep |
| UI is horrible | open (at most partly reworked) |
| Models in hands and their placement are horrible | open: place viewmodels in camera space as Source does |
| Animations are goofy; use the given models | open: knife and mine moves and gloves are still made up |
| Bump Mine is not the original | only the floor model `w_eq_bumpmine` was supplied, without textures |
| Stuck in the basement | open, find and fix; add an auto-unstuck |
| Doors have no animation | open: animate from each door's own map settings |

## What is missing for 1:1

Details in `ASSETS_NEEDED.md`. CS2 files are a different format and do not help.

1. Best: the whole CS:GO `csgo` folder (with every `pak01_*.vpk`).
2. Or: `models/weapons`, `models/player`, `materials/models`, `materials/panorama/images/icons`,
   `scripts/items/items_game.txt`.
3. The owner's `viewmodel_fov`, `viewmodel_offset_x/y/z`, `cl_righthand`, sensitivity, resolution, crosshair
   code, and a screenshot of each item in hand.

A browser renderer will differ from Source in lighting, reflections, particles and animation blending.
Say so when reporting, and compare against the owner's screenshots.
