# Viewmodel agent report

## Status: decoder + export done and tested; viewmodel.js rewrite (Source placement, bob, lag, sequences, bonemerge) in progress

## Done (with how it was verified)
- `tools/srcanim.py`: Source animation decoder, reusable (API documented at the top). Handles mstudioseqdesc/animdesc,
  sections, `.ani` animblocks, RLE `mstudioanim_t` (raw/anim rot+pos, Quaternion48/64, per-bone delta), CS:GO
  `STUDIO_FRAMEANIM` with `Quaternion48S`, `$includemodel` merge (CStudioHdr rules: first name wins unless
  STUDIO_OVERRIDE), bone remap by name, blend grids with pose parameters, activities + weights, events (old numeric
  and new named), autolayers, activity modifiers, fractional frames (QuaternionBlend + lerp), delta layering
  (`add_delta`), weighted activity pick, quat-interp/aim-at-bone procedural bones (twist/jiggle not applied).
  CLI: `python tools/srcanim.py <mdl>` lists bones/sequences/events.
  - Quaternion48S layout found from the data: top bits of the first two shorts = index of the FIRST stored
    component; the others follow; the dropped (largest) one is at (first+3)%4, sign in the third short's top bit.
    Verified by continuity: with the wrong layouts every sequence had 175-180 deg jumps between frames.
- `tools/export_models.py` rewritten (items only; the old procedural hands/players code is gone, players have
  `tools/export_players.py`). Output in `web/models/`: `v_knife_ct`, `v_knife_t`, `v_taser`, `v_healthshot`,
  `v_bumpmine` (all sequences as glTF animations named by sequence label, extras: activity, actweight, fps, frames,
  duration, looping, snap, fadein/out, events), `v_arms_ct`, `v_arms_t` (glove + sleeve on the glove skeleton in
  its idle pose, for runtime bone merge), `w_*` world models, `items.json` summary. Real textures (base, normal
  with green flipped, roughness/metal derived from phong exponent/mask/albedotint).
  glTF layout: node `source` = Source->glTF rotation + 0.0254 scale; bone nodes hold raw Source locals. The glTF
  frame is camera space (eye at origin, -z forward), i.e. Source viewmodel placement.
- `test/srcanim.test.py` (11 tests, pass): every frame of every viewmodel sequence decodes; motion continuous;
  fractional frames; loops close (healthshot/bumpmine idle); knife stays in the hand (relative transform constant);
  include-model merge, activities, weights (idle1 3 : idle2 1), events, SNAP flag; weighted pick ratio; exported
  glb + bonemerged glove touches the knife mesh (< 1 cm) through draw/idle/light/heavy for CT and T; idle hand is
  in front/right/below. `test/gltfeval.py` = tiny glTF evaluator + bonemerge used by the tests.
- `test/srcmodel.test.py` retargeted to `game/csgo` (5 tests, pass).
- Also smoke-tested srcanim on `tm_phoenix`/`ctm_gign` (+ animset_*): 274 sequences decode, no jumps, head z 63.7 at idle.
- Renders (software, scratch) of knife idle looked like CS:GO at viewmodel_fov 68.

## In progress
- `web/js/viewmodel.js`: full rewrite (not started in file yet; old file still the hand-keyframed version and still
  references old ids `knife_ct` etc. and files `web/models/knife_ct.glb` that no longer exist -> it currently loads
  nothing and warns). Plan below.

## Next steps
1. Rewrite `web/js/viewmodel.js`: load `v_*.glb` + `v_arms_{ct,t}.glb`; runtime bonemerge (arm bone with a weapon
   bone of the same name copies its matrixWorld; others = parent.matrixWorld * local); separate scene/camera with
   vertical FOV derived from viewmodel_fov (horizontal at 4:3): vfov = 2*atan(tan(fov/2)*3/4) (68 -> 53.67 deg);
   depth cleared before drawing (never clips walls); place `source` group at eye with view angles + offsets
   (x right, y forward, z up, units) + bob (CS:GO CalcViewmodelBob/AddViewmodelBob) + lag (CalcViewModelLag) +
   cl_righthand mirror; sequence playback by activity with actweight random pick, crossfade = old sequence fadeout
   unless new one has SNAP, events -> opts.sound(name) / opts.onEvent; idle after one-shot ends.
   API kept compatible with game.js: createViewModel(THREE, GLTFLoader, {sound}), equip(id), play(action),
   render(renderer, aspect, dt, speed, onGround) + new setView(yaw,pitch) for lag, setTeam('ct'|'t'), setLight.
2. game.js small edits: pass `{ sound: n => sound.play(n) }`; remove equip sounds 'draw'/'zeusdraw'/'mine' and the
   timed 'shotthud' (PM decision: first-person item sounds come from anim events); viewId -> new ids.
3. Browser check on a port 83xx, screenshots of each item.

## Decisions and findings (values, sources)
- Arms (client.dll `s_playerViewmodelArmConfigs`, pointers resolved from the PE): ctm_gign -> glove
  `v_glove_hardknuckle_blue.mdl`, sleeve `v_sleeve_gign.mdl`, skintone 0; tm_phoenix -> glove
  `v_glove_fullfinger.mdl`, no sleeve, skintone 0. (items_game ct_gloves=hardknuckle / t_gloves=fingerless are
  econ defaults; the legacy agent table is what the client uses with default gloves.) Added
  `models/weapons/v_models/arms/glove_fullfinger/` to game/manifest.txt and extracted.
- Owner's config (PM, from userdata config.cfg) = this game's defaults: viewmodel_fov 68, offset 2.5/0/-1.5,
  presetpos 3, cl_righthand 1, cl_bob_lower_amt 21, cl_bobamt_lat 0.1, cl_bobamt_vert 0.14, cl_bobcycle 0.98,
  viewmodel_recoil 1. Game defaults (client.dll ConVar ctors): viewmodel_fov 54, offsets 0, presetpos 1,
  cl_bobamt_lat 0.4, vert 0.25, cl_bob_lower_amt 21, cl_bobcycle 0.98, cl_bobup 0.5, cl_wpn_sway_scale 1.6,
  cl_wpn_sway_interp 0.1, cl_use_new_headbob 1, cl_viewmodel_shift_left_amt 1.5, right 0.75.
- Sequences (from the .mdl): knife (both teams, via v_ct_knife_anim / v_t_knife_anim): draw 1.0 s (ACT_VM_DRAW),
  idle1 w3 / idle2 w1 (ACT_VM_IDLE), light_miss1/2 (ACT_VM_MISSCENTER), light_hit1/2 (ACT_VM_HITCENTER),
  light_backstab/2 (ACT_VM_SWINGHIT), heavy_miss1 (ACT_VM_MISSCENTER2), heavy_hit1 (ACT_VM_HITCENTER2),
  heavy_backstab (ACT_VM_SWINGHARD), all attacks 36 frames @30 = 1.167 s, SNAP; lookat01 (inspect, no activity)
  6.2 s. Taser: idle, shoot1 0.4 s (PRIMARYATTACK), draw 1.0 s. Healthshot: draw 1.0 s, idle loop 6.67 s,
  inject 1.875 s @40fps (PRIMARYATTACK) with AE_WPN_HEALTHSHOT_INJECT at 0.65 s. Bump mine: idle loop, deploy 1.0 s
  (ACT_VM_DRAW), fire 0.5 s @20 fps (PRIMARYATTACK).
- Sound events: Weapon_Knife.Deploy, Weapon_Taser.Draw, HEGrenade.Draw, Healthshot.Prepare (0.10 s),
  Healthshot.Thud (0.65 s), Weapon.WeaponMove1 (0.07 s) / Weapon.WeaponMove3 (5.10 s) in lookat01.
- PM decisions: sound.play takes soundscript names; first-person item sounds come from anim events (remove the
  game.js equip/thud calls); RULES agent owns SHOT.delay (told 0.65 s).

## Open questions
- CS:GO knife inspect: plays sequence 'lookat01' by name (no activity) - not verified from code.
- cl_bob_lower_amt formula and CS:GO's exact new-headbob code were not readable without a disassembler (installing
  capstone was blocked by auto mode); using the SDK CalcViewmodelBob with cl_bobamt_* multipliers.
- Browser lighting/phong differs from Source (no envmap/rimlight/phong warp); materials are approximations.
- `_inspect` knife models (single bind frame) are not exported; they are for the menu.
