# Map agent report (map, world, doors)

## Status: tools/vbsp.py rewritten to read game/csgo + the BSP pak; first rebuild running; house.js door runtime not started.

## Done (with how it was verified)
- `tools/vbsp.py` rewritten (not yet verified by a full run at the time of writing):
  - reads every file through `Game` (map pak first, then `game/csgo`, as Source does); patch VMTs resolved through
    `include` + `insert`/`replace`; `parse_vmt` reads only the material's own block (DX fallback blocks ignored).
  - VTF decoder parses the header (7.0-7.5, resources), takes mip 0 of frame 0; formats: DXT1/3/5, RGBA/BGRA/BGRX/
    ABGR/ARGB 8888, RGB/BGR 888, 565, 5551, 4444, I8, IA88, A8, UV88, RGBA16161616(F).
  - models use their real materials (cdmaterials + texture name + skin, `$color2`, `$translucent`/`$alphatest`,
    `$nocull`, `$selfillum`, UnlitGeneric). All colour-by-name hacks (LOOKS, paint, police paint, leaf/grain
    textures, box_uv, FIT tree squeeze) deleted.
  - sky: the map's `skyname` (italy) box faces -> equirect `web/maps/seek_house_sky.jpg` (layout of the six sides in
    `SKY_SIDES`, Quake II/Source st_to_vec convention). Needs a visual check.
  - textures: WebP in the glb (EXT_texture_webp, required), caps 1024 world and models.
  - data JSON now has: `spawns` (hiders, moved from web/arenas), `seekerSpawns`, `doors` (kind linear/rotating/prop/
    breakable with each entity's settings + sounds), `buttons` (func_button + OnPressed outputs), `teleports`
    (+ name, enabled), `ladders` ({a, b, n}), `water` (CONTENTS_WATER brushes), `skyname`. Dropped `changes`,
    `landmarks`, `stand`, `duck`, web/arenas output.
  - door sounds resolved from scripts/game_sounds*.txt and copied to `web/sounds/<Source path under sound/>`.

## In progress
- First full run of `python tools/vbsp.py` (no arguments: defaults to game/csgo/maps/seek_house.bsp seek_house).

## Next steps
1. Run the converter, fix errors, look at the sky jpg and a few textures.
2. Update `test/vbsp.test.py` (sizes <= 1024, WebP images, doors data shape, hider spawns in data).
3. `web/js/hullworld.js`: drop GoldSrc stand/duck hull support; ladders from `data.ladders` ({a,b,n} -> facing n).
4. `web/js/house.js` (door part only; CS_MOVEMENT belongs to the RULES agent): door runtime — per door state
   (closed/opening/open/closing/ajar), position from speed, Source rules (see Decisions), solids moved with the door
   (translate / rotate planes about pivot, axial bounds from rotated corners `v`), push the local player, blocked ->
   reverse (func_door wait>=0) or stop (prop doors), buttons -> outputs (Toggle teleports/doors), teleports honour
   `enabled`.
5. `game.js`: animate door nodes (node pivot = data pivot, metres), play door sounds from `door.sounds.*.waves`
   (files under web/sounds/...), read spawns from data; `server/server.js`: spawns from data, door state sync with
   the new states; buttons/teleport enable sync.
6. Run node tests csmove/house/items and tell PM.
7. Basement "stuck": ladders were never climbable (data.ladders was empty) -> 41 CONTENTS_LADDER brushes, several in
   the basement (z -438..-24). Verify with a scripted climb; add auto-unstuck (vendor checkStuck exists).

## Decisions and findings
- Map entities (from the BSP entity lump): 19 func_door, 1 func_door_rotating, 12 prop_door_rotating
  (models/props_doors/doormainmetalsmall01.mdl, speed 100, distance 90, returndelay 4, opendir 0, spawnflags 8192
  = use closes, hardware 1), 35 func_breakable (health 1), 5 func_button, 6 trigger_teleport (3 start disabled,
  toggled by buttons), 9 CT + 3 T spawns, skyname italy, no displacements, no overlays.
- prop door model keyvalues `door_options`: open Doors.Metal.FullOpen1, close Doors.Metal.FullClose1, move
  Doors.Metal.Move1; hardware1 unlocked DoorHandles.Unlocked1.
- The door model's panel lies along local +Y in the drawn pose (checked against the map's walls); forward = local +X.
  Source CPropDoorRotating opens back (+distance yaw) when the user is in front (forward . user > forward . door),
  else forward (-distance): i.e. away from the user.
- func_door travel = |movedir . (size - 2)| - lip (CBaseDoor::Spawn). func_door_rotating opens away from the
  activator unless spawnflag 16 (one-way).
- trigger_once "1000hp" at (1141 -1034 77) gives the activator 1000 health (map logic, T side) - for the RULES agent.
- game_player_equip gives a revolver via a button in the basement (not implemented: no revolver in this game).

## Open questions
- Water: Source's Water shader (refraction/reflection) cannot be reproduced exactly; plan: translucent surface with
  the material's $fogcolor and its animated normal map.
