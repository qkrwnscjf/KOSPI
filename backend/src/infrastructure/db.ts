import pg from 'pg';
import { Gauge } from './metrics.js';
import { safeLogText } from './http-json.js';

const { Pool, Client } = pg;

// 0 이상 정수 설정값. 없거나 숫자가 아니면 기본값
const readNonNegativeInt = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isNaN(parsed) || parsed < 0 ? fallback : parsed;
};

// 접속 정보 (연결마다 같음). 마이그레이션 전용 연결도 이 값을 쓴다
const connectionConfig = (env: Record<string, string | undefined> = process.env) => ({
  user: env.DB_USER || 'postgres',
  host: env.DB_HOST || 'localhost',
  database: env.DB_NAME || 'kospi',
  password: env.DB_PASSWORD || 'password',
  port: parseInt(env.DB_PORT || '5432', 10),
  keepAlive: true,
  // 연결 시간 제한 (plan.md QA-03 / P1-1, T-209). 0이면 DB가 응답하지 않을 때 연결을 끝없이 기다린다
  connectionTimeoutMillis: readNonNegativeInt(env.DB_CONNECT_TIMEOUT_MS, 10_000),
});

// DB 역할 (plan.md 6.6, docs/Task_ORDER_2026-12.md T-252, D-110, BENCHMARK B-116)
// DB_ROLE을 주면 서비스 연결이 시작 옵션 `-c role=<역할>`로 그 역할의 권한만 갖고 동작한다(backend = reader, db-sink = writer).
// 역할이 없거나 이름이 틀리면 연결 자체가 실패한다(권한이 넓은 채로 조용히 동작하지 않음). 비우면 예전처럼 접속 계정 권한.
// 접속 계정은 그대로라 코드가 SET ROLE로 되돌아가는 것까지 막지는 못한다: 실수(지우기·DDL·넓은 재계산)를 DB가 막는 장치다
export const DB_ROLES = ['kospi_reader', 'kospi_writer'] as const;
export type DbRole = (typeof DB_ROLES)[number];

export function sessionRole(env: Record<string, string | undefined> = process.env): DbRole | undefined {
  const value = (env.DB_ROLE ?? '').trim();
  if (value === '') return undefined;
  if (!(DB_ROLES as readonly string[]).includes(value)) throw new Error(`DB_ROLE must be one of ${DB_ROLES.join(', ')}`);
  return value as DbRole;
}

// 역할별 권한 표 (마이그레이션 19가 이 표로 GRANT 문장을 만든다. 시험이 범위를 확인한다)
// - reader: 모든 표·뷰·집계 SELECT만
// - writer: 모든 표 SELECT, 적재 표 INSERT, 같은 키를 덮어쓰는 표만 UPDATE, 날짜 단위로 통째 교체하는 종목 순위만 DELETE.
//   TRUNCATE·DDL 없음. 집계 재계산·청크 삭제·작업 조정은 db-sink 관리 연결(dbMaintenancePool)이 한다
export const ROLE_GRANTS = {
  kospi_writer: {
    insert: ['market_ticks', 'index_daily_krx', 'index_daily_yahoo', 'disclosures', 'market_breadth', 'stock_rankings',
      'market_flows', 'market_bars_fill', 'market_bars_fill_runs', 'ingestion_runs'],
    update: ['index_daily_krx', 'index_daily_yahoo', 'disclosures', 'market_breadth', 'market_flows', 'market_bars_fill_runs'],
    delete: ['stock_rankings'],
  },
} as const;

export function roleGrantStatements(): string[] {
  const writer = ROLE_GRANTS.kospi_writer;
  return [
    // 역할은 DB 클러스터 전체에 하나다(통합 시험 DB와 같이 씀). 이미 있으면 그대로 둔다. 로그인이 없어 비밀번호도 없다
    `DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kospi_reader') THEN CREATE ROLE kospi_reader NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kospi_writer') THEN CREATE ROLE kospi_writer NOLOGIN; END IF;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END
    $$`,
    // PostgreSQL 14는 모든 역할이 public에 표를 만들 수 있다(15부터 기본으로 막힘). 관리 계정(소유자)만 만들게 한다
    `REVOKE CREATE ON SCHEMA public FROM PUBLIC`,
    `GRANT USAGE ON SCHEMA public TO kospi_reader, kospi_writer`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA public TO kospi_reader, kospi_writer`,
    `GRANT INSERT ON ${writer.insert.join(', ')} TO kospi_writer`,
    `GRANT UPDATE ON ${writer.update.join(', ')} TO kospi_writer`,
    `GRANT DELETE ON ${writer.delete.join(', ')} TO kospi_writer`,
    // 앞으로 마이그레이션이 만드는 표는 두 역할이 바로 읽을 수 있게 한다(쓰기 권한은 표를 만들 때 이 표에 더함)
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO kospi_reader, kospi_writer`,
  ];
}

// 풀 설정 (시험할 수 있도록 함수로 분리, T-209)
// - 유휴 연결 유지 (docs/Task_ORDER.md T-32). pg의 기본값(10초)이면 60초 간격 조회마다 연결을 다시 맺는다.
//   0이면 유휴 연결을 닫지 않는다. 최대 연결 수(기본 10)는 그대로라 연결이 무한히 늘지는 않는다.
// - 문장 시간 제한(DB가 문장을 취소, 연결은 그대로 씀)과 응답 시간 제한(DB가 응답하지 않을 때 이쪽에서 포기).
//   기본은 둘 다 없음: db-sink의 과거 채우기·집계 다시 계산은 몇 분 걸릴 수 있다. backend REST만 compose에서 켠다 (QA-03)
export function dbPoolConfig(env: Record<string, string | undefined> = process.env) {
  const statementTimeout = readNonNegativeInt(env.DB_STATEMENT_TIMEOUT_MS, 0);
  const queryTimeout = readNonNegativeInt(env.DB_QUERY_TIMEOUT_MS, 0);
  const role = sessionRole(env);
  return {
    ...connectionConfig(env),
    idleTimeoutMillis: readNonNegativeInt(env.DB_POOL_IDLE_TIMEOUT_MS, 0),
    ...(statementTimeout > 0 ? { statement_timeout: statementTimeout } : {}),
    ...(queryTimeout > 0 ? { query_timeout: queryTimeout } : {}),
    // 역할 이름은 허용 목록의 고정값만 들어간다(sessionRole)
    ...(role ? { options: `-c role=${role}` } : {}),
  };
}

export const dbPool = new Pool(dbPoolConfig());

// 관리 연결 (T-252): 집계 재계산·청크 삭제·작업 조정·작업 상태/오류 조회처럼 소유자 권한이 필요한 일만 쓴다(db-sink).
// TimescaleDB는 재계산·청크 삭제를 소유자에게만 허용하고, 작업 오류도 소유자에게만 보여 준다.
// 역할을 쓰지 않으면(DB_ROLE 없음) 기존 풀을 그대로 써서 예전과 똑같이 동작한다. 연결은 처음 쓸 때 생기고 최대 2개
export const dbMaintenancePool = sessionRole() ? new Pool({ ...connectionConfig(), idleTimeoutMillis: 0, max: 2 }) : dbPool;

// 연결의 현재 역할과 권한 (기동 확인 줄 [db-role]). 역할 이름과 true/false만 돌려준다
export async function describeDbRole(pool: pg.Pool) {
  const { rows } = await pool.query<{ role: string; insert_ticks: boolean; delete_ticks: boolean; truncate_ticks: boolean; create_tables: boolean; owner_rights: boolean }>(
    `SELECT current_user::text AS role,
            has_table_privilege('market_ticks', 'INSERT') AS insert_ticks,
            has_table_privilege('market_ticks', 'DELETE') AS delete_ticks,
            has_table_privilege('market_ticks', 'TRUNCATE') AS truncate_ticks,
            has_schema_privilege('public', 'CREATE') AS create_tables,
            pg_has_role((SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'market_ticks'), 'USAGE') AS owner_rights`
  );
  const row = rows[0];
  return row ? { ...row, role: safeLogText(row.role, 40) } : null;
}

// DB 연결 오류 (plan.md QA-01 / P1-1, T-209, 결정 1 "프로세스 유지")
// DB가 재시작되면 쉬고 있던 연결이 57P01로 끊기며 풀이 'error'를 낸다. 받는 곳이 없으면 Node가 프로세스를 끝냈다(B-75 ④).
// 끊긴 연결은 풀이 버리고 다음 조회 때 새로 맺는다. 그동안 상태 점검 'db'(SELECT 1)는 실패해 unhealthy로 보인다.
// 로그는 오류 코드만 1분에 한 줄(주소·접속 정보·메시지는 남기지 않음)
const DB_ERROR_LOG_INTERVAL_MS = 60_000;
let lastDbErrorLogAt = 0;
let suppressedDbErrors = 0;

export const dbErrorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,20}$/.test(code) ? code : 'unknown';
};

export function logDbConnectionError(source: string, error: unknown, now = Date.now()) {
  if (now - lastDbErrorLogAt < DB_ERROR_LOG_INTERVAL_MS) {
    suppressedDbErrors += 1;
    return false;
  }
  console.warn(`[db] ${source} connection error (${dbErrorCode(error)})${suppressedDbErrors > 0 ? `, ${suppressedDbErrors} more since last log` : ''}; the pool reconnects on the next query`);
  lastDbErrorLogAt = now;
  suppressedDbErrors = 0;
  return true;
}

dbPool.on('error', error => { logDbConnectionError('idle client', error); });
if (dbMaintenancePool !== dbPool) dbMaintenancePool.on('error', error => { logDbConnectionError('maintenance idle client', error); });

// 연결을 빌려 여러 문장을 실행할 때(트랜잭션 등) 쓴다 (T-209).
// 빌린 동안 연결이 끊기면 'error'를 받아 기록하고, 돌려줄 때 그 연결을 버린다(풀에 다시 넣지 않음)
export async function withDbClient<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken = error;
    logDbConnectionError('checked-out client', error);
  };
  client.on('error', onError);
  try {
    return await run(client);
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
}

// 버전별 스키마 마이그레이션 (docs/Task_ORDER.md T-15 ~ T-18)
// 실행한 버전은 schema_migrations에 기록되어 한 번만 실행된다.
// 연속 집계(continuous aggregate) 관련 문장은 트랜잭션 안에서 실행할 수 없어서 문장 단위로 실행한다.
// cleanup: 지난 표를 지우는 정리용 마이그레이션 (plan.md QA-06 / P1-7, T-211). 실패해도 기동은 계속하고 기록하지 않아 다음 기동에 다시 시도한다.
// 정리용은 다른 마이그레이션의 전제 조건이 되면 안 된다(뒤 마이그레이션은 정리용 실패와 상관없이 실행된다)
export interface Migration {
  version: number;
  name: string;
  statements: string[];
  cleanup?: boolean;
}

// 일별 표 청크 간격 (T-253, D-111). 새 청크에만 적용된다(기존 청크는 보관 정책이 지울 때까지 그대로).
// 품질 검사 보관 한계(data-quality.ts RETENTION_LIMITS, 1년 + 31일)가 이 값과 맞는지는 시험(aggregate-retention.test.ts)이 확인한다
export const DAILY_TABLE_CHUNK_DAYS = { market_breadth: 30, market_flows: 30, index_daily_krx: 30, index_daily_yahoo: 30 } as const;

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'base schema (market_ticks hypertable)',
    statements: [
      `CREATE TABLE IF NOT EXISTS market_ticks (
        time TIMESTAMPTZ NOT NULL,
        symbol TEXT NOT NULL,
        category TEXT NOT NULL,
        price DOUBLE PRECISION NOT NULL,
        change_rate DOUBLE PRECISION NOT NULL,
        change_price DOUBLE PRECISION NOT NULL,
        volume BIGINT
      )`,
      `SELECT create_hypertable('market_ticks', 'time', if_not_exists => TRUE)`,
    ],
  },
  {
    version: 2,
    name: 'T-18 reset, T-15 unique (symbol, time), T-16 hierarchical aggregates, T-17 retention',
    statements: [
      // T-18 (D-22, 2026-10-16 사용자 승인): 중복·잘못된 심볼·0값이 섞인 기존 데이터를 삭제한다.
      // 이 마이그레이션은 한 번만 실행되므로 이후 기동에서는 데이터를 지우지 않는다.
      `TRUNCATE market_ticks`,
      // T-15: 같은 심볼·시각의 중복을 막는다. 심볼별 시간 범위 조회 인덱스도 겸한다 (P-14).
      `CREATE UNIQUE INDEX IF NOT EXISTS market_ticks_symbol_time_key ON market_ticks (symbol, time)`,
      // T-17: 원본은 몇 시간만 보관하므로 청크를 작게 잡아 바로 지울 수 있게 한다 (D-02).
      `SELECT set_chunk_time_interval('market_ticks', INTERVAL '1 hour')`,
      // T-16 (D-23): 원본 → 5분 → 1시간 → 1일 계층형 집계.
      // 1일 봉을 원본에서 바로 만들면, 원본이 3시간 뒤 지워진 상태에서 갱신할 때 하루치 봉이 망가진다.
      `CREATE MATERIALIZED VIEW IF NOT EXISTS market_5m
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '5 minutes', time) AS bucket,
              symbol,
              first(price, time) AS open,
              max(price) AS high,
              min(price) AS low,
              last(price, time) AS close,
              count(*) AS ticks
       FROM market_ticks
       GROUP BY time_bucket(INTERVAL '5 minutes', time), symbol
       WITH NO DATA`,
      `CREATE MATERIALIZED VIEW IF NOT EXISTS market_1h
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket,
              symbol,
              first(open, bucket) AS open,
              max(high) AS high,
              min(low) AS low,
              last(close, bucket) AS close,
              sum(ticks) AS ticks
       FROM market_5m
       GROUP BY time_bucket(INTERVAL '1 hour', bucket), symbol
       WITH NO DATA`,
      `CREATE MATERIALIZED VIEW IF NOT EXISTS market_1d
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '1 day', bucket) AS bucket,
              symbol,
              first(open, bucket) AS open,
              max(high) AS high,
              min(low) AS low,
              last(close, bucket) AS close,
              sum(ticks) AS ticks
       FROM market_1h
       GROUP BY time_bucket(INTERVAL '1 day', bucket), symbol
       WITH NO DATA`,
      // 갱신 정책: 각 집계는 바로 아래 단계가 보관하는 범위 안에서만 다시 계산한다.
      `SELECT add_continuous_aggregate_policy('market_5m',
         start_offset => INTERVAL '2 hours', end_offset => INTERVAL '5 minutes',
         schedule_interval => INTERVAL '1 minute', if_not_exists => true)`,
      `SELECT add_continuous_aggregate_policy('market_1h',
         start_offset => INTERVAL '2 days', end_offset => INTERVAL '1 hour',
         schedule_interval => INTERVAL '5 minutes', if_not_exists => true)`,
      `SELECT add_continuous_aggregate_policy('market_1d',
         start_offset => INTERVAL '7 days', end_offset => INTERVAL '1 day',
         schedule_interval => INTERVAL '1 hour', if_not_exists => true)`,
      // T-17 보관 정책: 원본 3시간(5분 봉 갱신 범위 2시간보다 길게, D-02), 집계 1년(매일 이동, D-01).
      `SELECT add_retention_policy('market_ticks', drop_after => INTERVAL '3 hours', if_not_exists => true)`,
      `SELECT add_retention_policy('market_5m', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      `SELECT add_retention_policy('market_1h', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      `SELECT add_retention_policy('market_1d', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 3,
    name: 'T-31 recreate aggregates with larger chunk intervals (5m: 7 days, 1h/1d: 30 days)',
    statements: [
      // T-31 (D-26, D-27, 2026-10-17 사용자 승인): 청크 간격은 새 청크에만 적용되므로 집계를 다시 만든다.
      // 지워진 집계 데이터는 과거 데이터 채우기(버전 2)가 다시 채운다. 의존 관계 때문에 1일 → 1시간 → 5분 순서로 지운다.
      `DROP MATERIALIZED VIEW IF EXISTS market_1d`,
      `DROP MATERIALIZED VIEW IF EXISTS market_1h`,
      `DROP MATERIALIZED VIEW IF EXISTS market_5m`,
      `CREATE MATERIALIZED VIEW market_5m
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '5 minutes', time) AS bucket,
              symbol,
              first(price, time) AS open,
              max(price) AS high,
              min(price) AS low,
              last(price, time) AS close,
              count(*) AS ticks
       FROM market_ticks
       GROUP BY time_bucket(INTERVAL '5 minutes', time), symbol
       WITH NO DATA`,
      setAggregateChunkInterval('market_5m', '7 days'),
      `CREATE MATERIALIZED VIEW market_1h
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket,
              symbol,
              first(open, bucket) AS open,
              max(high) AS high,
              min(low) AS low,
              last(close, bucket) AS close,
              sum(ticks) AS ticks
       FROM market_5m
       GROUP BY time_bucket(INTERVAL '1 hour', bucket), symbol
       WITH NO DATA`,
      setAggregateChunkInterval('market_1h', '30 days'),
      `CREATE MATERIALIZED VIEW market_1d
       WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
       SELECT time_bucket(INTERVAL '1 day', bucket) AS bucket,
              symbol,
              first(open, bucket) AS open,
              max(high) AS high,
              min(low) AS low,
              last(close, bucket) AS close,
              sum(ticks) AS ticks
       FROM market_1h
       GROUP BY time_bucket(INTERVAL '1 day', bucket), symbol
       WITH NO DATA`,
      setAggregateChunkInterval('market_1d', '30 days'),
      // 집계를 지우면 갱신·보관 정책도 함께 지워지므로 다시 등록한다 (값은 마이그레이션 2와 같음).
      `SELECT add_continuous_aggregate_policy('market_5m',
         start_offset => INTERVAL '2 hours', end_offset => INTERVAL '5 minutes',
         schedule_interval => INTERVAL '1 minute', if_not_exists => true)`,
      `SELECT add_continuous_aggregate_policy('market_1h',
         start_offset => INTERVAL '2 days', end_offset => INTERVAL '1 hour',
         schedule_interval => INTERVAL '5 minutes', if_not_exists => true)`,
      `SELECT add_continuous_aggregate_policy('market_1d',
         start_offset => INTERVAL '7 days', end_offset => INTERVAL '1 day',
         schedule_interval => INTERVAL '1 hour', if_not_exists => true)`,
      `SELECT add_retention_policy('market_5m', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      `SELECT add_retention_policy('market_1h', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      `SELECT add_retention_policy('market_1d', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 4,
    name: 'T-48 run raw retention every hour (was 1 day)',
    statements: [
      // T-48 (BENCHMARK B-22): 원본 보관 작업의 기본 주기가 1일이라, 원본이 목표(3시간)보다 최대 하루 넘게 남았다(실측 약 25시간).
      // 주기를 1시간으로 줄이고 바로 한 번 실행되게 한다. 데이터를 지우는 기준(3시간)은 그대로이고, 집계 보관(1년)은 1일 주기 그대로다.
      `SELECT alter_job(job_id, schedule_interval => INTERVAL '1 hour', next_start => now())
       FROM timescaledb_information.jobs
       WHERE proc_name = 'policy_retention' AND hypertable_name = 'market_ticks'`,
    ],
  },
  {
    version: 5,
    name: '11단계 A investor_flows (market net buy by investor type)',
    statements: [
      // 증시 자금 흐름 (docs/Task_ORDER.md 11단계 A, D-47, D-53). 기존 테이블은 건드리지 않는다.
      // 시장별로 한 시점의 외국인·기관계·개인 순매수(백만원). 장중 잠정치는 분 단위, 확정치(B단계)는 같은 키를 덮어쓴다.
      `CREATE TABLE IF NOT EXISTS investor_flows (
        time TIMESTAMPTZ NOT NULL,
        market TEXT NOT NULL,
        foreign_net DOUBLE PRECISION NOT NULL,
        institution_net DOUBLE PRECISION NOT NULL,
        individual_net DOUBLE PRECISION NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL
      )`,
      // 하루 수백 행 수준이라 청크는 7일
      `SELECT create_hypertable('investor_flows', 'time', chunk_time_interval => INTERVAL '7 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS investor_flows_market_time_key ON investor_flows (market, time)`,
      `SELECT add_retention_policy('investor_flows', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 6,
    name: 'T-67 index_daily (KRX daily indices), 12단계 disclosures (DART)',
    statements: [
      // KRX 일별 지수 (docs/Task_ORDER.md T-67, D-60). 기존 테이블·집계는 건드리지 않는다.
      // 하루 1개 값이라 원본(market_ticks, 3시간 보관)·집계와 섞지 않는다. 섞으면 지난 날짜 버킷을 다시 계산할 때
      // 다른 지표의 원본이 이미 지워져 있어 집계가 망가질 수 있다(저장 불변 조건).
      `CREATE TABLE IF NOT EXISTS index_daily (
        time TIMESTAMPTZ NOT NULL,
        symbol TEXT NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        change_rate DOUBLE PRECISION NOT NULL,
        change_price DOUBLE PRECISION,
        source TEXT NOT NULL
      )`,
      `SELECT create_hypertable('index_daily', 'time', chunk_time_interval => INTERVAL '90 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS index_daily_symbol_time_key ON index_daily (symbol, time)`,
      `SELECT add_retention_policy('index_daily', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      // DART 공시 (12단계 T-76, D-59). 개인 이름(제출인)은 저장하지 않는다. 금액이 없으면 NULL.
      `CREATE TABLE IF NOT EXISTS disclosures (
        rcept_date DATE NOT NULL,
        rcept_no TEXT NOT NULL,
        corp_code TEXT NOT NULL,
        stock_code TEXT NOT NULL,
        corp_name TEXT NOT NULL,
        report_name TEXT NOT NULL,
        event_group TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        is_correction BOOLEAN NOT NULL,
        amount DOUBLE PRECISION,
        market TEXT NOT NULL,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `SELECT create_hypertable('disclosures', 'rcept_date', chunk_time_interval => INTERVAL '30 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS disclosures_rcept_key ON disclosures (rcept_no, rcept_date)`,
      `CREATE INDEX IF NOT EXISTS disclosures_group_date_idx ON disclosures (event_group, rcept_date DESC)`,
      `SELECT add_retention_policy('disclosures', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 7,
    name: 'T-106 market_breadth (advancers / decliners / trading value per market per day)',
    statements: [
      // 시장 폭·거래대금 (docs/Task_ORDER.md T-106, D-67). 기존 테이블·집계는 건드리지 않는다.
      // 시장별 하루 1행(종목 행은 저장하지 않음). 기준 시각은 KRX 일별 지수와 같은 15:30 KST.
      `CREATE TABLE IF NOT EXISTS market_breadth (
        time TIMESTAMPTZ NOT NULL,
        market TEXT NOT NULL,
        advancers INTEGER NOT NULL,
        decliners INTEGER NOT NULL,
        unchanged INTEGER NOT NULL,
        stocks INTEGER NOT NULL,
        trading_value DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL
      )`,
      // 1년에 약 500행이라 청크 하나로 충분
      `SELECT create_hypertable('market_breadth', 'time', chunk_time_interval => INTERVAL '365 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS market_breadth_market_time_key ON market_breadth (market, time)`,
      `SELECT add_retention_policy('market_breadth', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 8,
    name: 'T-113 stock_rankings (top 100 by gain / loss / trading value / market cap per market per day)',
    statements: [
      // 종목 순위 (docs/Task_ORDER.md T-113, D-72). 기존 테이블·집계는 건드리지 않는다.
      // 시장·날짜마다 4가지 순위의 상위 100개(합쳐 최대 400행). 순위에 들지 않으면 그 순위 칸은 NULL.
      // 기준 시각은 시장 폭과 같은 15:30 KST. 하루에 최대 약 800행, 1년 약 20만 행(추정)이라 청크 30일.
      `CREATE TABLE IF NOT EXISTS stock_rankings (
        time TIMESTAMPTZ NOT NULL,
        market TEXT NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        change_rate DOUBLE PRECISION,
        trading_value DOUBLE PRECISION,
        market_cap DOUBLE PRECISION,
        rank_gain SMALLINT,
        rank_loss SMALLINT,
        rank_value SMALLINT,
        rank_cap SMALLINT,
        source TEXT NOT NULL
      )`,
      `SELECT create_hypertable('stock_rankings', 'time', chunk_time_interval => INTERVAL '30 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS stock_rankings_market_code_time_key ON stock_rankings (market, code, time)`,
      `CREATE INDEX IF NOT EXISTS stock_rankings_market_time_idx ON stock_rankings (market, time DESC)`,
      `SELECT add_retention_policy('stock_rankings', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 9,
    name: '11단계 B′ T-97 market_flows (KOFIA daily market fund statistics, one row per metric per day)',
    statements: [
      // 증시 자금 흐름 일별 통계 (docs/Task_ORDER.md 11단계 B′ T-95 ~ T-97, D-44, D-65). 기존 테이블은 건드리지 않는다.
      // 지표·날짜·값의 긴 형식: 응답 필드가 바뀌거나 늘어도 스키마를 바꾸지 않는다. metric은 '<데이터셋>.<응답 필드 이름>'.
      // 기준 시각은 KRX 일별 값과 같은 15:30 KST. 하루 수십 행이라 청크 365일.
      `CREATE TABLE IF NOT EXISTS market_flows (
        time TIMESTAMPTZ NOT NULL,
        metric TEXT NOT NULL,
        value DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL
      )`,
      `SELECT create_hypertable('market_flows', 'time', chunk_time_interval => INTERVAL '365 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS market_flows_metric_time_key ON market_flows (metric, time)`,
      `SELECT add_retention_policy('market_flows', drop_after => INTERVAL '1 year', if_not_exists => true)`,
    ],
  },
  {
    version: 10,
    name: 'T-151 market_bars_fill (Yahoo 5m/1h closes for periods with no aggregate)',
    statements: [
      // 1일·1주 그래프 공백 채우기 (docs/Task_ORDER.md T-151). 기존 테이블·집계는 건드리지 않는다.
      // 집계에 넣으면 원본이 지워진 구간을 다시 계산할 때 다른 지표의 집계가 지워지므로(저장 불변 조건) 따로 두고, History API가 집계에 없는 시각만 이어 붙인다.
      // 시각은 집계 버킷과 같은 경계다. 가장 긴 1주 그래프에 맞춰 8일 보관한다. 지표당 하루 최대 300행 정도(추정)라 청크 1일.
      `CREATE TABLE IF NOT EXISTS market_bars_fill (
        time TIMESTAMPTZ NOT NULL,
        symbol TEXT NOT NULL,
        resolution TEXT NOT NULL,
        close DOUBLE PRECISION NOT NULL,
        source TEXT NOT NULL
      )`,
      `SELECT create_hypertable('market_bars_fill', 'time', chunk_time_interval => INTERVAL '1 day', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS market_bars_fill_key ON market_bars_fill (symbol, resolution, time)`,
      `SELECT add_retention_policy('market_bars_fill', drop_after => INTERVAL '8 days', if_not_exists => true)`,
    ],
  },
  {
    version: 11,
    name: 'T-151 market_bars_fill_runs (last Yahoo bar fetch per symbol and resolution)',
    statements: [
      // 지표·해상도마다 Yahoo 봉을 마지막으로 받은 시각. 그때 이미 끝난 빈 칸은 Yahoo에도 없는 칸이라 재시작해도 다시 받지 않는다(B-58). 최대 54행.
      `CREATE TABLE IF NOT EXISTS market_bars_fill_runs (
        symbol TEXT NOT NULL,
        resolution TEXT NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (symbol, resolution)
      )`,
    ],
  },
  {
    version: 12,
    name: 'T-122 split index_daily by API (index_daily_krx, index_daily_yahoo), keep the old table, read through a view',
    statements: [
      // D-87: 품질관리를 위해 일별 값을 API별 표로 나눈다. 같은 날의 KRX·Yahoo 값을 함께 둘 수 있어 DB에서 대조할 수 있다.
      // 옛 표는 지우지 않고 index_daily_legacy로 남긴다(삭제는 검증 뒤 사용자 승인으로). 읽는 쪽은 같은 이름의 뷰를 그대로 쓴다.
      // ingested_at: DB에 들어온 시각. 옮겨 온 행은 실제 시각을 알 수 없어 NULL이다.
      ...['index_daily_krx', 'index_daily_yahoo'].flatMap(table => [
        `CREATE TABLE IF NOT EXISTS ${table} (
          time TIMESTAMPTZ NOT NULL,
          symbol TEXT NOT NULL,
          close DOUBLE PRECISION NOT NULL CHECK (close > 0),
          change_rate DOUBLE PRECISION NOT NULL,
          change_price DOUBLE PRECISION,
          ingested_at TIMESTAMPTZ DEFAULT now()
        )`,
        `SELECT create_hypertable('${table}', 'time', chunk_time_interval => INTERVAL '90 days', if_not_exists => TRUE)`,
        `CREATE UNIQUE INDEX IF NOT EXISTS ${table}_symbol_time_key ON ${table} (symbol, time)`,
        `SELECT add_retention_policy('${table}', drop_after => INTERVAL '1 year', if_not_exists => true)`,
      ]),
      // 복사·이름 변경·뷰 생성을 한 문장(한 트랜잭션)으로 한다. 중간에 실패하면 모두 취소되고 다음 기동에서 다시 시도한다.
      `DO $$
      BEGIN
        IF to_regclass('public.index_daily_legacy') IS NULL THEN
          INSERT INTO index_daily_krx (time, symbol, close, change_rate, change_price, ingested_at)
            SELECT time, symbol, close, change_rate, change_price, NULL FROM index_daily WHERE source = 'krx'
            ON CONFLICT (symbol, time) DO NOTHING;
          INSERT INTO index_daily_yahoo (time, symbol, close, change_rate, change_price, ingested_at)
            SELECT time, symbol, close, change_rate, change_price, NULL FROM index_daily WHERE source = 'yahoo'
            ON CONFLICT (symbol, time) DO NOTHING;
          ALTER TABLE index_daily RENAME TO index_daily_legacy;
          -- 같은 날짜가 양쪽에 있으면 거래소 값(KRX)을 쓴다. 지금까지의 규칙("KRX 행은 Yahoo 값으로 바꾸지 않음")과 같다
          CREATE VIEW index_daily AS
            SELECT time, symbol, close, change_rate, change_price, 'krx'::text AS source, ingested_at FROM index_daily_krx
            UNION ALL
            SELECT y.time, y.symbol, y.close, y.change_rate, y.change_price, 'yahoo'::text AS source, y.ingested_at
            FROM index_daily_yahoo y
            WHERE NOT EXISTS (SELECT 1 FROM index_daily_krx k WHERE k.symbol = y.symbol AND k.time = y.time);
        END IF;
      END
      $$`,
    ],
  },
  {
    version: 13,
    name: 'T-118 ingestion_runs (one row per collection run)',
    statements: [
      // 수집 실행 기록. URL·키·오류 원문은 넣지 않는다(형식 검사는 shared/ingestion-runs.ts). 하루 약 2,500행(추정)이라 30일 보관.
      `CREATE TABLE IF NOT EXISTS ingestion_runs (
        started_at TIMESTAMPTZ NOT NULL,
        finished_at TIMESTAMPTZ NOT NULL,
        run_id UUID NOT NULL,
        source TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        target_from DATE,
        target_to DATE,
        received INTEGER NOT NULL,
        sent INTEGER NOT NULL,
        dropped_total INTEGER NOT NULL,
        dropped JSONB NOT NULL,
        status TEXT NOT NULL,
        error_kind TEXT,
        source_total INTEGER,
        covered INTEGER
      )`,
      `SELECT create_hypertable('ingestion_runs', 'started_at', chunk_time_interval => INTERVAL '7 days', if_not_exists => TRUE)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ingestion_runs_key ON ingestion_runs (run_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS ingestion_runs_source_idx ON ingestion_runs (source, started_at DESC)`,
      `SELECT add_retention_policy('ingestion_runs', drop_after => INTERVAL '30 days', if_not_exists => true)`,
    ],
  },
  {
    version: 14,
    name: 'T-119 dq_results (scheduled data quality check results)',
    statements: [
      // 품질 검사 결과. 검사 1개당 1행(15분마다 약 30행, 하루 약 2,900행 추정)이라 30일 보관.
      `CREATE TABLE IF NOT EXISTS dq_results (
        checked_at TIMESTAMPTZ NOT NULL,
        dataset TEXT NOT NULL,
        check_name TEXT NOT NULL,
        status TEXT NOT NULL,
        observed DOUBLE PRECISION NOT NULL,
        expected DOUBLE PRECISION,
        detail JSONB NOT NULL
      )`,
      `SELECT create_hypertable('dq_results', 'checked_at', chunk_time_interval => INTERVAL '7 days', if_not_exists => TRUE)`,
      `CREATE INDEX IF NOT EXISTS dq_results_check_idx ON dq_results (dataset, check_name, checked_at DESC)`,
      `SELECT add_retention_policy('dq_results', drop_after => INTERVAL '30 days', if_not_exists => true)`,
    ],
  },
  {
    version: 15,
    name: 'T-164 drop investor_flows (no collector ever wrote to it)',
    cleanup: true,
    statements: [
      // 투자자별 흐름 표 (마이그레이션 5). 보내는 수집기가 없어 항상 비어 있었고(2026-11-07 행 0 확인), 읽고 쓰는 코드는 T-164에서 지웠다.
      // 2026-11-07 사용자 승인("지워도 영향 없으면 정리"). 비어 있을 때만 지운다. 행이 있으면 그대로 두어 데이터가 사라지지 않게 한다.
      // 하이퍼테이블을 지우면 그 표의 보관 작업도 함께 지워진다.
      `DO $$
      BEGIN
        IF to_regclass('public.investor_flows') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM investor_flows) THEN
          DROP TABLE investor_flows;
        END IF;
      END
      $$`,
    ],
  },
  {
    version: 16,
    name: 'T-173 drop index_daily_legacy (pre-split daily table, replaced by index_daily_krx / index_daily_yahoo in migration 12)',
    cleanup: true,
    statements: [
      // 2026-11-17 사용자 승인("index_daily_legacy 삭제"). 마이그레이션 12 뒤로 이 표에는 아무도 쓰지 않았고, 읽는 쪽은 뷰 index_daily를 쓴다.
      // 지우기 전에 보관 기간(1년) 안의 모든 행이 출처별 새 표에 같은 (symbol, time)으로 있는지 확인한다. 값은 보지 않는다(공식 종가 보정·KRX 정정으로 바뀔 수 있음).
      // 1년보다 오래된 행은 표마다 보관 작업 시각이 달라 한쪽에만 남아 있을 수 있어 보지 않는다.
      // 빠진 행이 있으면 오류로 멈춘다: 이 마이그레이션은 기록되지 않고 표도 그대로 남아(데이터 손실 없음) backend 기동 로그에 건수가 나온다.
      // 정리용이라 실패해도 backend는 뜨고 다음 기동에 다시 시도한다 (T-211)
      `DO $$
      DECLARE missing bigint;
      BEGIN
        IF to_regclass('public.index_daily_legacy') IS NOT NULL THEN
          SELECT count(*) INTO missing FROM index_daily_legacy l
          WHERE l.time >= now() - INTERVAL '1 year'
            AND NOT (
              (l.source = 'krx' AND EXISTS (SELECT 1 FROM index_daily_krx k WHERE k.symbol = l.symbol AND k.time = l.time))
              OR (l.source = 'yahoo' AND EXISTS (SELECT 1 FROM index_daily_yahoo y WHERE y.symbol = l.symbol AND y.time = l.time))
            );
          IF missing > 0 THEN
            RAISE EXCEPTION 'index_daily_legacy not dropped: % rows within 1 year are missing from the split tables', missing;
          END IF;
          DROP TABLE index_daily_legacy;
        END IF;
      END
      $$`,
    ],
  },
  {
    version: 17,
    name: 'T-239 delete the 4 Saturday-dated US rate rows (2026-11-28) in index_daily_yahoo',
    cleanup: true,
    statements: [
      // 2026-12-02 사용자 승인("11/28 토요일 4행 일괄삭제"). QA-46: 11/27(금, 조기 폐장일) 봉이 서울 날짜 표식 때문에 11/28(토)로 저장된 행.
      // T-239 수정 뒤 11/27 행은 따로 들어왔고, 이 4행은 다시 생기지 않는다. 지우는 대상은 정확히 이 4개 지표의 서울 날짜 11/28 Yahoo 행뿐이다.
      // 대상이 4행보다 많으면(예상과 다르면) 지우지 않고 오류로 멈춘다: 기록되지 않아 표는 그대로 남고, 기동 로그에 건수가 나온다
      `DO $$
      DECLARE matched bigint;
      BEGIN
        SELECT count(*) INTO matched FROM index_daily_yahoo
        WHERE symbol IN ('US10Y', 'US13W', 'US5Y', 'US30Y')
          AND time >= TIMESTAMPTZ '2026-11-28 00:00:00+09' AND time < TIMESTAMPTZ '2026-11-29 00:00:00+09';
        IF matched > 4 THEN
          RAISE EXCEPTION 'expected at most 4 rows on 2026-11-28, found %; nothing deleted', matched;
        END IF;
        DELETE FROM index_daily_yahoo
        WHERE symbol IN ('US10Y', 'US13W', 'US5Y', 'US30Y')
          AND time >= TIMESTAMPTZ '2026-11-28 00:00:00+09' AND time < TIMESTAMPTZ '2026-11-29 00:00:00+09';
        RAISE NOTICE 'migration 17 deleted % rows', matched;
      END
      $$`,
    ],
  },
  {
    version: 18,
    name: 'T-236 shorten aggregate retention to what the screens use (market_5m 7 days, market_1h 30 days)',
    // 정책만 바꾸는 단계라 뒤 마이그레이션의 전제가 아니다. 실패해도 REST를 멈추지 않고 다음 기동에 다시 시도한다(그동안 보관이 길 뿐, retention_overdue가 알림)
    cleanup: true,
    statements: [
      // plan.md 6.2 H-5, BENCHMARK B-113. 2026-12-03 사용자 지시("백엔드 작업 전부 일괄")로 진행하는 되돌릴 수 없는 삭제:
      // 보관 작업이 다음에 돌 때 7일보다 오래된 5분 봉, 30일보다 오래된 1시간 봉이 지워진다. 1일 봉(market_1d)은 1년 그대로.
      // 화면은 5분 봉을 1일 그래프(24시간)에만, 1시간 봉을 1주 그래프(7일)에만 쓴다.
      // 계층 불변 조건(AGGREGATE_RETENTION 시험): 5분 보관(7일) > 1시간 집계의 갱신 범위(2일), 1시간 보관(30일) > 1일 집계의 갱신 범위(7일).
      // 그래야 위 단계가 다시 계산할 때 이미 지워진 아래 단계 구간을 읽지 않는다(지운 구간을 다시 계산하면 위 단계 봉이 지워짐, B-101).
      // 정책만 바꾸는 문장이라 데이터를 직접 지우지 않으며, 실패하면 기록되지 않고 다음 기동에 다시 시도한다
      `SELECT remove_retention_policy('market_5m', if_exists => true)`,
      `SELECT add_retention_policy('market_5m', drop_after => INTERVAL '7 days', if_not_exists => true)`,
      `SELECT remove_retention_policy('market_1h', if_exists => true)`,
      `SELECT add_retention_policy('market_1h', drop_after => INTERVAL '30 days', if_not_exists => true)`,
      // 새 보관 작업을 바로 한 번 실행되게 한다(마이그레이션 4와 같은 방식). 주기(1일)는 그대로
      `SELECT alter_job(j.job_id, next_start => now())
       FROM timescaledb_information.jobs j
       JOIN timescaledb_information.continuous_aggregates ca
         ON ca.materialization_hypertable_schema = j.hypertable_schema AND ca.materialization_hypertable_name = j.hypertable_name
       WHERE j.proc_name = 'policy_retention' AND ca.view_name IN ('market_5m', 'market_1h')`,
    ],
  },
  {
    version: 19,
    name: 'T-252 DB roles kospi_reader / kospi_writer (least privilege for REST and the DB sink)',
    // 필수: 서비스가 DB_ROLE로 이 역할을 쓰면 역할이 있어야 연결된다. 데이터는 바꾸지 않고 역할·권한만 만든다(되돌리기: plan.md 6.6.6)
    statements: roleGrantStatements(),
  },
  {
    version: 20,
    name: 'T-253 daily tables chunk interval 30 days (market_breadth, market_flows, index_daily_krx, index_daily_yahoo)',
    // 정리용: 뒤 마이그레이션의 전제가 아니고 같은 값을 다시 넣어도 결과가 같다. 실패해도 기동은 계속하고 다음 기동에 다시 시도한다.
    // 새 청크부터 적용된다. 데이터를 옮기거나 지우지 않는다(D-111). 보관 기간(1년)은 그대로
    cleanup: true,
    statements: Object.entries(DAILY_TABLE_CHUNK_DAYS).map(
      ([table, days]) => `SELECT set_chunk_time_interval('${table}', INTERVAL '${days} days')`
    ),
  },
];

// 집계 보관·갱신 범위 (H-5, T-236). 마이그레이션 2 · 3 · 18의 값과 같아야 하고, 시험이 계층 불변 조건을 확인한다
export const AGGREGATE_RETENTION = {
  market_5m: { retentionDays: 7, refreshStartOffsetDays: 2 / 24 },
  market_1h: { retentionDays: 30, refreshStartOffsetDays: 2 },
  market_1d: { retentionDays: 365, refreshStartOffsetDays: 7 },
} as const;

// 집계의 실제 저장 테이블(materialization hypertable)을 찾아 청크 간격을 바꾼다 (T-31).
// 데이터가 들어가기 전에 호출해야 모든 청크가 새 간격으로 만들어진다.
function setAggregateChunkInterval(view: string, interval: string) {
  return `DO $$
    DECLARE target regclass;
    BEGIN
      SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name)::regclass
        INTO STRICT target
        FROM timescaledb_information.continuous_aggregates
        WHERE view_name = '${view}';
      PERFORM set_chunk_time_interval(target, INTERVAL '${interval}');
    END
  $$`;
}

// 필수 마이그레이션 번호(정리용 제외). db-sink는 backend가 이 번호를 모두 적용한 뒤에 시작한다 (waitForSchema, T-191, T-211)
export const REQUIRED_MIGRATION_VERSIONS = MIGRATIONS.filter(migration => !migration.cleanup).map(migration => migration.version);
// 마이그레이션 잠금 번호 (plan.md QA-06 / P1-7, T-190). 프로젝트에서 이 값만 쓴다
const MIGRATION_LOCK_ID = 7_302_026;

// 기록되지 않은 정리용 마이그레이션 수 (T-211). 0이 아니면 backend 기동 로그에 번호·오류 코드가 있다
const cleanupPending = new Gauge('kospi_db_cleanup_migrations_pending', 'Cleanup migrations that failed at startup and will be retried on the next start (T-211)');

type QueryOnly = { query: (sql: string, params?: unknown[]) => Promise<unknown> };
export interface MigrationResult { applied: number[]; pendingCleanup: { version: number; code: string }[] }

// 아직 적용하지 않은 마이그레이션을 차례로 실행한다 (시험할 수 있도록 분리, T-211)
// 필수 마이그레이션이 실패하면 예외(backend는 스키마 없이 뜨지 않는다). 정리용이 실패하면 기록하지 않고 다음으로 넘어간다
export async function applyMigrations(client: QueryOnly, migrations: Migration[], alreadyApplied: Set<number>): Promise<MigrationResult> {
  const result: MigrationResult = { applied: [], pendingCleanup: [] };
  for (const migration of migrations) {
    if (alreadyApplied.has(migration.version)) continue;
    console.log(`Applying DB migration ${migration.version}: ${migration.name}`);
    try {
      for (const statement of migration.statements) {
        await client.query(statement);
      }
    } catch (error) {
      if (!migration.cleanup) throw error;
      const code = dbErrorCode(error);
      result.pendingCleanup.push({ version: migration.version, code });
      // 메시지는 마이그레이션이 만든 문장(예: 빠진 행 수)일 수 있어 길이를 줄이고 제어 문자를 지워 남긴다
      console.warn(`DB cleanup migration ${migration.version} failed (${code}): ${safeLogText(error instanceof Error ? error.message : 'unexpected_error', 160)}; not recorded, retried on the next start`);
      continue;
    }
    await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [migration.version, migration.name]);
    result.applied.push(migration.version);
    console.log(`DB migration ${migration.version} applied.`);
  }
  return result;
}

// 두 프로세스가 동시에 마이그레이션을 실행하지 않도록 세션 잠금(advisory lock)을 건다 (QA-06 / P1-7, T-190).
// 연속 집계 문장은 트랜잭션 안에서 실행할 수 없어 트랜잭션 잠금 대신 세션 잠금을 쓰고, 끝나면(실패해도) 푼다.
// 마이그레이션은 시간 제한 없는 전용 연결로 한다 (T-209): backend 풀에는 REST용 문장 시간 제한이 걸릴 수 있다
export const initDB = async () => {
  const client = new Client(connectionConfig());
  client.on('error', error => { logDbConnectionError('migration client', error); });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS timescaledb;');
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);

      const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations');
      const result = await applyMigrations({ query: (sql, params) => client.query(sql, params) }, MIGRATIONS, new Set(rows.map(row => row.version)));
      cleanupPending.set({}, result.pendingCleanup.length);

      const extension = await client.query<{ extversion: string }>(
        "SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'"
      );
      const pending = result.pendingCleanup.length > 0 ? `, cleanup pending: ${result.pendingCleanup.map(item => item.version).join(', ')}` : '';
      console.log(`TimescaleDB schema ready (extension ${extension.rows[0]?.extversion ?? 'unknown'}, migrations up to ${MIGRATIONS.length}${pending}).`);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
};

// 필수 번호가 모두 적용됐는지 (T-211). 정리용은 남아 있어도 된다
export const schemaReady = (applied: number[], required = REQUIRED_MIGRATION_VERSIONS) => {
  const set = new Set(applied);
  return required.every(version => set.has(version));
};

// 스키마 준비 기다리기 (plan.md QA-35 / P1-5, T-191)
// 예전에는 db-sink가 backend healthy를 기다렸고, backend healthy에는 Gateway 컨슈머 그룹 참여까지 들어 있어
// 실시간 경로가 늦으면 저장 경로(db-sink)도 시작하지 못했다. 이제 db-sink는 스키마(필수 마이그레이션)만 직접 확인한다.
// 정리용 마이그레이션이 실패해 남아 있어도 기다리지 않는다 (T-211).
// 읽기 전용 조회만 하고, 시간 안에 준비되지 않으면 예외(→ 종료 코드 1, 재시작 정책이 다시 띄움)
export async function waitForSchema(required = REQUIRED_MIGRATION_VERSIONS, timeoutMs = 5 * 60_000, intervalMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'not checked';
  while (Date.now() < deadline) {
    try {
      const { rows } = await dbPool.query<{ version: number }>('SELECT version FROM schema_migrations');
      const applied = rows.map(row => row.version);
      if (schemaReady(applied, required)) return Math.max(...required);
      lastReason = `${applied.length} migrations applied`;
    } catch (error) {
      // 표가 아직 없거나 DB가 막 뜨는 중
      lastReason = `query failed (${dbErrorCode(error)})`;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`DB schema not ready within ${Math.round(timeoutMs / 1000)}s (need migrations up to ${Math.max(...required)}; ${lastReason})`);
}
