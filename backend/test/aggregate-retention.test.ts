// 집계 보관 계층 불변 조건 (plan.md 6.2 H-5, docs/Task_ORDER_2026-12.md T-236, BENCHMARK B-113)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGGREGATE_RETENTION } from '../src/infrastructure/db.js';
import { RETENTION_LIMITS } from '../src/infrastructure/sink/data-quality.js';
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
