import { describe, expect, it } from 'vitest'
import {
  MemoryStore,
  Money,
  accountMovesFromEntries,
  asset,
  doctor,
  moveAccount,
  openAccount,
  planPosting,
} from '../src/index.js'
import type { JournalEntry, Movement } from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)

function usdc(v: string) {
  return Money.parse(v, USDC)
}

function movement(over: Partial<Movement> = {}): Movement {
  return {
    id: 'm1',
    tenantId: T,
    seq: 1,
    network: 'testnet',
    source: 'horizon',
    externalId: 'effect-1',
    revision: 1,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    counterparty: null,
    muxedId: null,
    memo: null,
    entityId: null,
    occurredAt: new Date('2026-10-05T12:00:00Z'),
    ...over,
  }
}

describe('opening entries and doctor (#203)', () => {
  it('accepts an opening entry matching the stored account_openings record', async () => {
    const store = new MemoryStore()
    await openAccount(store, {
      tenantId: T,
      network: 'testnet',
      account: ACCOUNT,
      ledger: 1,
      balances: [{ amount: usdc('100'), lastModifiedLedger: 1 }],
    })

    const report = await doctor({ store, tenantId: T })
    expect(report.ok).toBe(true)
    expect(report.findings).toEqual([])
  })

  it('reports opening_mismatch when a stored opening is missing', async () => {
    const store = new MemoryStore()
    await store.postJournalEntry({
      tenantId: T,
      kind: 'opening',
      description: 'unbacked opening',
      lines: [
        { account: `assets:stellar:testnet:${ACCOUNT}`, role: 'cash', side: 'debit', amount: usdc('5'), expectationId: null, exceptionId: null },
        { account: 'equity:opening-balances', role: 'opening_balance', side: 'credit', amount: usdc('5'), expectationId: null, exceptionId: null },
      ],
    })

    const report = await doctor({ store, tenantId: T })
    expect(report.findings.map((f) => f.code)).toContain('opening_mismatch')
  })
})

describe('account moves (#204)', () => {
  it('respects account moves in later posting plans', () => {
    const m = movement()
    const initial = planPosting(m, [], [], [])!
    const moved = planPosting(m, [], [], [], {
      accountMoves: new Map([['liabilities:unapplied-receipts', 'liabilities:unapplied-stellar']]),
    })!
    const before = initial.lines.find((l) => l.role === 'unapplied')?.account
    const after = moved.lines.find((l) => l.role === 'unapplied')?.account
    expect(after).toBe('liabilities:unapplied-stellar')
    expect(after).not.toBe(before)
  })

  it('refuses custom-chart cash accounts and reconstructs migration maps', async () => {
    const store = new MemoryStore()
    await expect(
      moveAccount({ store, tenantId: T, from: '1000-wallet', to: '1001-other', cashAccounts: ['1000-wallet'] })
    ).rejects.toThrow(/cash account/)

    const entries: JournalEntry[] = [
      {
        id: 'e1', tenantId: T, seq: 1, movementId: null, postingNo: null,
        kind: 'reclass', effectiveAt: new Date(), postedAt: new Date(),
        description: 'Account migration: liabilities:a → liabilities:b',
        lines: [
          { account: 'liabilities:a', role: 'other', side: 'credit', amount: usdc('10'), expectationId: null, exceptionId: null },
          { account: 'liabilities:b', role: 'other', side: 'debit', amount: usdc('10'), expectationId: null, exceptionId: null },
        ],
      },
    ]
    expect(accountMovesFromEntries(entries).get('liabilities:a')).toBe('liabilities:b')
  })
})
