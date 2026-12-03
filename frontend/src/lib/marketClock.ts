// 시장 시계 띠 (docs/Task_ORDER_2026-12.md T-241, BENCHMARK B-110, D-105)
// 본문 위 한 줄에 5개 시장의 열림/닫힘과 마감·개장까지 남은 시간을 보여 준다. 새 요청 없이 브라우저의 장 시간 표(marketHours.ts)와
// 이미 공유 소켓으로 받는 대표 지표의 소스 장 상태만 쓴다.
// 테스트할 수 있도록 React와 분리한 순수 모듈이다. 타입만 가져온다(`@/` 별칭 없음).
import type { MarketBadgeLabel, MarketId } from './marketHours'

export interface ClockMarket {
  market: MarketId
  name: string
  hours: string
  // 공휴일 판단용 대표 지표(소스 장 상태 marketState를 tick으로 받음)
  symbol: string
  // 현지 시각을 보여 줄 시간대. 24시간 시장은 없음
  timeZone: string | null
}

export const CLOCK_MARKETS: readonly ClockMarket[] = [
  { market: 'krx', name: '서울', hours: '09:00 ~ 15:30', symbol: 'KOSPI', timeZone: 'Asia/Seoul' },
  { market: 'tokyo', name: '도쿄', hours: '09:00 ~ 11:30, 12:30 ~ 15:30', symbol: 'NIKKEI', timeZone: 'Asia/Tokyo' },
  { market: 'taiwan', name: '타이베이', hours: '09:00 ~ 13:30', symbol: 'TAIEX', timeZone: 'Asia/Taipei' },
  { market: 'us_equity', name: '뉴욕', hours: '09:30 ~ 16:00', symbol: 'SP500', timeZone: 'America/New_York' },
  { market: 'global_24h', name: '24시간 시장', hours: '일 18:00 ~ 금 17:00 (뉴욕)', symbol: 'USD/KRW', timeZone: null },
]

// 남은 시간 → "45분" / "1시간 12분" / "2일 15시간". 1분 미만은 "1분"(분 단위로 올림)
export function formatCountdown(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  if (minutes < 60) return `${minutes}분`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes > 0 ? `${hours}시간 ${restMinutes}분` : `${hours}시간`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours > 0 ? `${days}일 ${restHours}시간` : `${days}일`
}

// 남은 시간 문구. 장중이면 마감까지, 시간표상 닫혀 있으면 개장까지.
// 휴장(공휴일)·장 시작 전처럼 시간표와 소스가 다를 때는 시간표 기준 시각이 틀릴 수 있어 쓰지 않는다
export function countdownText(label: MarketBadgeLabel, timeOpen: boolean, changeAt: number | null, now: number): string | null {
  if (changeAt === null) return null
  if (label === '장중') return `마감까지 ${formatCountdown(changeAt - now)}`
  if (label === '장 마감' && !timeOpen) return `개장까지 ${formatCountdown(changeAt - now)}`
  return null
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>()

// 현지 시각 "14:32", withSeconds면 "14:32:05" (T-243)
export function localTime(now: number, timeZone: string, withSeconds = false): string {
  const key = `${timeZone}|${withSeconds ? 's' : 'm'}`
  let formatter = timeFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' as const } : {}), hourCycle: 'h23',
    })
    timeFormatters.set(key, formatter)
  }
  return formatter.format(now)
}
