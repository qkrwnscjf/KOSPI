import { cn } from '@/lib/utils'
import type { FreshnessKind } from '@/lib/freshness'

// 카드 신선도 칩 (docs/Task_ORDER_2026-12.md T-240, D-105). 종류는 lib/freshness.ts가 정한다.
// 모양으로도 구분한다: 실시간 = 채운 점, 지연 = 빈 원, 일별 = 네모. 색은 흑백만(D-54)

export function FreshnessMark({ kind }: { kind: FreshnessKind }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block shrink-0',
        kind === 'live' && 'h-1.5 w-1.5 rounded-full bg-fg',
        kind === 'delayed' && 'h-2 w-2 rounded-full border-[1.5px] border-fg-muted',
        kind === 'daily' && 'h-1.5 w-1.5 rounded-[1px] bg-fg-muted',
        kind === 'unknown' && 'h-2 w-2 rounded-full border border-dashed border-fg-muted',
      )}
    />
  )
}

export function FreshnessChip({ kind, label, description }: { kind: FreshnessKind; label: string; description?: string }) {
  return (
    <span
      title={description}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded border px-1.5 text-[10px] font-medium leading-4 tabular-nums',
        kind === 'live' ? 'border-fg/25 text-fg' : 'border-line text-fg-muted',
      )}
    >
      <FreshnessMark kind={kind} />
      {label}
    </span>
  )
}
