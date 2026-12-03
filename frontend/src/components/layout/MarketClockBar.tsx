import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'
import { appSecondClock, createClock } from '@/lib/sharedSource'
import { isKrxExtendedHour, isMarketOpen, marketBadge, nextSessionChange } from '@/lib/marketHours'
import { CLOCK_MARKETS, countdownText, localTime, type ClockMarket } from '@/lib/marketClock'
import { useLatestTick } from '@/hooks/useMarketData'
import { CurrentClock } from '@/components/layout/CurrentClock'

// 시장 시계 띠 (docs/Task_ORDER_2026-12.md T-241, D-105)
// 본문 맨 위 한 줄: 서울 · 도쿄 · 타이베이 · 뉴욕 · 24시간 시장의 열림/닫힘과 마감·개장까지 남은 시간.
// 장 상태는 카드 배지와 같은 규칙(marketBadge: 시간표 + 소스 장 상태, 공휴일은 휴장)이다. 점 색은 흑백만(D-54).
// 남은 시간은 분 단위라 30초 공유 시계로 다시 그린다(카드의 1초 시계와 따로). 새 REST 요청은 없다.

const halfMinuteClock = createClock(30_000)
const useHalfMinute = () => useSyncExternalStore(halfMinuteClock.subscribe, halfMinuteClock.getSnapshot)

// 현지 시각은 초 단위로 1초마다 (T-243). 카드와 같은 1초 공유 시계를 쓰고, 이 글자만 다시 그린다(칸 전체는 30초마다)
function LocalClock({ timeZone }: { timeZone: string }) {
  const now = useSyncExternalStore(appSecondClock.subscribe, appSecondClock.getSnapshot)
  return <span className="text-[10px] tabular-nums text-fg-muted">현지 {localTime(now, timeZone, true)}</span>
}

function MarketClockCell({ item, now }: { item: ClockMarket; now: number }) {
  // 공유 소켓으로 대표 지표의 최신 tick만 받는다(연결은 그대로 1개). 구독하면 서버가 마지막 값을 바로 보내 준다
  const tick = useLatestTick(item.symbol)
  const at = new Date(now)
  const timeOpen = isMarketOpen(item.market, at)
  const badge = marketBadge(timeOpen, tick?.marketState, item.market === 'krx' && isKrxExtendedHour(at))
  const changeAt = useMemo(() => nextSessionChange(item.market, new Date(now)), [item.market, now])
  const countdown = countdownText(badge.label, timeOpen, changeAt, now)
  const title = `${item.name} 정규장 ${item.hours}. 남은 시간은 시간표 기준이며 공휴일은 소스 장 상태로만 알 수 있습니다`

  return (
    <li
      title={title}
      className={cn(
        'flex min-w-[164px] flex-1 flex-col gap-0.5 rounded-lg border px-3 py-2',
        badge.open ? 'border-fg/25 bg-surface' : 'border-line bg-surface/60',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', badge.open ? 'bg-fg' : 'bg-fg-muted/50')} aria-hidden />
          {item.name}
        </span>
        {item.timeZone && <LocalClock timeZone={item.timeZone} />}
      </div>
      <div className="flex items-baseline gap-1.5 whitespace-nowrap">
        <span className={cn('text-[13px] font-semibold', badge.open ? 'text-fg' : 'text-fg-muted')}>{badge.label}</span>
        {countdown && <span className="text-[11px] tabular-nums text-fg-muted">{countdown}</span>}
      </div>
    </li>
  )
}

// 가로로 넘친 쪽(왼쪽·오른쪽)이 있는지. 스크롤·크기 변화 때 다시 잰다 (T-251, B-115 ④)
function useScrollEdges() {
  const ref = useRef<HTMLUListElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => {
      const left = element.scrollLeft > 1
      const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
      setEdges(previous => (previous.left === left && previous.right === right ? previous : { left, right }))
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => {
      element.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [])
  return { ref, edges }
}

// md 이상: 칸이 넘치면 다음 줄로(가려지는 칸 없음). md 미만: 가로 스크롤 + 넘친 쪽 흐림 + 키보드 초점(화살표로 스크롤) (T-251)
export function MarketClockBar() {
  const now = useHalfMinute()
  const { ref, edges } = useScrollEdges()
  return (
    <section aria-label="시장 시계" className="mt-4 flex w-full gap-2 lg:mt-6">
      <div className="relative min-w-0 flex-1">
        <ul
          ref={ref}
          tabIndex={edges.left || edges.right ? 0 : -1}
          aria-label="시장 시계 목록(옆으로 넘겨 더 보기)"
          className="no-scrollbar flex gap-2 overflow-x-auto rounded-lg md:flex-wrap md:overflow-visible"
        >
          {CLOCK_MARKETS.map(item => <MarketClockCell key={item.market} item={item} now={now} />)}
        </ul>
        {edges.left && <span className="pointer-events-none absolute inset-y-0 left-0 w-8 bg-gradient-to-r from-page to-transparent md:hidden" aria-hidden />}
        {edges.right && <span className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-page to-transparent md:hidden" aria-hidden />}
      </div>
      {/* 오른쪽 끝(화면 오른쪽 위): 현재 시각 초 단위 (T-243). 좁은 화면에서는 띠 스크롤과 겹치지 않게 md 이상만 */}
      <div className="hidden md:flex">
        <CurrentClock />
      </div>
    </section>
  )
}
