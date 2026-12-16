"""python tests/test_engine.py   (or: pytest tests)"""
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import engine as e  # noqa: E402

QUIET = e.JamConfig((0,) * 8)


def test_clean_round_trip():
    rng = np.random.default_rng(0)
    for b in e.MODS.values():
        bits = rng.integers(0, 2, 100_800)
        s = e.modulate(bits, b)
        assert (e.demodulate(s, b) == bits).all()
        assert abs(np.mean(abs(s) ** 2) - 1) < .03


def test_hamming_fixes_one_error_per_word():
    rng = np.random.default_rng(1)
    data = rng.integers(0, 2, 48)
    for pos in range(7):
        c = e.encode(data, "hamming").copy()
        c[pos::7] ^= 1
        assert (e.decode(c, "hamming") == data).all()


def test_ber_matches_textbook():
    rng = np.random.default_rng(2)
    for name, b in e.MODS.items():
        snr = {1: 5, 2: 8, 4: 14, 6: 19}[b]
        bits = rng.integers(0, 2, 1_200_000)
        s = e.modulate(bits, b)
        n = (rng.normal(size=(s.size, 2)) @ [1, 1j]) * np.sqrt(.5 / e.lin(snr))
        got = np.mean(e.demodulate(s + n, b) != bits)
        want = e.ber(b, float(e.lin(snr)))
        assert abs(got / want - 1) < .06, (name, got, want)


def test_simulation_matches_theory():
    rng = np.random.default_rng(3)
    worst = 0
    for i in range(90):
        env = e.make_env(e.LINKS[i % 3], rng)
        tx, jam = e.random_tx(env, rng), e.random_jam(env, rng)
        sim = np.mean([e.simulate(tx, jam, env, rng)["bits"] for _ in range(60)])
        th = e.expected_bits(tx, jam, env)
        full = e.simulate(tx, jam, env, rng)["sent"]
        worst = max(worst, abs(sim - th) / full)
    assert worst < .06, worst


def test_hostile_input_is_clamped():
    assert sum(e.parse_tx({"tokens": [99] * 8}).tokens) == e.TX_TOKENS
    assert e.parse_tx({"tokens": [-5, "x", None, 1.5, True]}).tokens == (0,) * 8
    assert e.parse_tx({"mod": ["a"], "code": {}, "mode": 3}).mod == "QPSK"
    assert e.parse_jam("junk", 8).mode == "continuous"


def test_no_tokens_is_zero():
    r = e.simulate(e.TxConfig((0,) * 8), QUIET, e.Env(e.LINKS[0], (0,) * 8), np.random.default_rng(4))
    assert r["bits"] == 0 and r["shannon"] == 0


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok ", name)
