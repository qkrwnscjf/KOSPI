import { useSyncExternalStore } from 'react'
import { appSecondClock } from '@/lib/sharedSource'
import { formatClock, formatDate, formatWeekday } from '@/lib/format'

// 현재 시각 시계 (docs/Task_ORDER_2026-12.md T-243): 화면 오른쪽 위, 서울 시각을 초 단위로 1초마다.
// 카드의 "n초 전"과 같은 1초 공유 시계를 써서 타이머가 늘지 않고, 이 글자만 다시 그린다.
// 브라우저 시간대와 상관없이 서울 시각이다(lib/format.ts, T-215)
export function CurrentClock() {
  const now = useSyncExternalStore(appSecondClock.subscribe, appSecondClock.getSnapshot)
  return (
    <div
      className="flex shrink-0 flex-col items-end justify-center gap-0.5 rounded-lg border border-line bg-surface px-3 py-2"
      title="현재 시각 (서울, 1초마다 갱신)"
    >
      <span className="text-[10px] font-medium text-fg-muted">현재 시각 · KST</span>
      <time dateTime={new Date(now).toISOString()} className="text-[15px] font-semibold leading-tight tabular-nums text-fg">
        {formatClock(now)}
      </time>
      <span className="text-[10px] tabular-nums text-fg-muted">{formatDate(now, true)} ({formatWeekday(now)})</span>
    </div>
  )
}
