# Assets

Not needed any more: every file the game uses comes from the owner's CS:GO install and the Seek House map, and is
extracted into `game/csgo/` by `python tools/extract_game.py` from `game/manifest.txt` (see `HANDOFF.md`).
To use another game file, add its path (or folder, or glob) to the manifest and rerun; gaps are listed in
`game/missing.txt`.

Still wanted from the owner: a screenshot of each item in hand in CS:GO (for comparison of the viewmodels).
