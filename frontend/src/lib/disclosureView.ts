// 공시·자본 이벤트 화면 정리 (docs/Task_ORDER_2026-12.md T-245, 화면 아이디어 6)
// 테스트할 수 있도록 React와 분리한 순수 함수다. 타입만 가져온다(`@/` 별칭 없음).
import type { DisclosureItem } from './disclosures'

// 속보를 접수일별로 묶는다. 들어온 순서(최신이 위)를 지킨다
export function groupByDate<T extends Pick<DisclosureItem, 'rceptDate'>>(items: readonly T[]): { date: string; items: T[] }[] {
  const groups: { date: string; items: T[] }[] = []
  for (const item of items) {
    const last = groups[groups.length - 1]
    if (last && last.date === item.rceptDate) last.items.push(item)
    else {
      const found = groups.find(group => group.date === item.rceptDate)
      if (found) found.items.push(item)
      else groups.push({ date: item.rceptDate, items: [item] })
    }
  }
  return groups
}

// 위아래 막대: 주주환원은 0 위(+), 희석·자사주 처분은 0 아래(−). 값은 억원, 표시할 때는 절댓값
export interface CapitalAmounts { dilution: number; shareholderReturn: number; treasuryDisposal: number }
export function divergingCapital(amounts: CapitalAmounts): CapitalAmounts {
  return {
    shareholderReturn: Math.abs(amounts.shareholderReturn),
    dilution: -Math.abs(amounts.dilution),
    treasuryDisposal: -Math.abs(amounts.treasuryDisposal),
  }
}
