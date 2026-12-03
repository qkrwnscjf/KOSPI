// 파이프라인 상태 표시 (docs/Task_ORDER.md T-112)
// 테스트할 수 있도록 React와 분리한 순수 함수다. 다른 모듈을 import하지 않는다.

export const DATASET_LABELS: Record<string, string> = {
  market_ticks: '실시간 시세 (원본 tick)',
  index_daily: 'KRX·Yahoo 일별 지수',
  market_breadth: '시장 폭·거래대금',
  disclosures: 'DART 공시',
  stock_rankings: '종목 순위',
  // 빠져 있던 라벨 (plan.md QA-32 / P4-2, T-215): db-sink가 신선도를 기록하는 데이터셋 6개 모두
  market_flows: '증시 자금 흐름 (일별 통계)',
}

// Prometheus 수집 대상 이름(monitoring/prometheus.yml job_name) 7개 모두
export const SERVICE_LABELS: Record<string, string> = {
  worker: '시세 수집기 (Yahoo)',
  backend: 'API · 실시간 전송',
  'db-sink': 'DB 적재',
  'krx-collector': 'KRX 수집기',
  'disclosure-collector': 'DART 수집기',
  'market-stats-collector': '증시 자금 흐름 수집기',
  'kafka-exporter': 'Kafka 지표',
}

export interface PipelineStatus {
  checkedAt: number | null
  prometheus: 'ok' | 'unavailable'
  services: { job: string; up: boolean }[]
  datasets: { dataset: string; ageSeconds: number }[]
  gatewayConnected: boolean
  consumerLag: { group: string; lag: number }[]
  dlq: { topic: string; messages: number }[]
  yahoo15m: Record<string, number>
  krxLastSuccessAge: { endpoint: string; seconds: number }[]
  dartLastSuccessAge: number | null
  wsConnections: number | null
  dbSizeBytes: number | null
  dbJobs: { job: string; failures: number; delayRatio: number | null }[]
}

const obj = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const str = (value: unknown) => (typeof value === 'string' ? value : null)
// 배열의 각 항목에서 필요한 필드만 꺼낸다. 맞지 않는 항목은 버린다
function list<T>(value: unknown, pick: (item: Record<string, unknown>) => T | null): T[] {
  return Array.isArray(value) ? value.flatMap(item => { const picked = pick(obj(item)); return picked === null ? [] : [picked] }) : []
}

export function toPipelineStatus(raw: unknown): PipelineStatus | null {
  const body = obj(raw)
  const prometheus = body.prometheus
  if (prometheus !== 'ok' && prometheus !== 'unavailable') return null
  const kafka = obj(body.kafka)
  const collectors = obj(body.collectors)
  const db = obj(body.db)
  const yahoo = obj(collectors.yahoo15m)
  return {
    checkedAt: num(body.checkedAt),
    prometheus,
    services: list(body.services, item => (str(item.job) !== null && typeof item.up === 'boolean' ? { job: str(item.job)!, up: item.up } : null)),
    datasets: list(body.datasets, item => (str(item.dataset) !== null && num(item.ageSeconds) !== null ? { dataset: str(item.dataset)!, ageSeconds: num(item.ageSeconds)! } : null)),
    gatewayConnected: kafka.gatewayConnected === true,
    consumerLag: list(kafka.consumerLag, item => (str(item.group) !== null && num(item.lag) !== null ? { group: str(item.group)!, lag: num(item.lag)! } : null)),
    dlq: list(kafka.dlq, item => (str(item.topic) !== null && num(item.messages) !== null ? { topic: str(item.topic)!, messages: num(item.messages)! } : null)),
    yahoo15m: Object.fromEntries(Object.entries(yahoo).flatMap(([key, value]) => (num(value) === null ? [] : [[key, num(value)!]]))),
    krxLastSuccessAge: list(collectors.krxLastSuccessAge, item => (str(item.endpoint) !== null && num(item.seconds) !== null ? { endpoint: str(item.endpoint)!, seconds: num(item.seconds)! } : null)),
    dartLastSuccessAge: num(collectors.dartLastSuccessAge),
    wsConnections: num(obj(body.browser).wsConnections),
    dbSizeBytes: num(db.sizeBytes),
    dbJobs: list(db.jobs, item => (str(item.job) !== null && num(item.failures) !== null ? { job: str(item.job)!, failures: num(item.failures)!, delayRatio: num(item.delayRatio) } : null)),
  }
}

// 초 → "방금" / "12분" / "3.5시간" / "2.1일"
export function formatAge(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return '—'
  if (seconds < 60) return '방금'
  if (seconds < 3600) return `${Math.round(seconds / 60)}분`
  if (seconds < 86_400 * 2) return `${(seconds / 3600).toFixed(1)}시간`
  return `${(seconds / 86_400).toFixed(1)}일`
}

// 바이트 → "28.1MB"
export function formatBytes(bytes: number | null) {
  if (bytes === null || !Number.isFinite(bytes)) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GB`
  return `${(bytes / 1024 ** 2).toFixed(1)}MB`
}

// DB 작업 지연 배수: 3을 넘으면 알림 기준(Grafana 'DB 집계·보관 작업 멈춤')과 같음
export const jobState = (failures: number, delayRatio: number | null) =>
  delayRatio !== null && delayRatio > 3 ? 'stalled' : failures > 0 ? 'failed_before' : 'ok'

// ── 파이프라인 흐름도 (docs/Task_ORDER_2026-12.md T-242, BENCHMARK B-110, D-105) ──
// 설정 창 맨 위: API 5개 × 단계(수집 → Kafka → 저장)를 한 장으로. 위 toPipelineStatus가 만든 값만 쓴다(백엔드 응답 변경 없음).
// 상태: ok 정상, warn 주의(격리 메시지·실패·처리 대기), bad 문제(서비스 응답 없음), unknown 응답에 값이 없음.
// 저장 칸은 마지막 값 이후 시간만 보이고 판정하지 않는다(일별 데이터는 주말·휴일에 수십 시간이 정상).

export type FlowState = 'ok' | 'warn' | 'bad' | 'unknown'
export interface FlowStage { state: FlowState; text: string; detail: string }
export interface FlowRow { id: string; name: string; collect: FlowStage; kafka: FlowStage; store: FlowStage }

// 처리 대기가 이보다 많으면 주의 (기존 "Kafka" 표의 기준과 같음)
export const FLOW_LAG_WARN = 100

interface FlowSource {
  id: string
  name: string
  service: string // Prometheus job 이름
  dlqTopics: string[]
  datasets: string[]
  lastSuccessAge: (status: PipelineStatus) => number | null
}

const FLOW_SOURCES: readonly FlowSource[] = [
  { id: 'yahoo_quote', name: 'Yahoo 시세', service: 'worker', dlqTopics: ['market-ticks.dlq'], datasets: ['market_ticks'], lastSuccessAge: () => null },
  { id: 'yahoo_chart', name: 'Yahoo 일봉·봉', service: 'db-sink', dlqTopics: ['yahoo-daily.dlq', 'yahoo-bars.dlq'], datasets: ['index_daily'], lastSuccessAge: () => null },
  {
    id: 'krx', name: 'KRX', service: 'krx-collector', dlqTopics: ['index-daily.dlq', 'market-breadth.dlq', 'stock-rankings.dlq'],
    datasets: ['index_daily', 'market_breadth', 'stock_rankings'],
    lastSuccessAge: status => (status.krxLastSuccessAge.length > 0 ? Math.min(...status.krxLastSuccessAge.map(item => item.seconds)) : null),
  },
  { id: 'dart', name: 'DART 공시', service: 'disclosure-collector', dlqTopics: ['disclosures.dlq'], datasets: ['disclosures'], lastSuccessAge: status => status.dartLastSuccessAge },
  { id: 'kofia', name: '금융투자협회', service: 'market-stats-collector', dlqTopics: ['market-flows.dlq'], datasets: ['market_flows'], lastSuccessAge: () => null },
]

const agoText = (seconds: number) => (seconds < 60 ? '방금' : `${formatAge(seconds)} 전`)
const serviceUp = (status: PipelineStatus, job: string) => status.services.find(service => service.job === job)?.up ?? null

function collectStage(status: PipelineStatus, source: FlowSource): FlowStage {
  const label = SERVICE_LABELS[source.service] ?? source.service
  const up = serviceUp(status, source.service)
  if (up === null) return { state: 'unknown', text: '—', detail: `${label}: 상태 값 없음` }
  if (!up) return { state: 'bad', text: '응답 없음', detail: `${label}: 응답 없음` }
  if (source.id === 'yahoo_quote') {
    const ok = status.yahoo15m.success ?? 0
    const failed = Object.entries(status.yahoo15m).filter(([key]) => key !== 'success').reduce((sum, [, value]) => sum + value, 0)
    const detail = `${label} · 최근 15분 성공 ${ok} · 실패 ${failed}`
    if (failed > 0) return { state: 'warn', text: `실패 ${failed}`, detail }
    return { state: 'ok', text: ok > 0 ? `15분 ${ok}회` : '정상', detail }
  }
  const age = source.lastSuccessAge(status)
  if (age !== null) return { state: 'ok', text: agoText(age), detail: `${label} · 마지막 성공 ${agoText(age)}` }
  return { state: 'ok', text: '정상', detail: `${label}: 정상 응답` }
}

function kafkaStage(status: PipelineStatus, source: FlowSource): FlowStage {
  const quarantined = status.dlq.filter(item => source.dlqTopics.includes(item.topic)).reduce((sum, item) => sum + item.messages, 0)
  const lag = status.consumerLag.find(item => item.group === 'db-sink')?.lag ?? null
  const topics = source.dlqTopics.map(topic => topic.replace(/\.dlq$/, '')).join(' · ')
  const detail = `토픽 ${topics} · 최근 7일 격리 ${quarantined}건 · DB 적재 대기 ${lag === null ? '—' : `${lag}건`}`
  if (quarantined > 0) return { state: 'warn', text: `격리 ${quarantined}건`, detail }
  if (lag !== null && lag > FLOW_LAG_WARN) return { state: 'warn', text: `대기 ${lag}건`, detail }
  if (serviceUp(status, 'kafka-exporter') === false || (lag === null && status.dlq.length === 0)) return { state: 'unknown', text: '—', detail: 'Kafka 지표 없음' }
  return { state: 'ok', text: '정상', detail }
}

function storeStage(status: PipelineStatus, source: FlowSource): FlowStage {
  const sinkUp = serviceUp(status, 'db-sink')
  const found = status.datasets.filter(item => source.datasets.includes(item.dataset))
  const detail = found.length > 0
    ? found.map(item => `${DATASET_LABELS[item.dataset] ?? item.dataset} ${agoText(item.ageSeconds)}`).join(' · ')
    : '저장 기록 없음'
  if (sinkUp === false) return { state: 'bad', text: '적재 멈춤', detail: `DB 적재 응답 없음 · ${detail}` }
  if (found.length === 0) return { state: 'unknown', text: '—', detail }
  // 여러 표에 저장하는 API(KRX)는 가장 최근에 저장한 표 기준
  return { state: 'ok', text: agoText(Math.min(...found.map(item => item.ageSeconds))), detail }
}

export function pipelineFlow(status: PipelineStatus): FlowRow[] {
  return FLOW_SOURCES.map(source => ({
    id: source.id,
    name: source.name,
    collect: collectStage(status, source),
    kafka: kafkaStage(status, source),
    store: storeStage(status, source),
  }))
}
