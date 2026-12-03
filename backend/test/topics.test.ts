// Kafka 토픽 정의 한 곳 시험 (plan.md QA-40 / P5-2 축소, docs/Task_ORDER.md T-225, BENCHMARK B-99)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  configChanges,
  dlqTopicFor,
  expiredMessageCount,
  MANAGED_TOPIC_CONFIGS,
  TOPIC_PAIRS,
  TOPICS,
  topicDefinitions,
} from '../src/infrastructure/topics.js';

const HOUR_MS = 3_600_000;
const MIB = 1024 * 1024;
const configOf = (definition: { configEntries: { name: string; value: string }[] }, name: string) =>
  Number(definition.configEntries.find(entry => entry.name === name)?.value);
const retentionOf = (definition: { configEntries: { name: string; value: string }[] }) => configOf(definition, 'retention.ms');

test('모든 토픽 이름이 정의 표에 정확히 한 번(원본 또는 DLQ로) 들어 있다 — 새 토픽을 표에 빠뜨리면 실패', () => {
  const inPairs = TOPIC_PAIRS.flatMap(pair => [pair.topic, pair.dlq]);
  assert.equal(new Set(inPairs).size, inPairs.length, '표 안에 중복 없음');
  assert.deepEqual([...inPairs].sort(), Object.values(TOPICS).sort());
  assert.equal(inPairs.length, 18);
});

test('원본은 자기 DLQ로 간다(이름 규칙 <원본>.dlq), 표에 없는 토픽은 시세 DLQ', () => {
  for (const pair of TOPIC_PAIRS) {
    assert.equal(dlqTopicFor(pair.topic), pair.dlq);
    assert.equal(pair.dlq, `${pair.topic}.dlq`);
  }
  assert.equal(dlqTopicFor(TOPICS.indexDaily), 'index-daily.dlq');
  assert.equal(dlqTopicFor(TOPICS.ingestionRuns), 'ingestion-runs.dlq');
  assert.equal(dlqTopicFor('unknown-topic'), TOPICS.dlq);
});

test('만들 토픽 목록: 18개, 시세 72시간·파티션 설정 적용, 나머지 원본과 DLQ는 7일·파티션 1 (T-232)', () => {
  const definitions = topicDefinitions(3);
  assert.equal(definitions.length, 18);
  assert.deepEqual(definitions.map(definition => definition.topic).sort(), Object.values(TOPICS).sort());
  for (const definition of definitions) {
    assert.equal(definition.replicationFactor, 1);
    assert.deepEqual(definition.configEntries.map(entry => entry.name), [...MANAGED_TOPIC_CONFIGS], definition.topic);
    if (definition.topic === TOPICS.ticks) {
      assert.equal(definition.numPartitions, 3);
      assert.equal(retentionOf(definition), 72 * HOUR_MS);
      assert.equal(configOf(definition, 'retention.bytes'), 1024 * MIB);
    } else {
      assert.equal(definition.numPartitions, 1, definition.topic);
      assert.equal(retentionOf(definition), 7 * 24 * HOUR_MS, definition.topic);
      assert.equal(configOf(definition, 'retention.bytes'), (definition.topic.endsWith('.dlq') ? 64 : 256) * MIB, definition.topic);
    }
  }
});

test('세그먼트가 보관 기간·용량 상한보다 작다 — 아니면 세그먼트가 닫히지 않아 보관·상한이 걸리지 않음 (T-232)', () => {
  for (const definition of topicDefinitions(1)) {
    assert.ok(configOf(definition, 'segment.ms') < retentionOf(definition), definition.topic);
    assert.ok(configOf(definition, 'segment.bytes') * 4 <= configOf(definition, 'retention.bytes'), definition.topic);
    assert.ok(configOf(definition, 'segment.bytes') < 2 ** 31, `${definition.topic}: segment.bytes는 int 범위`);
  }
});

test('configChanges: 같으면 없음, 다른 값만, 브로커에 없는 값은 다른 것으로 봄 (T-232)', () => {
  const desired = [
    { name: 'retention.ms', value: '259200000' },
    { name: 'retention.bytes', value: '1073741824' },
  ];
  assert.deepEqual(configChanges({ 'retention.ms': '259200000', 'retention.bytes': '1073741824' }, desired), []);
  assert.deepEqual(configChanges({ 'retention.ms': '86400000', 'retention.bytes': '1073741824' }, desired), [desired[0]]);
  assert.deepEqual(configChanges({ 'retention.ms': '259200000' }, desired), [desired[1]]);
  assert.deepEqual(configChanges({ 'retention.bytes': '-1', 'retention.ms': '86400000' }, desired), desired);
});

test('expiredMessageCount: 기간 지난 메시지 수, 그 뒤 메시지가 없으면(-1) 전부, 이상한 값은 0 (B-108 측정)', () => {
  assert.equal(expiredMessageCount({ low: '100', high: '500', atCutoff: '350' }), 250);
  assert.equal(expiredMessageCount({ low: '100', high: '500', atCutoff: '100' }), 0);
  assert.equal(expiredMessageCount({ low: '100', high: '500', atCutoff: '-1' }), 400);
  assert.equal(expiredMessageCount({ low: '100', high: '500', atCutoff: '900' }), 400);
  assert.equal(expiredMessageCount({ low: '0', high: '0', atCutoff: '-1' }), 0);
  assert.equal(expiredMessageCount({ low: 'x', high: '500', atCutoff: '1' }), 0);
});
