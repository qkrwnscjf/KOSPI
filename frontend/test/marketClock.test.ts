// 시장 시계 띠 시험 (docs/Task_ORDER_2026-12.md T-241, BENCHMARK B-110)
// 2026년 12월: 뉴욕은 표준시(UTC−5), 서울·도쿄 UTC+9, 타이베이 UTC+8
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextSessionChange } from '../src/lib/marketHours.ts'
import { CLOCK_MARKETS, countdownText, formatCountdown, localTime } from '../src/lib/marketClock.ts'
import { formatClock, formatWeekday } from '../src/lib/format.ts'

const utc = (iso: string) => new Date(`${iso}Z`)
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 16))

test('국내 평일 장중 → 15:30 마감, 토요일 → 월요일 09:00 개장', () => {
  assert.equal(iso(nextSessionChange('krx', utc('2026-12-02T05:00'))), '2026-12-02T06:30') // 수 14:00 KST
  assert.equal(iso(nextSessionChange('krx', utc('2026-12-05T01:00'))), '2026-12-07T00:00') // 토 10:00 KST
})

test('특수 거래일(2026-11-19)은 16:30 마감', () => {
  assert.equal(iso(nextSessionChange('krx', utc('2026-11-19T06:45'))), '2026-11-19T07:30') // 목 15:45 KST
})

test('도쿄 점심 휴장 → 12:30 재개', () => {
  assert.equal(iso(nextSessionChange('tokyo', utc('2026-12-02T02:45'))), '2026-12-02T03:30') // 수 11:45 JST
})

test('금요일 뉴욕 마감 뒤: 미국 주식은 월요일 09:30, 24시간 시장은 일요일 18:00 (뉴욕)', () => {
  const fridayEvening = utc('2026-12-04T22:30') // 금 17:30 ET
  assert.equal(iso(nextSessionChange('us_equity', fridayEvening)), '2026-12-07T14:30')
  assert.equal(iso(nextSessionChange('global_24h', fridayEvening)), '2026-12-06T23:00')
  // 금요일 장중 24시간 시장 → 17:00 ET 마감
  assert.equal(iso(nextSessionChange('global_24h', utc('2026-12-04T15:00'))), '2026-12-04T22:00')
})

test('대만 장중 → 13:30 마감', () => {
  assert.equal(iso(nextSessionChange('taiwan', utc('2026-12-02T02:00'))), '2026-12-02T05:30') // 수 10:00 타이베이
})

test('조기 폐장 표가 있으면 그 시각에 마감, 기간 안에 바뀌지 않으면 null', () => {
  const early = { '2026-12-24': { close: 13 * 60 } }
  assert.equal(iso(nextSessionChange('us_equity', utc('2026-12-24T17:00'), undefined, early)), '2026-12-24T18:00')
  assert.equal(nextSessionChange('krx', utc('2026-12-02T05:00'), 10 * 60_000), null)
})

test('남은 시간 문구', () => {
  assert.equal(formatCountdown(45_000), '1분')
  assert.equal(formatCountdown(72 * 60_000), '1시간 12분')
  assert.equal(formatCountdown(60 * 60_000), '1시간')
  assert.equal(formatCountdown((2 * 24 + 15) * 60 * 60_000), '2일 15시간')
  const now = 0
  assert.equal(countdownText('장중', true, 30 * 60_000, now), '마감까지 30분')
  assert.equal(countdownText('장 마감', false, 90 * 60_000, now), '개장까지 1시간 30분')
  // 시간표와 소스가 다른 경우(공휴일·조기 폐장)는 남은 시간을 보이지 않음
  assert.equal(countdownText('휴장', true, 30 * 60_000, now), null)
  assert.equal(countdownText('장 마감', true, 30 * 60_000, now), null)
  assert.equal(countdownText('장중', true, null, now), null)
})

test('현지 시각과 시장 5개', () => {
  assert.equal(localTime(Date.UTC(2026, 11, 2, 5, 32), 'Asia/Seoul'), '14:32')
  assert.equal(localTime(Date.UTC(2026, 11, 2, 5, 32), 'America/New_York'), '00:32')
  // 초 단위 (T-243)
  assert.equal(localTime(Date.UTC(2026, 11, 2, 5, 32, 5), 'Asia/Seoul', true), '14:32:05')
  assert.equal(localTime(Date.UTC(2026, 11, 2, 5, 32, 5), 'America/New_York', true), '00:32:05')
  // 화면 오른쪽 위 현재 시각(서울): 초 단위 시각과 요일
  assert.equal(formatClock(Date.UTC(2026, 11, 2, 15, 0, 9)), '00:00:09') // 서울은 이미 12/3
  assert.equal(formatWeekday(Date.UTC(2026, 11, 2, 15, 0, 9)), '목')
  assert.equal(formatWeekday(Date.UTC(2026, 11, 2, 5, 0)), '수')
  assert.deepEqual(CLOCK_MARKETS.map(item => item.market), ['krx', 'tokyo', 'taiwan', 'us_equity', 'global_24h'])
})
