// 데이터 품질 검사 (docs/Task_ORDER.md T-119, BENCHMARK B-62, docs/data_catalog.md)
// db-sink가 15분마다 API별 규칙을 읽기 전용 쿼리로 확인하고 결과를 dq_results에 남긴다. 값을 고치지는 않는다.
// 상태: ok = 이상 없음, warn = 확인 필요(공휴일 등 정상일 수도 있음), fail = 데이터가 틀렸거나 수집 전체가 멈춤, error = 검사 자체 실패.
// detail에는 공개 시세의 심볼·날짜만 넣는다.

import { KRX_DAILY_INDICES, KRX_DAILY_KEYS, KRX_HISTORY_INDICES } from '../../shared/krx-indices.js';
import { ENDPOINT_PATHS } from '../krx/krx-index-daily.js';
import { BREADTH_ENDPOINTS } from '../krx/krx-breadth.js';
import { MARKET_FLOW_METRICS } from '../../shared/market-flows.js';
import { KRX_STOCK_BY_CODE, YAHOO_KEYS, type YahooSymbolKey } from '../../shared/symbols.js';
import { BAR_RESOLUTIONS, type BarResolution } from '../../shared/yahoo-bars.js';
import { latestSessionEnd, MARKETS, YAHOO_MARKET, type MarketId } from '../ingestion/market-hours.js';
import { safeLogText } from '../http-json.js';
import { usesOfficialDailyClose } from './daily-history.js';
import { FILL_PLANS, findGap, needsFill, slotCoverage } from './intraday-fill.js';

export type DqStatus = 'ok' | 'warn' | 'fail' | 'error';
export interface DqResult {
  dataset: string;
  check: string;
  status: DqStatus;
  observed: number;
  expected: number | null;
  detail: string[];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;
const DETAIL_LIMIT = 10;

const isOpenAt = (market: MarketId, ms: number) => MARKETS.find(item => item.id === market)?.isOpen(new Date(ms)) ?? false;
const issues = (dataset: string, check: string, items: string[], severity: DqStatus = 'warn'): DqResult => ({
  dataset, check, status: items.length === 0 ? 'ok' : severity, observed: items.length, expected: 0, detail: items.slice(0, DETAIL_LIMIT),
});

// ── 순수 함수 (테스트 대상) ──

// 장이 열린 지표의 마지막 시세 나이. 소스 지연(최대 약 20분)보다 넉넉하게 두고, 막 열린 시장은 보지 않는다.
// VIX는 수집 분류는 24시간 시장이지만 값이 끊기는 시간이 있어 미국 장 시간에만 본다.
export function evalFreshness(latest: ReadonlyMap<string, number>, nowMs: number): DqResult {
  const market = (key: YahooSymbolKey): MarketId => (key === 'VIX' ? 'us_equity' : YAHOO_MARKET[key]);
  const limit = (key: YahooSymbolKey) => (market(key) === 'global_24h' ? 90 * MINUTE : 40 * MINUTE);
  const open = YAHOO_KEYS.filter(key => isOpenAt(market(key), nowMs) && isOpenAt(market(key), nowMs - limit(key)));
  const stale = open.filter(key => nowMs - (latest.get(key) ?? 0) > limit(key));
  // 일부만 멈춘 것은 공휴일(미국 채권 휴장 등)일 수 있어 warn. 열린 지표가 모두 멈췄으면 수집 중단으로 본다
  const status: DqStatus = stale.length === 0 ? 'ok' : stale.length === open.length ? 'fail' : 'warn';
  return { dataset: 'yahoo_quote', check: 'freshness', status, observed: stale.length, expected: 0, detail: stale.slice(0, DETAIL_LIMIT) };
}

// 장이 끝나고 2시간이 지났는데 그 장의 공식 종가가 없는 지표. 평일 공휴일에는 warn으로 나온다.
// 코스피 200은 Yahoo 일봉이 없고 KRX 값이 늦게 공개되어 빠진 날 검사(krx_index)가 맡는다.
export function evalCloseMissing(latestDaily: ReadonlyMap<string, number>, nowMs: number): DqResult {
  const missing = YAHOO_KEYS.filter(key => {
    if (!usesOfficialDailyClose(key) || key === 'KOSPI200') return false;
    const sessionEnd = latestSessionEnd(YAHOO_MARKET[key], nowMs, 2 * HOUR);
    if (sessionEnd === null) return false;
    const last = latestDaily.get(key);
    return last === undefined || sessionEnd - last > 20 * HOUR;
  });
  return issues('yahoo_chart', 'close_missing', missing);
}

// rate_consistency 경고 문구 (T-170): 지표, 걸린 tick 수, 최대 차이(%p), 최근 tick의 등락률과 등락폭으로 계산한 등락률
const round2 = (value: number) => Math.round(value * 100) / 100;
export const rateIssueDetail = (row: { symbol: string; n: number; max_diff: number; rate: number; implied: number }) =>
  `${row.symbol}:n=${row.n},max_diff=${round2(row.max_diff)}%p,rate=${round2(row.rate)}%,implied=${round2(row.implied)}%`;

// 있어야 할 날짜(expected)에 없는 항목. 항목이 시작된 날 이전은 보지 않는다.
export function evalMissingDays(expected: readonly string[], present: ReadonlyMap<string, readonly string[]>, keys: readonly string[]): string[] {
  return keys.flatMap(key => {
    const days = new Set(present.get(key) ?? []);
    const first = [...days].sort()[0];
    return expected.filter(day => !days.has(day) && (first === undefined || day >= first)).map(day => `${key}:${day}`);
  });
}

// 표마다 (보관 기간 + 청크 간격 + 여유). 보관 정책은 청크 전체가 기간을 넘겨야 지우므로 청크 간격만큼 더 남을 수 있다.
// retentionMs가 있는 표(T-253, 청크 30일)는 DB에 남은 가장 긴 청크로 한계를 다시 잡는다: 옛 90 · 365일 청크가 지워질 때까지는 한계가 넓고,
// 그 뒤 저절로 1년 + 31일로 좁혀진다(날짜를 코드에 넣지 않음)
export const RETENTION_LIMITS: Record<string, { column: string; limitMs: number; retentionMs?: number }> = {
  market_ticks: { column: 'time', limitMs: 6 * HOUR },
  // 5분 7일 · 1시간 30일 보관 (마이그레이션 18, H-5 T-236) + 청크 간격 7일 · 30일 + 여유 1일
  market_5m: { column: 'bucket', limitMs: 15 * DAY },
  market_1h: { column: 'bucket', limitMs: 61 * DAY },
  market_1d: { column: 'bucket', limitMs: YEAR + 31 * DAY },
  index_daily_krx: { column: 'time', limitMs: YEAR + 31 * DAY, retentionMs: YEAR },
  index_daily_yahoo: { column: 'time', limitMs: YEAR + 31 * DAY, retentionMs: YEAR },
  disclosures: { column: 'rcept_date', limitMs: YEAR + 31 * DAY },
  market_breadth: { column: 'time', limitMs: YEAR + 31 * DAY, retentionMs: YEAR },
  stock_rankings: { column: 'time', limitMs: YEAR + 31 * DAY },
  market_flows: { column: 'time', limitMs: YEAR + 31 * DAY, retentionMs: YEAR },
  market_bars_fill: { column: 'time', limitMs: 10 * DAY },
  ingestion_runs: { column: 'started_at', limitMs: 38 * DAY },
  dq_results: { column: 'checked_at', limitMs: 38 * DAY },
};

// chunkMs: 그 표에 남은 가장 긴 청크 길이(없으면 null). 한계 = max(기본 한계, 보관 + 가장 긴 청크 + 여유 1일)
export const retentionLimitMs = (name: string, chunkMs: number | null | undefined) => {
  const limit = RETENTION_LIMITS[name];
  if (!limit) return Infinity;
  if (limit.retentionMs === undefined || chunkMs === null || chunkMs === undefined) return limit.limitMs;
  return Math.max(limit.limitMs, limit.retentionMs + chunkMs + DAY);
};

export const evalRetention = (ages: readonly { name: string; age_ms: number | null; chunk_ms?: number | null }[]) =>
  ages.filter(row => row.age_ms !== null && row.age_ms > retentionLimitMs(row.name, row.chunk_ms)).map(row => row.name);

// 보관 한계를 넘은 표를 바로 경고하지 않고, 처음 본 뒤 보관 작업이 한 번 더 돌았는데도 남아 있을 때만 경고한다 (plan.md QA-24 / P3-3, T-184).
// 원인(T-174): 스택이 꺼진 동안 마감한 시장의 마지막 tick(몇 시간 전 시각)이 기동 직후 늦게 저장되어 직전 보관 실행에서 지워지지 않고,
// 다음 보관 실행(원본은 최대 1시간 뒤)에 지워진다. 그 사이 기동마다 최대 1시간 거짓 경고가 났다.
// - firstSeen: 표마다 한계를 넘은 것을 처음 본 시각(db-sink 메모리, 재시작하면 다시 기다림)
// - lastRetentionStart: 그 표의 보관 작업이 마지막으로 시작한 시각. 없으면(작업이 없음) 바로 경고한다
// 보관 작업이 아예 돌지 않는 경우는 `db/jobs` 검사(주기의 3배)가 따로 잡는다.
export function evalRetentionWithGrace(
  overdue: readonly string[],
  lastRetentionStart: ReadonlyMap<string, number>,
  firstSeen: Map<string, number>,
  nowMs: number,
): { warn: string[]; waiting: string[] } {
  for (const name of [...firstSeen.keys()]) if (!overdue.includes(name)) firstSeen.delete(name);
  const warn: string[] = [];
  const waiting: string[] = [];
  for (const name of overdue) {
    const seenAt = firstSeen.get(name) ?? nowMs;
    firstSeen.set(name, seenAt);
    const lastRun = lastRetentionStart.get(name);
    if (lastRun === undefined || lastRun > seenAt) warn.push(name);
    else waiting.push(name);
  }
  return { warn, waiting };
}
const retentionFirstSeen = new Map<string, number>();

export interface CheckOptions {
  // 결함 주입 시험(data-quality-inject.ts)은 같은 트랜잭션 안에서 바로 검출해야 하므로 기다리지 않는다
  retentionGrace?: boolean;
}

// 수집 경로별 마지막 성공 실행의 허용 나이. KRX·Yahoo 차트는 받을 날짜가 있을 때만 실행되어 주말·연휴를 포함해 넉넉하게 둔다.
export const RUN_LIMITS: Record<string, number> = {
  yahoo_quote: 10 * MINUTE,
  yahoo_chart: 96 * HOUR,
  krx_index: 96 * HOUR,
  krx_stock: 96 * HOUR,
  dart: 30 * MINUTE,
  kofia: 13 * HOUR,
};

// 종목코드 → 심볼. 표는 shared/symbols.ts 한 곳 (T-172)
const STOCK_CODES: Record<string, string> = Object.fromEntries(KRX_STOCK_BY_CODE);
const CROSS_TOLERANCE_RATIO = 0.0001; // 0.01%. 반올림 차이만 허용한다

// ── 검사 묶음 ──

const dayExpr = (column: string) => `to_char(${column} AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')`;
const WINDOW = `time >= now() - INTERVAL '30 days' AND time < now() - INTERVAL '2 days'`; // 최근 이틀은 KRX 공개 전일 수 있다

async function yahooQuoteChecks(query: QueryFn, nowMs: number): Promise<DqResult[]> {
  const latest = await query(`SELECT symbol, (extract(epoch FROM max(time)) * 1000)::float8 AS ms FROM market_ticks GROUP BY symbol`);
  const future = await query(`SELECT DISTINCT symbol FROM market_ticks WHERE time > now() + INTERVAL '5 minutes'`);
  const jumps = await query(
    `SELECT DISTINCT symbol FROM (
       SELECT symbol, price, lag(price) OVER (PARTITION BY symbol ORDER BY time) AS prev FROM market_ticks
     ) t WHERE prev > 0 AND abs(price / prev - 1) > 0.2`
  );
  // 등락률은 등락폭 ÷ 전일 종가와 맞아야 한다 (같은 응답의 값끼리 비교).
  // 걸리면 원인을 볼 수 있도록 지표마다 건수·최대 차이·최근 값을 결과에 함께 남긴다 (T-170, B-74). 공개 시세의 숫자만
  const rates = await query(
    `SELECT symbol, count(*)::int AS n,
            max(abs(change_rate - change_price / (price - change_price) * 100))::float8 AS max_diff,
            (array_agg(change_rate ORDER BY time DESC))[1]::float8 AS rate,
            (array_agg(change_price / (price - change_price) * 100 ORDER BY time DESC))[1]::float8 AS implied
     FROM market_ticks
     WHERE price - change_price > 0 AND abs(change_rate - change_price / (price - change_price) * 100) > 0.1
     GROUP BY symbol`
  );
  return [
    evalFreshness(new Map(latest.rows.map(row => [row.symbol as string, row.ms as number])), nowMs),
    issues('yahoo_quote', 'future_time', future.rows.map(row => row.symbol), 'fail'),
    issues('yahoo_quote', 'price_jump', jumps.rows.map(row => row.symbol)),
    issues('yahoo_quote', 'rate_consistency', rates.rows.map(row => rateIssueDetail(row))),
    ...(await Promise.all(BAR_RESOLUTIONS.map(resolution => graphGap(query, resolution, nowMs)))),
    await coverage(query, nowMs),
  ];
}

// 그래프 공백: 장이 열려 있던 칸 중 집계에도 채운 봉에도 없는 칸. Yahoo에 이미 요청해 본 칸은 빼서 공휴일 등을 다시 잡지 않는다
async function graphGap(query: QueryFn, resolution: BarResolution, nowMs: number): Promise<DqResult> {
  const plan = FILL_PLANS[resolution];
  const seconds = plan.windowMs / 1000;
  const { rows } = await query(
    `SELECT symbol, array_agg(ms) AS times FROM (
       SELECT symbol, (extract(epoch FROM bucket) * 1000)::float8 AS ms FROM ${plan.view} WHERE bucket >= now() - make_interval(secs => $1)
       UNION
       SELECT symbol, (extract(epoch FROM time) * 1000)::float8 FROM market_bars_fill WHERE resolution = $2 AND time >= now() - make_interval(secs => $1)
     ) x GROUP BY symbol`,
    [seconds, resolution]
  );
  const runs = await query(`SELECT symbol, (extract(epoch FROM fetched_at) * 1000)::float8 AS ms FROM market_bars_fill_runs WHERE resolution = $1`, [resolution]);
  const times = new Map(rows.map(row => [row.symbol as string, row.times as number[]]));
  const fetched = new Map(runs.rows.map(row => [row.symbol as string, row.ms as number]));
  const gaps = YAHOO_KEYS.filter(key => needsFill(findGap(times.get(key) ?? [], YAHOO_MARKET[key], resolution, nowMs, fetched.get(key) ?? null), resolution));
  return issues('yahoo_quote', `graph_gap_${resolution}`, gaps);
}

// 수집 커버리지 (plan.md 6.2 H-6, T-237, BENCHMARK B-114): 최근 24시간 동안 시간표상 장이 열린 5분 칸 중
// 실시간 원본으로 만든 5분 봉이 있는 칸의 비율(%). observed는 27개 지표 전체 비율이고 kospi_dq_observed로 Prometheus에 나간다.
// 꺼져 있던 시간·공휴일에도 낮아지므로 상태는 항상 ok(지표 전용). 공백 경고는 graph_gap이 맡는다. 80% 미만 지표만 detail에 남긴다
export const COVERAGE_DETAIL_BELOW = 80;
export function evalCoverage(times: ReadonlyMap<string, readonly number[]>, nowMs: number): DqResult {
  let open = 0;
  let covered = 0;
  const low: string[] = [];
  for (const key of YAHOO_KEYS) {
    // VIX는 값이 미국 장 시간에만 바뀌어 신선도 검사처럼 미국 장 기준으로 센다
    const result = slotCoverage(times.get(key) ?? [], key === 'VIX' ? 'us_equity' : YAHOO_MARKET[key], nowMs);
    open += result.open;
    covered += result.covered;
    const pct = result.open === 0 ? null : (result.covered / result.open) * 100;
    if (pct !== null && pct < COVERAGE_DETAIL_BELOW) low.push(`${key}:${Math.round(pct)}%`);
  }
  // 열린 칸이 하나도 없으면(모든 시장이 닫혀 있던 24시간) 빠진 칸도 없으므로 100
  const observed = open === 0 ? 100 : Math.round((covered / open) * 1000) / 10;
  return { dataset: 'yahoo_quote', check: 'coverage_5m', status: 'ok', observed, expected: null, detail: open === 0 ? ['no_open_slots'] : low.slice(0, DETAIL_LIMIT) };
}

async function coverage(query: QueryFn, nowMs: number): Promise<DqResult> {
  const { rows } = await query(
    `SELECT symbol, array_agg((extract(epoch FROM bucket) * 1000)::float8) AS times FROM market_5m WHERE bucket >= now() - INTERVAL '24 hours' GROUP BY symbol`
  );
  return evalCoverage(new Map(rows.map(row => [row.symbol as string, row.times as number[]])), nowMs);
}

// 일봉 날짜가 잘못 붙었는지 (plan.md QA-45, T-223, BENCHMARK B-95): 서울 기준 주말이거나, 서울 날짜가 오늘보다 뒤이면 잘못이다.
// 일별 값 시각은 거래일 15:30 KST라는 날짜 표식이다. 예전에는 시각(time > now())으로 비교해서, 대만처럼 15:30 KST 전에 공식 종가를
// 받는 날(대만 마감 14:30 KST + 30분)에는 오늘 값이 15:00 ~ 15:30 KST 동안 "미래"로 fail이 났다(11/20 06:21 UTC 실제 발생)
const seoulDate = (ms: number) => new Date(ms + 9 * 3600_000);
export function isInvalidDailyLabel(timeMs: number, nowMs: number) {
  const day = seoulDate(timeMs);
  const weekday = day.getUTCDay();
  if (weekday === 0 || weekday === 6) return true;
  return day.toISOString().slice(0, 10) > seoulDate(nowMs).toISOString().slice(0, 10);
}

async function yahooChartChecks(query: QueryFn, nowMs: number): Promise<DqResult[]> {
  // 일봉 날짜는 거래일이어야 한다: 주말 날짜나, 아직 오지 않은 날짜는 잘못 붙은 값이다. 후보만 DB에서 고르고 판정은 isInvalidDailyLabel 한 곳
  const candidates = await query(
    `SELECT symbol, ${dayExpr('time')} AS day, (extract(epoch FROM time) * 1000)::float8 AS ms FROM index_daily_yahoo
     WHERE time >= now() - INTERVAL '30 days'
       AND (extract(isodow FROM time AT TIME ZONE 'Asia/Seoul') IN (6, 7) OR time > now())
     ORDER BY day DESC`
  );
  const labels = { rows: candidates.rows.filter(row => isInvalidDailyLabel(row.ms as number, nowMs)) };
  // 하루 밀림: 일봉 값이 그날 집계 종가와 다르고 전날 집계 종가와 같으면 날짜가 밀린 값으로 의심한다
  const usKeys = YAHOO_KEYS.filter(key => YAHOO_MARKET[key] === 'us_equity');
  const shifted = await query(
    `SELECT y.symbol, ${dayExpr('y.time')} AS day
     FROM index_daily_yahoo y
     JOIN (
       SELECT symbol, bucket, close, lag(close) OVER (PARTITION BY symbol ORDER BY bucket) AS prev
       FROM market_1d WHERE symbol = ANY($1::text[]) AND bucket >= now() - INTERVAL '21 days'
     ) a ON a.symbol = y.symbol AND a.bucket = time_bucket(INTERVAL '1 day', y.time)
     WHERE y.time >= now() - INTERVAL '14 days' AND a.prev IS NOT NULL
       AND abs(y.close - a.prev) <= 0.0001 * a.prev AND abs(y.close - a.close) > 0.0001 * a.close
     ORDER BY day DESC`,
    [usKeys]
  );
  const latest = await query(`SELECT symbol, (extract(epoch FROM max(time)) * 1000)::float8 AS ms FROM index_daily_yahoo GROUP BY symbol`);
  const jumps = await query(`SELECT DISTINCT symbol FROM index_daily_yahoo WHERE time >= now() - INTERVAL '14 days' AND abs(change_rate) > 30`);
  return [
    issues('yahoo_chart', 'date_label', labels.rows.map(row => `${row.symbol}:${row.day}`), 'fail'),
    issues('yahoo_chart', 'date_shift', shifted.rows.map(row => `${row.symbol}:${row.day}`)),
    evalCloseMissing(new Map(latest.rows.map(row => [row.symbol as string, row.ms as number])), nowMs),
    issues('yahoo_chart', 'daily_jump', jumps.rows.map(row => row.symbol)),
  ];
}

// 있어야 할 거래일: KRX 값이 하나라도 있거나 Yahoo 코스피 일봉이 있는 날
async function expectedTradeDays(query: QueryFn): Promise<string[]> {
  const { rows } = await query(
    `SELECT DISTINCT ${dayExpr('time')} AS day FROM (
       SELECT time FROM index_daily_krx WHERE ${WINDOW}
       UNION ALL SELECT time FROM index_daily_yahoo WHERE symbol = 'KOSPI' AND ${WINDOW}
     ) x ORDER BY day`
  );
  return rows.map(row => row.day as string);
}

async function daysByKey(query: QueryFn, table: string, keyColumn: string) {
  const { rows } = await query(`SELECT ${keyColumn} AS key, array_agg(DISTINCT ${dayExpr('time')}) AS days FROM ${table} WHERE ${WINDOW} GROUP BY ${keyColumn}`);
  return new Map(rows.map(row => [row.key as string, row.days as string[]]));
}

async function krxChecks(query: QueryFn): Promise<DqResult[]> {
  const expected = await expectedTradeDays(query);
  // 코스피(KRX)는 대조용으로 최근 값만 받으므로 빠진 날 검사에서 뺀다
  const indexKeys = [...KRX_DAILY_KEYS, 'KOSPI200'];
  const missing = evalMissingDays(expected, await daysByKey(query, 'index_daily_krx', 'symbol'), indexKeys);
  // 소스 간 대조: 코스피는 KRX 지수 값, 대형주 3종은 KRX 종목 순위의 종가와 Yahoo 일봉을 비교한다 (호출을 늘리지 않음)
  const cross = await query(
    `SELECT y.symbol, ${dayExpr('y.time')} AS day, y.close AS yahoo, k.close AS krx
     FROM index_daily_yahoo y
     JOIN (
       SELECT symbol, time, close FROM index_daily_krx WHERE symbol = 'KOSPI'
       UNION ALL
       SELECT (ARRAY[${Object.values(STOCK_CODES).map(name => `'${name}'`).join(',')}])[array_position(ARRAY[${Object.keys(STOCK_CODES).map(code => `'${code}'`).join(',')}], code)] AS symbol, time, close
       FROM stock_rankings WHERE market = 'KOSPI' AND code = ANY($1::text[])
     ) k ON k.symbol = y.symbol AND k.time = y.time
     WHERE y.time >= now() - INTERVAL '14 days'
     ORDER BY day DESC`,
    [Object.keys(STOCK_CODES)]
  );
  const mismatched = cross.rows.filter(row => Math.abs(row.yahoo - row.krx) > CROSS_TOLERANCE_RATIO * row.krx).map(row => `${row.symbol}:${row.day}`);
  const jumps = await query(`SELECT DISTINCT symbol FROM index_daily_krx WHERE time >= now() - INTERVAL '14 days' AND abs(change_rate) > 30`);
  return [
    issues('krx_index', 'missing_days', missing, 'fail'),
    // 비교한 쌍이 없으면 대조가 돌지 않은 것이므로 warn
    cross.rows.length === 0
      ? { dataset: 'krx_index', check: 'cross_source', status: 'warn', observed: 0, expected: null, detail: ['no_overlap'] }
      : { ...issues('krx_index', 'cross_source', mismatched, 'fail'), expected: 0, detail: mismatched.length > 0 ? mismatched.slice(0, DETAIL_LIMIT) : [`compared:${cross.rows.length}`] },
    issues('krx_index', 'daily_jump', jumps.rows.map(row => row.symbol)),
  ];
}

async function krxStockChecks(query: QueryFn): Promise<DqResult[]> {
  const expected = await expectedTradeDays(query);
  const markets = ['KOSPI', 'KOSDAQ'];
  const sums = await query(
    `SELECT market, ${dayExpr('time')} AS day FROM market_breadth
     WHERE time >= now() - INTERVAL '30 days' AND advancers + decliners + unchanged <> stocks`
  );
  const ranks = await query(
    `SELECT market, day, kind FROM (
       ${['gain', 'loss', 'value', 'cap'].map(kind => `SELECT market, ${dayExpr('time')} AS day, '${kind}' AS kind, count(rank_${kind}) AS n, max(rank_${kind}) AS top
         FROM stock_rankings WHERE time >= now() - INTERVAL '14 days' GROUP BY market, day`).join(' UNION ALL ')}
     ) x WHERE n <> top OR top > 100`
  );
  return [
    issues('krx_stock', 'breadth_missing', evalMissingDays(expected, await daysByKey(query, 'market_breadth', 'market'), markets), 'fail'),
    issues('krx_stock', 'rankings_missing', evalMissingDays(expected, await daysByKey(query, 'stock_rankings', 'market'), markets), 'fail'),
    issues('krx_stock', 'breadth_sum', sums.rows.map(row => `${row.market}:${row.day}`), 'fail'),
    issues('krx_stock', 'rankings_contiguous', ranks.rows.map(row => `${row.market}:${row.day}:${row.kind}`), 'fail'),
  ];
}

async function dartChecks(query: QueryFn): Promise<DqResult[]> {
  // 소스가 알려 준 전체 건수 대비 수집기가 읽은 건수 (가장 최근 정상 조회, 추가 호출 없음)
  const { rows: [run] } = await query(
    `SELECT source_total, covered FROM ingestion_runs
     WHERE source = 'dart' AND endpoint = 'list.json' AND source_total IS NOT NULL AND started_at >= now() - INTERVAL '1 hour'
     ORDER BY started_at DESC LIMIT 1`
  );
  const missing = run ? Math.max(0, run.source_total - run.covered) : 0;
  const { rows: [fill] } = await query(
    `SELECT count(amount)::float8 / NULLIF(count(*), 0) AS ratio FROM disclosures
     WHERE rcept_date >= current_date - 90 AND is_correction = false
       AND event_group = ANY(ARRAY['dilution', 'shareholder_return', 'treasury_disposal'])`
  );
  const ratio = fill?.ratio ?? null;
  return [
    { dataset: 'dart', check: 'source_coverage', status: missing > 0 ? 'fail' : 'ok', observed: missing, expected: 0, detail: run ? [`source_total:${run.source_total}`] : ['no_recent_run'] },
    { dataset: 'dart', check: 'amount_fill', status: ratio !== null && ratio < 0.3 ? 'warn' : 'ok', observed: ratio ?? 0, expected: 0.3, detail: [] },
  ];
}

async function kofiaChecks(query: QueryFn): Promise<DqResult[]> {
  const metrics = Object.keys(MARKET_FLOW_METRICS);
  const incomplete = await query(
    `SELECT ${dayExpr('time')} AS day FROM market_flows WHERE time >= now() - INTERVAL '31 days' AND metric = ANY($1::text[])
     GROUP BY 1 HAVING count(DISTINCT metric) <> $2 ORDER BY day DESC`,
    [metrics, metrics.length]
  );
  const { rows: [latest] } = await query(`SELECT extract(epoch FROM now() - max(time))::float8 / 86400 AS days FROM market_flows`);
  const lagDays = latest?.days ?? null;
  return [
    issues('kofia', 'metric_complete', incomplete.rows.map(row => row.day), 'fail'),
    // 값은 영업일 기준 2 ~ 3일 늦게 공개된다(B-47). 주말·연휴를 포함해 7일을 넘으면 확인한다
    { dataset: 'kofia', check: 'publish_lag', status: lagDays === null || lagDays > 7 ? 'warn' : 'ok', observed: lagDays ?? 0, expected: 7, detail: [] },
  ];
}

// 보낸 수 ≤ 저장 수 (plan.md 6.2 H-4, T-235, BENCHMARK B-112)
// 성립하는 부등식이 있는 두 곳만 본다(sent는 바뀐 값만 세고 재시작하면 다시 보내므로 쓰지 않는다):
// - KRX 지수: 정상 실행의 유효 행 수(received − dropped = 맞춘 대상 지수 수, krx-collector.ts)는 이번이나 앞선 실행에서 모두 Kafka로 갔다
//   (lastSent는 전송 성공 뒤에만 기록). 그러므로 (엔드포인트, 날짜)마다 저장된 그 엔드포인트 지표 수 ≥ 유효 행 수의 최댓값이다
// - 시장 폭: krx_stock 실행이 ok면 그 시장·날짜의 요약 1행이 Kafka로 갔다(요약이 없으면 partial)
// 실행 기록이 데이터보다 먼저 저장될 수 있어 끝난 지 30분 지난 실행만, ingestion_runs 보관(30일) 안에서 본다.
// 처음 도입이라 warn으로 둔다(거짓 경고가 없음을 확인한 뒤 fail로 올릴지 정함)
export interface StoredVsSent { endpoint: string; day: string; expected: number; stored: number }
export const evalStoredVsSent = (rows: readonly StoredVsSent[]) =>
  rows.filter(row => row.stored < row.expected).map(row => `${row.endpoint}:${row.day}:${row.stored}/${row.expected}`);

const INDEX_ENDPOINTS = [...Object.entries(KRX_DAILY_INDICES), ...Object.entries(KRX_HISTORY_INDICES)]
  .map(([symbol, { endpoint }]) => [symbol, ENDPOINT_PATHS[endpoint]] as const);
// 대상 날짜도 360일 안으로 제한한다: 수집기 과거 채우기(370일)가 보관(1년) 경계의 날짜를 받으면 곧 지워져 거짓 경고가 나므로 (QA 점검 2026-12-03)
const SETTLED_RUNS = `status = 'ok' AND target_from = target_to AND target_from >= current_date - 360
  AND started_at >= now() - INTERVAL '30 days' AND finished_at < now() - INTERVAL '30 minutes'`;
const closeAt = (day: string) => `((${day} + TIME '15:30') AT TIME ZONE 'Asia/Seoul')`;

async function storedVsSent(query: QueryFn): Promise<DqResult> {
  const index = await query(
    `WITH runs AS (
       SELECT endpoint, target_from AS day, max(received - dropped_total) AS expected FROM ingestion_runs
       WHERE source = 'krx_index' AND ${SETTLED_RUNS} AND endpoint = ANY($2::text[]) GROUP BY 1, 2)
     -- 같은 지수가 이름만 달리 두 행으로 와도 저장은 (symbol, time) 1행이므로, 기대값을 그 엔드포인트의 대상 지표 수로 자른다 (QA 점검 2026-12-03)
     SELECT r.endpoint, to_char(r.day, 'YYYY-MM-DD') AS day, LEAST(r.expected, count(m.symbol))::int AS expected, count(k.symbol)::int AS stored
     FROM runs r JOIN unnest($1::text[], $2::text[]) AS m(symbol, endpoint) ON m.endpoint = r.endpoint
     LEFT JOIN index_daily_krx k ON k.symbol = m.symbol AND k.time = ${closeAt('r.day')}
     GROUP BY r.endpoint, r.day, r.expected`,
    [INDEX_ENDPOINTS.map(([symbol]) => symbol), INDEX_ENDPOINTS.map(([, path]) => path)]
  );
  const breadthEndpoints = Object.values(BREADTH_ENDPOINTS);
  const breadth = await query(
    `SELECT r.endpoint, to_char(r.day, 'YYYY-MM-DD') AS day, 1 AS expected, count(b.market)::int AS stored
     FROM (SELECT DISTINCT endpoint, target_from AS day FROM ingestion_runs WHERE source = 'krx_stock' AND ${SETTLED_RUNS} AND endpoint = ANY($2::text[])) r
     JOIN unnest($1::text[], $2::text[]) AS m(market, endpoint) ON m.endpoint = r.endpoint
     LEFT JOIN market_breadth b ON b.market = m.market AND b.time = ${closeAt('r.day')}
     GROUP BY 1, 2`,
    [breadthEndpoints.map(item => item.market), breadthEndpoints.map(item => item.path)]
  );
  const rows = [...index.rows, ...breadth.rows] as StoredVsSent[];
  const missing = evalStoredVsSent(rows);
  return missing.length > 0 ? issues('ingestion', 'stored_vs_sent', missing) : { ...issues('ingestion', 'stored_vs_sent', []), detail: [`compared:${rows.length}`] };
}

async function ingestionChecks(query: QueryFn): Promise<DqResult[]> {
  const latest = await query(`SELECT source, extract(epoch FROM now() - max(started_at))::float8 * 1000 AS age_ms FROM ingestion_runs WHERE status IN ('ok', 'empty') GROUP BY source`);
  const ages = new Map(latest.rows.map(row => [row.source as string, row.age_ms as number]));
  const stale = Object.keys(RUN_LIMITS).filter(source => (ages.get(source) ?? Infinity) > (RUN_LIMITS[source] ?? Infinity));
  const recent = await query(
    `SELECT source, count(*) FILTER (WHERE status = 'error')::float8 AS errors, count(*)::float8 AS runs,
            sum(dropped_total)::float8 AS dropped, sum(received)::float8 AS received
     FROM ingestion_runs WHERE started_at >= now() - INTERVAL '1 hour' GROUP BY source`
  );
  const failing = recent.rows.filter(row => row.errors / row.runs > 0.2).map(row => row.source);
  const dropping = recent.rows.filter(row => row.dropped > 0 && row.dropped / (row.received + row.dropped) > 0.05).map(row => row.source);
  return [
    issues('ingestion', 'run_recent', stale),
    issues('ingestion', 'run_errors', failing),
    issues('ingestion', 'drop_ratio', dropping),
    await storedVsSent(query),
  ];
}

async function dbChecks(query: QueryFn, nowMs: number, options: CheckOptions): Promise<DqResult[]> {
  // 보관 정책이 실제로 지우고 있는지 (표 이름·칼럼은 코드의 고정 표에서만 온다)
  const ages = await query(
    Object.entries(RETENTION_LIMITS)
      .map(([name, { column, retentionMs }]) => {
        // 청크 간격을 바꾼 표(T-253)는 남은 가장 긴 청크 길이도 읽는다
        const chunk = retentionMs === undefined
          ? 'NULL::float8'
          : `(SELECT (extract(epoch FROM max(c.range_end - c.range_start)) * 1000)::float8 FROM timescaledb_information.chunks c WHERE c.hypertable_name = '${name}')`;
        return `SELECT '${name}' AS name, (extract(epoch FROM now() - min(${column})) * 1000)::float8 AS age_ms, ${chunk} AS chunk_ms FROM ${name}`;
      })
      .join(' UNION ALL ')
  );
  const jobs = await query(
    `SELECT replace(j.proc_name, 'policy_', '') || ':' || COALESCE(ca.view_name::text, j.hypertable_name::text) AS job,
            s.last_run_status AS status,
            extract(epoch FROM now() - s.last_successful_finish)::float8 AS age_s,
            extract(epoch FROM j.schedule_interval)::float8 AS schedule_s
     FROM timescaledb_information.jobs j
     LEFT JOIN timescaledb_information.job_stats s ON s.job_id = j.job_id
     LEFT JOIN timescaledb_information.continuous_aggregates ca
       ON ca.materialization_hypertable_schema = j.hypertable_schema AND ca.materialization_hypertable_name = j.hypertable_name
     WHERE j.proc_name IN ('policy_retention', 'policy_refresh_continuous_aggregate')`
  );
  const unhealthy = jobs.rows.filter(row => row.status === 'Failed' || (row.age_s !== null && row.age_s > 3 * row.schedule_s)).map(row => row.job);
  const overdue = evalRetention(ages.rows);
  let retention = issues('db', 'retention_overdue', overdue);
  if (options.retentionGrace !== false && overdue.length > 0) {
    // 표(연속 집계는 보기 이름)별 보관 작업의 마지막 시작 시각 (T-184)
    const runs = await query(
      `SELECT COALESCE(ca.view_name::text, j.hypertable_name::text) AS name, (extract(epoch FROM max(s.last_run_started_at)) * 1000)::float8 AS ms
       FROM timescaledb_information.jobs j
       JOIN timescaledb_information.job_stats s ON s.job_id = j.job_id
       LEFT JOIN timescaledb_information.continuous_aggregates ca
         ON ca.materialization_hypertable_schema = j.hypertable_schema AND ca.materialization_hypertable_name = j.hypertable_name
       WHERE j.proc_name = 'policy_retention' GROUP BY 1`
    );
    const lastStart = new Map(runs.rows.filter(row => row.ms !== null).map(row => [row.name as string, row.ms as number]));
    const { warn, waiting } = evalRetentionWithGrace(overdue, lastStart, retentionFirstSeen, nowMs);
    retention = warn.length > 0
      ? issues('db', 'retention_overdue', warn)
      : { dataset: 'db', check: 'retention_overdue', status: 'ok', observed: 0, expected: 0, detail: waiting.map(name => `waiting_next_retention_run:${name}`) };
  } else if (options.retentionGrace !== false) {
    retentionFirstSeen.clear();
  }
  return [
    retention,
    issues('db', 'jobs', unhealthy),
  ];
}

// 모든 검사를 실행한다. 한 묶음이 실패해도 나머지는 계속한다.
export async function runChecks(query: QueryFn, nowMs = Date.now(), options: CheckOptions = {}): Promise<DqResult[]> {
  const groups: [string, () => Promise<DqResult[]>][] = [
    ['yahoo_quote', () => yahooQuoteChecks(query, nowMs)],
    ['yahoo_chart', () => yahooChartChecks(query, nowMs)],
    ['krx_index', () => krxChecks(query)],
    ['krx_stock', () => krxStockChecks(query)],
    ['dart', () => dartChecks(query)],
    ['kofia', () => kofiaChecks(query)],
    ['ingestion', () => ingestionChecks(query)],
    ['db', () => dbChecks(query, nowMs, options)],
  ];
  const results: DqResult[] = [];
  for (const [dataset, run] of groups) {
    try {
      results.push(...(await run()));
    } catch (error) {
      results.push({ dataset, check: 'check_failed', status: 'error', observed: 1, expected: 0, detail: [safeLogText(error instanceof Error ? error.message : 'unexpected_error', 120)] });
    }
  }
  return results;
}

export async function storeResults(query: QueryFn, results: DqResult[], nowMs = Date.now()) {
  if (results.length === 0) return;
  const values: unknown[] = [];
  const rows = results.map((result, index) => {
    const base = index * 7;
    values.push(nowMs, result.dataset, result.check, result.status, result.observed, result.expected, JSON.stringify(result.detail));
    return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}::jsonb)`;
  });
  await query(`INSERT INTO dq_results (checked_at, dataset, check_name, status, observed, expected, detail) VALUES ${rows.join(', ')}`, values);
}
