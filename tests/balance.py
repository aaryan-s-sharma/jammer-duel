"""Is there one strategy that always wins? Solve the zero-sum game and look.

    pip install scipy
    python tests/balance.py
"""
import collections
import itertools
import pathlib
import sys

import numpy as np
from scipy.optimize import linprog

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import engine as e  # noqa: E402


def solve(M):
    """Max-min mixed strategy for the row player."""
    r, c = M.shape
    res = linprog(np.r_[np.zeros(r), -1], A_ub=np.c_[-M.T, np.ones(c)], b_ub=np.zeros(c),
                  A_eq=[np.r_[np.ones(r), 0]], b_eq=[1], bounds=[(0, 1)] * r + [(None, None)])
    return res.x[:r], res.x[-1]


def main(seeds=3, n_tx=700, n_jam=250):
    for link, seed in itertools.product(e.LINKS, range(seeds)):
        rng = np.random.default_rng(seed)
        env = e.make_env(link, rng)
        env = e.Env(link, env.noise, e.pick_gold(env, rng))
        txs = list({e.random_tx(env, rng) for _ in range(n_tx)})
        jams = list({e.random_jam(env, rng) for _ in range(n_jam)})
        M = np.array([[e.expected_net(t, j, env) for j in jams] for t in txs])
        x, v = solve(M)
        y, _ = solve(-M.T)
        mix = collections.defaultdict(collections.Counter)
        for t, w in zip(txs, x):
            k = sum(a > 0 for a in t.tokens)
            mix["mod"][t.mod] += w
            mix["code"][t.code] += w
            mix["mode"][t.mode] += w
            mix["channels"][k] += w
            mix["takes the gold"][t.mode == "multiplex" and t.tokens[env.gold] > 0] += w
        for j, w in zip(jams, y):
            mix["jam mode"][j.mode] += w
            mix["jam on gold"][j.tokens[env.gold]] += w
            mix["jam channels"][sum(a > 0 for a in j.tokens)] += w
        print(f"\n{link.name}, seed {seed}: fair value {v:.0f} points | best unjammed {M.max():.0f}"
              f" | best single tx guarantees {M.min(1).max():.0f}"
              f" | best single jam allows {M.max(0).min():.0f}"
              f" | top tx weight {x.max():.2f}")
        for k, c in mix.items():
            print(f"  {k:13}", {a: round(float(w), 2) for a, w in c.most_common() if w > .01})


if __name__ == "__main__":
    main()
