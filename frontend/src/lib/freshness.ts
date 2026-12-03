// 카드 신선도 칩 (docs/Task_ORDER_2026-12.md T-240, BENCHMARK B-110, D-105)
// 카드의 숫자가 "지금 값"인지 한눈에 보이도록, 데이터 성격을 세 가지 중 하나로 정한다.
// - 실시간: 측정한 소스 지연이 1분 미만이거나 측정값이 없는 시세
// - 지연 N분: 소스가 늦게 주는 시세(장중 실측, T-162)
// - 일별 종가: 하루 1번 들어오는 값(KRX 일별 지수, T-67)
// 칩은 글자와 모양(채운 점 · 빈 원 · 네모)으로 함께 구분한다. 색은 쓰지 않는다(D-54: 색은 등락에만).
// 테스트할 수 있도록 React와 분리한 순수 함수다. 다른 모듈을 import하지 않는다(`@/` 별칭 없음).

export type FreshnessKind = 'live' | 'delayed' | 'daily'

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
}

// 사이드바 폭(240px)에 맞춘 짧은 설명. 긴 설명은 마우스를 올리면 보인다
export const FRESHNESS_LEGEND: readonly { kind: FreshnessKind; label: string; hint: string }[] = [
  { kind: 'live', label: '실시간', hint: '바로 받음' },
  { kind: 'delayed', label: '지연 N분', hint: '소스가 늦게 줌' },
  { kind: 'daily', label: '일별 종가', hint: '하루 1번' },
]

// delayMinutes: sourceLag.ts delayBadgeMinutes의 결과(1분 미만이면 null)
export function freshnessOf(daily: boolean, delayMinutes: number | null): Freshness {
  if (daily) return { kind: 'daily', label: '일별 종가', description: FRESHNESS_DESCRIPTION.daily }
  if (delayMinutes !== null) return { kind: 'delayed', label: `지연 ${delayMinutes}분`, description: FRESHNESS_DESCRIPTION.delayed }
  return { kind: 'live', label: '실시간', description: FRESHNESS_DESCRIPTION.live }
}
