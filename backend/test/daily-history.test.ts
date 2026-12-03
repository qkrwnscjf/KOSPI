// 나중에 추가한 Yahoo 지표의 과거 일봉 테스트 (docs/Task_ORDER.md T-104 ③, D-67)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE_DAY_MAX_TRIES, closeFetchDone, GAP_FILL_DAYS, missingWeekdays, needsDailyHistory, rowDay, shouldRefreshClose, toDailyRows, usesOfficialDailyClose } from '../src/infrastructure/sink/daily-history.js';
import { latestSessionEnd, sessionDate } from '../src/infrastructure/ingestion/market-hours.js';
import { rateIssueDetail } from '../src/infrastructure/sink/data-quality.js';
import { nextCollectDelay, RETRY_AFTER_ERROR_MS } from '../src/infrastructure/market-stats/collect-schedule.js';
import { YAHOO_KEYS } from '../src/shared/symbols.js';
import { setWallClockTimeout } from '../src/infrastructure/wall-clock-timer.js';
import { internalGaps } from '../src/infrastructure/krx/krx-index-daily.js';
import { datesToCheck } from '../src/infrastructure/krx/krx-schedule.js';
import { parseYahooDaily } from '../src/shared/yahoo-daily.js';
import { replayDecision } from '../src/infrastructure/sink/dlq-replay.js';
import { TOPICS } from '../src/infrastructure/kafka.js';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('setWallClockTimeout: 잠자기로 시계가 건너뛰면 다음 확인 때 바로 실행한다 (T-140)', async () => {
  let clock = 1_000_000;
  let fired = 0;
  setWallClockTimeout(() => { fired += 1; }, 3600_000, () => clock, 2);
  await wait(15);
  assert.equal(fired, 0); // 아직 시각 전
  clock += 3600_000; // 깨어나 보니 1시간이 지남
  await wait(15);
  assert.equal(fired, 1);
  await wait(15);
  assert.equal(fired, 1); // 한 번만
});

test('setWallClockTimeout: 취소하면 실행하지 않는다 (T-140)', async () => {
  let clock = 1_000_000;
  let fired = 0;
  const timer = setWallClockTimeout(() => { fired += 1; }, 1000, () => clock, 2);
  timer.cancel();
  clock += 5000;
  await wait(15);
  assert.equal(fired, 0);
});

test('internalGaps: 저장된 첫날과 마지막 날 사이의 빈 날만 (T-141)', () => {
  const target = ['20261026', '20261027', '20261028', '20261029', '20261030', '20261102', '20261103'];
  // 오늘 집계(11/3)가 먼저 생겨도 10/29·10/30·11/2를 찾는다
  assert.deepEqual(internalGaps(target, [new Set(['20261027', '20261028', '20261103'])]), ['20261029', '20261030', '20261102']);
  assert.deepEqual(internalGaps(target, [new Set(target)]), []);
  assert.deepEqual(internalGaps(target, [new Set()]), []); // 저장된 것이 없으면 missingDates가 맡음
});

test('datesToCheck: 확인한 적 없는 날짜는 뒤 날짜를 먼저 받았어도 받고, 비어 있던 날짜만 휴장으로 본다 (T-141)', () => {
  const now = Date.parse('2026-11-03T10:00:00Z');
  const dates = ['20261028', '20261029', '20261102'];
  const received = new Map([['20261102', { receivedAt: now - 1000 }]]);
  assert.deepEqual(datesToCheck(dates, received, now), ['20261028', '20261029']);
  const emptyThenReceived = new Map([['20261029', { lastEmptyAt: now - 2 * 3600_000 }], ['20261102', { receivedAt: now - 1000 }]]);
  assert.deepEqual(datesToCheck(dates, emptyThenReceived, now), ['20261028']);
});

test('latestSessionEnd: 마감 30분 뒤부터 그날, 그 전이나 주말은 직전 평일 장 (T-145)', () => {
  const margin = 30 * 60_000;
  const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString().slice(0, 16));
  // 화요일 16:00 KST = 07:00 UTC: 오늘 15:30 마감
  assert.equal(iso(latestSessionEnd('krx', Date.parse('2026-11-03T07:00:00Z'), margin)), '2026-11-03T06:30');
  // 화요일 15:50 KST: 아직 30분이 안 지나 월요일 장
  assert.equal(iso(latestSessionEnd('krx', Date.parse('2026-11-03T06:50:00Z'), margin)), '2026-11-02T06:30');
  // 월요일 10:00 KST: 금요일 장, 토요일도 금요일 장
  assert.equal(iso(latestSessionEnd('krx', Date.parse('2026-11-02T01:00:00Z'), margin)), '2026-10-30T06:30');
  assert.equal(iso(latestSessionEnd('krx', Date.parse('2026-10-31T01:00:00Z'), margin)), '2026-10-30T06:30');
  // 미국(11월은 UTC-5): 화요일 16:30 뉴욕 = 21:30 UTC
  assert.equal(iso(latestSessionEnd('us_equity', Date.parse('2026-11-03T21:30:00Z'), margin)), '2026-11-03T21:00');
  assert.equal(iso(latestSessionEnd('us_equity', Date.parse('2026-11-03T15:00:00Z'), margin)), '2026-11-02T21:00');
  assert.equal(latestSessionEnd('global_24h', Date.parse('2026-11-03T07:00:00Z'), margin), null);
});

test('shouldRefreshClose: 처음이거나 지난 장 마감 뒤에 받은 적이 없을 때만 (T-145)', () => {
  const end = Date.parse('2026-11-03T06:30:00Z');
  assert.equal(shouldRefreshClose(undefined, end), true);
  assert.equal(shouldRefreshClose(end - 3600_000, end), true);
  assert.equal(shouldRefreshClose(end + 31 * 60_000, end), false);
  assert.equal(shouldRefreshClose(undefined, null), false);
});

test('toDailyRows: 끝난 장의 봉은 받고 진행 중인 봉은 뺀다 (T-145)', () => {
  const now = Date.parse('2026-11-03T07:00:00Z'); // 16:00 KST
  const cutoff = Date.parse('2026-11-03T07:00:00Z'); // 마감 + 30분
  // 오늘 봉의 시각이 마지막 거래 시각(15:30:xx)이어도 받는다. 24시간 규칙이면 빠졌을 봉이다
  const rows = toDailyRows([bar('2026-11-02T00:00:00Z', 100), bar('2026-11-03T06:30:12Z', 101)], now, cutoff);
  assert.deepEqual(rows.map(row => row.close), [100, 101]);
  // 장중(11:00 KST): 지난 장 기준 시각이 월요일이라 오늘 봉은 뺀다
  const live = toDailyRows([bar('2026-11-02T00:00:00Z', 100), bar('2026-11-03T02:00:00Z', 101)], Date.parse('2026-11-03T02:00:00Z'), Date.parse('2026-11-02T07:00:00Z'));
  assert.deepEqual(live.map(row => row.close), [100]);
});

test('parseYahooDaily: 정상 메시지와 잘못된 값 (T-143)', () => {
  const good = { symbol: 'SP500', time: 1_793_000_000_000, close: 7000.5, changeRate: 0.1, changePrice: 7, overwrite: true, producedAt: 1_793_000_000_001 };
  const parse = (value: unknown) => parseYahooDaily(Buffer.from(JSON.stringify(value)));
  assert.deepEqual(parse(good), { ok: true, row: good });
  assert.deepEqual(parse({ ...good, symbol: 'KRX_SEMI' }), { ok: false, reason: 'symbol' }); // Yahoo 심볼만
  assert.deepEqual(parse({ ...good, close: 0 }), { ok: false, reason: 'close' });
  assert.deepEqual(parse({ ...good, changeRate: null }), { ok: false, reason: 'change_rate' });
  assert.deepEqual(parse({ ...good, overwrite: 'yes' }), { ok: false, reason: 'overwrite' });
  assert.deepEqual(parseYahooDaily(Buffer.from('{')), { ok: false, reason: 'invalid_json' });
  assert.deepEqual(parseYahooDaily(null), { ok: false, reason: 'empty' });
});

test('DLQ 다시 처리: yahoo-daily 메시지도 지금 검증으로 판단한다 (T-143)', () => {
  const value = Buffer.from(JSON.stringify({ symbol: 'SP500', time: 1_793_000_000_000, close: 7000.5, changeRate: 0.1, changePrice: 7, overwrite: false }));
  assert.deepEqual(replayDecision(TOPICS.yahooDaily, value), { replay: true });
  assert.deepEqual(replayDecision(TOPICS.yahooDaily, Buffer.from('{}')), { replay: false, reason: 'symbol' });
});

test('usesOfficialDailyClose: 장 시간이 정해진 시장 17종만, 24시간 시장(환율·원자재·VIX)은 제외 (T-136)', () => {
  const official = YAHOO_KEYS.filter(usesOfficialDailyClose);
  assert.equal(official.length, 17);
  assert.ok(official.includes('KOSPI') && official.includes('SP500') && official.includes('NIKKEI'));
  assert.ok(!official.includes('USD/KRW') && !official.includes('VIX') && !official.includes('GOLD'));
});

test('nextCollectDelay: 첫 일시 실패는 30분 뒤, 이어지면 2배씩, 키·한도 문제는 하루 (T-137)', () => {
  const six = 6 * 3600_000;
  const day = 24 * 3600_000;
  assert.deepEqual(nextCollectDelay(['ok', 'ok'], 0, six, day), { delayMs: six, failures: 0 });
  assert.deepEqual(nextCollectDelay(['error', 'ok'], 0, six, day), { delayMs: RETRY_AFTER_ERROR_MS, failures: 1 });
  assert.deepEqual(nextCollectDelay(['error', 'ok'], 1, six, day), { delayMs: 2 * six, failures: 2 });
  assert.deepEqual(nextCollectDelay(['error', 'ok'], 2, six, day), { delayMs: day, failures: 3 });
  assert.deepEqual(nextCollectDelay(['pause', 'ok'], 0, six, day), { delayMs: day, failures: 0 });
  assert.deepEqual(nextCollectDelay(['ok', 'ok'], 3, six, day), { delayMs: six, failures: 0 });
});
import { closeTimestamp } from '../src/infrastructure/krx/krx-index-daily.js';

const bar = (iso: string, price: number) => ({ time: new Date(iso), price, changeRate: 1, changePrice: 2 });

test('일봉 시각은 서울 거래일의 15:30 KST(KRX 일별 값과 같은 기준)로 맞춘다', () => {
  // Yahoo 일봉 시각이 서울 자정(전날 15:00 UTC)이든 개장 시각(00:00 UTC)이든 같은 거래일로 본다
  const rows = toDailyRows([bar('2026-10-19T15:00:00Z', 100), bar('2026-10-21T00:00:00Z', 101)], Date.parse('2026-10-23T03:00:00Z'));
  assert.deepEqual(rows.map(row => row.time), [closeTimestamp('20261020'), closeTimestamp('20261021')]);
  assert.equal(rows[0]?.close, 100);
});

test('시작한 지 24시간이 안 된 봉은 장중 값일 수 있어 넣지 않는다', () => {
  const now = Date.parse('2026-10-23T03:00:00Z'); // 금 12:00 KST
  const rows = toDailyRows([bar('2026-10-22T00:00:00Z', 100), bar('2026-10-23T00:00:00Z', 105)], now);
  assert.deepEqual(rows.map(row => row.time), [closeTimestamp('20261022')]);
});

test('서울 날짜가 지났어도 미국 장의 진행 중인 봉은 넣지 않는다', () => {
  const now = Date.parse('2026-10-22T16:40:00Z'); // 금 01:40 KST, 미국 목요일 장중
  const rows = toDailyRows([bar('2026-10-21T13:30:00Z', 100), bar('2026-10-22T13:30:00Z', 101)], now);
  assert.deepEqual(rows.map(row => row.close), [100]);
});

test('needsDailyHistory: 일봉이나 집계가 없으면 받는다', () => {
  const now = Date.parse('2026-10-23T03:00:00Z');
  assert.equal(needsDailyHistory(null, null, now), true);
  assert.equal(needsDailyHistory(closeTimestamp('20261021'), null, now), true);
  assert.equal(needsDailyHistory(null, Date.parse('2026-10-23T00:00:00Z'), now), true);
});

test('needsDailyHistory: 마지막 일봉과 집계 첫날 사이에 평일이 비어 있을 때만 다시 받는다 (이음매)', () => {
  const now = Date.parse('2026-10-23T03:00:00Z');
  const firstAgg = Date.parse('2026-10-23T00:00:00Z'); // 금요일 집계 시작
  assert.equal(needsDailyHistory(closeTimestamp('20261021'), firstAgg, now), true);  // 목(10/22)이 빔
  assert.equal(needsDailyHistory(closeTimestamp('20261022'), firstAgg, now), false); // 이어짐
  // 금요일 일봉 → 월요일 집계 시작: 사이가 주말뿐이라 받지 않음
  assert.equal(needsDailyHistory(closeTimestamp('20261023'), Date.parse('2026-10-26T00:00:00Z'), Date.parse('2026-10-26T03:00:00Z')), false);
});

test(`needsDailyHistory: 집계가 시작된 지 ${GAP_FILL_DAYS}일이 지나면 더 받지 않는다 (공휴일·일봉 없는 지표)`, () => {
  const firstAgg = Date.parse('2026-10-01T00:00:00Z');
  const later = firstAgg + (GAP_FILL_DAYS + 1) * 86_400_000;
  assert.equal(needsDailyHistory(null, firstAgg, later), false);
  assert.equal(needsDailyHistory(closeTimestamp('20260925'), firstAgg, later), false);
});

test('missingWeekdays: 집계·일봉 모두에 없는 평일만, 주말·최근 이틀·집계 시작 전은 빼고 (T-127)', () => {
  const now = Date.parse('2026-10-27T03:00:00Z'); // 화요일
  const agg = ['2026-10-14', '2026-10-15', '2026-10-16', '2026-10-19', '2026-10-21', '2026-10-22'];
  const daily = ['2026-10-23'];
  // 10/20(화) 빠짐. 10/23은 일봉으로 있음. 10/26(월)·10/27(화)은 최근 이틀이라 보지 않음. 10/13 이전은 집계 시작 전
  assert.deepEqual(missingWeekdays(agg, daily, '2026-10-14', now), ['2026-10-20']);
  assert.deepEqual(missingWeekdays(agg, [], '2026-10-14', now), ['2026-10-20', '2026-10-23']);
  assert.deepEqual(missingWeekdays([], [], null, now), []); // 집계가 없으면 이음매 규칙이 맡음
});

test('sessionDate: 마감 시각이 속한 그 시장의 날짜, 24시간 시장은 null (T-171)', () => {
  assert.equal(sessionDate('krx', Date.parse('2026-11-16T06:30:00Z')), '2026-11-16');
  assert.equal(sessionDate('us_equity', Date.parse('2026-11-10T21:00:00Z')), '2026-11-10'); // 서울로는 11/11 06:00
  assert.equal(sessionDate('taiwan', Date.parse('2026-11-16T05:30:00Z')), '2026-11-16');
  assert.equal(sessionDate('global_24h', Date.parse('2026-11-16T06:30:00Z')), null);
});

test('closeFetchDone · rowDay: 그날 봉이 있으면 끝, 없으면 최대 횟수까지 다시 받는다 (T-171)', () => {
  assert.equal(closeFetchDone(true, 1), true);
  assert.equal(closeFetchDone(false, 1), false);
  assert.equal(closeFetchDone(false, CLOSE_DAY_MAX_TRIES - 1), false);
  assert.equal(closeFetchDone(false, CLOSE_DAY_MAX_TRIES), true); // 공휴일처럼 끝내 없는 날은 멈춘다
  // 행 시각(15:30 KST)의 날짜가 거래일이고, 국내 봉(00:00 UTC)·미국 봉(14:30 UTC) 모두 그 장의 날짜와 맞는다
  const rows = toDailyRows([bar('2026-11-16T00:00:00Z', 100)], Date.parse('2026-11-16T08:00:00Z'), Date.parse('2026-11-16T07:00:00Z'));
  assert.deepEqual(rows.map(rowDay), [sessionDate('krx', Date.parse('2026-11-16T06:30:00Z'))]);
  const us = toDailyRows([bar('2026-11-10T14:30:00Z', 100)], Date.parse('2026-11-10T22:00:00Z'), Date.parse('2026-11-10T21:30:00Z'));
  assert.deepEqual(us.map(rowDay), [sessionDate('us_equity', Date.parse('2026-11-10T21:00:00Z'))]);
});

test('rateIssueDetail: 경고에 건수·최대 차이·최근 등락률을 함께 남긴다 (T-170)', () => {
  assert.equal(rateIssueDetail({ symbol: 'BRENT', n: 12, max_diff: 0.4567, rate: 1.234, implied: 0.876 }), 'BRENT:n=12,max_diff=0.46%p,rate=1.23%,implied=0.88%');
});

test('미국 일봉은 뉴욕 날짜가 거래일: 10:00 ET 뒤 시각의 봉도 그날로 (QA-46, T-239)', () => {
  // 2026-11-27(금) 조기 폐장일: 14:00 ET = 19:00 UTC = 11/28(토) 04:00 KST. 서울 날짜로는 토요일이 됐다
  const late = toDailyRows([bar('2026-11-27T19:00:00Z', 4.01)], Date.parse('2026-11-30T03:00:00Z'), undefined, 'us_equity');
  assert.deepEqual(late.map(rowDay), ['2026-11-27']);
  assert.deepEqual(toDailyRows([bar('2026-11-27T19:00:00Z', 4.01)], Date.parse('2026-11-30T03:00:00Z')).map(rowDay), ['2026-11-28']); // 대조: 시장을 주지 않으면 예전 규칙
  // 공식 종가 보정 경로(마감 + 30분까지의 봉)도 같다
  const close = toDailyRows([bar('2026-11-27T19:00:00Z', 4.01)], Date.parse('2026-11-27T21:31:00Z'), Date.parse('2026-11-27T21:30:00Z'), 'us_equity');
  assert.deepEqual(close.map(rowDay), ['2026-11-27']);
  // 보통의 개장 시각 봉(09:30 ET = 14:30 UTC)은 그대로
  assert.deepEqual(toDailyRows([bar('2026-11-10T14:30:00Z', 100)], Date.parse('2026-11-12T00:00:00Z'), undefined, 'us_equity').map(rowDay), ['2026-11-10']);
});

test('국내·도쿄·대만·24시간 시장의 일봉 날짜는 바뀌지 않는다 (T-239)', () => {
  const now = Date.parse('2026-10-23T03:00:00Z');
  // 국내 봉(서울 자정 = 전날 15:00 UTC), 대만 봉(타이베이 자정 = 전날 16:00 UTC), 도쿄 봉(00:00 UTC)
  for (const [market, iso, day] of [['krx', '2026-10-19T15:00:00Z', '2026-10-20'], ['taiwan', '2026-10-19T16:00:00Z', '2026-10-20'], ['tokyo', '2026-10-20T00:00:00Z', '2026-10-20'], ['global_24h', '2026-10-20T00:00:00Z', '2026-10-20']] as const) {
    assert.deepEqual(toDailyRows([bar(iso, 100)], now, undefined, market).map(rowDay), [day], market);
    assert.deepEqual(toDailyRows([bar(iso, 100)], now).map(rowDay), [day], `${market} (시장 없음)`);
  }
});

test('같은 날짜가 두 번 오면 마지막 값을 쓰고, 날짜 순으로 정렬한다', () => {
  const rows = toDailyRows([bar('2026-10-21T00:00:00Z', 101), bar('2026-10-20T00:00:00Z', 100), bar('2026-10-21T05:00:00Z', 102)], Date.parse('2026-10-23T03:00:00Z'));
  assert.deepEqual(rows.map(row => row.close), [100, 102]);
});
