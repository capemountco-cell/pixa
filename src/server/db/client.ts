import postgres from "postgres";

import { getConfig } from "../config";
import { MIGRATIONS } from "./migrations";

export type Sql = postgres.Sql<Record<string, unknown>>;

let sqlInstance: Sql | undefined;
let migrated: Promise<void> | undefined;

export function sql(): Sql {
  if (!sqlInstance) {
    sqlInstance = postgres(getConfig().databaseUrl, {
      max: 10,
      idle_timeout: 30,
      onnotice: () => {},
      // Return jsonb as parsed objects and numerics as JS numbers.
      types: {},
    }) as unknown as Sql;
  }
  return sqlInstance;
}

/** Run pending migrations exactly once per process (advisory-locked across processes). */
export async function ensureMigrated(): Promise<void> {
  if (!migrated) {
    migrated = (async () => {
      const db = sql();
      await db.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(424242)`;
        await tx`create table if not exists schema_migrations (id int primary key, name text not null, applied_at timestamptz not null default now())`;
        const rows = await tx<{ id: number }[]>`select id from schema_migrations`;
        const applied = new Set(rows.map((r) => r.id));
        for (const m of MIGRATIONS) {
          if (applied.has(m.id)) continue;
          await tx.unsafe(m.sql);
          await tx`insert into schema_migrations (id, name) values (${m.id}, ${m.name})`;
        }
      });
    })().catch((e) => {
      migrated = undefined;
      throw e;
    });
  }
  return migrated;
}

export async function db(): Promise<Sql> {
  await ensureMigrated();
  return sql();
}

export async function closeDb(): Promise<void> {
  if (sqlInstance) {
    const s = sqlInstance;
    sqlInstance = undefined;
    migrated = undefined;
    await s.end({ timeout: 5 });
  }
}

/** postgres.js json helper that accepts any serialisable value. */
export function json(value: unknown) {
  return sql().json(value as never);
}
