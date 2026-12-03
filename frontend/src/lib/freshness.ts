// 카드 신선도 칩 (docs/Task_ORDER_2026-12.md T-240, BENCHMARK B-110, D-105)
// 카드의 숫자가 "지금 값"인지 한눈에 보이도록, 데이터 성격을 세 가지 중 하나로 정한다.
// - 실시간: 측정한 소스 지연이 1분 미만이거나 측정값이 없는 시세
// - 지연 N분: 소스가 늦게 주는 시세(장중 실측, T-162)
// - 일별 종가: 하루 1번 들어오는 값(KRX 일별 지수, T-67)
// 칩은 글자와 모양(채운 점 · 빈 원 · 네모)으로 함께 구분한다. 색은 쓰지 않는다(D-54: 색은 등락에만).
// 테스트할 수 있도록 React와 분리한 순수 함수다. 다른 모듈을 import하지 않는다(`@/` 별칭 없음).

// unknown: 지연 측정값(`/source-lags`)을 아직 받지 못했거나 받기에 실패함 (T-249, B-115). 범례에는 넣지 않는다
export type FreshnessKind = 'live' | 'delayed' | 'daily' | 'unknown'

// 지연 측정값을 받은 상태 (React Query: 받는 중 · 실패 · 받음)
export type LagLoadState = 'loading' | 'error' | 'loaded'

export interface Freshness {
  kind: FreshnessKind
  label: string
  description: string
}

// 사이드바 범례에도 같은 문장을 쓴다
export const FRESHNESS_DESCRIPTION: Record<FreshnessKind, string> = {
  live: '소스가 주는 즉시 받는 시세',
  delayed: '소스가 늦게 주는 시세(장중 실측 지연)',
  daily: '장 마감 뒤 하루 1번 들어오는 값',
  unknown: '소스 지연 측정값을 아직 받지 못함',
}

// 사이드바 폭(240px)에 맞춘 짧은 설명. 긴 설명은 마우스를 올리면 보인다
export const FRESHNESS_LEGEND: readonly { kind: FreshnessKind; label: string; hint: string }[] = [
  { kind: 'live', label: '실시간', hint: '바로 받음' },
  { kind: 'delayed', label: '지연 N분', hint: '소스가 늦게 줌' },
  { kind: 'daily', label: '일별 종가', hint: '하루 1번' },
]

// delayMinutes: sourceLag.ts delayBadgeMinutes의 결과(1분 미만이면 null)
// lagState: 지연 측정값을 받기 전·실패 때 지연 카드가 잠깐 '실시간'으로 보이던 문제(T-249)를 막는다. 일별 카드는 측정값과 무관
export function freshnessOf(daily: boolean, delayMinutes: number | null, lagState: LagLoadState = 'loaded'): Freshness {
  if (daily) return { kind: 'daily', label: '일별 종가', description: FRESHNESS_DESCRIPTION.daily }
  if (lagState === 'loading') return { kind: 'unknown', label: '지연 확인 중', description: FRESHNESS_DESCRIPTION.unknown }
  if (lagState === 'error') return { kind: 'unknown', label: '지연 정보 없음', description: '소스 지연 측정값을 받지 못함(실시간인지 알 수 없음)' }
  if (delayMinutes !== null) return { kind: 'delayed', label: `지연 ${delayMinutes}분`, description: FRESHNESS_DESCRIPTION.delayed }
  return { kind: 'live', label: '실시간', description: FRESHNESS_DESCRIPTION.live }
}
