"""Export CS:GO's Panorama HUD files into web/ui so the browser HUD (web/js/panorama.js, hud.js) can load them.

usage: python tools/export_ui.py [csgo folder]
       default csgo folder: $CSGO_DIR, else D:/SteamLibrary/steamapps/common/csgo legacy/csgo

What it writes, all from the game's own files:
    web/ui/panorama/<path>    the layouts (.xml), styles (.css) and scripts (.js) as Valve shipped them, from
                              panorama/code.pbin (tools/pbin.py)
    web/ui/css/<path>.css     each style sheet converted to browser CSS (see convert_css below)
    web/ui/images/<path>      every image the exported files name, from materials/panorama/images in pak01
    web/ui/flash/<path>       item pictures ({images_econ}, resource/flash)
    web/ui/fonts/*.ttf        Stratum2, decoded from panorama/fonts/*.vfont, and fonts.css
    web/ui/strings.json       the English strings (#Token) the layouts and hud.js use, from csgo_english.txt

The layouts to export are LAYOUTS below; the files they include, frame or instantiate follow.
"""
import colorsys
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pbin import Pbin                                                       # noqa: E402
from vpk import VPK                                                         # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'web', 'ui')
DEFAULT_CSGO = os.environ.get('CSGO_DIR', r'D:/SteamLibrary/steamapps/common/csgo legacy/csgo')

# Panorama layouts the game uses (paths under panorama/)
LAYOUTS = [
    'layout/hud/hud.xml',
    'layout/hud/hudhealtharmor.xml',
    'layout/hud/hudteamcounter.xml',
    'layout/hud/hudweaponselection.xml',
    'layout/hud/hudweaponpanel.xml',
    'layout/hud/huddeathnotice.xml',
    'layout/hud/hudwinpanel.xml',
    'layout/hud/hudhinttext.xml',
    'layout/hud/hudalerts.xml',
    'layout/hud/hudchat.xml',
    'layout/hud/hudreticle.xml',
    'layout/hud/hudradar.xml',
    'layout/scoreboard.xml',
    'layout/mainmenu.xml',
    'layout/popups/popup_generic.xml',
    'layout/settings/settings.xml',
    'layout/settings/settings_game.xml',
    'layout/settings/settings_audio.xml',
    'layout/settings/settings_kbmouse.xml',
    'layout/settings/settings_slider.xml',
    'layout/settings/settings_enum.xml',
    'layout/settings/settings_audio_panel.xml',
    'layout/crosshair.xml',
    'layout/crosshairpreview.xml',
]
# style sheets the runtime always needs
STYLES = ['styles/panorama_base.css', 'styles/base.css', 'styles/csgostyles.css', 'styles/gamestyles.css']
# scripts kept as reference for behaviour that hud.js re-implements
SCRIPTS = ['scripts/hud/hudwinpanel.js', 'scripts/scoreboard.js', 'scripts/mainmenu.js']
# images the sheets name that the HUD and menus never show (large map screenshots, videos)
SKIP = ('map_icons/screenshots/', 'videos/')
# images hud.js uses by name (paths under materials/panorama/images/)
IMAGES = [
    'icons/equipment/knife.svg', 'icons/equipment/knife_t.svg', 'icons/equipment/taser.svg',
    'icons/equipment/healthshot.svg', 'icons/equipment/bumpmine.svg',
    'hud/deathnotice/icon-knife_default_ct.png', 'hud/deathnotice/icon-knife_default_t.png',
    'hud/deathnotice/icon-taser.png',
    'icons/ui/elimination.svg', 'icons/ui/health.svg', 'icons/ui/clock.svg', 'icons/ui/timer.svg',
    'icons/ui/info.svg', 'icons/ui/alert.svg', 'icons/ui/settings.svg', 'icons/ui/power.svg',
    'icons/ui/back.svg', 'icons/ui/cancel.svg', 'icons/ui/home.svg', 'icons/ui/play.svg',
    'icons/scoreboard/avatar-CT.png', 'icons/scoreboard/avatar-TERRORIST.png',
]
# econ pictures (paths under resource/flash/)
ECON = ['econ/weapons/base_weapons/weapon_knife.png', 'econ/weapons/base_weapons/weapon_knife_t.png',
        'econ/weapons/base_weapons/weapon_taser.png', 'econ/weapons/base_weapons/weapon_healthshot.png',
        'econ/weapons/base_weapons/weapon_bumpmine.png']
# strings hud.js uses beside those the layouts name
STRINGS = [
    'SFUI_WinPanel_CT_Win', 'SFUI_WinPanel_T_Win', 'SFUI_WinPanel_Round_Draw', 'SFUI_WinPanelProg_Round',
    'SFUI_Notice_Round_Draw', 'SFUI_Notice_CTs_Win', 'SFUI_Notice_Terrorists_Win', 'SFUI_Notice_Target_Saved',
    'SFUI_Notice_Terrorists_Surrender', 'SFUI_WS_GG_AwardNextRound',
    'SFUI_WPNHUD_Knife', 'SFUI_WPNHUD_Taser', 'SFUI_WPNHUD_Healthshot', 'SFUI_WPNHUD_BumpMine',
    'SFUI_WPNHUD_KnifeCT', 'SFUI_WPNHUD_KnifeT',
    'SFUI_CT_Label', 'SFUI_T_Label', 'SFUI_PlayerCount_Alive', 'SFUI_Notice_Match_Will_Start_Chat',
    'SFUI_Scoreboard_Ping', 'SFUI_Scoreboard_Kills', 'SFUI_Scoreboard_Deaths', 'SFUI_Scoreboard_Score',
    'SFUI_Scoreboard_Name', 'SFUI_Notice_Warmup_Has_Ended', 'SFUI_Notice_Round_Start',
    'SFUI_MainMenu_PlayButton', 'SFUI_MainMenu_ExitGame', 'SFUI_MainMenu_ResumeGame', 'SFUI_MainMenu_Settings',
    'SFUI_Settings_Sensitivity', 'SFUI_Settings_Master_Volume', 'SFUI_Settings_Crosshair',
    'SFUI_Settings_FOV', 'SFUI_PauseMenu_ResumeGame', 'SFUI_PauseMenu_ExitGame',
    'SFUI_Notice_Bomb_Defused', 'SFUI_Scoreboard_Title', 'GameUI_Disconnect',
    'Scoreboard_kills', 'Scoreboard_assists', 'Scoreboard_deaths', 'Scoreboard_mvps', 'Scoreboard_score',
    'Scoreboard_money', 'Scoreboard_hsp', 'Scoreboard_kdr', 'Scoreboard_adr',
]

EMPTY = ''


# ---------------------------------------------------------------------------------------------- colours
NAMED = {'white': (255, 255, 255, 1), 'black': (0, 0, 0, 1), 'red': (255, 0, 0, 1), 'green': (0, 128, 0, 1),
         'blue': (0, 0, 255, 1), 'yellow': (255, 255, 0, 1), 'transparent': (0, 0, 0, 0),
         'lightgreen': (144, 238, 144, 1), 'gray': (128, 128, 128, 1), 'grey': (128, 128, 128, 1),
         'orange': (255, 165, 0, 1), 'lime': (0, 255, 0, 1), 'none': (0, 0, 0, 0)}


def parse_color(text):
    """'#rgb', '#rrggbb', '#rrggbbaa', rgb(), rgba() or a name -> (r, g, b, a 0..1), or None."""
    t = text.strip().lower()
    if t in NAMED:
        return NAMED[t]
    m = re.fullmatch(r'#([0-9a-f]{3,8})', t)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = ''.join(c * 2 for c in h)
        if len(h) not in (6, 8):
            return None
        a = int(h[6:8], 16) / 255 if len(h) == 8 else 1
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), a
    m = re.fullmatch(r'rgba?\(([^)]*)\)', t)
    if m:
        parts = [p.strip() for p in m.group(1).split(',')]
        if len(parts) >= 3:
            a = float(parts[3]) if len(parts) > 3 else 1
            return int(float(parts[0])), int(float(parts[1])), int(float(parts[2])), a
    return None


def css_color(c):
    r, g, b, a = c
    return f'rgba({r}, {g}, {b}, {round(a, 3)})'


def hsv_transform(color, h, s, v):
    """Panorama hsv-transform(color, hue degrees, saturation scale, value scale)."""
    r, g, b, a = color
    hh, ss, vv = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
    hh = (hh + h / 360) % 1
    ss, vv = min(1, ss * s), min(1, vv * v)
    r, g, b = colorsys.hsv_to_rgb(hh, ss, vv)
    return round(r * 255), round(g * 255), round(b * 255), a


def split_args(text):
    """Split on commas at depth 0."""
    out, depth, cur = [], 0, ''
    for ch in text:
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
        if ch == ',' and depth == 0:
            out.append(cur.strip())
            cur = ''
        else:
            cur += ch
    if cur.strip():
        out.append(cur.strip())
    return out


def call_spans(text, name):
    """Yield (start, end, inner) for each name( ... ) with balanced parentheses."""
    pos = 0
    while True:
        m = re.search(r'(?<![\w-])' + re.escape(name) + r'\s*\(', text[pos:])
        if not m:
            return
        start = pos + m.start()
        i = pos + m.end()
        depth = 1
        while i < len(text) and depth:
            depth += {'(': 1, ')': -1}.get(text[i], 0)
            i += 1
        yield start, i, text[pos + m.end():i - 1]
        pos = i


def replace_calls(text, name, fn):
    out, last = '', 0
    for start, end, inner in list(call_spans(text, name)):
        out += text[last:start] + fn(inner)
        last = end
    return out + text[last:]


def fix_hsv(value):
    def fn(inner):
        args = split_args(inner)
        c = parse_color(args[0])
        if not c or len(args) < 4:
            return args[0]
        return css_color(hsv_transform(c, float(args[1]), float(args[2]), float(args[3])))
    return replace_calls(value, 'hsv-transform', fn)


def stop_list(args):
    stops = []
    for a in args:
        m = re.fullmatch(r'(from|to|color-stop)\s*\((.*)\)', a.strip(), re.S)
        if not m:
            continue
        kind, inner = m.group(1), m.group(2)
        if kind == 'from':
            stops.append(f'{inner.strip()} 0%')
        elif kind == 'to':
            stops.append(f'{inner.strip()} 100%')
        else:
            pos, col = split_args(inner)[:2]
            pos = pos.strip()
            pct = pos if pos.endswith('%') else f'{float(pos) * 100:g}%'
            stops.append(f'{col.strip()} {pct}')
    return ', '.join(stops)


def pct(v):
    v = v.strip()
    return float(v[:-1]) / 100 if v.endswith('%') else float(re.sub(r'px$', '', v)) / 100


def gradient(inner):
    """Panorama gradient( linear|radial, ... ) -> a CSS gradient."""
    args = split_args(inner)
    kind = args[0].strip()
    if kind == 'linear':
        (x1, y1), (x2, y2) = [a.split() for a in args[1:3]]
        dx, dy = pct(x2) - pct(x1), pct(y2) - pct(y1)
        angle = math.degrees(math.atan2(dx, -dy)) % 360
        return f'linear-gradient({angle:g}deg, {stop_list(args[3:])})'
    if kind == 'radial':
        cx, cy = args[1].split()
        rx, ry = args[3].split() if len(args) > 3 else ('50%', '50%')
        return f'radial-gradient(ellipse {rx} {ry} at {cx} {cy}, {stop_list(args[4:])})'
    return 'none'


# ---------------------------------------------------------------------------------------------- CSS
FONT_NAMES = {
    'stratum2': 'Stratum2', 'forcestratum2': 'Stratum2', 'stratum2bold': '"Stratum2 Bold"',
    'stratum2 bold': '"Stratum2 Bold"', 'stratum2 monodigit': '"Stratum2 Regular Monodigit"',
    'stratum2 regular monodigit': '"Stratum2 Regular Monodigit"',
    'stratum2 bold monodigit': '"Stratum2 Bold Monodigit"', 'notosans': '"Noto Sans", sans-serif',
    'arial unicode ms': '"Noto Sans"', 'arial': 'Arial', "noto sans": '"Noto Sans", sans-serif',
    'noto sans extcond': '"Noto Sans", sans-serif', 'motiva sans': 'sans-serif',
    'courier new': '"Courier New", monospace', 'courier': 'monospace', 'notomono-regular': 'monospace',
}
WEIGHTS = {'thin': '100', 'light': '300', 'normal': '400', 'regular': '400', 'medium': '500',
           'semi-bold': '600', 'semibold': '600', 'demi-bold': '600', 'bold': '700', 'heavy': '800',
           'black': '900'}
OVERFLOW = {'squish': 'visible', 'noclip': 'visible', 'clip': 'hidden', 'scroll': 'auto'}
FLOW = {'right': 'row', 'down': 'column', 'left': 'row-reverse', 'up': 'column-reverse'}
ALIGN = {'left': 'start', 'top': 'start', 'center': 'center', 'middle': 'center', 'right': 'end',
         'bottom': 'end'}
BLEND = {'additive': 'plus-lighter', 'srgbadditive': 'plus-lighter', 'screen': 'screen',
         'multiply': 'multiply', 'normal': 'normal', 'opaque': 'normal'}
TRANSITION = {'position': '--x, --y', 'x': '--x', 'y': '--y', 'brightness': '--br',
              'margin': '--mt, --mr, --mb, --ml', 'margin-top': '--mt', 'margin-right': '--mr',
              'margin-bottom': '--mb', 'margin-left': '--ml',
              'saturation': '--sat', 'contrast': '--con', 'blur': '--blur', 'wash-color': '--wash',
              'wash-color-fast': '--wash', 'pre-transform-scale2d': 'scale',
              'pre-transform-rotate2d': 'rotate', 'img-shadow': '--ish', 'visibility': None}
FILTER = '--filt: brightness(var(--br)) saturate(var(--sat)) contrast(var(--con)) hue-rotate(var(--hue)) ' \
         'drop-shadow(var(--ish)) blur(var(--blur))'
DROP = {'sound', 'sound-out', 'sound-trans', 'tooltip-position', 'tooltip-body-position', 'align', 'z',
        'background-img-opacity', 'texture-sampling', 'clip', 'context-menu-position', 'context-menu-body-position',
        'tooltip-arrow-position', 'ui-scale-x', 'ui-scale-y', 'text-overflow-shrink', 'perspective',
        'perspective-origin', '-s2-mix-blend-mode-children', 'line-height-mode'}


class Converter:
    """Panorama CSS -> browser CSS for the layout model in web/ui/panorama-base.css."""

    def __init__(self, url_for):
        self.url_for = url_for           # 'file://{images}/x.svg' -> URL relative to the output sheet
        self.images = set()              # image paths the sheets reference ('{images}/...' form)
        self.defines = {}

    def strip_defines(self, text):
        def grab(m):
            self.defines[m.group(1)] = m.group(2).strip()
            return ''
        return re.sub(r'@define\s+([\w-]+)\s*:\s*([^;]*);', grab, text)

    def subst(self, value):
        for _ in range(4):
            changed = False
            for name in sorted(self.defines, key=len, reverse=True):
                pattern = r'(?<![\w#.-])' + re.escape(name) + r'(?![\w-])'
                if re.search(pattern, value):
                    value = re.sub(pattern, lambda m: self.defines[name], value)
                    changed = True
            if not changed:
                break
        return value

    def urls(self, value):
        def fn(m):
            raw = m.group(1).strip().strip('"\'').strip()
            self.images.add(raw)
            return f'url("{self.url_for(raw)}")'
        return re.sub(r'url\(\s*([^)]*)\)', fn, value)

    # ------------------------------------------------------------------ selectors
    def selector(self, sel):
        out = []
        for part in split_args(sel):
            conv = self.one_selector(part)
            if conv:
                out.append(conv)
        return ', '.join(out)

    @staticmethod
    def one_selector(sel):
        pseudo = {'selected': '[selected]', 'descendantfocus': ':focus-within', 'disabled': '[disabled]',
                  'activationdisabled': '[disabled]', 'enabled': ':not([disabled])', 'hover': ':hover',
                  'active': ':active', 'focus': ':focus', 'first-child': ':first-child',
                  'last-child': ':last-child', 'parentdisabled': '[disabled]'}
        out, i, start = '', 0, True
        while i < len(sel):
            ch = sel[i]
            if ch in ' \t\r\n>+~,':
                out += ch
                start = True
                i += 1
                continue
            if ch == ':':
                m = re.match(r':+([\w-]+)(\([^)]*\))?', sel[i:])
                name = m.group(1).lower()
                if name == 'not' and m.group(2):
                    out += ':not(' + Converter.one_selector(m.group(2)[1:-1]) + ')'
                elif name in ('nth-child', 'nth-last-child') and m.group(2):
                    out += f':{name}{m.group(2)}'
                elif name in pseudo:
                    out += pseudo[name]
                else:
                    return ''                 # a state browsers do not have: drop this selector
                i += m.end()
                start = False
                continue
            if ch in '.#[':
                m = re.match(r'[.#][\w-]+|\[[^\]]*\]', sel[i:])
                # Panorama ids do not care about case (scoreboard.css styles #scoreboard for id="Scoreboard");
                # panorama.js lower-cases ids in the page as well
                out += m.group(0).lower() if ch == '#' else m.group(0)
                i += m.end()
                start = False
                continue
            m = re.match(r'[\w-]+|\*', sel[i:])
            if not m:
                out += ch
                i += 1
                continue
            word = m.group(0)
            if start and word[0].isupper():
                word = 'p-' + word.lower()
            out += word
            i += m.end()
            start = False
        return out.strip()

    # ------------------------------------------------------------------ declarations
    def declarations(self, body, keyframe=False):
        out = []
        for decl in split_decls(body):
            if ':' not in decl:
                continue
            prop, value = decl.split(':', 1)
            prop, value = prop.strip().lower(), self.subst(value.strip())
            value = fix_hsv(value)
            try:
                out += self.declaration(prop, value)
            except (ValueError, IndexError):
                out.append(f'/* {prop}: {value} */')
        if any(d.startswith(('--br', '--sat', '--con', '--ish', '--blur', '--hue')) for d in out):
            out.append(FILTER)
        return out

    def declaration(self, prop, value):
        v = value
        low = v.lower()
        if prop in DROP:
            return []
        if prop in ('width', 'height', 'min-width', 'min-height', 'max-width', 'max-height'):
            if low == 'fit-children':
                return [f'{prop}: auto']
            m = re.fullmatch(r'fill-parent-flow\(\s*([\d.]+)\s*\)', low)
            if m:
                axis = 'width' if 'width' in prop else 'height'
                return [f'--fpf-{axis}: {m.group(1)}', f'{prop}: 100%', f'min-{axis}: 0']
            m = re.fullmatch(r'(width|height)-percentage\(\s*([\d.]+)%\s*\)', low)
            if m:
                ratio = float(m.group(2)) / 100
                return [f'aspect-ratio: {1 / ratio:g}' if prop == 'height' else f'aspect-ratio: {ratio:g}',
                        f'{prop}: auto']
            return [f'{prop}: {v}']
        if prop == 'flow-children':
            word = low.split('-')[0]
            if word == 'none':
                return ['--disp: grid']
            wrap = ['flex-wrap: wrap'] if 'wrap' in low else []
            return ['--disp: flex', f'flex-direction: {FLOW[word]}', f'--flow: {FLOW[word]}'] + wrap
        if prop == 'horizontal-align':
            return [f'--ha: {ALIGN.get(low, "start")}']
        if prop == 'vertical-align':
            return [f'--va: {ALIGN.get(low, "start")}']
        if prop in ('x', 'y'):
            return [f'--{prop}: {v}']
        # margins and x, y are added up by web/ui/engine.css (x, y count in the parent's fit-children size)
        if prop in ('margin-top', 'margin-right', 'margin-bottom', 'margin-left'):
            return [f'--m{prop[7]}: {v}']
        if prop == 'margin':
            parts = v.split()
            t, r, b, l = (parts * 4)[:4] if len(parts) == 1 else \
                (parts[0], parts[1], parts[0], parts[1]) if len(parts) == 2 else \
                (parts[0], parts[1], parts[2], parts[1]) if len(parts) == 3 else parts[:4]
            return [f'--mt: {t}', f'--mr: {r}', f'--mb: {b}', f'--ml: {l}']
        if prop == 'position':
            parts = v.split()
            return [f'--x: {parts[0]}', f'--y: {parts[1] if len(parts) > 1 else "0px"}']
        if prop == 'visibility':
            return ['--vis: none'] if low == 'collapse' else ['--vis: initial'] if low == 'visible' else []
        if prop in ('wash-color', 'wash-color-fast'):
            c = parse_color(v)
            out = [f'--wash: {css_color(c) if c else v}']
            if c and c[3] >= 0.5:
                out.append(f'--washtext: {css_color(c[:3] + (1,))}')
            elif c:
                out.append('--washtext: initial')
            return out
        if prop == 'brightness':
            return [f'--br: {v}']
        if prop == 'saturation':
            return [f'--sat: {v}']
        if prop == 'contrast':
            return [f'--con: {v}']
        if prop == 'hue-rotation':
            return [f'--hue: {v}']
        if prop == 'blur':
            m = re.search(r'\(\s*([\d.]+)', v)
            return [f'--blur: {float(m.group(1)) if m else 0:g}px']
        if prop == 'img-shadow':
            return [f'--ish: {shadow(v)}']
        if prop in ('text-shadow', 'text-shadow-fast'):
            return [f'text-shadow: {shadow(v)}']
        if prop == 'box-shadow':
            v = re.sub(r'\bfill\b', '', v).strip()
            parts = [p for p in v.split()]
            nums = [p for p in parts if re.fullmatch(r'-?[\d.]+(px)?', p)]
            # Panorama spread may be a bare number
            v = ' '.join(p + 'px' if re.fullmatch(r'-?[\d.]+', p) else p for p in parts)
            return [f'box-shadow: {v}'] if nums or 'none' in v else []
        if prop == 'background-color':
            # a Panorama gradient is a colour: it replaces a plain one and the other way round, and lies
            # under any background-image (web/ui/engine.css draws --bggrad)
            if 'gradient(' in low:
                return ['background-color: transparent', '--bggrad: ' + replace_calls(v, 'gradient', gradient)]
            return [f'background-color: {v}', '--bggrad: none']
        if prop in ('background-image', 'background'):
            v = replace_calls(self.urls(v), 'gradient', gradient)
            return [f'{prop}: {v}']
        if prop == 'opacity-mask':
            m = re.match(r'(url\([^)]*\))\s*([\d.]+)?', self.urls(v))
            if not m:
                return []
            return [f'mask-image: {m.group(1)}', 'mask-size: 100% 100%', 'mask-repeat: no-repeat']
        if prop == '-s2-mix-blend-mode':
            return [f'mix-blend-mode: {BLEND.get(low, "normal")}']
        if prop == 'overflow':
            return ['overflow: ' + ' '.join(OVERFLOW.get(w, 'visible') for w in low.split())]
        if prop == 'font-family':
            names = []
            for name in split_args(v):
                key = name.strip().strip('"\'').lower()
                names.append(FONT_NAMES.get(key, '"' + name.strip().strip('"\'') + '"'))
            return [f'font-family: {", ".join(dict.fromkeys(names))}']
        if prop == 'font-weight':
            return [f'font-weight: {WEIGHTS.get(low, v)}']
        if prop == 'font-style':
            return ['font-style: italic' if 'italic' in low else f'font-style: {v}']
        if prop == 'text-overflow':
            return ['text-overflow: ellipsis', 'overflow: hidden'] if low == 'ellipsis' else \
                ['text-overflow: clip'] if low in ('shrink', 'clip') else []
        if prop == 'color':
            if 'gradient(' in low:
                inner = next(call_spans(v, 'gradient'))[2]
                m = re.search(r'from\(\s*([^)]*)\)', inner)
                return [f'color: {m.group(1).strip()}'] if m else []
            return [f'color: {v}']
        if prop == 'pre-transform-scale2d':
            parts = split_args(v) if ',' in v else v.split()
            return [f'scale: {" ".join(parts)}']
        if prop == 'pre-transform-rotate2d':
            return [f'rotate: {v}']
        if prop == 'transform':
            v = re.sub(r'rotateZ\(', 'rotate(', v, flags=re.I)
            return [f'transform: {v}']
        if prop == 'transition-property':
            names = []
            for name in split_args(v):
                name = name.strip().lower()
                mapped = TRANSITION.get(name, name)
                if mapped:
                    names.append(mapped)
            names = [n.strip() for name in names for n in name.split(',')]
            return [f'transition-property: {", ".join(dict.fromkeys(names)) or "none"}']
        if prop == 'animation-name':
            return ['animation-name: ' + ', '.join(n.strip().strip('"\'') for n in split_args(v))]
        if prop == 'ui-scale':
            m = re.match(r'([\d.]+)%', v)
            return [f'zoom: {float(m.group(1)) / 100:g}'] if m else []
        if prop == 'border' and re.search(r'\d+(\.\d+)?px', v):
            return [f'border: {v}']
        if prop.startswith('-s2-') or prop.startswith('-'):
            return []
        return [f'{prop}: {v}']

    # ------------------------------------------------------------------ sheets
    def convert(self, text):
        self.defines = dict(self.base_defines) if hasattr(self, 'base_defines') else {}
        text = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
        text = re.sub(r'(?m)^\s*//.*$', '', text)
        text = self.strip_defines(text)
        text = re.sub(r'@import[^;]*;', '', text)
        out, frames_out = [], []
        for head, body in blocks(text):
            if head.startswith('@keyframes'):
                name = head.split(None, 1)[1].strip().strip('"\'')
                frames = []
                for fhead, fbody in blocks(body):
                    frames.append(f'  {fhead} {{ ' + '; '.join(self.declarations(fbody, True)) + '; }')
                frames_out.append(f'@keyframes {name} {{\n' + '\n'.join(frames) + '\n}')
                continue
            if head.startswith('@'):
                continue
            sel = self.selector(head)
            if not sel:
                continue
            decls = self.declarations(body)
            if not decls:
                continue
            out.append(sel + ' {\n  ' + ';\n  '.join(decls) + ';\n}')
        # panorama.js scopes the rules to the panels of the layouts that include the sheet; keyframes stay global
        return '\n'.join(out) + '\n/*@keyframes*/\n' + '\n'.join(frames_out) + '\n'


def shadow(v):
    """Panorama 'x y blur [strength] color' or 'color x y blur [strength]' -> CSS 'x y blur color'."""
    parts = v.replace(',', ' , ').split()
    color = [p for p in parts if not re.fullmatch(r'-?[\d.]+(px)?', p) and p != ',']
    nums = [p for p in parts if re.fullmatch(r'-?[\d.]+(px)?', p)]
    lens = [n if n.endswith('px') else None for n in nums]
    lens = [n for n in lens if n][:3]
    while len(lens) < 3:
        lens.append('0px')
    return f'{" ".join(lens)} {color[0] if color else "#000"}'


def split_decls(body):
    out, depth, cur = [], 0, ''
    for ch in body:
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
        if ch == ';' and depth == 0:
            out.append(cur.strip())
            cur = ''
        else:
            cur += ch
    if cur.strip():
        out.append(cur.strip())
    return out


def blocks(text):
    """Top-level 'head { body }' pairs, with nested braces kept inside body."""
    out, i, n = [], 0, len(text)
    while i < n:
        j = text.find('{', i)
        if j < 0:
            break
        head = text[i:j].strip()
        depth, k = 1, j + 1
        while k < n and depth:
            if text[k] == '{':
                depth += 1
            elif text[k] == '}':
                depth -= 1
            k += 1
        out.append((head, text[j + 1:k - 1]))
        i = k
    return out


# ---------------------------------------------------------------------------------------------- fonts
def decode_vfont(data):
    """VFONT1: a TrueType file xor-chained with a salt stored before the trailing 'VFONT1' magic."""
    if not data.endswith(b'VFONT1'):
        raise ValueError('not a VFONT1 file')
    trick, count = 167, data[-7]
    size = len(data) - 6 - count
    key = trick
    for b in data[size:len(data) - 7]:
        key ^= (b + trick) % 256
    out = bytearray(size)
    for i in range(size):
        c = data[i]
        out[i] = c ^ key
        key = (c + trick) % 256
    return bytes(out)


FONTS = [  # file, family, weight, unicode-range
    ('stratum2light', 'Stratum2', 300, None),
    ('stratum2regular', 'Stratum2', 400, None),
    ('stratum2medium', 'Stratum2', 500, None),
    ('stratum2bold', 'Stratum2', 700, None),
    ('stratum2bold', 'Stratum2 Bold', None, None),
    ('stratum2bold_monodigit', 'Stratum2 Bold Monodigit', None, 'U+0030-003A'),
    ('stratum2bold', 'Stratum2 Bold Monodigit', None, None),
    ('stratum2regular_monodigit', 'Stratum2 Regular Monodigit', None, 'U+0030-003A'),
    ('stratum2regular', 'Stratum2 Regular Monodigit', None, None),
    ('notosans-regular', 'Noto Sans', 400, None),
    ('notosans-bold', 'Noto Sans', 700, None),
]


# ---------------------------------------------------------------------------------------------- strings
def parse_strings(text):
    """KeyValues "Tokens" of csgo_english.txt -> {token lower: text}."""
    out = {}
    for m in re.finditer(r'^\s*"([^"]+)"\s+"((?:[^"\\]|\\.)*)"', text, re.M):
        key, value = m.group(1), m.group(2)
        if key.startswith('[english]'):
            continue
        out.setdefault(key.lower(), value.replace('\\n', '\n').replace('\\"', '"'))
    return out


# ---------------------------------------------------------------------------------------------- main
class Exporter:
    def __init__(self, csgo):
        self.csgo = csgo
        self.code = Pbin(os.path.join(csgo, 'panorama', 'code.pbin'))
        self.pak = VPK(os.path.join(csgo, 'pak01_dir.vpk'))
        self.layouts, self.styles, self.scripts = [], [], []
        self.images, self.econ, self.tokens = set(IMAGES), set(ECON), set(s.lower() for s in STRINGS)
        self.missing = []

    def panorama(self, path):
        return self.code.read('panorama/' + path).decode('utf-8', 'replace')

    def resource(self, src):
        """'file://{resources}/x' -> 'x'."""
        return re.sub(r'^file://\{resources\}/', '', src.strip())

    def collect(self):
        todo = list(LAYOUTS)
        tags = {}
        while todo:
            path = todo.pop(0)
            if path in self.layouts:
                continue
            if 'panorama/' + path not in self.code:
                self.missing.append(path)
                continue
            self.layouts.append(path)
            xml = self.panorama(path)
            for src in re.findall(r'<include\s+src="([^"]+)"', xml):
                src = self.resource(src)
                (self.styles if src.endswith('.css') else self.scripts).append(src)
            for src in re.findall(r'<Frame[^>]*\bsrc="([^"]+)"', xml):
                src = self.resource(src)
                if src.endswith('.xml') and src not in todo and src in LAYOUTS:
                    todo.append(src)
            self.images.update(i.replace('file://{images}/', '') for i in re.findall(r'file://\{images\}/[^"\')\s]+', xml))
            self.econ.update(i.replace('file://{images_econ}/', '') for i in re.findall(r'file://\{images_econ\}/[^"\')\s]+', xml))
            self.tokens.update(t.lower() for t in re.findall(r'"#([A-Za-z0-9_\-]+)"', xml))
        # strings the scripts name ('#Token')
        for script in ('hud.js', 'menu.js'):
            path = os.path.join(ROOT, 'web', 'js', script)
            if os.path.isfile(path):
                with open(path, encoding='utf-8') as f:
                    self.tokens.update(t.lower() for t in re.findall(r"#([A-Za-z][A-Za-z0-9_\-]+)", f.read()))
        self.styles = list(dict.fromkeys(STYLES + self.styles))
        self.scripts = list(dict.fromkeys(self.scripts + SCRIPTS))

    def write(self, rel, data):
        path = os.path.join(OUT, *rel.split('/'))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(data if isinstance(data, bytes) else data.encode('utf-8'))

    def run(self):
        self.collect()
        for path in self.layouts + self.scripts:
            if 'panorama/' + path in self.code:
                self.write('panorama/' + path, self.code.read('panorama/' + path))
            else:
                self.missing.append(path)
        # the defines of csgostyles.css are visible to every sheet that includes it (all HUD sheets do)
        base = Converter(lambda raw: raw)
        base.convert(self.panorama('styles/csgostyles.css'))
        base_defines = dict(base.defines)
        done = []
        while self.styles:
            path = self.styles.pop(0)
            if path in done:
                continue
            done.append(path)
            if 'panorama/' + path not in self.code:
                self.missing.append(path)
                continue
            text = self.panorama(path)
            for src in re.findall(r'@import\s+url\(\s*["\']?([^"\')]+)', text):
                self.styles.append(self.resource(src))
            self.write('panorama/' + path, self.code.read('panorama/' + path))
            out_dir = os.path.dirname('css/' + path)
            conv = Converter(lambda raw, d=out_dir: self.url(raw, d))
            conv.base_defines = base_defines if path != 'styles/csgostyles.css' else {}
            self.write('css/' + path, f'/* converted by tools/export_ui.py from panorama/{path} */\n' + conv.convert(text))
            for raw in conv.images:
                if raw.startswith('file://{images}/'):
                    self.images.add(raw[len('file://{images}/'):])
                elif raw.startswith('file://{images_econ}/'):
                    self.econ.add(raw[len('file://{images_econ}/'):])
        self.copy_images()
        self.fonts()
        self.strings()
        if self.missing:
            print('missing:', ', '.join(sorted(set(self.missing))))
        print(f'{len(self.layouts)} layouts, {len(done)} style sheets, {len(self.images)} images to {OUT}')

    def url(self, raw, out_dir):
        """A Panorama URL -> a URL relative to web/ (panorama.js puts the sheets into the page as <style>)."""
        for prefix, folder in (('file://{images}/', 'images/'), ('file://{images_econ}/', 'flash/'),
                               ('file://{resources}/', 'panorama/')):
            if raw.startswith(prefix):
                return 'ui/' + folder + raw[len(prefix):]
        return raw

    def copy_images(self):
        count = 0
        for rel in sorted(self.images):
            rel = rel.split('?')[0]
            if rel.startswith(SKIP):
                continue
            src = 'materials/panorama/images/' + rel
            if src.lower() in self.pak.entries:
                self.write('images/' + rel, self.pak.read(src))
                count += 1
            elif os.path.isfile(os.path.join(self.csgo, *src.split('/'))):
                with open(os.path.join(self.csgo, *src.split('/')), 'rb') as f:
                    self.write('images/' + rel, f.read())
                count += 1
            elif '{' not in rel:
                self.missing.append(src)
        for rel in sorted(self.econ):
            src = 'resource/flash/' + rel
            local = os.path.join(self.csgo, *src.split('/'))
            if src.lower() in self.pak.entries:
                self.write('flash/' + rel, self.pak.read(src))
            elif os.path.isfile(local):
                with open(local, 'rb') as f:
                    self.write('flash/' + rel, f.read())
            elif '{' not in rel:
                self.missing.append(src)
        return count

    def fonts(self):
        css = ['/* Stratum2 from panorama/fonts/*.vfont, decoded by tools/export_ui.py */']
        written = set()
        for name, family, weight, rng in FONTS:
            if name not in written:
                with open(os.path.join(self.csgo, 'panorama', 'fonts', name + '.vfont'), 'rb') as f:
                    self.write(f'fonts/{name}.ttf', decode_vfont(f.read()))
                written.add(name)
            rule = [f'font-family: "{family}"', f'src: url("ui/fonts/{name}.ttf") format("truetype")']
            # a family with one face serves every weight, so the browser does not embolden it again
            rule.append(f'font-weight: {weight or "100 900"}')
            if rng:
                rule.append(f'unicode-range: {rng}')
            css.append('@font-face { ' + '; '.join(rule) + '; }')
        self.write('fonts/fonts.css', '\n'.join(css) + '\n')

    def strings(self):
        path = os.path.join(self.csgo, 'resource', 'csgo_english.txt')
        with open(path, 'rb') as f:
            raw = f.read()
        text = raw.decode('utf-16') if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else raw.decode('utf-8', 'replace')
        table = parse_strings(text)
        out = {}
        for token in sorted(self.tokens):
            if token in table:
                out[token] = table[token]
        self.write('strings.json', json.dumps(out, indent=0, ensure_ascii=False, sort_keys=True))


if __name__ == '__main__':
    Exporter(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_CSGO).run()
