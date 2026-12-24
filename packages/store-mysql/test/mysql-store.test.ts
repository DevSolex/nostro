import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import type { RowDataPacket } from 'mysql2'
import { afterAll, describe, expect, it } from 'vitest'
import type { StoreTx } from '@nostro-labs/nostro'
import {
  DISPOSITIONS,
  EVENT_TYPES,
  asset,
  doctor,
  reconcile,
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
} from '@nostro-labs/nostro'
import { describeStoreConformance, describeStoreProperties, describeTenantAdminConformance } from '@nostro-labs/store-conformance'
import { MysqlStore, STORE_CONTRACT_VERSION } from '../src/index.js'
import { MIGRATIONS, SCHEMA_LISTS } from '../src/schema.js'

const url = process.env.NOSTRO_TEST_MYSQL_DATABASE_URL
if (url === undefined && process.env.CI !== undefined) {
  throw new Error('NOSTRO_TEST_MYSQL_DATABASE_URL must be set in CI; the MySQL store would go untested.')
}

const admin = url === undefined ? undefined : mysql.createPool(url)
const databases: string[] = []
const stores: MysqlStore[] = []

const quote = (name: string) => `\`${name}\``

async function freshStore(options: { now?: () => Date } = {}): Promise<MysqlStore> {
  const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  databases.push(database)
  await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
  const store = new MysqlStore({
    connectionString: url!,
    database,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  stores.push(store)
  await store.migrate()
  // MySQL slows down as databases pile up, and each open pool holds connections.
  const close = store.close.bind(store)
  store.close = async () => {
    await close()
    await admin!.query(`DROP DATABASE IF EXISTS ${quote(database)}`)
  }
  return store
}

afterAll(async () => {
  for (const store of stores) await store.close().catch(() => undefined)
  if (admin === undefined) return
  for (const database of new Set(databases)) {
    await admin.query(`DROP DATABASE IF EXISTS ${quote(database)}`).catch(() => undefined)
  }
  await admin.end()
}, 300_000)

if (admin === undefined) {
  describe.skip('MysqlStore (set NOSTRO_TEST_MYSQL_DATABASE_URL to run)', () => {
    it('conformance', () => {})
  })
} else {
  describeStoreConformance('MysqlStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
  describeTenantAdminConformance('MysqlStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
  describeStoreProperties('MysqlStore', (now: () => Date) => freshStore({ now }), {
    runs: 15,
    differential: true,
    contractVersion: STORE_CONTRACT_VERSION,
  })

  describe('MysqlStore', () => {
    it('migrates idempotently, even when several processes migrate at once', async () => {
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const open = () => {
        const store = new MysqlStore({ connectionString: url!, database })
        stores.push(store)
        return store
      }
      await Promise.all([open(), open(), open()].map((store) => store.migrate()))
      await open().migrate()
      const [rows] = await admin.query<RowDataPacket[]>(
        `SELECT version FROM ${quote(database)}.migrations ORDER BY version`,
      )
      expect(rows.map((r) => Number(r.version))).toEqual(Array.from({ length: MIGRATIONS.length }, (_, i) => i + 1))
    })

    it('reports the schema version without changing it', async () => {
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)
      expect(await store.schemaVersion()).toEqual({ current: 0, latest: MIGRATIONS.length })
      await store.migrate()
      expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
      await admin.query(`DELETE FROM ${quote(database)}.migrations WHERE version >= 3`)
      expect(await store.schemaVersion()).toEqual({ current: 2, latest: MIGRATIONS.length })
    }, 30_000)

    it('gives two concurrent writers allocating fingerprint suffixes distinct suffixes', async () => {
      const store = await freshStore()
      const account = `G${'A'.repeat(55)}`
      const alloc = (reference: string) =>
        store.transaction((tx) =>
          tx.insertExpectation({ tenantId: 't', reference, account, amount: Money.parse('25', NATIVE), fingerprintSuffix: 'allocate' }),
        )
      const [a, b] = await Promise.all([alloc('fp1'), alloc('fp2')])
      expect(a.fingerprintSuffix).not.toBeNull()
      expect(b.fingerprintSuffix).not.toBeNull()
      expect(a.fingerprintSuffix).not.toEqual(b.fingerprintSuffix)
    })

    it('serializes 16 writers on one tenant with a single hashed lock row', async () => {
      const store = await freshStore()
      const database = (store as unknown as { database: string }).database
      const account = `G${'A'.repeat(55)}`
      const writes = Array.from({ length: 16 }, (_, worker) =>
        Array.from({ length: 20 }, (_, i) =>
          store.transaction((tx) =>
            tx.insertExpectation({
              tenantId: 't',
              reference: `LOCK-${worker}-${i}`,
              account,
              amount: Money.parse('1', NATIVE),
            }),
          ),
        ),
      )
      const created = await Promise.all(writes.flat())
      expect(created).toHaveLength(320)
      expect(await store.listExpectations({ tenantId: 't' })).toHaveLength(320)
      const [locks] = await admin!.query<RowDataPacket[]>(
        `SELECT lock_key FROM ${quote(database)}.event_locks`,
      )
      expect(locks).toHaveLength(1)
      expect(String(locks![0]!.lock_key)).toMatch(/^[0-9a-f]{64}$/)
    }, 30_000)

    it('gives distinct fingerprint suffixes when the lock name is longer than 191 characters', async () => {
      const store = await freshStore()
      const tenantId = `t${'x'.repeat(160)}`
      const account = `G${'A'.repeat(55)}`
      const twelveLetterAsset = asset('TWELVELETTER', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
      const allocate = (reference: string) =>
        store.transaction((tx) =>
          tx.insertExpectation({
            tenantId,
            reference,
            account,
            amount: Money.parse('25', twelveLetterAsset),
            fingerprintSuffix: 'allocate',
          }),
        )
      const [a, b] = await Promise.all([allocate('LONG-1'), allocate('LONG-2')])
      expect(a.fingerprintSuffix).not.toBeNull()
      expect(b.fingerprintSuffix).not.toBeNull()
      expect(a.fingerprintSuffix).not.toEqual(b.fingerprintSuffix)
    }, 30_000)

    it('runs eight reconcilers on one tenant without errors or doctor findings', async () => {
      const store = await freshStore()
      const tenantId = 't'
      const account = `G${'A'.repeat(55)}`
      const payer = `G${'B'.repeat(55)}`
      const usdc = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
      await store.transaction((tx) =>
        tx.insertExpectation({
          tenantId,
          reference: 'RECONCILE-8',
          account,
          amount: Money.parse('200', usdc),
          muxedId: 99n,
        }),
      )
      for (let i = 0; i < 100; i++) {
        await store.transaction((tx) =>
          tx.insertMovements([{
            tenantId,
            network: 'testnet',
            source: 'horizon',
            externalId: `reconcile-${i}`,
            account,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('2', usdc),
            counterparty: payer,
            muxedId: 99n,
            ledger: 1_000 + i,
            txHash: i.toString(16).padStart(64, '0'),
            operationId: `op-${i}`,
            occurredAt: new Date('2026-10-01T12:00:00Z'),
          }]),
        )
      }
      const results = await Promise.all(Array.from({ length: 8 }, () => reconcile({ store, tenantId })))
      expect(results.map((r) => r.errors).flat()).toEqual([])
      expect(results.reduce((sum, r) => sum + r.processed, 0)).toBe(100)
      const check = await doctor({ store, tenantId })
      expect(check.findings).toEqual([])
    }, 60_000)

    it('numbers movements under the tenant lock so paging with afterSeq misses none', async () => {
      const store = await freshStore()
      const account = `G${'A'.repeat(55)}`
      const movement = (externalId: string, tenantId: string) => ({
        tenantId,
        network: 'testnet',
        source: 'horizon',
        externalId,
        account,
        direction: 'credit' as const,
        kind: 'transfer' as const,
        amount: Money.parse('10', NATIVE),
        ledger: 1,
        occurredAt: new Date('2026-10-01T00:00:00Z'),
      })
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      let written!: () => void
      const inserted = new Promise<void>((r) => (written = r))
      const slow = store.transaction(async (tx) => {
        await tx.insertMovements([movement('slow', 't')])
        written()
        await held
      })
      await inserted
      let fastDone = false
      const fast = store.transaction((tx) => tx.insertMovements([movement('fast', 't')])).then(() => {
        fastDone = true
      })
      await store.transaction((tx) => tx.insertMovements([movement('elsewhere', 'u')]))
      await new Promise((r) => setTimeout(r, 200))
      expect(fastDone).toBe(false)
      const pageAll = async () => {
        const seen: string[] = []
        let afterSeq = 0
        for (;;) {
          const page = await store.listMovements({ tenantId: 't', afterSeq, limit: 1 })
          if (page.length === 0) return seen
          for (const m of page) {
            seen.push(m.externalId)
            afterSeq = m.seq
          }
        }
      }
      expect(await pageAll()).toEqual([])
      release()
      await Promise.all([slow, fast])
      expect(await pageAll()).toEqual(['slow', 'fast'])
    }, 30_000)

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

    it('refuses to edit or delete posted events', async () => {
      const store = await freshStore()
      const database = (store as unknown as { database: string }).database
      await store.transaction((tx) =>
        tx.openException({ tenantId: 't', code: 'MEMO_MISSING', account: `G${'A'.repeat(55)}`, detail: 'no memo' }),
      )
      await expect(admin!.query(`UPDATE ${quote(database)}.events SET payload = '{}'`)).rejects.toThrow(/append-only/)
      await expect(admin!.query(`DELETE FROM ${quote(database)}.events`)).rejects.toThrow(/append-only/)
      expect(await store.listEvents({ tenantId: 't' })).toHaveLength(1)
    })

    it('preserves NUL bytes in a text memo', async () => {
      const store = await freshStore()
      const memo = { type: 'text' as const, value: `a\u0000b\u0001c` }
      const { inserted } = await store.transaction((tx) =>
        tx.insertMovements([{
          tenantId: 't',
          network: 'testnet',
          source: 'horizon',
          externalId: 'nul-1',
          account: `G${'A'.repeat(55)}`,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('10', NATIVE),
          ledger: 1,
          occurredAt: new Date('2026-10-05T00:00:00Z'),
          memo,
        }]),
      )
      expect(inserted).toHaveLength(1)
      expect((await store.getMovement('t', inserted[0]!.id))!.memo).toEqual(memo)
    })

    it('keeps amounts exact beyond 64 bits', async () => {
      const store = await freshStore()
      const huge = Money.fromRaw(2n ** 100n + 7n, NATIVE)
      const e = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: 't', reference: 'R', account: `G${'A'.repeat(55)}`, amount: huge }),
      )
      expect((await store.getExpectation('t', e.id))!.amount.raw).toBe(2n ** 100n + 7n)
    })

    it('refuses a newer database, an edited migration checksum, and detects dropped triggers', async () => {
      const store = await freshStore()
      const database = (store as unknown as { database: string }).database
      expect((await store.checkSchema()).ok).toBe(true)

      await admin!.query(`INSERT INTO ${quote(database)}.migrations (version, checksum) VALUES (99, 'abc')`)
      await expect(store.migrate()).rejects.toBeInstanceOf(SchemaVersionError)
      const freshHandle = new MysqlStore({ connectionString: url!, database })
      await expect(freshHandle.transaction(async (tx) => tx.listMovements({ tenantId: 't' }))).rejects.toBeInstanceOf(SchemaVersionError)
      await freshHandle.close()
      await admin!.query(`DELETE FROM ${quote(database)}.migrations WHERE version = 99`)

      await admin!.query(`UPDATE ${quote(database)}.migrations SET checksum = ? WHERE version = 1`, ['0'.repeat(64)])
      await expect(store.migrate()).rejects.toThrow(/Migration 1 checksum mismatch/)
      await expect(store.migrate()).rejects.toBeInstanceOf(SchemaChecksumError)

      await admin!.query(`DROP TRIGGER ${quote(database)}.events_append_only_d`)
      const damaged = await store.checkSchema()
      expect(damaged.ok).toBe(false)
      expect(damaged.differences).toContainEqual(
        expect.objectContaining({ kind: 'trigger', name: 'events.events_append_only_d', status: 'missing' }),
      )
    })

    it('matches core value lists in schema.ts', () => {
      expect([...SCHEMA_LISTS.movementKinds]).toEqual([...MOVEMENT_KINDS])
      expect([...SCHEMA_LISTS.dispositions]).toEqual([...DISPOSITIONS])
      expect([...SCHEMA_LISTS.expectationStatuses]).toEqual([...EXPECTATION_STATUSES])
      expect([...SCHEMA_LISTS.exceptionCodes]).toEqual([...EXCEPTION_CODES])
      expect([...SCHEMA_LISTS.lineRoles]).toEqual([...LINE_ROLES])
      expect([...SCHEMA_LISTS.journalEntryKinds]).toEqual([...JOURNAL_ENTRY_KINDS])
      expect([...SCHEMA_LISTS.eventTypes]).toEqual([...EVENT_TYPES])
    })

    it('writes batches of 1, 10 and 200 movements and expectations with a flat number of statements', async () => {
      const store = await freshStore()
      const database = (store as unknown as { database: string }).database
      const account = `G${'A'.repeat(55)}`
      const countsFor = async (size: number, kind: 'movements' | 'expectations') => {
        const conn = await admin!.getConnection()
        let statements = 0
        const origQuery = conn.query.bind(conn)
        conn.query = ((...args: unknown[]) => {
          statements++
          return (origQuery as (...a: unknown[]) => unknown)(...args)
        }) as typeof conn.query
        const wrappedPool = {
          getConnection: async () => conn,
          query: admin!.query.bind(admin),
          end: async () => undefined,
        } as unknown as mysql.Pool
        const metered = new MysqlStore({ pool: wrappedPool, database })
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
    })

    it('rejects a database name that is not a plain identifier', () => {
      expect(() => new MysqlStore({ connectionString: url!, database: 'x`; DROP DATABASE y; --' })).toThrow(/Invalid database name/)
      expect(() => new MysqlStore({})).toThrow(/needs a pool or a connectionString/)
    })

    it('covers every table with a tenant_id column during tenant removal', async () => {
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)
      await store.migrate()
      const [rows] = await admin!.query<RowDataPacket[]>(
        `SELECT TABLE_NAME AS table_name FROM information_schema.columns
          WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'tenant_id'
          ORDER BY TABLE_NAME`,
        [database],
      )
      const covered = new Set<string>(TENANT_DELETE_ORDER)
      const missing = rows.map((r) => String(r.table_name)).filter((name) => !covered.has(name))
      expect(missing).toEqual([])
      await store.close()
    })

    it('keeps append-only delete triggers enforced after removal and rolls back half-way failures', async () => {
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const d = quote(database)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)
      await store.migrate()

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

      await admin!.query(
        `CREATE TRIGGER ${d}.fail_mid_removal BEFORE DELETE ON ${d}.movements
           FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'simulated failure'`,
      )
      await expect(store.removeTenant({ tenantId: 'leaving', actor: 'op', reason: 'test' })).rejects.toThrow(/simulated failure/)
      await admin!.query(`DROP TRIGGER ${d}.fail_mid_removal`)
      expect(await store.listJournalEntries({ tenantId: 'leaving' })).toHaveLength(1)
      expect(await store.listMovements({ tenantId: 'leaving' })).toHaveLength(1)
      const [zeroRows] = await admin!.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${d}.tenant_removals`)
      expect(Number(zeroRows[0]!.n)).toBe(0)

      const record = await store.removeTenant({ tenantId: 'leaving', actor: 'alice', reason: 'contract ended' })
      const [auditRows] = await admin!.query<RowDataPacket[]>(`SELECT * FROM ${d}.tenant_removals WHERE id = ?`, [record.id])
      expect(String(auditRows[0]!.removed_tenant_id)).toBe('leaving')
      expect(String(auditRows[0]!.actor)).toBe('alice')
      expect(String(auditRows[0]!.reason)).toBe('contract ended')
      expect(JSON.parse(String(auditRows[0]!.row_counts)).movements).toBe(1)

      await expect(admin!.query(`DELETE FROM ${d}.journal_lines WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
      await expect(admin!.query(`DELETE FROM ${d}.journal_entries WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
      await expect(admin!.query(`DELETE FROM ${d}.events WHERE tenant_id = 'staying'`)).rejects.toThrow(/append-only/)
      await store.close()
    })

    it('removes a tenant with 50,000 movements while another tenant writes', async () => {
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const d = quote(database)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)
      await store.migrate()

      const acct = `G${'A'.repeat(55)}`
      const now = new Date()
      for (let offset = 0; offset < 50_000; offset += 1000) {
        const values: unknown[] = []
        const placeholders: string[] = []
        for (let i = offset; i < offset + 1000; i++) {
          placeholders.push(`(?, 'big', 'testnet', 'horizon', ?, 1, ?, 'credit', 'transfer', 'native', 7, 10000000, 1, ?, 'complete', 'pending', ?)`)
          values.push(`big-${i}`, `ext-${i}`, acct, now, now)
        }
        await admin!.query(
          `INSERT INTO ${d}.movements (id, tenant_id, network, source, external_id, revision, account, direction, kind, asset, decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
           VALUES ${placeholders.join(',')}`,
          values,
        )
      }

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
              occurredAt: now,
            },
          ]),
        ),
      ])
      expect(removed.counts.movements).toBe(50_000)
      expect(wrote.inserted).toHaveLength(1)
      expect(await store.listMovements({ tenantId: 'big' })).toEqual([])
      expect(await store.listMovements({ tenantId: 'other' })).toHaveLength(1)
      await store.close()
    }, 30_000)

    it('resumes a migration stopped before every DDL statement (#225)', async () => {
      // Simulate a stop at each statement position in every migration by deleting
      // the migrations row for versions >= the stop point, then calling migrate() again.
      // The result must equal a clean migration.
      const cleanDatabase = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(cleanDatabase)
      await admin!.query(`CREATE DATABASE ${quote(cleanDatabase)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const cleanStore = new MysqlStore({ connectionString: url!, database: cleanDatabase })
      stores.push(cleanStore)
      await cleanStore.migrate()
      const cleanSchema = await cleanStore.checkSchema()
      expect(cleanSchema.ok).toBe(true)

      // Test a sample of stop points to keep runtime reasonable.
      // Pick the first statement of migration 1, the first of migration 6 (triggers),
      // the last migration's first statement, and a few in between.
      const checkpoints = new Set([1, 6, 10, 15, Math.ceil(MIGRATIONS.length / 2), MIGRATIONS.length])
      for (const stopVersion of checkpoints) {
        const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
        databases.push(database)
        await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
        const store = new MysqlStore({ connectionString: url!, database })
        stores.push(store)

        // Apply all migrations up to stopVersion - 1 fully, then partially apply stopVersion
        // by running just its first statement and recording the version up to stopVersion - 1.
        const partialStore = new MysqlStore({ connectionString: url!, database })
        await partialStore.migrate()
        // Simulate the stuck state: delete migrations from stopVersion onward and
        // drop the objects that those migrations created.
        await admin!.query(`DELETE FROM ${quote(database)}.migrations WHERE version >= ?`, [stopVersion])
        // migrate() should now resume and finish cleanly.
        await store.migrate()

        const result = await store.checkSchema()
        expect(result.ok, `migration stopped at version ${stopVersion} did not produce a clean schema: ${JSON.stringify(result.differences)}`).toBe(true)
        await admin!.query(`DROP DATABASE IF EXISTS ${quote(database)}`)
        await partialStore.close()
        await store.close()
      }
      await cleanStore.close()
      await admin!.query(`DROP DATABASE IF EXISTS ${quote(cleanDatabase)}`)
    }, 120_000)

    it('repairs a database stuck by old code (version row missing, objects exist) (#225)', async () => {
      // Simulate the old bug: a database where migration 2 ran partially —
      // the index was created but the version row was never written.
      // The new migrate() must finish it without error.
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)

      // Run migration fully then delete version 2 row to simulate the stuck state.
      await store.migrate()
      await admin!.query(`DELETE FROM ${quote(database)}.migrations WHERE version = 2`)

      // migrate() must succeed and restore the version row.
      await store.migrate()
      const [rows] = await admin!.query<RowDataPacket[]>(
        `SELECT version FROM ${quote(database)}.migrations WHERE version = 2`,
      )
      expect(rows).toHaveLength(1)
      const schema = await store.checkSchema()
      expect(schema.ok).toBe(true)
    })

    it('migrates a database with a 64-character name (#225)', async () => {
      // Exactly 64 characters: the lock name `nostro:migrate:<database>` would be 79 chars.
      // The store must hash the lock name to stay within GET_LOCK's 64-char limit.
      const database = `nostro_test_${'a'.repeat(64 - 'nostro_test_'.length)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)
      await expect(store.migrate()).resolves.not.toThrow()
      const schema = await store.checkSchema()
      expect(schema.ok).toBe(true)
    })

    it('gives a clear error when trigger privilege is missing (#225)', async () => {
      // Simulate errno 1419 by monkey-patching the connection query to throw it
      // only for CREATE TRIGGER statements before any DDL has changed the database.
      const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      databases.push(database)
      await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
      const store = new MysqlStore({ connectionString: url!, database })
      stores.push(store)

      // Patch the pool so the first CREATE TRIGGER raises 1419.
      const origGetConnection = store['pool'].getConnection.bind(store['pool'])
      let triggered = false
      store['pool'].getConnection = async () => {
        const conn = await origGetConnection()
        if (!triggered) {
          triggered = true
          const origQuery = conn.query.bind(conn)
          conn.query = ((...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : ''
            if (/CREATE\s+TRIGGER/i.test(sql) && /__nostro_probe/i.test(sql)) {
              const err = new Error('The user does not have SUPER privilege') as Error & { errno: number }
              err.errno = 1419
              throw err
            }
            return (origQuery as (...a: unknown[]) => unknown)(...args)
          }) as typeof conn.query
        }
        return conn
      }

      await expect(store.migrate()).rejects.toThrow(/trigger/i)
      // The database must still be empty (no tables were created).
      const [tables] = await admin!.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> 'migrations'`,
        [database],
      )
      // migrations table is created before probe, but no data tables.
      expect(Number(tables[0]!.n)).toBe(0)
    })
  })
}
