// 화면 공통 상수·상태 문구 시험 (plan.md FQA-08 · 16, docs/Task_ORDER.md T-221 · T-222, BENCHMARK B-93 · B-94)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CARD_FRAME, isLoadingText, realtimeClosedText, STATUS_TEXT, statusText } from '../src/lib/ui.ts'
import { marketBadge } from '../src/lib/marketHours.ts'

test('상태 문구: 준비 중·오류는 데이터와 상관없이, 불러오는 중·빈 데이터는 데이터가 없을 때만', () => {
  assert.equal(statusText('not_ready', false), STATUS_TEXT.notReady)
  assert.equal(statusText('error', false), STATUS_TEXT.error)
  assert.equal(statusText('loading', true), STATUS_TEXT.loading)
  assert.equal(statusText('loading', false), null, '이전 값이 있으면 그대로 보여 줌')
  assert.equal(statusText('loaded', true), STATUS_TEXT.empty)
  assert.equal(statusText('loaded', true, '이 날의 공시가 없습니다'), '이 날의 공시가 없습니다')
  assert.equal(statusText('loaded', false), null)
})

test('골격은 "불러오는 중"일 때만', () => {
  assert.equal(isLoadingText(STATUS_TEXT.loading), true)
  assert.equal(isLoadingText(STATUS_TEXT.error), false)
  assert.equal(isLoadingText(null), false)
})

// 실시간 탭 장 닫힘 안내 (T-261, R-22, D-123, BENCHMARK B-124). 배지는 카드와 같은 marketBadge로 만든다
test('실시간 탭: 장중이면 그래프, 휴장은 "휴장일입니다", 장 마감 · 장 시작 전은 "장이 마감되었습니다"', () => {
  assert.equal(realtimeClosedText(true, marketBadge(true, 'REGULAR')), null, '장중')
  assert.equal(realtimeClosedText(true, marketBadge(true, undefined)), null, '장 시간 + 소스 정보 없음 = 장중')
  assert.equal(realtimeClosedText(true, marketBadge(true, 'POST', true)), null, '특수 거래일 늘어난 시간 = 장중')
  assert.equal(realtimeClosedText(true, marketBadge(false, 'REGULAR')), STATUS_TEXT.marketClosed, '장 시간 밖')
  assert.equal(realtimeClosedText(true, marketBadge(true, 'PRE')), STATUS_TEXT.marketClosed, '장 시작 전')
  assert.equal(realtimeClosedText(true, marketBadge(true, 'POST')), STATUS_TEXT.marketClosed, '조기 폐장 등 장 마감')
  assert.equal(realtimeClosedText(true, marketBadge(true, 'CLOSED')), STATUS_TEXT.holiday, '휴장')
  assert.equal(STATUS_TEXT.marketClosed, '장이 마감되었습니다')
  assert.equal(STATUS_TEXT.holiday, '휴장일입니다')
})

test('장 닫힘 안내는 실시간 탭에만, 시장 정보가 없으면 없음', () => {
  assert.equal(realtimeClosedText(false, marketBadge(false, 'CLOSED')), null, '1일 ~ 1년 탭은 그대로 그래프')
  assert.equal(realtimeClosedText(false, marketBadge(true, 'CLOSED')), null)
  assert.equal(realtimeClosedText(true, null), null, '시장 정보 없는 카드')
})

test('카드 틀 한 곳: 테두리·배경·둥근 모서리·호버 빛', () => {
  for (const token of ['card-neon', 'rounded-xl', 'border', 'border-line', 'bg-surface']) {
    assert.ok(CARD_FRAME.split(' ').includes(token), token)
  }
})
