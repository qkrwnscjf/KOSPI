import YahooFinance from 'yahoo-finance2';
import type { Producer } from 'kafkajs';
import { dbMaintenancePool, dbPool } from '../db.js';
import { TOPICS } from '../kafka.js';
import { Counter, Gauge, Latency } from '../metrics.js';
import { TimeoutError, withAbortTimeout } from '../abort-timeout.js';
import { YAHOO_CATEGORY, YAHOO_DAILY_HISTORY_KEYS, YAHOO_KEYS, YAHOO_SYMBOLS } from '../../shared/symbols.js';
import type { YahooSymbolKey } from '../../shared/symbols.js';
import type { YahooDailyMessage } from '../../shared/yahoo-daily.js';
import { BAR_RESOLUTIONS, type YahooBarMessage } from '../../shared/yahoo-bars.js';
import { latestSessionEnd, sessionDate, YAHOO_MARKET } from '../ingestion/market-hours.js';
import { CLOSE_FIX_DAYS, CLOSE_FIX_MARGIN_MS, closeFetchDone, GAP_LOOKBACK_DAYS, missingWeekdays, needsDailyHistory, rowDay, shouldRefreshClose, toDailyRows, usesOfficialDailyClose, type DailyRow } from './daily-history.js';
import { emptyFillRetryAllowed, FILL_PLANS, fillDue, findGap, needsFill, shouldRecordFill, toFillRows } from './intraday-fill.js';
import { reportRun } from '../ingestion-report.js';
import { backfillRefreshScope } from './late-refresh.js';

// 최초 1회 과거 데이터 채우기 (docs/Task_ORDER.md T-19, R-05, D-06)
// 연속 집계에는 직접 넣을 수 없어서, 원본(market_ticks)에 종가를 넣고 → 집계를 전체 갱신하고 →
// 3시간보다 오래된 원본을 바로 지운다 (D-02). 집계는 원본이 지워져도 남는다.
// 완료 기록(backfill_runs)이 있으면 다시 실행하지 않는다.

// 버전 2: T-31(마이그레이션 3)에서 집계를 다시 만들었으므로 한 번 더 채운다 (D-27)
const BACKFILL_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

// 그래프별로 필요한 해상도만 받는다: 1일 그래프(5분 봉 24시간), 1주 그래프(1시간 봉 7일), 1개월~1년 그래프(1일 봉).
const RANGES = [
  { interval: '1d', days: 366 },
  { interval: '60m', days: 8 },
  { interval: '5m', days: 2 },
] as const;

const yahooFinance = new YahooFinance();

interface BackfillRow {
  time: Date;
  symbol: YahooSymbolKey;
  price: number;
  changeRate: number;
  changePrice: number;
}

// 검증용 (기본 끔, BENCHMARK B-57): 지정한 지표의 Yahoo 호출이 응답 없이 기다리다 실패하는 상황을 흉내 낸다. 외부 호출은 하지 않는다
const TEST_STALL_SYMBOLS = new Set((process.env.YAHOO_TEST_STALL_SYMBOLS ?? '').split(',').filter(Boolean));
const TEST_STALL_MS = Number.parseInt(process.env.YAHOO_TEST_STALL_MS ?? '', 10) || 300_000;

const simulateStall = async (): Promise<never> => {
  await new Promise(resolve => setTimeout(resolve, TEST_STALL_MS));
  throw new Error('simulated stall (verification only)');
};

// Yahoo chart 호출 시간 제한 (T-150, B-57). 라이브러리에는 제한이 없고 호출은 지표마다 차례로 진행되므로,
// 한 지표가 응답하지 않으면 뒤의 지표가 모두 밀렸다. 1년치 일봉도 평소 수 초 안에 끝난다.
const CHART_TIMEOUT_MS = Number.parseInt(process.env.YAHOO_CHART_TIMEOUT_MS ?? '', 10) || 15_000;
const chartFetchTotal = new Counter('kospi_sink_yahoo_fetch_total', 'Yahoo chart calls from db-sink by result (ok / timeout / error)');
const chartFetchDuration = new Latency('kospi_sink_yahoo_fetch_duration_seconds', 'Yahoo chart call duration from db-sink');
const officialCloseLastSuccess = new Gauge('kospi_sink_official_close_last_success_timestamp_seconds', 'Unix time of the last successful official close fetch, by symbol');

async function fetchChart(symbol: YahooSymbolKey, interval: (typeof RANGES)[number]['interval'], days: number) {
  const startedAt = Date.now();
  try {
    const result = await withAbortTimeout(signal => (TEST_STALL_SYMBOLS.has(symbol)
      ? simulateStall()
      : yahooFinance.chart(YAHOO_SYMBOLS[symbol], { period1: new Date(Date.now() - days * DAY_MS), interval }, { fetchOptions: { signal } })), CHART_TIMEOUT_MS);
    chartFetchTotal.inc({ result: 'ok' });
    return result;
  } catch (error) {
    chartFetchTotal.inc({ result: error instanceof TimeoutError ? 'timeout' : 'error' });
    throw error;
  } finally {
    chartFetchDuration.observe({}, Date.now() - startedAt);
  }
}

async function fetchBars(symbol: YahooSymbolKey, interval: (typeof RANGES)[number]['interval'], days: number) {
  const result = await fetchChart(symbol, interval, days);

  // 종가가 없거나 0 이하인 봉은 넣지 않는다 (이전 History API는 이런 봉을 0으로 바꿨다, T-21).
  const bars = result.quotes.filter(
    quote => quote.date instanceof Date && typeof quote.close === 'number' && Number.isFinite(quote.close) && quote.close > 0
  );

  // 등락은 직전 봉 종가 대비로 계산한다. 비교할 직전 봉이 없는 첫 봉은 넣지 않는다 (값 없음을 0으로 채우지 않기 위함).
  const rows: BackfillRow[] = [];
  for (let index = 1; index < bars.length; index++) {
    const previous = bars[index - 1]?.close;
    const current = bars[index];
    if (!current || typeof previous !== 'number' || typeof current.close !== 'number') continue;
    rows.push({
      time: current.date,
      symbol,
      price: current.close,
      changePrice: current.close - previous,
      changeRate: ((current.close - previous) / previous) * 100,
    });
  }
  return rows;
}

async function insertRows(rows: BackfillRow[]) {
  let inserted = 0;
  for (let start = 0; start < rows.length; start += 500) {
    const chunk = rows.slice(start, start + 500);
    const values: unknown[] = [];
    const placeholders = chunk.map((row, index) => {
      const base = index * 6;
      values.push(row.time, row.symbol, YAHOO_CATEGORY[row.symbol], row.price, row.changeRate, row.changePrice);
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
    });
    const result = await dbMaintenancePool.query(
      `INSERT INTO market_ticks (time, symbol, category, price, change_rate, change_price)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT (symbol, time) DO NOTHING`,
      values
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

// 집계 전체 재계산·청크 삭제·보관 작업 멈춤은 소유자 권한이라 이 함수 전체가 관리 연결을 쓴다 (T-252). 완료 기록이 있으면 조회 2번으로 끝난다
export async function runBackfillOnce() {
  const dbPool = dbMaintenancePool;
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS backfill_runs (
      version INTEGER PRIMARY KEY,
      rows_inserted INTEGER NOT NULL,
      finished_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const done = await dbPool.query('SELECT 1 FROM backfill_runs WHERE version = $1', [BACKFILL_VERSION]);
  if (done.rowCount) {
    console.log(`Backfill version ${BACKFILL_VERSION} already done, skipping.`);
    return;
  }

  // 재계산 범위는 과거 봉을 넣기 전에 정한다 (QA-08 / P2-2, T-179). 원본 보관 기간(3시간)보다 오래된 집계 버킷이 있으면 이미 운영한 DB다
  // H-5 (T-236): 5분 봉은 7일만 보관하므로, 스택을 오래 꺼 둔 운영 DB에서도 비어 있을 수 있다. 그때 'full'로 판단하면 1일 봉 1년치를
  // 30일만 남은 1시간 봉으로 다시 계산해 지워 버린다(B-101과 같은 원리). 그래서 1년 보관하는 1일 봉으로 판단한다.
  // 실시간으로 만든 1일 버킷은 원본(3시간)·5분 봉 갱신 범위 때문에 2일보다 오래될 수 없으므로, 2일보다 오래된 1일 버킷이 있으면 운영한 DB다
  // 기존 조건(원본 보관 3시간보다 오래된 5분 버킷, T-179)도 함께 본다: 3시간 ~ 2일만 운영한 DB를 빈 DB로 보지 않게 (QA 점검 2026-12-03)
  const existing = await dbPool.query(
    `SELECT EXISTS (SELECT 1 FROM market_5m WHERE bucket < now() - INTERVAL '3 hours')
         OR EXISTS (SELECT 1 FROM market_1d WHERE bucket < now() - INTERVAL '2 days') AS found`
  );
  const refreshScope = backfillRefreshScope(existing.rows[0]?.found === true);
  console.log(`Backfill version ${BACKFILL_VERSION} starting (${YAHOO_KEYS.length} symbols x ${RANGES.length} ranges, aggregate refresh: ${refreshScope})...`);
  let inserted = 0;
  let failed = 0;
  for (const symbol of YAHOO_KEYS) {
    for (const range of RANGES) {
      try {
        const rows = await fetchBars(symbol, range.interval, range.days);
        const count = await insertRows(rows);
        inserted += count;
        console.log(`Backfill ${symbol} ${range.interval}: ${rows.length} bars, ${count} inserted`);
      } catch (error) {
        failed += 1;
        console.error(`Backfill ${symbol} ${range.interval} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  // 일부라도 실패하면 완료로 기록하지 않는다. 다음 기동에서 다시 시도한다 (이미 넣은 행은 유니크 제약으로 건너뜀).
  if (failed > 0) {
    throw new Error(`Backfill incomplete: ${failed} requests failed`);
  }

  // 빈 DB면 집계를 아래 단계부터 전체 갱신한다 (계층형이라 순서가 중요, D-23).
  // 이미 운영한 DB면 전체 갱신이 기존 집계를 지우므로 하지 않는다(T-179, 위 refreshScope)
  if (refreshScope === 'full') {
    // H-5 (T-236): 5분·1시간 봉 보관이 7일·30일이라, 전체 재계산 도중 보관 작업이 돌면 아래 단계가 지워진 뒤 위 단계를 다시 계산해
    // 1시간·1일 봉이 지워진다. 재계산하는 동안만 두 보관 작업을 멈췄다가 되돌린다(QA 점검 2026-12-03)
    const retentionJobs = `SELECT j.job_id FROM timescaledb_information.jobs j
       JOIN timescaledb_information.continuous_aggregates ca
         ON ca.materialization_hypertable_schema = j.hypertable_schema AND ca.materialization_hypertable_name = j.hypertable_name
       WHERE j.proc_name = 'policy_retention' AND ca.view_name IN ('market_5m', 'market_1h')`;
    await dbPool.query(`SELECT alter_job(job_id, scheduled => false) FROM (${retentionJobs}) jobs`);
    try {
      for (const view of ['market_5m', 'market_1h', 'market_1d']) {
        await dbPool.query(`CALL refresh_continuous_aggregate('${view}', NULL, NULL)`);
      }
    } finally {
      await dbPool.query(`SELECT alter_job(job_id, scheduled => true) FROM (${retentionJobs}) jobs`);
    }
  } else {
    console.warn('Backfill: aggregates already exist, skipping the full refresh so live buckets are kept; past bars stay covered by daily and fill tables.');
  }
  // 집계에 반영된 오래된 원본을 바로 지운다. 보관 정책(3시간)과 같은 기준이다 (D-02).
  const dropped = await dbPool.query(`SELECT drop_chunks('market_ticks', older_than => INTERVAL '3 hours')`);

  await dbPool.query('INSERT INTO backfill_runs (version, rows_inserted) VALUES ($1, $2)', [BACKFILL_VERSION, inserted]);
  console.log(`Backfill version ${BACKFILL_VERSION} done: ${inserted} rows inserted, aggregates refreshed, ${dropped.rowCount ?? 0} old raw chunks dropped.`);
}

// 나중에 추가한 Yahoo 지표의 과거 일봉 채우기 (docs/Task_ORDER.md T-104 ③, D-67)
// 이 지표들을 market_ticks에 넣고 집계를 다시 계산하면, 그 구간의 다른 지표 집계가 지워진다(원본이 이미 없음, D-23).
// 그래서 과거 일봉은 index_daily(source 'yahoo')에만 넣고 집계는 건드리지 않는다. History API가 그래프에서 이어 붙인다.
// 지표마다 마지막 일봉과 실시간 집계 첫날 사이가 비어 있을 때만 받는다(needsDailyHistory). 이미 있는 날짜는 건너뛴다.
// 빠진 날 메우기(T-127): 모든 Yahoo 지표에서 최근 한 달 중 집계·일봉 모두에 없는 평일이 있으면 그 날짜만 채운다(missingWeekdays).
// db-sink가 시작할 때와 그 뒤 주기적으로 확인한다. 실패한 지표는 다음 확인 때 다시 시도한다.
const GAP_REFETCH_MS = 20 * 60 * 60 * 1000; // 공휴일처럼 채울 수 없는 빈 날 때문에 같은 지표를 하루 한 번보다 자주 받지 않는다
const lastGapFetchAt = new Map<YahooSymbolKey, number>();
const historyKeys = new Set<YahooSymbolKey>(YAHOO_DAILY_HISTORY_KEYS);

// 일봉은 DB에 바로 쓰지 않고 Kafka로 보낸다(T-143). db-sink의 컨슈머가 검증 후 저장한다
async function sendDailyRows(producer: Producer, symbol: YahooSymbolKey, rows: DailyRow[], overwrite: boolean) {
  if (rows.length === 0) return;
  const producedAt = Date.now();
  await producer.send({
    topic: TOPICS.yahooDaily,
    messages: rows.map(row => {
      const message: YahooDailyMessage = { symbol, time: row.time, close: row.close, changeRate: row.changeRate, changePrice: row.changePrice, overwrite, producedAt };
      return { key: symbol, value: JSON.stringify(message) };
    }),
  });
}

export async function runDailyHistoryBackfill(producer: Producer) {
  const startedAt = Date.now();
  let calls = 0;
  let failed = 0;
  let sent = 0;
  for (const symbol of YAHOO_KEYS) {
    const { rows: [state] } = await dbPool.query<{ last_daily: number | null; first_agg: number | null; first_agg_day: string | null; agg_days: string[] | null; daily_days: string[] | null }>(
      // 마지막 일봉은 출처와 상관없이 본다 (Yahoo가 주지 않는 지표는 KRX 일봉이 있다, T-104 보완)
      `SELECT (SELECT extract(epoch FROM max(time)) * 1000 FROM index_daily WHERE symbol = $1)::float8 AS last_daily,
              (SELECT extract(epoch FROM min(bucket)) * 1000 FROM market_1d WHERE symbol = $1)::float8 AS first_agg,
              (SELECT to_char(min(bucket) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM market_1d WHERE symbol = $1) AS first_agg_day,
              (SELECT array_agg(to_char(bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM market_1d
                WHERE symbol = $1 AND bucket >= now() - make_interval(days => $2)) AS agg_days,
              (SELECT array_agg(to_char(time AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM index_daily
                WHERE symbol = $1 AND time >= now() - make_interval(days => $2)) AS daily_days`,
      [symbol, GAP_LOOKBACK_DAYS + 1]
    );
    const now = Date.now();
    const seam = historyKeys.has(symbol) && needsDailyHistory(state?.last_daily ?? null, state?.first_agg ?? null, now);
    const gaps = missingWeekdays(state?.agg_days ?? [], state?.daily_days ?? [], state?.first_agg_day ?? null, now);
    const gapDue = gaps.length > 0 && now - (lastGapFetchAt.get(symbol) ?? 0) >= GAP_REFETCH_MS;
    if (!seam && !gapDue) continue;
    if (gapDue) lastGapFetchAt.set(symbol, now);
    calls += 1;
    try {
      const allRows = toDailyRows(await fetchBars(symbol, '1d', 366), now, undefined, YAHOO_MARKET[symbol]);
      // 이음매 채우기는 1년치 전부(이미 있는 날짜는 건너뜀), 빠진 날 메우기는 그 날짜만 넣는다(집계가 있는 날의 중복 행을 만들지 않음)
      const gapSet = new Set(gaps);
      const rows = seam ? allRows : allRows.filter(row => gapSet.has(new Date(row.time).toISOString().slice(0, 10)));
      await sendDailyRows(producer, symbol, rows, false);
      sent += rows.length;
      console.log(seam
        ? `Daily history backfill ${symbol}: ${rows.length} days sent`
        : `Daily gap fill ${symbol}: missing ${gaps.join(',')} → ${rows.length} sent (others not provided by the source, e.g. holidays)`);
    } catch (error) {
      failed += 1;
      console.error(`Daily history backfill ${symbol} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await reportChartRun(producer, 'daily_history', startedAt, calls, failed, sent);
}

// 적재 실행 기록 (T-118): Yahoo 차트를 실제로 받은 때만 남긴다. received는 호출 수가 아니라 보낸 행 기준으로 보고, 실패는 지표 호출 수로 센다
async function reportChartRun(producer: Producer, endpoint: string, startedAt: number, calls: number, failed: number, sent: number) {
  if (calls === 0) return;
  await reportRun(producer, {
    source: 'yahoo_chart', endpoint, startedAt, received: sent, sent,
    dropped: { fetch_failed: failed },
    status: failed === 0 ? (sent > 0 ? 'ok' : 'empty') : failed === calls ? 'error' : 'partial',
    errorKind: failed > 0 ? 'fetch_failed' : null,
  });
}

// 공식 종가 보정 (docs/Task_ORDER.md T-136, D-81)
// 장 시간이 정해진 시장의 지표(국내·미국·도쿄·대만)는 그 시장의 장이 끝나고 30분 뒤(T-145) 한 번, 최근 10일 Yahoo 일봉(공식 종가)을 index_daily에 넣는다.
// 이미 있는 Yahoo 일봉은 새 값으로 바꾼다(이전에 들어간 값이 확정 전이었을 수 있음). KRX 일봉(source 'krx', 코스피 200)은 건드리지 않는다.
// 아직 끝나지 않은 장의 봉은 넣지 않는다(toDailyRows). 집계(market_1d)는 다시 계산하지 않는다(저장 불변 조건).
// 받지 못한 지표는 다음 확인(30분 뒤) 때 다시 시도한다.
const lastCloseFixAt = new Map<YahooSymbolKey, number>();
// 그날 봉이 아직 없어 다시 받는 중인 지표 (T-171): 어느 장을 몇 번 받았는지
const closeRetries = new Map<YahooSymbolKey, { sessionEnd: number; attempts: number }>();

export async function runOfficialCloseRefresh(producer: Producer) {
  const startedAt = Date.now();
  let calls = 0;
  let failed = 0;
  let sent = 0;
  const waiting: string[] = [];
  for (const symbol of YAHOO_KEYS) {
    if (!usesOfficialDailyClose(symbol)) continue;
    const now = Date.now();
    const sessionEnd = latestSessionEnd(YAHOO_MARKET[symbol], now, CLOSE_FIX_MARGIN_MS);
    if (sessionEnd === null || !shouldRefreshClose(lastCloseFixAt.get(symbol), sessionEnd)) continue;
    calls += 1;
    try {
      // 등락 계산에 직전 봉이 하나 더 필요해 하루 더 받는다
      const rows = toDailyRows(await fetchBars(symbol, '1d', CLOSE_FIX_DAYS + 1), now, sessionEnd + CLOSE_FIX_MARGIN_MS, YAHOO_MARKET[symbol]);
      await sendDailyRows(producer, symbol, rows, true);
      sent += rows.length;
      officialCloseLastSuccess.set({ symbol }, Math.floor(now / 1000));
      // 그 장의 날짜 봉이 들어왔을 때만 "받음"으로 표시한다. 없으면 30분 뒤 다시 받는다(최대 CLOSE_DAY_MAX_TRIES번, T-171)
      // 일봉을 하나도 주지 않는 지표(코스피 200: KRX 일봉을 씀)는 기다리지 않는다
      const day = sessionDate(YAHOO_MARKET[symbol], sessionEnd);
      const found = day === null || rows.length === 0 || rows.some(row => rowDay(row) === day);
      const previous = closeRetries.get(symbol);
      const attempts = (previous?.sessionEnd === sessionEnd ? previous.attempts : 0) + 1;
      if (closeFetchDone(found, attempts)) {
        lastCloseFixAt.set(symbol, now);
        closeRetries.delete(symbol);
        if (!found) console.warn(`Official close ${symbol}: no ${day} bar from the source after ${attempts} tries (holiday or not published); stopped until the next session`);
      } else {
        closeRetries.set(symbol, { sessionEnd, attempts });
        waiting.push(symbol);
      }
    } catch (error) {
      failed += 1;
      console.error(`Official close refresh ${symbol} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (calls > 0) console.log(`Official close refresh: ${calls} symbols fetched, ${sent} daily rows sent (last ${CLOSE_FIX_DAYS} days), ${waiting.length} waiting for the session bar${waiting.length > 0 ? ` (${waiting.join(', ')})` : ''}, in ${Date.now() - startedAt}ms`);
  await reportChartRun(producer, 'official_close', startedAt, calls, failed, sent);
}

// 1일·1주 그래프 공백 채우기 (docs/Task_ORDER.md T-151, BENCHMARK B-58)
// 스택이 꺼져 있던 구간은 집계에 값이 없다. 지표·해상도마다 공백이 있을 때만 Yahoo 봉을 받아 Kafka로 보내고, 컨슈머가 market_bars_fill에 저장한다.
// 집계는 건드리지 않고, History API가 집계에 없는 시각만 이어 붙인다. 공백 판단에는 이미 채운 값도 포함한다.
// 받지 못한 지표는 다음 확인 때 다시 시도한다. 채워지지 않는 공백(공휴일 등)은 FILL_REFETCH_MS마다 한 번만 받는다.
const lastFillAt = new Map<string, number>();
// 봉이 하나도 오지 않은 횟수 (QA-16 / P2-5, T-217). 기록하지 않고 다음 확인(6시간 뒤)에 다시 받되, 프로세스당 FILL_EMPTY_RETRY_LIMIT번까지
const emptyFillAttempts = new Map<string, number>();

export async function runIntradayFill(producer: Producer) {
  const startedAt = Date.now();
  let calls = 0;
  let failed = 0;
  let sent = 0;
  let emptyFills = 0;
  for (const symbol of YAHOO_KEYS) {
    for (const resolution of BAR_RESOLUTIONS) {
      const plan = FILL_PLANS[resolution];
      // 집계 이름은 코드의 고정 표에서만 온다
      const { rows } = await dbPool.query<{ ms: number }>(
        `SELECT (extract(epoch FROM bucket) * 1000)::float8 AS ms FROM ${plan.view}
         WHERE symbol = $1 AND bucket >= now() - make_interval(secs => $2)
         UNION
         SELECT (extract(epoch FROM time) * 1000)::float8 FROM market_bars_fill
         WHERE symbol = $1 AND resolution = $3 AND time >= now() - make_interval(secs => $2)`,
        [symbol, plan.windowMs / 1000, resolution]
      );
      const { rows: [lastRun] } = await dbPool.query<{ fetched: number }>(
        `SELECT (extract(epoch FROM fetched_at) * 1000)::float8 AS fetched FROM market_bars_fill_runs WHERE symbol = $1 AND resolution = $2`,
        [symbol, resolution]
      );
      const now = Date.now();
      const key = `${symbol}|${resolution}`;
      if (!needsFill(findGap(rows.map(row => row.ms), YAHOO_MARKET[symbol], resolution, now, lastRun?.fetched ?? null), resolution)) continue;
      if (!fillDue(lastFillAt.get(key), now)) continue;
      if (!emptyFillRetryAllowed(emptyFillAttempts.get(key))) continue;
      calls += 1;
      try {
        const result = await fetchChart(symbol, plan.yahooInterval, plan.fetchDays);
        const bars = toFillRows(result.quotes, resolution, now);
        if (!shouldRecordFill(bars.length)) {
          // 기록하지 않아 공백이 품질 검사에 남고, 다음 확인에 다시 받는다
          emptyFillAttempts.set(key, (emptyFillAttempts.get(key) ?? 0) + 1);
          emptyFills += 1;
          continue;
        }
        emptyFillAttempts.delete(key);
        if (bars.length > 0) {
          await producer.send({
            topic: TOPICS.yahooBars,
            messages: bars.map(bar => {
              const message: YahooBarMessage = { symbol, resolution, time: bar.time, close: bar.close, producedAt: now };
              return { key: symbol, value: JSON.stringify(message) };
            }),
          });
        }
        sent += bars.length;
        lastFillAt.set(key, now);
        // 시세가 아니라 "언제까지 요청해 봤는지" 기록이라 Kafka를 거치지 않는다 (backfill_runs와 같은 방식)
        await dbPool.query(
          `INSERT INTO market_bars_fill_runs (symbol, resolution, fetched_at) VALUES ($1, $2, to_timestamp($3 / 1000.0))
           ON CONFLICT (symbol, resolution) DO UPDATE SET fetched_at = EXCLUDED.fetched_at`,
          [symbol, resolution, now]
        );
      } catch (error) {
        failed += 1;
        console.error(`Intraday fill ${symbol} ${resolution} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (calls > 0) console.log(`Intraday fill: ${calls} charts fetched, ${failed} failed, ${emptyFills} returned no bars (not recorded, retried), ${sent} bars sent in ${Date.now() - startedAt}ms`);
  else console.log(`Intraday fill: nothing to fetch (checked in ${Date.now() - startedAt}ms)`);
  await reportChartRun(producer, 'intraday_fill', startedAt, calls, failed, sent);
}
