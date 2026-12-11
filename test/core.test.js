import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES,
  hourlyBytes,
  nextDlBytes,
  bucketStats,
  rate,
  downloadRate,
  median,
  computeOutages,
  computeStats,
  linkState,
  niceMax,
  timeStep,
  toCsv,
  fmtMbps,
  fmtDur,
} from '../core.js';

const ping = (t, ok = true, ms = 50) => ({ t, type: 'ping', ok, ms });

test('速度の計算: 500KB を 1 秒で 4 Mbps', () => {
  assert.deepEqual(rate(500_000, 1000), { mbps: 4, capped: false });
});

test('速度の計算: 短すぎる転送は上限値になる', () => {
  const r = rate(500_000, 5);
  assert.equal(r.capped, true);
  assert.ok(Math.abs(r.mbps - 133.33) < 0.01);
});

test('下りの速度: 最初のデータが届いた後の区間で測る', () => {
  const r = downloadRate({ total: 500_000, first: 100_000, tResp: 900, tFirst: 1000, tEnd: 2000 });
  assert.equal(r.mbps, 3.2);
});

test('下りの速度: 少し届いて止まったときは遅い値になる', () => {
  const r = downloadRate({ total: 16_000, first: 16_000, tResp: 0, tFirst: 1, tEnd: 4000 });
  assert.equal(r.mbps, 0.032);
  assert.equal(r.capped, false);
});

test('中央値', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test('切断区間: 失敗が続いた区間をまとめる', () => {
  const p = [ping(0), ping(1000, false), ping(4000, false), ping(7000), ping(8000)];
  assert.deepEqual(computeOutages(p, 9000), [{ start: 1000, end: 7000 }]);
});

test('切断区間: 続いている切断はいまの時刻まで', () => {
  const p = [ping(0), ping(1000, false)];
  assert.deepEqual(computeOutages(p, 5000), [{ start: 1000, end: 5000, ongoing: true }]);
});

test('切断区間: 計測が止まっていた時間は切断に数えない', () => {
  const p = [ping(0), ping(1000, false), ping(600_000)];
  assert.deepEqual(computeOutages(p, 600_000), [{ start: 1000, end: 4000 }]);
});

test('集計: つながっていた割合と実質の速度', () => {
  const s = [];
  for (let t = 0; t <= 100_000; t += 1000) s.push(ping(t, !(t >= 20_000 && t < 30_000)));
  s.push({ t: 5000, type: 'dl', ok: true, mbps: 10, bytes: 1 });
  s.push({ t: 50_000, type: 'dl', ok: true, mbps: 20, bytes: 1 });
  const st = computeStats(s, 100_000);
  assert.equal(st.outageCount, 1);
  assert.equal(st.outageTotalMs, 10_000);
  assert.equal(st.measuredMs, 100_000);
  assert.equal(st.availability, 0.9);
  assert.equal(st.dlMedian, 15);
  assert.equal(st.effective, 13.5);
  assert.ok(Math.abs(st.lossPct - (10 / 101) * 100) < 1e-9);
});

test('集計: 計測値が無くても落ちない', () => {
  const st = computeStats([], 0);
  assert.equal(st.dlMedian, null);
  assert.equal(st.availability, null);
});

test('回線の状態', () => {
  assert.equal(linkState([]), 'idle');
  assert.equal(linkState([ping(0), ping(1, false)]), 'down');
  assert.equal(linkState([ping(0, false), ping(1), ping(2), ping(3)]), 'unstable');
  assert.equal(linkState([ping(0), ping(1)]), 'good');
  assert.equal(linkState([ping(0, true, 900), ping(1, true, 800)]), 'unstable');
});

test('通信量の見積もり: 節約は1時間 50MB 未満', () => {
  assert.ok(hourlyBytes(MODES.eco) < 50e6);
  assert.ok(hourlyBytes(MODES.std) < 250e6);
});

test('軸', () => {
  assert.equal(niceMax(0), 1);
  assert.equal(niceMax(3.2), 4);
  assert.equal(niceMax(47), 50);
  assert.equal(niceMax(100), 100);
  assert.equal(timeStep(300_000), 60_000);
});

test('表示', () => {
  assert.equal(fmtMbps(0.256), '0.26');
  assert.equal(fmtMbps(12.34), '12.3');
  assert.equal(fmtMbps(133.3), '133');
  assert.equal(fmtMbps(null), '—');
  assert.equal(fmtDur(45_000), '45秒');
  assert.equal(fmtDur(125_000), '2分5秒');
});

test('CSV', () => {
  const csv = toCsv([ping(0), { t: 1000, type: 'dl', ok: true, mbps: 1.5, bytes: 10, capped: true }]);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[1], '1970-01-01T00:00:00.000Z,応答確認,1,50,,,');
  assert.equal(lines[2], '1970-01-01T00:00:01.000Z,下り,1,,1.500,10,測定上限以上');
});

test('受け取る量の調整: 上限に張り付いたら増やし、遅くなったら戻す', () => {
  const m = MODES.std;
  assert.equal(nextDlBytes(m, 500_000, { ok: true, capped: true, mbps: 133 }), 2_000_000);
  assert.equal(nextDlBytes(m, 2_000_000, { ok: true, capped: true, mbps: 533 }), 2_000_000);
  assert.equal(nextDlBytes(m, 2_000_000, { ok: true, mbps: 300 }), 2_000_000);
  assert.equal(nextDlBytes(m, 2_000_000, { ok: true, mbps: 20 }), 500_000);
  assert.equal(nextDlBytes(m, 500_000, { ok: true, mbps: 3 }), 500_000);
  assert.equal(nextDlBytes(m, 2_000_000, { ok: false, mbps: 0 }), 500_000);
  assert.equal(nextDlBytes(MODES.eco, 200_000, { ok: true, capped: true, mbps: 53 }), 200_000);
});

test('時間帯ごとのまとめ', () => {
  const s = [ping(0), ping(1000, false), { t: 2000, type: 'dl', ok: true, mbps: 4 }, ping(600_000, true, 80)];
  assert.deepEqual(bucketStats(s, 600_000), [
    { t: 600_000, dlMedian: null, rttMedian: 80, lossPct: 0 },
    { t: 0, dlMedian: 4, rttMedian: 50, lossPct: 50 },
  ]);
});

test('通信量の見積もり: 定期は1時間 20MB 未満', () => {
  assert.ok(hourlyBytes(MODES.watch) < 20e6);
});
