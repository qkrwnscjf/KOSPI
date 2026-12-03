// 화면 아이디어 3 ~ 7 표시 도우미 시험 (docs/Task_ORDER_2026-12.md T-245, BENCHMARK B-110 ⑦)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advancerShareSeries } from '../src/lib/breadth.ts'
import { correlationShade, divergingBar, rangePosition } from '../src/lib/rangeBar.ts'
import { divergingCapital, groupByDate } from '../src/lib/disclosureView.ts'

test('3 상승 종목 비율 추이: 종목 수 0인 날은 빼고 평균', () => {
  const point = (time: number, advancers: number, stocks: number) => ({ time, advancers, decliners: 0, unchanged: 0, stocks, tradingValue: 0 })
  const { series, average } = advancerShareSeries([point(1, 50, 100), point(2, 0, 0), point(3, 30, 100)])
  assert.deepEqual(series, [{ time: 1, share: 50 }, { time: 3, share: 30 }])
  assert.equal(average, 40)
  assert.equal(advancerShareSeries([]).average, null)
})

test('4 범위 막대: 최저~최고 사이 위치, 현재 값이 범위 밖이면 범위를 넓힘, 값이 부족하면 없음', () => {
  assert.deepEqual(rangePosition([100, 200, 150], 150), { min: 100, max: 200, pct: 50 })
  assert.deepEqual(rangePosition([100, 200], 250), { min: 100, max: 250, pct: 100 })
  assert.deepEqual(rangePosition([100, 100], 100), { min: 100, max: 100, pct: 50 })
  assert.equal(rangePosition([100], 100), null)
  assert.equal(rangePosition([100, 200], null), null)
})

test('5 좌우 막대: 양수는 가운데에서 오른쪽, 음수는 왼쪽, 최대값이 반폭', () => {
  assert.deepEqual(divergingBar(5, 10), { left: 50, width: 25 })
  assert.deepEqual(divergingBar(-10, 10), { left: 0, width: 50 })
  assert.deepEqual(divergingBar(null, 10), { left: 50, width: 0 })
  assert.deepEqual(divergingBar(3, 0), { left: 50, width: 0 })
})

test('6 공시: 접수일별 묶음(순서 유지), 위아래 막대 부호', () => {
  const groups = groupByDate([{ rceptDate: '2026-12-02' }, { rceptDate: '2026-12-02' }, { rceptDate: '2026-12-01' }])
  assert.deepEqual(groups.map(group => [group.date, group.items.length]), [['2026-12-02', 2], ['2026-12-01', 1]])
  assert.deepEqual(divergingCapital({ dilution: 300, shareholderReturn: 120, treasuryDisposal: 40 }),
    { shareholderReturn: 120, dilution: -300, treasuryDisposal: -40 })
})

test('7 상관 격자 명암: |r|이 클수록 진하고, 부호는 명암에 영향 없음', () => {
  assert.equal(correlationShade(null).opacity, 0)
  assert.equal(correlationShade(0.9).opacity, correlationShade(-0.9).opacity)
  assert.ok(correlationShade(0.9).opacity > correlationShade(0.2).opacity)
})

// WCAG 상대 휘도·대비 (index.css 토큰 값). 칸 = 카드 면 위에 본문색(fg)을 opacity만큼 겹친 색, 글자 = 본문색
const channel = (value: number) => {
  const s = value / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}
const luminance = (rgb: readonly number[]) => 0.2126 * channel(rgb[0] ?? 0) + 0.7152 * channel(rgb[1] ?? 0) + 0.0722 * channel(rgb[2] ?? 0)
const contrast = (a: readonly number[], b: readonly number[]) => {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
const MODES = {
  light: { surface: [250, 250, 250], fg: [10, 10, 10] },
  dark: { surface: [10, 10, 10], fg: [237, 237, 237] },
}

test('7 상관 격자 글자 대비 (T-248, B-115 ①): |r| 0 ~ 1 전 구간, 라이트·다크 모두 4.5:1 이상, 명암은 단조 증가', () => {
  let previous = -1
  for (let i = 0; i <= 100; i++) {
    const { opacity } = correlationShade(i / 100)
    assert.ok(opacity >= previous)
    previous = opacity
    for (const [mode, { surface, fg }] of Object.entries(MODES)) {
      const cell = surface.map((value, k) => value * (1 - opacity) + (fg[k] ?? 0) * opacity)
      const ratio = contrast(cell, fg)
      assert.ok(ratio >= 4.5, `${mode} |r|=${i / 100} 대비 ${ratio.toFixed(2)}`)
    }
  }
})
