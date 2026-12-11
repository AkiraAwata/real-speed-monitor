import {
  MODES, PING_COST, PING_TIMEOUT, MAX_GAP,
  hourlyBytes, ceilingMbps, nextDlBytes, rate, downloadRate, median,
  computeStats, bucketStats, linkState, verdict,
  fmtMbps, fmtBytes, fmtDur, niceMax, timeStep, toCsv,
} from './core.js';

const BASE = 'https://speed.cloudflare.com'; // 速度計測用の公開サーバー
const DL_WAIT = 5000; // 下り: 応答が始まるまで待つ時間
const DL_WINDOW = 4000; // 下り: データを受け取り続ける時間
const UL_TIMEOUT = 10000;
const MAX_SAMPLES = 40000;
const KEY = 'rsm.session.v1';
const HIST_KEY = 'rsm.history.v1';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = () => Math.random().toString(36).slice(2);

// ---------- 保存 ----------
function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 保存できなくても計測は続ける */
  }
}
const newSession = (mode = 'watch') => ({ startedAt: Date.now(), mode, bytes: 0, samples: [] });

let session = load(KEY, null);
if (!session || !Array.isArray(session.samples) || !MODES[session.mode]) session = newSession();
let history = load(HIST_KEY, []);

let running = false;
let runToken = 0;
let visibleSince = performance.now();
let serverTrouble = false;
let wakeLock = null;
let range = 300000;
let hoverT = null;
let hoverX = 0;

// ---------- 計測 ----------
async function ping() {
  const t = Date.now();
  const p0 = performance.now();
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), PING_TIMEOUT);
  try {
    const r = await fetch(`${BASE}/__down?bytes=0&r=${rand()}`, { cache: 'no-store', signal: c.signal });
    await r.arrayBuffer();
    return { t, type: 'ping', ok: true, ms: Math.round(performance.now() - p0) };
  } catch {
    return { t, type: 'ping', ok: false, ms: Math.round(performance.now() - p0) };
  } finally {
    clearTimeout(timer);
  }
}

async function download(bytes) {
  const t = Date.now();
  const c = new AbortController();
  let timer = setTimeout(() => c.abort(), DL_WAIT);
  let total = 0;
  let first = 0;
  let tFirst = 0;
  let tResp = 0;
  try {
    const r = await fetch(`${BASE}/__down?bytes=${bytes}&r=${rand()}`, { cache: 'no-store', signal: c.signal });
    tResp = performance.now();
    if (!r.ok) {
      c.abort();
      return { serverError: r.status };
    }
    clearTimeout(timer);
    timer = setTimeout(() => c.abort(), DL_WINDOW);
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!total) {
        first = value.length;
        tFirst = performance.now();
      }
      total += value.length;
    }
  } catch {
    /* 時間切れや途中の切断。届いた分だけで計算する */
  } finally {
    clearTimeout(timer);
  }
  const tEnd = performance.now();
  if (!total) return { t, type: 'dl', ok: false, mbps: 0, bytes: 0 };
  const r = downloadRate({ total, first, tResp, tFirst, tEnd });
  const s = { t, type: 'dl', ok: true, mbps: r.mbps, bytes: total };
  if (r.capped) s.capped = true;
  return s;
}

async function upload(bytes, rtt) {
  const t = Date.now();
  const p0 = performance.now();
  const c = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    c.abort();
  }, UL_TIMEOUT);
  try {
    const body = new Blob([new Uint8Array(bytes)], { type: 'text/plain' });
    const r = await fetch(`${BASE}/__up?r=${rand()}`, { method: 'POST', body, cache: 'no-store', signal: c.signal });
    await r.text();
    if (!r.ok) return { serverError: r.status };
    // 返事が戻る時間（応答時間）を引いて、送るのにかかった時間にする
    const v = rate(bytes, performance.now() - p0 - rtt);
    const s = { t, type: 'ul', ok: true, mbps: v.mbps, bytes };
    if (v.capped) s.capped = true;
    return s;
  } catch {
    // 時間切れのときは「この速度より遅い」ことだけが分かる
    if (timedOut) return { t, type: 'ul', ok: true, mbps: rate(bytes, UL_TIMEOUT).mbps, bytes, lt: true };
    return { t, type: 'ul', ok: false, mbps: 0, bytes: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function record(s) {
  if (s.serverError) {
    serverTrouble = true;
    return;
  }
  // 画面が隠れている間の失敗は、端末が通信を止めただけかもしれないので捨てる
  if (!s.ok && (document.hidden || performance.now() - visibleSince < 3000)) return;
  if (s.type !== 'ping') serverTrouble = false;
  session.samples.push(s);
  session.bytes += s.type === 'ping' ? PING_COST : s.bytes;
  if (session.samples.length > MAX_SAMPLES) session.samples.splice(0, session.samples.length - MAX_SAMPLES);
  scheduleRender();
}

async function loop(token) {
  const alive = () => running && token === runToken;
  // 開き直したときに測り直して通信量を増やさないよう、前回の計測時刻から数える
  const since = (type) => {
    const s = session.samples.findLast((x) => x.type === type);
    return s ? performance.now() - (Date.now() - s.t) : null;
  };
  let lastDl = since('dl') ?? -Infinity;
  let dlBytes = MODES[session.mode].dlBytes;
  let lastUl = since('ul') ?? performance.now() - MODES[session.mode].ulEvery + 4000;
  while (alive()) {
    const m = MODES[session.mode];
    const c0 = performance.now();
    const p = await ping();
    if (!alive()) return;
    record(p);
    if (p.ok) {
      if (c0 - lastDl >= m.dlEvery) {
        lastDl = c0;
        dlBytes = Math.min(Math.max(dlBytes, m.dlBytes), m.dlMax);
        const d = await download(dlBytes);
        if (!alive()) return;
        record(d);
        if (!d.serverError) dlBytes = nextDlBytes(m, dlBytes, d);
      } else if (c0 - lastUl >= m.ulEvery) {
        lastUl = c0;
        const u = await upload(m.ulBytes, p.ms);
        if (!alive()) return;
        record(u);
      }
    }
    await sleep(Math.max(0, m.pingEvery - (performance.now() - c0)));
  }
}

async function keepAwake() {
  try {
    if (running && !document.hidden && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    /* 画面を点けたままにできない端末でも計測はできる */
  }
}

function start() {
  running = true;
  session.running = true;
  save(KEY, session);
  runToken++;
  serverTrouble = false;
  visibleSince = performance.now() - 3000;
  keepAwake();
  loop(runToken);
  render();
}

function stop() {
  running = false;
  runToken++;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  session.running = false;
  save(KEY, session);
  render();
}

function archive() {
  const st = computeStats(session.samples, Date.now(), false);
  if (st.measuredMs < 30000) return;
  history.unshift({
    startedAt: session.startedAt,
    measuredMs: st.measuredMs,
    dlMedian: st.dlMedian,
    availability: st.availability,
    bytes: session.bytes,
  });
  history = history.slice(0, 30);
  save(HIST_KEY, history);
}

// ---------- 画面 ----------
const STATE_LABEL = { idle: ['待機中', '–'], good: ['安定', '✓'], unstable: ['不安定', '!'], down: ['切断中', '×'] };
const time = (t, sec = true) =>
  new Date(t).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) });
const speedText = (s) => (s ? `${s.lt ? '<' : s.capped ? '≥' : ''}${fmtMbps(s.mbps)}` : '—');

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render() {
  const now = Date.now();
  const all = session.samples;
  const pings = all.filter((s) => s.type === 'ping');
  const m = MODES[session.mode];
  const fresh = (s, every) => s && now - s.t < Math.max(every * 3, 30000) && running;
  const lastOf = (type) => {
    for (let i = all.length - 1; i >= 0; i--) if (all[i].type === type) return all[i];
    return null;
  };
  const state = running ? linkState(pings.filter((p) => now - p.t < 60000)) : 'idle';
  const dl = lastOf('dl');
  const ul = lastOf('ul');
  const lastPing = pings[pings.length - 1];
  const dlNow = state !== 'down' && fresh(dl, m.dlEvery) ? dl : null;

  const pill = $('state');
  pill.className = `pill ${state}`;
  $('stateText').textContent = running && state === 'idle' ? '確認中' : STATE_LABEL[state][0];
  pill.querySelector('.mark').textContent = STATE_LABEL[state][1];

  $('dlNow').textContent = speedText(dlNow);
  $('ulNow').textContent = state !== 'down' && fresh(ul, m.ulEvery) ? speedText(ul) : '—';
  $('rttNow').textContent = running && lastPing?.ok && now - lastPing.t < 10000 ? lastPing.ms : '—';
  const minute = pings.filter((p) => now - p.t < 60000);
  $('lossNow').textContent =
    running && minute.length ? Math.round((minute.filter((p) => !p.ok).length / minute.length) * 100) : '—';
  $('verdict').textContent = running
    ? verdict(state, dlNow?.mbps)
    : all.length
      ? '計測を止めています。「計測を続ける」で同じ記録に続けて測ります。'
      : verdict('idle');
  const notice = $('notice');
  notice.hidden = !(running && serverTrouble);
  notice.textContent = '計測用サーバーが速度の計測を受け付けていません。応答時間と途切れだけを記録しています。';

  const btn = $('toggle');
  btn.textContent = running ? '計測を止める' : all.length ? '計測を続ける' : '計測を始める';
  btn.classList.toggle('running', running);
  for (const b of $('modes').children) b.setAttribute('aria-pressed', String(b.dataset.mode === session.mode));
  $('modeNote').textContent =
    `下りを${fmtDur(m.dlEvery)}ごとに測ります。通信量は1時間で約${fmtBytes(hourlyBytes(m))}まで` +
    (m.dlMax > m.dlBytes ? `（速い回線では受け取る量を増やすので、最大 約${fmtBytes(hourlyBytes(m, m.dlMax))}）。` : '。') +
    `測れる下りの上限は 約${Math.round(ceilingMbps(m.dlMax))} Mbps。`;

  const st = computeStats(all, now, running);
  // 上限に張り付いた計測値がその値以下にあれば、その値は「以上」
  const atLeast = (type, v) => (all.some((s) => s.type === type && s.capped && s.mbps <= v) ? '≥' : '');
  $('used').textContent = fmtBytes(session.bytes);
  $('elapsed').textContent = fmtDur(st.measuredMs);
  $('sDlMed').textContent = st.dlCount ? atLeast('dl', st.dlMedian) + fmtMbps(st.dlMedian) : '—';
  $('sDlRange').textContent = st.dlCount ? `${fmtMbps(st.dlMin)}〜${atLeast('dl', st.dlMax)}${fmtMbps(st.dlMax)}` : '—';
  $('sUlMed').textContent = st.ulMedian == null ? '—' : atLeast('ul', st.ulMedian) + fmtMbps(st.ulMedian);
  $('sRtt').textContent = st.rttMedian == null ? '—' : Math.round(st.rttMedian);
  $('sJit').textContent = st.jitter == null ? '—' : Math.round(st.jitter);
  $('sAvail').textContent = st.availability == null ? '—' : (st.availability * 100).toFixed(1);
  $('sOut').textContent = pings.length ? `${st.outageCount}回・${fmtDur(st.outageTotalMs)}` : '—';
  $('sLongest').textContent = st.outageCount ? fmtDur(st.outageLongestMs) : '—';
  $('sEff').textContent = fmtMbps(st.effective);

  $('outEmpty').hidden = st.outageCount > 0;
  $('outTable').hidden = st.outageCount === 0;
  $('outTable').tBodies[0].replaceChildren(
    ...st.outages
      .slice(-50)
      .reverse()
      .map((o) => row([time(o.start), o.ongoing ? '続いています' : time(o.end), fmtDur(o.end - o.start)], [2])),
  );

  // 時間帯ごとのまとめ。2時間までは10分ごと、それより長ければ1時間ごと
  const size = st.measuredMs > 7200000 ? 3600000 : 600000;
  const buckets = bucketStats(all, size).slice(0, 24);
  $('bucketTitle').textContent = size === 3600000 ? '1時間ごとの記録' : '10分ごとの記録';
  $('bucketEmpty').hidden = buckets.length > 0;
  $('bucketTable').hidden = buckets.length === 0;
  $('bucketTable').tBodies[0].replaceChildren(
    ...buckets.map((b) =>
      row(
        [
          `${time(b.t, false)}〜`,
          b.dlMedian == null ? '—' : `${fmtMbps(b.dlMedian)} Mbps`,
          b.rttMedian == null ? '—' : `${Math.round(b.rttMedian)} ms`,
          b.lossPct == null ? '—' : `${b.lossPct.toFixed(b.lossPct < 10 && b.lossPct > 0 ? 1 : 0)}%`,
        ],
        [1, 2, 3],
      ),
    ),
  );

  $('histEmpty').hidden = history.length > 0;
  $('histTable').hidden = history.length === 0;
  $('histTable').tBodies[0].replaceChildren(
    ...history.map((h) =>
      row(
        [
          new Date(h.startedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
          fmtDur(h.measuredMs),
          `${fmtMbps(h.dlMedian)} Mbps`,
          h.availability == null ? '—' : `${(h.availability * 100).toFixed(1)}%`,
          fmtBytes(h.bytes),
        ],
        [1, 2, 3, 4],
      ),
    ),
  );

  drawCharts(now, st.outages);
}

function row(cells, numCols) {
  const tr = document.createElement('tr');
  cells.forEach((c, i) => {
    const td = document.createElement('td');
    td.textContent = c;
    if (numCols.includes(i)) td.className = 'num';
    tr.append(td);
  });
  return tr;
}

// ---------- グラフ ----------
const PAD = { l: 40, r: 10, t: 12, b: 22 };

function viewWindow(now) {
  const all = session.samples;
  const end = running || !all.length ? now : all[all.length - 1].t + 1000;
  const first = all.length ? all[0].t : end - 60000;
  // 計測を始めたばかりのときは、データのある範囲（最短1分）だけを見せる
  const start = Math.min(range ? Math.max(end - range, first) : first, end - 60000);
  return [start, end];
}

function drawCharts(now, outages) {
  const [t0, t1] = viewWindow(now);
  const m = MODES[session.mode];
  const vis = session.samples.filter((s) => s.t >= t0 - 60000 && s.t <= t1);
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const theme = { text2: col('--text2'), grid: col('--grid'), line: col('--line'), surface: col('--surface'), crit: col('--crit'), band: col('--crit-band') };

  const dl = vis.filter((s) => s.type === 'dl');
  const ul = vis.filter((s) => s.type === 'ul');
  const pg = vis.filter((s) => s.type === 'ping' && s.ok);
  drawChart($('speedChart'), {
    t0, t1, outages, theme, label: true,
    yMax: niceMax(Math.max(1, ...dl.map((s) => s.mbps), ...ul.map((s) => s.mbps))),
    series: [
      { pts: dl.map((s) => ({ t: s.t, v: s.mbps })), color: col('--dl'), gap: m.dlEvery * 3 + 10000, dots: true },
      { pts: ul.map((s) => ({ t: s.t, v: s.mbps })), color: col('--ul'), gap: m.ulEvery * 3 + 10000, dots: true },
    ],
  });
  drawChart($('rttChart'), {
    t0, t1, outages, theme, label: false,
    yMax: niceMax(Math.min(3000, Math.max(100, ...pg.map((s) => s.ms)))),
    series: [{ pts: pg.map((s) => ({ t: s.t, v: s.ms })), color: col('--rtt'), gap: MAX_GAP, dots: false }],
  });
  updateTip(vis, t0, t1);
}

function drawChart(canvas, { t0, t1, outages, theme, label, yMax, series }) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const pw = w - PAD.l - PAD.r;
  const ph = h - PAD.t - PAD.b;
  const x = (t) => PAD.l + ((t - t0) / (t1 - t0)) * pw;
  const y = (v) => PAD.t + ph - (Math.min(v, yMax) / yMax) * ph;
  g.font = '11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
  g.lineWidth = 1;

  // 横の目盛り線と縦軸の値
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = (yMax / 4) * i;
    const yy = Math.round(y(v)) + 0.5;
    g.strokeStyle = i ? theme.grid : theme.line;
    g.beginPath();
    g.moveTo(PAD.l, yy);
    g.lineTo(w - PAD.r, yy);
    g.stroke();
    g.fillStyle = theme.text2;
    g.fillText(String(+v.toFixed(2)), PAD.l - 6, yy);
  }

  // 時刻
  const step = timeStep(t1 - t0, Math.max(2, Math.floor(pw / (t1 - t0 < 360000 ? 80 : 60))));
  g.textAlign = 'center';
  g.textBaseline = 'top';
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
    const xx = x(t);
    if (xx < PAD.l + 18 || xx > w - PAD.r - 18) continue;
    g.fillStyle = theme.text2;
    g.fillText(time(t, step < 60000), xx, h - PAD.b + 6);
  }

  g.save();
  g.beginPath();
  g.rect(PAD.l, 0, pw, h - PAD.b);
  g.clip();

  // 切断の帯
  for (const o of outages) {
    if (o.end < t0 || o.start > t1) continue;
    const x0 = Math.max(x(o.start), PAD.l);
    const bw = Math.max(x(Math.min(o.end, t1)) - x0, 2);
    g.fillStyle = theme.band;
    g.fillRect(x0, PAD.t, bw, ph);
    g.fillStyle = theme.crit;
    g.fillRect(x0, PAD.t, bw, 3);
    if (label && bw > 30) {
      g.textAlign = 'center';
      g.textBaseline = 'top';
      g.fillText('切断', x0 + bw / 2, PAD.t + 7);
    }
  }

  // 線。計測があいた所と切断をまたぐ所ではつながない
  const crosses = (a, b) => outages.some((o) => o.start < b && o.end > a);
  for (const s of series) {
    g.strokeStyle = s.color;
    g.fillStyle = s.color;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.lineCap = 'round';
    g.beginPath();
    s.pts.forEach((p, i) => {
      const prev = s.pts[i - 1];
      if (!prev || p.t - prev.t > s.gap || crosses(prev.t, p.t)) g.moveTo(x(p.t), y(p.v));
      else g.lineTo(x(p.t), y(p.v));
    });
    g.stroke();
    if (s.dots && s.pts.length < 120) {
      for (const p of s.pts) {
        g.beginPath();
        g.arc(x(p.t), y(p.v), 4, 0, Math.PI * 2);
        g.fillStyle = theme.surface;
        g.fill();
        g.beginPath();
        g.arc(x(p.t), y(p.v), 2.5, 0, Math.PI * 2);
        g.fillStyle = s.color;
        g.fill();
      }
    }
  }

  // なぞった位置の縦線
  if (hoverT != null && hoverT >= t0 && hoverT <= t1) {
    const xx = Math.round(x(hoverT)) + 0.5;
    g.strokeStyle = theme.text2;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(xx, PAD.t);
    g.lineTo(xx, PAD.t + ph);
    g.stroke();
  }
  g.restore();
}

function nearest(list, t, tol) {
  let best = null;
  for (const s of list) if (Math.abs(s.t - t) <= tol && (!best || Math.abs(s.t - t) < Math.abs(best.t - t))) best = s;
  return best;
}

function updateTip(vis, t0, t1) {
  const tip = $('tip');
  if (hoverT == null || hoverT < t0 || hoverT > t1) {
    tip.hidden = true;
    return;
  }
  const m = MODES[session.mode];
  const tol = Math.max((t1 - t0) / 30, 2000);
  const dl = nearest(vis.filter((s) => s.type === 'dl'), hoverT, Math.max(tol, m.dlEvery));
  const ul = nearest(vis.filter((s) => s.type === 'ul'), hoverT, Math.max(tol, m.ulEvery / 2));
  const pg = nearest(vis.filter((s) => s.type === 'ping'), hoverT, Math.max(tol, m.pingEvery * 2));
  const line = (cls, name, value) => {
    const d = document.createElement('div');
    const sw = document.createElement('i');
    sw.className = `sw ${cls}`;
    const b = document.createElement('b');
    b.textContent = value;
    d.append(sw, `${name} `, b);
    return d;
  };
  const head = document.createElement('div');
  head.textContent = time(hoverT);
  tip.replaceChildren(
    head,
    line('dl', '下り', dl ? `${speedText(dl)} Mbps` : '—'),
    line('ul', '上り', ul ? `${speedText(ul)} Mbps` : '—'),
    line('rtt', '応答', pg ? (pg.ok ? `${pg.ms} ms` : '返事なし') : '—'),
  );
  tip.hidden = false;
  const box = $('plots').clientWidth;
  const tw = tip.offsetWidth;
  tip.style.left = `${Math.max(0, Math.min(box - tw, hoverX + (hoverX > box / 2 ? -tw - 12 : 12)))}px`;
}

function onPointer(e) {
  const rect = $('speedChart').getBoundingClientRect();
  const px = e.clientX - rect.left;
  const [t0, t1] = viewWindow(Date.now());
  const f = (px - PAD.l) / (rect.width - PAD.l - PAD.r);
  if (f < 0 || f > 1) return clearHover();
  hoverT = t0 + f * (t1 - t0);
  hoverX = px;
  scheduleRender();
}
function clearHover() {
  hoverT = null;
  scheduleRender();
}

// ---------- 操作 ----------
for (const [key, m] of Object.entries(MODES)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.mode = key;
  b.textContent = m.label;
  b.addEventListener('click', () => {
    session.mode = key;
    save(KEY, session);
    render();
  });
  $('modes').append(b);
}

$('toggle').addEventListener('click', () => (running ? stop() : start()));

$('ranges').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  range = Number(b.dataset.range);
  for (const x of $('ranges').children) x.setAttribute('aria-pressed', String(x === b));
  render();
});

$('csv').addEventListener('click', () => {
  if (!session.samples.length) return;
  const blob = new Blob(['﻿', toCsv(session.samples)], { type: 'text/csv' });
  const a = document.createElement('a');
  const d = new Date(session.startedAt);
  const pad = (n) => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = `回線計測_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('reset').addEventListener('click', () => {
  if (session.samples.length && !confirm('いまの計測を消して、新しく始めますか？（まとめは「これまでの計測」に残ります）')) return;
  if (running) stop();
  archive();
  session = newSession(session.mode);
  save(KEY, session);
  render();
});

const plots = $('plots');
plots.addEventListener('pointermove', onPointer);
plots.addEventListener('pointerdown', onPointer);
plots.addEventListener('pointerleave', clearHover);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    save(KEY, session);
  } else {
    visibleSince = performance.now();
    keepAwake();
    render();
  }
});
window.addEventListener('pagehide', () => save(KEY, session));
window.addEventListener('resize', scheduleRender);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', scheduleRender);
setInterval(() => running && save(KEY, session), 15000);
setInterval(() => running && scheduleRender(), 1000);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// 計測中に閉じた・画面を消したときは、開き直すと自動で続きから測る
if (session.running) start();
else render();
