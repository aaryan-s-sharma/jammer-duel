"use strict";
const $ = id => document.getElementById(id);
const C = { grid: "rgba(144,140,170,.14)", trace: "#c4a7e7", tx: "#9ccfd8", jam: "#eb6f92", text: "#6e6a86", gold: "#f6c177" };
const RANKS = [[0, "Dead air"], [1, "Mostly static"], [50, "Weak signal"], [95, "Solid copy"], [140, "Loud and clear"], [200, "Full bars!"]];
const rankOf = p => RANKS.filter(([min]) => p >= min).pop()[1];
const BITS = { BPSK: 1, QPSK: 2, "16QAM": 4, "64QAM": 6 };
const DATA = { none: 84, hamming: 48, rep3: 28 };
const still = matchMedia("(prefers-reduced-motion: reduce)");
const lin = d => 10 ** (d / 10), db = x => 10 * Math.log10(x);
const LOADOUTS = {
  Sprint: { mod: "16QAM", code: "none", mode: "multiplex", speed: 4, tough: 1, text: "Fast and fragile" },
  Cruise: { mod: "16QAM", code: "hamming", mode: "multiplex", speed: 3, tough: 2, text: "Balanced" },
  Tank: { mod: "QPSK", code: "rep3", mode: "multiplex", speed: 1, tough: 4, text: "Slow and tough" },
  Swarm: { mod: "QPSK", code: "hamming", mode: "spread", speed: 1, tough: 5, text: "Same data on every channel. No gold" },
};
const loadoutOf = t => Object.keys(LOADOUTS).find(n => ["mod", "code", "mode"].every(k => LOADOUTS[n][k] === t[k]));
const pips = n => "■".repeat(n) + "□".repeat(5 - n);
let advanced = false; try { advanced = localStorage.getItem("advanced") === "yes"; } catch {}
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
function showScore(el, f) { const who = +el.dataset.who; el.textContent = S.scores[who] - (f < 1 ? who === S.tx ? S.report.points : S.report.stolen : 0); }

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
const JAM_OPTS = [["mode", "Jamming style", "", [["continuous", "Steady", "on all the time"], ["pulsed", "Pulsed", "short bursts, 4× power"]]]];

function buildLoadouts() {
  const now = loadoutOf(cfg);
  $("options").innerHTML = `<fieldset><legend>Loadout</legend><div class="opts two cards">${Object.entries(LOADOUTS).map(([n, l]) =>
    `<label class="opt"><input type="radio" name="loadout" value="${n}" ${n === now ? "checked" : ""}><span><b>${n}${n === S.link.start ? "<em>good here</em>" : ""}</b>
      <small>${l.text}</small><small class="pips">Speed ${pips(l.speed)}<br>Tough ${pips(l.tough)}</small></span></label>`).join("")}</div></fieldset>`;
  $("options").onchange = e => { const { mod, code, mode } = LOADOUTS[e.target.value]; Object.assign(cfg, { mod, code, mode }); Sound.pick(); changed(); };
}
function buildOptions() {
  $("advBtn").hidden = !amTx(); $("advBtn").textContent = advanced ? "Back to loadouts" : "Advanced settings";
  if (amTx() && !advanced) return buildLoadouts();
  $("options").innerHTML = (amTx() ? TX_OPTS : JAM_OPTS).map(([k, title, cls, opts]) =>
    `<fieldset><legend>${title}</legend><div class="opts ${cls}">${opts.map(([v, l, s]) =>
      `<label class="opt"><input type="radio" name="${k}" value="${v}" ${cfg[k] === v ? "checked" : ""}><span>${l}<small data-k="${k}" data-v="${v}">${s || ""}</small></span></label>`).join("")}</div></fieldset>`).join("");
  $("options").onchange = e => { cfg[e.target.name] = e.target.value; Sound.pick(); changed(); };
}
function buildCols() {
  $("cols").innerHTML = S.noise.map((_, c) => `<div class="col${c === S.gold ? " gold" : ""}" data-c="${c}">
    <span class="info"></span>
    <button class="tok" data-d="1" type="button" aria-label="Add a token to channel ${c + 1}">+</button>
    <span class="n" aria-label="Tokens on channel ${c + 1}"></span>
    <button class="tok" data-d="-1" type="button" aria-label="Remove a token from channel ${c + 1}">−</button></div>`).join("");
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
/* Plain-language verdict for one channel: [css class, big word, small print]. */
function verdict(c) {
  const t = cfg.tokens[c]; if (!t) return ["", "", ""];
  if (!amTx()) {        // how hard this hits a typical two-token signal
    const left = db(2 * lin(S.link.txDb) / (lin(S.noise[c]) + t * lin(S.link.jamDb)));
    const stops = n => left < need[LOADOUTS[n].mod][LOADOUTS[n].code];
    return stops("Tank") ? ["good", "Heavy", "stops most"] : stops("Cruise") ? ["good", "Solid", "stops Cruise"] : stops("Sprint") ? ["risky", "Light", "stops Sprint"] : ["bad", "Too light", "add more"];
  }
  if (cfg.mode === "spread") {
    const snr = db(cfg.tokens.reduce((a, n, i) => a + n * lin(S.link.txDb - S.noise[i]), 0));
    return snr < need[cfg.mod][cfg.code] ? ["bad", "Too weak", "add channels"] : ["good", "Linked", "all in one"];
  }
  const s = survives(c);
  return s < 0 ? ["bad", "Too weak", "won't arrive"] : s === 0 ? ["risky", "Risky", "1 jam kills"] : ["good", "Strong", `takes ${plural(s, "jam")}`];
}
function estimate() {
  const per = 672 * BITS[cfg.mod] / 84 * DATA[cfg.code], on = cfg.tokens.map((t, c) => t ? c : -1).filter(c => c >= 0);
  if (!on.length) return "Put tokens on at least one channel, or nothing gets sent.";
  const pts = n => Math.min(S.link.cap, Math.round(100 * n * per / S.link.par)), bonus = cfg.mode !== "spread" && on.includes(S.gold) && survives(S.gold) >= 0 ? S.goldWorth - 1 : 0;
  if (cfg.mode === "spread") {
    const snr = db(on.reduce((a, c) => a + cfg.tokens[c] * lin(S.link.txDb - S.noise[c]), 0)), m = snr - need[cfg.mod][cfg.code];
    return m >= 0 ? `Scores about ${pts(1)} if it gets through.` : "Too weak, even with no jamming.";
  }
  const ok = on.filter(c => survives(c) >= 0).length;
  return ok ? `Scores about ${pts(ok + bonus)} if nothing gets jammed.` : "Every channel is too weak for this, even with no jamming.";
}

function updatePlan() {
  const mine = S.locked[S.you], tx = amTx(), left = S.budget - spent(), foe = S.names[1 - S.you];
  $("brief").innerHTML = `<span class="coin">×${S.goldWorth}</span> ${tx ? `Channel ${S.gold + 1} is gold. Get it through for triple points, or lose them to the jammer.`
    : `Channel ${S.gold + 1} is gold. If they use it and you stop it, you steal the points.`}`;
  $("tokens").innerHTML = `<i></i>`.repeat(left) + `<i class="used"></i>`.repeat(S.budget - left); $("tokens").setAttribute("aria-label", `${plural(left, "token")} left`);
  if (S.scanned && $("alert").hidden) Sound.scan();
  $("alert").hidden = !S.scanned; $("alert").textContent = `${foe} just scanned you and saw where your power was. Move it, or bluff.`;
  for (const el of $("cols").children) {
    const c = +el.dataset.c, t = cfg.tokens[c]; el.classList.toggle("on", t > 0);
    el.querySelector(".n").textContent = t;
    el.querySelector("[data-d='1']").disabled = mine || left <= 0; el.querySelector("[data-d='-1']").disabled = mine || !t;
    const [cls, word, why] = verdict(c), info = el.querySelector(".info");
    info.className = "info " + cls; info.innerHTML = word ? `<b>${word}</b><small>${why}</small>` : c === S.gold ? "<b class='lure'>Gold</b><small>empty</small>" : "";
  }
  for (const r of $("options").querySelectorAll("input")) r.disabled = mine;
  if (tx && advanced) for (const s of $("options").querySelectorAll("small")) {
    if (s.dataset.k === "mod") s.textContent = `${need[s.dataset.v][cfg.code].toFixed(0)} dB`;
    if (s.dataset.k === "code") s.textContent = { none: "full speed", hamming: "57% speed", rep3: "33% speed" }[s.dataset.v];
  }
  $("estimate").textContent = tx ? estimate() : S.scan ? "The dashed outline shows where their power was when you scanned." :
    "Pulse when your noise looks too light. Stay steady once it is heavy.";
  $("scanBtn").hidden = tx; $("scanBtn").disabled = !S.scanLeft || mine;
  $("scanBtn").textContent = S.scanLeft ? "Scan the transmitter" : "Scan used this turn";
  $("lockBtn").textContent = mine ? "Unlock and change" : "Lock in";
  $("foe").textContent = S.locked[1 - S.you] ? `${foe} is locked in` : `${foe} is choosing`;
  $("legend").textContent = tx ? "Keep your signal above the dashed line. The thin lilac line is background noise: low means a quiet channel."
    : "Rose is your jamming. Where the lilac noise line is low, the channel is quiet, and that's where they'd like to be.";
}

/* ---------- reveal ---------- */
const label = (t, kind) => {
  const on = t.tokens.map((n, c) => n ? `ch ${c + 1}${n > 1 ? ` (${n})` : ""}` : "").filter(Boolean).join(", ") || "no channels";
  return kind === "tx" ? [`${loadoutOf(t) ? loadoutOf(t) + ": " : ""}${t.mod.replace("QAM", "-QAM")}, ${{ none: "no protection", hamming: "Hamming(7,4)", rep3: "repeat ×3" }[t.code]}, ${t.mode === "spread" ? "spread" : "split"}`, on]
    : [t.mode === "pulsed" ? "Pulsed" : "Steady", on];
};
/* The story of the golden channel this burst: [css class, headline, detail, sound]. */
function goldStory(R) {
  const g = S.gold, sent = R.tx.tokens[g] > 0 && R.tx.mode !== "spread", hit = R.jam.tokens[g] > 0, [t, j] = [S.names[S.tx], S.names[1 - S.tx]];
  if (sent && R.stolen > R.goldBonus) return ["jam", `Gold stolen! +${R.stolen}`, `${j} stopped channel ${g + 1} and takes the points.`, "steal"];
  if (sent && R.goldBonus > 0) return ["tx", `Gold banked! +${R.goldBonus} bonus`, R.stolen ? `${j} still grabbed ${R.stolen} of it.` : hit ? "Straight through the jamming." : `${j} left it wide open.`, "coin"];
  if (sent) return ["", "Gold missed", "It was on the gold, but nothing extra got through.", ""];
  if (R.tx.mode === "spread" && R.tx.tokens[g]) return ["", "Gold skipped", `${t} went with Swarm, so there was nothing to win or steal.`, ""];
  if (hit) return ["tx", "Bluffed!", `${j} spent ${plural(R.jam.tokens[g], "token")} guarding gold nobody sent.`, "coin"];
  return ["", "Gold untouched", "Nobody went for it.", ""];
}
function buildReveal() {
  const R = S.report;
  $("cols").innerHTML = R.channels.map((ch, c) => `<div class="col${c === S.gold ? " gold" : ""}"><canvas data-c="${c}" width="160" height="160" role="img"
    aria-label="Channel ${c + 1}: ${ch.packets ? `${ch.ok} of ${ch.packets} packets` : "unused"}"></canvas>
    <div class="strip">${ch.strip.map(() => "<i></i>").join("")}</div>
    <span class="info">${ch.packets ? `<b>${Math.round(100 * ch.ok / ch.packets)}%</b><small>got through</small>` : "<small>unused</small>"}</span></div>`).join("");
  const set = (id, kind) => { const [a, b] = label(R[kind], kind); return `<div style="--c:${C[kind]}"><dt></dt><dd>${a}<br>${b}</dd></div>`; };
  $("setups").innerHTML = set(0, "tx") + set(1, "jam");
  const dt = $("setups").querySelectorAll("dt");
  dt[0].textContent = S.names[S.tx] + " sent"; dt[1].textContent = S.names[1 - S.tx] + " jammed";
  $("notes").replaceChildren(...R.notes.map(n => Object.assign(document.createElement("p"), { textContent: n })));
  $("theory").hidden = !R.theory.length;
  $("theoryText").replaceChildren(...R.theory.map(n => Object.assign(document.createElement("p"), { textContent: n })));
  $("alert").hidden = true; $("tokens").innerHTML = "";
  $("brief").textContent = R.sent ? `${Math.round(100 * R.bits / R.sent)}% of the data got through.` : "Nothing was sent.";
  $("pointsFor").textContent = `for ${S.names[S.tx]}. Around 100 is an even burst.`;
  $("legend").textContent = R.tx.mode === "spread" ? "Each square is what one channel received. Neat dots are clean, rose dots are errors. All copies are combined."
    : "Each square is what that channel received. Neat dots are clean, rose dots are errors. Filled squares are packets that made it.";
  paintReveal(0); Scene.burst(R, S.gold);
}
function paintReveal(f) {
  const R = S.report;
  $("points").textContent = Math.round(R.points * f); $("rank").textContent = f < 1 ? "" : rankOf(R.points); showGold(f);
  for (const i of [0, 1]) if ($("s" + i).children[1].dataset.who) showScore($("s" + i).children[1], f);
  document.querySelectorAll(".strip").forEach((s, c) => [...s.children].forEach((i, k, a) => i.classList.toggle("ok", !!R.channels[c].strip[k] && k < f * a.length)));
  for (const cv of $("cols").querySelectorAll("canvas")) {
    const g = cv.getContext("2d"), pts = R.channels[cv.dataset.c].points; g.clearRect(0, 0, 160, 160);
    g.strokeStyle = C.grid; g.lineWidth = 1.5; g.beginPath(); g.moveTo(80, 8); g.lineTo(80, 152); g.moveTo(8, 80); g.lineTo(152, 80); g.stroke();
    pts.slice(0, Math.round(pts.length * f)).forEach(([x, y, bad]) => {
      x = 80 + Math.max(-1.9, Math.min(1.9, x)) * 38; y = 80 - Math.max(-1.9, Math.min(1.9, y)) * 38;
      g.fillStyle = bad ? C.jam : C.tx; g.globalAlpha = bad ? .9 : .7;
      g.beginPath(); g.arc(x, y, bad ? 3 : 2.6, 0, 6.3); g.fill();
    }); g.globalAlpha = 1;
  }
}
let told = null;
function showGold(f) {
  const box = $("goldBox"); box.hidden = f < 1; if (f < 1) { told = null; return; }
  if (told === S.id) return; told = S.id;
  const [cls, head, text, sound] = goldStory(S.report); box.className = "gold-box " + cls;
  box.children[0].textContent = head; box.children[1].textContent = text; if (sound) Sound[sound]();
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
  const took = p => S.history.filter(h => h.tx !== p).reduce((n, h) => n + h.stolen, 0);
  row(body, "td", ["Gold stolen while jamming", took(S.you), took(1 - S.you)]);
  row(t.createTFoot(), "td", ["Total", a, b]);
  $("rematchBtn").disabled = S.ready[S.you] || !S.online[1 - S.you];
  $("rematchInfo").textContent = !S.online[1 - S.you] ? `${foe} has left the room.` : S.ready[S.you] ? `Waiting for ${foe}.` : S.ready[1 - S.you] ? `${foe} wants a rematch.` : "";
}

/* ---------- spectrum screen: smooth curves on a quiet grid ---------- */
const LO = -10, HI = 36;
const smooth = u => { const e = Math.min(u, 1 - u); return e < .1 ? 0 : e > .26 ? 1 : .5 - .5 * Math.cos(Math.PI * (e - .1) / .16); };
function spectrum(cv, d) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
  if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = w * r; cv.height = h * r; }
  const g = cv.getContext("2d"); g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, w, h);
  const small = w < 560, x0 = small ? 0 : 40, W = w - x0, cw = W / 8, top = 10, base = h - 24;
  const Y = v => base - (Math.max(LO, Math.min(HI, v)) - LO) / (HI - LO) * (base - top);
  g.lineCap = g.lineJoin = "round";
  g.font = "500 12px Inter, -apple-system, 'Segoe UI', sans-serif"; g.textBaseline = "middle";
  g.strokeStyle = C.grid; g.lineWidth = 1;
  for (let v = 0; v <= 30; v += 10) { g.beginPath(); g.moveTo(x0, Y(v) + .5); g.lineTo(w, Y(v) + .5); g.stroke(); }
  g.fillStyle = C.text; g.textAlign = "right";
  if (x0) for (let v = 0; v <= 30; v += 10) g.fillText(v === 30 ? "30 dB" : v, x0 - 8, Y(v));
  g.textAlign = "center"; for (let c = 0; c < 8; c++) g.fillText((small ? "" : "ch ") + (c + 1), x0 + (c + .5) * cw, h - 9);

  if (d.gold >= 0) {                                             // the golden channel: a soft band
    const l = x0 + d.gold * cw, grad = g.createLinearGradient(0, top, 0, base);
    grad.addColorStop(0, "rgba(246,193,119,.09)"); grad.addColorStop(1, "rgba(246,193,119,0)");
    g.fillStyle = grad; g.fillRect(l + 3, top, cw - 6, base - top);
    g.fillStyle = C.gold; g.fillRect(l + cw * .3, top - 4, cw * .4, 2);
  }
  // One smooth hump per powered channel. `level` gives linear power for a channel.
  const humps = (level, color, wobble) => {
    for (let c = 0; c < 8; c++) {
      const p = level(c); if (!p) continue;
      const l = x0 + c * cw, peak = db(p), grad = g.createLinearGradient(0, Y(peak), 0, base);
      grad.addColorStop(0, color + "66"); grad.addColorStop(1, color + "08");
      g.beginPath(); g.moveTo(l, base);
      for (let i = 0; i <= 40; i++) {
        const u = i / 40, s = smooth(u), jig = s > .98 ? (Math.random() - .5) * wobble : 0;
        g.lineTo(l + u * cw, Y(LO + (peak - LO) * s + jig));
      }
      g.lineTo(l + cw, base); g.fillStyle = grad; g.fill();
      g.strokeStyle = color; g.lineWidth = 2; g.stroke();
    }
  };
  if (d.tx) humps(c => d.tx[c] * lin(d.txDb), C.tx, .6);
  if (d.jam) humps(c => d.jam[c] * lin(d.jamDb), C.jam, d.pulsed ? 5 : 1);
  g.strokeStyle = C.trace; g.lineWidth = 1.5; g.globalAlpha = .75; g.beginPath();   // background noise floor
  for (let x = 0; x <= W; x += 3) { const c = Math.min(7, Math.floor(x / cw)); g[x ? "lineTo" : "moveTo"](x0 + x, Y(d.noise[c] + (Math.random() - .5) * 1.2)); }
  g.stroke(); g.globalAlpha = 1;
  g.setLineDash([5, 5]);
  if (d.ghost) d.ghost.forEach((n, c) => {                       // scan result: a dashed outline
    if (!n) return; const l = x0 + c * cw + cw * .14, rr = x0 + (c + 1) * cw - cw * .14, y = Y(db(n) + d.txDb);
    g.strokeStyle = C.tx; g.lineWidth = 1.5; g.strokeRect(l, y, rr - l, base - y);
  });
  if (d.need != null) { g.strokeStyle = "rgba(255,255,255,.85)"; g.lineWidth = 1.5; d.tx.forEach((n, c) => {
    if (!n) return; const y = Y(db(lin(d.noise[c]) + (d.jam ? d.jam[c] * lin(d.jamDb) : 0)) + d.need);
    g.beginPath(); g.moveTo(x0 + c * cw + cw * .12, y); g.lineTo(x0 + (c + 1) * cw - cw * .12, y); g.stroke(); }); }
  g.setLineDash([]);
}

let drawn = 0, lastTick = 0;
function frame(now) {
  requestAnimationFrame(frame);
  if (now - drawn < 80 || $("game").hidden || !S) return; drawn = now;
  const left = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const base = { noise: S.noise, gold: S.gold, txDb: S.link.txDb, jamDb: S.link.jamDb };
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
$("easyBtn").onclick = () => begin({ t: "solo", level: "easy" });
$("hardBtn").onclick = () => begin({ t: "solo", level: "hard" });
$("advBtn").onclick = () => { advanced = !advanced; try { localStorage.setItem("advanced", advanced ? "yes" : "no"); } catch {} Sound.pick(); buildOptions(); updatePlan(); };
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
