# Jammer Duel

A two-player game about digital communications. One player sends data over eight radio
channels, the other jams it. You both choose in secret, the server simulates the link bit by
bit, and then you swap sides. A match is 12 bursts, usually 6 to 10 minutes.

Each burst has one **golden channel**, and both players know which. Data that gets through it is worth
triple. If the jammer stops it, the jammer steals the points instead.

You don't need to know the theory: pick one of four loadouts and follow the Strong, Risky and Too weak
labels. Advanced settings open up the full modulation, coding and spreading choices.

**Play it: https://jammer-duel.onrender.com** (the free server naps, so the first visit can take a minute)

![Packets flying from the tower to the receiver while the jammer shoots some down](docs/burst.png)

## Run it

Needs Python 3.9 or newer.

    pip install -r requirements.txt
    python server.py

On a Mac, use `python3 -m pip` and `python3` instead.

Open http://localhost:8000. Choose **Easy bot** to learn, or **Create a room** to play a friend.

**Same Wi-Fi:** send your friend the invite link shown in the room. If it doesn't load for them,
allow Python through your firewall (Windows asks the first time you run the server). Many college
networks block device-to-device traffic. A phone hotspot gets around that.

## Play over the internet

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
and, while the server is running:

    cloudflared tunnel --url http://localhost:8000

It prints a public https address. Both of you open that address, then one creates the room.
Anyone with the address can reach the game while the tunnel is up, so close it when you finish.

## Host it online

`render.yaml` describes the service for [Render](https://render.com): choose New, then Blueprint, and
pick this repository. Rooms live in memory, so run a single instance, and expect matches in progress to
end when the server restarts.

## What is simulated

| Part | Model |
|---|---|
| Modulation | Gray-coded BPSK, QPSK, 16-QAM, 64-QAM with hard decisions |
| Coding | Hamming(7,4) with syndrome decoding and interleaving, or each symbol sent 3 times and averaged |
| Spreading | Same symbols on every powered channel, maximal-ratio combining |
| Channel | Gaussian noise, with a different noise floor per channel |
| Jamming | Gaussian noise, continuous or pulsed (25% duty at 4x power) |
| Scoring | 84-bit packets. One wrong bit after decoding loses the packet |
| Golden channel | Counts three times, for whoever wins it. Not in play when spreading |

Simplifications: perfect synchronisation, no fading, no leakage between channels, and packet
errors are always detected (no CRC bits are charged).

## Files

- `engine.py`: the link simulation, the textbook formulas and the debrief
- `server.py`: rooms, timers, reconnecting and the bot
- `static/game.js`: the browser side of the game
- `static/scene.js`: the pixel-art world, with sprites drawn as text
- `static/sound.js`: sound effects, synthesised on the fly
- `tests/test_engine.py`: checks the simulation against textbook error rates
- `tests/balance.py`: solves the game as a zero-sum matrix to look for an unbeatable strategy (needs `scipy`)

To change the difficulty, edit `LINKS` in `engine.py`, then run `tests/balance.py` and set each
link's `par` so the fair value comes out near 100.
Timers are at the top of `server.py`.
