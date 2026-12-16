# CS:GO audit: movement, items, view, sounds

Every value the game uses, checked against CS:GO's own files. Owner: RULES agent. Each value has a status:
- **confirmed**: the code already had the game's value.
- **changed**: the code now has the game's value.
- **design**: this game's own rule, kept on purpose.
- **not checkable**: not in the game's data or in binaries we can read. The source used instead is named.

Sources, most trusted first:
1. Files under `game/csgo/` (items_game.txt, game_sounds*.txt, sound_operator_stacks.txt, soundmixers.txt,
   surfaceproperties_cs.txt, model sequences in .mdl files), and the install's `cfg/*.cfg` and `gamemodes.txt`.
2. Cvar defaults in the binaries. `python tools/cvars.py <cvar ...>` (or `-- --prefix sv_`) reads the
   `ConVar(name, default, flags, help)` registrations in `csgo/bin/server.dll`, `client.dll` and `bin/engine.dll`.
3. Constants in server.dll code. Each function was found through a string it uses, then its float constants
   were read. Addresses are for this install's server.dll (image base 0x10000000).
4. Public Source SDK 2013 behaviour, labelled "SDK". Last resort; "from memory" is noted where it applies.

The owner's own CS:GO config is `C:/Program Files (x86)/Steam/userdata/1078807774/730/local/cfg/config.cfg`
(CS:GO legacy, 2026-03-10). Project policy (PM): the owner's values are this game's defaults, and the game's
defaults are listed next to them.

## Movement (web/js/house.js CS_MOVEMENT, web/vendor/cs-movement)

| Value | Game | Code before | Code now | Status | Source |
|---|---|---|---|---|---|
| sv_accelerate | 5.5 | 5.5 | 5.5 | confirmed | server.dll cvar |
| sv_accelerate_use_weapon_speed | 1 | weapon speed scales max speed | same | confirmed cvar; the accel formula is the vendor's | server.dll cvar |
| sv_airaccelerate | 12 | 12 | 12 | confirmed | server.dll cvar |
| sv_air_max_wishspeed | 30 | 30 (AIR_SPEED_CAP) | 30 | confirmed | server.dll cvar |
| sv_friction | 5.2 | 5.2 | 5.2 | confirmed | server.dll cvar |
| sv_stopspeed | 80 | 80 | 80 | confirmed | server.dll cvar |
| sv_gravity | 800 | 800 | 800 | confirmed | server.dll cvar |
| sv_jump_impulse | 301.993377 | 57 apex in CS_MOVEMENT, vendor default 45 | 57 in both | confirmed (vendor default fixed) | server.dll cvar |
| sv_maxspeed | 320 | - | - | not used (weapon speeds are lower) | server.dll cvar |
| run speed (knife) | 250 | 250 | 250 | confirmed | items_game `melee` "max player speed" |
| zeus speed | 220 | 220 | 220 | confirmed | weapon_taser_prefab |
| health shot speed | 250 | 250 | 250 | confirmed | weapon_healthshot_prefab |
| bump mine speed | 245 | 245 | 245 | confirmed | weapon_bumpmine_prefab |
| walk (shift) | 0.52 x weapon speed | 130 flat | 250 x 0.52 | value confirmed | not in data; public docs (CS_PLAYER_SPEED_WALK_MODIFIER) |
| crouch | 0.34 x weapon speed | 85 | 250 x 0.34 | value confirmed | not in data; public docs (CS_PLAYER_SPEED_DUCK_MODIFIER) |
| stamina | on: sv_staminamax 80, jumpcost .080, landcost .050, recoveryrate 60 | off | on, those values | **changed** | server.dll cvars; no gamemode cfg changes them |
| sv_enablebunnyhopping | 0 | speed clamped to 1.1 x on takeoff | same | confirmed | server.dll cvar |
| sv_autobunnyhopping | 0 | off | off | confirmed | server.dll cvar |
| fall damage | (fall speed - 580) x 100/420 x sv_falldamage_scale (1) | none | `FALL`, `fallDamage` in house.js (wiring in progress) | **changed** (the handoff said none) | server.dll 0x10414917 `subss 580; mulss 0.238095`; sv_falldamage_scale "1" |
| hull | 32x32x72, ducked 54 | 72 / 54 (vendor default 36) | 72 / 54 | confirmed (vendor default fixed) | server.dll g_CSViewVectors at 0x10a521a4 |
| eye height | 64, ducked 46 | 64.09 / 46.04 | 64 / 46 | **changed** | g_CSViewVectors view (0,0,64), duck view (0,0,46) |
| sv_stepsize | 18 | 18 | 18 | confirmed | server.dll cvar |
| sv_standable_normal, sv_walkable_normal | 0.7, 0.7 | 0.7 | 0.7 | confirmed | server.dll cvars |
| sv_maxvelocity | 3500 | 3500 | 3500 | confirmed | server.dll cvar |
| sv_timebetweenducks | 0.4 | 0.4 | 0.4 | confirmed | server.dll cvar |
| duck speed, spam penalty | - | vendor (8/s ideal, penalty 2) | same | not checkable | the vendor cites the cstrike15 source |
| sv_ladder_scale_speed | 0.78 | 0.78 | 0.78 | confirmed | server.dll cvar |
| sv_ladder_dampen, sv_ladder_angle | 0.2, -0.707 | 0.2, -0.707 | same | confirmed | server.dll cvars |
| ladder climb speed | 200 x 0.78 | 200 | 200 | not checkable | SDK MAX_CLIMB_SPEED 200 |
| sv_backspeed | 0.6 | not applied | not applied | not checkable whether CS:GO uses it | server.dll cvar exists |
| water | sv_water_movespeed_multiplier 0.8, sv_wateraccelerate 10, sv_waterfriction 1, sv_water_swim_mode 0 | removed with water.js | none | open: needed only if Seek House has water | server.dll cvars |
| landing slowdown | the stamina landing cost | - | through stamina | changed | as stamina |

## Items

| Value | Game | Code before | Code now | Status | Source |
|---|---|---|---|---|---|
| knife slash damage | 40 first, 25 chained, 90 from behind | 40 / 90 | 40 / 25 / 90 | **changed** (25 added) | server.dll CKnife::SwingOrStab loads 180, 65, 90, 40, 25 (0x105af69b..0x105af6ce) |
| knife stab damage | 65, 180 from behind | 65 / 180 | same | confirmed | same |
| chained slash | 25 when the slash comes within 0.4 s of the knife being ready again | - | `KNIFE.chainWindow` 0.4 | **changed** | 0x105af349: `curtime > m_flNextPrimaryAttack + 0.4` selects 40 |
| knife range | slash 48, stab 32 | 48 / 32 | same | confirmed | 0x105af02e: `mov eax,32; mov ecx,48; cmove` |
| backstab test | dot > 0.475 | 0.475 | same | confirmed | 0x105af5aa comiss 0.475 |
| knife timing | slash: next slash 0.4 miss / 0.5 hit, next stab 0.5. Stab: 1.0 miss / 1.1 hit for both | 0.45 / 1.0 | as the game (`KNIFE`, `knifeHit`) | **changed** | 0x105af374..0x105af3a0: 1.1, 0.5, 0.4, 1.0 |
| knife draw | 1.0 s | 0.5 | 1 | **changed** | v_ct_knife_anim.mdl `draw`, 31 frames at 30 fps |
| zeus damage | 500 x 0.0049^(d/500) | 500 flat | falloff (`zeusDamage`) | **changed** | weapon_taser_prefab damage 500, range modifier 0.0049; the falloff formula is from public CS docs (not checkable here) |
| zeus range | 190 | 190 | 190 | confirmed | weapon_taser_prefab range |
| zeus recharge | -1 (off) in normal modes, 30 in Danger Zone | 30 | 30 | design (matches gamemode_survival.cfg) | mp_taser_recharge_time |
| zeus cycle | 0.15 | 1 | 0.15 | **changed** | statted_item_base cycletime (the taser does not override it) |
| zeus draw | 1.0 s | 0.85 | 1 | **changed** | v_eq_taser.mdl `draw`, 31 frames at 30 fps |
| health shot heal | 50 | 50 | 50 | confirmed | healthshot_health "50" |
| health shot use | inject 1.875 s; heal at the AE_WPN_HEALTHSHOT_INJECT event, cycle 0.347 = 0.65 s | delay 1.5, use 1.9 | 0.651 / 1.875 | **changed** | v_healthshot.mdl `inject` (76 frames at 40 fps); events Healthshot.Prepare 0.053, Thud 0.347, INJECT 0.347 |
| health shot boost | off by default; Danger Zone: 6.5 s, x1.2 speed, x0.9 damage taken | 4 s x1.2 | 6.5 s x1.2, x0.9 taken | **changed** (the design keeps a boost, with the values of the only mode that has one) | healthshot_healthboost_* defaults 0 / 1 / 1; gamemode_survival.cfg 6.5 / 1.2 / 0.9 |
| health shot at full health | allowed | allowed | allowed | confirmed | healthshot_allow_use_at_full "1" (client.dll) |
| health shot recharge 45 s | none in CS:GO | 45 | 45 | design | |
| health shot draw | 1.0 s | 0.85 | 1 | **changed** | v_healthshot.mdl `draw`, 31 frames at 30 fps |
| bump mine charges | 3 | 2 | 3 | **changed** | weapon_bumpmine_prefab primary clip size 3; ammo_grenade_limit_bumpmine 3 |
| bump mine recharge 25 s | none in CS:GO | 25 | 25 | design | |
| bump mine throw speed | 750 | 450 | 750 | **changed** | "throw velocity" 750 |
| bump mine arm delay | 0.3 s | 0.6 | 0.3 | **changed** | sv_bumpmine_arm_delay "0.3" (client.dll) |
| bump mine detonate delay | 0.25 s after it is triggered | 0 | `MINE.detonate` 0.25 (wiring in progress) | changed | sv_bumpmine_detonate_delay "0.25" |
| bump mine fire | 0.5 s | 0.8 | 0.5 | **changed** | v_bumpmine.mdl `fire`, 11 frames at 20 fps |
| bump mine draw | 1.0 s | 0.5 | 1 | **changed** | v_bumpmine.mdl `deploy` |
| bump mine push (up 560, forward 150), trigger radius 36 / height 40 | hard-coded in CBumpMineProjectile | same | same | not checkable | constants 1200, 150, 50 appear in that code (0x105962cd, 0x105963b2), but their use is unclear |
| bump mines stick to walls and ceilings | yes in CS:GO | drop to the floor | same | open | |
| flinch (a hit victim is slowed) | knife 0.3 / 0.3, zeus 0.5 / 0.65 "flinch velocity modifier" | none | none | open (the recovery rate was not found) | items_game |

## View

| Value | Game default | Owner's config | Code now | Status | Source |
|---|---|---|---|---|---|
| sensitivity | 2.5 | 0.6 | 0.6 | **changed** (was 2; PM policy: the owner's value) | client.dll cvar; config.cfg |
| m_yaw, m_pitch | 0.022 | 0.022 | 0.022 | confirmed | client.dll cvars |
| m_rawinput | - | 1 | pointer lock `unadjustedMovement` | confirmed | config.cfg |
| FOV | 90 horizontal at 4:3 | - | vertical 2 atan(0.75) = 73.74 | confirmed | fov_cs_debug "0"; the 4:3 rule is SDK ScaleFOVByWidthRatio |
| viewmodel_fov | 54 | 68 | VIEWMODEL agent | relayed | client.dll; config.cfg |
| viewmodel_offset_x/y/z | 0 / 0 / 0 | 2.5 / 0 / -1.5 | VIEWMODEL agent | relayed | |
| viewmodel_presetpos | 1 | 3 (Classic) | VIEWMODEL agent | relayed | |
| cl_bobamt_lat / vert / lower / cycle | 0.4 / 0.25 / 21 / 0.98 (cfg/default.cfg sets 0.33 / 0.14) | 0.1 / 0.14 / 21 / 0.98 | VIEWMODEL agent | relayed | client.dll, cfg/default.cfg |
| crosshair | - | style 4, size 1, gap -4, thickness 1, white, alpha 255, no dot, no T | HUD agent | relayed | config.cfg |

## Sounds

| Value | Game | Code now | Status | Source |
|---|---|---|---|---|
| entries | game_sounds*.txt and the valve_csgo_01 music kit | web/data/sounds.json (tools/export_sounds.py) | **changed** (was hand-picked files and Kenney sounds) | scripts |
| random wave, volume and pitch ranges, soundlevel, channel | per entry | per entry | changed | scripts |
| distance falloff | operator stacks: update_default uses the soundlevel; CS_update_footsteps 120..1100, atten 0.96, curve 0.7; CS_update_foley; CS_update_physics 120..600; per-entry overrides | per entry in sounds.json | changed; the curve shape inside calc_falloff_curve is not checkable | sound_operator_stacks.txt |
| soundlevel falloff | Source engine gain = 1 / (dist x dist_mult), dist_mult = 10^(snd_refdb/20) / 10^(sndlvl/20) / snd_refdist | same | snd_refdb 60 confirmed (engine.dll); snd_refdist 36 and the formula are Source engine knowledge, from memory | |
| mix groups | Default_Mix: PlayerFootsteps 0.13 (own steps), GlobalFootsteps 1.0, Weapons1 0.7, Physics 0.8, UI 0.2 ... | per entry | changed | soundmixers.txt |
| footsteps by surface | $surfaceprop -> stepleft/stepright; team prefix CT_ / T_; Land_ on landing; CT_/T_Default.Suit with each step | sounds.json surfaces and materials | changed | surfaceproperties_cs.txt, server.dll strings |
| step cadence | SDK: 300 ms running (400 walking), +100 ms ducked, 350 on ladders | sound.js (in progress) | not checkable in the CS:GO binaries; SDK value | SDK baseplayer_shared.cpp |
| silent walking | the walk key and crouching are silent; there is a running threshold | 135 u/s | not checkable exactly; server.dll plays Player.Wade only above 135 | |
| landing sound | sv_min_jump_landing_sound 260 | 260 | changed | server.dll cvar |
| round music | Music.StartRound_0x / StartAction_01 / TenSecCount / WonRound / LostRound (valve_csgo_01) with snd_*_volume | the owner's round start/end/ten-second volumes are 0 | changed | music kit script; config.cfg |
| master volume | volume 1.0 | owner 0.416 | 0.416 default | changed | engine.dll; config.cfg |
