"""Copy the sounds the game plays from maps_src/cs/assets to web/sounds/cs (copyrighted, not committed).

usage: python tools/copy_assets.py
"""
import glob
import os
import shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(ROOT, 'maps_src', 'cs', 'assets')
TARGET = os.path.join(ROOT, 'web', 'sounds', 'cs')

# folder under the assets -> file names without .wav (web/js/sound.js asks for these)
FILES = {
    'items/knife_ct/sounds': ['knife_deploy1', 'knife_slash1', 'knife_slash2', 'knife_stab', 'knife_hit1', 'knife_hitwall1'],
    'items/zeus/sounds': ['taser_draw', 'taser_shoot', 'taser_hit'],
    'items/health_shot/sounds': ['healthshot_prepare_01', 'healthshot_thud_01', 'healthshot_success_01'],
    'items/boost_pad/sounds': ['bumpmine_detonate'],
    'extras/sounds': ['round_start', 'round_end', 'tag', 'teleport', 'crucial_surfacerain_light_loop'],
}


def wanted():
    for folder, names in FILES.items():
        for name in names:
            yield os.path.join(SOURCE, *folder.split('/'), name + '.wav')
    # every numbered footstep: <surface>1.wav, <surface>2.wav, ...
    for path in glob.glob(os.path.join(SOURCE, 'items', 'player', 'footsteps', '*.wav')):
        if os.path.basename(path)[:-4].rstrip('0123456789').isalpha():
            yield path


os.makedirs(TARGET, exist_ok=True)
copied, missing = 0, []
for path in wanted():
    if os.path.isfile(path):
        shutil.copyfile(path, os.path.join(TARGET, os.path.basename(path)))
        copied += 1
    else:
        missing.append(os.path.relpath(path, SOURCE))
print(f'{copied} sounds copied to {os.path.relpath(TARGET, ROOT)}')
for name in missing:
    print('missing:', name)
