// 카드 신선도 칩 시험 (docs/Task_ORDER_2026-12.md T-240, BENCHMARK B-110)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshnessOf, FRESHNESS_LEGEND } from '../src/lib/freshness.ts'
import { dataStatus } from '../src/lib/dataStatus.ts'
import { delayBadgeMinutes } from '../src/lib/sourceLag.ts'

test('일별 카드는 지연 값과 상관없이 일별 종가', () => {
  assert.equal(freshnessOf(true, null).kind, 'daily')
  assert.equal(freshnessOf(true, 20).label, '일별 종가')
})

test('측정 지연이 1분 이상이면 지연 N분, 없거나 1분 미만이면 실시간', () => {
  assert.deepEqual([freshnessOf(false, 20).kind, freshnessOf(false, 20).label], ['delayed', '지연 20분'])
  assert.equal(freshnessOf(false, null).label, '실시간')
  // 측정값 59초 → 배지 없음(sourceLag.ts) → 실시간
  assert.equal(freshnessOf(false, delayBadgeMinutes({ lagSeconds: 59, samples: 30, measuredAt: 0 })).kind, 'live')
  assert.equal(freshnessOf(false, delayBadgeMinutes({ lagSeconds: 1200, samples: 30, measuredAt: 0 })).label, '지연 20분')
})

test('지연 측정값을 받기 전·실패 때는 실시간으로 보이지 않음, 일별은 그대로 (T-249, B-115 ②)', () => {
  assert.deepEqual([freshnessOf(false, null, 'loading').kind, freshnessOf(false, null, 'loading').label], ['unknown', '지연 확인 중'])
  assert.equal(freshnessOf(false, null, 'error').label, '지연 정보 없음')
  assert.equal(freshnessOf(true, null, 'loading').kind, 'daily')
  assert.equal(freshnessOf(false, null, 'loaded').kind, 'live')
  assert.equal(freshnessOf(false, 20, 'loaded').label, '지연 20분')
})

test('범례는 세 가지 종류를 한 번씩', () => {
  assert.deepEqual(FRESHNESS_LEGEND.map(item => item.kind), ['live', 'delayed', 'daily'])
})

test('상태 줄은 칩과 겹치는 지연 분을 빼도 갱신 지연 판단은 그대로', () => {
  const now = 1_764_640_000_000
  const base = { marketLabel: '장중', marketOpen: true, delayMinutes: 20, sourceTime: now - 21 * 60_000, receivedAt: null, now }
  assert.deepEqual(dataStatus(base).parts, ['장중', '20분 지연', '기준 21분 전'])
  const hidden = dataStatus({ ...base, showDelay: false })
  assert.deepEqual(hidden.parts, ['장중', '기준 21분 전'])
  // 21분 전 값이지만 소스 지연 20분을 빼면 1분이라 갱신 지연이 아님(예전과 같음)
  assert.equal(hidden.stale, false)
})
