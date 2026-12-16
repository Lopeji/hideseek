# Cleanup: leftover code from the earlier direction (handoff item 3)

Done 2026-12-16. The game now has one map, `seek_house`.

## Files removed

- `web/js/connectors.js`, `web/js/connectormesh.js`: corridors
- `web/js/arena.js`, `web/js/arenaadmin.js`: the arena editor (arena.js was used only by that direction)
- `web/js/barrierview.js`: the invisible-barrier editor
- `web/js/portals.js`, `web/js/portalmath.js`: see-through doorways
- `web/js/setworld.js`: multi-map collision worlds
- `web/js/water.js`: swimming (`web/data/seek_house.json` has no `water` volumes, so it only ever called `player.tick`)
- `web/js/knife.js`: the stand-in knife; `viewmodel.js` is the only first-person view now
- `web/maps/index.json`: the map list for the old map menu; nothing reads it

## Edits

- `web/js/game.js`: one map loaded by `openMap('seek_house')` (or the map named by the server's `/match`).
  Removed: the level-link map cache (prepare, prefetch, evict, enter, cross, checkLinks), the arena loader
  and member list, doorway, spawn and barrier editing, arena menus and saving, portals and per-map drawing,
  corridors, water, the knife.js fallback, `dyn.brightness`. `window.__game` lost `load`, `portals` and
  `members` and gained `data`.
- `server/server.js`: `loadArena` is now `loadMap(name)`: `withDoors(new HullWorld(data), [data])` in place of
  SetWorld, connectors and barrier removal. `createServer({ map = 'seek_house' })` replaces `arena`; `/match`
  answers `{ map }`; the map argument on the command line is optional (default `seek_house`).
- `web/index.html`: removed the arena and map selects, the editor panel, "new arena" and "edit arenas" and
  their CSS. Kept the status line and help.
- `tools/serve.py`: now just a static server with no caching. The arena-list, save, rename and delete endpoints are gone.
- `web/js/materials.js`: the shader handles Source materials only (all `tools/vbsp.py` materials are marked
  `source`). Removed: GoldSrc brightness and ambient, the train and headlight lights (`dyn`), liquids and the
  pond, sprites, `FULLBRIGHT`, `TRAIN`, the 0.5 alpha cutoff and the unused `makePost`. Kept: lightmap with
  overbright, vertex colours, alpha test 0.4, water, glass, haze, the sky depth fill and decals.
- Tests: `test/server.test.mjs` now uses one made-up map (data and spawns files, removed on exit, with any
  folders the test made) and HullWorld instead of arena.js and setworld.js. `house.test.mjs` uses `loadMap`,
  and `items.test.mjs` uses `createServer({ map })`.

## Results

- `node --check` passes for every file in `web/js`, `server` and `test`. No import of a removed file is left,
  and every `./x.js` import in `web/js` resolves. Every `$('id')` in game.js exists in index.html.
- Passing: hud, net, round, sound and server (`npm install` was needed for `ws`).
- `csmove`, `house` and `items` can't run yet because `web/data/seek_house.json` and the other map outputs
  are missing, as is `maps_src/cs/assets` (the input for vbsp.py). The map agent owns that. They need
  a rebuild of the map, then a rerun.
- `python test/srcmodel.test.py`: OK, all 6 skipped (inputs missing). `python test/vbsp.test.py`: OK, 4 skipped.
- `tools/serve.py` serves on 8150 with `Cache-Control: no-cache` (server started and stopped by me).
- Not checked in a browser: it can't load without the map files.

## Still needed or worth a look

- **Hider spawns still come from `web/arenas/<map>.json`** (`spawns`), because `tools/vbsp.py` writes them
  only there. The server (`loadMap`) and the client (`fetchSpawns` in game.js) read only that field. Better: have
  vbsp.py put them in `web/data/<map>.json` and stop writing `web/arenas/`, then change both readers.
- One behaviour change: SetWorld treated space outside the map's box as solid; HullWorld does not. Seek House
  is sealed, so this only matters in noclip.
- More GoldSrc leftovers, not on the list, so not removed: the clipnode-hull path in `hullworld.js` (`stand`
  and `duck`, `tools/collision.py` no longer exists), and the non-CS mode (touch tagging, `u/s` speed text,
  `F` full bright when not CS) in game.js and server.js. `test/server.test.mjs` runs on that hull path and
  touch tagging. Removing it means rewriting that test on `solids`.
- vbsp.py still writes the unused `changes`, `landmarks` and `spawns` (empty) to the data file.
