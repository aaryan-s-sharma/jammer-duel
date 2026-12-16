"use strict";
/* Chiptune effects, synthesised on the fly. */
const Sound = (() => {
  let ctx = null, on = true;
  try { on = localStorage.getItem("sound") !== "off"; } catch {}

  // One note: frequency, start delay, length, wave, volume, frequency to slide to.
  function note(f, at = 0, len = .07, type = "square", vol = .035, to = f) {
    if (!on) return;
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    const t = ctx.currentTime + at, o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    o.frequency.exponentialRampToValueAtTime(to, t + len);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(.0001, t + len);
    o.connect(g).connect(ctx.destination);
    o.start(t); o.stop(t + len);
  }
  const tune = (notes, step, len) => notes.forEach((f, i) => note(f, i * step, len));

  return {
    add: n => note(330 * 2 ** (n / 12), 0, .06),          // climbs as you stack tokens
    remove: () => note(220, 0, .07, "square", .03, 150),
    pick: () => note(520, 0, .04),
    lock: () => tune([392, 523], .07, .09),
    scan: () => [0, .18, .36].forEach(t => note(1100, t, .16, "sine", .06, 700)),
    good: i => note(660 + (i % 8) * 70, 0, .04, "square", .018),
    bad: () => note(130, 0, .1, "sawtooth", .03, 50),
    coin: () => tune([988, 1319, 1568], .07, .14),
    steal: () => tune([440, 330, 220, 147], .08, .12),
    tick: () => note(880, 0, .03),
    start: () => tune([262, 330, 392, 523], .08, .1),
    win: () => tune([392, 392, 392, 523, 659, 784], .11, .16),
    lose: () => tune([392, 349, 311, 233], .16, .2),
    get on() { return on; },
    toggle() { on = !on; try { localStorage.setItem("sound", on ? "on" : "off"); } catch {} if (on) this.pick(); return on; },
  };
})();
