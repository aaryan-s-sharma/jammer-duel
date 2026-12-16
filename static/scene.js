"use strict";
/* The pixel-art world behind the game: tower, receiver, jammer and weather.
   Drawn at quarter resolution and scaled up, so every pixel is a chunky one.
   The ground follows the .horizon marker in whichever view is open. */
const Scene = (() => {
  const cv = document.getElementById("scene"), g = cv.getContext("2d"), PX = 4;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const TX = "#ffd23f", JAM = "#ff5c96";

  // One biome per link. Sky runs top to bottom; tower / jam / rx are positions across the screen.
  const BIOMES = [
    { name: "field", sky: ["#2a2558", "#4d2f72", "#86407f", "#cf5f78", "#f58f62", "#ffc877"], far: "#5a3269", near: "#38244f",
      grass: "#5f7a3a", soil: "#1d1733", speck: "#31284f", tower: .13, jam: .56, rx: .86 },
    { name: "haul", sky: ["#060a20", "#0a1230", "#101d45", "#18305f", "#22467a"], far: "#1c3157", near: "#101c38",
      grass: "#b9d3e6", soil: "#0c1226", speck: "#1d2947", tower: .06, jam: .66, rx: .94 },
    { name: "city", sky: ["#120c28", "#1f1240", "#351a58", "#572468", "#7c2f6e"], far: "#2a1a4a", near: "#170f30",
      grass: "#4a4670", soil: "#110d22", speck: "#262044", tower: .12, jam: .7, rx: .86 },
  ];

  const INK = { P: JAM, M: "#8f93b8", D: "#3b2a5c", B: "#55407c", W: "#bfe6ff", K: "#0d0a1a", O: "#8f93b8",
                G: "#dfe4f5", Y: TX, R: "#a33d4f", H: "#d8c6a5", T: "#5d4631" };
  const TRUCK = [
    "...P...........",
    "..PPP..........",
    ".P.M.P.........",
    "...M...........",
    "...M...........",
    ".DDDDDDDD......",
    ".DDDDDDDDBBB...",
    ".DPPPPPPDBWWB..",
    ".DDDDDDDDBWWBB.",
    ".DPPPPPPDBBBBBB",
    ".KKKKKKKKKKKKKK",
    "..KOK.....KOK..",
    "...K.......K..."];
  const HOUSE = [
    "...G............",
    "..GG...Y........",
    "..GGG.G.........",
    "...GGG..........",
    "....GGG.........",
    ".....M..........",
    "....RRRRRRRR....",
    "...RRRRRRRRRR...",
    "..RRRRRRRRRRRR..",
    "..HHHHHHHHHHHH..",
    "..HYYHHHHTTHHH..",
    "..HYYHHHHTTHYH..",
    "..HHHHHHHTTHHH..",
    "..HHHHHHHTTHHH.."];
  const CLOUD = ["....WWWW......", "..WWWWWWWWW...", ".WWWWWWWWWWWW.", "WWWWWWWWWWWWWW"];

  let W = 0, H = 0, biome = 0, land = null, ground = null, panUntil = 0, seen = null, t = 0;
  let packets = [], sparks = [], noisy = 0;

  const px = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), w, h); };
  const random = seed => () => (seed = seed * 16807 % 2147483647) / 2147483647;
  function sprite(rows, x, y, only) {
    rows.forEach((row, j) => [...row].forEach((k, i) => { if (k !== ".") px(x + i, y + j, 1, 1, only || INK[k]); }));
  }
  function layer(w, h, draw) {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const p = c.getContext("2d");
    draw((x, y, a, b, col) => { p.fillStyle = col; p.fillRect(Math.round(x), Math.round(y), a, b); });
    return c;
  }

  /* ---------- scenery that only changes with the biome or window size ---------- */
  function build() {
    const b = BIOMES[biome], r = random(77 + biome);
    land = layer(W, 64, p => {
      if (b.name === "city") {
        for (let x = 0; x < W;) {                                  // skyline with lit windows
          const w = 7 + r() * 11 | 0, h = 14 + r() * 34 | 0, front = r() < .5;
          p(x, 64 - h, w, h, front ? b.near : b.far);
          for (let y = 66 - h; y < 62; y += 3) for (let i = x + 2; i < x + w - 1; i += 3) if (r() < .3) p(i, y, 1, 1, r() < .2 ? JAM : "#ffcf70");
          x += w - (r() < .4 ? 1 : 0);
        }
      } else {
        const sharp = b.name === "haul", a = r() * 9, c = r() * 9;
        const ridge = (x, size, k) => sharp
          ? size * (1 - Math.abs(((x / (size * 1.5) + k) % 1) * 2 - 1)) + 3 * Math.sin(x / 5 + k)
          : size * (.55 + .28 * Math.sin(x / 31 + k) + .17 * Math.sin(x / 13 + k * 2));
        for (let x = 0; x < W; x++) {
          const h1 = ridge(x, sharp ? 42 : 26, a), h2 = ridge(x, sharp ? 22 : 15, c);
          p(x, 64 - h1, 1, h1, b.far);
          if (sharp && h1 > 26) p(x, 64 - h1, 1, (h1 - 24) / 2.5, "#dfeaf7");   // snow caps
          p(x, 64 - h2, 1, h2, b.near);
        }
      }
    });
    // Underground: pebbles, and buried waveforms if you look closely.
    ground = layer(W, H + 8, p => {
      p(0, 0, W, H + 8, b.soil); p(0, 0, W, 2, b.grass);
      for (let i = 0; i < W * H / 90; i++) p(r() * W, 5 + r() * H, 1 + r() * 3, 1 + r() * 2, b.speck);
      [x => Math.sin(x / 5), x => Math.sign(Math.sin(x / 7)), x => (x % 18) / 9 - 1, x => Math.sin(x / 3) * Math.sin(x / 26)]
        .forEach((wave, k) => { for (let x = 0; x < W; x++) if (x % 5) p(x, 22 + k * 38 + wave(x) * 4, 1, 1, b.speck); });
    });
  }

  function resize() {
    W = Math.ceil(innerWidth / PX); H = Math.ceil(innerHeight / PX);
    cv.width = W; cv.height = H; build();
  }

  /* ---------- moving parts ---------- */
  function sky(b, y0) {
    const band = Math.max(1, y0 / b.sky.length);
    b.sky.forEach((c, i) => {
      px(0, i * band, W, Math.ceil(band) + 1, c);
      if (i) for (let x = 0; x < W; x += 2) { px(x, i * band - 2, 1, 1, c); px(x + 1, i * band - 1, 1, 1, c); }   // dither
    });
    const r = random(5);
    if (b.name === "field") {
      const x = W * .7, s = 13; for (let j = -s; j <= s; j++) { const w = Math.sqrt(s * s - j * j) | 0; if (j % 5 !== 3) px(x - w, y0 - 12 + j, w * 2, 1, "#fff0b8"); }
    } else for (let i = 0; i < W / 5; i++) {
      const x = r() * W, y = r() * y0 * .8, blink = r() * 40; if ((t + blink) % 40 > 4) px(x, y, 1, 1, i % 4 ? "#8ea3d8" : "#ffffff");
    }
    if (b.name === "haul") { px(W * .78, y0 * .18, 9, 9, "#f4f1d8"); px(W * .78 + 3, y0 * .18 - 1, 8, 8, b.sky[1]); }
    if (b.name !== "city") for (let i = 0; i < 4; i++) {
      const x = (r() * W * 1.3 + t * (.06 + r() * .08)) % (W + 30) - 20, y = y0 * (.08 + r() * .4); g.globalAlpha = b.name === "haul" ? .12 : .5; sprite(CLOUD, x, y, "#ffd9c9"); g.globalAlpha = 1;
    }
  }
  function tower(x, y) {
    for (let i = 0; i < 34; i++) {
      const w = 1 + i / 5 | 0, c = i % 12 < 6 ? "#e9e6f7" : "#d5485c";
      px(x - w, y - 34 + i, 1, 1, c); px(x + w, y - 34 + i, 1, 1, c);
      if (i % 6 === 5) px(x - w, y - 34 + i, w * 2, 1, "#8f93b8");
    }
    px(x, y - 40, 1, 7, "#e9e6f7"); if (t % 14 < 8) px(x - 1, y - 42, 3, 2, TX);
  }
  function waves(x, y, color, reach, strong) {
    for (let k = 0; k < 3; k++) {
      const r = (t * .7 + k * reach / 3) % reach; g.globalAlpha = (1 - r / reach) * (strong ? .9 : .35);
      for (let a = 0; a < 6.28; a += .9 / Math.max(r, 2)) if (Math.abs(Math.sin(a)) < .8) px(x + Math.cos(a) * r, y + Math.sin(a) * r, 1, 1, color);
    }
    g.globalAlpha = 1;
  }

  function draw() {
    const mark = document.querySelector(".view:not([hidden]) .horizon"); if (!mark) return;
    const goal = mark.getBoundingClientRect().top / PX, view = mark.closest(".view").id;
    if (view !== seen) { if (seen === null) draw.y = goal; seen = view; panUntil = performance.now() + 900; }
    const pan = performance.now() < panUntil && !still.matches;
    draw.y = pan ? draw.y + (goal - draw.y) * .28 : goal;
    const b = BIOMES[biome], y = Math.round(draw.y), ax = W * b.tower, jx = W * b.jam, rx = W * b.rx;

    if (y > 0) {
      sky(b, y);
      g.drawImage(land, 0, y - 64);
      waves(ax, y - 41, TX, 34, packets.length); waves(jx + 3, y - 12, JAM, biome === 2 ? 40 : 22, noisy > 0);
      tower(ax, y); sprite(HOUSE, rx - 8, y - 14); sprite(TRUCK, jx, y - 13 + (t % 8 < 4 && noisy > 0 ? 1 : 0));
    }
    g.drawImage(ground, 0, y);
    if (b.name === "city" && y > 0) { const r = random(9); for (let i = 0; i < W / 3; i++) { const x = r() * W, s = r() * 90; px(x - ((t * 4 + s) % y) / 4, (t * 4 + s) % y, 1, 3, "#7d7fb8"); } }

    // Packets in flight: an arc from the tower tip to the dish. Jammed ones die over the truck.
    packets = packets.filter(p => {
      const u = (t - p.t0) / 13; if (u < 0) return true;
      const x = ax + (rx - 4 - ax) * u, py = y - 40 + 28 * u - Math.sin(u * Math.PI) * (3 + p.lane * 1.3);
      if (!p.ok && x > jx - 2) { for (let i = 0; i < 4; i++) sparks.push({ x, y: py, vx: Math.random() * 3 - 1.5, vy: -Math.random() * 2, life: 9 }); Sound.bad(); return false; }
      if (u >= 1) { Sound.good(p.lane); return false; }
      if (p.gold) { px(x - 1, py - 1, 5, 4, "#ff9a2e"); px(x, py, 3, 2, "#fff3bf"); if (t % 2) px(x - 5, py + (t % 4), 1, 1, "#ffc36b"); }
      else { px(x, py, 3, 2, TX); px(x - 3, py + 1, 2, 1, "#fff3bf"); } return true;
    });
    sparks = sparks.filter(s => { s.x += s.vx; s.y += s.vy; s.vy += .35; px(s.x, s.y, 2, 2, JAM); return s.life-- > 0; });
    if (noisy > 0) noisy--;
  }

  let last = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    if (now - last < 75) return; last = now;
    if (!still.matches) t++;
    draw();
  }
  addEventListener("resize", resize); addEventListener("scroll", draw, { passive: true });
  resize(); requestAnimationFrame(loop);

  return {
    link(i) { if (i !== biome) { biome = i; build(); } },
    // Fly a sample of the real packets from this burst, in their real order.
    burst(report, gold) {
      packets = []; sparks = []; if (still.matches) return;
      noisy = report.jam.tokens.some(Boolean) ? 34 : 0;
      report.channels.forEach((ch, lane) => {
        const n = Math.min(7, ch.strip.length);
        for (let k = 0; k < n; k++) packets.push({ lane, gold: lane === gold && report.tx.mode !== "spread", ok: ch.strip[Math.floor(k * ch.strip.length / n)], t0: t + k * 2 + lane * .3 });
      });
    },
  };
})();
