# HUD agent report

## Status: the Panorama HUD renders correctly in Chrome (preview page); game.js hook-ups and menus are next.

## Done (with how it was verified)
- `tools/pbin.py`: reads `csgo/panorama/code.pbin` ('PAN' + version 2 + 512-byte signature block, then a stored zip
  whose offsets count from file start; Python zipfile reads it as is). Verified: lists 726 files, reads hud.xml.
- `tools/export_ui.py`: writes `web/ui/` from the game files (rerun: `python tools/export_ui.py`):
  - `web/ui/panorama/**` original layouts/styles/scripts (24 layouts, 28 sheets) from code.pbin;
  - `web/ui/css/**` the sheets converted to browser CSS (rules, then a `/*@keyframes*/` marker, then keyframes);
  - `web/ui/images/**` (pak01 `materials/panorama/images`), `web/ui/flash/**` (`resource/flash` econ pictures);
  - `web/ui/fonts/*.ttf` + `fonts.css` (Stratum2, Noto Sans decoded from `.vfont`);
  - `web/ui/strings.json` (English strings the layouts and hud.js name, from `resource/csgo_english.txt`).
  Verified by running it and reading the outputs.
- `web/ui/engine.css` (hand written): the Panorama layout model in CSS (see the comment at its top). x/y and margins
  are margins (so they count in fit-children sizes), gradient background colours are `--bggrad`, every panel is
  its own stacking context (z-index orders siblings only).
- `web/js/panorama.js`: XML parser, layout loader (`mount`), snippets, dialog variables (`setVar`), labels with
  `#Token` localisation, images, progress bars. A layout's sheets apply only inside it: selectors are rewritten to
  `:is(sel):where(.l-<layout>, .l-<layout> *)` (CSS `@scope` cannot match the layout's own top panel). Ids are
  lower-cased (Panorama ids ignore case: scoreboard.css styles `#scoreboard` for `id="Scoreboard"`).
- `web/js/hud.js`: team counter (timer, scores, team pictures, skulls), health/armor, weapon selection rows 1-4
  with counts, weapon panel (count of the active item), death notices, win panel (main row only), alerts, hint
  text, scoreboard (CT/T tables, K/A/D/MVP/score, team pictures as avatars), engine-drawn crosshair from cvars.
  `show(el, false)` sets the visibility property inline (Panorama `panel.visible`), not a class.
- `web/ui/preview.html`: the HUD with fake players. Flags `?board ?win ?hint ?alert ?hp=15 ?item=bumpmine`,
  `?debug=Id1,Id2` (boxes), `&at=x,y;x,y` (painted panels under a point).
- Verified: `node test/hud.test.mjs` prints `hud ok`; headless Chrome screenshots (1920x1080) of the preview with
  each flag: team counter top centre, health bottom left (red at 15), weapon selection and ammo bottom right,
  kill feed top right, win panel, scoreboard, hint, alert all where CS:GO puts them.

## In progress
- Nothing half-done in code. Next is game.js.

## Next steps
1. game.js hook-ups (small edits): call `board.win(winner)` on 'over' events, pass role to `slots`, `kill` with
   `{killer, died, attackerSide, victimSide}`; remove `#dot`, `#hud`, `#flash` uses that the new HUD replaces.
2. Menus: start/join screen and Esc menu in Panorama style (mainmenu.css / settings layouts exported), with
   sensitivity, volume, music volumes, crosshair, viewmodel settings; keep ids `join`, `nick`, `sens`, `volume`,
   `fullscreen`, `settings` working for game.js.
3. Health-shot boost indicator and Zeus recharge display.
4. Keep this report current.

## Decisions and findings
- Panorama px are 1/1080 of screen height: the HUD root is laid out 1080 px tall and scaled (`.p-root`).
- wash-color is a normal blend of the colour over the panel (alpha = weight), done as a gradient over the image,
  masked by the image.
- hsv-transform(color, h, s, v) taken as hue shift degrees, saturation and value multipliers (unverified).
- No Steam avatars: team pictures show (as with cl_hide_avatar_images); scoreboard uses
  `icons/scoreboard/avatar-CT.png` / `avatar-TERRORIST.png` (scoreboard.css classes).
- Money column hidden in the scoreboard (no economy).
- Owner's config (`C:/Program Files (x86)/Steam/userdata/1078807774/730/local/cfg/config.cfg`): crosshair style 4,
  size 1, gap -4, thickness 1, color 5 (255,255,255), alpha 255, usealpha 1, dot 0, T 0, **drawoutline 0** (the file
  sets it; game default is 1), hud_scaling 0.95, cl_hud_color 11 (#d5e286), cl_hud_playercount_showcount 0,
  sensitivity 0.6, volume 0.416, snd_roundstart/roundend/mvp/tensecondwarning volume 0, viewmodel_fov 68,
  offset 2.5/0/-1.5, presetpos 3, cl_righthand 1.
- Game defaults (tools/cvars.py): hud_scaling 0.85, cl_crosshairstyle 2, size 5, gap 1, thickness 0.5.
- Crosshair geometry follows the CS:GO client code as remembered (YRES(x) = x*h/480, static gap = ceil(4*h/1200)
  + cl_crosshairgap); not checkable against the DLL here.

## Open questions
- Values the C++ panels use that are not in the files: weapon selection fade delay (2.5 s chosen), critical health
  threshold (20 chosen).
