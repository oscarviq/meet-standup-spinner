// Meet Standup Spinner — content script for meet.google.com
//
// How it works:
//  - Scans Meet's participant tiles ([data-participant-id]) for names, live video streams and avatars.
//  - A small control panel (toggled from the toolbar icon) lets the host spin, skip people, undo, reset.
//  - A pop-out "stage" window re-uses the same live MediaStreams to show a clean grid of faces with the
//    spin highlight. The host presents that window in Meet, so everyone sees the spin with no video tunnel.
//  - The "who has gone" list is saved per meeting link, per day, so it starts fresh every day.

(() => {
  "use strict";
  if (window.__mssLoaded) return;
  window.__mssLoaded = true;

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  const PREFIX = "mss:v1:";
  const SCAN_MS = 500;
  const STAGE_NAME = "mss-stage";
  const STAGE_TITLE = "Standup Spinner — Stage";

  const todayStr = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
  const storageKey = () => `${PREFIX}${location.pathname}:${todayStr()}`;
  const norm = (s) => (s || "").trim().toLowerCase();
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const initials = (name) =>
    (name || "")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("") || "?";
  const rand = (n) => {
    const a = new Uint32Array(1);
    crypto.getRandomValues(a);
    return a[0] % n;
  };
  const safeGet = (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  };
  const safeSet = (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  const setText = (el, txt) => {
    if (el.textContent !== txt) el.textContent = txt;
  };
  const stageAlive = () => !!(stage && !stage.win.closed);
  // Timers run in the stage window when it's open: it's the visible window while presenting.
  const later = (fn, ms) => (stageAlive() ? stage.win : window).setTimeout(fn, ms);

  // ---------------------------------------------------------------------------
  // State + persistence
  // ---------------------------------------------------------------------------
  const state = {
    key: null,
    participants: new Map(), // id -> { id, name, video, avatar, visible }
    done: [], // [{ id, name }] in speaking order
    skipped: new Set(), // participant ids and "name:<normalized name>"
    renames: {}, // id -> display name
    spinning: false,
    highlightId: null,
    panelOpen: false,
    minimized: false,
    resetArmedUntil: 0,
    copiedUntil: 0,
    flash: "",
    sound: safeGet("mss:sound") !== "off",
  };

  function restore() {
    state.key = storageKey();
    let s = {};
    try {
      s = JSON.parse(localStorage.getItem(state.key)) || {};
    } catch {}
    state.done = Array.isArray(s.done) ? s.done : [];
    state.skipped = new Set(Array.isArray(s.skipped) ? s.skipped : []);
    state.renames = s.renames && typeof s.renames === "object" ? s.renames : {};
  }

  function save() {
    safeSet(
      state.key,
      JSON.stringify({ done: state.done, skipped: [...state.skipped], renames: state.renames })
    );
  }

  function cleanupOldDays() {
    try {
      const today = ":" + todayStr();
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PREFIX) && !k.endsWith(today)) localStorage.removeItem(k);
      }
    } catch {}
  }

  const roster = () => [...state.participants.values()];
  const isSkipped = (p) => state.skipped.has(p.id) || state.skipped.has("name:" + norm(p.name));

  // Index in the speaking order, or -1. Matches by id; falls back to name when that id is no longer in
  // the call (people who drop and rejoin get a new id).
  function doneIndex(p) {
    for (let i = 0; i < state.done.length; i++) {
      const d = state.done[i];
      if (d.id === p.id) return i;
      if (!state.participants.has(d.id) && norm(d.name) === norm(p.name)) return i;
    }
    return -1;
  }

  const pool = () => roster().filter((p) => !isSkipped(p) && doneIndex(p) < 0);

  function toggleSkip(p) {
    if (!p) return;
    const nameKey = "name:" + norm(p.name);
    if (isSkipped(p)) {
      state.skipped.delete(p.id);
      state.skipped.delete(nameKey);
    } else {
      state.skipped.add(p.id);
      state.skipped.add(nameKey);
    }
    save();
  }

  // ---------------------------------------------------------------------------
  // Reading Meet's DOM
  // ---------------------------------------------------------------------------
  const LIGATURE = /^[a-z]+(_[a-z]+)+$/; // material icon names like "mic_off", "more_vert"

  function isShown(el) {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function readName(tile) {
    const selfEl = tile.querySelector("[data-self-name]");
    const selfName = selfEl && selfEl.getAttribute("data-self-name");
    if (selfName && norm(selfName) !== "you") return selfName.trim();

    const walker = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.nodeValue.trim();
      if (!t || t.length > 60 || LIGATURE.test(t)) continue;
      const parent = n.parentElement;
      if (!parent || parent.closest('i, button, [role="button"], [aria-hidden="true"], style, script')) continue;
      if (!isShown(parent)) continue;
      return t;
    }
    return null;
  }

  function findVideo(els) {
    let best = null;
    let bestArea = 0;
    for (const el of els) {
      for (const v of el.querySelectorAll("video")) {
        const s = v.srcObject;
        if (!s || typeof s.getVideoTracks !== "function") continue;
        if (!s.getVideoTracks().some((t) => t.readyState === "live" && !t.muted)) continue;
        if (!v.videoWidth || !isShown(v)) continue;
        const r = v.getBoundingClientRect();
        const a = r.width * r.height;
        if (a > bestArea) {
          best = v;
          bestArea = a;
        }
      }
    }
    return best;
  }

  function findAvatar(els) {
    let best = null;
    let bestW = 0;
    for (const el of els) {
      for (const img of el.querySelectorAll("img")) {
        if (!/^https?:/.test(img.src) || img.naturalWidth < 32 || !isShown(img)) continue;
        const w = img.getBoundingClientRect().width;
        if (w > bestW) {
          best = img.src;
          bestW = w;
        }
      }
    }
    return best;
  }

  function scan() {
    if (state.key !== storageKey()) {
      // New meeting link or a new day.
      restore();
      state.participants.clear();
    }

    const groups = new Map();
    for (const el of document.querySelectorAll("[data-participant-id]")) {
      const id = el.getAttribute("data-participant-id");
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(el);
    }

    const seen = new Set();
    for (const [id, els] of groups) {
      // The largest element for this id is the tile (or the People-panel row if no tile is shown).
      let tile = null;
      let area = 0;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        const a = r.width * r.height;
        if (r.width >= 40 && r.height >= 24 && a > area) {
          tile = el;
          area = a;
        }
      }
      if (!tile) continue;
      const name = readName(tile);
      if (name && /\bpresent(ation|ing)\b/i.test(name)) continue; // screen-share tiles

      const entry = state.participants.get(id) || { id, name: null, avatar: null };
      entry.name = state.renames[id] || name || entry.name || `Guest ${state.participants.size + 1}`;
      entry.video = findVideo(els);
      entry.avatar = findAvatar(els) || entry.avatar;
      entry.visible = true;
      state.participants.set(id, entry);
      seen.add(id);
    }

    // People stay in the roster when their tile scrolls off screen (e.g. while presenting); the host
    // can leave them out from the panel if they actually left.
    for (const [id, p] of state.participants) {
      if (!seen.has(id)) {
        p.visible = false;
        p.video = null;
      }
    }

    if (stage && stage.win.closed) stage = null;
    if (signature() !== lastSig) renderPanel();
    renderStage();
  }

  // ---------------------------------------------------------------------------
  // Spin
  // ---------------------------------------------------------------------------
  function spin() {
    if (state.spinning) return;
    const ids = pool().map((p) => p.id);
    if (!ids.length) {
      beep(180, 0.15, 0.05, "sawtooth");
      return;
    }

    const winner = ids[rand(ids.length)];

    // Gaps between jumps grow ~10% each step: fast at first, then slowing down.
    let delays = [];
    for (let d = 45; d < 560; d *= 1.1) delays.push(d);
    if (ids.length === 1) delays = delays.slice(-5);

    // Build the jump sequence backwards from the winner so it never lands on the same tile twice in a row.
    const seq = new Array(delays.length);
    seq[seq.length - 1] = winner;
    for (let i = seq.length - 2; i >= 0; i--) {
      const options = ids.filter((id) => id !== seq[i + 1]);
      seq[i] = options.length ? options[rand(options.length)] : winner;
    }

    state.spinning = true;
    renderAll();

    let i = 0;
    const step = () => {
      state.highlightId = seq[i];
      tick(i / seq.length);
      renderStage();
      i++;
      if (i < seq.length) later(step, delays[i]);
      else later(() => finish(winner), 650);
    };
    step();
  }

  function finish(winnerId) {
    const p = state.participants.get(winnerId);
    state.done.push({ id: winnerId, name: p ? p.name : "Someone" });
    state.spinning = false;
    state.highlightId = null;
    save();
    const finale = pool().length === 0;
    fanfare(finale);
    renderAll();
    celebrate(winnerId, finale);
  }

  function undo() {
    if (state.spinning || !state.done.length) return;
    state.done.pop();
    save();
    renderAll();
  }

  // ---------------------------------------------------------------------------
  // Sound (plays on the host's computer only)
  // ---------------------------------------------------------------------------
  let audio = null;
  function beep(freq, dur, vol = 0.04, type = "square", when = 0) {
    if (!state.sound) return;
    try {
      audio = audio || new AudioContext();
      if (audio.state === "suspended") audio.resume();
      const t0 = audio.currentTime + when;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    } catch {}
  }
  const tick = (progress) => beep(700 + progress * 500, 0.035, 0.03, "triangle");
  function fanfare(finale) {
    const notes = finale ? [523, 659, 784, 1047, 784, 1047] : [523, 659, 784];
    notes.forEach((f, i) => beep(f, 0.2, 0.05, "triangle", i * 0.12));
  }

  // ---------------------------------------------------------------------------
  // Stage window
  // ---------------------------------------------------------------------------
  let stage = null;

  const STAGE_CSS = `
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; }
    body {
      display: flex; flex-direction: column; overflow: hidden;
      background: radial-gradient(ellipse at top, #22253a 0%, #0f1016 70%);
      color: #fff; font-family: "Google Sans", Roboto, system-ui, sans-serif;
    }
    .top { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px; padding: 18px 28px 10px; }
    .title { font-size: 18px; opacity: .7; font-weight: 600; }
    .now { font-size: 32px; font-weight: 700; text-align: center; white-space: nowrap; }
    .progress { font-size: 16px; opacity: .8; text-align: right; }
    .grid { flex: 1; min-height: 0; display: grid; gap: 14px; align-content: center; justify-content: center; padding: 8px 24px 24px; }
    .empty { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 20px; opacity: .6; pointer-events: none; }
    .card {
      position: relative; aspect-ratio: 16 / 9; border-radius: 16px; overflow: hidden;
      background: #2c2f3f; container-type: inline-size;
      transition: transform .12s ease, box-shadow .12s ease;
    }
    .card video, .card .avatar, .card .initials { transition: filter .4s ease, opacity .4s ease; }
    .card video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: none; }
    .card.has-video video { display: block; }
    .card .avatar {
      position: absolute; left: 50%; top: 50%; width: 34%; aspect-ratio: 1; transform: translate(-50%, -50%);
      border-radius: 50%; object-fit: cover; display: none;
    }
    .card.has-avatar .avatar { display: block; }
    .card .initials {
      position: absolute; left: 50%; top: 50%; width: 34%; aspect-ratio: 1; transform: translate(-50%, -50%);
      border-radius: 50%; background: #5b6bd6; display: flex; align-items: center; justify-content: center;
      font-size: 12cqw; font-weight: 700;
    }
    .card.has-video .initials, .card.has-avatar .initials { display: none; }
    .card .name {
      position: absolute; left: 12px; bottom: 10px; right: 12px; font-weight: 600;
      font-size: clamp(12px, 4.2cqw, 24px); text-shadow: 0 1px 4px rgba(0,0,0,.9);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .card .badge {
      position: absolute; top: 10px; left: 10px; display: none; padding: 4px 12px; border-radius: 999px;
      background: rgba(20,21,28,.85); font-weight: 700; font-size: clamp(11px, 3.6cqw, 18px);
    }
    .card.done .badge, .card.winner .badge { display: block; }
    .card.done video, .card.done .avatar, .card.done .initials { filter: grayscale(1) brightness(.35); }
    .card.done .name { opacity: .55; }
    .card.hl {
      transform: scale(1.045); z-index: 2;
      box-shadow: 0 0 0 5px #fbbc04, 0 0 40px 10px rgba(251,188,4,.6);
    }
    .card.winner { z-index: 2; animation: pulse 1.1s ease-in-out infinite alternate; }
    .card.winner .badge {
      left: 50%; top: 12px; transform: translateX(-50%); white-space: nowrap;
      background: #1e8e3e; font-size: clamp(14px, 6cqw, 34px); padding: 6px 18px;
    }
    @keyframes pulse {
      from { box-shadow: 0 0 0 6px #34a853, 0 0 24px 4px rgba(52,168,83,.45); }
      to   { box-shadow: 0 0 0 6px #34a853, 0 0 60px 20px rgba(52,168,83,.9); }
    }
    .foot { display: flex; justify-content: center; padding: 0 0 16px; }
    .spin {
      background: rgba(255,255,255,.1); color: #fff; border: 0; border-radius: 999px;
      padding: 8px 20px; font: inherit; font-size: 14px; cursor: pointer;
    }
    .spin:hover:not(:disabled) { background: rgba(255,255,255,.18); }
    .spin:disabled { opacity: .4; cursor: default; }
    .confetti { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 10; }
  `;

  function openStage() {
    if (stageAlive()) {
      stage.win.focus();
      return;
    }
    const win = window.open("", STAGE_NAME, "popup=yes,width=1280,height=760");
    if (!win) {
      flash("The pop-up was blocked. Allow pop-ups for meet.google.com and try again.");
      return;
    }
    buildStage(win);
    win.focus();
  }

  function buildStage(win) {
    const doc = win.document;
    doc.title = STAGE_TITLE;
    doc.head.replaceChildren();
    doc.body.replaceChildren();

    const make = (tag, cls, parent, text) => {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text) e.textContent = text;
      if (parent) parent.append(e);
      return e;
    };

    make("title", null, doc.head, STAGE_TITLE);
    make("style", null, doc.head, STAGE_CSS);

    const top = make("header", "top", doc.body);
    make("div", "title", top, "🎡 Standup");
    const now = make("div", "now", top);
    const progress = make("div", "progress", top);
    const grid = make("main", "grid", doc.body);
    const empty = make("div", "empty", doc.body, "Waiting for people to join…");
    const foot = make("footer", "foot", doc.body);
    const spinBtn = make("button", "spin", foot, "Spin (Space)");
    spinBtn.addEventListener("click", () => spin());
    const canvas = make("canvas", "confetti", doc.body);

    win.addEventListener("keydown", (e) => {
      if (e.code === "Space" || e.key === "Enter") {
        e.preventDefault();
        spin();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      }
    });
    win.addEventListener("resize", () => layoutGrid());

    stage = { win, doc, grid, now, progress, empty, spinBtn, canvas, cards: new Map(), particles: [], animating: false, cols: "" };
    renderStage();
    renderPanel();
  }

  function makeCard(doc) {
    const el = doc.createElement("div");
    el.className = "card";
    const video = doc.createElement("video");
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    const img = doc.createElement("img");
    img.className = "avatar";
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    const ini = doc.createElement("div");
    ini.className = "initials";
    const name = doc.createElement("div");
    name.className = "name";
    const badge = doc.createElement("div");
    badge.className = "badge";
    el.append(video, img, ini, name, badge);
    return { el, video, img, initials: ini, name, badge };
  }

  function renderStage() {
    if (!stageAlive()) return;
    const { doc, grid, cards } = stage;
    const shown = roster().filter((p) => !isSkipped(p));
    const shownIds = new Set(shown.map((p) => p.id));

    for (const [id, card] of cards) {
      if (!shownIds.has(id)) {
        card.video.srcObject = null;
        card.el.remove();
        cards.delete(id);
      }
    }

    const lastIdx = state.done.length - 1;
    shown.forEach((p, i) => {
      let card = cards.get(p.id);
      if (!card) {
        card = makeCard(doc);
        cards.set(p.id, card);
      }
      if (grid.children[i] !== card.el) grid.insertBefore(card.el, grid.children[i] || null);

      const stream = (p.video && p.video.srcObject) || null;
      if (card.video.srcObject !== stream) {
        card.video.srcObject = stream;
        if (stream) card.video.play().catch(() => {});
      }
      card.el.classList.toggle("has-video", !!stream);
      if (p.avatar && card.img.dataset.src !== p.avatar) {
        card.img.dataset.src = p.avatar;
        card.img.src = p.avatar;
      }
      card.el.classList.toggle("has-avatar", !stream && !!p.avatar);
      setText(card.initials, initials(p.name));
      setText(card.name, p.name);

      const di = doneIndex(p);
      const isWinner = !state.spinning && di >= 0 && di === lastIdx;
      card.el.classList.toggle("winner", isWinner);
      card.el.classList.toggle("done", di >= 0 && !isWinner);
      card.el.classList.toggle("hl", state.spinning && state.highlightId === p.id);
      setText(card.badge, isWinner ? "🎤 You're up!" : di >= 0 ? `✓ #${di + 1}` : "");
    });

    const remaining = pool().length;
    const doneCount = state.done.length;
    const last = state.done[lastIdx];
    const total = doneCount + remaining;

    let nowText;
    if (state.spinning) nowText = "🎡 Who's next…";
    else if (last) nowText = `🎤 Up now: ${last.name}`;
    else if (!shown.length) nowText = "";
    else nowText = "Ready to spin";
    setText(stage.now, nowText);

    let progressText = "";
    if (total) {
      progressText = `${doneCount} of ${total} done`;
      if (remaining === 0 && doneCount) progressText += " · That's everyone! 🎉";
      else if (!state.spinning) progressText += ` · ${remaining} to go`;
    }
    setText(stage.progress, progressText);

    stage.empty.style.display = shown.length ? "none" : "flex";
    stage.spinBtn.disabled = state.spinning || remaining === 0;
    setText(stage.spinBtn, remaining === 0 && doneCount ? "All done 🎉" : "Spin (Space)");

    layoutGrid();
  }

  // Pick the column count that makes 16:9 cards as large as possible in the window.
  function layoutGrid() {
    if (!stageAlive()) return;
    const { grid } = stage;
    const n = grid.children.length;
    if (!n) return;
    const GAP = 14;
    const W = grid.clientWidth - 48;
    const H = grid.clientHeight - 32;
    let bestW = 0;
    let bestCols = 1;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const w = Math.min((W - GAP * (cols - 1)) / cols, ((H - GAP * (rows - 1)) / rows) * (16 / 9));
      if (w > bestW) {
        bestW = w;
        bestCols = cols;
      }
    }
    const cols = `repeat(${bestCols}, ${Math.max(80, Math.floor(bestW))}px)`;
    if (stage.cols !== cols) {
      stage.cols = cols;
      grid.style.gridTemplateColumns = cols;
    }
  }

  // ---------------------------------------------------------------------------
  // Confetti (in the stage window)
  // ---------------------------------------------------------------------------
  const CONFETTI_COLORS = ["#fbbc04", "#34a853", "#4285f4", "#ea4335", "#a142f4", "#24c1e0"];

  function celebrate(id, finale) {
    if (!stageAlive()) return;
    const card = stage.cards.get(id);
    const r = card ? card.el.getBoundingClientRect() : null;
    const x = r ? r.left + r.width / 2 : stage.win.innerWidth / 2;
    const y = r ? r.top + r.height / 3 : stage.win.innerHeight / 3;
    burst(x, y, finale ? 160 : 90);
    if (finale) {
      later(() => {
        if (!stageAlive()) return;
        burst(stage.win.innerWidth * 0.15, stage.win.innerHeight * 0.4, 120);
        burst(stage.win.innerWidth * 0.85, stage.win.innerHeight * 0.4, 120);
      }, 350);
    }
  }

  function burst(x, y, count) {
    if (!stageAlive()) return;
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 4 + Math.random() * 9;
      stage.particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 6,
        rot: Math.random() * Math.PI,
        vrot: (Math.random() - 0.5) * 0.3,
        w: 6 + Math.random() * 6,
        h: 4 + Math.random() * 4,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        life: 0,
      });
    }
    if (!stage.animating) {
      stage.animating = true;
      stage.win.requestAnimationFrame(drawConfetti);
    }
  }

  function drawConfetti() {
    if (!stageAlive()) return;
    const { win, canvas, particles } = stage;
    const dpr = win.devicePixelRatio || 1;
    const W = win.innerWidth;
    const H = win.innerHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.vy += 0.25;
      p.vx *= 0.99;
      p.vy *= 0.99;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vrot;
      p.life++;
      if (p.y > H + 30 || p.life > 400) {
        particles.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.life * 0.1 + p.rot)));
      ctx.restore();
    }
    if (particles.length) win.requestAnimationFrame(drawConfetti);
    else stage.animating = false;
  }

  // ---------------------------------------------------------------------------
  // Host control panel (inside the Meet page)
  // ---------------------------------------------------------------------------
  let panelHost = null;
  let panelEl = null;
  let lastSig = "";

  const PANEL_CSS = `
    :host { all: initial; }
    .panel {
      position: fixed; left: 16px; bottom: 96px; width: 300px; max-height: 72vh; z-index: 2147483647;
      display: flex; flex-direction: column; overflow: hidden;
      background: #202124; color: #e8eaed; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,.5);
      font: 14px/1.4 "Google Sans", Roboto, system-ui, sans-serif;
    }
    .hdr { display: flex; align-items: center; gap: 4px; padding: 10px 10px 10px 14px; background: #2d2e31; cursor: move; user-select: none; }
    .hdr .t { flex: 1; font-weight: 600; }
    .icon { background: none; border: 0; color: inherit; cursor: pointer; font-size: 15px; padding: 2px 8px; border-radius: 6px; }
    .icon:hover { background: rgba(255,255,255,.1); }
    .body { padding: 12px 14px 14px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
    .btn {
      background: #3c4043; color: #e8eaed; border: 0; border-radius: 10px; padding: 8px 10px;
      font: inherit; cursor: pointer; text-align: center;
    }
    .btn:hover:not(:disabled) { filter: brightness(1.15); }
    .btn:disabled { opacity: .45; cursor: default; }
    .btn.accent { background: #394457; color: #d2e3fc; }
    .btn.primary { background: #8ab4f8; color: #202124; font-weight: 700; font-size: 15px; padding: 11px; }
    .btn.danger { background: #8c1d18; color: #fff; }
    .btn.sm { font-size: 12px; padding: 6px 4px; flex: 1; }
    .row { display: flex; gap: 6px; }
    .status { font-size: 13px; color: #bdc1c6; }
    .status b { color: #fff; }
    .flash { font-size: 12px; color: #f28b82; }
    .hint { font-size: 11px; color: #9aa0a6; }
    .sec { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: #9aa0a6; margin-bottom: 6px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 4px; }
    .chip {
      border: 1px solid #5f6368; background: transparent; color: #e8eaed; border-radius: 999px;
      padding: 3px 10px; cursor: pointer; font: inherit; font-size: 13px;
    }
    .chip:hover { background: rgba(255,255,255,.08); }
    .chip.skipped { text-decoration: line-through; opacity: .45; }
    .chip.away { border-style: dashed; }
    ol { margin: 0; padding-left: 22px; }
    li { margin: 2px 0; }
    .link { background: none; border: 0; padding: 0; color: #e8eaed; font: inherit; cursor: pointer; text-align: left; }
    .link:hover { text-decoration: line-through; color: #9aa0a6; }
  `;

  function ensurePanel() {
    if (panelHost) return;
    panelHost = document.createElement("div");
    panelHost.id = "mss-host";
    const root = panelHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    panelEl = document.createElement("div");
    panelEl.className = "panel";
    root.append(style, panelEl);
    document.documentElement.append(panelHost);
    panelEl.addEventListener("click", onPanelClick);
    panelEl.addEventListener("contextmenu", onPanelContextMenu);
    panelEl.addEventListener("mousedown", onDragStart);
  }

  function signature() {
    return [
      state.panelOpen,
      state.minimized,
      state.spinning,
      state.flash,
      state.done.map((d) => d.name).join(","),
      [...state.skipped].join(","),
      stageAlive(),
      ...roster().map((p) => `${p.id}|${p.name}|${p.visible}`),
    ].join("\n");
  }

  function renderPanel() {
    lastSig = signature();
    if (!panelHost) return;
    panelHost.style.display = state.panelOpen ? "" : "none";
    if (!state.panelOpen) return;

    const people = roster();
    const remaining = pool();
    const last = state.done[state.done.length - 1];
    const now = Date.now();
    const stageOpen = stageAlive();

    let status;
    if (!people.length) status = "No one found yet. Join the call. To load everyone, open Meet's <b>People</b> panel.";
    else if (state.spinning) status = "Spinning…";
    else if (last && !remaining.length) status = `🎤 <b>${esc(last.name)}</b> is last. That's everyone! 🎉`;
    else if (last) status = `🎤 Up now: <b>${esc(last.name)}</b>`;
    else status = `${remaining.length} in the pool. Ready when you are.`;

    const notDone = people.filter((p) => doneIndex(p) < 0);
    const chips =
      notDone
        .map((p) => {
          const sk = isSkipped(p);
          const tip = `${p.visible ? "" : "Not on screen right now. "}Click to ${sk ? "include" : "leave out"}. Right-click to rename.`;
          return `<button class="chip${sk ? " skipped" : ""}${p.visible ? "" : " away"}" data-act="skip" data-id="${esc(p.id)}" title="${esc(tip)}">${esc(p.name)}</button>`;
        })
        .join("") || `<span class="hint">Nobody left.</span>`;

    const order = state.done
      .map((d, i) => `<li><button class="link" data-act="putback" data-idx="${i}" title="Put back in the pool">${esc(d.name)}</button></li>`)
      .join("");

    const armed = now < state.resetArmedUntil;

    panelEl.innerHTML = `
      <div class="hdr">
        <span class="t">🎡 Standup Spinner</span>
        <button class="icon" data-act="min" title="${state.minimized ? "Expand" : "Minimize"}">${state.minimized ? "▢" : "–"}</button>
        <button class="icon" data-act="close" title="Hide (click the toolbar icon to reopen)">✕</button>
      </div>
      ${
        state.minimized
          ? ""
          : `<div class="body">
        <button class="btn ${stageOpen ? "" : "accent"}" data-act="stage">${stageOpen ? "Stage window is open (bring to front)" : "Open stage window"}</button>
        ${stageOpen ? "" : `<div class="hint">Then present it: <b>Present now → A window → “${STAGE_TITLE}”</b>.</div>`}
        <button class="btn primary" data-act="spin" ${state.spinning || !remaining.length ? "disabled" : ""}>${
          remaining.length ? `Who's next? (${remaining.length} left)` : "Everyone's gone 🎉"
        }</button>
        <div class="status">${status}</div>
        ${state.flash ? `<div class="flash">${esc(state.flash)}</div>` : ""}
        <div>
          <div class="sec">Pool</div>
          <div class="chips">${chips}</div>
          <div class="hint">Click a name to leave them out · right-click to rename</div>
        </div>
        ${state.done.length ? `<div><div class="sec">Speaking order</div><ol>${order}</ol><div class="hint">Click a name to put them back</div></div>` : ""}
        <div class="row">
          <button class="btn sm" data-act="undo" ${!state.done.length || state.spinning ? "disabled" : ""}>↶ Undo</button>
          <button class="btn sm${armed ? " danger" : ""}" data-act="reset" ${state.spinning ? "disabled" : ""}>${armed ? "Sure? Reset" : "Reset"}</button>
          <button class="btn sm" data-act="copy" ${state.done.length ? "" : "disabled"}>${now < state.copiedUntil ? "Copied ✓" : "Copy order"}</button>
          <button class="btn sm" data-act="sound" title="Sound on this computer">${state.sound ? "🔊" : "🔇"}</button>
        </div>
      </div>`
      }`;
  }

  function renderAll() {
    renderPanel();
    renderStage();
  }

  function flash(msg) {
    state.flash = msg;
    renderPanel();
    setTimeout(() => {
      if (state.flash === msg) {
        state.flash = "";
        renderPanel();
      }
    }, 5000);
  }

  function onPanelClick(e) {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    switch (t.dataset.act) {
      case "min":
        state.minimized = !state.minimized;
        break;
      case "close":
        state.panelOpen = false;
        break;
      case "stage":
        openStage();
        break;
      case "spin":
        spin();
        return;
      case "skip":
        if (state.spinning) return;
        toggleSkip(state.participants.get(t.dataset.id));
        break;
      case "putback":
        if (state.spinning) return;
        state.done.splice(Number(t.dataset.idx), 1);
        save();
        break;
      case "undo":
        undo();
        return;
      case "reset":
        if (state.spinning) return;
        if (Date.now() < state.resetArmedUntil) {
          state.done = [];
          state.skipped.clear();
          state.resetArmedUntil = 0;
          save();
        } else {
          state.resetArmedUntil = Date.now() + 3000;
          setTimeout(renderPanel, 3050);
        }
        break;
      case "copy":
        copyOrder();
        return;
      case "sound":
        state.sound = !state.sound;
        safeSet("mss:sound", state.sound ? "on" : "off");
        break;
    }
    renderAll();
  }

  function onPanelContextMenu(e) {
    const t = e.target.closest('[data-act="skip"]');
    if (!t) return;
    e.preventDefault();
    const p = state.participants.get(t.dataset.id);
    if (!p) return;
    const name = prompt("Display name for this person:", p.name);
    if (!name || !name.trim()) return;
    state.renames[p.id] = name.trim();
    p.name = name.trim();
    save();
    renderAll();
  }

  function copyOrder() {
    const text = `Standup order (${todayStr()})\n` + state.done.map((d, i) => `${i + 1}. ${d.name}`).join("\n");
    navigator.clipboard
      .writeText(text)
      .then(() => {
        state.copiedUntil = Date.now() + 1500;
        renderPanel();
        setTimeout(renderPanel, 1600);
      })
      .catch(() => flash("Couldn't copy to the clipboard."));
  }

  function onDragStart(e) {
    if (!e.target.closest(".hdr") || e.target.closest("button")) return;
    e.preventDefault();
    const r = panelEl.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    const move = (ev) => {
      panelEl.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)) + "px";
      panelEl.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy)) + "px";
      panelEl.style.bottom = "auto";
    };
    const up = () => {
      removeEventListener("mousemove", move, true);
      removeEventListener("mouseup", up, true);
    };
    addEventListener("mousemove", move, true);
    addEventListener("mouseup", up, true);
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------
  function togglePanel() {
    ensurePanel();
    state.panelOpen = !state.panelOpen;
    if (state.panelOpen) scan();
    renderPanel();
  }

  cleanupOldDays();
  restore();

  if (globalThis.chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "mss-toggle") togglePanel();
    });
  }
  // Also toggleable via a DOM event (handy for testing outside Meet).
  window.addEventListener("mss-toggle", togglePanel);

  // Only do work while the panel or the stage window is open.
  setInterval(() => {
    if (state.panelOpen || stageAlive()) scan();
  }, SCAN_MS);
})();
