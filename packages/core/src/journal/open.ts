import type { AccountOpening, NewAccountOpening, NewJournalLine } from '../model/index.js'
import type { Store, StoreTx } from '../store/index.js'
import type { ChartOfAccounts } from './chart.js'
import { cashAccount } from './chart.js'
import { chartForPosting } from './post.js'
import { cursorAfterLedger } from '../sources/horizon/records.js'

const OPENING_SOURCES = ['horizon', 'horizon-fees'] as const

async function postOpeningEntry(tx: StoreTx, opening: AccountOpening, chart: ChartOfAccounts): Promise<void> {
  const assignments = await tx.listAccountEntities({
    tenantId: opening.tenantId,
    network: opening.network,
    account: opening.account,
  })
  const entityId = assignments[0]?.entityId ?? null
  const lines: NewJournalLine[] = []
  for (const balance of opening.balances) {
    lines.push(
      {
        account: cashAccount(chart.cash, opening.network, opening.account),
        entityId,
        role: 'cash',
        side: 'debit',
        amount: balance.amount,
        accrual: false,
      },
      {
        account: chart.opening_balance,
        entityId,
        role: 'opening_balance',
        side: 'credit',
        amount: balance.amount,
        accrual: false,
      },
    )
  }
  await tx.postJournalEntry({
    tenantId: opening.tenantId,
    kind: 'opening',
    effectiveAt: opening.occurredAt,
    description: opening.note ?? `Opening balance at ledger ${opening.ledger}`,
    lines,
  })
}

/**
 * Record a wallet's balances when nostro starts watching it, and post them
 * against `opening_balance`. The codes come from the tenant's stored chart,
 * read in the same transaction, or the default chart when it has none; a
 * `chart` that differs from the stored one is refused with `chart_conflict`.
 */
export async function openAccount(
  store: Store,
  input: NewAccountOpening,
  options: { readonly chart?: ChartOfAccounts } = {},
): Promise<AccountOpening> {
  return store.transaction(async (tx) => {
    const { chart } = await chartForPosting(tx, input.tenantId, options)
    const opening = await tx.insertAccountOpening(input)
    const cursor = cursorAfterLedger(opening.ledger)
    for (const source of OPENING_SOURCES) {
      await tx.setCursor(
        { tenantId: opening.tenantId, network: opening.network, source, account: opening.account },
        cursor,
      )
    }
    await postOpeningEntry(tx, opening, chart)
    return opening
  })
}
