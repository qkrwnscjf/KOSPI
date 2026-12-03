// 보낸 수 ≤ 저장 수 품질 검사 시험 (plan.md 6.2 H-4, docs/Task_ORDER_2026-12.md T-235, BENCHMARK B-112)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalStoredVsSent } from '../src/infrastructure/sink/data-quality.js';

test('저장 수가 보낸 수와 같거나 많으면 문제 없음, 적으면 엔드포인트·날짜·저장/기대를 남김', () => {
  assert.deepEqual(evalStoredVsSent([
    { endpoint: '/idx/krx_dd_trd', day: '2026-12-01', expected: 20, stored: 20 },
    { endpoint: '/idx/kospi_dd_trd', day: '2026-12-01', expected: 1, stored: 2 },
    { endpoint: '/sto/stk_bydd_trd', day: '2026-12-01', expected: 1, stored: 1 },
    { endpoint: '/idx/drvprod_dd_trd', day: '2026-12-01', expected: 0, stored: 0 },
  ]), []);
  assert.deepEqual(evalStoredVsSent([
    { endpoint: '/idx/krx_dd_trd', day: '2026-12-02', expected: 20, stored: 19 },
    { endpoint: '/sto/ksq_bydd_trd', day: '2026-12-02', expected: 1, stored: 0 },
  ]), ['/idx/krx_dd_trd:2026-12-02:19/20', '/sto/ksq_bydd_trd:2026-12-02:0/1']);
});
