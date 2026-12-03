// 토픽별 장애 격리 시험 (plan.md 6.2 H-3, docs/Task_ORDER_2026-12.md T-234, BENCHMARK B-111)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTopicBackoff, isKafkaClientError, topicBackoffDelay, TOPIC_BACKOFF_MAX_MS } from '../src/infrastructure/sink/topic-backoff.js';

test('멈춤 시간은 연속 실패마다 두 배, 최대 2분', () => {
  assert.equal(topicBackoffDelay(1), 5_000);
  assert.equal(topicBackoffDelay(2), 10_000);
  assert.equal(topicBackoffDelay(5), 80_000);
  assert.equal(topicBackoffDelay(6), TOPIC_BACKOFF_MAX_MS);
  assert.equal(topicBackoffDelay(1_000), TOPIC_BACKOFF_MAX_MS);
});

test('토픽마다 따로 세고, 성공하면 처음으로 돌아감', () => {
  const backoff = createTopicBackoff();
  assert.deepEqual(backoff.failed('disclosures'), { count: 1, delayMs: 5_000 });
  assert.deepEqual(backoff.failed('disclosures'), { count: 2, delayMs: 10_000 });
  // 다른 토픽의 실패는 시세에 영향이 없다
  assert.equal(backoff.failures('market-ticks'), 0);
  assert.deepEqual(backoff.failed('market-ticks'), { count: 1, delayMs: 5_000 });
  backoff.succeeded('disclosures');
  assert.equal(backoff.failures('disclosures'), 0);
  assert.deepEqual(backoff.failed('disclosures'), { count: 1, delayMs: 5_000 });
});

test('kafkajs 자체 오류(재조정 등)는 멈추지 않고 컨슈머에 넘김', () => {
  const rebalance = Object.assign(new Error('rebalancing'), { name: 'KafkaJSProtocolError' });
  assert.equal(isKafkaClientError(rebalance), true);
  assert.equal(isKafkaClientError(Object.assign(new Error('x'), { code: '42P01' })), false);
  assert.equal(isKafkaClientError(null), false);
});
