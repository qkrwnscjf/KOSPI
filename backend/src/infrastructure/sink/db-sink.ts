import { kafka, TOPICS, ensureTopics, sendToDlq, probeBroker } from '../kafka.js';
import { registerHealthCheck, trackConsumer, trackProducer } from '../health.js';
import { DAILY_TABLE_CHUNK_DAYS, dbErrorCode, dbMaintenancePool, dbPool, describeDbRole, waitForSchema, withDbClient } from '../db.js';
import type { PoolClient } from 'pg';
import { Counter, Gauge, Latency, metricsConfig, startMetricsLog, startMetricsServer } from '../metrics.js';
import { parseTick } from '../../shared/tick-validation.js';
import type { TickData } from '../../shared/types.js';
import { parseDisclosure, type Disclosure } from '../../shared/disclosures.js';
import { isKrxDailySymbol, isKrxHistorySymbol } from '../../shared/krx-indices.js';
import { parseMarketBreadth, type MarketBreadth } from '../../shared/breadth.js';
import { parseStockRankings, type StockRankings } from '../../shared/rankings.js';
import { parseMarketFlow, type MarketFlow } from '../../shared/market-flows.js';
import { parseYahooDaily, type YahooDailyMessage } from '../../shared/yahoo-daily.js';
import { parseYahooBar, type YahooBarMessage } from '../../shared/yahoo-bars.js';
import { YAHOO_DAILY_SOURCE } from '../../shared/symbols.js';
import { setWallClockTimeout } from '../wall-clock-timer.js';
import { safeLogText } from '../http-json.js';
import type { EachBatchPayload, KafkaMessage } from 'kafkajs';
import { parseIngestionRun, safeKind, type IngestionRun } from '../../shared/ingestion-runs.js';
import { runIsolated } from './batch-isolation.js';
import { runChecks, storeResults, type DqStatus } from './data-quality.js';
import { runDqInjection } from './data-quality-inject.js';
import { runBackfillOnce, runDailyHistoryBackfill, runIntradayFill, runOfficialCloseRefresh } from './backfill.js';
import { clampWindow, mergeWindows, planLateRefresh, POLICY_START_OFFSET_MS, SAFE_RAW_WINDOW_MS, type RefreshWindow } from './late-refresh.js';
import { runDlqReplay } from './dlq-replay.js';
import { chunkForParams } from './sql-chunks.js';
import { createTicksBatchHandler } from './ticks-batch.js';
import { createTopicBackoff, isKafkaClientError } from './topic-backoff.js';
import { registerShutdown } from '../shutdown.js';

// DB 적재 컨슈머 (docs/Task_ORDER.md T-12, D-18)
// worker 대신 Kafka의 market-ticks를 읽어 TimescaleDB에 저장한다. Kafka가 단일 출처가 된다.
// 저장에 성공한 뒤에만 오프셋을 커밋하므로, DB가 멈춰도 데이터를 잃지 않는다 (at-least-once).

const GROUP_ID = 'db-sink';
const CONSUMER_NAME = 'db-sink';

const consumer = kafka.consumer({ groupId: GROUP_ID });
const dlqProducer = kafka.producer();

// 측정 지표
const rowsInsertedTotal = new Counter('kospi_sink_rows_inserted_total', 'Rows inserted into TimescaleDB by the DB sink');
const invalidTotal = new Counter('kospi_sink_invalid_messages_total', 'Messages sent to the DLQ by the DB sink, by reason');
const insertDuration = new Latency('kospi_sink_insert_duration_seconds', 'Batch INSERT duration by result (commit / error)');
const batchesTotal = new Counter('kospi_sink_batches_total', 'Batch INSERTs committed (average batch size = rows_inserted_total / batches_total)');
const storeLatency = new Latency('kospi_sink_store_latency_seconds', 'Worker collection to DB commit (M-03 equivalent for the storage path)');
// 중복 차단 (docs/Task_ORDER.md T-15): 같은 (symbol, time)이 이미 있으면 DB가 건너뛴다
const duplicatesSkippedTotal = new Counter('kospi_sink_duplicates_skipped_total', 'Rows skipped by ON CONFLICT (symbol, time) DO NOTHING');
// DB 용량 (BENCHMARK B-07)
const dbSizeBytes = new Gauge('kospi_db_size_bytes', 'Size of the raw hypertable and each continuous aggregate in bytes');
const dbChunks = new Gauge('kospi_db_chunks', 'Number of chunks of the raw hypertable and each continuous aggregate (T-31)');
// 보관·갱신 작업 상태 (docs/Task_ORDER.md T-48). 원본이 3시간보다 오래 남는 원인을 확인하기 위함 (B-21 관찰)
const dbJobSchedule = new Gauge('kospi_db_job_schedule_seconds', 'Schedule interval of TimescaleDB retention / refresh jobs');
const dbJobLastSuccessAge = new Gauge('kospi_db_job_last_success_age_seconds', 'Seconds since the last successful run of each TimescaleDB job');
const dbJobFailures = new Gauge('kospi_db_job_failures', 'Total failures of each TimescaleDB job');
const dbRawOldestAge = new Gauge('kospi_db_raw_oldest_age_seconds', 'Age of the oldest row in market_ticks (raw retention target: 3h, D-02)');
const DB_SIZE_INTERVAL_MS = 5 * 60 * 1000;
const DAILY_HISTORY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLOSE_REFRESH_CHECK_MS = 30 * 60 * 1000;
// 11단계·12단계·T-67에서 추가한 테이블 (용량·청크·행 수 기록). 이름은 고정 목록이고 매개변수로만 SQL에 넘긴다.
const EXTRA_TABLES = ['index_daily_krx', 'index_daily_yahoo', 'disclosures', 'market_breadth', 'stock_rankings', 'market_flows', 'market_bars_fill', 'ingestion_runs', 'dq_results'];
const dbRows = new Gauge('kospi_db_rows', 'Row count of the smaller tables added after the raw ticks (index_daily, disclosures, market_breadth, ...)');

// 시세 저장 SQL·처리 순서는 ticks-batch.ts에 있다(통합 시험이 같은 함수를 쓰도록 분리, T-230). 중복은 유니크 키로 건너뛴다(T-15)

// 늦은 데이터 보정 (T-128): 정책 범위(최근 2시간) 밖에 새로 저장된 원본이 있으면 그 구간의 5분 봉만 다시 계산한다.
// 묶음마다 바로 부르지 않고 30초 동안 구간을 합쳐서 한 번 부른다(밀린 메시지를 따라잡는 동안 수백 번 부르지 않게).
const lateRowsTotal = new Counter('kospi_sink_late_rows_total', 'Raw ticks stored outside the 5m refresh window, by recoverable (yes = re-aggregated, no = older than the safe raw window)');
const lateRefreshTotal = new Counter('kospi_sink_late_refresh_total', 'Manual 5m aggregate refreshes for late raw ticks, by result');
const LATE_REFRESH_DELAY_MS = 30_000;
let pendingLateWindow: RefreshWindow | null = null;
let lateRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let lastUnrecoverableWarnAt = 0;

function scheduleLateRefresh(insertedTimes: number[]) {
  if (insertedTimes.length === 0) return;
  const nowMs = Date.now();
  // 행이 수만 개일 수 있어 펼치기(...) 대신 하나씩 비교한다 (T-185)
  const oldestInsertedMs = insertedTimes.reduce((min, ms) => (ms < min ? ms : min), Infinity);
  const { window, unrecoverable } = planLateRefresh(oldestInsertedMs, nowMs);
  if (!window && !unrecoverable) return;
  const safeStart = nowMs - SAFE_RAW_WINDOW_MS;
  const policyStart = nowMs - POLICY_START_OFFSET_MS;
  const tooOld = insertedTimes.filter(ms => ms < safeStart).length;
  const late = insertedTimes.filter(ms => ms < policyStart).length;
  if (late - tooOld > 0) lateRowsTotal.inc({ recoverable: 'yes' }, late - tooOld);
  if (tooOld > 0) lateRowsTotal.inc({ recoverable: 'no' }, tooOld);
  // 장이 닫힌 시간에 worker가 다시 시작하면 지표마다 마지막 tick(몇 시간 전)을 다시 보내서 여기에 걸린다(B-22, 무해). 경고는 10분에 한 번만
  if (unrecoverable && Date.now() - lastUnrecoverableWarnAt > 10 * 60_000) {
    lastUnrecoverableWarnAt = Date.now();
    console.warn(`DB sink stored raw ticks older than the safe re-aggregation window (oldest ${new Date(oldestInsertedMs).toISOString()}); those 5m buckets cannot be rebuilt (daily gap fill covers the 1d view)`);
  }
  if (!window) return;
  pendingLateWindow = mergeWindows(pendingLateWindow, window);
  if (lateRefreshTimer) return;
  lateRefreshTimer = setTimeout(() => {
    lateRefreshTimer = undefined;
    const planned = pendingLateWindow;
    pendingLateWindow = null;
    void runLateRefresh(planned);
  }, LATE_REFRESH_DELAY_MS);
}

async function runLateRefresh(planned: RefreshWindow | null) {
  const window = planned ? clampWindow(planned, Date.now()) : null;
  if (!window) {
    lateRefreshTotal.inc({ result: 'skipped_unsafe' });
    return;
  }
  const startedAt = Date.now();
  try {
    // 집계 이름은 고정값, 시각은 코드가 만든 ISO 문자열이다(외부 입력 없음). 연속 집계 갱신은 트랜잭션 밖에서만 된다.
    // 집계 재계산은 소유자 권한이라 관리 연결로 한다(T-252). 범위는 위 clampWindow가 원본이 남은 구간으로 자른다
    await dbMaintenancePool.query(`CALL refresh_continuous_aggregate('market_5m', '${new Date(window.start).toISOString()}'::timestamptz, '${new Date(window.end).toISOString()}'::timestamptz)`);
    lateRefreshTotal.inc({ result: 'ok' });
    console.log(`DB sink re-aggregated market_5m for late ticks ${new Date(window.start).toISOString()} ~ ${new Date(window.end).toISOString()} in ${Date.now() - startedAt}ms`);
  } catch (error) {
    lateRefreshTotal.inc({ result: 'error' });
    console.error(`DB sink late re-aggregation failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// KRX 일별 지수 저장 (docs/Task_ORDER.md T-67). 같은 (symbol, time)이면 최신 값으로 덮어쓴다(정정 반영).
const indexDailyRowsUpserted = new Counter('kospi_sink_index_daily_rows_upserted_total', 'KRX daily index rows inserted or updated');

async function upsertIndexDaily(ticks: TickData[]) {
  let upserted = 0;
  for (const chunk of chunkForParams(ticks, 5)) upserted += await upsertIndexDailyRows(chunk);
  return upserted;
}

async function upsertIndexDailyRows(ticks: TickData[]) {
  const values: unknown[] = [];
  const rows = ticks.map((tick, index) => {
    const base = index * 5;
    values.push(tick.timestamp, tick.symbol, tick.price, tick.changeRate, tick.changePrice ?? null);
    return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
  });
  // API별 표 (T-122, D-87): KRX 값은 index_daily_krx에만 쓴다. 읽는 쪽은 뷰 index_daily를 쓴다
  const result = await dbPool.query(
    `INSERT INTO index_daily_krx (time, symbol, close, change_rate, change_price) VALUES ${rows.join(', ')}
     ON CONFLICT (symbol, time) DO UPDATE SET
       close = EXCLUDED.close, change_rate = EXCLUDED.change_rate, change_price = EXCLUDED.change_price, ingested_at = now()`,
    values
  );
  return result.rowCount ?? 0;
}

// DART 공시 저장 (12단계 T-76). 같은 접수번호면 내용을 갱신하되, 금액은 새 값이 없으면 기존 값을 유지하고
// 처음 본 시각(first_seen_at)은 바꾸지 않는다.
const disclosureRowsUpserted = new Counter('kospi_sink_disclosure_rows_upserted_total', 'DART disclosure rows inserted or updated');

async function upsertDisclosures(items: Disclosure[]) {
  const values: unknown[] = [];
  const rows = items.map((item, index) => {
    const base = index * 11;
    values.push(item.rceptDate, item.rceptNo, item.corpCode, item.stockCode, item.corpName, item.reportName,
      item.group, item.kind, item.isCorrection, item.amount, item.market);
    return `($${base + 1}::date, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`;
  });
  const result = await dbPool.query(
    `INSERT INTO disclosures (rcept_date, rcept_no, corp_code, stock_code, corp_name, report_name, event_group, event_kind, is_correction, amount, market)
     VALUES ${rows.join(', ')}
     ON CONFLICT (rcept_no, rcept_date) DO UPDATE SET
       corp_name = EXCLUDED.corp_name, report_name = EXCLUDED.report_name,
       event_group = EXCLUDED.event_group, event_kind = EXCLUDED.event_kind, is_correction = EXCLUDED.is_correction,
       amount = COALESCE(EXCLUDED.amount, disclosures.amount)`,
    values
  );
  return result.rowCount ?? 0;
}

// 한 묶음 안에 같은 키가 두 번 있으면 ON CONFLICT DO UPDATE가 실패하므로 마지막 값만 남긴다
const lastByKey = <T>(items: T[], keyOf: (item: T) => string) => [...new Map(items.map(item => [keyOf(item), item])).values()];

// KRX 일별 지수·DART 공시 묶음 처리. 시세 묶음 처리와 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleDailyBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const isIndex = batch.topic === TOPICS.indexDaily;
  const ticks: TickData[] = [];
  const disclosures: Disclosure[] = [];
  for (const message of batch.messages) {
    let reason: string | undefined;
    if (isIndex) {
      const parsed = parseTick(message.value);
      if (!parsed.ok) reason = parsed.reason;
      // KRX 일별 지수와, Yahoo 지표의 과거 일봉을 KRX에서 받은 것(T-104 보완, 코스피 200)만 받는다
      else if (!isKrxDailySymbol(parsed.tick.symbol) && !isKrxHistorySymbol(parsed.tick.symbol)) reason = 'not_daily_symbol';
      else ticks.push(parsed.tick);
    } else {
      const parsed = parseDisclosure(message.value);
      if (!parsed.ok) reason = parsed.reason;
      else disclosures.push(parsed.disclosure);
    }
    if (reason) {
      invalidTotal.inc({ reason: `${isIndex ? 'index' : 'disclosure'}_${reason}` });
      console.warn(`DB sink skipped invalid message at ${batch.topic}[${batch.partition}]@${message.offset}: ${reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason });
    }
  }
  // 예외는 그대로 던져서 오프셋을 확정하지 않는다 (handleBatchIsolated가 이 토픽만 잠시 멈췄다가 같은 위치부터 다시 받음, T-234)
  if (ticks.length > 0) indexDailyRowsUpserted.inc({}, await upsertIndexDaily(lastByKey(ticks, tick => `${tick.symbol}|${tick.timestamp}`)));
  for (let index = 0; index < disclosures.length; index += 500) {
    const chunk = lastByKey(disclosures.slice(index, index + 500), item => item.rceptNo);
    disclosureRowsUpserted.inc({}, await upsertDisclosures(chunk));
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// 시장 폭·거래대금 저장 (docs/Task_ORDER.md T-106). 같은 (market, time)이면 최신 값으로 덮어쓴다(정정 반영).
const breadthRowsUpserted = new Counter('kospi_sink_breadth_rows_upserted_total', 'Market breadth rows inserted or updated');

async function upsertBreadth(items: MarketBreadth[]) {
  let upserted = 0;
  for (const chunk of chunkForParams(items, 7)) upserted += await upsertBreadthRows(chunk);
  return upserted;
}

async function upsertBreadthRows(items: MarketBreadth[]) {
  const values: unknown[] = [];
  const rows = items.map((item, index) => {
    const base = index * 7;
    values.push(item.time, item.market, item.advancers, item.decliners, item.unchanged, item.stocks, item.tradingValue);
    return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, 'krx')`;
  });
  const result = await dbPool.query(
    `INSERT INTO market_breadth (time, market, advancers, decliners, unchanged, stocks, trading_value, source) VALUES ${rows.join(', ')}
     ON CONFLICT (market, time) DO UPDATE SET
       advancers = EXCLUDED.advancers, decliners = EXCLUDED.decliners, unchanged = EXCLUDED.unchanged,
       stocks = EXCLUDED.stocks, trading_value = EXCLUDED.trading_value`,
    values
  );
  return result.rowCount ?? 0;
}

// 시장 폭 묶음 처리. 다른 토픽과 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleBreadthBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: MarketBreadth[] = [];
  for (const message of batch.messages) {
    const parsed = parseMarketBreadth(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `breadth_${parsed.reason}` });
      console.warn(`DB sink skipped invalid breadth message at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.breadth);
  }
  // 예외는 그대로 던져서 오프셋을 확정하지 않는다 (kafkajs가 다시 시도)
  if (valid.length > 0) breadthRowsUpserted.inc({}, await upsertBreadth(lastByKey(valid, item => `${item.market}|${item.time}`)));
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// 종목 순위 저장 (T-113). 시장·날짜 단위로 통째로 바꾼다(다시 받은 날 순위에서 빠진 종목이 남지 않게).
// 지우기와 넣기를 한 트랜잭션으로 해서, 실패하면 이전 순위가 그대로 남는다.
const rankingRowsReplaced = new Counter('kospi_sink_ranking_rows_replaced_total', 'Stock ranking rows written (each market-day is replaced as a whole)');

// 빌린 연결이 끊기면 그 연결은 풀로 돌려보내지 않고 버린다 (withDbClient, QA-01 / P1-1, T-209)
async function replaceRankings(item: StockRankings) {
  return withDbClient(dbPool, client => replaceRankingsWith(client, item));
}

async function replaceRankingsWith(client: PoolClient, item: StockRankings) {
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM stock_rankings WHERE market = $1 AND time = to_timestamp($2 / 1000.0)`, [item.market, item.time]);
    const values: unknown[] = [item.time, item.market];
    const rows = item.entries.map((entry, index) => {
      const base = 2 + index * 10;
      values.push(entry.code, entry.name, entry.close, entry.changeRate, entry.tradingValue, entry.marketCap,
        entry.ranks.gain ?? null, entry.ranks.loss ?? null, entry.ranks.value ?? null, entry.ranks.cap ?? null);
      return `(to_timestamp($1 / 1000.0), $2, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, 'krx')`;
    });
    const result = await client.query(
      `INSERT INTO stock_rankings (time, market, code, name, close, change_rate, trading_value, market_cap, rank_gain, rank_loss, rank_value, rank_cap, source)
       VALUES ${rows.join(', ')}`,
      values
    );
    await client.query('COMMIT');
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

// 종목 순위 묶음 처리. 다른 토픽과 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleRankingsBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: StockRankings[] = [];
  for (const message of batch.messages) {
    const parsed = parseStockRankings(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `rankings_${parsed.reason}` });
      console.warn(`DB sink skipped invalid rankings message at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.rankings);
  }
  // 같은 시장·날짜가 묶음에 두 번 있으면 마지막 것만. 예외는 그대로 던져서 오프셋을 확정하지 않는다
  for (const item of lastByKey(valid, entry => `${entry.market}|${entry.time}`)) {
    rankingRowsReplaced.inc({}, await replaceRankings(item));
    await heartbeat();
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// 증시 자금 흐름 일별 통계 저장 (11단계 B′ T-97). 값마다 한 행(지표 '<데이터셋>.<필드>'), 같은 (metric, time)이면 최신 값으로 덮어쓴다.
const marketFlowRowsUpserted = new Counter('kospi_sink_market_flow_rows_upserted_total', 'Market fund statistic rows (one per metric per day) inserted or updated');

async function upsertMarketFlows(flows: MarketFlow[]) {
  const rows = lastByKey(
    flows.flatMap(flow => Object.entries(flow.values).map(([field, value]) => ({ time: flow.time, metric: `${flow.dataset}.${field}`, value }))),
    row => `${row.metric}|${row.time}`
  );
  let upserted = 0;
  for (const chunk of chunkForParams(rows, 3)) {
    const values: unknown[] = [];
    const placeholders = chunk.map((row, index) => {
      const base = index * 3;
      values.push(row.time, row.metric, row.value);
      return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, 'kofia')`;
    });
    const result = await dbPool.query(
      `INSERT INTO market_flows (time, metric, value, source) VALUES ${placeholders.join(', ')}
       ON CONFLICT (metric, time) DO UPDATE SET value = EXCLUDED.value`,
      values
    );
    upserted += result.rowCount ?? 0;
  }
  return upserted;
}

// 다른 토픽과 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleMarketFlowsBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: MarketFlow[] = [];
  for (const message of batch.messages) {
    const parsed = parseMarketFlow(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `market_flow_${parsed.reason}` });
      console.warn(`DB sink skipped invalid market flow message at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.flow);
  }
  // 예외는 그대로 던져서 오프셋을 확정하지 않는다 (kafkajs가 다시 시도)
  if (valid.length > 0) {
    const upserted = await upsertMarketFlows(valid);
    marketFlowRowsUpserted.inc({}, upserted);
    console.log(`DB sink stored market flows: ${valid.length} dataset-days, ${upserted} metric rows`);
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// Yahoo 일봉 저장 (T-143). 빈 날 채우기는 없는 날짜만 넣고, 공식 종가 보정은 Yahoo 행만 새 값으로 바꾼다(KRX 행은 그대로, T-136).
const yahooDailyReceived = new Counter('kospi_sink_yahoo_daily_received_total', 'Valid Yahoo daily messages received from Kafka');
const yahooDailyWritten = new Counter('kospi_sink_yahoo_daily_rows_written_total', 'Yahoo daily rows inserted or updated in index_daily');

async function writeYahooDaily(rows: YahooDailyMessage[], overwrite: boolean) {
  let written = 0;
  for (const chunk of chunkForParams(rows, 5)) written += await writeYahooDailyRows(chunk, overwrite);
  return written;
}

async function writeYahooDailyRows(rows: YahooDailyMessage[], overwrite: boolean) {
  if (rows.length === 0) return 0;
  const values: unknown[] = [];
  const placeholders = rows.map((row, index) => {
    const base = index * 5;
    values.push(row.time, row.symbol, row.close, row.changeRate, row.changePrice);
    return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
  });
  // API별 표 (T-122, D-87): Yahoo 값은 index_daily_yahoo에만 쓴다. KRX 값과 섞이지 않고, 같은 날짜가 양쪽에 있으면 뷰가 KRX 값을 고른다
  const conflict = overwrite
    ? `DO UPDATE SET close = EXCLUDED.close, change_rate = EXCLUDED.change_rate, change_price = EXCLUDED.change_price, ingested_at = now()`
    : 'DO NOTHING';
  const result = await dbPool.query(
    `INSERT INTO index_daily_yahoo (time, symbol, close, change_rate, change_price) VALUES ${placeholders.join(', ')}
     ON CONFLICT (symbol, time) ${conflict}`,
    values
  );
  return result.rowCount ?? 0;
}

// 다른 토픽과 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleYahooDailyBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: YahooDailyMessage[] = [];
  for (const message of batch.messages) {
    const parsed = parseYahooDaily(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `yahoo_daily_${parsed.reason}` });
      console.warn(`DB sink skipped invalid Yahoo daily message at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.row);
  }
  // 없는 날짜 넣기를 먼저, 바꾸기를 나중에 한다. 같은 묶음에 둘 다 있으면 공식 종가가 남는다. 예외는 그대로 던져서 오프셋을 확정하지 않는다
  if (valid.length > 0) {
    const keyOf = (row: YahooDailyMessage) => `${row.symbol}|${row.time}`;
    const written = await writeYahooDaily(lastByKey(valid.filter(row => !row.overwrite), keyOf), false)
      + await writeYahooDaily(lastByKey(valid.filter(row => row.overwrite), keyOf), true);
    yahooDailyReceived.inc({}, valid.length);
    yahooDailyWritten.inc({}, written);
    console.log(`DB sink stored Yahoo daily rows: ${valid.length} received, ${written} written`);
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// Yahoo 장중 봉 저장 (T-151). 집계가 없는 구간을 채우는 값이다. 이미 있는 시각은 건너뛴다(같은 봉을 다시 받아도 값이 바뀌지 않음).
const yahooBarsReceived = new Counter('kospi_sink_yahoo_bars_received_total', 'Valid Yahoo intraday bar messages received from Kafka');
const yahooBarsWritten = new Counter('kospi_sink_yahoo_bars_rows_written_total', 'Yahoo intraday bar rows inserted into market_bars_fill');

async function writeYahooBars(rows: YahooBarMessage[]) {
  const values: unknown[] = [];
  const placeholders = rows.map((row, index) => {
    const base = index * 5;
    values.push(row.time, row.symbol, row.resolution, row.close, YAHOO_DAILY_SOURCE);
    return `(to_timestamp($${base + 1} / 1000.0), $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
  });
  const result = await dbPool.query(
    `INSERT INTO market_bars_fill (time, symbol, resolution, close, source) VALUES ${placeholders.join(', ')}
     ON CONFLICT (symbol, resolution, time) DO NOTHING`,
    values
  );
  return result.rowCount ?? 0;
}

// 다른 토픽과 같은 규칙: 잘못된 메시지는 DLQ, 저장에 성공한 뒤에만 오프셋 확정.
async function handleYahooBarsBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: YahooBarMessage[] = [];
  for (const message of batch.messages) {
    const parsed = parseYahooBar(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `yahoo_bar_${parsed.reason}` });
      console.warn(`DB sink skipped invalid Yahoo bar message at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.row);
  }
  // 예외는 그대로 던져서 오프셋을 확정하지 않는다
  if (valid.length > 0) {
    let written = 0;
    for (let index = 0; index < valid.length; index += 500) {
      written += await writeYahooBars(valid.slice(index, index + 500));
      await heartbeat();
    }
    yahooBarsReceived.inc({}, valid.length);
    yahooBarsWritten.inc({}, written);
    console.log(`DB sink stored Yahoo intraday bars: ${valid.length} received, ${written} written`);
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// 적재 실행 기록 저장 (T-118). 같은 실행 ID를 다시 받으면 건너뛴다(at-least-once).
const ingestionRunsWritten = new Counter('kospi_sink_ingestion_runs_written_total', 'Ingestion run rows written, by source');

async function writeIngestionRuns(runs: IngestionRun[]) {
  const values: unknown[] = [];
  const placeholders = runs.map((run, index) => {
    const base = index * 15;
    const droppedTotal = Object.values(run.dropped).reduce((sum, count) => sum + count, 0);
    values.push(run.startedAt, run.finishedAt, run.runId, run.source, run.endpoint, run.targetFrom, run.targetTo, run.received, run.sent, droppedTotal, JSON.stringify(run.dropped), run.status, run.errorKind, run.sourceTotal, run.covered);
    return `(to_timestamp($${base + 1} / 1000.0), to_timestamp($${base + 2} / 1000.0), $${base + 3}::uuid, $${base + 4}, $${base + 5}, $${base + 6}::date, $${base + 7}::date, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}::jsonb, $${base + 12}, $${base + 13}, $${base + 14}, $${base + 15})`;
  });
  const result = await dbPool.query(
    `INSERT INTO ingestion_runs (started_at, finished_at, run_id, source, endpoint, target_from, target_to, received, sent, dropped_total, dropped, status, error_kind, source_total, covered)
     VALUES ${placeholders.join(', ')} ON CONFLICT (run_id, started_at) DO NOTHING`,
    values
  );
  return result.rowCount ?? 0;
}

async function handleIngestionRunsBatch({ batch, resolveOffset, heartbeat }: EachBatchPayload) {
  const valid: IngestionRun[] = [];
  for (const message of batch.messages) {
    const parsed = parseIngestionRun(message.value);
    if (!parsed.ok) {
      invalidTotal.inc({ reason: `ingestion_run_${parsed.reason}` });
      console.warn(`DB sink skipped invalid ingestion run at ${batch.topic}[${batch.partition}]@${message.offset}: ${parsed.reason}`);
      await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason: parsed.reason });
      continue;
    }
    valid.push(parsed.run);
  }
  for (let index = 0; index < valid.length; index += 500) {
    const chunk = valid.slice(index, index + 500);
    await writeIngestionRuns(chunk);
    for (const run of chunk) ingestionRunsWritten.inc({ source: run.source });
    await heartbeat();
  }
  const lastMessage = batch.messages[batch.messages.length - 1];
  if (lastMessage) resolveOffset(lastMessage.offset);
  await heartbeat();
}

// 시세 묶음 처리 (T-12, T-15). 처리 순서는 ticks-batch.ts(통합 시험과 같은 함수, T-230). 지표·로그·DLQ·늦은 보정은 여기서 넘긴다
const handleTicksBatch = createTicksBatchHandler({
  query: (text, values) => dbPool.query<{ ms: number }>(text, values),
  onInvalid: async (message, reason, { topic, partition }) => {
    invalidTotal.inc({ reason });
    console.warn(`DB sink skipped invalid message at ${topic}[${partition}]@${message.offset}: ${reason}`);
    await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic, partition, message, reason });
  },
  onInsertError: (rows, error, startedAt) => {
    insertDuration.observe({ result: 'error' }, Date.now() - startedAt);
    // 오류 문장에 값이 들어갈 수 있어 원문 대신 오류 코드만 남긴다 (T-210)
    console.error(`DB sink insert failed (${rows} rows, ${dbErrorCode(error)})`);
  },
  onStored: ({ valid, inserted, times, startedAt, committedAt }) => {
    scheduleLateRefresh(times);
    insertDuration.observe({ result: 'commit' }, committedAt - startedAt);
    batchesTotal.inc();
    rowsInsertedTotal.inc({}, inserted);
    if (inserted < valid.length) duplicatesSkippedTotal.inc({}, valid.length - inserted);
    for (const tick of valid) {
      if (tick.collectedAt !== undefined) storeLatency.observe({}, committedAt - tick.collectedAt);
    }
  },
});

// 토픽별 묶음 처리 함수
const BATCH_HANDLERS: Record<string, (payload: EachBatchPayload) => Promise<void>> = {
  [TOPICS.ticks]: handleTicksBatch,
  [TOPICS.indexDaily]: handleDailyBatch,
  [TOPICS.disclosures]: handleDailyBatch,
  [TOPICS.breadth]: handleBreadthBatch,
  [TOPICS.rankings]: handleRankingsBatch,
  [TOPICS.marketFlows]: handleMarketFlowsBatch,
  [TOPICS.yahooDaily]: handleYahooDailyBatch,
  [TOPICS.yahooBars]: handleYahooBarsBatch,
  [TOPICS.ingestionRuns]: handleIngestionRunsBatch,
};

// DB가 거부한 메시지 (T-154): 묶음을 멈추지 않고 그 메시지만 DLQ로 보낸다
const dbRejectedTotal = new Counter('kospi_sink_db_rejected_total', 'Messages rejected by the DB after passing validation and sent to the DLQ, by topic and SQLSTATE');

async function sendRejectedToDlq(payload: EachBatchPayload, message: KafkaMessage, code: string) {
  const { batch } = payload;
  const reason = `db_rejected_${safeKind(code.toLowerCase())}`;
  dbRejectedTotal.inc({ topic: batch.topic, code: safeKind(code.toLowerCase()) });
  invalidTotal.inc({ reason });
  console.warn(`DB sink rejected by the database at ${batch.topic}[${batch.partition}]@${message.offset}: ${reason}`);
  await sendToDlq(dlqProducer, { consumer: CONSUMER_NAME, topic: batch.topic, partition: batch.partition, message, reason });
}

// 토픽별 장애 격리 (H-3, T-234): 저장에 실패한 토픽만 잠시 멈추고 다른 토픽은 계속 저장한다
const topicBackoff = createTopicBackoff();
const topicPausedTotal = new Counter('kospi_sink_topic_paused_total', 'Times a topic was paused after a failed batch (other topics keep storing), by topic');

async function handleBatchIsolated(payload: EachBatchPayload) {
  const { topic } = payload.batch;
  const handler = BATCH_HANDLERS[topic];
  if (!handler) return;
  try {
    // 값 오류는 그 메시지만 DLQ로 보내고, 결정적 오류는 3번 실패 뒤 한 건씩 저장해 본다 (T-154, T-210)
    await runIsolated(payload, handler, (message, code) => sendRejectedToDlq(payload, message, code));
    topicBackoff.succeeded(topic);
  } catch (error) {
    if (isKafkaClientError(error)) throw error;
    // 오프셋은 확정하지 않았으므로 다시 열리면 같은 위치부터 다시 받는다. 로그에는 오류 코드만 남긴다(값이 들어갈 수 있음)
    const { count, delayMs } = topicBackoff.failed(topic);
    topicPausedTotal.inc({ topic });
    console.warn(`DB sink paused ${topic} for ${Math.round(delayMs / 1000)}s after ${count} consecutive failed batch(es) (${dbErrorCode(error)}); other topics keep storing`);
    const resume = payload.pause();
    setTimeout(resume, delayMs).unref();
  }
}

// 품질 검사 (T-119): 15분마다 읽기 전용으로 확인해 dq_results와 지표에 남긴다. 실패해도 적재에는 영향이 없다
const DQ_INTERVAL_MS = Number.parseInt(process.env.DQ_INTERVAL_MS ?? '', 10) || 15 * 60_000;
const DQ_FIRST_DELAY_MS = Number.parseInt(process.env.DQ_FIRST_DELAY_MS ?? '', 10) || 10 * 60_000;
const DQ_STATUS_CODE: Record<DqStatus, number> = { ok: 0, warn: 1, fail: 2, error: 3 };
const dqStatus = new Gauge('kospi_dq_status', 'Latest data quality check status by dataset and check (0 ok, 1 warn, 2 fail, 3 error)');
const DQ_INFO_CHECKS = new Set(['coverage_5m', 'stored_vs_sent']);
const dqObserved = new Gauge('kospi_dq_observed', 'Latest data quality check observed value by dataset and check');

// 품질 검사는 작업 상태(소유자에게만 보임)도 읽어 관리 연결로 한다(T-252). 문장은 읽기와 dq_results 기록뿐
async function runDataQuality() {
  const startedAt = Date.now();
  try {
    const results = await runChecks((sql, params) => dbMaintenancePool.query(sql, params as unknown[]));
    await storeResults((sql, params) => dbMaintenancePool.query(sql, params as unknown[]), results);
    for (const result of results) {
      const labels = { dataset: result.dataset, check: result.check };
      dqStatus.set(labels, DQ_STATUS_CODE[result.status]);
      dqObserved.set(labels, result.observed);
    }
    const count = (status: DqStatus) => results.filter(result => result.status === status).length;
    const items = results.filter(result => result.status !== 'ok').map(result => ({ dataset: result.dataset, check: result.check, status: result.status, observed: result.observed, detail: result.detail }));
    // 지표 전용 검사의 값은 상태가 ok여도 남긴다(H-4 대조 건수, H-6 커버리지 %, T-235 · T-237). 공개 지표 이름·숫자만
    const info = Object.fromEntries(results.filter(result => DQ_INFO_CHECKS.has(result.check)).map(result => [result.check, { observed: result.observed, detail: result.detail.slice(0, 3) }]));
    console.log(`[dq] ${JSON.stringify({ checks: results.length, ok: count('ok'), warn: count('warn'), fail: count('fail'), error: count('error'), ms: Date.now() - startedAt, items, info })}`);
  } catch (error) {
    console.error(`[dq] failed: ${error instanceof Error ? error.message : 'unexpected_error'}`);
  }
}

// 데이터 신선도 (15단계 T-112): 데이터셋마다 가장 최근 값이 얼마나 오래됐는지(초). 앱 설정 화면의 파이프라인 상태와 Grafana에 쓴다.
// 테이블 이름은 고정 목록이다. 비어 있는 데이터셋은 기록하지 않는다(값이 생긴 뒤부터 나타남).
const dataLatestAge = new Gauge('kospi_db_latest_data_age_seconds', 'Seconds since the newest row of each dataset (market_ticks, index_daily, market_breadth, disclosures, stock_rankings, market_flows)');

async function recordFreshness() {
  const { rows } = await dbMaintenancePool.query<{ dataset: string; age_s: number | null }>(`
    SELECT 'market_ticks' AS dataset, extract(epoch FROM now() - max(time))::float8 AS age_s FROM market_ticks
    UNION ALL SELECT 'index_daily', extract(epoch FROM now() - max(time))::float8 FROM index_daily
    UNION ALL SELECT 'market_breadth', extract(epoch FROM now() - max(time))::float8 FROM market_breadth
    UNION ALL SELECT 'disclosures', extract(epoch FROM now() - max(first_seen_at))::float8 FROM disclosures
    UNION ALL SELECT 'stock_rankings', extract(epoch FROM now() - max(time))::float8 FROM stock_rankings
    UNION ALL SELECT 'market_flows', extract(epoch FROM now() - max(time))::float8 FROM market_flows
  `);
  for (const row of rows) {
    if (row.age_s !== null) dataLatestAge.set({ dataset: row.dataset }, Math.max(0, Math.round(row.age_s)));
  }
}

// DB 클라이언트 연결 수 (T-252, B-116 리소스 비교): 이 DB에 붙은 앱 연결(백그라운드 작업 제외). 사용자·주소는 읽지 않는다
const dbClientConnections = new Gauge('kospi_db_client_connections', 'Client backend connections to this database (all services, T-252)');

// 원본과 집계의 용량, 청크 수, 보관·갱신 작업 상태를 기록한다 (B-07, T-31, T-48). 조회 실패는 수집에 영향을 주지 않도록 로그만 남긴다.
// 작업 상태·크기는 소유자 권한이 필요한 정보라 관리 연결로 읽는다 (T-252)
async function recordDbSize() {
  const dbPool = dbMaintenancePool;
  try {
    const connections = await dbPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend'`
    );
    dbClientConnections.set({}, connections.rows[0]?.n ?? 0);
    const { rows } = await dbPool.query<{ relation: string; bytes: string }>(`
      SELECT 'market_ticks' AS relation, hypertable_size('market_ticks')::text AS bytes
      UNION ALL
      SELECT name AS relation, hypertable_size(name::regclass)::text AS bytes
      FROM unnest($1::text[]) AS name
      UNION ALL
      SELECT view_name::text AS relation,
             hypertable_size(format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name)::regclass)::text AS bytes
      FROM timescaledb_information.continuous_aggregates
    `, [EXTRA_TABLES]);
    for (const row of rows) {
      dbSizeBytes.set({ relation: row.relation }, Number(row.bytes));
    }

    const chunks = await dbPool.query<{ relation: string; chunks: string }>(`
      SELECT name AS relation, count(c.chunk_name)::text AS chunks
      FROM unnest($1::text[]) AS name
      LEFT JOIN timescaledb_information.chunks c ON c.hypertable_name = name
      GROUP BY name
      UNION ALL
      SELECT ca.view_name::text AS relation, count(c.chunk_name)::text AS chunks
      FROM timescaledb_information.continuous_aggregates ca
      LEFT JOIN timescaledb_information.chunks c
        ON c.hypertable_schema = ca.materialization_hypertable_schema
       AND c.hypertable_name = ca.materialization_hypertable_name
      GROUP BY ca.view_name
    `, [['market_ticks', ...EXTRA_TABLES]]);
    for (const row of chunks.rows) {
      dbChunks.set({ relation: row.relation }, Number(row.chunks));
    }

    // 새 테이블은 행이 적어서(수만 행 이하) 정확한 행 수를 센다. 행당 용량을 계산해 1년 용량 추정에 쓴다.
    const counts = await dbPool.query<{ relation: string; rows: string }>(`
      SELECT 'index_daily_krx' AS relation, count(*)::text AS rows FROM index_daily_krx
      UNION ALL SELECT 'index_daily_yahoo', count(*)::text FROM index_daily_yahoo
      UNION ALL SELECT 'disclosures', count(*)::text FROM disclosures
      UNION ALL SELECT 'market_breadth', count(*)::text FROM market_breadth
      UNION ALL SELECT 'stock_rankings', count(*)::text FROM stock_rankings
      UNION ALL SELECT 'market_flows', count(*)::text FROM market_flows
      UNION ALL SELECT 'market_bars_fill', count(*)::text FROM market_bars_fill
      UNION ALL SELECT 'ingestion_runs', count(*)::text FROM ingestion_runs
      UNION ALL SELECT 'dq_results', count(*)::text FROM dq_results
    `);
    for (const row of counts.rows) {
      dbRows.set({ relation: row.relation }, Number(row.rows));
    }

    // 보관(retention)과 집계 갱신(refresh) 작업 (T-48). 집계 작업은 저장 테이블 대신 집계 이름으로 표시한다.
    const jobs = await dbPool.query<{ job: string; schedule_s: number; last_success_age_s: number | null; failures: number | null }>(`
      SELECT replace(j.proc_name, 'policy_', '') || ':' || COALESCE(ca.view_name::text, j.hypertable_name::text) AS job,
             extract(epoch FROM j.schedule_interval)::float8 AS schedule_s,
             extract(epoch FROM now() - s.last_successful_finish)::float8 AS last_success_age_s,
             s.total_failures::float8 AS failures
      FROM timescaledb_information.jobs j
      LEFT JOIN timescaledb_information.job_stats s ON s.job_id = j.job_id
      LEFT JOIN timescaledb_information.continuous_aggregates ca
        ON ca.materialization_hypertable_schema = j.hypertable_schema
       AND ca.materialization_hypertable_name = j.hypertable_name
      WHERE j.proc_name IN ('policy_retention', 'policy_refresh_continuous_aggregate')
    `);
    for (const row of jobs.rows) {
      dbJobSchedule.set({ job: row.job }, row.schedule_s);
      if (row.last_success_age_s !== null) dbJobLastSuccessAge.set({ job: row.job }, Math.round(row.last_success_age_s));
      if (row.failures !== null) dbJobFailures.set({ job: row.job }, row.failures);
    }

    const oldest = await dbPool.query<{ age_s: number | null }>(
      `SELECT extract(epoch FROM now() - min(time))::float8 AS age_s FROM market_ticks`
    );
    // 원본이 비어 있으면 0으로 기록한다 (값을 건너뛰면 이전 값이 남아 오래된 것처럼 보임).
    // 주의: worker가 다시 시작하면 지표마다 마지막 tick을 한 번 다시 보낸다. 장이 닫힌 시간에는 그 시각이 오래전이라
    // 다음 보관 작업(1시간 주기)까지 이 값이 커질 수 있다 (B-22).
    dbRawOldestAge.set({}, Math.round(oldest.rows[0]?.age_s ?? 0));
    await recordFreshness();
  } catch (error) {
    console.error(`DB size check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await logJobErrors();
}

// TimescaleDB 사용 통계 전송 설정 확인 (SEC-017): 꺼져 있지 않으면 경고한다. 설정 이름과 값만 남긴다
async function logTelemetryLevel() {
  try {
    const { rows } = await dbMaintenancePool.query<{ level: string }>(`SELECT current_setting('timescaledb.telemetry_level') AS level`);
    const level = safeLogText(rows[0]?.level ?? 'unknown', 20);
    if (level === 'off') console.log(`DB telemetry level: ${level}`);
    else console.warn(`DB telemetry level: ${level} (expected off, SEC-017)`);
    // DB 메모리 설정 (plan.md QA-36, T-220): compose 메모리 상한이 이 값보다 넉넉한지 보기 위함. 설정 이름과 값만
    const memory = await dbMaintenancePool.query<{ shared_buffers: string; work_mem: string; max_connections: string; maintenance_work_mem: string }>(
      `SELECT current_setting('shared_buffers') AS shared_buffers, current_setting('work_mem') AS work_mem,
              current_setting('maintenance_work_mem') AS maintenance_work_mem, current_setting('max_connections') AS max_connections`
    );
    const settings = memory.rows[0];
    if (settings) {
      console.log(`DB memory settings: shared_buffers=${safeLogText(settings.shared_buffers, 12)}, work_mem=${safeLogText(settings.work_mem, 12)}, maintenance_work_mem=${safeLogText(settings.maintenance_work_mem, 12)}, max_connections=${safeLogText(settings.max_connections, 6)}`);
    }
  } catch (error) {
    console.warn(`DB telemetry level check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await logWorkerSettings();
  await logChunkIntervals();
}

// 일별 표 청크 간격 (T-253, B-117): 새 간격과, 옛 간격으로 만든 청크가 끝나는 날(그 뒤 1년이 지나면 보관 정책이 지움).
// 표 이름 · 간격 · 개수 · 날짜만 남긴다
async function logChunkIntervals() {
  try {
    const { rows } = await dbMaintenancePool.query<{ table_name: string; interval: string; chunks: string; old_until: string | null }>(
      `SELECT d.hypertable_name::text AS table_name, d.time_interval::text AS interval,
              (SELECT count(*) FROM timescaledb_information.chunks c WHERE c.hypertable_name = d.hypertable_name)::text AS chunks,
              (SELECT to_char(max(c.range_end) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM timescaledb_information.chunks c
                WHERE c.hypertable_name = d.hypertable_name AND c.range_end - c.range_start > d.time_interval) AS old_until
       FROM timescaledb_information.dimensions d
       WHERE d.hypertable_name = ANY($1::text[]) ORDER BY 1`,
      [Object.keys(DAILY_TABLE_CHUNK_DAYS)]
    );
    for (const row of rows) {
      console.log(`[db-chunks] ${safeLogText(row.table_name, 40)} interval=${safeLogText(row.interval, 20)} chunks=${safeLogText(row.chunks, 6)} old_chunks_until=${safeLogText(row.old_until ?? 'none', 10)}`);
    }
  } catch (error) {
    console.warn(`[db-chunks] check failed (${dbErrorCode(error)})`);
  }
}

// DB 백그라운드 작업 설정 (plan.md QA-26 / P3-4, T-213, BENCHMARK B-98): 기동 때 밀린 작업이 한꺼번에 돌며
// `out of background workers`로 보관 작업이 실행되지 못한 일이 있어(11/17 · 11/23), 작업 슬롯과 예약 작업 수를 나란히 남긴다.
// 런처 1개 + 접속 가능한 DB마다 스케줄러가 슬롯을 쓰므로 DB 수도 함께 남긴다. 설정 이름과 숫자만
async function logWorkerSettings() {
  try {
    const { rows } = await dbMaintenancePool.query<{ max_worker_processes: string; max_background_workers: string; max_parallel_workers: string; scheduled_jobs: string; databases: string }>(
      `SELECT current_setting('max_worker_processes') AS max_worker_processes,
              current_setting('timescaledb.max_background_workers') AS max_background_workers,
              current_setting('max_parallel_workers') AS max_parallel_workers,
              (SELECT count(*) FROM timescaledb_information.jobs WHERE scheduled)::text AS scheduled_jobs,
              (SELECT count(*) FROM pg_database WHERE datallowconn)::text AS databases`
    );
    const row = rows[0];
    if (row) {
      console.log(`DB worker settings: max_worker_processes=${safeLogText(row.max_worker_processes, 6)}, timescaledb.max_background_workers=${safeLogText(row.max_background_workers, 6)}, max_parallel_workers=${safeLogText(row.max_parallel_workers, 6)}, scheduled_jobs=${safeLogText(row.scheduled_jobs, 6)}, databases=${safeLogText(row.databases, 6)}`);
    }
  } catch (error) {
    console.warn(`DB worker settings check failed: ${dbErrorCode(error)}`);
  }
}

// TimescaleDB 작업 오류 기록 (T-147): 누적 실패 수만으로는 원인을 알 수 없어(B-52) 처음 보는 오류를 로그로 남긴다.
// 기동 때는 DB에 남아 있는 최근 오류(최대 5건)도 함께 남긴다. 이 조회가 실패해도 수집에는 영향이 없다.
// 마지막으로 남긴 오류 시각은 DB 값 그대로(마이크로초까지 담긴 문자열) 보관한다 (T-169, B-71).
// JS Date로 받으면 밀리초로 잘려, 같은 오류가 다음 조회에서 "더 새로운 오류"로 다시 잡혀 5분마다 반복됐다(B-62 관찰)
let lastJobErrorAt: string | null = null;

async function logJobErrors() {
  try {
    const { rows } = await dbMaintenancePool.query<{ job_id: number; proc_name: string; hypertable_name: string | null; finish_time: Date; finish_key: string; sqlerrcode: string | null; err_message: string | null }>(
      `SELECT e.job_id, e.proc_name, j.hypertable_name, e.finish_time, e.finish_time::text AS finish_key, e.sqlerrcode, e.err_message
       FROM timescaledb_information.job_errors e
       LEFT JOIN timescaledb_information.jobs j ON j.job_id = e.job_id
       WHERE $1::timestamptz IS NULL OR e.finish_time > $1::timestamptz
       ORDER BY e.finish_time DESC
       LIMIT 5`,
      [lastJobErrorAt]
    );
    for (const row of [...rows].reverse()) {
      console.warn(`[db-job-error] ${JSON.stringify({
        job: row.job_id, proc: safeLogText(row.proc_name, 60), table: safeLogText(row.hypertable_name ?? '', 60),
        at: row.finish_time, code: safeLogText(row.sqlerrcode ?? '', 10), message: safeLogText(row.err_message ?? '', 200),
      })}`);
    }
    lastJobErrorAt = rows[0]?.finish_key ?? lastJobErrorAt ?? new Date().toISOString();
  } catch (error) {
    console.warn(`DB job error check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function run() {
  console.log('DB sink starting...');
  // 종료 처리는 스키마 대기(최대 5분) 전에 등록한다 (plan.md QA-07, T-228). 예전에는 컨슈머 시작 뒤에 등록해서 그 전에 온 종료 신호가 무시됐다.
  // 컨슈머를 먼저 끊는다. kafkajs는 처리 중인 묶음이 끝날 때까지 기다린 뒤 그룹에서 나간다 (T-28).
  // 커밋하지 못한 묶음은 다음 기동에서 다시 처리되고, 중복은 유니크 제약이 건너뛴다(at-least-once). 시작 전이면 각 단계는 바로 끝난다
  registerShutdown('db-sink', [
    { name: 'kafka consumer', run: () => consumer.disconnect() },
    { name: 'dlq producer', run: () => dlqProducer.disconnect() },
    { name: 'db pool', run: () => dbPool.end() },
    { name: 'db maintenance pool', run: () => (dbMaintenancePool === dbPool ? Promise.resolve() : dbMaintenancePool.end()) },
  ]);
  // backend가 만든 스키마가 준비될 때까지만 기다린다(backend healthy·Gateway 그룹 참여는 기다리지 않음, QA-35 / P1-5, T-191)
  // DB_ROLE을 쓰면 역할을 만드는 마이그레이션 19 전에는 연결이 실패하고, 이 대기가 2초마다 다시 시도한다
  const schemaVersion = await waitForSchema();
  console.log(`DB schema ready (migration ${schemaVersion}).`);
  // 역할 확인 (T-252): 적재 연결과 관리 연결의 역할·권한(true/false)만 남긴다
  for (const [pool, name] of [[dbPool, 'data'], [dbMaintenancePool, 'maintenance']] as const) {
    await describeDbRole(pool)
      .then(info => console.log(`[db-role] ${JSON.stringify({ pool: name, ...info })}`))
      .catch(error => console.warn(`[db-role] ${name} check failed (${dbErrorCode(error)})`));
  }
  // 상태 점검 (T-152): Kafka 컨슈머 활동, DLQ·일봉 전송, DB 응답
  trackConsumer('kafka_consumer', consumer);
  trackProducer('kafka_producer', dlqProducer, probeBroker);
  registerHealthCheck('db', async () => {
    await dbPool.query('SELECT 1');
    return true;
  });
  await dlqProducer.connect();
  await ensureTopics();
  await consumer.connect();
  // 그룹이 처음 시작할 때만 토픽의 처음부터 읽는다. 이후에는 커밋된 오프셋부터 이어서 읽는다.
  await consumer.subscribe({ topics: Object.keys(BATCH_HANDLERS), fromBeginning: true });

  // kafkajs가 스스로 재시작하지 않는 중단이면 종료해서 docker-compose의 restart: on-failure가 다시 띄우게 한다.
  consumer.on(consumer.events.CRASH, event => {
    console.error(`DB sink consumer crashed: ${event.payload.error.message} (restart: ${event.payload.restart})`);
    if (!event.payload.restart) process.exit(1);
  });

  startMetricsServer(metricsConfig.port);
  startMetricsLog('db-sink', metricsConfig.logIntervalMs);

  await consumer.run({
    eachBatchAutoResolve: false,
    // 토픽별로 나눠 처리한다. 실패한 토픽은 그 토픽만 잠시 멈춘다(컨슈머 전체를 다시 시작하지 않음, H-3 T-234)
    eachBatch: handleBatchIsolated,
  });

  console.log('DB sink consumer started.');
  void logTelemetryLevel();

  // 최초 1회 과거 데이터 채우기 (T-19). 실시간 적재와 동시에 진행하고, 실패해도 적재는 계속한다 (다음 기동에서 다시 시도).
  // 이어서 나중에 추가한 지표의 과거 일봉을 채운다 (T-104 ③). 집계를 다시 계산하지 않으므로 위 채우기의 결과와 무관하게 실행한다.
  runBackfillOnce()
    .catch(error => console.error(`Backfill failed: ${error instanceof Error ? error.message : String(error)}`))
    .then(() => runDailyHistoryBackfill(dlqProducer))
    .catch(error => console.error(`Daily history backfill failed: ${error instanceof Error ? error.message : String(error)}`))
    // 공식 종가 보정 (T-136): 장이 정해진 시장의 지표만 지표마다 하루 한 번
    .then(() => runOfficialCloseRefresh(dlqProducer))
    .catch(error => console.error(`Official close refresh failed: ${error instanceof Error ? error.message : String(error)}`))
    // 1일·1주 그래프 공백 채우기 (T-151): 공백이 있는 지표만 받는다
    .then(() => runIntradayFill(dlqProducer))
    .catch(error => console.error(`Intraday fill failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => void recordDbSize());

  setInterval(() => void recordDbSize(), DB_SIZE_INTERVAL_MS);

  // 품질 검사 (T-119): 기동 직후는 지표가 아직 모이지 않아 잠시 뒤에 시작한다. 잠자기 뒤에도 실제 시각에 맞춰 실행한다 (T-140)
  const scheduleDataQuality = (delayMs: number) => setWallClockTimeout(() => {
    void runDataQuality().finally(() => scheduleDataQuality(DQ_INTERVAL_MS));
  }, delayMs);
  scheduleDataQuality(DQ_FIRST_DELAY_MS);
  if (process.env.DQ_TEST_INJECT === 'true') {
    console.warn('DQ_TEST_INJECT=true: running quality checks against rolled-back test data (verification only).');
    setWallClockTimeout(() => {
      runDqInjection(dbMaintenancePool).catch(error => console.error(`[dq-inject] failed: ${error instanceof Error ? error.message : 'unexpected_error'}`));
    }, DQ_FIRST_DELAY_MS + 30_000);
  }

  // DLQ 다시 처리 (T-129): 검증용 스위치로 켰을 때만 한 번 실행한다. 실패해도 적재는 계속한다
  if (process.env.DLQ_REPLAY === 'true') {
    console.warn('DLQ_REPLAY=true: replaying DLQ messages that pass the current validation (verification only).');
    runDlqReplay(dlqProducer).catch(error => console.error(`[dlq-replay] failed: ${error instanceof Error ? error.message : String(error)}`));
  }
  // 과거 일봉과 실시간 집계 사이의 빈 날을 주기적으로 다시 확인한다 (T-104 ③). 비어 있지 않으면 외부 호출 없음
  // 잠자기 뒤에도 실제 시각에 맞춰 실행한다 (T-140)
  const scheduleDailyHistory = () => setWallClockTimeout(() => {
    runDailyHistoryBackfill(dlqProducer)
      .catch(error => console.error(`Daily history backfill failed: ${error instanceof Error ? error.message : String(error)}`))
      .then(() => runIntradayFill(dlqProducer))
      .catch(error => console.error(`Intraday fill failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(scheduleDailyHistory);
  }, DAILY_HISTORY_INTERVAL_MS);
  scheduleDailyHistory();
  // 공식 종가는 장이 끝난 뒤 빨리 받도록 30분마다 확인한다 (T-145). 받을 지표가 없으면 외부 호출 없음
  const scheduleCloseRefresh = () => setWallClockTimeout(() => {
    runOfficialCloseRefresh(dlqProducer)
      .catch(error => console.error(`Official close refresh failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(scheduleCloseRefresh);
  }, CLOSE_REFRESH_CHECK_MS);
  scheduleCloseRefresh();
}

// 시작에 실패하면 종료 코드 1로 끝내서 docker-compose가 다시 띄우게 한다 (T-08과 같은 방식).
run().catch(error => {
  console.error('DB sink failed to start:', error);
  process.exit(1);
});
