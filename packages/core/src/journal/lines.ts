/**
 * How a movement should be accounted for, and what to post to get there.
 * Pure functions: no store, no clock.
 *
 * Cash is posted once, when a movement is first decided. Anything decided
 * later (an exception resolved by a manual allocation, an ignored movement
 * reclassified) is posted as an adjustment: the difference between how the
 * movement should now be accounted for and how it already is. Nothing is
 * ever edited, and cash is never re-posted, so the cash account reads like
 * the chain.
 */
import type {
  Allocation,
  ExceptionRecord,
  JournalEntry,
  JournalEntryKind,
  InternalTransferLink,
  LineRole,
  Movement,
  NewJournalEntry,
  NewJournalLine,
  Side,
} from '../model/index.js'
import { tradeLeg } from '../model/index.js'
import type { RefundLink } from '../store/index.js'
import { refundCoverage } from '../store/refunds.js'
import { Money, issuerOf } from '../money/index.js'
import type { ChartOfAccounts, PostingRule } from './chart.js'
import { DEFAULT_CHART, accountFor, applyRules } from './chart.js'

/** A line before an account code is chosen for it. */
export interface DesiredLine {
  readonly role: LineRole
  readonly side: Side
  readonly amount: Money
  readonly expectationId: string | null
  readonly exceptionId: string | null
}

/** Exceptions after which leftover money is owed back to a known payer. */
const OWED_BACK = new Set(['OVERPAYMENT', 'DUPLICATE_PAYMENT'])

/**
 * How a movement should be accounted for now, or `null` while it is still
 * pending (undecided movements are not posted).
 *
 * The movement's own side is the full amount: cash for a wallet, `issued`
 * when the account issues the asset. The other side is one line per
 * allocation, plus whatever is left over: owed back, unapplied, unexplained,
 * a fee, or uncategorized if the movement was ignored. Leftovers are always
 * the amount minus allocations, never an exception's amount.
 */
export function desiredLines(
  movement: Movement,
  allocations: readonly Allocation[],
  exceptions: readonly ExceptionRecord[],
  refunds: readonly RefundLink[] = [],
  transfers: readonly InternalTransferLink[] = [],
  poolOperation = false,
): DesiredLine[] | null {
  if (movement.disposition === 'pending') return null

  const credit = movement.direction === 'credit'
  const own: Side = credit ? 'debit' : 'credit'
  const other: Side = credit ? 'credit' : 'debit'

  const latest = exceptions[exceptions.length - 1] ?? null

  const lines: DesiredLine[] = [
    {
      role: issuerOf(movement.amount.asset) === movement.account ? 'issued' : 'cash',
      side: own,
      amount: movement.amount,
      expectationId: null,
      exceptionId: null,
    },
  ]
  if (poolOperation) {
    lines.push({ role: 'conversion', side: other, amount: movement.amount, expectationId: null, exceptionId: null })
    return lines
  }
  const trade = allocations.length === 0 ? tradeLeg(movement) : null
  if (trade !== null) {
    lines.push({
      role: 'conversion',
      side: other,
      amount: movement.amount,
      expectationId: null,
      exceptionId: null,
    })
    return lines
  }

  const transfer = transfers.find((link) => link.movementIds.includes(movement.id))
  if (transfer !== null && transfer !== undefined && allocations.length === 0 && refunds.length === 0) {
    const role: LineRole = transfer.sameEntity ? 'in_transit' : credit ? 'due_to' : 'due_from'
    lines.push({
      role,
      side: other,
      amount: movement.amount,
      expectationId: null,
      exceptionId: null,
    })
    return lines
  }
  const refund = refunds.find(link => link.refundMovementId === movement.id)
  if (refund) {
    if (refund.residualAmount.isPositive()) lines.push({role:'refund_clearing',side:'debit',amount:refund.residualAmount,expectationId:null,exceptionId:null})
    const expense=refund.amount.subtract(refund.residualAmount)
    if (expense.isPositive()) lines.push({role:'uncategorized_expense',side:'debit',amount:expense,expectationId:null,exceptionId:null})
    return lines
  }
  const returned = refundCoverage(movement, refunds)
  if (returned.isPositive())
    lines.push({
      role: 'refund_clearing',
      side: other,
      amount: returned,
      expectationId: null,
      exceptionId: null,
    })
  let left = movement.amount.subtract(returned)
  for (const a of allocations) {
    lines.push({
      role: credit ? 'receivable' : 'payable',
      side: other,
      amount: a.amount,
      expectationId: a.expectationId,
      exceptionId: null,
    })
    left = left.subtract(a.amount)
  }
  if (left.isPositive()) {
    let role: LineRole
    if (movement.kind === 'mint') {
      role = 'deposit_clearing'
    } else if (movement.kind === 'burn') {
      role = 'redemption_payable'
    } else if (movement.kind === 'clawback') {
      role = 'clawback'
    } else if (movement.disposition === 'ignored') {
      role = movement.kind === 'fee' ? 'network_fees' : credit ? 'uncategorized_income' : 'uncategorized_expense'
    } else if (credit) {
      role = latest !== null && OWED_BACK.has(latest.code) ? 'customer_credit' : 'unapplied'
    } else {
      role = 'unexplained'
    }
    lines.push({
      role,
      side: other,
      amount: left,
      expectationId: null,
      exceptionId: latest?.id ?? null,
    })
  }
  return lines
}

const keyOf = (l: { role: LineRole; amount: Money; expectationId?: string | null }) =>
  `${l.role}|${l.amount.asset}|${l.expectationId ?? ''}`

/**
 * What to post so the movement's entries add up to `desired`: per (role,
 * asset, expectation), the desired balance minus the posted one. Empty when
 * the books already say the right thing.
 */
export function diffLines(desired: readonly DesiredLine[], existing: readonly JournalEntry[]): DesiredLine[] {
  interface Slot {
    role: LineRole
    like: Money
    expectationId: string | null
    exceptionId: string | null
    want: bigint
    have: bigint
  }
  const slots = new Map<string, Slot>()
  const slot = (l: DesiredLine | JournalEntry['lines'][number]): Slot => {
    const k = keyOf(l)
    let s = slots.get(k)
    if (s === undefined) {
      s = {
        role: l.role,
        like: l.amount,
        expectationId: l.expectationId,
        exceptionId: null,
        want: 0n,
        have: 0n,
      }
      slots.set(k, s)
    }
    return s
  }
  const signed = (side: Side, raw: bigint) => (side === 'debit' ? raw : -raw)
  for (const l of desired) {
    const s = slot(l)
    s.want += signed(l.side, l.amount.raw)
    s.exceptionId = l.exceptionId
  }
  for (const e of existing) {
    for (const l of e.lines) {
      const s = slot(l)
      s.have += signed(l.side, l.amount.raw)
      s.exceptionId ??= l.exceptionId
    }
  }
  const out: DesiredLine[] = []
  for (const s of slots.values()) {
    const delta = s.want - s.have
    if (delta === 0n) continue
    out.push({
      role: s.role,
      side: delta > 0n ? 'debit' : 'credit',
      amount: Money.fromRaw(delta > 0n ? delta : -delta, s.like.asset, s.like.decimals),
      expectationId: s.expectationId,
      exceptionId: s.exceptionId,
    })
  }
  return out
}

function label(m: Money): string {
  const asset = m.asset === 'native' ? 'XLM' : m.asset.slice(0, m.asset.indexOf(':'))
  return `${m.toString()} ${asset}`
}

function describe(kind: JournalEntryKind, movement: Movement): string {
  const what =
    movement.kind === 'fee'
      ? `Network fee ${label(movement.amount)}`
      : `${movement.direction === 'credit' ? 'Received' : 'Sent'} ${label(movement.amount)}`
  if (kind === 'initial') return what
  return `${kind === 'reclass' ? 'Reclassified' : 'Corrected'}: ${what}`
}

export interface PostingPlanOptions {
  readonly poolOperation?: boolean
  readonly refunds?: readonly RefundLink[]
  readonly transfers?: readonly InternalTransferLink[]
  readonly chart?: ChartOfAccounts
  /**
   * Ordered posting rules checked before the chart. The first matching rule
   * wins. Rules never move an existing slot: `planPosting` already keeps each
   * slot in the account it was first posted to.
   */
  readonly rules?: readonly PostingRule[]
  /**
   * The reference and metadata of the expectations the movement's lines are
   * tied to, by expectation id, as they are now. `postMovement()` loads them
   * in its transaction; without them, reference and metadata rules cannot
   * match.
   */
  readonly expectations?: ReadonlyMap<string, RuleExpectation>
  /**
   * Append-only account moves (`from` → `to`) observed for this tenant (#204).
   * A slot first posted to `from` is followed to its latest destination when
   * later adjustments are planned.
   */
  readonly accountMoves?: ReadonlyMap<string, string>
  /** Entity attribution override for posted lines (e.g. entity-scoped moves). */
  readonly entityId?: string | null
}

/** What a posting rule may see of an expectation. */
export interface RuleExpectation {
  readonly reference: string
  readonly metadata: Readonly<Record<string, string>> | null
}

/**
 * The next journal entry for a movement, or `null` if none is needed.
 *
 * - `initial` (no entries yet): dated when the money moved.
 * - `reclass` (cash untouched): dated by the store's clock, because applying
 *   cash happens when it is applied, and back-dating would rewrite what the
 *   books said for a period that may already be closed.
 * - `correction` (the cash leg changes): dated like the original entry, so
 *   cash by date still matches the chain.
 *
 * A line keeps the account its slot was first posted to, so a later chart
 * change cannot strand a balance in an account nothing reverses.
 */
export function planPosting(
  movement: Movement,
  allocations: readonly Allocation[],
  exceptions: readonly ExceptionRecord[],
  existing: readonly JournalEntry[],
  options: PostingPlanOptions = {},
): NewJournalEntry | null {
  const desired = desiredLines(movement, allocations, exceptions, options.refunds, options.transfers, options.poolOperation)
  if (desired === null) return null

  const delta = diffLines(desired, existing)
  if (delta.length === 0) return null

  const chart = options.chart ?? DEFAULT_CHART
  const rules = options.rules ?? []
  const expectations = options.expectations ?? new Map<string, RuleExpectation>()
  const posted = new Map<string, { account: string; rule: string | null }>()
  for (const e of existing) for (const l of e.lines) posted.set(keyOf(l), { account: l.account, rule: l.rule ?? null })

  const pick = (l: DesiredLine): { account: string; rule: string | null } => {
    // A slot keeps the account it was first posted to, and the rule that chose it,
    // but follows any later account move (#204).
    const prior = posted.get(keyOf(l))
    if (prior !== undefined) {
      const moved = options.accountMoves?.get(prior.account)
      return moved === undefined ? prior : { ...prior, account: moved }
    }

    if (rules.length > 0) {
      const expectation = l.expectationId === null ? undefined : expectations.get(l.expectationId)
      const match = applyRules(rules, {
        role: l.role,
        asset: l.amount.asset,
        account: movement.account,
        network: movement.network,
        direction: movement.direction,
        kind: movement.kind,
        counterparty: movement.counterparty,
        expectationRef: expectation?.reference ?? null,
        expectationMetadata: expectation?.metadata ?? null,
      })
      if (match !== null) {
        const moved = options.accountMoves?.get(match.account)
        return { account: moved ?? match.account, rule: match.label }
      }
    }

    const target = accountFor(chart, l.role, movement.network, movement.account)
    return { account: options.accountMoves?.get(target) ?? target, rule: null }
  }

  const lines: NewJournalLine[] = delta.map((l) => {
    const { account, rule } = pick(l)
    return {
      account,
      rule,
      entityId: options.entityId ?? movement.entityId ?? null,
      role: l.role,
      side: l.side,
      amount: l.amount,
      expectationId: l.expectationId,
      exceptionId: l.exceptionId,
    }
  })

  const kind: JournalEntryKind =
    existing.length === 0
      ? 'initial'
      : delta.some((l) => l.role === 'cash' || l.role === 'issued')
        ? 'correction'
        : 'reclass'
  const base = {
    tenantId: movement.tenantId,
    movementId: movement.id,
    postingNo: existing.length + 1,
    kind,
    description: describe(kind, movement),
    lines,
  }
  if (kind === 'initial') return { ...base, effectiveAt: movement.occurredAt }
  if (kind === 'correction') return { ...base, effectiveAt: existing[0]!.effectiveAt }
  return base
}
