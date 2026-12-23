/**
 * Runs the shared Store conformance suite against a real PostgreSQL.
 *
 * Set NOSTRO_TEST_DATABASE_URL to a database the tests may create schemas
 * in; each test gets a fresh schema, dropped afterwards. Without it the suite
 * is skipped locally and fails in CI.
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { StoreTx } from '@nostro-labs/nostro'
import {
  DISPOSITIONS,
  EVENT_TYPES,
  EXCEPTION_CODES,
  EXPECTATION_STATUSES,
  JOURNAL_ENTRY_KINDS,
  LINE_ROLES,
  MOVEMENT_KINDS,
  Money,
  NATIVE,
  SchemaChecksumError,
  SchemaVersionError,
  TENANT_DELETE_ORDER,
  doctor,
} from '@nostro-labs/nostro'
import { describeStoreConformance, describeStoreProperties, describeTenantAdminConformance } from '@nostro-labs/store-conformance'
import { PostgresStore, STORE_CONTRACT_VERSION } from '../src/index.js'
import type { PostgresRlsOptions } from '../src/index.js'
import { MIGRATIONS, SCHEMA_LISTS, TENANT_TABLES, quoteSchema } from '../src/schema.js'

const url = process.env.NOSTRO_TEST_DATABASE_URL
if (url === undefined && process.env.CI !== undefined) {
  throw new Error('NOSTRO_TEST_DATABASE_URL must be set in CI; the Postgres store would go untested.')
}

const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 20 })
const schemas: string[] = []
const appRole = `nostro_rls_${randomUUID().replaceAll('-', '')}`
const quotedRole = `"${appRole}"`

async function freshStore(options: { schema?: string; now?: () => Date; rls?: PostgresRlsOptions } = {}): Promise<PostgresStore> {
  const schema = options.schema ?? `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  schemas.push(schema)
  const store = new PostgresStore({
    pool: pool!,
    schema,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.rls === undefined ? {} : { rls: options.rls }),
  })
  await store.migrate()
  if (options.rls?.enabled === true) {
    await pool!.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${quotedRole}`)
    await pool!.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${quotedRole}`)
    await pool!.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${quotedRole}`)
  }
  return store
}

if (pool !== undefined) {
  beforeAll(async () => {
    await pool!.query(`CREATE ROLE ${quotedRole} NOLOGIN NOBYPASSRLS`)
  })
}

afterAll(async () => {
  if (pool === undefined) return
  await pool.query(`DROP OWNED BY ${quotedRole} CASCADE`).catch(() => undefined)
  await pool.query(`DROP ROLE IF EXISTS ${quotedRole}`).catch(() => undefined)
  for (const schema of new Set(schemas)) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await pool.end()
}, 300_000) // the property tests make a schema per history

if (pool === undefined) {
  describe.skip('PostgresStore (set NOSTRO_TEST_DATABASE_URL to run)', () => {
    it('conformance', () => {})
  })
} else {
  describeStoreConformance('PostgresStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
  describeTenantAdminConformance('PostgresStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
  describeStoreProperties('PostgresStore', (now) => freshStore({ now }), {
    runs: 15,
    differential: true,
    contractVersion: STORE_CONTRACT_VERSION,
  })
  describeStoreConformance('PostgresStore (RLS)', () => freshStore({ rls: { enabled: true, appRole } }), {
    contractVersion: STORE_CONTRACT_VERSION,
    singleTenantWrites: true,
  })

  describe('PostgresStore', () => {
    it('serializes concurrent sync and reconcile writers without deadlocks (#223)', async () => {
      const store = await freshStore()
      const tenantId = 't'
      const account = `G${'A'.repeat(55)}`
      const movements = Array.from({ length: 40 }, (_, i) => ({
        tenantId,
        network: 'testnet',
        source: 'horizon:testnet' as const,
        externalId: `payment:${i + 1}`,
        account,
        direction: 'credit' as const,
        kind: 'transfer' as const,
        amount: Money.parse('1.0000000', NATIVE),
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        ledger: 1000 + i,
      }))

      const insertOne = async (m: (typeof movements)[number]) =>
        store.transaction(async (tx) => {
          const r = await tx.insertMovements([m])
          if (r.conflicts.length > 0) {
            await tx.openException({
              tenantId,
              code: 'SOURCE_GAP_DETECTED',
              movementId: null,
              account,
              detail: `conflict ${m.externalId}`,
            })
          }
          return r
        })

      const syncWorker = async (slice: typeof movements) => {
        for (const m of slice) {
          for (let attempt = 0; ; attempt++) {
            try {
              await insertOne(m)
              break
            } catch (err) {
              if ((err as { code?: string }).code === '40P01' && attempt < 3) continue
              throw err
            }
          }
        }
      }

      const reconcileWorker = async () => {
        for (;;) {
          const pending = await store.listMovements({ tenantId, disposition: 'pending', limit: 10 })
          if (pending.length === 0) {
            const all = await store.listMovements({ tenantId, limit: 100 })
            if (all.length >= 40) return
            await new Promise((r) => setTimeout(r, 5))
            continue
          }
          for (const m of pending) {
            try {
              await store.transaction(async (tx) => {
                const current = await tx.getMovement(tenantId, m.id)
                if (!current || current.disposition !== 'pending') return
                await tx.setDisposition(tenantId, m.id, 'ignored', 'test')
                await tx.recordDecision({
                  tenantId,
                  movementId: m.id,
                  decidedAt: new Date('2026-01-02T00:00:00Z'),
                  snapshot: {
                    version: 1,
                    result: { outcome: 'ignore', reason: 'test' },
                    candidates: [],
                    chosen: null,
                  },
                })
              })
            } catch (err) {
              if ((err as { code?: string }).code === '40P01') continue
              throw err
            }
          }
        }
      }

      await Promise.all([
        syncWorker(movements.slice(0, 10)),
        syncWorker(movements.slice(10, 25)),
        syncWorker(movements.slice(25, 40)),
        reconcileWorker(),
        reconcileWorker(),
        reconcileWorker(),
      ])

      const all = await store.listMovements({ tenantId, limit: 100 })
      expect(all).toHaveLength(40)
      expect(all.every((m) => m.disposition === 'ignored')).toBe(true)
    }, 60_000)

    it('pages movements without missing rows while writers run (#223)', async () => {
      const store = await freshStore()
      const tenantId = 't'
      const account = `G${'A'.repeat(55)}`
      const total = 60
      const writers = 3

      let next = 0
      const worker = async () => {
        for (;;) {
          const i = next++
          if (i >= total) return
          await store.transaction((tx) =>
            tx.insertMovements([{
              tenantId,
              network: 'testnet',
              source: 'horizon:testnet',
              externalId: `payment:${i}`,
              account,
              direction: 'credit',
              kind: 'transfer',
              amount: Money.parse('1.0000000', NATIVE),
              occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
              ledger: 1000 + i,
            }]),
          )
        }
      }

      const seen = new Set<string>()
      const pager = async () => {
        let afterSeq = 0
        for (;;) {
          const page = await store.listMovements({ tenantId, afterSeq, limit: 7 })
          for (const m of page) {
            expect(seen.has(m.id)).toBe(false)
            seen.add(m.id)
            afterSeq = m.seq
          }
          if (seen.size >= total) return
          await new Promise((r) => setTimeout(r, 1))
        }
      }

      await Promise.all([...Array.from({ length: writers }, () => worker()), pager()])
      const all = await store.listMovements({ tenantId, limit: 100 })
      expect(all).toHaveLength(total)
      expect(seen.size).toBe(total)
    }, 60_000)

    it('retries a deadlock raised inside insertExpectation savepoint (#223)', async () => {
      const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      schemas.push(schema)
      let injected = false
      const fakePool = {
        connect: async () => {
          const client = await pool!.connect()
          const original = client.query.bind(client)
          let sawSavepoint = false
          client.query = (async (sql: any, params?: any) => {
            const text = typeof sql === 'string' ? sql : sql?.text ?? ''
            if (text.startsWith('SAVEPOINT')) sawSavepoint = true
            if (sawSavepoint && !injected && text.includes('INSERT INTO') && text.includes('.expectations')) {
              injected = true
              client.query = original
              const err = Object.assign(new Error('deadlock detected'), { code: '40P01' })
              throw err
            }
            return original(sql, params)
          }) as typeof client.query
          return {
            ...client,
            query: client.query,
            release: (err?: Error | boolean) => client.release(err as never),
          } as never
        },
      } as unknown as pg.Pool
      ;(fakePool as unknown as { query: unknown }).query = (sql: unknown, params?: unknown) =>
        (pool as unknown as { query: (sql: unknown, params?: unknown) => unknown }).query(sql, params)
      await pool!.query(`CREATE SCHEMA "${schema}"`)
      const store = new PostgresStore({ pool: fakePool, schema })
      const created = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: 't', reference: 'INV-1', account: `G${'A'.repeat(55)}`, amount: Money.parse('10.0000000', NATIVE) }),
      )
      expect(created.reference).toBe('INV-1')
      expect(injected).toBe(true)
      const rows = await store.listExpectations({ tenantId: 't' })
      expect(rows).toHaveLength(1)
    }, 60_000)

    it('commits events in seq order, so a reader after a seq can never miss one', async () => {
      const store = await freshStore()
      const open = (tenantId: string, detail: string) => (tx: StoreTx) =>
        tx.openException({ tenantId, code: 'MEMO_MISSING', account: `G${'A'.repeat(55)}`, detail })
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      let written!: () => void
      const emitted = new Promise<void>((r) => (written = r))
      const slow = store.transaction(async (tx) => {
        await open('t', 'first')(tx)
        written()
        await held
      })
      await emitted
      let fastDone = false
      const fast = store.transaction(open('t', 'second')).then(() => (fastDone = true))
      // Another tenant's events do not wait.
      await store.transaction(open('u', 'elsewhere'))
      await new Promise((r) => setTimeout(r, 200))
      expect(fastDone).toBe(false)
      expect(await store.listEvents({ tenantId: 't' })).toEqual([])
      release()
      await Promise.all([slow, fast])
      const events = await store.listEvents({ tenantId: 't' })
      expect(events.map((e) => (e.payload as { exception: { detail: string } }).exception.detail)).toEqual(['first', 'second'])
      expect(events[0]!.seq).toBeLessThan(events[1]!.seq)
    })

    it('commits sync and reconcile events in seq order under concurrency via advisory lock', async () => {
      const store = await freshStore()
      const account = `G${'A'.repeat(55)}`
      let releaseSync!: () => void
      const holdSync = new Promise<void>((r) => (releaseSync = r))
      let syncStarted!: () => void
      const syncEmitted = new Promise<void>((r) => (syncStarted = r))

      // Sync transaction inserts a movement and holds before commit
      const syncTx = store.transaction(async (tx) => {
        await tx.insertMovements([
          {
            tenantId: 't',
            network: 'testnet',
            source: 'horizon',
            externalId: 'ext-sync-1',
            account,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('10', NATIVE),
            ledger: 1000,
            occurredAt: new Date('2026-10-01T00:00:00Z'),
          },
        ])
        syncStarted()
        await holdSync
      })

      await syncEmitted
      let reconcileDone = false
      // Reconcile transaction tries to emit an event for the same tenant concurrently
      const reconcileTx = store.transaction(async (tx) => {
        await tx.openException({ tenantId: 't', code: 'MEMO_MISSING', account, detail: 'reconcile-concurrent' })
      }).then(() => {
        reconcileDone = true
      })

      await new Promise((r) => setTimeout(r, 200))
      // Reconcile must be waiting on the per-tenant advisory lock held by the sync tx
      expect(reconcileDone).toBe(false)
      expect(await store.listEvents({ tenantId: 't' })).toEqual([])

      releaseSync()
      await Promise.all([syncTx, reconcileTx])

      const events = await store.listEvents({ tenantId: 't' })
      expect(events.map((e) => e.type)).toEqual(['movement.recorded', 'exception.opened'])
      expect(events[0]!.seq).toBeLessThan(events[1]!.seq)
    })

    it('keeps amounts exact beyond 64 bits', async () => {
      const store = await freshStore()
      const huge = Money.fromRaw(2n ** 100n + 7n, NATIVE)
      const e = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: 't', reference: 'R', account: `G${'A'.repeat(55)}`, amount: huge }),
      )
      expect((await store.getExpectation('t', e.id))!.amount.raw).toBe(2n ** 100n + 7n)
    })

    it('applies the RLS migration to a database that already holds a valid journal', async () => {
      const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      schemas.push(schema)
      const s = quoteSchema(schema)
      const client = await pool!.connect()
      try {
        await client.query(`CREATE SCHEMA ${s}`)
        await client.query(`CREATE TABLE ${s}.migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`)
        await client.query('BEGIN')
        for (const [index, migration] of MIGRATIONS.slice(0, -1).entries()) {
          await client.query(migration(s))
          await client.query(`INSERT INTO ${s}.migrations (version) VALUES ($1)`, [index + 1])
        }
        await client.query(
          `INSERT INTO ${s}.movements
             (id, tenant_id, network, source, external_id, revision, account, direction, kind, asset,
              decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
           VALUES ('m', 't', 'testnet', 'horizon', 'e', 1, 'G${'A'.repeat(55)}', 'credit', 'transfer', 'native',
             7, '10.0000000', 1, now(), 'complete', 'pending', now())`,
        )
        await client.query(
          `INSERT INTO ${s}.journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
           VALUES ('e', 't', 'm', 1, 'initial', now(), now(), 'valid')`,
        )
        await client.query(
          `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
           VALUES ('e', 1, 't', 'cash', 'cash', 'debit', 'native', 7, '10.0000000'),
                  ('e', 2, 't', 'unapplied', 'unapplied', 'credit', 'native', 7, '10.0000000')`,
        )
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw err
      } finally {
        client.release()
      }

      const store = new PostgresStore({ pool: pool!, schema })
      expect((await store.schemaVersion()).current).toBe(MIGRATIONS.length - 1)
      await store.migrate()
      expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
      const check = await pool!.connect()
      try {
        await check.query(`SELECT set_config('nostro.tenant', 't', false)`)
        const { rows } = await check.query<{ id: string }>(`SELECT id FROM ${s}.journal_entries`)
        expect(rows.map((row) => row.id)).toEqual(['e'])
        const { rows: rls } = await check.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
          `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = '${s}.journal_entries'::regclass`,
        )
        expect(rls[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true })
      } finally {
        check.release()
      }
    })

    it('isolates tenants when RLS is enabled', async () => {
      const store = await freshStore({ rls: { enabled: true, appRole } })
      const s = quoteSchema(schemas[schemas.length - 1]!)
      const seedMovement = (id: string, tenantId: string) =>
        `INSERT INTO ${s}.movements
           (id, tenant_id, network, source, external_id, revision, account, direction, kind, asset,
            decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
         VALUES ('${id}', '${tenantId}', 'testnet', 'horizon', '${id}', 1, 'G${'A'.repeat(55)}',
           'credit', 'transfer', 'native', 7, '1.0000000', 1, now(), 'complete', 'pending', now())`
      const seed = await pool!.connect()
      try {
        // Transaction-local, so the bypass does not outlive this connection's return to the pool.
        await seed.query('BEGIN')
        await seed.query(`SELECT set_config('nostro.migrate_bypass', 'on', true)`)
        await seed.query(seedMovement('m-t', 't'))
        await seed.query(seedMovement('m-u', 'u'))
        await seed.query('COMMIT')
      } finally {
        seed.release()
      }

      const app = await pool!.connect()
      try {
        // SET LOCAL only takes effect inside a transaction.
        await app.query('BEGIN')
        await app.query(`SET LOCAL ROLE ${quotedRole}`)
        await app.query(`SELECT set_config('nostro.tenant', 't', true)`)
        const { rows } = await app.query<{ id: string }>(`SELECT id FROM ${s}.movements ORDER BY id`)
        expect(rows.map((row) => row.id)).toEqual(['m-t'])
        await expect(app.query(seedMovement('bad', 'u'))).rejects.toThrow(/row-level security/)
      } finally {
        await app.query('ROLLBACK')
        app.release()
      }

      expect(await store.forTenant('t').getMovement('m-t')).not.toBeNull()
      expect(await store.forTenant('t').getMovement('m-u')).toBeNull()
      await expect(store.transaction('t', async (tx) => {
        await tx.getMovement('t', 'm-t')
        await tx.getMovement('u', 'm-u')
      })).rejects.toThrow(/pinned to tenant/)
    })

    it('looks up API keys before a tenant is known, without letting a tenant reach another tenant\'s keys', async () => {
      const store = await freshStore({ rls: { enabled: true, appRole } })
      const s = quoteSchema(schemas[schemas.length - 1]!)
      const key = (id: string, tenantId: string, digest: string) => ({
        id, tenantId, label: id, digest: digest.repeat(64), scopes: ['read'], createdAt: new Date('2026-01-01T00:00:00Z'),
      })
      await store.transaction((tx) => tx.insertApiKey(key('k-t', 't', 'a')))
      await store.transaction((tx) => tx.insertApiKey(key('k-u', 'u', 'b')))

      expect((await store.findApiKeyByDigest('b'.repeat(64)))?.tenantId).toBe('u')
      expect((await store.listApiKeys()).map((k) => k.id).sort()).toEqual(['k-t', 'k-u'])
      // Inside a tenant, only that tenant's keys.
      expect((await store.listApiKeys('t')).map((k) => k.id)).toEqual(['k-t'])
      expect(await store.forTenant('t').findApiKeyByDigest('b'.repeat(64))).toBeNull()
      expect((await store.forTenant('t').listApiKeys()).map((k) => k.id)).toEqual(['k-t'])
      await expect(store.transaction('t', (tx) => tx.revokeApiKey('k-u', new Date()))).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await store.transaction('t', (tx) => tx.recordApiKeyUse([{ id: 'k-u', at: new Date() }]))
      expect((await store.findApiKeyByDigest('b'.repeat(64)))?.lastUsedAt).toBeNull()

      // Whoever the transaction is after the lookup, it is the app role again.
      type Raw = { run(sql: string): Promise<{ who: string }[]> }
      const who = async (tx: StoreTx) => (await (tx as unknown as Raw).run(`SELECT current_user::text AS who, count(*) FROM ${s}.api_keys`))[0]!.who
      await store.transaction(async (tx) => {
        await expect(tx.revokeApiKey('missing', new Date())).rejects.toMatchObject({ code: 'NOT_FOUND' })
        expect(await who(tx)).toBe(appRole)
        // Asked while the key statements are running, it waits for them rather than borrowing their role.
        const recording = tx.recordApiKeyUse(Array.from({ length: 300 }, () => ({ id: 'k-t', at: new Date() })))
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(await who(tx)).toBe(appRole)
        await recording
      })
    })

    it('enforces the hard constraints in the database too, not only in code', async () => {
      const store = await freshStore()
      const s = schemas[schemas.length - 1]!
      await expect(
        pool.query(
          `INSERT INTO "${s}".expectations (id, tenant_id, reference, account, direction, asset, decimals,
             amount, payers, status, metadata, created_at, updated_at)
           VALUES ('x', 't', 'r', 'a', 'credit', 'native', 7, 0, '{}', 'open', '{}', now(), now())`,
        ),
      ).rejects.toThrow(/check constraint/)
      expect(await store.listExpectations({ tenantId: 't' })).toEqual([])
    })

    it('reports a reference taken by a concurrent transaction, and leaves this one usable', async () => {
      const store = await freshStore()
      const insert = (tx: StoreTx) =>
        tx.insertExpectation({ tenantId: 't', reference: 'INV-RACE', account: `G${'A'.repeat(55)}`, amount: Money.parse('1', NATIVE) })
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      const first = store.transaction(async (tx) => {
        await insert(tx)
        await held // keep the row uncommitted while the second transaction tries
      })
      await new Promise((r) => setTimeout(r, 50))
      const second = store.transaction(async (tx) => {
        // The pre-check cannot see the uncommitted row; the unique index must catch it.
        const attempt = insert(tx).catch((e: unknown) => e)
        setTimeout(release, 50)
        const err = await attempt
        await tx.setCursor({ tenantId: 't', network: 'n', source: 's', account: 'a' }, 'still-usable')
        return err
      })
      await first
      expect(await second).toMatchObject({ name: 'ConstraintError', constraint: 'expectation_reference_unique' })
      expect(await store.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'a' })).toBe('still-usable')
    })

    describe('journal, enforced by the database itself', () => {
      /** A store with one movement, and the schema it lives in. */
      async function withMovement() {
        const store = await freshStore()
        const s = `"${schemas[schemas.length - 1]!}"`
        const { inserted } = await store.transaction((tx) =>
          tx.insertMovements([
            {
              tenantId: 't',
              network: 'testnet',
              source: 'horizon',
              externalId: 'e1',
              account: `G${'A'.repeat(55)}`,
              direction: 'credit',
              kind: 'transfer',
              amount: Money.parse('10', NATIVE),
              ledger: 1,
              occurredAt: new Date('2026-10-05T00:00:00Z'),
            },
          ]),
        )
        return { store, s, movement: inserted[0]! }
      }
      const rawEntry = async (client: pg.PoolClient, s: string, lines: [string, string][]) => {
        await client.query(
          `INSERT INTO ${s}.journal_entries (id, tenant_id, kind, effective_at, posted_at, description)
           VALUES ('raw', 't', 'reclass', now(), now(), 'raw')`,
        )
        for (const [i, [side, amount]] of lines.entries()) {
          await client.query(
            `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
             VALUES ('raw', $1, 't', 'x', 'unapplied', $2, 'native', 7, $3)`,
            [i + 1, side, amount],
          )
        }
      }

      it('refuses an unbalanced entry at COMMIT, even written with raw SQL', async () => {
        const { s } = await withMovement()
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await rawEntry(client, s, [
            ['debit', '10'],
            ['credit', '9'],
          ])
          await expect(client.query('COMMIT')).rejects.toThrow(/does not balance/)
        } finally {
          client.release()
        }
        const one = await pool.connect()
        try {
          await one.query('BEGIN')
          await rawEntry(one, s, [['debit', '10']])
          await expect(one.query('COMMIT')).rejects.toThrow(/fewer than two lines/)
        } finally {
          one.release()
        }
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${s}.journal_entries`)
        expect(rows[0].n).toBe(0)
      })

      it('refuses a cash leg that disagrees with the movement, even written with raw SQL', async () => {
        const { s, movement } = await withMovement()
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query(
            `INSERT INTO ${s}.journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
             VALUES ('cash-raw', 't', $1, 1, 'initial', now(), now(), 'raw cash')`,
            [movement.id],
          )
          await client.query(
            `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
             VALUES ('cash-raw', 1, 't', 'cash', 'cash', 'debit', 'native', 7, '9.0000000')`,
          )
          await client.query(
            `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
             VALUES ('cash-raw', 2, 't', 'unapplied', 'unapplied', 'credit', 'native', 7, '9.0000000')`,
          )
          await expect(client.query('COMMIT')).rejects.toThrow(/cash leg nets to/)
        } finally {
          client.release()
        }
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${s}.journal_entries`)
        expect(rows[0].n).toBe(0)
      })

      it('checks the cash leg exactly beyond 64 bits', async () => {
        const store = await freshStore()
        const s = `"${schemas[schemas.length - 1]!}"`
        const raw = 2n ** 100n + 7n
        const amount = Money.fromRaw(raw, NATIVE)
        const { inserted } = await store.transaction((tx) =>
          tx.insertMovements([
            {
              tenantId: 't',
              network: 'testnet',
              source: 'horizon',
              externalId: 'huge',
              account: `G${'A'.repeat(55)}`,
              direction: 'credit',
              kind: 'transfer',
              amount,
              ledger: 1,
              occurredAt: new Date('2026-10-05T00:00:00Z'),
            },
          ]),
        )
        const movement = inserted[0]!
        await store.transaction((tx) =>
          tx.postJournalEntry({
            tenantId: 't',
            movementId: movement.id,
            postingNo: 1,
            kind: 'initial',
            description: 'Huge receipt',
            lines: [
              { account: 'cash', role: 'cash', side: 'debit', amount },
              { account: 'unapplied', role: 'unapplied', side: 'credit', amount },
            ],
          }),
        )
        expect(await store.listJournalEntries({ tenantId: 't' })).toHaveLength(1)

        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query(
            `INSERT INTO ${s}.journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
             VALUES ('huge-raw', 't', $1, 2, 'correction', now(), now(), 'off by one')`,
            [movement.id],
          )
          await client.query(
            `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
             VALUES ('huge-raw', 1, 't', 'cash', 'cash', 'debit', 'native', 7, $1)`,
            [(raw - 1n).toString()],
          )
          await client.query(
            `INSERT INTO ${s}.journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
             VALUES ('huge-raw', 2, 't', 'unapplied', 'unapplied', 'credit', 'native', 7, $1)`,
            [(raw - 1n).toString()],
          )
          await expect(client.query('COMMIT')).rejects.toThrow(/cash leg nets to/)
        } finally {
          client.release()
        }
        expect(await store.listJournalEntries({ tenantId: 't' })).toHaveLength(1)
      })

      it('refuses to edit, delete or truncate posted entries', async () => {
        const { store, s, movement } = await withMovement()
        await store.transaction((tx) =>
          tx.postJournalEntry({
            tenantId: 't',
            movementId: movement.id,
            postingNo: 1,
            kind: 'initial',
            description: 'Received 10 XLM',
            lines: [
              { account: 'cash', role: 'cash', side: 'debit', amount: movement.amount },
              { account: 'unapplied', role: 'unapplied', side: 'credit', amount: movement.amount },
            ],
          }),
        )
        for (const sql of [
          `UPDATE ${s}.journal_entries SET description = 'edited'`,
          `DELETE FROM ${s}.journal_entries`,
          `UPDATE ${s}.journal_lines SET amount = 1`,
          `DELETE FROM ${s}.journal_lines`,
          `TRUNCATE ${s}.journal_lines, ${s}.journal_entries`,
        ]) {
          await expect(pool.query(sql)).rejects.toThrow(/append-only/)
        }
        expect(await store.listJournalEntries({ tenantId: 't' })).toHaveLength(1)
      })

      it('upgrades a version 1 database with data to the latest version', async () => {
        const { store, s, movement } = await withMovement()
        // Put the schema back to version 1, keeping its data.
        await pool.query(
          `DROP TABLE ${s}.refund_links, ${s}.movement_valuations, ${s}.event_prune_state, ${s}.exports, ${s}.accrual_modes, ${s}.expectation_reference_index, ${s}.journal_period_actions, ${s}.journal_lines, ${s}.journal_entries, ${s}.events`,
        )
        await pool.query(
          `DROP FUNCTION ${s}.journal_entry_balanced, ${s}.journal_line_balanced, ${s}.journal_check_entry, ${s}.journal_append_only, ${s}.events_append_only, ${s}.journal_period_actions_append_only`,
        )
        await pool.query(`DROP TABLE IF EXISTS ${s}.api_writes, ${s}.movement_source_records, ${s}.source_records, ${s}.networks; DROP INDEX IF EXISTS ${s}.movements_tenant_asset_seq, ${s}.expectations_tenant_due_at`)
        await pool.query(`DELETE FROM ${s}.migrations WHERE version > 1`)
        await store.migrate()
        expect((await store.getMovement('t', movement.id))!.amount.toString()).toBe('10.0000000')
        expect(await store.listJournalEntries({ tenantId: 't' })).toEqual([])
        expect(await store.listEvents({ tenantId: 't' })).toEqual([])
      })

      it('refuses a newer database, an edited migration checksum, and detects dropped triggers', async () => {
        const store = await freshStore()
        const s = `"${schemas[schemas.length - 1]!}"`
        expect((await store.checkSchema()).ok).toBe(true)

        // Newer version
        await pool.query(`INSERT INTO ${s}.migrations (version, checksum) VALUES (99, 'abc')`)
        await expect(store.migrate()).rejects.toBeInstanceOf(SchemaVersionError)
        const freshHandle = new PostgresStore({ pool, schema: schemas[schemas.length - 1]! })
        await expect(freshHandle.transaction(async (tx) => tx.listMovements({ tenantId: 't' }))).rejects.toBeInstanceOf(SchemaVersionError)
        await pool.query(`DELETE FROM ${s}.migrations WHERE version = 99`)

        // Edited checksum
        await pool.query(`UPDATE ${s}.migrations SET checksum = $1 WHERE version = 1`, ['0'.repeat(64)])
        await expect(store.migrate()).rejects.toThrow(/Migration 1 checksum mismatch/)
        await expect(store.migrate()).rejects.toBeInstanceOf(SchemaChecksumError)

        // Damaged trigger
        await pool.query(`DROP TRIGGER events_append_only ON ${s}.events`)
        const damaged = await store.checkSchema()
        expect(damaged.ok).toBe(false)
        expect(damaged.differences).toContainEqual(
          expect.objectContaining({ kind: 'trigger', name: 'events.events_append_only', status: 'missing' }),
        )
        // Each checkSchema() migrates a scratch schema from nothing, so this takes seconds.
      }, 60_000)

      it('matches core value lists in schema.ts', () => {
        expect([...SCHEMA_LISTS.movementKinds]).toEqual([...MOVEMENT_KINDS])
        expect([...SCHEMA_LISTS.dispositions]).toEqual([...DISPOSITIONS])
        expect([...SCHEMA_LISTS.expectationStatuses]).toEqual([...EXPECTATION_STATUSES])
        expect([...SCHEMA_LISTS.exceptionCodes]).toEqual([...EXCEPTION_CODES])
        expect([...SCHEMA_LISTS.lineRoles]).toEqual([...LINE_ROLES])
        expect([...SCHEMA_LISTS.journalEntryKinds]).toEqual([...JOURNAL_ENTRY_KINDS])
        expect([...SCHEMA_LISTS.eventTypes]).toEqual([...EVENT_TYPES])
      })

      it('writes batches of 1, 10 and 200 movements and expectations with a flat number of statements and no pg deprecation warnings', async () => {
        // Creates the schema the metered store below runs against.
        await freshStore()
        const warnings: string[] = []
        const onWarning = (w: Error) => warnings.push(w.message)
        process.on('warning', onWarning)
        try {
          const account = `G${'A'.repeat(55)}`
          const countsFor = async (size: number, kind: 'movements' | 'expectations') => {
            const client = await pool.connect()
            let statements = 0
            const origQuery = client.query.bind(client)
            client.query = ((...args: unknown[]) => {
              statements++
              return (origQuery as (...a: unknown[]) => unknown)(...args)
            }) as typeof client.query
            // Every transaction of the metered store gets this one client back, so it is released
            // to the pool once, when the measurement is done, not after each transaction.
            const release = client.release.bind(client)
            client.release = (() => undefined) as typeof client.release
            try {
              const wrappedPool = {
                connect: async () => client,
                query: pool.query.bind(pool),
                end: async () => undefined,
              } as unknown as pg.Pool
              const metered = new PostgresStore({ pool: wrappedPool, schema: schemas[schemas.length - 1]! })
              // Warm up versionChecked
              await metered.transaction(async () => undefined)
              statements = 0
              if (kind === 'movements') {
                await metered.transaction((tx) =>
                  tx.insertMovements(
                    Array.from({ length: size }, (_, i) => ({
                      tenantId: 't',
                      network: 'testnet',
                      source: 'horizon',
                      externalId: `flat-${size}-${i}`,
                      account,
                      direction: 'credit' as const,
                      kind: 'transfer' as const,
                      amount: Money.parse('10', NATIVE),
                      ledger: 100 + i,
                      occurredAt: new Date('2026-10-01T00:00:00Z'),
                    })),
                  ),
                )
              } else {
                await metered.transaction((tx) =>
                  tx.insertExpectations(
                    Array.from({ length: size }, (_, i) => ({
                      tenantId: 't',
                      reference: `FLAT-${size}-${i}`,
                      account,
                      amount: Money.parse('10', NATIVE),
                    })),
                  ),
                )
              }
              return statements
            } finally {
              client.query = origQuery as typeof client.query
              release()
            }
          }

          const m1 = await countsFor(1, 'movements')
          const m10 = await countsFor(10, 'movements')
          const m200 = await countsFor(200, 'movements')
          expect(m1).toBe(m10)
          expect(m10).toBe(m200)

          const e1 = await countsFor(1, 'expectations')
          const e10 = await countsFor(10, 'expectations')
          const e200 = await countsFor(200, 'expectations')
          expect(e1).toBe(e10)
          expect(e10).toBe(e200)

          expect(warnings.filter((m) => /pg@9\.0|Promise\.all|Calling client\.query/.test(m))).toEqual([])
        } finally {
          process.off('warning', onWarning)
        }
      })

      it('keeps statements per movement during reconcile() flat regardless of open expectation count', async () => {
        const { reconcile } = await import('@nostro-labs/nostro')
        const measure = async (openCount: number) => {
          const store = await freshStore()
          const schema = schemas[schemas.length - 1]!
          const account = `G${'A'.repeat(55)}`
          await store.transaction((tx) =>
            tx.insertExpectations(
              Array.from({ length: openCount }, (_, i) => ({
                tenantId: 't',
                reference: `INV-${i + 1}`,
                account,
                amount: Money.parse('10', NATIVE),
              })),
            ),
          )
          await store.transaction((tx) =>
            tx.insertMovements(
              Array.from({ length: 10 }, (_, i) => ({
                tenantId: 't',
                network: 'testnet',
                source: 'horizon',
                externalId: `rec-${i + 1}`,
                account,
                direction: 'credit' as const,
                kind: 'transfer' as const,
                amount: Money.parse('10', NATIVE),
                ledger: 100 + i,
                occurredAt: new Date('2026-10-01T00:00:00Z'),
              })),
            ),
          )
          let statements = 0
          const meteredPool = {
            connect: async () => {
              const client = await pool.connect()
              const origQuery = client.query.bind(client)
              client.query = ((...args: unknown[]) => {
                statements++
                return (origQuery as (...a: unknown[]) => unknown)(...args)
              }) as typeof client.query
              return client
            },
            query: pool.query.bind(pool),
            end: async () => undefined,
          } as unknown as pg.Pool
          const metered = new PostgresStore({ pool: meteredPool, schema })
          await metered.transaction(async () => undefined)
          statements = 0
          await reconcile({ store: metered, tenantId: 't', limit: 10 })
          return statements
        }

        const small = await measure(5)
        const large = await measure(500)
        // Statement count for 10 movements must not grow with 100x more open expectations
        expect(large).toBe(small)
      })

      it('covers every tenant table in dumpTenant / DUMP_RECORD_TYPES', async () => {
        const { DUMP_RECORD_TYPES } = await import('@nostro-labs/nostro')
        const tableToRecord: Record<string, string> = {
          movements: 'movement',
          expectations: 'expectation',
          allocations: 'allocation',
          exceptions: 'exception',
          cursors: 'cursor',
          journal_entries: 'journal_entry',
          journal_lines: 'journal_entry',
          events: 'event',
          journal_period_actions: 'journal_period',
          expectation_reference_index: 'expectation',
          exports: 'export_batch',
          export_batches: 'export_batch',
          accrual_modes: 'accrual_mode',
          event_prune_state: 'event_prune_state',
          movement_valuations: 'movement_valuation',
          refund_links: 'refund_link',
          webhook_delivery_attempts: 'delivery_attempt',
          webhook_rewinds: 'rewind',
          webhook_retry_states: 'webhook_retry_state',
          webhook_parked_events: 'parked_event',
          // A 24-hour cache of responses, not books: left out of a dump like API keys.
          idempotency_keys: 'omitted',
          account_openings: 'account_opening',
          entities: 'entity',
          account_entities: 'account_entity',
          internal_transfer_links: 'internal_transfer_link',
          source_records: 'movement_source_record',
          movement_source_records: 'movement_source_record',
          api_keys: 'omitted',
          watched_accounts: 'watched_account',
          sync_state: 'sync_state',
          decisions: 'decision',
          tenant_charts: 'tenant_chart',
        }
        const covered = new Set<string>(DUMP_RECORD_TYPES)
        covered.add('omitted')
        for (const table of TENANT_TABLES) {
          const mapped = tableToRecord[table]
          expect(mapped, `TENANT_TABLES.${table} has no dump mapping`).toBeDefined()
          expect(covered.has(mapped!), `DUMP_RECORD_TYPES is missing ${mapped} for ${table}`).toBe(true)
        }
      })

      it('backfills the text-memo index when upgrading a database with existing rows', async () => {
        const store = await freshStore()
        const s = `"${schemas[schemas.length - 1]!}"`
        const e = await store.transaction((tx) =>
          tx.insertExpectation({
            tenantId: 't',
            reference: 'INV-9',
            account: `G${'A'.repeat(55)}`,
            amount: Money.parse('10', NATIVE),
            memo: { type: 'text', value: 'REF-8' },
          }),
        )
        await pool.query(`DROP TABLE ${s}.refund_links, ${s}.movement_valuations, ${s}.event_prune_state, ${s}.exports, ${s}.accrual_modes, ${s}.expectation_reference_index`)
        await pool.query(`DROP TABLE IF EXISTS ${s}.api_writes, ${s}.movement_source_records, ${s}.source_records, ${s}.networks; DROP INDEX IF EXISTS ${s}.movements_tenant_asset_seq, ${s}.expectations_tenant_due_at`)
        await pool.query(`DELETE FROM ${s}.migrations WHERE version >= 5`)
        await store.migrate()
        const ids = async (key: string) =>
          (await store.getExpectationsByNormalizedReference('t', key)).map((x) => x.id)
        expect(await ids('9')).toEqual([e.id])
        expect(await ids('8')).toEqual([e.id])
        expect(await ids('')).toEqual([])
      })
    })

    it('rejects a schema name that is not a plain identifier', () => {
      expect(() => new PostgresStore({ pool: pool!, schema: 'x"; DROP TABLE y; --' })).toThrow(/Invalid schema name/)
      expect(() => new PostgresStore({})).toThrow(/needs a pool or a connectionString/)
    })

    it('owns and ends a pool it created from a connection string', async () => {
      const store = new PostgresStore({ connectionString: url!, schema: 'unused' })
      await store.close()
      await expect(store.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'a' })).rejects.toThrow()
    })

    it('covers every table with a tenant_id column during tenant removal', async () => {
      const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const store = await freshStore({ schema })
      try {
        const { rows } = await pool!.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.columns
            WHERE table_schema = $1 AND column_name = 'tenant_id'
            ORDER BY table_name`,
          [schema],
        )
        const covered = new Set<string>(TENANT_DELETE_ORDER)
        const missing = rows.map((r) => r.table_name).filter((name) => !covered.has(name))
        expect(missing).toEqual([])
      } finally {
        await store.close()
      }
    })

    it('keeps append-only delete triggers enforced after removal and rolls back half-way failures', async () => {
      const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const s = quoteSchema(schema)
      const store = await freshStore({ schema })
      try {
        for (const [t, a] of [['leaving', `G${'A'.repeat(55)}`], ['staying', `G${'B'.repeat(55)}`]] as const) {
          const { inserted } = await store.transaction((tx) =>
            tx.insertMovements([
              {
                tenantId: t,
                network: 'testnet',
                source: 'horizon',
                externalId: `${t}-1`,
                account: a,
                direction: 'credit',
                kind: 'transfer',
                amount: Money.parse('10', NATIVE),
                ledger: 1,
                occurredAt: new Date('2026-10-05T00:00:00Z'),
              },
            ]),
          )
          await store.transaction((tx) =>
            tx.postJournalEntry({
              tenantId: t,
              movementId: inserted[0]!.id,
              postingNo: 1,
              kind: 'initial',
              description: `init ${t}`,
              lines: [
                { account: 'cash', role: 'cash', side: 'debit', amount: inserted[0]!.amount },
                { account: 'unapplied', role: 'unapplied', side: 'credit', amount: inserted[0]!.amount },
              ],
            }),
          )
        }

        await pool!.query(`
          CREATE FUNCTION ${s}.fail_mid_removal() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
          CREATE TRIGGER fail_mid_removal BEFORE DELETE ON ${s}.movements
            FOR EACH ROW EXECUTE FUNCTION ${s}.fail_mid_removal();
        `)
        await expect(store.removeTenant({ tenantId: 'leaving', actor: 'op', reason: 'test' })).rejects.toThrow(/simulated failure/)
        await pool!.query(`DROP TRIGGER fail_mid_removal ON ${s}.movements; DROP FUNCTION ${s}.fail_mid_removal()`)
        expect(await store.listJournalEntries({ tenantId: 'leaving' })).toHaveLength(1)
        expect(await store.listMovements({ tenantId: 'leaving' })).toHaveLength(1)
        expect((await pool!.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${s}.tenant_removals`)).rows[0]!.n).toBe('0')

        const record = await store.removeTenant({ tenantId: 'leaving', actor: 'alice', reason: 'contract ended' })
        const audit = (await pool!.query(`SELECT * FROM ${s}.tenant_removals WHERE id = $1`, [record.id])).rows[0]
        expect(audit.removed_tenant_id).toBe('leaving')
        expect(audit.actor).toBe('alice')
        expect(audit.reason).toBe('contract ended')
        expect(audit.row_counts.movements).toBe(1)

        await expect(pool!.query(`DELETE FROM ${s}.journal_lines WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
        await expect(pool!.query(`DELETE FROM ${s}.journal_entries WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
        await expect(pool!.query(`DELETE FROM ${s}.events WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
      } finally {
        await store.close()
      }
    })

    it('removes a tenant with 50,000 movements while another tenant writes', async () => {
      const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const s = quoteSchema(schema)
      const store = await freshStore({ schema })
      try {
        await pool!.query(
          `INSERT INTO ${s}.movements (id, tenant_id, network, source, external_id, revision, account, direction, kind, asset, decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
           SELECT 'big-' || g, 'big', 'testnet', 'horizon', 'ext-' || g, 1, $1, 'credit', 'transfer', 'native', 7, 10000000, 1, now(), 'complete', 'pending', now()
           FROM generate_series(1, 50000) AS g`,
          [`G${'A'.repeat(55)}`],
        )
        const [removed, wrote] = await Promise.all([
          store.removeTenant({ tenantId: 'big', actor: 'op', reason: 'offboard' }),
          store.transaction((tx) =>
            tx.insertMovements([
              {
                tenantId: 'other',
                network: 'testnet',
                source: 'horizon',
                externalId: 'other-1',
                account: `G${'B'.repeat(55)}`,
                direction: 'credit',
                kind: 'transfer',
                amount: Money.parse('5', NATIVE),
                ledger: 1,
                occurredAt: new Date(),
              },
            ]),
          ),
        ])
        expect(removed.counts.movements).toBe(50_000)
        expect(wrote.inserted).toHaveLength(1)
        expect(await store.listMovements({ tenantId: 'big' })).toEqual([])
        expect(await store.listMovements({ tenantId: 'other' })).toHaveLength(1)
      } finally {
        await store.close()
      }
    }, 30_000)
  })
}
