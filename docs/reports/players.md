# Players (third-person agents) report

## Status: exporter done and run; animation runtime written (web/js/playeranim.js), being tested; players.js rewrite and network fields not started.

## Done (with how it was verified)
- `tools/export_players.py` (run: `python tools/export_players.py`, ~20 s) writes `web/models/players/`:
  - `ctm_gign.glb`, `tm_phoenix.glb`: body 0 + default gloves, skin 0, base colour (JPEG) + normal map (PNG) from the
    real VTFs (max 1024 px), skinned on all model bones (93 / 86). Bone nodes hold Source local TRS; root node
    `source_to_three` rotates Source (x fwd, y left, z up) to three (-z fwd, y up) and scales 0.0254.
    scene.extras: bones, attachments, animset name.
  - `w_knife_default_ct/t.glb`, `w_eq_taser.glb`, `w_eq_healthshot.glb`, `w_eq_bumpmine.glb`: rigid mesh in the
    space of the player bone they follow (bonemerge): knife, health shot, bump mine -> `weapon_hand_R`; Zeus ->
    `ValveBiped.weapon_bone`. scene.extras.bone.
  - `animset_ct.json/.bin`, `animset_t.json/.bin` (149 sequences, 438 animations, ~4.8 MB data each): every frame of
    the sequences needed (all but rifle/smg/sniper/shotgun/heavy/shield/death/defuse), decoded by `tools/srcanim.py`
    (File.anim_frame), int16 quaternions + float32 positions, constant tracks stored once; JSON has pose params,
    grids, pose keys, weight lists, autolayers, activity modifiers, events, movement distance per cycle.
  - Verified: python check of srcanim poses (idle head at z 64, feet at z 4, faces +x; crouch head 48).
- `web/js/playeranim.js` (no three.js; pure, node-testable): AnimSet/Rig loaders, Source bone setup port
  (CalcAnimation, Studio_LocalPoseParameter with pose keys, CalcPoseSingle with 3-way blend, BlendBones, SlerpBones
  with weight lists + delta/POST, AccumulatePose, AddSequenceLayers) and `PlayerAnimState` (layers, pose params,
  feet yaw, events). Test: `test/players.test.mjs` (being written).

## In progress
- `test/players.test.mjs`: decode/blend sanity, state machine, item sequences, cost of 10 players.

## Next steps
1. Run `node test/players.test.mjs`, fix failures.
2. Rewrite `web/js/players.js`: load agent glb + animset (+ w_ items), per figure clone skeleton (SkeletonUtils),
   PlayerAnimState.update from interpolated snapshot each frame, evaluate -> write bone.position/quaternion,
   object rotation.y = feetYaw (radians), item mesh as child of the bone named in its extras.
   Material: custom lit shader without scene lights (map has none) - ambient-cube style; hook `lightAt(pos)`.
3. Network: game.js send `{...stateMessage(player, epoch), item, da: player.duckFrac, g: player.onGround}`;
   server.js accept/validate (item in ITEMS, da finite 0..1, g boolean), store, include in snapshot players;
   game.js updateFigures passes {o, yaw, pitch, duck: p.da ?? p.duck, ground: p.g, item: p.item}; forward 'act'
   events (id, item, alt) to figure.event('fire', {alt}) and 'hit' to the victim's figure.event('hurt').
4. Browser check on a port 8500-8599, screenshots.

## Decisions and findings (from the game files)
- Agents: `ctm_gign.mdl` includes `animset_ct.mdl`, `tm_phoenix.mdl` includes `animset_t.mdl` (different data).
- items_game.txt player_animation_extension: knife "knife", taser "pistol", healthshot "c4", bumpmine "gren"
  (the animset names that group "grenade"). Movement sequences: move_knife, move (pistol), move_c4, move_grenade.
- Animset pose params: move_yaw (grid keys -180..180, forward N at +-180, W at -90: a_move_runW moves +y = left),
  move_blend_crouch/walk/run (drive autolayers move_*_c/_w/_r), body_yaw +-60, body_pitch +-90 (-90 = up),
  aim_blend_stand_idle/walk/run, aim_blend_crouch_idle/walk (drive <group>_aim_* autolayers), jump_fall, lean_yaw,
  stand, speed, ladder_yaw/speed, strafe_yaw.
- Autolayer flags 0x4000 (AL_POSE) with start=peak=end=0, tail=1: in 2013 SDK code that means full weight; we weigh
  by the pose parameter value (inference, only reading that makes the params work).
- Aim matrix sequences are absolute full-body single frames (legs too); movement weight lists zero the arms and
  give spine 0.8-0.9 -> layer order aim -> action -> adjust -> jump/fall -> land -> move -> lean -> alive loop ->
  flinch (reconstruction; CS:GO's anim state code is not public; the SDK leak is not used).
- Movement distance per cycle (animset_ct): runN 409.8 u / 66 frames @30 (186 u/s), walkN 298.9 u / 90 frames,
  crouchWalkN 204.7 u / 63 frames. Cycle advances by speed / distance.
- Estimates (not from files): duck ease 0.2 s when only a bool is known, feet-follow rate, lean strength,
  land heavy above 580 u/s fall speed.

## Open questions
- Health shot use: the c4 group has no ACT_CSGO_FIRE_PRIMARY sequence; nothing plays (what CS:GO shows is unchecked).
- Knife backstab variants (knife_fire_back*) need the server to say a hit was a backstab at attack time.
- Not done: foot IK / left hand IK (lfoot_lock, lh_ik_driver), procedural bones (head_0_TWIST, pect*), strafe-change
  layer, ladder state (needs a ladder flag from movement), lighting from map ambient cubes (needs runtime data
  from the map export).
