// 토픽별 장애 격리 (plan.md 6.2 H-3, docs/Task_ORDER_2026-12.md T-234, BENCHMARK B-111)
// db-sink는 컨슈머 하나로 토픽 9개를 읽는다. 브로커가 1대라 kafkajs의 가져오기(fetch)도 하나이고,
// 가져온 묶음이 모두 끝나야 다음을 가져온다(kafkajs consumer/fetcher.js). 그래서 묶음 처리 함수가 예외를 던지면
// 컨슈머 전체가 다시 시작되어, 한 API의 저장 실패가 모든 API의 저장을 멈췄다.
// 이제 저장에 실패한 토픽만 잠시 멈춘다(pause). 오프셋은 확정하지 않으므로 다시 열리면 같은 위치부터 다시 받는다(at-least-once 그대로).
// 멈추는 시간은 그 토픽이 연속으로 실패한 횟수에 따라 늘어난다. 한 번 성공하면 처음으로 돌아간다.

export const TOPIC_BACKOFF_BASE_MS = 5_000;
export const TOPIC_BACKOFF_MAX_MS = 120_000;

// 연속 실패 n번째(1부터)의 멈춤 시간: 5초, 10초, 20초 … 최대 2분
export function topicBackoffDelay(consecutiveFailures: number, baseMs = TOPIC_BACKOFF_BASE_MS, maxMs = TOPIC_BACKOFF_MAX_MS) {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 20));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

// kafkajs 자체 오류(그룹 재조정 등)는 컨슈머가 처리해야 하므로 멈추지 않고 그대로 던진다
export const isKafkaClientError = (error: unknown) =>
  typeof (error as { name?: unknown } | null)?.name === 'string' && (error as { name: string }).name.startsWith('KafkaJS');

export function createTopicBackoff(baseMs = TOPIC_BACKOFF_BASE_MS, maxMs = TOPIC_BACKOFF_MAX_MS) {
  const failures = new Map<string, number>();
  return {
    // 실패를 세고 이번에 멈출 시간을 돌려준다
    failed(topic: string) {
      const count = (failures.get(topic) ?? 0) + 1;
      failures.set(topic, count);
      return { count, delayMs: topicBackoffDelay(count, baseMs, maxMs) };
    },
    succeeded(topic: string) {
      failures.delete(topic);
    },
    failures: (topic: string) => failures.get(topic) ?? 0,
  };
}
