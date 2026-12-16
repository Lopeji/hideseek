# RULES agent report (movement, items, sounds, view)

## Status: audit written (docs/CSGO_AUDIT.md), sounds exported, house.js values changed; sound.js rewrite, game.js/server.js item wiring, CS-only cleanup and tests still to do.

## Done (with how it was verified)
- `tools/cvars.py`: reads cvar defaults from the CS:GO dlls (`python tools/cvars.py sv_accelerate`, or
  `-- --prefix sv_`). Checked against known values: sv_accelerate 5.5, sv_jump_impulse 301.993377.
- `docs/CSGO_AUDIT.md`: every movement, item, view and sound value, with its source and status.
- `tools/export_sounds.py` writes `web/data/sounds.json` (317 entries, mix groups, surfaces, 304 materials with
  their $surfaceprop) and copies the files to `web/sounds/<path under sound/>` (502 files, 41 MB). It ran clean
  with 0 missing. The missing files were added to `game/manifest.txt` and pulled with tools/extract_game.py
  (scripts/sound_operator_stacks.txt too). The VIEWMODEL names are all in it: Weapon_Knife.Deploy,
  Weapon_Taser.Draw, HEGrenade.Draw, Healthshot.Prepare, Healthshot.Thud, Weapon.WeaponMove1, Weapon.WeaponMove3.
- `web/js/house.js` (RULES section only): CS_MOVEMENT (sensitivity 0.6, walk/crouch as 0.52/0.34 of 250, eye
  duck 46, stamina on), `FALL` + `fallDamage`, ITEMS (draw 1 s, 3 mines), KNIFE (40/25/90 and 65/180, miss/hit
  timing), `knifeHit`, `knifeDamage`, `draw`, `ZEUS` + `zeusDamage`, SHOT (heal at 0.651 s, 6.5 s boost, x0.9
  damage taken), MINE (throw 750, arm 0.3, detonate 0.25). `movementSettings()` ignores its argument (CS only).
  A node smoke test gave: slash 40 then 25, zeus at 190 units 66.3, heal delay 0.651, fall at 800 u/s 52.4.
- vendor cs-movement: defaults are duck hull 54, eye 64/46, jump height 57; `landSpeed`/`landCount` are set on
  landing (CategorizePosition.js) and `jumpCount` on a jump (Jump.js).

## In progress
- `web/js/sound.js`: the rewrite around sounds.json has not started in the file yet (design in Next steps 1).
- game.js still calls `spend(kit, item, t, kind)` and sets `kit.ready` from `itemById(id).draw` itself. That
  works, but it does not yet call `knifeHit`, `draw()`, fall damage, the mine detonate delay, zeus falloff or
  the damage-taken multiplier.
- server.js `attack()` uses `KNIFE[kind].damage` / `.back` (still valid fields), not yet `knifeDamage` (chain 25),
  and flat `ZEUS.damage` instead of `zeusDamage(distance)`.

## Next steps
1. Rewrite web/js/sound.js. `createSound({AudioContext, data})`; `play(name, opts)` takes soundscript names
   unchanged (opts `{pos, entity, local, volume}`; no pos = local 2D sound) and picks the wave, volume, pitch,
   falloff and mix group from sounds.json, with channel stealing per (entity, channel).
   `player(id, pos, onGround, speed, quiet, surface, opts)` plays footsteps: surface is a $surfaceprop or a
   material name, team prefix CT_ (seekers) / T_ (hiders), 300 ms cadence (+100 ms ducked), silent below
   135 u/s, CT_/T_Default.Suit with each step. Also `land(...)`, `jump(...)`, `event(type)` for round music,
   `volume(v)` and `setConvar(name, v)`. Owner defaults: volume 0.416, snd_roundstart/roundend/tensecond/mvp 0,
   deathcamera 0.3. Keep `surfaceOf` exported. Send the signature to the PM.
2. game.js (small edits): surfaceOf -> material path; footsteps with team; landings (fall damage + Land_ sound);
   knife, zeus and mine sounds by soundscript name (Weapon_Knife.Slash/Stab/Hit/HitWall, Weapon_Taser.Single/Hit,
   Survival.BumpMineThrow/SetArmed/PreDetonate/Detonate) for the local player and for others' network events;
   `knifeHit` on a hit; make it CS-only (remove the `cs` checks, the F full-bright key outside CS, the speed
   readout, touch tagging). The VIEWMODEL agent owns the local equip sounds and Healthshot.Prepare/Thud.
3. server.js: CS-only (drop `touchTag` and the `cs` flags), `knifeDamage`, `zeusDamage`, `SHOT.damageTaken`
   during a boost, the mine detonate delay, and a `fall` message that applies `fallDamage`.
4. round.js: remove touch tagging. Rewrite round.test.mjs and server.test.mjs for knife tags. server.test uses its
   made-up map until web/data/seek_house.json exists.
5. Tests: sound.test.mjs (load web/data/sounds.json), items.test.mjs (chained 25, heal at 0.65 s), csmove.
6. Delete tools/copy_assets.py (export_sounds.py replaces it) and update web/vendor/cs-movement/MODIFICATIONS.txt.

## Decisions and findings
See docs/CSGO_AUDIT.md. In short: stamina is ON in CS:GO; fall damage exists ((v - 580) * 100/420); a chained
slash does 25; the eye is at 64 / 46; the Bump Mine has 3 charges, a 750 throw, a 0.3 s arm and a 0.25 s
detonate delay; zeus damage falls off with range. The owner's config.cfg values are this game's defaults (PM).

## Open questions
- Fall damage in hide and seek is implemented as in CS:GO (scale 1). The owner or PM must decide what happens at
  0 hp from a fall (does the hider become a seeker, does the seeker respawn?).
- The Bump Mine push strength and trigger size are not in readable data, and the mines do not stick to walls yet.
- The calc_falloff_curve shape, step cadence and silent-walk threshold are not in readable data.
