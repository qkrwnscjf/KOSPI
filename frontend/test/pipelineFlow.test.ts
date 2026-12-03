// 설정 창 파이프라인 흐름도 시험 (docs/Task_ORDER_2026-12.md T-242, BENCHMARK B-110)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pipelineFlow, toPipelineStatus, type PipelineStatus } from '../src/lib/pipeline.ts'

const JOBS = ['worker', 'backend', 'db-sink', 'krx-collector', 'disclosure-collector', 'market-stats-collector', 'kafka-exporter']
const DLQ = ['market-ticks', 'index-daily', 'disclosures', 'market-breadth', 'stock-rankings', 'market-flows', 'yahoo-daily', 'yahoo-bars', 'ingestion-runs']

// /api/v1/system/pipeline 응답 모양(백엔드 pipeline.controller.ts)
function raw(overrides: Record<string, unknown> = {}) {
  return {
    checkedAt: 1, prometheus: 'ok',
    services: JOBS.map(job => ({ job, up: true })),
    datasets: [
      { dataset: 'market_ticks', ageSeconds: 30 }, { dataset: 'index_daily', ageSeconds: 7200 }, { dataset: 'market_breadth', ageSeconds: 90_000 },
      { dataset: 'stock_rankings', ageSeconds: 3600 }, { dataset: 'disclosures', ageSeconds: 600 }, { dataset: 'market_flows', ageSeconds: 200_000 },
    ],
    kafka: { gatewayConnected: true, consumerLag: [{ group: 'db-sink', lag: 0 }, { group: 'market-group', lag: 0 }], dlq: DLQ.map(topic => ({ topic: `${topic}.dlq`, messages: 0 })) },
    collectors: { yahoo15m: { success: 180 }, krxLastSuccessAge: [{ endpoint: 'krx', seconds: 1800 }, { endpoint: 'stk', seconds: 900 }], dartLastSuccessAge: 45 },
    browser: { wsConnections: 1 },
    db: { sizeBytes: 1, jobs: [] },
    ...overrides,
  }
}
const status = (overrides: Record<string, unknown> = {}): PipelineStatus => {
  const parsed = toPipelineStatus(raw(overrides))
  assert.ok(parsed)
  return parsed
}
const row = (rows: ReturnType<typeof pipelineFlow>, id: string) => {
  const found = rows.find(item => item.id === id)
  assert.ok(found)
  return found
}

test('API 5개 행, 모두 정상이면 모든 칸 ok', () => {
  const rows = pipelineFlow(status())
  assert.deepEqual(rows.map(item => item.id), ['yahoo_quote', 'yahoo_chart', 'krx', 'dart', 'kofia'])
  for (const item of rows) assert.deepEqual([item.collect.state, item.kafka.state, item.store.state], ['ok', 'ok', 'ok'])
})

test('칸 글: 수집은 성공 횟수·마지막 성공, 저장은 가장 최근 표 기준', () => {
  const rows = pipelineFlow(status())
  assert.equal(row(rows, 'yahoo_quote').collect.text, '15분 180회')
  assert.equal(row(rows, 'krx').collect.text, '15분 전') // 엔드포인트 중 가장 최근
  assert.equal(row(rows, 'dart').collect.text, '방금')
  assert.equal(row(rows, 'krx').store.text, '1.0시간 전') // index_daily 2h · breadth 25h · rankings 1h 중 가장 최근
  assert.equal(row(rows, 'yahoo_quote').store.text, '방금')
})

test('서비스 응답 없음 → 수집 bad, db-sink가 멈추면 저장 칸 모두 bad', () => {
  const rows = pipelineFlow(status({ services: JOBS.map(job => ({ job, up: job !== 'krx-collector' && job !== 'db-sink' })) }))
  assert.equal(row(rows, 'krx').collect.state, 'bad')
  assert.equal(row(rows, 'yahoo_chart').collect.state, 'bad') // Yahoo 일봉은 db-sink가 받는다
  assert.ok(rows.every(item => item.store.state === 'bad'))
  assert.equal(row(rows, 'dart').collect.state, 'ok')
})

test('주의: Yahoo 실패, 해당 API DLQ 격리, DB 적재 대기 > 100', () => {
  const failing = pipelineFlow(status({ collectors: { yahoo15m: { success: 170, error: 3 }, krxLastSuccessAge: [], dartLastSuccessAge: null } }))
  assert.deepEqual([row(failing, 'yahoo_quote').collect.state, row(failing, 'yahoo_quote').collect.text], ['warn', '실패 3'])

  const dlq = DLQ.map(topic => ({ topic: `${topic}.dlq`, messages: topic === 'yahoo-bars' ? 2 : 0 }))
  const quarantined = pipelineFlow(status({ kafka: { gatewayConnected: true, consumerLag: [{ group: 'db-sink', lag: 0 }], dlq } }))
  assert.deepEqual([row(quarantined, 'yahoo_chart').kafka.state, row(quarantined, 'yahoo_chart').kafka.text], ['warn', '격리 2건'])
  assert.equal(row(quarantined, 'krx').kafka.state, 'ok') // 다른 API의 격리는 영향 없음

  const lagging = pipelineFlow(status({ kafka: { gatewayConnected: true, consumerLag: [{ group: 'db-sink', lag: 101 }], dlq: [] } }))
  assert.ok(lagging.every(item => item.kafka.state === 'warn'))
})

test('응답에 값이 없는 칸은 unknown', () => {
  const rows = pipelineFlow(status({ services: [], datasets: [], kafka: { gatewayConnected: false, consumerLag: [], dlq: [] } }))
  for (const item of rows) assert.deepEqual([item.collect.state, item.kafka.state, item.store.state], ['unknown', 'unknown', 'unknown'])
  // 마지막 성공 기록이 없는 수집기(키 없음 = 의도된 대기)는 서비스 응답만 보고 정상
  const idle = pipelineFlow(status({ collectors: { yahoo15m: {}, krxLastSuccessAge: [], dartLastSuccessAge: null } }))
  assert.deepEqual([row(idle, 'krx').collect.state, row(idle, 'krx').collect.text], ['ok', '정상'])
})
