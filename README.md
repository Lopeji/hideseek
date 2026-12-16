# Hide and seek

A browser hide-and-seek game, humans against humans, on the Seek House map.

    python tools/serve.py            # solo: http://localhost:8000/
    node server/server.js seek_house # match; add --lan for your network

Controls and tests: [docs/PLAY.md](docs/PLAY.md). State and rules for agents: [docs/HANDOFF.md](docs/HANDOFF.md).

Movement is [8liam/cs-movement](https://github.com/8liam/cs-movement) in `web/vendor/cs-movement/`
(Apache-2.0; keep its LICENSE and NOTICE, and list changes in MODIFICATIONS.txt).
