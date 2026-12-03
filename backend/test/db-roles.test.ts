// DB 역할 분리 시험 (plan.md 6.6, docs/Task_ORDER_2026-12.md T-252, BENCHMARK B-116)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dbPoolConfig, roleGrantStatements, ROLE_GRANTS, sessionRole } from '../src/infrastructure/db.js';

test('DB_ROLE은 허용한 두 역할만, 비우면 역할 없음, 다른 값은 기동 실패', () => {
  assert.equal(sessionRole({}), undefined);
  assert.equal(sessionRole({ DB_ROLE: '  ' }), undefined);
  assert.equal(sessionRole({ DB_ROLE: 'kospi_reader' }), 'kospi_reader');
  assert.equal(sessionRole({ DB_ROLE: ' kospi_writer ' }), 'kospi_writer');
  assert.throws(() => sessionRole({ DB_ROLE: 'postgres' }));
  assert.throws(() => sessionRole({ DB_ROLE: 'kospi_writer; DROP TABLE x' }));
});

test('역할을 주면 연결 시작 옵션으로만 넣고, 없으면 옵션이 없다(예전과 같음)', () => {
  assert.equal((dbPoolConfig({ DB_ROLE: 'kospi_reader' }) as { options?: string }).options, '-c role=kospi_reader');
  assert.equal('options' in dbPoolConfig({}), false);
});

test('writer는 종목 순위만 지울 수 있고, 덮어쓰기 표는 넣기 표의 일부, 원본 시세는 덮어쓰지 않음', () => {
  const writer = ROLE_GRANTS.kospi_writer;
  assert.deepEqual([...writer.delete], ['stock_rankings']);
  for (const table of writer.update) assert.ok((writer.insert as readonly string[]).includes(table), table);
  assert.equal((writer.update as readonly string[]).includes('market_ticks'), false);
});

test('권한 문장: TRUNCATE·DDL 권한 없음, reader는 읽기만, public에 표 만들기 회수', () => {
  const statements = roleGrantStatements();
  const grants = statements.filter(sql => sql.startsWith('GRANT'));
  assert.equal(grants.some(sql => /TRUNCATE|ALL PRIVILEGES|CREATE/.test(sql)), false);
  assert.equal(grants.filter(sql => sql.includes('kospi_reader')).every(sql => /^GRANT (SELECT|USAGE) /.test(sql)), true);
  assert.equal(grants.filter(sql => sql.startsWith('GRANT DELETE')).length, 1);
  assert.ok(statements.includes('REVOKE CREATE ON SCHEMA public FROM PUBLIC'));
});
