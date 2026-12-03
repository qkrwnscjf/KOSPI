// 범위 막대·좌우 막대 (docs/Task_ORDER_2026-12.md T-245, 화면 아이디어 4 · 5 · 7)
// 테스트할 수 있도록 React와 분리한 순수 함수다. 다른 모듈을 import하지 않는다(`@/` 별칭 없음).

// 기간 최저~최고 사이에서 현재 값의 위치(0 ~ 100%). 시세 카드의 범위 막대(아이디어 4, 증시 자금 흐름 요약과 같은 표현)
export function rangePosition(values: readonly number[], current: number | null): { min: number; max: number; pct: number } | null {
  const finite = values.filter(value => Number.isFinite(value))
  if (finite.length < 2 || current === null || !Number.isFinite(current)) return null
  const min = Math.min(...finite, current)
  const max = Math.max(...finite, current)
  if (max === min) return { min, max, pct: 50 }
  return { min, max, pct: ((current - min) / (max - min)) * 100 }
}

// 0을 가운데 둔 좌우 막대의 위치(%). 양수는 가운데에서 오른쪽, 음수는 왼쪽으로 |value| / maxAbs × 50%
// (섹터 수익률 정렬 막대, 아이디어 5)
export function divergingBar(value: number | null, maxAbs: number): { left: number; width: number } {
  if (value === null || !Number.isFinite(value) || maxAbs <= 0) return { left: 50, width: 0 }
  const width = Math.min(1, Math.abs(value) / maxAbs) * 50
  return value >= 0 ? { left: 50, width } : { left: 50 - width, width }
}

// 상관계수 격자 칸의 명암 (아이디어 7): |r|이 클수록 진하다. 색이 아니라 명암이라 D-54(색은 등락에만)를 지킨다.
// dark: 칸이 진해서 글자를 배경색으로 바꿔야 하는지
export function correlationShade(r: number | null): { opacity: number; dark: boolean } {
  if (r === null || !Number.isFinite(r)) return { opacity: 0, dark: false }
  const strength = Math.min(1, Math.abs(r))
  const opacity = 0.06 + 0.74 * strength
  return { opacity, dark: opacity >= 0.5 }
}
