"""Jammer Duel - signal engine.

Everything that decides a burst lives here, and nothing here is scripted:
random bits are coded, mapped to a constellation, hit with Gaussian noise plus
whatever the jammer transmitted, demodulated, decoded and checked per packet.

Power is in linear units relative to a reference noise floor of 0 dB.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

CHANNELS = 8
TX_TOKENS = 12
PULSE_DUTY = 0.25       # pulsed jamming: on 1/4 of the time at 4x the power

SYMBOLS = 672           # symbols sent on each channel per burst
SLOT = 7                # symbols per jamming time slot
PACKET = 84             # coded bits per packet; one wrong bit loses the packet

GOLD = 3                # the golden channel is worth this much, to whoever wins it
STEAL_CAP = 100         # most points a jammer can steal in one burst
CAP = 250               # most points one burst can score, so no single gamble decides a match

MODS = {"BPSK": 1, "QPSK": 2, "16QAM": 4, "64QAM": 6}
CODES = {"none": 84, "hamming": 48, "rep3": 28}   # data bits per packet
MODES = ("multiplex", "spread")
JAM_MODES = ("continuous", "pulsed")

# Ready-made settings, so nobody needs to know the theory to play.
LOADOUTS = {
    "Sprint": ("16QAM", "none", "multiplex"),
    "Cruise": ("16QAM", "hamming", "multiplex"),
    "Tank": ("QPSK", "rep3", "multiplex"),
    "Swarm": ("QPSK", "hamming", "spread"),
}


@dataclass(frozen=True)
class Link:
    """One stretch of the match. Distances decide how strong each side is."""
    name: str
    blurb: str
    tx_db: float        # received power of one transmit token
    jam_db: float       # received noise power of one jamming token
    jam_tokens: int
    par: int            # bits delivered when both sides play well = 100 points
    start: str = "Cruise"   # the loadout a new player is given here


LINKS = [
    Link("Open field", "Strong signal, weak jammer. Go fast, but not greedy.", 19, 10, 8, 7350, "Cruise"),
    Link("Long haul", "The signal fades with distance. Every decibel counts.", 13, 14, 8, 1545, "Tank"),
    Link("Jammer next door", "The jammer is parked outside. Just get something through.", 12, 16, 10, 665, "Swarm"),
]


@dataclass(frozen=True)
class Env:
    link: Link
    noise: tuple        # noise floor per channel, dB
    gold: int = -1      # the channel worth triple this burst (-1: none)


@dataclass(frozen=True)
class TxConfig:
    tokens: tuple
    mod: str = "QPSK"
    code: str = "none"
    mode: str = "multiplex"

    def public(self):
        return {"tokens": list(self.tokens), "mod": self.mod,
                "code": self.code, "mode": self.mode}


@dataclass(frozen=True)
class JamConfig:
    tokens: tuple
    mode: str = "continuous"

    def public(self):
        return {"tokens": list(self.tokens), "mode": self.mode}


def _clean_tokens(raw, budget):
    """Never trust the browser: force 8 whole, non-negative numbers in budget."""
    out, left = [], budget
    raw = raw if isinstance(raw, list) else []
    for i in range(CHANNELS):
        v = raw[i] if i < len(raw) else 0
        v = v if isinstance(v, int) and not isinstance(v, bool) else 0
        v = max(0, min(v, left))
        left -= v
        out.append(v)
    return tuple(out)


def parse_tx(d):
    d = d if isinstance(d, dict) else {}

    def pick(key, allowed, default):
        v = d.get(key)
        return v if isinstance(v, str) and v in allowed else default

    return TxConfig(_clean_tokens(d.get("tokens"), TX_TOKENS),
                    pick("mod", MODS, "QPSK"),
                    pick("code", CODES, "none"),
                    pick("mode", MODES, "multiplex"))


def parse_jam(d, budget):
    d = d if isinstance(d, dict) else {}
    m = d.get("mode")
    return JamConfig(_clean_tokens(d.get("tokens"), budget),
                     m if isinstance(m, str) and m in JAM_MODES else "continuous")


def make_env(link, rng):
    """Noise floor (dB) per channel: a few quiet channels, a few bad ones."""
    levels = np.array([-4, -3, -1, 0, 1, 2, 4, 6], dtype=float)
    levels += rng.uniform(-1, 1, CHANNELS)
    rng.shuffle(levels)
    return Env(link, tuple(round(float(v), 1) for v in levels))


def pick_gold(env, rng):
    """Any channel but the two noisiest, so the bait is always worth a thought."""
    return int(rng.choice(np.argsort(env.noise)[:6]))


def lin(db):
    return 10 ** (np.asarray(db, dtype=float) / 10)


def to_db(x):
    return 10 * math.log10(max(float(x), 1e-12))


# ---------------------------------------------------------------- modulation

def _gray_pam(bits):
    """Gray-coded PAM levels for the last axis of bits (1, 2 or 3 bits)."""
    n = bits.shape[-1]
    binary = np.bitwise_xor.accumulate(bits, axis=-1)
    idx = (binary * (1 << np.arange(n - 1, -1, -1))).sum(-1)
    return 2 * idx - (2 ** n - 1)


def _pam_bits(x, n):
    idx = np.clip(np.round((x + (2 ** n - 1)) / 2), 0, 2 ** n - 1).astype(int)
    gray = idx ^ (idx >> 1)
    return (gray[..., None] >> np.arange(n - 1, -1, -1)) & 1


def _scale(b):
    """Factor that makes the average symbol energy 1."""
    return 1.0 if b == 1 else math.sqrt(2 * (2 ** b - 1) / 3)


def modulate(bits, b):
    s = bits.reshape(-1, b)
    if b == 1:
        return (2.0 * s[:, 0] - 1).astype(complex)
    h = b // 2
    return (_gray_pam(s[:, :h]) + 1j * _gray_pam(s[:, h:])) / _scale(b)


def demodulate(y, b):
    if b == 1:
        return (y.real > 0).astype(int)
    h, y = b // 2, y * _scale(b)
    return np.concatenate([_pam_bits(y.real, h), _pam_bits(y.imag, h)], 1).reshape(-1)


# -------------------------------------------------------------------- coding

_G = np.array([[1, 0, 0, 0, 1, 1, 0], [0, 1, 0, 0, 1, 0, 1],
               [0, 0, 1, 0, 0, 1, 1], [0, 0, 0, 1, 1, 1, 1]])
_H = np.array([[1, 1, 0, 1, 1, 0, 0], [1, 0, 1, 1, 0, 1, 0], [0, 1, 1, 1, 0, 0, 1]])
_SYNDROME = {tuple(_H[:, i]): i for i in range(7)}
_FLIP = np.full(8, -1)
for _s, _i in _SYNDROME.items():
    _FLIP[_s[0] * 4 + _s[1] * 2 + _s[2]] = _i


def encode(data, code):
    if code == "hamming":
        return (data.reshape(-1, 4) @ _G % 2).reshape(-1)
    return data                     # rep3 repeats symbols, see simulate()


def decode(bits, code):
    if code == "hamming":
        w = bits.reshape(-1, 7).copy()
        syn = (w @ _H.T % 2) @ np.array([4, 2, 1])
        pos = _FLIP[syn]
        rows = np.nonzero(pos >= 0)[0]
        w[rows, pos[rows]] ^= 1
        return w[:, :4].reshape(-1)
    return bits


# ---------------------------------------------------------------- simulation

def _streams(tx):
    """Channels grouped into data streams. Spread = one stream on all of them."""
    active = [c for c in range(CHANNELS) if tx.tokens[c] > 0]
    if not active:
        return []
    return [active] if tx.mode == "spread" else [[c] for c in active]


def _on_gold(tx, chans, env):
    """Gold is only in play when that channel carries its own data, so never when spreading."""
    return tx.mode == "multiplex" and chans == [env.gold]


def _powers(tx, jam, env):
    p = np.array(tx.tokens) * lin(env.link.tx_db)
    n = lin(env.noise)
    j = np.array(jam.tokens) * lin(env.link.jam_db)
    return p, n, j


def simulate(tx, jam, env, rng):
    """Run one burst. Returns a JSON-ready report for the reveal screen."""
    b, data_per_packet = MODS[tx.mod], CODES[tx.code]
    p, n, j = _powers(tx, jam, env)
    nbar = n + j                                    # what the receiver estimates
    packets = SYMBOLS * b // PACKET
    repeat = 3 if tx.code == "rep3" else 1

    slots = SYMBOLS // SLOT
    if jam.mode == "pulsed":
        on = np.zeros(slots)
        on[rng.permutation(slots)[: int(slots * PULSE_DUTY)]] = 1 / PULSE_DUTY
    else:
        on = np.ones(slots)
    pulse = np.repeat(on, SLOT)                     # jam power multiplier in time

    channels = [{"sinr": None, "snr": None, "ok": 0, "packets": 0, "strip": [],
                 "ber": None, "points": []} for _ in range(CHANNELS)]
    stream_reports, total, gold_ok, gold_lost = [], 0, 0, 0

    for chans in _streams(tx):
        data = rng.integers(0, 2, packets * data_per_packet)
        coded = encode(data, tx.code)
        # Coded bits are interleaved so a jamming pulse is smeared over many words.
        order = rng.permutation(coded.size) if tx.code != "none" else np.arange(coded.size)
        unique = modulate(coded if repeat == 3 else coded[order], b)
        # Repetition sends every symbol three times at scattered instants.
        when = rng.permutation(SYMBOLS) if repeat == 3 else np.arange(SYMBOLS)
        sym = np.empty(SYMBOLS, dtype=complex)
        sym[when] = np.repeat(unique, repeat)

        combined = np.zeros(SYMBOLS, dtype=complex)
        weight, seen = 0.0, {}
        for c in chans:
            var = n[c] + j[c] * pulse
            noise_c = rng.normal(size=(SYMBOLS, 2)) @ np.array([1, 1j]) * np.sqrt(var / 2)
            y = math.sqrt(p[c]) * sym + noise_c
            seen[c] = y / math.sqrt(p[c])
            w = math.sqrt(p[c]) / nbar[c]           # maximal-ratio combining
            combined += w * y
            weight += w * math.sqrt(p[c])
        combined /= weight

        if repeat == 3:
            rx = demodulate(combined[when].reshape(-1, 3).mean(1), b)
        else:
            rx = np.empty(coded.size, dtype=int)
            rx[order] = demodulate(combined, b)
        good = (decode(rx, tx.code) == data).reshape(packets, data_per_packet).all(1)
        raw_ber = float(np.mean(rx != coded))
        bits = int(good.sum()) * data_per_packet
        total += bits
        if _on_gold(tx, chans, env):
            gold_ok = bits
            gold_lost = packets * data_per_packet - bits if jam.tokens[env.gold] else 0
        sinr = sum(p[c] / nbar[c] for c in chans)
        stream_reports.append({
            "channels": chans, "sinr": round(to_db(sinr), 1), "ber": raw_ber,
            "ok": int(good.sum()), "packets": packets, "bits": bits,
        })
        pick = rng.permutation(SYMBOLS)[:130]
        for c in chans:
            own = demodulate(seen[c], b).reshape(-1, b)
            wrong = (own != demodulate(sym, b).reshape(-1, b)).any(1)
            channels[c].update(
                snr=round(to_db(p[c] / n[c]), 1), sinr=round(to_db(p[c] / nbar[c]), 1),
                ok=int(good.sum()), packets=packets, ber=raw_ber,
                strip=[int(g) for g in good],
                points=[[round(float(seen[c][k].real), 2), round(float(seen[c][k].imag), 2),
                         int(wrong[k])] for k in pick])

    active = [c for c in range(CHANNELS) if tx.tokens[c] > 0]
    shannon = SYMBOLS * sum(math.log2(1 + p[c] / nbar[c]) for c in active)
    sent = len(stream_reports) * packets * data_per_packet
    pts, stolen = (round(v) for v in score(total, gold_ok, gold_lost, env))
    return {"bits": total, "sent": sent, "points": pts, "stolen": stolen,
            "goldBonus": pts - round(score(total, 0, 0, env)[0]), "shannon": int(shannon),
            "streams": stream_reports, "channels": channels}


# ------------------------------------------------------------ textbook model

def _q(x):
    return 0.5 * math.erfc(x / math.sqrt(2))


def ber(b, snr):
    """Textbook bit error rate for Gray-coded constellations in AWGN."""
    if b == 1:
        return _q(math.sqrt(2 * snr))
    if b == 2:
        return _q(math.sqrt(snr))
    if b == 4:
        a = math.sqrt(snr / 5)
        return .75 * _q(a) + .5 * _q(3 * a) - .25 * _q(5 * a)
    a = math.sqrt(snr / 21)
    return (7 * _q(a) + 6 * _q(3 * a) - _q(5 * a) + _q(9 * a) - _q(13 * a)) / 12


def expected_streams(tx, jam, env):
    """Average bits (delivered, sent) of each data stream, from theory - no random numbers.

    Used by the bot, the debrief and the balance check; tests compare it
    against simulate().
    """
    b, data = MODS[tx.mod], CODES[tx.code]
    p, n, j = _powers(tx, jam, env)
    nbar = n + j
    packets = SYMBOLS * b // PACKET
    states = ([(1 - PULSE_DUTY, 0.0), (PULSE_DUTY, 1 / PULSE_DUTY)]
              if jam.mode == "pulsed" else [(1.0, 1.0)])
    out = []
    for chans in _streams(tx):
        c = np.array(chans)
        num = (p[c] / nbar[c]).sum() ** 2
        den = [(q, (p[c] * (n[c] + j[c] * k) / nbar[c] ** 2).sum()) for q, k in states]
        if tx.code == "rep3":       # average the noise over three looks
            den = [(q1 * q2 * q3, (d1 + d2 + d3) / 9)
                   for q1, d1 in den for q2, d2 in den for q3, d3 in den]
        errs = [(q, ber(b, num / d)) for q, d in den]
        if tx.code == "none":
            slots = PACKET / b / SLOT
            ok = sum(q * (1 - e) ** (SLOT * b) for q, e in errs) ** slots
        else:
            e = sum(q * e for q, e in errs)
            if tx.code == "hamming":
                ok = ((1 - e) ** 7 + 7 * e * (1 - e) ** 6) ** (PACKET // 7)
            else:
                ok = (1 - e) ** data
        out.append((chans, packets * data * ok, packets * data))
    return out


def expected_bits(tx, jam, env):
    return sum(got for _, got, _ in expected_streams(tx, jam, env))


def score(bits, gold_ok, gold_lost, env):
    """(transmitter's points, points the jammer steals). `bits` includes gold_ok."""
    per = 100 / env.link.par
    return (min(CAP, per * (bits + (GOLD - 1) * gold_ok)),
            min(STEAL_CAP, per * GOLD * gold_lost))


def expected_net(tx, jam, env):
    """How far ahead this burst puts the transmitter, on average."""
    bits = ok = lost = 0.0
    for chans, got, sent in expected_streams(tx, jam, env):
        bits += got
        if _on_gold(tx, chans, env):
            ok, lost = got, sent - got if jam.tokens[env.gold] else 0.0
    pts, stolen = score(bits, ok, lost, env)
    return pts - stolen


# ----------------------------------------------------------- strategy sampling

def spread_tokens(chans, budget):
    t = [0] * CHANNELS
    for i in range(budget):
        t[chans[i % len(chans)]] += 1
    return tuple(t)


def _sample_tokens(env, rng, counts, budget):
    """k channels, biased towards quiet ones. Half the time, lean on the gold."""
    k = int(rng.choice(counts))
    score = np.array(env.noise) + rng.normal(0, rng.choice([1, 5, 12]), CHANNELS)
    extra = 0
    if env.gold >= 0 and rng.random() < .5:
        score[env.gold] = -99
        extra = int(rng.integers(0, 5))
    chans = [int(c) for c in np.argsort(score)[:k]]
    t = list(spread_tokens(chans, budget - extra))
    if extra:
        t[env.gold] += extra
    return tuple(t)


def random_tx(env, rng):
    """A plausible transmitter."""
    tokens = _sample_tokens(env, rng, [1, 2, 3, 4, 5, 6, 8], TX_TOKENS)
    mode = "spread" if sum(t > 0 for t in tokens) > 1 and rng.random() < .3 else "multiplex"
    return TxConfig(tokens, str(rng.choice(list(MODS))), str(rng.choice(list(CODES))), mode)


def random_jam(env, rng):
    return JamConfig(_sample_tokens(env, rng, [1, 2, 3, 4, 6, 8], env.link.jam_tokens),
                     str(rng.choice(JAM_MODES)))


def solve_mix(env, seed, n_tx=200, n_jam=80, rounds=3000):
    """Near-optimal random strategies for both sides, by fictitious play:
    each side keeps answering the other's average so far, and the averages settle."""
    rng = np.random.default_rng(seed)
    txs = list({random_tx(env, rng) for _ in range(n_tx)})
    jams = list({random_jam(env, rng) for _ in range(n_jam)})
    M = np.array([[expected_net(t, j, env) for j in jams] for t in txs])
    tx_count, jam_count = np.zeros(len(txs)), np.zeros(len(jams))
    gain, loss = np.zeros(len(txs)), np.zeros(len(jams))
    for _ in range(rounds):
        i, j = int(np.argmax(gain)), int(np.argmin(loss))
        tx_count[i] += 1
        jam_count[j] += 1
        gain += M[:, j]
        loss += M[i]
    return txs, tx_count / rounds, jams, jam_count / rounds


def best_reply(jam, env, rng, tries=25):
    """The best loadout and channels against jamming you already know."""
    quiet = lin(env.noise) + np.array(jam.tokens) * lin(env.link.jam_db)
    order = [int(c) for c in np.argsort(quiet)]
    places = [spread_tokens(order[:k], TX_TOKENS) for k in range(1, 9)]
    places += [random_tx(env, rng).tokens for _ in range(tries)]
    pool = [TxConfig(p, *how) for p in places for how in LOADOUTS.values()]
    values = [expected_net(tx, jam, env) for tx in pool]
    i = int(np.argmax(values))
    return pool[i], values[i]


# ------------------------------------------------------------------- debrief

def _need_table():
    """SNR (dB) where 9 in 10 packets survive steady noise."""
    out = {}
    for mod, b in MODS.items():
        for code, data in CODES.items():
            full = SYMBOLS * b // PACKET * data
            lo, hi = -10.0, 40.0
            for _ in range(40):
                mid = (lo + hi) / 2
                env = Env(Link("", "", mid, 0, 0, 1), (0.0,) * CHANNELS)
                one = TxConfig((1,) + (0,) * 7, mod, code)
                if expected_bits(one, JamConfig((0,) * CHANNELS), env) < .9 * full:
                    lo = mid
                else:
                    hi = mid
            out.setdefault(mod, {})[code] = round(hi, 1)
    return out


NEED = _need_table()
CODE_NAMES = {"none": "no coding", "hamming": "Hamming(7,4)", "rep3": "repeat ×3"}
MOD_NAMES = {"BPSK": "BPSK", "QPSK": "QPSK", "16QAM": "16-QAM", "64QAM": "64-QAM"}


def loadout_name(tx):
    return next((n for n, how in LOADOUTS.items() if how == (tx.mod, tx.code, tx.mode)), None)


def describe(tx):
    chans = [str(c + 1) for c in range(CHANNELS) if tx.tokens[c]]
    where = f"channel{'s' * (len(chans) > 1)} {', '.join(chans)}" if len(chans) < 8 else "all 8 channels"
    return f"{loadout_name(tx) or MOD_NAMES[tx.mod]} on {where}"


def debrief(tx, jam, env, report, rng):
    """Why the burst went the way it did: (plain notes, the theory behind them)."""
    if not report["streams"]:
        return ["No power on any channel, so nothing was sent."], []
    notes, theory = [], []
    sent, got = report["sent"], report["bits"]
    quiet = expected_bits(tx, JamConfig((0,) * CHANNELS), env)
    need = NEED[tx.mod][tx.code]
    ratio = got / sent
    sinrs = [s["sinr"] for s in report["streams"]]
    active = [c for c in range(CHANNELS) if tx.tokens[c]]
    wasted = sum(jam.tokens[c] for c in range(CHANNELS) if not tx.tokens[c])
    used = sum(jam.tokens)
    name = loadout_name(tx) or "this custom setup"
    what = f"{MOD_NAMES[tx.mod]} with {CODE_NAMES[tx.code]}"

    if quiet < .5 * sent:
        notes.append(f"Too greedy. Most channels were too weak for {name}, even before any jamming.")
    elif used and wasted >= .6 * used:
        notes.append(f"The jammer guessed wrong. {wasted} of its {used} tokens hit empty channels.")
    elif ratio < .5 and jam.mode == "pulsed" and tx.code == "none":
        notes.append("Pulsed jamming nicked almost every packet, and without protection one nick kills a packet.")
    elif ratio < .5:
        notes.append("The jammer found the signal and drowned most of it.")
    elif min(sinrs) > need + 5:
        notes.append("Safe, but slow. There was enough spare signal for a faster loadout.")
    elif tx.mode == "spread":
        notes.append(f"Every channel carried the same data, so the {len(active)} weak copies added up to one good one.")
    elif jam.mode == "pulsed" and tx.code != "none":
        notes.append("The protection repaired most of the damage from the pulses.")
    else:
        notes.append("Enough channels stayed above the noise to get the data home.")

    tx2, best = best_reply(jam, env, rng)
    if best > expected_net(tx, jam, env) + 15:
        notes.append(f"What would have worked: {describe(tx2)}, for about {round(best)} points.")
    else:
        notes.append("That was close to the best possible answer to this jamming.")

    theory.append(f"{what} needs about {need:.0f} dB. The typical stream ended up at {np.median(sinrs):.0f} dB.")
    if report["shannon"]:
        theory.append(f"Shannon limit for this power split: {report['shannon']:,} bits. "
                      f"Delivered: {got:,} of {sent:,} sent ({100 * got / report['shannon']:.0f}% of the limit).")
    return notes, theory
