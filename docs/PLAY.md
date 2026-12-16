# Playing

    python tools/serve.py [port]            # solo, 127.0.0.1:8000
    npm install                             # once, for matches
    node server/server.js seek_house        # match, then open the printed address in each browser

Server flags: `--port N`, `--lan`, `--hide N`, `--seek N`, `--lobby N`, `--over N` (seconds).
The server trusts the positions clients report: fine for friends, not against cheaters.

Use the full screen button so Ctrl+W cannot close the tab while crouch-walking.

| Key | Action |
|---|---|
| WASD, Shift, Ctrl or C | move, walk, crouch |
| Space or mouse wheel | jump |
| 1 / 2 / 3 / 4 | knife, Zeus, health shot, boost mine |
| Left / right click | slash or use / stab |
| Q, F or I | last item, inspect |
| E | doors and breakable walls |
| Tab | scores |
| R, V | respawn, fly through walls (solo only) |

## Tests

    node test/<name>.test.mjs               # each file
    python test/srcmodel.test.py
    python test/vbsp.test.py

## Rebuild from the game files

    python tools/vbsp.py maps_src/csgo/x/seek_house.bsp seek_house
    python tools/export_models.py
    python tools/copy_assets.py
