"use strict";
const $ = id => document.getElementById(id);
const C = { grid: "#2c2350", trace: "#9a8fd6", tx: "#ffd23f", jam: "#ff5c96", text: "#b3a9da" };
const RANKS = [[0, "Dead air"], [1, "Mostly static"], [50, "Weak signal"], [95, "Solid copy"], [140, "Loud and clear"], [200, "Full bars!"]];
const rankOf = p => RANKS.filter(([min]) => p >= min).pop()[1];
const BITS = { BPSK: 1, QPSK: 2, "16QAM": 4, "64QAM": 6 };
const DATA = { none: 84, hamming: 48, rep3: 28 };
const still = matchMedia("(prefers-reduced-motion: reduce)");
const lin = d => 10 ** (d / 10), db = x => 10 * Math.log10(x);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

let ws, S = null, need = null, cfg = null, loaded = null, endsAt = 0, fuseMs = 1, revealAt = 0, celebrated = false, shownF = 1, retry = 0, first = null;
const store = {
  get() { try { return JSON.parse(sessionStorage.getItem("seat")); } catch { return null; } },
  set(v) { try { v ? sessionStorage.setItem("seat", JSON.stringify(v)) : sessionStorage.removeItem("seat"); } catch {} },
};

/* ---------- connection ---------- */
function connect(hello) {
  first = hello;
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  const me = ws;
  ws.onopen = () => { retry = 0; $("net").hidden = true; ws.send(JSON.stringify(first)); };
  ws.onmessage = e => receive(JSON.parse(e.data));
  ws.onclose = e => {
    if (me !== ws) return;
    const seat = store.get();
    if (e.code === 4000) { $("net").textContent = "This seat was opened in another tab."; $("net").hidden = false; return; }
    if (!seat) { if (first) $("homeError").textContent = "Can't reach the game server. Check that server.py is still running."; return; }
    $("net").textContent = "Connection lost. Reconnecting…"; $("net").hidden = false;
    setTimeout(() => connect({ t: "resume", ...seat }), Math.min(5000, 500 * 2 ** retry++));
  };
}
const send = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const act = (t, extra) => send({ t, id: S.id, ...extra });
setInterval(() => send({ t: "ping" }), 25000);

function receive(m) {
  if (m.t === "seat") { store.set({ code: m.code, token: m.token }); need = m.need; }
  else if (m.t === "error") {
    const gone = m.text === "gone";
    store.set(null); const old = ws; ws = null; old.onclose = null; old.close();
    S = null; Scene.link(0); show("home");
    $("homeError").textContent = gone ? "That room has closed. Create a new one to play." : m.text;
  } else if (m.t === "state") { S = m; endsAt = performance.now() + (m.left || 0) * 1000; render(); }
}

/* ---------- views ---------- */
function show(id) { for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== id; }
const amTx = () => S.tx === S.you;

function render() {
  if (S.phase === "lobby") { show("lobby"); lobby(); return; }
  if (S.phase === "over") { show("over"); over(); return; }
  show("game"); celebrated = false; Scene.link(S.linkIndex);
  document.documentElement.style.setProperty("--me", amTx() ? "var(--tx)" : "var(--jam)");
  const fresh = loaded !== S.id + S.phase + S.tx;
  if (fresh && S.phase === "plan") { cfg = S.draft; fuseMs = Math.max(1, S.left * 1000); if (S.burst === 0) Sound.start(); buildOptions(); buildCols(); }
  if (fresh && S.phase === "reveal") { revealAt = performance.now(); shownF = 0; buildReveal(); }
  if (fresh) scrollTo(0, 0);
  loaded = S.id + S.phase + S.tx;
  header();
  $("planPanel").hidden = S.phase !== "plan"; $("revealPanel").hidden = S.phase !== "reveal";
  S.phase === "plan" ? updatePlan() : updateReveal();
}

function header() {
  for (const i of [0, 1]) {
    const who = i === 0 ? S.you : 1 - S.you, el = $("s" + i), tx = who === S.tx;
    el.children[0].textContent = S.names[who] + (who === S.you ? " (you)" : "") + (S.online[who] ? "" : " (offline)");
    el.children[1].dataset.who = who; showScore(el.children[1], S.phase === "reveal" ? shownF : 1);
    el.children[2].textContent = tx ? "Transmitting" : "Jamming"; el.children[2].className = "rl " + (tx ? "tx" : "jam");
  }
  $("linkName").textContent = S.link.name;
  $("progress").textContent = `Link ${S.linkIndex + 1} of 3, ${S.stint % 2 ? "second" : "first"} half, burst ${S.burst + 1} of ${S.bursts}`;
}

// Hold back the newest points until the burst has finished playing out.
function showScore(el, f) { const who = +el.dataset.who; el.textContent = S.scores[who] - (f < 1 && who === S.tx ? S.report.points : 0); }

let lan = null;
async function lobby() {
  $("lobbyCode").textContent = S.code;
  let host = location.origin;
  if (["localhost", "127.0.0.1"].includes(location.hostname)) {
    if (!lan) try { lan = (await (await fetch("info")).json()).lan; } catch {}
    if (lan) host = `http://${lan}:${location.port || 80}`;
  }
  $("lanNote").hidden = !/^http:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  $("invite").value = `${host}/?room=${S.code}`;
}

/* ---------- planning ---------- */
const TX_OPTS = [
  ["mod", "Modulation, and the signal it needs", "four", [["BPSK", "BPSK"], ["QPSK", "QPSK"], ["16QAM", "16-QAM"], ["64QAM", "64-QAM"]]],
  ["code", "Protection", "three", [["none", "None"], ["hamming", "Hamming"], ["rep3", "Repeat ×3"]]],
  ["mode", "Use of channels", "two", [["multiplex", "Split", "different data on each"], ["spread", "Spread", "same data on all"]]],
];
const JAM_OPTS = [["mode", "Jamming style", "", [["continuous", "Continuous", "on all the time"], ["pulsed", "Pulsed", "¼ of the time, 4× power"]]]];

function buildOptions() {
  $("options").innerHTML = (amTx() ? TX_OPTS : JAM_OPTS).map(([k, title, cls, opts]) =>
    `<fieldset><legend>${title}</legend><div class="opts ${cls}">${opts.map(([v, l, s]) =>
      `<label class="opt"><input type="radio" name="${k}" value="${v}" ${cfg[k] === v ? "checked" : ""}><span>${l}<small data-k="${k}" data-v="${v}">${s || ""}</small></span></label>`).join("")}</div></fieldset>`).join("");
  $("options").onchange = e => { cfg[e.target.name] = e.target.value; Sound.pick(); changed(); };
}
function buildCols() {
  $("cols").innerHTML = S.noise.map((_, c) => `<div class="col" data-c="${c}">
    <button class="tok" data-d="1" type="button" aria-label="Add a token to channel ${c + 1}">+</button>
    <span class="n" aria-label="Tokens on channel ${c + 1}"></span>
    <button class="tok" data-d="-1" type="button" aria-label="Remove a token from channel ${c + 1}">−</button>
    <span class="info"></span></div>`).join("");
}
const spent = () => cfg.tokens.reduce((a, b) => a + b, 0);
function addToken(c, d) {
  if (!S || S.phase !== "plan" || S.locked[S.you]) return;
  if (d > 0 && spent() >= S.budget || d < 0 && !cfg.tokens[c]) return;
  cfg.tokens[c] += d; d > 0 ? Sound.add(cfg.tokens[c]) : Sound.remove(); changed();
}
function changed() { act("draft", { cfg }); updatePlan(); }

/* How many jamming tokens a channel can take before most packets fail. */
function survives(c) {
  const p = cfg.tokens[c] * lin(S.link.txDb), room = p / lin(need[cfg.mod][cfg.code]) - lin(S.noise[c]);
  return room < 0 ? -1 : Math.floor(room / lin(S.link.jamDb));
}
function estimate() {
  const per = 672 * BITS[cfg.mod] / 84 * DATA[cfg.code], on = cfg.tokens.map((t, c) => t ? c : -1).filter(c => c >= 0);
  if (!on.length) return "Put tokens on at least one channel, or nothing gets sent.";
  const pts = n => Math.min(S.link.cap, Math.round(100 * n * per / S.link.par));
  if (cfg.mode === "spread") {
    const snr = db(on.reduce((a, c) => a + cfg.tokens[c] * lin(S.link.txDb - S.noise[c]), 0)), m = snr - need[cfg.mod][cfg.code];
    return m >= 0 ? `Unjammed, this scores about ${pts(1)}. Combined signal is ${m.toFixed(0)} dB above what it needs.`
      : `Combined signal is ${(-m).toFixed(0)} dB too weak, even unjammed.`;
  }
  const ok = on.filter(c => survives(c) >= 0).length;
  return ok ? `Unjammed, this scores about ${pts(ok)}.` + (ok < on.length ? ` ${plural(on.length - ok, "channel")} too weak.` : "")
    : "Every channel is too weak for this, even unjammed.";
}

function updatePlan() {
  const mine = S.locked[S.you], tx = amTx(), left = S.budget - spent(), foe = S.names[1 - S.you];
  $("brief").textContent = tx ? `${S.link.blurb} You have ${plural(left, "power token")} left.`
    : `Guess where the signal will be. You have ${plural(left, "jamming token")} left.`;
  if (S.scanned && $("alert").hidden) Sound.scan();
  $("alert").hidden = !S.scanned; $("alert").textContent = `${foe} just scanned you and saw where your power was. Move it, or bluff.`;
  for (const el of $("cols").children) {
    const c = +el.dataset.c, t = cfg.tokens[c]; el.classList.toggle("on", t > 0);
    el.querySelector(".n").textContent = t;
    el.children[0].disabled = mine || left <= 0; el.children[2].disabled = mine || !t;
    let info = "";
    if (tx && t && cfg.mode === "multiplex") { const s = survives(c); info = s < 0 ? "too weak" : s === 0 ? "dies to any jamming" : `survives ${plural(s, "jam token")}`; }
    if (!tx && t) info = `+${(db(lin(S.noise[c]) + t * lin(S.link.jamDb)) - S.noise[c]).toFixed(0)} dB noise`;
    el.querySelector(".info").textContent = info;
  }
  for (const r of $("options").querySelectorAll("input")) r.disabled = mine;
  if (tx) for (const s of $("options").querySelectorAll("small")) {
    if (s.dataset.k === "mod") s.textContent = `${need[s.dataset.v][cfg.code].toFixed(0)} dB`;
    if (s.dataset.k === "code") s.textContent = { none: "full speed", hamming: "57% speed", rep3: "33% speed" }[s.dataset.v];
  }
  $("estimate").textContent = tx ? estimate() : S.scan ? "Scan done. The yellow outline shows where the power was at that moment." :
    "Pulse when steady noise would fall short. Stay steady once it is strong enough to drown them.";
  $("scanBtn").hidden = tx; $("scanBtn").disabled = !S.scanLeft || mine;
  $("scanBtn").textContent = S.scanLeft ? "Scan the transmitter" : "Scan used this turn";
  $("lockBtn").textContent = mine ? "Unlock and change" : "Lock in";
  $("foe").textContent = S.locked[1 - S.you] ? `${foe} is locked in` : `${foe} is choosing`;
  $("legend").textContent = tx ? "Yellow: your signal. Dashed: the level it must clear to be decoded. Violet blocks: background noise."
    : "Pink: your jamming. Violet blocks: background noise. Quiet channels are the tempting ones.";
}

/* ---------- reveal ---------- */
const label = (t, kind) => {
  const on = t.tokens.map((n, c) => n ? `ch ${c + 1}${n > 1 ? ` (${n})` : ""}` : "").filter(Boolean).join(", ") || "no channels";
  return kind === "tx" ? [`${t.mod.replace("QAM", "-QAM")}, ${{ none: "no protection", hamming: "Hamming(7,4)", rep3: "repeat ×3" }[t.code]}, ${t.mode === "spread" ? "spread" : "split"}`, on]
    : [t.mode === "pulsed" ? "Pulsed" : "Continuous", on];
};
function buildReveal() {
  const R = S.report;
  $("cols").innerHTML = R.channels.map((ch, c) => `<div class="col"><canvas data-c="${c}" width="160" height="160" role="img"
    aria-label="Channel ${c + 1}: ${ch.packets ? `${ch.ok} of ${ch.packets} packets` : "unused"}"></canvas>
    <div class="strip">${ch.strip.map(() => "<i></i>").join("")}</div>
    <span class="info">${ch.packets ? `${ch.sinr} dB<br>${ch.ok}/${ch.packets}` : "unused"}</span></div>`).join("");
  const set = (id, kind) => { const [a, b] = label(R[kind], kind); return `<div style="--c:${C[kind]}"><dt></dt><dd>${a}<br>${b}</dd></div>`; };
  $("setups").innerHTML = set(0, "tx") + set(1, "jam");
  const dt = $("setups").querySelectorAll("dt");
  dt[0].textContent = S.names[S.tx] + " sent"; dt[1].textContent = S.names[1 - S.tx] + " jammed";
  $("notes").replaceChildren(...R.notes.map(n => Object.assign(document.createElement("p"), { textContent: n })));
  $("alert").hidden = true;
  $("brief").textContent = `${R.bits.toLocaleString()} of ${R.sent.toLocaleString()} bits got through.`;
  $("pointsFor").textContent = `for ${S.names[S.tx]}. An even burst is 100, the most is ${S.link.cap}.`;
  $("legend").textContent = R.tx.mode === "spread" ? "Each square is what one channel received. Pink crosses are wrong symbols. All copies are combined, so the packet count is shared."
    : "Each square is the constellation received on that channel. Pink crosses are wrong symbols. Yellow blocks are packets that survived.";
  paintReveal(0); Scene.burst(R);
}
function paintReveal(f) {
  const R = S.report;
  $("points").textContent = Math.round(R.points * f); $("rank").textContent = f < 1 ? "" : rankOf(R.points);
  for (const i of [0, 1]) if ($("s" + i).children[1].dataset.who) showScore($("s" + i).children[1], f);
  document.querySelectorAll(".strip").forEach((s, c) => [...s.children].forEach((i, k, a) => i.classList.toggle("ok", !!R.channels[c].strip[k] && k < f * a.length)));
  for (const cv of $("cols").querySelectorAll("canvas")) {
    const g = cv.getContext("2d"), pts = R.channels[cv.dataset.c].points; g.clearRect(0, 0, 160, 160);
    g.strokeStyle = C.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(80, 0); g.lineTo(80, 160); g.moveTo(0, 80); g.lineTo(160, 80); g.stroke();
    g.lineWidth = 3; g.fillStyle = C.tx; g.strokeStyle = C.jam;
    pts.slice(0, Math.round(pts.length * f)).forEach(([x, y, bad]) => {
      x = Math.round((80 + Math.max(-1.9, Math.min(1.9, x)) * 40) / 4) * 4; y = Math.round((80 - Math.max(-1.9, Math.min(1.9, y)) * 40) / 4) * 4;
      if (bad) { g.beginPath(); g.moveTo(x - 3, y - 3); g.lineTo(x + 3, y + 3); g.moveTo(x + 3, y - 3); g.lineTo(x - 3, y + 3); g.stroke(); }
      else g.fillRect(x - 2, y - 2, 5, 5);
    });
  }
}
function updateReveal() {
  const last = S.stint === S.stints - 1 && S.burst === S.bursts - 1, swap = S.burst === S.bursts - 1;
  $("readyBtn").textContent = last ? "See the result" : swap ? "Swap sides" : "Next burst";
  $("readyBtn").disabled = S.ready[S.you];
}

/* ---------- end ---------- */
function over() {
  const [a, b] = [S.scores[S.you], S.scores[1 - S.you]], foe = S.names[1 - S.you];
  $("winner").textContent = a === b ? "Dead heat" : a > b ? `You win by ${a - b}` : `${foe} wins by ${b - a}`;
  if (!celebrated) { celebrated = true; scrollTo(0, 0); a >= b ? Sound.win() : Sound.lose(); }
  const sum = (l, p) => S.history.filter(h => h.stint >> 1 === l && h.tx === p).map(h => h.points);
  const t = $("final"); t.replaceChildren();
  const row = (parent, tag, cells) => { const r = parent.appendChild(document.createElement("tr")); for (const c of cells) r.appendChild(document.createElement(tag)).textContent = c; };
  row(t.createTHead(), "th", ["Points when transmitting", "You", foe]);
  const body = t.createTBody();
  S.links.forEach((n, l) => row(body, "td", [n, sum(l, S.you).join(" + "), sum(l, 1 - S.you).join(" + ")]));
  row(t.createTFoot(), "td", ["Total", a, b]);
  $("rematchBtn").disabled = S.ready[S.you] || !S.online[1 - S.you];
  $("rematchInfo").textContent = !S.online[1 - S.you] ? `${foe} has left the room.` : S.ready[S.you] ? `Waiting for ${foe}.` : S.ready[1 - S.you] ? `${foe} wants a rematch.` : "";
}

/* ---------- spectrum screen: an LED wall of square blocks ---------- */
const LO = -10, HI = 36;
function spectrum(cv, d) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
  if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = w * r; cv.height = h * r; }
  const g = cv.getContext("2d"); g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, w, h);
  const small = w < 560, B = small ? 4 : 6, x0 = small ? 0 : 44, W = w - x0, cw = W / 8, top = 6, base = h - 26;
  const snap = y => base - Math.round((base - y) / B) * B;
  const Y = v => snap(base - (Math.max(LO, Math.min(HI, v)) - LO) / (HI - LO) * (base - top));
  g.font = "400 19px Jersey"; g.textBaseline = "middle"; g.fillStyle = C.grid;
  for (let v = 0; v <= 30; v += 10) for (let x = x0; x < w; x += B * 3) g.fillRect(x, Y(v), B / 2, 2);
  for (let c = 1; c < 8; c++) for (let y = top; y < base; y += B * 2) g.fillRect(x0 + c * cw - 1, y, 2, B / 2);
  g.fillStyle = C.text; g.textAlign = "right";
  if (x0) for (let v = 0; v <= 30; v += 10) g.fillText(v === 30 ? "30 dB" : v, x0 - 6, Y(v));
  g.textAlign = "center"; for (let c = 0; c < 8; c++) g.fillText((small ? "" : "ch ") + (c + 1), x0 + (c + .5) * cw, h - 10);

  // Each hump is a row of LED columns. `level` gives linear power for a channel.
  const humps = (level, color, jitter) => {
    for (let c = 0; c < 8; c++) {
      const p = level(c); if (!p) continue;
      const n = Math.floor(cw * .84 / B), left = x0 + c * cw + (cw - n * B) / 2;
      for (let i = 0; i < n; i++) {
        const edge = Math.min(i, n - 1 - i), y = Y(db(p) - (edge < 3 ? [14, 6, 2][edge] : 0) + (Math.random() - .5) * jitter);
        g.fillStyle = color; g.globalAlpha = .34;
        for (let k = y + B; k < base; k += B) g.fillRect(left + i * B, k, B - 1, B - 1);
        g.globalAlpha = 1; g.fillRect(left + i * B, y, B - 1, B - 1);
      }
    }
  };
  if (d.tx) humps(c => d.tx[c] * lin(d.txDb), C.tx, 1.6);
  if (d.jam) humps(c => d.jam[c] * lin(d.jamDb), C.jam, d.pulsed ? 9 : 2.6);
  g.fillStyle = C.trace;
  for (let x = 0; x < W - 1; x += B) g.fillRect(x0 + x, Y(d.noise[Math.min(7, Math.floor(x / cw))] + (Math.random() - .5) * 3), B - 1, B - 1);
  if (d.ghost) d.ghost.forEach((n, c) => {                       // scan result: a dotted yellow outline
    if (!n) return; g.fillStyle = C.tx; const l = x0 + c * cw + cw * .1, rr = l + cw * .8, y = Y(db(n) + d.txDb);
    for (let x = l; x < rr; x += B * 2) g.fillRect(x, y, B, B / 2);
    for (let k = y; k < base; k += B * 2) { g.fillRect(l, k, B / 2, B); g.fillRect(rr - B / 2, k, B / 2, B); }
  });
  if (d.need != null) { g.fillStyle = "#fff"; d.tx.forEach((n, c) => {
    if (!n) return; const y = Y(db(lin(d.noise[c]) + (d.jam ? d.jam[c] * lin(d.jamDb) : 0)) + d.need);
    for (let x = x0 + c * cw + 4; x < x0 + (c + 1) * cw - B * 2; x += B * 3) g.fillRect(x, y, B * 2, 4); }); }
}

let drawn = 0, lastTick = 0;
function frame(now) {
  requestAnimationFrame(frame);
  if (now - drawn < 80 || $("game").hidden || !S) return; drawn = now;
  const left = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const base = { noise: S.noise, txDb: S.link.txDb, jamDb: S.link.jamDb };
  if (S.phase === "plan") {
    $("clock").textContent = left; $("clock").classList.toggle("low", left <= 8);
    $("fuse").style.width = Math.max(0, Math.min(100, (endsAt - now) / fuseMs * 100)) + "%";
    if (left <= 5 && left > 0 && left !== lastTick && !S.locked[S.you]) Sound.tick(); lastTick = left;
    if (amTx()) Object.assign(base, { tx: cfg.tokens, need: cfg.mode === "spread" ? null : need[cfg.mod][cfg.code] });
    else Object.assign(base, { jam: cfg.tokens, pulsed: cfg.mode === "pulsed", ghost: S.scan });
  } else {
    const R = S.report, f = still.matches ? 1 : Math.min(1, (now - revealAt) / 2300);
    if (f < 1 || shownF < 1) paintReveal(f); shownF = f; if (f === 1 && $("points").textContent != R.points) paintReveal(1);
    Object.assign(base, { tx: R.tx.tokens, jam: R.jam.tokens, pulsed: R.jam.mode === "pulsed", need: R.tx.mode === "spread" ? null : need[R.tx.mod][R.tx.code] });
    $("readyInfo").textContent = (S.ready[S.you] ? `Waiting for ${S.names[1 - S.you]}. ` : "") + `Continues by itself in ${left} s.`;
  }
  spectrum($("screen"), base);
}

/* ---------- input ---------- */
const nameOf = () => { const n = $("name").value.trim(); try { localStorage.setItem("name", n); } catch {} return n; };
function begin(m) { $("homeError").textContent = ""; loaded = null; connect({ ...m, name: nameOf() }); }
function join() { $("code").value.trim().length === 4 ? begin({ t: "join", code: $("code").value }) : $("homeError").textContent = "Room codes are four letters."; }
$("homeForm").onsubmit = e => { e.preventDefault(); document.activeElement === $("code") || $("code").value.trim() ? join() : begin({ t: "create" }); };
$("createBtn").onclick = e => { e.preventDefault(); begin({ t: "create" }); };
$("soloBtn").onclick = () => begin({ t: "solo" });
$("joinBtn").onclick = join;
$("copyBtn").onclick = async () => {
  $("invite").select();
  try { await navigator.clipboard.writeText($("invite").value); } catch { document.execCommand("copy"); }  // http on LAN has no clipboard API
  $("copyBtn").textContent = "Copied";
};
$("cols").onclick = e => { const b = e.target.closest(".tok"); if (b) addToken(+b.parentElement.dataset.c, +b.dataset.d); };
$("screen").onclick = e => { const w = $("screen").clientWidth, x0 = w < 560 ? 0 : 38, c = Math.floor((e.offsetX - x0) / (w - x0) * 8); if (c >= 0 && c < 8) addToken(c, e.shiftKey ? -1 : 1); };
$("lockBtn").onclick = () => { Sound.lock(); S.locked[S.you] ? act("unlock") : act("lock", { cfg }); };
$("scanBtn").onclick = () => { Sound.scan(); act("scan"); };
const soundLabel = () => { $("soundBtn").textContent = Sound.on ? "Sound on" : "Sound off"; };
$("soundBtn").onclick = () => { Sound.toggle(); soundLabel(); }; soundLabel();
$("readyBtn").onclick = () => act("ready");
$("rematchBtn").onclick = () => send({ t: "rematch" });
$("homeBtn").onclick = () => { store.set(null); location.href = location.pathname; };
for (const b of document.querySelectorAll("[data-open]")) b.onclick = () => { $("guide").showModal(); $("guide").scrollTop = 0; };
$("closeGuide").onclick = () => $("guide").close();
addEventListener("keydown", e => {
  const m = /^Digit([1-8])$/.exec(e.code);
  if (m && !$("game").hidden && !$("guide").open && !e.ctrlKey && !e.metaKey && !e.altKey) addToken(m[1] - 1, e.shiftKey ? -1 : 1);
});

try { $("name").value = localStorage.getItem("name") || ""; } catch {}
const invited = new URLSearchParams(location.search).get("room"), seat = store.get();
show("home");
if (invited) $("code").value = invited.slice(0, 4).toUpperCase();
if (seat && (!invited || invited.toUpperCase() === seat.code)) connect({ t: "resume", ...seat });
requestAnimationFrame(frame);
