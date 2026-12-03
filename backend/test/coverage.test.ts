// 수집 커버리지 시험 (plan.md 6.2 H-6, docs/Task_ORDER_2026-12.md T-237, BENCHMARK B-114)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotCoverage } from '../src/infrastructure/sink/intraday-fill.js';
import { evalCoverage } from '../src/infrastructure/sink/data-quality.js';

const STEP = 5 * 60_000;
// 2026-12-02(수) 16:00 KST: 지난 24시간 안에 국내 장(09:00 ~ 15:30)이 한 번 들어 있음
const WED_1600_KST = Date.UTC(2026, 11, 2, 7, 0);
// 2026-12-06(일) 12:00 KST: 지난 24시간 동안 모든 시장이 닫혀 있음
const SUN_1200_KST = Date.UTC(2026, 11, 6, 3, 0);

const slots = (nowMs: number) => {
  const all: number[] = [];
  for (let slot = Math.ceil((nowMs - 24 * 3600_000) / STEP) * STEP; slot <= nowMs; slot += STEP) all.push(slot);
  return all;
};

test('열린 칸이 모두 있으면 100%, 하나도 없으면 0%', () => {
  const full = slotCoverage(slots(WED_1600_KST), 'krx', WED_1600_KST);
  assert.ok(full.open > 70, `open=${full.open}`);
  assert.equal(full.covered, full.open);
  assert.equal(slotCoverage([], 'krx', WED_1600_KST).covered, 0);
});

test('절반만 있으면 약 50%, 닫힌 칸은 세지 않음', () => {
  const half = slotCoverage(slots(WED_1600_KST).filter((_, index) => index % 2 === 0), 'krx', WED_1600_KST);
  assert.ok(Math.abs(half.covered - half.open / 2) <= 1, `covered=${half.covered}, open=${half.open}`);
  assert.equal(slotCoverage(slots(SUN_1200_KST), 'krx', SUN_1200_KST).open, 0);
});

test('검사 결과: 상태는 항상 ok(지표 전용), 장중 칸이 없으면 100과 no_open_slots', () => {
  const none = evalCoverage(new Map(), SUN_1200_KST);
  assert.deepEqual([none.status, none.observed, none.detail], ['ok', 100, ['no_open_slots']]);
  const empty = evalCoverage(new Map(), WED_1600_KST);
  assert.equal(empty.status, 'ok');
  assert.equal(empty.observed, 0);
  assert.ok(empty.detail.length > 0 && empty.detail.every(item => item.endsWith(':0%')));
});
