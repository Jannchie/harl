// 测试用的 D1：node:sqlite 的内存库包成 src/db.ts 里 `D1` 的形状，表从 migrations/ 建。
// 所以测试跑的就是生产那份 SQL 和那份迁移，不经过 wrangler。

import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import type { D1, D1Statement } from '../src/db.ts'

const MIGRATIONS = new URL('../migrations/', import.meta.url)

export function memoryD1(): D1 {
  const db = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))

  const statement = (sql: string, values: SQLInputValue[] = []): D1Statement => ({
    bind: (...v) => statement(sql, v as SQLInputValue[]),
    first: async <T>() => (db.prepare(sql).get(...values) ?? null) as T | null,
    all: async <T>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
  })
  return {
    prepare: sql => statement(sql),
    batch: async (statements) => {
      db.exec('BEGIN')
      try {
        const results = []
        for (const s of statements) results.push(await s.run())
        db.exec('COMMIT')
        return results
      }
      catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}
