import { Kafka } from 'kafkajs';
import type { Admin, ConfigResourceTypes, KafkaMessage, Producer } from 'kafkajs';
import 'dotenv/config';
import { Counter } from './metrics.js';
import { readIntSetting } from './int-setting.js';
import { configChanges, dlqTopicFor, expiredMessageCount, MANAGED_TOPIC_CONFIGS, TOPICS, topicDefinitions } from './topics.js';
import type { TopicDefinition } from './topics.js';

export const kafka = new Kafka({
  clientId: 'kospi-dashboard',
  brokers: process.env.KAFKA_BROKERS ? process.env.KAFKA_BROKERS.split(',') : ['localhost:9092']
});

export const producer = kafka.producer();

// 토픽 이름·DLQ·보관 기간은 topics.ts 한 곳에 있다 (plan.md QA-40 / P5-2 축소, T-225). 가져다 쓰는 쪽은 그대로 kafka.js에서 TOPICS를 읽는다
export { TOPICS } from './topics.js';

// 정수 설정은 한 함수로 읽는다(QA-39 / T-225)
const TICKS_PARTITIONS = readIntSetting('KAFKA_TOPIC_PARTITIONS', 1);
const TOPIC_DEFINITIONS = topicDefinitions(TICKS_PARTITIONS);

// 토픽이 없으면 만든다. worker, Gateway, DB Sink가 시작할 때 각자 호출하므로 어느 쪽이 먼저 떠도 같은 설정으로 만들어진다.
// 이미 있으면 그대로 두고, 파티션 수가 설정과 다르면 경고만 남긴다 (파티션은 줄일 수 없어서 자동으로 바꾸지 않는다).
export async function ensureTopics() {
  const admin = kafka.admin();
  await admin.connect();
  try {
    try {
      // 없는 토픽만 만든다 (T-146). 이미 있는 토픽까지 요청하면 브로커 오류 응답이 ERROR 로그로 남아 진짜 오류가 묻힌다
      const existing = new Set(await admin.listTopics());
      const topics = TOPIC_DEFINITIONS.filter(definition => !existing.has(definition.topic));
      if (topics.length > 0) await admin.createTopics({ waitForLeaders: true, topics });
    } catch (error) {
      // 여러 서비스가 동시에 만들려고 하면 "이미 있음" 에러가 날 수 있다. 아래 메타데이터 확인으로 판단한다.
      console.warn(`createTopics: ${error instanceof Error ? error.message : String(error)}`);
    }

    const required = Object.values(TOPICS);
    const metadata = await admin.fetchTopicMetadata({ topics: required });
    const ticks = metadata.topics.find(topic => topic.name === TOPICS.ticks);
    if (!ticks || !required.every(name => metadata.topics.some(topic => topic.name === name))) {
      throw new Error('Kafka topics are missing after ensureTopics');
    }
    if (ticks.partitions.length !== TICKS_PARTITIONS) {
      console.warn(`Topic ${TOPICS.ticks} has ${ticks.partitions.length} partitions, configured ${TICKS_PARTITIONS}.`);
    }
    await reconcileTopicConfigs(admin, TOPIC_DEFINITIONS);
    return ticks.partitions.length;
  } finally {
    await admin.disconnect();
  }
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

// kafkajs의 ConfigResourceTypes는 ESM 이름 가져오기로 읽히지 않아(빌드 시험에서 확인) 값(TOPIC = 2)을 직접 쓴다
const TOPIC_RESOURCE: ConfigResourceTypes = 2;

// 이미 있는 토픽의 설정을 코드 값으로 맞춘다 (plan.md 6장 H-2 · QA-20, docs/Task_ORDER_2026-12.md T-232, BENCHMARK B-108).
// 예전에는 만들 때만 retention.ms를 정해, 예전 설정으로 만든 토픽은 코드와 값이 달라도 그대로였다.
// kafkajs alterConfigs는 증분 방식이 아니라 보내지 않은 동적 설정을 기본값으로 되돌리므로, 다른 토픽에는 관리 설정 4개를 전부 보낸다.
// 같은 값이면 보내지 않는다(worker·backend·db-sink가 동시에 불러도 결과가 같음). 실패해도 기동은 계속한다(오류 이름만 경고).
// 측정 줄 [kafka-topics]: 토픽 이름·설정 이름·숫자만 남긴다(메시지 내용·접속 정보 없음)
async function reconcileTopicConfigs(admin: Admin, definitions: readonly TopicDefinition[]) {
  let described: Awaited<ReturnType<Admin['describeConfigs']>>;
  try {
    described = await admin.describeConfigs({
      includeSynonyms: false,
      resources: definitions.map(definition => ({
        type: TOPIC_RESOURCE,
        name: definition.topic,
        configNames: [...MANAGED_TOPIC_CONFIGS],
      })),
    });
  } catch (error) {
    console.warn(`[kafka-topics] config check failed (${errorName(error)}); topics keep their current settings.`);
    return;
  }

  const currentByTopic = new Map<string, Record<string, string>>();
  for (const resource of described.resources) {
    const values: Record<string, string> = {};
    for (const entry of resource.configEntries) values[entry.configName] = entry.configValue;
    currentByTopic.set(resource.resourceName, values);
  }

  let changedTopics = 0;
  for (const definition of definitions) {
    const current = currentByTopic.get(definition.topic) ?? {};
    await logRetainedMessages(admin, definition.topic, Number(current['retention.ms']));
    const changes = configChanges(current, definition.configEntries);
    if (changes.length === 0) continue;
    try {
      await admin.alterConfigs({
        validateOnly: false,
        resources: [{ type: TOPIC_RESOURCE, name: definition.topic, configEntries: definition.configEntries }],
      });
      changedTopics += 1;
      const summary = changes.map(entry => `${entry.name} ${current[entry.name] ?? 'unset'} -> ${entry.value}`).join(', ');
      console.log(`[kafka-topics] ${definition.topic} updated: ${summary}`);
    } catch (error) {
      console.warn(`[kafka-topics] ${definition.topic} config update failed (${errorName(error)}).`);
    }
  }
  console.log(`[kafka-topics] config check done: ${changedTopics} of ${definitions.length} topics updated.`);
}

// 보관 중 메시지 수와, 지금 설정된 보관 기간이 지났는데 아직 남은 메시지 수 (B-108 측정, 파티션 합계)
async function logRetainedMessages(admin: Admin, topic: string, retentionMs: number) {
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) return;
  try {
    const offsets = await admin.fetchTopicOffsets(topic);
    const atCutoff = await admin.fetchTopicOffsetsByTimestamp(topic, Date.now() - retentionMs);
    let retained = 0;
    let expired = 0;
    for (const partition of offsets) {
      retained += Math.max(0, Number(partition.high) - Number(partition.low));
      const cutoff = atCutoff.find(entry => entry.partition === partition.partition)?.offset ?? '-1';
      expired += expiredMessageCount({ low: partition.low, high: partition.high, atCutoff: cutoff });
    }
    if (retained > 0) {
      console.log(`[kafka-topics] ${topic} retained=${retained} expired=${expired} (retention.ms=${retentionMs})`);
    }
  } catch (error) {
    console.warn(`[kafka-topics] ${topic} offset check failed (${errorName(error)}).`);
  }
}

// 브로커가 응답하는지 확인한다 (T-152). 프로듀서 전송이 실패한 상태에서만 health check가 부른다(평소에는 요청 없음)
export async function probeBroker() {
  const admin = kafka.admin({ retry: { retries: 0 } });
  await admin.connect();
  try {
    await admin.describeCluster();
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}

// 잘못된 메시지를 원본 그대로 DLQ에 보낸다 (docs/Task_ORDER.md T-13, D-19).
// 실패해도 예외를 던지지 않는다. 컨슈머가 같은 메시지에서 멈추지 않게 하기 위함.
// 원래 토픽에 맞는 DLQ로 보낸다. 대응표는 topics.ts의 TOPIC_PAIRS에서 만든다 (T-225)
// DLQ 전송 실패 (T-157): 메시지는 원래 토픽의 보관 기간 동안만 남으므로 알아챌 수 있어야 한다
const dlqSendFailedTotal = new Counter('kospi_dlq_send_failed_total', 'Messages that could not be sent to a DLQ, by source topic');

export async function sendToDlq(
  dlqProducer: Producer,
  source: { consumer: string; topic: string; partition: number; message: KafkaMessage; reason: string }
) {
  try {
    await dlqProducer.send({
      topic: dlqTopicFor(source.topic),
      messages: [{
        key: source.message.key,
        value: source.message.value,
        headers: {
          reason: source.reason,
          consumer: source.consumer,
          'source-topic': source.topic,
          'source-partition': String(source.partition),
          'source-offset': source.message.offset,
        },
      }],
    });
  } catch (error) {
    dlqSendFailedTotal.inc({ topic: source.topic });
    console.error(`Failed to send message to DLQ: ${error instanceof Error ? error.message : String(error)}`);
  }
}
