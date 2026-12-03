// DB 역할 분리를 실제 TimescaleDB로 확인 (plan.md 6.6, docs/Task_ORDER_2026-12.md T-252, BENCHMARK B-116 ②)
// 시험 DB(kospi_it)에 마이그레이션(19 포함)을 적용한 뒤, 운영과 같은 방식(연결 시작 옵션 `-c role=…`)으로 각 역할의 연결을 열어
// 적재에 필요한 일은 되고, 지우기·DDL·집계 재계산은 DB가 거부하는지 본다. 실제 DB(kospi)는 건드리지 않는다
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createTestDb, dropTestDb, type TestDb } from './it-db.js';

let db: TestDb | undefined;
before(async () => { db = await createTestDb(); });
after(async () => { await dropTestDb(db); });

async function asRole<T>(role: 'kospi_reader' | 'kospi_writer', run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
    options: `-c role=${role}`,
  });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

// 문장 결과: 성공이면 'ok', 실패면 SQLSTATE
const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
};

const TICK = `INSERT INTO market_ticks (time, symbol, category, price, change_rate, change_price)
  VALUES (now() - make_interval(days => $1), 'KOSPI', 'domestic', 2500, 0.1, 2.5) ON CONFLICT (symbol, time) DO NOTHING`;

test('writer: 적재에 필요한 일(넣기·덮어쓰기·종목 순위 교체·새 청크)은 되고, 지우기·DDL·집계 재계산·청크 삭제는 거부', async () => {
  const results = await asRole('kospi_writer', async client => {
    const role = (await client.query<{ role: string }>('SELECT current_user::text AS role')).rows[0]?.role;
    const allowed = {
      insert_tick: await outcome(client.query(TICK, [0])),
      insert_tick_new_chunk: await outcome(client.query(TICK, [10])),
      upsert_krx: await outcome(client.query(
        `INSERT INTO index_daily_krx (time, symbol, close, change_rate) VALUES (now(), 'KRX_100', 100, 1), (now() - INTERVAL '1 day', 'KRX_100', 99, 1)
         ON CONFLICT (symbol, time) DO UPDATE SET close = EXCLUDED.close`)),
      upsert_krx_again: await outcome(client.query(
        `INSERT INTO index_daily_krx (time, symbol, close, change_rate) SELECT time, symbol, close + 1, change_rate FROM index_daily_krx
         ON CONFLICT (symbol, time) DO UPDATE SET close = EXCLUDED.close`)),
      rankings_replace: await outcome((async () => {
        await client.query('BEGIN');
        await client.query(`DELETE FROM stock_rankings WHERE market = 'KOSPI' AND time = date_trunc('day', now())`);
        await client.query(`INSERT INTO stock_rankings (time, market, code, name, close, source) VALUES (date_trunc('day', now()), 'KOSPI', '005930', 'x', 1, 'krx')`);
        await client.query('COMMIT');
      })()),
      read_view: await outcome(client.query('SELECT count(*) FROM index_daily')),
    };
    await client.query('ROLLBACK').catch(() => undefined);
    const denied = {
      delete_ticks: await outcome(client.query('DELETE FROM market_ticks WHERE false')),
      truncate_ticks: await outcome(client.query('TRUNCATE market_ticks')),
      drop_table: await outcome(client.query('DROP TABLE market_flows')),
      create_table: await outcome(client.query('CREATE TABLE it_role_probe (id int)')),
      refresh_aggregate: await outcome(client.query(`CALL refresh_continuous_aggregate('market_5m', NULL, NULL)`)),
      drop_chunks: await outcome(client.query(`SELECT drop_chunks('market_ticks', older_than => INTERVAL '3 hours')`)),
      update_ticks: await outcome(client.query('UPDATE market_ticks SET price = price WHERE false')),
    };
    return { role, allowed, denied };
  });
  console.log(`[it-db-roles] writer ${JSON.stringify(results)}`);
  assert.equal(results.role, 'kospi_writer');
  for (const [name, value] of Object.entries(results.allowed)) assert.equal(value, 'ok', name);
  for (const [name, value] of Object.entries(results.denied)) assert.notEqual(value, 'ok', name);
  assert.equal(results.denied.delete_ticks, '42501');
  assert.equal(results.denied.truncate_ticks, '42501');
  assert.equal(results.denied.create_table, '42501');
});

test('reader: 표·뷰·집계는 읽고, 쓰기는 거부', async () => {
  const results = await asRole('kospi_reader', async client => ({
    role: (await client.query<{ role: string }>('SELECT current_user::text AS role')).rows[0]?.role,
    read_aggregate: await outcome(client.query('SELECT count(*) FROM market_5m')),
    read_view: await outcome(client.query('SELECT count(*) FROM index_daily')),
    read_ticks: await outcome(client.query('SELECT count(*) FROM market_ticks')),
    insert_tick: await outcome(client.query(TICK, [0])),
    update_krx: await outcome(client.query('UPDATE index_daily_krx SET close = close WHERE false')),
  }));
  console.log(`[it-db-roles] reader ${JSON.stringify(results)}`);
  assert.equal(results.role, 'kospi_reader');
  assert.equal(results.read_aggregate, 'ok');
  assert.equal(results.read_view, 'ok');
  assert.equal(results.read_ticks, 'ok');
  assert.equal(results.insert_tick, '42501');
  assert.equal(results.update_krx, '42501');
});
