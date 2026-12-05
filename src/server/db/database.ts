import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { isUuid } from '../domain/pagination';
import { migrations } from './migrations';

/** The only thing services may do with the database: run parameterized SQL. */
export interface Queryable {
  query<Row>(sql: string, params?: readonly unknown[]): Promise<Row[]>;
}

/**
 * Database access is only possible through one of three doors, and each door
 * opens a transaction with a fixed role:
 *
 *   tenant(workspaceId)  role app_tenant, fenced to that one workspace by
 *                        row-level security
 *   directory()          role app_directory, for sign-in and token lookup
 *   admin                the owner connection, for migrations, seeding and tests
 *
 * Request-handling code receives a Database and can only reach tenant data by
 * naming a workspace, so "forgot the WHERE workspace_id" is not a possible bug.
 */
export interface Database {
  tenant<T>(workspaceId: string, work: (q: Queryable) => Promise<T>): Promise<T>;
  directory<T>(work: (q: Queryable) => Promise<T>): Promise<T>;
  readonly admin: Queryable;
  close(): Promise<void>;
}

interface PgExecutor {
  // The row type is asserted by the caller: SQL results cannot be inferred.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  query<Row>(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
  exec(sql: string): Promise<unknown>;
}

function asQueryable(executor: PgExecutor): Queryable {
  return {
    async query<Row>(sql: string, params: readonly unknown[] = []) {
      const result = await executor.query<Row>(sql, [...params]);
      return result.rows;
    },
  };
}

/** What migrations and the three doors need from a connection, embedded or server. */
interface Connection extends PgExecutor {
  transaction<T>(work: (tx: PgExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function migrate(conn: Connection): Promise<void> {
  await conn.exec(
    'create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())',
  );
  const applied = await conn.query<{ id: string }>('select id from schema_migrations');
  const done = new Set(applied.rows.map((row) => row.id));
  for (const migration of migrations) {
    if (done.has(migration.id)) continue;
    await conn.transaction(async (tx) => {
      await tx.exec(migration.sql);
      await tx.query('insert into schema_migrations (id) values ($1)', [migration.id]);
    });
  }
}

function isServerUrl(location: string): boolean {
  return location.startsWith('postgres://') || location.startsWith('postgresql://');
}

/** A pooled connection to a Postgres server, shaped like PGlite's API. */
function serverConnection(url: string): Connection {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const executor = (client: pg.Pool | pg.PoolClient): PgExecutor => ({
    // Same assertion as PgExecutor: the caller names the row type.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
    async query<Row>(sql: string, params: unknown[] = []) {
      const result = await client.query(sql, params);
      return { rows: result.rows as Row[] };
    },
    exec: (sql) => client.query(sql),
  });
  return {
    ...executor(pool),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await work(executor(client));
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function embeddedConnection(dataDir: string): Promise<Connection> {
  const db = dataDir === 'memory' ? new PGlite() : new PGlite(dataDir);
  await db.waitReady;
  return db;
}

/**
 * On a managed Postgres server the owner is not a superuser, unlike the embedded
 * database, so it gets the two things a superuser has implicitly: membership in
 * the restricted roles (to switch to them), and access to the tables whose row
 * security is forced (used by the security-definer lookup functions). The
 * restricted roles stay fenced exactly as before.
 */
async function grantOwnerAccess(conn: Connection): Promise<void> {
  await conn.exec('grant app_tenant, app_directory to current_user');
  await conn.exec(`
    do $$
    declare t text;
    begin
      for t in
        select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relforcerowsecurity
      loop
        if not exists (
          select 1 from pg_policies
          where schemaname = 'public' and tablename = t and policyname = 'owner_full_access'
        ) then
          execute format(
            'create policy owner_full_access on %I for all to %I using (true) with check (true)',
            t, current_user);
        end if;
      end loop;
    end $$`);
}

/**
 * Opens the database and brings the schema up to date.
 * @param location a folder for embedded Postgres files, "memory" for a throwaway
 *   embedded database, or a postgres:// URL for a Postgres server
 */
export async function openDatabase(location: string): Promise<Database> {
  const conn = isServerUrl(location)
    ? serverConnection(location)
    : await embeddedConnection(location);
  await migrate(conn);
  if (isServerUrl(location)) await grantOwnerAccess(conn);

  return {
    admin: asQueryable(conn),

    tenant(workspaceId, work) {
      if (!isUuid(workspaceId)) {
        return Promise.reject(new TypeError('workspaceId must be a UUID'));
      }
      return conn.transaction(async (tx) => {
        await tx.exec('set local role app_tenant');
        await tx.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
        return work(asQueryable(tx));
      });
    },

    directory(work) {
      return conn.transaction(async (tx) => {
        await tx.exec('set local role app_directory');
        return work(asQueryable(tx));
      });
    },

    async close() {
      await conn.close();
    },
  };
}
