// 計測値の集計（画面に依存しない部分）。Node のテストからも読み込む。

export const PING_COST = 1500; // 応答確認1回あたりの通信量の見積もり（バイト）
export const PING_TIMEOUT = 3000;
export const MAX_GAP = 30000; // これ以上あいた区間は「計測していなかった」とみなす
export const MIN_DURATION = 30; // これより短い転送時間は測れない（ミリ秒）

export const MODES = {
  watch: { label: '定期', pingEvery: 10000, dlEvery: 300000, dlBytes: 100_000, dlMax: 100_000, ulEvery: 900000, ulBytes: 50_000 },
  eco: { label: '節約', pingEvery: 2000, dlEvery: 20000, dlBytes: 200_000, dlMax: 200_000, ulEvery: 60000, ulBytes: 100_000 },
  std: { label: '標準', pingEvery: 1000, dlEvery: 10000, dlBytes: 500_000, dlMax: 2_000_000, ulEvery: 30000, ulBytes: 200_000 },
  hi: { label: '高精度', pingEvery: 1000, dlEvery: 5000, dlBytes: 2_000_000, dlMax: 8_000_000, ulEvery: 20000, ulBytes: 500_000 },
};

/**
 * 次に受け取る量を決める。上限に張り付いたら4倍に増やし（dlMax まで）、
 * 遅くなったら元の量へ戻す。遅い回線では通信量が増えない。
 */
export function nextDlBytes(m, bytes, sample) {
  if (!sample.ok) return m.dlBytes;
  if (sample.capped) return Math.min(bytes * 4, m.dlMax);
  if (bytes > m.dlBytes && sample.mbps < ceilingMbps(bytes / 4) / 2) return Math.max(bytes / 4, m.dlBytes);
  return bytes;
}

/** 1時間あたりの通信量の上限（バイト） */
export function hourlyBytes(m, dlBytes = m.dlBytes) {
  const h = 3600000;
  return (h / m.pingEvery) * PING_COST + (h / m.dlEvery) * dlBytes + (h / m.ulEvery) * m.ulBytes;
}

/** その転送量で測れる速度の上限（Mbps） */
export function ceilingMbps(bytes) {
  return (bytes * 8) / MIN_DURATION / 1000;
}

/** 転送量と時間から速度を出す。時間が短すぎるときは上限値にして capped を立てる */
export function rate(bytes, ms) {
  const capped = ms < MIN_DURATION;
  return { mbps: (bytes * 8) / Math.max(ms, MIN_DURATION) / 1000, capped };
}

/**
 * 下りの速度。最初のデータが届いてからの区間で測る（待ち時間を速度に混ぜない）。
 * 最初のかたまりが全体の半分を超えるときは、応答の開始からの区間で測る。
 */
export function downloadRate({ total, first, tResp, tFirst, tEnd }) {
  let bytes = total - first;
  let ms = tEnd - tFirst;
  if (bytes < total * 0.5 || ms < MIN_DURATION) {
    bytes = total;
    ms = tEnd - tResp;
  }
  return rate(bytes, ms);
}

export function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function mean(a) {
  return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
}

/**
 * 応答確認の失敗が続いた区間を「切断」として取り出す。
 * 開始は最初に失敗した確認の送信時刻、終了は次に成功した確認の送信時刻。
 */
export function computeOutages(pings, now = Date.now()) {
  const out = [];
  let cur = null;
  let prev = null;
  for (const p of pings) {
    if (cur && prev && p.t - prev.t > MAX_GAP) {
      cur.end = prev.t + PING_TIMEOUT;
      out.push(cur);
      cur = null;
    }
    if (!p.ok) {
      if (!cur) cur = { start: p.t, end: null };
    } else if (cur) {
      cur.end = p.t;
      out.push(cur);
      cur = null;
    }
    prev = p;
  }
  if (cur) {
    const ongoing = now - prev.t <= MAX_GAP;
    cur.end = ongoing ? Math.max(now, prev.t) : prev.t + PING_TIMEOUT;
    cur.ongoing = ongoing;
    out.push(cur);
  }
  return out;
}

/** 実際に計測していた時間の合計（ミリ秒） */
export function measuredMs(pings, now = Date.now(), running = false) {
  let ms = 0;
  for (let i = 1; i < pings.length; i++) {
    const d = pings[i].t - pings[i - 1].t;
    if (d <= MAX_GAP) ms += d;
  }
  if (running && pings.length) {
    const d = now - pings[pings.length - 1].t;
    if (d > 0 && d <= MAX_GAP) ms += d;
  }
  return ms;
}

export function computeStats(samples, now = Date.now(), running = false) {
  const pings = samples.filter((s) => s.type === 'ping');
  const okPings = pings.filter((s) => s.ok);
  const dl = samples.filter((s) => s.type === 'dl').map((s) => s.mbps);
  const ul = samples.filter((s) => s.type === 'ul').map((s) => s.mbps);
  const rtts = okPings.map((s) => s.ms);
  let jitter = null;
  if (rtts.length > 1) {
    let sum = 0;
    for (let i = 1; i < rtts.length; i++) sum += Math.abs(rtts[i] - rtts[i - 1]);
    jitter = sum / (rtts.length - 1);
  }
  const outages = computeOutages(pings, now);
  const durs = outages.map((o) => o.end - o.start);
  const outageTotalMs = durs.reduce((a, b) => a + b, 0);
  const total = measuredMs(pings, now, running);
  const availability = total > 0 ? Math.max(0, Math.min(1, 1 - outageTotalMs / total)) : null;
  const dlMean = mean(dl);
  return {
    dlCount: dl.length,
    dlMedian: median(dl),
    dlMean,
    dlMin: dl.length ? Math.min(...dl) : null,
    dlMax: dl.length ? Math.max(...dl) : null,
    ulMedian: median(ul),
    rttMedian: median(rtts),
    jitter,
    lossPct: pings.length ? ((pings.length - okPings.length) / pings.length) * 100 : null,
    outages,
    outageCount: outages.length,
    outageTotalMs,
    outageLongestMs: durs.length ? Math.max(...durs) : 0,
    measuredMs: total,
    availability,
    effective: dlMean != null && availability != null ? dlMean * availability : null,
  };
}

/**
 * 時間帯ごとのまとめ。size（ミリ秒）で区切り、新しい順に返す。
 * 計測が無かった時間帯は含めない。
 */
export function bucketStats(samples, size) {
  const map = new Map();
  for (const s of samples) {
    const k = Math.floor(s.t / size) * size;
    let b = map.get(k);
    if (!b) map.set(k, (b = { t: k, dl: [], rtt: [], pings: 0, lost: 0 }));
    if (s.type === 'dl') b.dl.push(s.mbps);
    else if (s.type === 'ping') {
      b.pings++;
      if (s.ok) b.rtt.push(s.ms);
      else b.lost++;
    }
  }
  return [...map.values()]
    .sort((a, b) => b.t - a.t)
    .map((b) => ({
      t: b.t,
      dlMedian: median(b.dl),
      rttMedian: median(b.rtt),
      lossPct: b.pings ? (b.lost / b.pings) * 100 : null,
    }));
}

/** いまの回線の状態: idle / down / unstable / good */
export function linkState(pings) {
  if (!pings.length) return 'idle';
  const recent = pings.slice(-10);
  if (!recent[recent.length - 1].ok) return 'down';
  const ok = recent.filter((p) => p.ok);
  const loss = 1 - ok.length / recent.length;
  if (loss >= 0.2 || median(ok.map((p) => p.ms)) > 600) return 'unstable';
  return 'good';
}

/** いまの速度でできることの目安 */
export function verdict(state, dl) {
  if (state === 'idle') return '「計測を始める」を押すと、数秒おきに測り続けます。';
  if (state === 'down') return '通信できません。つながるまで測り続けます。';
  if (dl == null) return '下りの速度を測っています。';
  let v;
  if (dl < 0.3) v = '文字のチャットがやっと送れる程度です。';
  else if (dl < 1.5) v = 'メールや文字中心のページなら使えます。';
  else if (dl < 5) v = 'Web の閲覧や音声通話ができます。';
  else if (dl < 15) v = 'ビデオ会議や HD の動画が使えます。';
  else v = '大きなファイルのやり取りも快適です。';
  if (state === 'unstable') v += ' ただし途切れやすく、通話や会議は乱れます。';
  return v;
}

export function fmtMbps(v) {
  if (v == null || Number.isNaN(v)) return '—';
  if (v < 1) return v.toFixed(2);
  if (v < 100) return v.toFixed(1);
  return String(Math.round(v));
}

export function fmtBytes(b) {
  if (b < 1e6) return `${Math.round(b / 1e3)} KB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
  return `${(b / 1e9).toFixed(1)} GB`;
}

export function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分${s % 60 ? `${s % 60}秒` : ''}`;
  return `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ''}`;
}

/** 軸の上端にする、きりのよい値 */
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const k of [1, 2, 4, 5, 10]) if (v <= k * p) return k * p;
  return 10 * p;
}

/** 横軸の目盛りの間隔（ミリ秒）。目盛りが maxTicks 本以内になるものを選ぶ */
export function timeStep(span, maxTicks = 6) {
  const steps = [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 1800e3, 3600e3, 7200e3];
  return steps.find((s) => span / s <= maxTicks) ?? 14400e3;
}

export function toCsv(samples) {
  const kind = { ping: '応答確認', dl: '下り', ul: '上り' };
  const rows = ['時刻,種類,成功,応答時間(ms),速度(Mbps),転送量(バイト),備考'];
  for (const s of samples) {
    const note = s.capped ? '測定上限以上' : s.lt ? 'この値未満' : '';
    rows.push(
      [
        new Date(s.t).toISOString(),
        kind[s.type],
        s.ok ? 1 : 0,
        s.type === 'ping' && s.ok ? s.ms : '',
        s.type === 'ping' ? '' : s.mbps.toFixed(3),
        s.bytes ?? '',
        note,
      ].join(','),
    );
  }
  return rows.join('\n') + '\n';
}
