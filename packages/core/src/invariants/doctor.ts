/**
 * `doctor()`: check a tenant's records against the invariants.
 *
 * It reads every movement and every journal entry, so it is a batch job, not
 * something to run per request. Each movement is read without locks; a
 * movement that shows a problem is read again inside a transaction, which
 * waits for any writer that was part-way through it, and only what is still
 * wrong then is reported.
 *
 * It writes nothing, unless asked to attest balances (I2): that catches the
 * sources up first, which records new movements as `sync()` would.
 */
import type { Allocation, Disposition, Expectation, JournalEntry, Movement } from '../model/index.js'
import { Money } from '../money/index.js'
import { isPoolAsset } from '../money/index.js'
import type { AssetId } from '../money/index.js'
import type { OutboxEvent, Store, StoreReader } from '../store/index.js'
import { sumAmounts } from '../store/index.js'
import type { AttestOptions, BalanceCheck } from './balances.js'
import { attestBalances } from './balances.js'
import { cashAccount } from '../journal/chart.js'
import { chartForPosting } from '../journal/post.js'
import type { MovementRecords } from './movement.js'
import { checkMovement } from './movement.js'
import type { Finding } from './types.js'

export interface DoctorOptions {
  readonly store: Store
  readonly tenantId: string
  /** Movements and journal entries read per query. Default 500. */
  readonly pageSize?: number
  /** Also attest these accounts' balances against the chain (I2). */
  readonly attest?: Omit<AttestOptions, 'store' | 'tenantId'>
  /** Abort between pages; the current page finishes first. */
  readonly signal?: AbortSignal
  /** Check the event log (I4) as well. Off by default; the log can be large. */
  readonly events?: boolean
}

export interface JournalTotal {
  readonly asset: AssetId
  readonly debits: Money
  readonly credits: Money
}

export interface DoctorReport {
  /** No finding is an error. Warnings do not make a report fail. */
  readonly ok: boolean
  readonly findings: readonly Finding[]
  readonly movements: {
    readonly total: number
    readonly byDisposition: Readonly<Record<Disposition, number>>
    /** When the oldest movement still waiting to be decided happened. */
    readonly oldestPending: Date | null
  }
  readonly journal: {
    readonly entries: number
    /** Per asset across every entry. Debits equal credits when I3 holds. */
    readonly totals: readonly JournalTotal[]
  }
  /** One check per account and asset, or `null` when balances were not attested. */
  readonly balances: readonly BalanceCheck[] | null
  /** Event history examined when `events` was requested; pruned movements are not checked. */
  readonly events: {
    readonly checked: number
    readonly notChecked: number
  }
}

async function recordsOf(reader: StoreReader, tenantId: string, movement: Movement): Promise<MovementRecords> {
  const movementId = movement.id
  return {
    movement,
    refunds: await reader.listRefundLinks({
      tenantId,
      movementIds: [movementId],
    }),
    transfers: await reader.listInternalTransferLinks({
      tenantId,
      movementIds: [movementId],
    }),
    allocations: await reader.listAllocations({ tenantId, movementId }),
    exceptions: await reader.listExceptions({ tenantId, movementId }),
    entries: await reader.listJournalEntries({ tenantId, movementId }),
    poolOperation: isPoolAsset(movement.amount.asset) || (movement.operationId !== null && (await reader.listMovements({tenantId, account: movement.account})).some(m => m.network === movement.network && m.operationId === movement.operationId && isPoolAsset(m.amount.asset))),
  }
}

function expectationFindings(
  expectation: Expectation,
  allocations: readonly Allocation[],
  movements: ReadonlyMap<string, Movement>,
): Finding[] {
  const findings: Finding[] = []
  const allocated = sumAmounts(allocations.map((allocation) => allocation.amount), expectation.amount)

  if (allocated.compare(expectation.amount) > 0) {
    findings.push({
      invariant: 'I1',
      severity: 'error',
      code: 'allocation_over_expectation',
      detail: `expectation ${expectation.id} (${expectation.reference}) is allocated ${allocated.toString()} of ${expectation.amount.toString()}`,
      movementId: null,
      entryId: null,
      account: expectation.account,
      asset: expectation.amount.asset,
    })
  }

  const expectedStatus =
    expectation.status === 'cancelled' ? 'cancelled'
    : allocated.isZero() ? 'open'
    : allocated.equals(expectation.amount) ? 'settled'
    : 'partially_paid'
  if (expectation.status !== expectedStatus) {
    findings.push({
      invariant: 'I1',
      severity: 'error',
      code: 'expectation_status_mismatch',
      detail: `expectation ${expectation.id} (${expectation.reference}) is ${expectation.status} but its allocations total ${allocated.toString()} of ${expectation.amount.toString()} (${expectedStatus})`,
      movementId: null,
      entryId: null,
      account: expectation.account,
      asset: expectation.amount.asset,
    })
  }

  if (expectation.status === 'cancelled' && !allocated.isZero()) {
    findings.push({
      invariant: 'I1',
      severity: 'error',
      code: 'expectation_cancelled_with_allocations',
      detail: `expectation ${expectation.id} (${expectation.reference}) is cancelled but has ${allocated.toString()} allocated to it`,
      movementId: null,
      entryId: null,
      account: expectation.account,
      asset: expectation.amount.asset,
    })
  }

  for (const allocation of allocations) {
    const movement = movements.get(allocation.movementId)
    if (movement === undefined) continue
    if (movement.account !== expectation.account) {
      findings.push({
        invariant: 'I1',
        severity: 'error',
        code: 'allocation_account_mismatch',
        detail: `allocation ${allocation.id} is on movement ${movement.id} (account ${movement.account}) but the expectation ${expectation.id} is on account ${expectation.account}`,
        movementId: movement.id,
        entryId: null,
        account: expectation.account,
        asset: expectation.amount.asset,
      })
    }
    if (movement.direction !== expectation.direction) {
      findings.push({
        invariant: 'I1',
        severity: 'error',
        code: 'allocation_direction_mismatch',
        detail: `allocation ${allocation.id} is on a ${movement.direction} movement but the expectation ${expectation.id} is a ${expectation.direction} expectation`,
        movementId: movement.id,
        entryId: null,
        account: expectation.account,
        asset: expectation.amount.asset,
      })
    }
  }
  return findings
}

function eventChainFinding(movement: Movement, chain: readonly OutboxEvent[], prunedPrefix: boolean): Finding | null {
  let disposition: string | null = null
  for (const event of chain) {
    const payload = event.payload as {
      previous?: string
      movement?: { disposition?: string }
    }
    const previous = payload.previous ?? 'pending'
    const current = payload.movement?.disposition ?? 'pending'
    if (
      (disposition === null && !prunedPrefix && previous !== 'pending') ||
      (disposition !== null && disposition !== previous) ||
      previous === current
    ) {
      return {
        invariant: 'I4',
        severity: 'error',
        code: 'event_chain_broken',
        detail: `movement ${movement.id} has a broken movement.decided chain at event ${event.seq}`,
        movementId: movement.id,
        entryId: null,
        account: movement.account,
        asset: movement.amount.asset,
      }
    }
    disposition = current
  }
  if (disposition !== movement.disposition) {
    return {
      invariant: 'I4',
      severity: 'error',
      code: 'event_chain_broken',
      detail: `movement ${movement.id} is ${movement.disposition} but the last event says ${disposition ?? 'nothing'}`,
      movementId: movement.id,
      entryId: null,
      account: movement.account,
      asset: movement.amount.asset,
    }
  }
  return null
}

export async function doctor(options: DoctorOptions): Promise<DoctorReport> {
  const { store, tenantId } = options
  const limit = options.pageSize ?? 500
  const findings: Finding[] = []
  const byDisposition: Record<Disposition, number> = {
    pending: 0,
    allocated: 0,
    partial: 0,
    exception: 0,
    ignored: 0,
  }
  let total = 0
  let oldestPending: Date | null = null

  // First, so the movements it catches up are checked below too.
  const balances = options.attest === undefined ? null : await attestBalances({ store, tenantId, ...options.attest })
  for (const c of balances ?? []) {
    if (
      c.status === 'match' ||
      c.status === 'supply_match' ||
      c.status === 'not_attested'
    ) continue
  
    if (c.status === 'issuer') {
      findings.push({
        invariant: 'I2',
        severity: 'warning',
        code: 'supply_short',
        detail: c.reason ?? `Issuer supply for ${c.asset} was not attested because the account has an opening.`,
        movementId: null,
        entryId: null,
        account: c.account,
        asset: c.asset,
      })
      continue
    }
  
    const isMissingIssue = c.status === 'supply_missing_issue'
    const isSupply = isMissingIssue || c.status === 'supply_short'
    const parts = isSupply
      ? `accounts ${c.outstanding!.subtract(c.outstanding!.subtract(c.outstanding!)).toString()}, claimable balances, pools, and contracts`
      : ''
  
    findings.push({
      invariant: 'I2',
      severity: isMissingIssue ? 'error' : c.status === 'supply_short' ? 'warning' : 'error',
      code: isMissingIssue ? 'supply_missing_issue' : c.status === 'supply_short' ? 'supply_short' : 'balance_mismatch',
      detail: isSupply
        ? `Horizon reports ${c.outstanding!.toString()} ${c.asset} outstanding (${parts}); recorded issuer movements net to ${c.recorded.toString()}.`
        : `the chain says ${c.account} holds ${c.chain.toString()} ${c.asset}${c.ledger === null ? '' : ` as of ledger ${c.ledger}`}, but its recorded movements add up to ${c.recorded.toString()}`,
      movementId: null,
      entryId: null,
      account: c.account,
      asset: c.asset,
    })
  }

  for (let afterSeq: number | undefined; ; ) {
    if (options.signal?.aborted === true) break
    const page = await store.listMovements({
      tenantId,
      limit,
      ...(afterSeq === undefined ? {} : { afterSeq }),
    })
    const movementIds = page.map((movement) => movement.id)
    const [pageAllocations, pageExceptions, pageEntries, pageRefunds, pageTransfers] = await Promise.all([
      store.listAllocations({ tenantId, movementIds }),
      store.listExceptions({ tenantId, movementIds }),
      store.listJournalEntries({ tenantId, movementIds }),
      store.listRefundLinks({tenantId,movementIds}),
      store.listInternalTransferLinks({ tenantId, movementIds: movementIds }),
    ])
    const allocationsByMovement = new Map<string, typeof pageAllocations>()
    const exceptionsByMovement = new Map<string, typeof pageExceptions>()
    const entriesByMovement = new Map<string, typeof pageEntries>()
    for (const allocation of pageAllocations) {
      allocationsByMovement.set(allocation.movementId, [
        ...(allocationsByMovement.get(allocation.movementId) ?? []),
        allocation,
      ])
    }
    for (const exception of pageExceptions) {
      if (exception.movementId === null) continue
      exceptionsByMovement.set(exception.movementId, [
        ...(exceptionsByMovement.get(exception.movementId) ?? []),
        exception,
      ])
    }
    for (const entry of pageEntries) {
      if (entry.movementId === null) continue
      entriesByMovement.set(entry.movementId, [
        ...(entriesByMovement.get(entry.movementId) ?? []),
        entry,
      ])
    }
    for (const m of page) {
      total += 1
      byDisposition[m.disposition] += 1
      if (m.disposition === 'pending' && (oldestPending === null || m.occurredAt < oldestPending)) {
        oldestPending = m.occurredAt
      }
      let found = checkMovement({
        movement: m,
        refunds: pageRefunds.filter(link=>link.creditMovementId===m.id || link.refundMovementId===m.id),
        transfers: pageTransfers.filter((link) => link.movementIds.includes(m.id)),
        allocations: allocationsByMovement.get(m.id) ?? [],
        exceptions: exceptionsByMovement.get(m.id) ?? [],
        entries: entriesByMovement.get(m.id) ?? [],
        poolOperation: isPoolAsset(m.amount.asset) || (m.operationId !== null && (await store.listMovements({tenantId, account: m.account})).some(x=>x.network === m.network && x.operationId === m.operationId && isPoolAsset(x.amount.asset))),
      })
      if (found.length > 0) {
        found = await store.transaction(async (tx) => {
          const locked = await tx.getMovement(tenantId, m.id)
          return locked === null ? [] : checkMovement(await recordsOf(tx, tenantId, locked))
        })
      }
      findings.push(...found)
    }
    if (page.length < limit) break
    afterSeq = page[page.length - 1]!.seq
  }

  // Every entry, including those with no movement, for the totals and for
  // the balance of entries the movement pass did not see.
  const reported = new Set(findings.map((f) => `${f.code} ${f.entryId}`))
  const sums = new Map<string, { like: Money; debits: bigint; credits: bigint }>()
  const accrualMode = await store.accrualGetMode(tenantId)
  const accruals = new Map<string, Map<string, { amount: bigint; entryId: string }>>()

  // Opening entries have no movement, but are legitimate when they agree with
  // the stored account_openings record (#203).
  const { chart } = await chartForPosting(store, tenantId)
  const openings = await store.listAccountOpenings({ tenantId })
  const expectedOpenings = new Map<string, Map<string, bigint>>()
  for (const opening of openings) {
    const cash = cashAccount(chart.cash, opening.network, opening.account)
    const amounts = new Map<string, bigint>()
    for (const balance of opening.balances) {
      amounts.set(`${balance.amount.asset}/${balance.amount.decimals}`, balance.amount.raw)
    }
    expectedOpenings.set(cash, amounts)
  }
  let entries = 0
  for (let afterSeq: number | undefined; ; ) {
    if (options.signal?.aborted === true) break
    const page = await store.listJournalEntries({
      tenantId,
      limit,
      ...(afterSeq === undefined ? {} : { afterSeq }),
    })
    for (const entry of page) {
      entries += 1
      if (entry.kind === 'accrual' && entry.expectationId !== null) {
        const byRoleAsset = accruals.get(entry.expectationId) ?? new Map()
        for (const line of entry.lines) {
          if (line.role !== 'receivable' && line.role !== 'payable') continue
          const key = `${line.role}/${line.amount.asset}`
          const current = byRoleAsset.get(key) ?? {
            amount: 0n,
            entryId: entry.id,
          }
          current.amount += line.side === 'debit' ? line.amount.raw : -line.amount.raw
          byRoleAsset.set(key, current)
        }
        accruals.set(entry.expectationId, byRoleAsset)
      }
      if (entry.kind === 'opening' && entry.movementId === null) {
        for (const line of entry.lines) {
          if (line.role !== 'cash') continue
          const key = `${line.amount.asset}/${line.amount.decimals}`
          const expected = expectedOpenings.get(line.account)?.get(key)
          if (line.side !== 'debit' || expected === undefined || expected !== line.amount.raw) {
            findings.push({
              invariant: 'I2',
              severity: 'error',
              code: 'opening_mismatch',
              detail: `opening entry ${entry.id} cash line ${line.account} does not match stored account_openings`,
              movementId: null,
              entryId: entry.id,
              account: line.account,
              asset: line.amount.asset,
            })
          }
        }
        const unbalanced = tally(entry, sums)
        if (unbalanced.length > 0 && !reported.has(`journal_unbalanced ${entry.id}`)) {
          findings.push({
            invariant: 'I3',
            severity: 'error',
            code: 'journal_unbalanced',
            detail: `entry ${entry.id} does not balance in ${unbalanced.join(', ')}`,
            movementId: null,
            entryId: entry.id,
            account: null,
          })
        }
        continue
      }
      if (entry.movementId === null || entry.kind === 'manual') {
        for (const line of entry.lines) {
          if (line.role === 'cash' || line.role === 'issued') {
            findings.push({
              invariant: 'I2',
              severity: 'error',
              code: 'manual_entry_touches_cash',
              detail: `entry ${entry.id} is a manual entry but touches ${line.role}`,
              movementId: entry.movementId,
              entryId: entry.id,
              account: line.account,
              asset: line.amount.asset,
            })
          }
        }
      }
      const unbalanced = tally(entry, sums)
      if (unbalanced.length > 0 && !reported.has(`journal_unbalanced ${entry.id}`)) {
        findings.push({
          invariant: 'I3',
          severity: 'error',
          code: 'journal_unbalanced',
          detail: `entry ${entry.id} does not balance in ${unbalanced.join(', ')}`,
          movementId: entry.movementId,
          entryId: entry.id,
          account: null,
          asset: unbalanced[0]!,
        })
      }
    }
    if (page.length < limit) break
    afterSeq = page[page.length - 1]!.seq
  }

  const seenMuxed = new Map<string, string>()
  let after: number | undefined
  for (;;) {
    if (options.signal?.aborted === true) break
    const page = await store.listExpectations({
      tenantId,
      limit,
      ...(after === undefined ? {} : { afterSeq: after }),
    })
    if (page.length === 0) break
    after = page[page.length - 1]!.seq

    // Fetch all allocations for this page of expectations, to check them.
    const expectationIds = page.map((e) => e.id)
    const pageAllocations = await store.listAllocations({
      tenantId,
      expectationIds,
    })
    const allocationsByExpectation = new Map<string, typeof pageAllocations>()
    for (const a of pageAllocations) {
      allocationsByExpectation.set(a.expectationId, [
        ...(allocationsByExpectation.get(a.expectationId) ?? []),
        a,
      ])
    }

    // Fetch the movements for these allocations, to check account/direction.
    const movementIds = [...new Set(pageAllocations.map((a) => a.movementId))]
    const movementMap = new Map<string, Movement>()
    if (movementIds.length > 0) {
      for (const m of await store.listMovements({
        tenantId,
        ids: movementIds,
      })) {
        movementMap.set(m.id, m)
      }
    }

    for (const e of page) {
      // Existing: muxed id duplicate check
      if (e.muxedId !== null) {
        const key = `${e.account}:${e.muxedId.toString()}`
        const first = seenMuxed.get(key)
        if (first === undefined) seenMuxed.set(key, e.id)
        else {
          findings.push({
            invariant: 'I1',
            severity: 'error',
            code: 'muxed_id_duplicate',
            detail: `muxed id ${e.muxedId.toString()} is used by expectations ${first} and ${e.id} on ${e.account}`,
            movementId: null,
            entryId: null,
            account: e.account,
            asset: null,
          })
        }
      }

      const allocs = allocationsByExpectation.get(e.id) ?? []
      const relevantMovements = new Map(
        allocs.flatMap((allocation) => {
          const movement = movementMap.get(allocation.movementId)
          return movement === undefined ? [] : [[movement.id, movement] as const]
        }),
      )
      let suspect = expectationFindings(e, allocs, relevantMovements)
      if (suspect.length > 0) {
        suspect = await store.transaction(async (tx) => {
          const current = await tx.getExpectation(tenantId, e.id, true)
          if (current === null) return []
          const currentAllocations = await tx.listAllocations({ tenantId, expectationId: current.id })
          const currentMovements = new Map<string, Movement>()
          for (const movement of await tx.listMovements({
            tenantId,
            ids: [...new Set(currentAllocations.map((allocation) => allocation.movementId))],
          })) {
            currentMovements.set(movement.id, movement)
          }
          return expectationFindings(current, currentAllocations, currentMovements)
        })
      }
      findings.push(...suspect)

      if (accrualMode) {
        const expectedRole = e.direction === 'credit' ? 'receivable' : 'payable'
        const expectedKey = `${expectedRole}/${e.amount.asset}`
        const byRoleAsset = accruals.get(e.id) ?? new Map()
        const actual = byRoleAsset.get(expectedKey)?.amount ?? 0n
        const wanted = e.status === 'cancelled' ? 0n : e.direction === 'credit' ? e.amount.raw : -e.amount.raw
        const otherRoles = [...byRoleAsset.keys()].filter((key) => key !== expectedKey)
        if (actual !== wanted || otherRoles.length > 0) {
          findings.push({
            invariant: 'I3',
            severity: 'error',
            code: 'accrual_mismatch',
            detail: `expectation ${e.id} (${e.reference}) has accrual balance ${actual} in ${expectedRole} ${e.amount.asset}, expected ${wanted}${otherRoles.length === 0 ? '' : `; unexpected accrual lines: ${otherRoles.join(', ')}`}`,
            movementId: null,
            entryId: byRoleAsset.get(expectedKey)?.entryId ?? byRoleAsset.values().next().value?.entryId ?? null,
            account: e.account,
            asset: e.amount.asset,
          })
        }
      }

    }
    if (page.length < limit) break
  }

  let eventsChecked = 0
  let eventsNotChecked = 0

  // I4: event log integrity (opt-in). One event per decision, no more and no fewer.
  if (options.events === true) {
    const movementsDecided = new Map<string, OutboxEvent[]>()
    const prunedThrough = await store.getEventsPrunedThrough(tenantId)
    for (let afterSeq: number | undefined; ; ) {
      if (options.signal?.aborted === true) break
      const page = await store.listEvents({
        tenantId,
        limit,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      })
      if (page.length === 0) break
      for (const ev of page) {
        if (ev.type !== 'movement.decided') continue
        const chain = movementsDecided.get(ev.subjectId) ?? []
        chain.push(ev)
        movementsDecided.set(ev.subjectId, chain)
      }
      if (page.length < limit) break
      afterSeq = page[page.length - 1]!.seq
    }

    // Re-check findings while holding the movement lock so a concurrent decision
    // and its event cannot be observed on opposite sides of the scan.
    for (let afterSeq: number | undefined; ; ) {
      if (options.signal?.aborted === true) break
      const page = await store.listMovements({
        tenantId,
        limit,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      })
      if (page.length === 0) break
      for (const m of page) {
        if (m.disposition === 'pending') continue
        const chain = movementsDecided.get(m.id) ?? []
        const check = (movement: Movement, retained: readonly OutboxEvent[], pruned: number): {
          readonly findings: Finding[]
          readonly checked: boolean
          readonly notChecked: boolean
        } => {
          if (retained.length === 0 && pruned > 0) return { findings: [], checked: false, notChecked: true }
          if (retained.length === 0) {
            return {
              findings: [{
                invariant: 'I4',
                severity: 'error',
                code: 'event_missing',
                detail: `movement ${movement.id} is ${movement.disposition} but has no movement.decided event`,
                movementId: movement.id,
                entryId: null,
                account: movement.account,
                asset: movement.amount.asset,
              }],
              checked: true,
              notChecked: false,
            }
          }
          const broken = eventChainFinding(movement, retained, pruned > 0)
          return { findings: broken === null ? [] : [broken], checked: true, notChecked: false }
        }

        let result = check(m, chain, prunedThrough)
        if (result.findings.length > 0) {
          result = await store.transaction(async (tx) => {
            const current = await tx.getMovement(tenantId, m.id)
            if (current === null || current.disposition === 'pending') {
              return { findings: [], checked: false, notChecked: false }
            }
            const currentEvents = await tx.listEvents({ tenantId, subjectId: current.id })
            return check(current, currentEvents.filter((event) => event.type === 'movement.decided'), await tx.getEventsPrunedThrough(tenantId))
          })
        }
        eventsChecked += Number(result.checked)
        eventsNotChecked += Number(result.notChecked)
        findings.push(...result.findings)
      }
      if (page.length < limit) break
      afterSeq = page[page.length - 1]!.seq
    }
  }

  return {
    ok: findings.every((f) => f.severity !== 'error'),
    findings,
    movements: { total, byDisposition, oldestPending },
    journal: {
      entries,
      totals: [...sums.values()].map((s) => ({
        asset: s.like.asset,
        debits: Money.fromRaw(s.debits, s.like.asset, s.like.decimals),
        credits: Money.fromRaw(s.credits, s.like.asset, s.like.decimals),
      })),
    },
    balances,
    events: { checked: eventsChecked, notChecked: eventsNotChecked },
  }
}

/** Add an entry's lines to the running totals; returns the assets it does not balance in. */
function tally(entry: JournalEntry, sums: Map<string, { like: Money; debits: bigint; credits: bigint }>): AssetId[] {
  const net = new Map<string, bigint>()
  for (const line of entry.lines) {
    const key = `${line.amount.asset}/${line.amount.decimals}`
    let s = sums.get(key)
    if (s === undefined) sums.set(key, (s = { like: line.amount, debits: 0n, credits: 0n }))
    if (line.side === 'debit') s.debits += line.amount.raw
    else s.credits += line.amount.raw
    net.set(key, (net.get(key) ?? 0n) + (line.side === 'debit' ? line.amount.raw : -line.amount.raw))
  }
  return [...net].filter(([, v]) => v !== 0n).map(([key]) => sums.get(key)!.like.asset)
}
