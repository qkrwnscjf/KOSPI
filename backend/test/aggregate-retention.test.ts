// 집계 보관 계층 불변 조건 (plan.md 6.2 H-5, docs/Task_ORDER_2026-12.md T-236, BENCHMARK B-113)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGGREGATE_RETENTION, DAILY_TABLE_CHUNK_DAYS, REQUIRED_MIGRATION_VERSIONS } from '../src/infrastructure/db.js';
import { evalRetention, RETENTION_LIMITS, retentionLimitMs } from '../src/infrastructure/sink/data-quality.js';
import { FILL_PLANS } from '../src/infrastructure/sink/intraday-fill.js';

const DAY_MS = 24 * 3600_000;

test('아래 단계 보관 > 위 단계 갱신 범위 (지운 구간을 다시 계산하지 않음)', () => {
  assert.ok(AGGREGATE_RETENTION.market_5m.retentionDays > AGGREGATE_RETENTION.market_1h.refreshStartOffsetDays);
  assert.ok(AGGREGATE_RETENTION.market_1h.retentionDays > AGGREGATE_RETENTION.market_1d.refreshStartOffsetDays);
});

test('보관이 화면·그래프 공백 검사가 쓰는 범위보다 김 (1일 = 5분 봉, 1주 = 1시간 봉)', () => {
  assert.ok(AGGREGATE_RETENTION.market_5m.retentionDays * DAY_MS > FILL_PLANS['5m'].windowMs);
  assert.ok(AGGREGATE_RETENTION.market_1h.retentionDays * DAY_MS > FILL_PLANS['1h'].windowMs);
  assert.ok(AGGREGATE_RETENTION.market_1h.retentionDays >= 7 + 1);
});

test('보관 초과 검사 한계 = 보관 + 청크 간격(5분 7일, 1시간 30일) + 여유', () => {
  assert.equal(RETENTION_LIMITS.market_5m?.limitMs, (AGGREGATE_RETENTION.market_5m.retentionDays + 7 + 1) * DAY_MS);
  assert.equal(RETENTION_LIMITS.market_1h?.limitMs, (AGGREGATE_RETENTION.market_1h.retentionDays + 30 + 1) * DAY_MS);
});

test('T-253: 일별 표 청크 간격과 품질 검사 한계가 같은 값(보관 1년 + 청크 + 여유 1일), 마이그레이션 20은 정리용', () => {
  for (const [table, days] of Object.entries(DAILY_TABLE_CHUNK_DAYS)) {
    assert.equal(RETENTION_LIMITS[table]?.limitMs, (365 + days + 1) * DAY_MS, table);
    assert.equal(RETENTION_LIMITS[table]?.retentionMs, 365 * DAY_MS, table);
  }
  assert.equal(REQUIRED_MIGRATION_VERSIONS.includes(20), false);
});

test('T-253: 옛 큰 청크가 남아 있으면 그 길이만큼 한계를 넓히고, 없어지면 1년 + 31일', () => {
  const YEAR = 365 * DAY_MS;
  assert.equal(retentionLimitMs('market_breadth', 30 * DAY_MS), YEAR + 31 * DAY_MS);
  assert.equal(retentionLimitMs('market_breadth', 365 * DAY_MS), YEAR + 366 * DAY_MS);
  assert.equal(retentionLimitMs('index_daily_yahoo', 90 * DAY_MS), YEAR + 91 * DAY_MS);
  assert.equal(retentionLimitMs('market_breadth', null), YEAR + 31 * DAY_MS);
  // 청크 간격을 바꾸지 않은 표는 고정 한계 그대로
  assert.equal(retentionLimitMs('market_5m', 365 * DAY_MS), RETENTION_LIMITS.market_5m?.limitMs);
  assert.deepEqual(evalRetention([{ name: 'market_flows', age_ms: YEAR + 200 * DAY_MS, chunk_ms: 365 * DAY_MS }]), []);
  assert.deepEqual(evalRetention([{ name: 'market_flows', age_ms: YEAR + 200 * DAY_MS, chunk_ms: 30 * DAY_MS }]), ['market_flows']);
});
