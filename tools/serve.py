"""Serve web/ on localhost, never cached, and save arenas.   usage: python tools/serve.py [port]

GET  /arena-list    names of the saved arenas
POST /save-arena    JSON {name, maps, doorways, spawns[, connectors, removed]}  ->  web/arenas/<name>.json
POST /rename-arena  JSON {name, to}
POST /delete-arena  JSON {name}, moves the file to web/arenas/.trash/
"""
import functools
import json
import os
import re
import sys
import tempfile
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

WEB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'web')
ARENAS = os.path.join(WEB, 'arenas')
NAME = re.compile(r'[a-z0-9_-]+')
MAX_BODY = 1 << 20


def check_name(body, key='name'):
    if not isinstance(body, dict):
        raise ValueError('not an object')
    name = body.get(key)
    if not isinstance(name, str) or len(name) > 64 or not NAME.fullmatch(name):
        raise ValueError('bad name: use a-z 0-9 _ -')
    return name


def arena_path(name, must_exist=True):
    path = os.path.join(ARENAS, name + '.json')
    if must_exist and not os.path.isfile(path):
        raise ValueError(f'no arena {name}')
    return path


def rename_arena(body):
    old, new = check_name(body), check_name(body, 'to')
    source, target = arena_path(old), arena_path(new, False)
    if os.path.exists(target):
        raise ValueError(f'arena {new} already exists')
    os.rename(source, target)


def delete_arena(body):
    """Nothing is erased: the file goes to .trash, under a new name if one is there already."""
    name = check_name(body)
    source = arena_path(name)
    trash = os.path.join(ARENAS, '.trash')
    os.makedirs(trash, exist_ok=True)
    target, stamp = os.path.join(trash, name + '.json'), int(time.time())
    while os.path.exists(target):
        target, stamp = os.path.join(trash, f'{name}.{stamp}.json'), stamp + 1
    os.rename(source, target)


def save_arena(body):
    """Validate and atomically write one arena. Raises ValueError."""
    name = check_name(body)
    maps, doorways, spawns = body.get('maps'), body.get('doorways'), body.get('spawns')
    if not (isinstance(maps, dict) and maps and isinstance(doorways, list) and isinstance(spawns, list)):
        raise ValueError('need maps {}, doorways [], spawns []')
    connectors = body.get('connectors', [])
    if not isinstance(connectors, list):
        raise ValueError('connectors must be a list')
    removed = body.get('removed', {})
    if not (isinstance(removed, dict) and all(
            key in maps and isinstance(ids, list) and all(isinstance(i, str) and len(i) <= 32 for i in ids)
            for key, ids in removed.items())):
        raise ValueError('removed must be {map: [barrier ids]}')
    removed = {key: ids for key, ids in removed.items() if ids}
    text = json.dumps({**({'connectors': connectors} if connectors else {}), 'maps': maps, 'doorways': doorways, 'spawns': spawns, **({'removed': removed} if removed else {})}, indent=1, allow_nan=False)
    os.makedirs(ARENAS, exist_ok=True)
    handle, temp = tempfile.mkstemp(dir=ARENAS, suffix='.tmp')
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as f:
            f.write(text + '\n')
        os.replace(temp, os.path.join(ARENAS, name + '.json'))
    finally:
        if os.path.exists(temp):
            os.remove(temp)


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def reply(self, code, value):
        data = json.dumps(value).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split('?')[0] != '/arena-list':
            return super().do_GET()
        files = os.listdir(ARENAS) if os.path.isdir(ARENAS) else []
        self.reply(200, sorted(f[:-5] for f in files if f.endswith('.json') and NAME.fullmatch(f[:-5])))

    def do_POST(self):
        action = {'/save-arena': save_arena, '/rename-arena': rename_arena, '/delete-arena': delete_arena}.get(self.path)
        if not action:
            return self.reply(404, {'error': 'not found'})
        # a JSON content type forces a CORS preflight, so other web pages cannot post here
        if self.headers.get_content_type() != 'application/json':
            return self.reply(415, {'error': 'Content-Type must be application/json'})
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            length = -1
        if not 0 < length <= MAX_BODY:
            return self.reply(413, {'error': 'missing or too large body'})
        try:
            action(json.loads(self.rfile.read(length)))
        except ValueError as e:
            return self.reply(400, {'error': str(e)})
        except OSError as e:
            return self.reply(500, {'error': str(e)})
        self.reply(200, {'ok': True})


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f'http://localhost:{port}/')
    ThreadingHTTPServer(('127.0.0.1', port), functools.partial(Handler, directory=WEB)).serve_forever()
