// Kafka 토픽 정의 한 곳 (plan.md QA-40 / P5-2 축소, docs/Task_ORDER.md T-225, BENCHMARK B-99)
// 예전에는 토픽 이름(TOPICS), 만들 토픽 목록(원본 줄·DLQ 줄), DLQ 대응표가 따로 있어,
// 새 토픽을 대응표에 빠뜨리면 잘못된 메시지가 엉뚱한 market-ticks.dlq로 갔다.
// 지금은 원본 ↔ DLQ ↔ 보관 기간을 TOPIC_PAIRS 한 표에 적고, 만들 목록과 DLQ 대응표는 이 표에서 만든다.
// 이 파일은 kafkajs·환경 설정을 읽지 않는 순수 모듈이다(시험: test/topics.test.ts). 연결은 kafka.ts.

// 토픽 구성 (docs/Task_ORDER.md T-11, D-17)
// 투자자별 흐름(investor-flows)은 보내는 수집기가 없어 T-164에서 지웠다(로컬 볼륨의 토픽도 2026-11-07 삭제)
export const TOPICS = {
  ticks: 'market-ticks',
  dlq: 'market-ticks.dlq',
  // KRX 일별 지수 (T-67): 하루 1개 값이라 원본 tick(market-ticks, 3시간 보관)과 섞지 않는다
  indexDaily: 'index-daily',
  indexDailyDlq: 'index-daily.dlq',
  // DART 공시 (12단계)
  disclosures: 'disclosures',
  disclosuresDlq: 'disclosures.dlq',
  // 시장 폭·거래대금 (T-106): 시장별 하루 1건
  breadth: 'market-breadth',
  breadthDlq: 'market-breadth.dlq',
  // 종목 순위 (T-113): 시장·날짜마다 1건(4가지 순위의 상위 100개)
  rankings: 'stock-rankings',
  rankingsDlq: 'stock-rankings.dlq',
  // 증시 자금 흐름 일별 통계 (11단계 B′ T-97, D-44): 데이터셋·날짜마다 1건
  marketFlows: 'market-flows',
  marketFlowsDlq: 'market-flows.dlq',
  // Yahoo 일봉 (T-143): db-sink가 받아 보내고 db-sink가 저장한다. Gateway는 읽지 않는다
  yahooDaily: 'yahoo-daily',
  yahooDailyDlq: 'yahoo-daily.dlq',
  // Yahoo 장중 봉 (T-151): 꺼져 있던 구간의 1일·1주 그래프용. db-sink가 받아 보내고 db-sink가 저장한다. Gateway는 읽지 않는다
  yahooBars: 'yahoo-bars',
  yahooBarsDlq: 'yahoo-bars.dlq',
  // 적재 실행 기록 (T-118): 수집기가 보내고 db-sink가 저장한다. Gateway는 읽지 않는다
  ingestionRuns: 'ingestion-runs',
  ingestionRunsDlq: 'ingestion-runs.dlq',
} as const;

export type TopicName = (typeof TOPICS)[keyof typeof TOPICS];

const HOUR_MS = 60 * 60 * 1000;
const MIB = 1024 * 1024;

// 토픽 종류별 설정 (plan.md 6장 H-2, docs/Task_ORDER_2026-12.md T-232, BENCHMARK B-108)
// Kafka는 닫힌 세그먼트만 지운다. 세그먼트 설정이 없으면 브로커 기본(1GiB 또는 7일마다 새 세그먼트)이라,
// 양이 적은 토픽은 보관 기간이 지나도 최대 약 7일 더 남고 용량 상한(retention.bytes)도 걸리지 않는다.
// 그래서 보관 기간보다 짧은 세그먼트 간격과 용량 상한보다 작은 세그먼트 크기를 함께 둔다.
// 용량·세그먼트 값은 추정(토픽 크기를 볼 수단이 없음). retention.bytes는 파티션마다 적용된다.
export interface TopicProfile {
  retentionMs: number;
  retentionBytes: number;
  segmentMs: number;
  segmentBytes: number;
}

export const TOPIC_PROFILES = {
  // 시세: 72시간 = 주말 동안 db-sink가 멈춰도 다시 채울 수 있는 재처리 버퍼(예전 24시간)
  ticks: { retentionMs: 72 * HOUR_MS, retentionBytes: 1024 * MIB, segmentMs: 6 * HOUR_MS, segmentBytes: 128 * MIB },
  // 일별·API 토픽: 하루 수천 건 이하. DB Sink가 며칠 멈춰도 다시 채울 수 있게 7일
  daily: { retentionMs: 7 * 24 * HOUR_MS, retentionBytes: 256 * MIB, segmentMs: 24 * HOUR_MS, segmentBytes: 32 * MIB },
  // DLQ: 잘못된 메시지 원인 분석용 7일
  dlq: { retentionMs: 7 * 24 * HOUR_MS, retentionBytes: 64 * MIB, segmentMs: 24 * HOUR_MS, segmentBytes: 16 * MIB },
} as const satisfies Record<string, TopicProfile>;

export const TOPIC_RETENTION_MS = {
  ticks: TOPIC_PROFILES.ticks.retentionMs,
  daily: TOPIC_PROFILES.daily.retentionMs,
  dlq: TOPIC_PROFILES.dlq.retentionMs,
} as const;

// 원본 토픽과 그 DLQ, 원본 설정 종류. DLQ는 모두 dlq 설정. 시세(ticks)만 파티션 수 설정을 따른다
export const TOPIC_PAIRS: readonly { topic: TopicName; dlq: TopicName; retentionMs: number; profile: TopicProfile; partitioned?: true }[] = [
  { topic: TOPICS.ticks, dlq: TOPICS.dlq, retentionMs: TOPIC_PROFILES.ticks.retentionMs, profile: TOPIC_PROFILES.ticks, partitioned: true },
  { topic: TOPICS.indexDaily, dlq: TOPICS.indexDailyDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.disclosures, dlq: TOPICS.disclosuresDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.breadth, dlq: TOPICS.breadthDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.rankings, dlq: TOPICS.rankingsDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.marketFlows, dlq: TOPICS.marketFlowsDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.yahooDaily, dlq: TOPICS.yahooDailyDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.yahooBars, dlq: TOPICS.yahooBarsDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
  { topic: TOPICS.ingestionRuns, dlq: TOPICS.ingestionRunsDlq, retentionMs: TOPIC_PROFILES.daily.retentionMs, profile: TOPIC_PROFILES.daily },
];

export interface TopicConfigEntry {
  name: string;
  value: string;
}

export interface TopicDefinition {
  topic: string;
  numPartitions: number;
  replicationFactor: number;
  configEntries: TopicConfigEntry[];
}

// 코드가 관리하는 토픽 설정 이름. 기동 때 이 이름들만 읽어 비교하고, 다르면 전부 다시 보낸다(kafka.ts ensureTopics)
export const MANAGED_TOPIC_CONFIGS = ['retention.ms', 'retention.bytes', 'segment.ms', 'segment.bytes'] as const;

export const profileConfigEntries = (profile: TopicProfile): TopicConfigEntry[] => [
  { name: 'retention.ms', value: String(profile.retentionMs) },
  { name: 'retention.bytes', value: String(profile.retentionBytes) },
  { name: 'segment.ms', value: String(profile.segmentMs) },
  { name: 'segment.bytes', value: String(profile.segmentBytes) },
];

const topicDefinition = (topic: string, profile: TopicProfile, numPartitions = 1): TopicDefinition => ({
  topic,
  numPartitions,
  replicationFactor: 1,
  configEntries: profileConfigEntries(profile),
});

// 만들 토픽 목록: 표의 원본(설정 종류 그대로, 시세만 파티션 수 적용)과 DLQ(dlq 설정)
export function topicDefinitions(ticksPartitions: number): TopicDefinition[] {
  return TOPIC_PAIRS.flatMap(pair => [
    topicDefinition(pair.topic, pair.profile, pair.partitioned ? ticksPartitions : 1),
    topicDefinition(pair.dlq, TOPIC_PROFILES.dlq),
  ]);
}

// 지금 브로커 설정(이름 → 값)과 코드 값을 비교해 다른 것만 돌려준다. 브로커에 값이 없으면 다른 것으로 본다
export function configChanges(current: Readonly<Record<string, string | undefined>>, desired: readonly TopicConfigEntry[]): TopicConfigEntry[] {
  return desired.filter(entry => current[entry.name] !== entry.value);
}

// 보관 기간이 지났는데 아직 남은 메시지 수 (B-108 측정). low = 가장 오래된 오프셋, high = 다음에 쓸 오프셋,
// atCutoff = (지금 − 보관 기간) 이후 첫 메시지의 오프셋. 그 시각 이후 메시지가 없으면 브로커가 -1을 주므로 high로 본다
export function expiredMessageCount(offsets: { low: string; high: string; atCutoff: string }): number {
  const low = Number(offsets.low);
  const high = Number(offsets.high);
  const cutoff = Number(offsets.atCutoff);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return 0;
  const end = Number.isFinite(cutoff) && cutoff >= 0 ? Math.min(cutoff, high) : high;
  return Math.max(0, end - low);
}

// 원래 토픽에 맞는 DLQ (market-ticks → market-ticks.dlq, index-daily → index-daily.dlq 등). 표에 없는 토픽은 시세 DLQ
const DLQ_FOR = new Map<string, string>(TOPIC_PAIRS.map(pair => [pair.topic, pair.dlq]));
export const dlqTopicFor = (topic: string): string => DLQ_FOR.get(topic) ?? TOPICS.dlq;
