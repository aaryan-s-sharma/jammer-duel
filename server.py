"""Jammer Duel - multiplayer server.

    pip install -r requirements.txt
    python server.py
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import dataclasses
import json
import os
import pathlib
import secrets
import socket
import time

import numpy as np
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

import engine as e

HERE = pathlib.Path(__file__).resolve().parent
LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ"
BURSTS = 2                  # bursts before the roles swap
STINTS = 2 * len(e.LINKS)   # every link is played once from each side
PLAN_FIRST, PLAN_NEXT, REVEAL = 60, 40, 45      # seconds
SCAN_GRACE = 10             # transmitter always gets this long after a scan
MAX_ROOMS = 300
BOTS = {                    # how often each bot plays on instinct, and whether it scans
    "easy": {"name": "Easy bot", "slip": 1, "scan": 0},
    "hard": {"name": "Hard bot", "slip": .2, "scan": .6},
}

rooms = {}


@contextlib.asynccontextmanager
async def lifespan(_):
    task = asyncio.create_task(sweep())
    yield
    task.cancel()


app = FastAPI(lifespan=lifespan)


class Player:
    def __init__(self, name, bot=None):
        name = name if isinstance(name, str) else ""
        self.name = " ".join(name.split())[:16] or "Player"
        self.token = secrets.token_urlsafe(16)
        self.bot = bot
        self.ws = None

    @property
    def online(self):
        return self.bot or self.ws is not None


class Room:
    def __init__(self, code):
        self.code = code
        self.rng = np.random.default_rng()
        self.players = []
        self.phase = "lobby"
        self.changed = asyncio.Event()
        self.task = None
        self.empty_since = None
        self.reset()

    def reset(self):
        self.first = int(self.rng.integers(2))
        # Both players meet the same noise and the same golden channels on a link.
        self.envs = []
        for link in e.LINKS:
            env = e.make_env(link, self.rng)
            self.envs.append([dataclasses.replace(env, gold=e.pick_gold(env, self.rng))
                              for _ in range(BURSTS)])
        self.stint = self.burst = 0
        self.scores = [0, 0]
        self.history = []
        self.report = None
        self.drafts = [None, None]
        self.locked = [False, False]
        self.ready = [False, False]
        self.scan_left = True
        self.scan = None
        self.mixes = {}             # bot strategy per (link, burst)
        self.deadline = 0.0

    # ---- who is who

    @property
    def link_index(self):
        return min(self.stint // 2, len(e.LINKS) - 1)

    @property
    def env(self):
        return self.envs[self.link_index][min(self.burst, BURSTS - 1)]

    @property
    def tx(self):
        return (self.first + self.stint + self.link_index) % 2

    @property
    def jam(self):
        return 1 - self.tx

    def parse(self, i, cfg):
        return e.parse_tx(cfg) if i == self.tx else e.parse_jam(cfg, self.env.link.jam_tokens)

    # ---- what each player may see

    def view(self, i):
        link = self.env.link
        out = {
            "t": "state", "code": self.code, "phase": self.phase, "you": i,
            "names": [p.name for p in self.players],
            "online": [p.online for p in self.players],
            "bots": [bool(p.bot) for p in self.players],
            "scores": self.scores, "history": self.history,
            "links": [l.name for l in e.LINKS],
            "bursts": BURSTS, "stints": STINTS,
        }
        if self.phase in ("plan", "reveal", "over"):
            out.update({
                "id": f"{self.stint}.{self.burst}", "stint": self.stint, "burst": self.burst,
                "linkIndex": self.link_index,
                "link": {"name": link.name, "blurb": link.blurb, "txDb": link.tx_db,
                         "jamDb": link.jam_db, "par": link.par, "cap": e.CAP,
                         "start": link.start},
                "gold": self.env.gold, "goldWorth": e.GOLD, "stealCap": e.STEAL_CAP,
                "noise": list(self.env.noise), "tx": self.tx,
                "budget": e.TX_TOKENS if i == self.tx else link.jam_tokens,
                "draft": self.drafts[i].public(),
                "locked": self.locked, "ready": self.ready,
                "left": max(0, self.deadline - time.monotonic()),
                "scanLeft": self.scan_left,
                "scan": self.scan if i == self.jam else None,
                "scanned": self.scan is not None and i == self.tx,
            })
        if self.phase in ("reveal", "over"):
            out["report"] = self.report     # opponent's settings appear only here
        return out

    async def push(self):
        async def send(i, p):
            if p.ws is None:
                return
            try:
                await asyncio.wait_for(p.ws.send_text(json.dumps(self.view(i))), 5)
            except Exception:
                p.ws = None
        await asyncio.gather(*(send(i, p) for i, p in enumerate(self.players)))

    # ---- match flow

    def start(self):
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(self.run())

    async def wait(self, flags):
        """Until both flags are set or the deadline passes (it can move)."""
        while not all(getattr(self, flags)):
            left = self.deadline - time.monotonic()
            if left <= 0:
                return
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), left)
            except asyncio.TimeoutError:
                pass

    async def run(self):
        self.reset()
        if any(p.bot and BOTS[p.bot]["slip"] < 1 for p in self.players):
            self.study = asyncio.create_task(self.bot_study())
        for self.stint in range(STINTS):
            self.scan_left = True
            self.drafts = [None, None]
            for self.burst in range(BURSTS):
                await self.play_burst()
        self.phase = "over"
        self.ready = [False, False]
        await self.push()

    async def play_burst(self):
        self.locked, self.ready = [False, False], [bool(p.bot) for p in self.players]
        self.scan, self.report = None, None
        if self.drafts[0] is None:
            mod, code, mode = e.LOADOUTS[self.env.link.start]
            start = {"mod": mod, "code": code, "mode": mode}
            self.drafts = [self.parse(i, start if i == self.tx else {}) for i in (0, 1)]
        self.phase = "plan"
        self.deadline = time.monotonic() + (PLAN_NEXT if self.burst else PLAN_FIRST)
        bots = [asyncio.create_task(self.bot_turn(i))
                for i, p in enumerate(self.players) if p.bot]
        await self.push()
        await self.wait("locked")
        for b in bots:
            b.cancel()

        tx, jam = self.drafts[self.tx], self.drafts[self.jam]
        result = e.simulate(tx, jam, self.env, self.rng)
        notes, theory = e.debrief(tx, jam, self.env, result, self.rng)
        result.update(tx=tx.public(), jam=jam.public(), notes=notes, theory=theory)
        self.report = result
        self.scores[self.tx] += result["points"]
        self.scores[self.jam] += result["stolen"]
        self.history.append({"stint": self.stint, "burst": self.burst, "tx": self.tx,
                             "points": result["points"], "stolen": result["stolen"]})
        self.phase = "reveal"
        self.deadline = time.monotonic() + REVEAL
        await self.push()
        await self.wait("ready")

    # ---- bot

    async def bot_turn(self, i):
        rng = self.rng
        await asyncio.sleep(rng.uniform(1, 2))
        if i == self.tx:
            self.drafts[i] = self.bot_tx()
            seen = False
            for _ in range(int(rng.integers(6, 16))):
                await asyncio.sleep(1)
                if self.scan and not seen:          # caught: sometimes move, sometimes bluff
                    seen = True
                    await asyncio.sleep(rng.uniform(1, 3))
                    if rng.random() < .55:
                        self.drafts[i] = self.bot_tx()
        else:
            hint = None
            if self.scan_left and rng.random() < self.level["scan"]:
                await asyncio.sleep(rng.uniform(10, 16))
                await self.do_scan()
                hint = self.scan
            else:
                await asyncio.sleep(rng.uniform(6, 14))
            self.drafts[i] = self.bot_jam(hint)
        self.locked[i] = True
        self.changed.set()
        await self.push()

    @property
    def level(self):
        return next(BOTS[p.bot] for p in self.players if p.bot)

    async def bot_study(self):
        """Work out a hard-to-predict strategy for each burst, off the event loop."""
        for k, envs in enumerate(self.envs):
            for n, env in enumerate(envs):
                seed = int(self.rng.integers(2**31))
                self.mixes[k, n] = await asyncio.to_thread(e.solve_mix, env, seed)

    @property
    def mix(self):
        return self.mixes.get((self.link_index, self.burst))

    def bot_tx(self):
        if self.mix is None or self.rng.random() < self.level["slip"]:
            # The easy bot picks any loadout. The hard one's instinct is the sensible one.
            names = list(e.LOADOUTS) if self.level["slip"] == 1 else [self.env.link.start]
            how = e.LOADOUTS[names[self.rng.integers(len(names))]]
            return e.TxConfig(e.random_tx(self.env, self.rng).tokens, *how)
        txs, odds, _, _ = self.mix
        return txs[self.rng.choice(len(txs), p=odds)]

    def bot_jam(self, scan):
        if scan and self.mix:       # jam what it saw, whatever the settings turn out to be
            txs, odds, jams, _ = self.mix
            guesses = [e.TxConfig(tuple(scan), t.mod, t.code, t.mode) for t in
                       (txs[self.rng.choice(len(txs), p=odds)] for _ in range(6))]
            return min(jams, key=lambda j: sum(e.expected_net(t, j, self.env) for t in guesses))
        if self.mix is None or self.rng.random() < self.level["slip"]:
            return e.random_jam(self.env, self.rng)
        _, _, jams, odds = self.mix
        return jams[self.rng.choice(len(jams), p=odds)]

    # ---- player actions

    async def do_scan(self):
        if self.phase != "plan" or not self.scan_left:
            return
        self.scan_left = False
        self.scan = list(self.drafts[self.tx].tokens)
        if not self.players[self.tx].bot:
            self.locked[self.tx] = False        # the target may always react
        self.deadline = max(self.deadline, time.monotonic() + SCAN_GRACE)
        self.changed.set()
        await self.push()

    async def action(self, i, m):
        t = m.get("t")
        if self.phase == "plan" and m.get("id") == f"{self.stint}.{self.burst}":
            if t in ("draft", "lock") and not self.locked[i] and "cfg" in m:
                self.drafts[i] = self.parse(i, m["cfg"])
            if t == "lock":
                self.locked[i] = True
            elif t == "unlock":
                self.locked[i] = False
            elif t == "draft":
                return                          # secret: do not even hint at it
            elif t == "scan" and i == self.jam and not self.locked[i]:
                return await self.do_scan()
            else:
                return
            self.changed.set()
            await self.push()
        elif t == "ready" and self.phase == "reveal" and m.get("id") == f"{self.stint}.{self.burst}":
            self.ready[i] = True
            self.changed.set()
            await self.push()
        elif t == "rematch" and self.phase == "over":
            self.ready[i] = True
            if all(r or p.bot for r, p in zip(self.ready, self.players)):
                self.start()
            else:
                await self.push()


# ------------------------------------------------------------------- sockets

def new_room():
    if len(rooms) >= MAX_ROOMS:
        return None
    while True:
        code = "".join(secrets.choice(LETTERS) for _ in range(4))
        if code not in rooms:
            rooms[code] = Room(code)
            return rooms[code]


async def enter(ws, m):
    """Turn a create / solo / join / resume message into a seat."""
    t, room = m.get("t"), None
    code = m.get("code")
    code = code.strip().upper() if isinstance(code, str) else ""
    if t in ("create", "solo"):
        room = new_room()
        if room is None:
            return None, None, "The server is full. Try again in a few minutes."
        room.players.append(Player(m.get("name")))
        if t == "solo":
            level = m.get("level") if m.get("level") in ("easy", "hard") else "easy"
            room.players.append(Player(BOTS[level]["name"], bot=level))
        i = 0
    elif t == "resume":
        room = rooms.get(code)
        i = next((k for k, p in enumerate(room.players) if not p.bot
                  and p.token == m.get("token")), None) if room else None
        if i is None:
            return None, None, "gone"
    elif t == "join":
        room = rooms.get(code)
        if room is None:
            return None, None, f"No room called {code or '(blank)'}. Check the code with your friend."
        if len(room.players) >= 2:
            return None, None, f"Room {code} already has two players."
        room.players.append(Player(m.get("name")))
        i = 1
    else:
        return None, None, "Unknown request."
    p = room.players[i]
    old, p.ws = p.ws, ws
    if old is not None:
        try:
            await old.close(4000)
        except Exception:
            pass
    room.empty_since = None
    await ws.send_text(json.dumps({"t": "seat", "code": room.code, "token": p.token,
                                   "need": e.NEED}))
    if room.phase == "lobby" and len(room.players) == 2:
        room.start()
    else:
        await room.push()
    return room, i, None


@app.websocket("/ws")
async def socket_loop(ws: WebSocket):
    await ws.accept()
    room = i = None
    try:
        while True:
            try:
                m = json.loads(await ws.receive_text())
            except (ValueError, KeyError):
                continue
            if not isinstance(m, dict):
                continue
            if room is None:
                room, i, err = await enter(ws, m)
                if err:
                    await ws.send_text(json.dumps({"t": "error", "text": err}))
            elif m.get("t") == "ping":
                await ws.send_text('{"t":"pong"}')
            else:
                await room.action(i, m)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        if room is not None and room.players[i].ws is ws:
            room.players[i].ws = None
            await room.push()


async def sweep():
    """Forget rooms that everybody left."""
    while True:
        await asyncio.sleep(20)
        now = time.monotonic()
        for code, r in list(rooms.items()):
            if any(p.ws for p in r.players):
                r.empty_since = None
            elif r.empty_since is None:
                r.empty_since = now
            elif now - r.empty_since > 180:
                if r.task:
                    r.task.cancel()
                rooms.pop(code, None)


@app.get("/info")
async def info():
    """Lets a host who opened localhost still hand out a link that works."""
    return {"lan": lan_ip()}


app.mount("/", StaticFiles(directory=HERE / "static", html=True))


def lan_ip():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("10.255.255.255", 1))    # picks an interface, sends nothing
            return s.getsockname()[0]
        except OSError:
            return "127.0.0.1"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    port = ap.parse_args().port
    print(f"\n  Jammer Duel is running\n"
          f"  On this computer:    http://localhost:{port}\n"
          f"  Same Wi-Fi:          http://{lan_ip()}:{port}\n"
          f"  Stop with Ctrl+C\n")
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning", ws_max_size=8192,
                proxy_headers=True)
