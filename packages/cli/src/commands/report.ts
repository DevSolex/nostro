/**
 * `nostro report <kind> [options]`
 *
 * Supported sub-commands (issues #56, #57, #218 and #222):
 *   trial-balance   Per-account, per-asset totals and net balances
 *   ledger          Account ledger with opening balance and running total
 *   balance-sheet   Assets, liabilities, equity and current earnings
 *   income          Income and expense accounts for a period
 *   intercompany    Balances between the tenant's entities, pair by pair
 *   holdings        Wallet holdings with cost, closing price and unrealised gain
 */
import {
  accountLedger,
  balanceSheet,
  incomeStatement,
  trialBalance,
  agingReport,
  reportChanges,
  costBasis,
  costBasisJson,
  holdings,
  holdingsJson,
  trialBalanceJson,
  accountLedgerJson,
  balanceSheetJson,
  incomeStatementJson,
  reportChangesJson,
  validateAccountKinds,
  isCostBasisMethod,
  COST_BASIS_METHODS,
  Money,
  intercompanyReport,
  intercompanyReportJson,
  parseAsset,
  journalCsvCell,
  journalCsvRow,
} from '@nostro-labs/nostro'
import type { CostBasisMethod, AssetId, OpeningCosts, AccountKindMap } from '@nostro-labs/nostro'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { COMMON, UsageError, date, flag, positionals, string, strings, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, table, write } from '../io.js'

/** Format a bigint amount into a human-readable decimal string. */
function fmt(raw: bigint, decimals: number): string {
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  if (decimals === 0) return `${neg ? '-' : ''}${abs}`
  const str = abs.toString().padStart(decimals + 1, '0')
  const whole = str.slice(0, str.length - decimals) || '0'
  const frac = str.slice(str.length - decimals)
  return `${neg ? '-' : ''}${whole}.${frac}`
}

function shortAsset(asset: string): string {
  if (asset === 'native') return 'XLM'
  const colon = asset.indexOf(':')
  if (colon === -1) return asset
  const code = asset.slice(0, colon)
  const issuer = asset.slice(colon + 1)
  if (issuer.length <= 8) return asset
  return `${code}:${issuer.slice(0, 4)}...${issuer.slice(-4)}`
}

function shortAccount(account: string): string {
  return account.length > 12 ? `${account.slice(0, 4)}...${account.slice(-4)}` : account
}

/** Read a kinds file: `{"<account code>": "asset" | "liability" | "equity" | "income" | "expense"}`. */
export async function readKinds(path: string): Promise<AccountKindMap> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new UsageError(`Cannot read --kinds ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return validateAccountKinds(parsed)
  } catch (error) {
    throw new UsageError(`--kinds ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Read `{"<wallet>": {"<asset>": "<cost>"}}`, costs in the reporting asset. */
async function readOpeningCosts(path: string, reportingAsset: AssetId): Promise<OpeningCosts> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new UsageError(`Cannot read --opening-costs ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObject(parsed)) throw new UsageError('--opening-costs must be a JSON object: {"<wallet>": {"<asset>": "<cost>"}}.')
  const out: Record<string, Record<string, Money>> = {}
  for (const [wallet, assets] of Object.entries(parsed)) {
    if (!isObject(assets)) throw new UsageError(`--opening-costs: ${wallet} must map asset ids to costs.`)
    out[wallet] = {}
    for (const [assetId, cost] of Object.entries(assets)) {
      if (typeof cost !== 'string') throw new UsageError(`--opening-costs: the cost of ${assetId} in ${wallet} must be a decimal string, e.g. "12.50".`)
      try {
        out[wallet]![assetId === 'native' ? assetId : parseAsset(assetId)] = Money.parse(cost, reportingAsset)
      } catch (error) {
        throw new UsageError(`--opening-costs: ${wallet} ${assetId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return out
}

/**
 * The one place the CLI refuses `--consolidated` together with `--entity`: a
 * consolidated report is the whole group by definition, so an entity filter
 * cannot apply to it (issue #218).
 */
function refuseConsolidatedWithEntity(entityId: string | undefined, consolidated: boolean): void {
  if (consolidated && entityId !== undefined) {
    throw new UsageError('--consolidated reports the whole group and cannot be combined with --entity.')
  }
}

export const report: Command = {
  name: 'report',
  summary: 'Trial balance, account ledger, balance sheet, income statement, aging, intercompany, changes, gains, and holdings',
  usage: '<trial-balance|ledger|balance-sheet|income|aging|intercompany|changes|gains|holdings> [options]',
  help: `Run accounting reports.

Subcommands:
  trial-balance        Per-account, per-asset totals and net balances as of --as-of
  ledger               Account ledger with running balance; requires --account and --asset
  balance-sheet        Assets, liabilities, equity + current earnings as of --as-of
  income               Income and expense accounts for a period
  aging                Aging of open expectations and unexplained money as of --as-of
  intercompany         Balances between entities of the tenant, as of --as-of
  changes              Journal entries that changed the report between two --known-at snapshots
  gains                Realised gains and open lots for a period (--from and --to)
  holdings             Wallet holdings: quantity, cost, closing price, market value and unrealised gain

Options:
  --as-of <date>       Balance as of this instant (trial-balance, balance-sheet, aging, intercompany, changes, holdings)
  --known-at <date>    Reproduce the report as it was known at this instant (all reports)
  --known-at-before <date>  Earlier snapshot boundary for the changes report
  --account <code>     Account code (ledger, gains)
  --asset <id>         Asset id, e.g. "native" or "USDC:GA5Z..." (ledger, gains)
  --entity <id>        Only lines belonging to this entity
  --by <dimension>     trial-balance: split every account by this dimension's value
  --consolidated       Eliminate matched due-to/due-from between entities (trial-balance, balance-sheet)
  --from <date>        Period start, inclusive (ledger, income, gains)
  --to <date>          Period end, exclusive (ledger, income, gains)
  --buckets <n,n,...>  Aging bucket boundaries, comma-separated (default 30,60,90)
  --method <fifo|lifo> gains and holdings: lot matching method (default fifo); anything else is refused
  --price <asset>=<decimal>  holdings: closing price per unit, in the reporting asset; repeat for
                        each asset (or comma-separate them). Assets are full ids, e.g.
                        --price native=0.2512. The reporting asset itself is always 1.
  --all                holdings: include wallets whose balance is zero
  --opening-costs <file.json>  gains and holdings: what each opening balance cost, as
                        {"<wallet G...>": {"<asset id>": "<cost>"}}, in the reporting asset
  --reporting-asset <id>  gains and holdings: the currency of valuations, opening costs and prices
                        (default: the valuations', else USD)
  --kinds <file.json>  balance-sheet, income: the kind of each account code with no standard
                        prefix, as {"2100-unapplied": "liability", "6100-fees": "expense"}.
                        Kinds: asset, liability, equity, income, expense. A code with no prefix
                        and no kind is refused (exit 1), listing every such code.
  --csv                Output aging or holdings report as CSV (full asset ids)

Amounts in --json are decimal strings with the asset's full precision. Assets are
shown as CODE:ISSUER (shortened in text, full in CSV and JSON), so two issuers of
one code never share a row.
${COMMON_HELP}`,
  options: {
    ...COMMON,
    'as-of': { type: 'string' },
    'known-at': { type: 'string' },
    'known-at-before': { type: 'string' },
    account: { type: 'string' },
    asset: { type: 'string' },
    entity: { type: 'string' },
    by: { type: 'string' },
    consolidated: { type: 'boolean' },
    from: { type: 'string' },
    to: { type: 'string' },
    buckets: { type: 'string' },
    method: { type: 'string' },
    price: { type: 'string', multiple: true },
    all: { type: 'boolean' },
    'opening-costs': { type: 'string' },
    kinds: { type: 'string' },
    'reporting-asset': { type: 'string' },
    csv: { type: 'boolean' },
  },
  async run(args, io) {
    const [sub] = positionals(args, 1)
    const tenantId = tenant(args, io)
    const isJson = flag(args, 'json')
    const entityId = string(args, 'entity')
    const entity = entityId === undefined ? {} : { entityId }
    const knownAt = date(args, 'known-at')
    const kindsFile = string(args, 'kinds')
    const kinds = kindsFile === undefined ? {} : { kindMap: await readKinds(resolve(io.cwd, kindsFile)) }

    if (sub === 'trial-balance') {
      const asOf = date(args, 'as-of')
      const by = string(args, 'by')
      const consolidated = flag(args, 'consolidated')
      refuseConsolidatedWithEntity(entityId, consolidated)
      return withStore(args, io, async (store) => {
        const report = await trialBalance({
          store,
          tenantId,
          ...(asOf !== undefined ? { asOf } : {}),
          ...(knownAt !== undefined ? { knownAt } : {}),
          ...(entityId === undefined ? {} : { entityId }),
          ...(consolidated ? { consolidated } : {}),
          ...(by === undefined ? {} : { by }),
        })
        if (isJson) {
          await write(io.stdout, json(trialBalanceJson(report, by === undefined ? {} : { by })))
        } else {
          const rows: string[][] = [
            by === undefined
              ? ['Account', 'Asset', 'Debits', 'Credits', 'Net']
              : ['Account', 'Dimension', 'Asset', 'Debits', 'Credits', 'Net'],
          ]
          for (const l of report.lines) {
            rows.push([
              l.account,
              ...(by === undefined ? [] : [l.dimension ?? '']),
              shortAsset(l.asset),
              fmt(l.totalDebits, l.decimals),
              fmt(l.totalCredits, l.decimals),
              fmt(l.netBalance, l.decimals),
            ])
          }
          await write(io.stdout, table(rows))
          if (report.eliminations.length > 0) {
            await write(io.stdout, `\nEliminated intercompany (consolidated):\n`)
            const removed: string[][] = [['Account', 'Asset', 'Removed']]
            for (const e of report.eliminations) {
              removed.push([e.account, shortAsset(e.asset), fmt(e.removed, e.decimals)])
            }
            await write(io.stdout, table(removed))
          }
          await write(io.stdout, `\nBalanced: ${report.balanced ? 'yes' : 'NO — entries do not balance'}\n`)
        }
        return report.balanced ? 0 : 1
      })
    }

    if (sub === 'ledger') {
      const account = string(args, 'account')
      const assetId = string(args, 'asset')
      if (account === undefined) throw new UsageError('ledger requires --account <code>.')
      if (assetId === undefined) throw new UsageError('ledger requires --asset <id>.')
      const from = date(args, 'from')
      const to = date(args, 'to')
      return withStore(args, io, async (store) => {
        const ledger = await accountLedger({ store, tenantId, account, asset: assetId, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(knownAt !== undefined ? { knownAt } : {}), ...entity })
        if (isJson) {
          await write(io.stdout, json(accountLedgerJson(ledger)))
        } else {
          const { decimals } = ledger
          await write(io.stdout, `Account: ${account}  Asset: ${shortAsset(assetId)}\n`)
          await write(io.stdout, `Opening balance: ${fmt(ledger.openingBalance, decimals)}\n\n`)
          const rows: string[][] = [['Date', 'Entry', 'Tx', 'Description', 'Dr', 'Cr', 'Balance']]
          for (const l of ledger.lines) {
            rows.push([
              l.effectiveAt.toISOString().slice(0, 10),
              l.entryId.slice(0, 8),
              l.txHash === null ? '' : `${l.txHash.slice(0, 8)}…`,
              l.description.slice(0, 40),
              l.side === 'debit' ? fmt(l.amount.raw, l.amount.decimals) : '',
              l.side === 'credit' ? fmt(l.amount.raw, l.amount.decimals) : '',
              fmt(l.runningBalance, l.amount.decimals),
            ])
          }
          await write(io.stdout, table(rows))
          await write(io.stdout, `\nClosing balance: ${fmt(ledger.closingBalance, decimals)}\n`)
        }
        return 0
      })
    }

    if (sub === 'balance-sheet') {
      const asOf = date(args, 'as-of')
      const consolidated = flag(args, 'consolidated')
      refuseConsolidatedWithEntity(entityId, consolidated)
      return withStore(args, io, async (store) => {
        const bs = await balanceSheet({
          store,
          tenantId,
          ...kinds,
          ...(asOf !== undefined ? { asOf } : {}),
          ...(knownAt !== undefined ? { knownAt } : {}),
          ...(entityId === undefined ? {} : { entityId }),
          ...(consolidated ? { consolidated } : {}),
        })
        if (isJson) {
          await write(io.stdout, json(balanceSheetJson(bs)))
        } else {
          for (const section of bs.sections) {
            if (section.accounts.length === 0) continue
            await write(io.stdout, `\n=== ${section.kind.toUpperCase()} ===\n`)
            const rows = section.accounts.map(a => [a.account, shortAsset(a.asset), fmt(a.balance, a.decimals)])
            await write(io.stdout, table(rows))
          }
          if (bs.paymentsApplied.length > 0) {
            await write(io.stdout, `\n=== PAYMENTS APPLIED ===\n`)
            await write(io.stdout, `${bs.paymentsAppliedNote}\n`)
            const rows = bs.paymentsApplied.map(a => [a.account, a.role, shortAsset(a.asset), fmt(a.balance, a.decimals)])
            await write(io.stdout, table(rows))
          }
          if (bs.currentEarnings.length > 0) {
            await write(io.stdout, `\n=== CURRENT EARNINGS ===\n`)
            const rows = bs.currentEarnings.map(e => ['(net income)', shortAsset(e.asset), fmt(e.amount, e.decimals)])
            await write(io.stdout, table(rows))
          }
          if (bs.eliminations.length > 0) {
            await write(io.stdout, `\n=== ELIMINATED INTERCOMPANY (CONSOLIDATED) ===\n`)
            const rows = bs.eliminations.map(e => [e.account, shortAsset(e.asset), fmt(e.removed, e.decimals)])
            await write(io.stdout, table(rows))
          }
          await write(io.stdout, `\nBalanced: ${bs.balanced ? 'yes' : 'NO'}\n`)
        }
        return bs.balanced ? 0 : 1
      })
    }

    if (sub === 'income') {
      const from = date(args, 'from')
      const to = date(args, 'to')
      return withStore(args, io, async (store) => {
        const stmt = await incomeStatement({ store, tenantId, ...kinds, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(knownAt !== undefined ? { knownAt } : {}), ...entity })
        if (isJson) {
          await write(io.stdout, json(incomeStatementJson(stmt)))
        } else {
          await write(io.stdout, `\n=== INCOME ===\n`)
          const income = stmt.lines.filter(l => l.kind === 'income')
          if (income.length > 0) await write(io.stdout, table(income.map(l => [l.account, shortAsset(l.asset), fmt(l.amount, l.decimals)])))
          await write(io.stdout, `\n=== EXPENSES ===\n`)
          const expenses = stmt.lines.filter(l => l.kind === 'expense')
          if (expenses.length > 0) await write(io.stdout, table(expenses.map(l => [l.account, shortAsset(l.asset), fmt(l.amount, l.decimals)])))
          await write(io.stdout, `\n=== NET RESULT ===\n`)
          if (stmt.netResult.length > 0) await write(io.stdout, table(stmt.netResult.map(r => [shortAsset(r.asset), fmt(r.amount, r.decimals)])))
        }
        return 0
      })
    }

    if (sub === 'aging') {
      const asOf = date(args, 'as-of')
      const bucketsArg = string(args, 'buckets')
      const buckets = bucketsArg !== undefined
        ? bucketsArg.split(',').map((s) => { const n = parseInt(s.trim(), 10); if (isNaN(n)) throw new UsageError(`--buckets: ${s} is not an integer`); return n })
        : undefined
      const isCsv = flag(args, 'csv')
      return withStore(args, io, async (store) => {
        const report = await agingReport({
          store,
          tenantId,
          ...(asOf !== undefined ? { asOf } : {}),
          ...(buckets !== undefined ? { buckets } : {}),
          ...entity,
        })
        if (isJson) {
          await write(io.stdout, json({
            tenantId: report.tenantId,
            asOf: report.asOf.toISOString(),
            buckets: [...report.buckets],
            receivables: {
              items: report.receivables.items.map((i) => ({
                expectationId: i.expectationId,
                reference: i.reference,
                account: i.account,
                direction: i.direction,
                asset: i.asset,
                originalAmount: i.originalAmount.toString(),
                remainingAmount: i.remainingAmount.toString(),
                dueAt: i.dueAt?.toISOString() ?? null,
                daysPastDue: i.daysPastDue,
                bucket: i.bucket,
              })),
              byAsset: report.receivables.byAsset.map((a) => ({
                asset: a.asset,
                totalRemaining: a.totalRemaining.toString(),
                buckets: a.buckets.map((b) => ({ bucket: b.bucket, count: b.count, total: b.total.toString() })),
              })),
            },
            payables: {
              items: report.payables.items.map((i) => ({
                expectationId: i.expectationId,
                reference: i.reference,
                account: i.account,
                direction: i.direction,
                asset: i.asset,
                originalAmount: i.originalAmount.toString(),
                remainingAmount: i.remainingAmount.toString(),
                dueAt: i.dueAt?.toISOString() ?? null,
                daysPastDue: i.daysPastDue,
                bucket: i.bucket,
              })),
              byAsset: report.payables.byAsset.map((a) => ({
                asset: a.asset,
                totalRemaining: a.totalRemaining.toString(),
                buckets: a.buckets.map((b) => ({ bucket: b.bucket, count: b.count, total: b.total.toString() })),
              })),
            },
            unexplainedMoney: {
              items: report.unexplainedMoney.items.map((i) => ({
                movementId: i.movementId,
                occurredAt: i.occurredAt.toISOString(),
                account: i.account,
                role: i.role,
                asset: i.asset,
                amount: i.amount.toString(),
                daysSinceMovement: i.daysSinceMovement,
                bucket: i.bucket,
                exceptionCode: i.exceptionCode,
              })),
              byRoleAndAsset: report.unexplainedMoney.byRoleAndAsset.map((g) => ({
                role: g.role,
                asset: g.asset,
                total: g.total.toString(),
                buckets: g.buckets.map((b) => ({ bucket: b.bucket, count: b.count, total: b.total.toString() })),
              })),
            },
          }))
        } else if (isCsv) {
          // CSV for unexplained money
          const header = journalCsvRow([
            journalCsvCell('type'),
            journalCsvCell('expectation_id'),
            journalCsvCell('reference'),
            journalCsvCell('movement_id'),
            journalCsvCell('account'),
            journalCsvCell('direction_or_role'),
            journalCsvCell('asset'),
            journalCsvCell('original_amount'),
            journalCsvCell('remaining_amount'),
            journalCsvCell('due_at'),
            journalCsvCell('days_past_due'),
            journalCsvCell('bucket'),
            journalCsvCell('exception_code'),
          ])
          await write(io.stdout, header)
          for (const item of report.receivables.items) {
            await write(io.stdout, journalCsvRow([
              journalCsvCell('receivable'),
              journalCsvCell(item.expectationId),
              journalCsvCell(item.reference, true),
              journalCsvCell(null),
              journalCsvCell(item.account),
              journalCsvCell(item.direction),
              journalCsvCell(item.asset),
              journalCsvCell(fmt(item.originalAmount.raw, item.originalAmount.decimals)),
              journalCsvCell(fmt(item.remainingAmount.raw, item.remainingAmount.decimals)),
              journalCsvCell(item.dueAt?.toISOString().slice(0, 10) ?? null),
              journalCsvCell(item.daysPastDue),
              journalCsvCell(item.bucket),
              journalCsvCell(null),
            ]))
          }
          for (const item of report.payables.items) {
            await write(io.stdout, journalCsvRow([
              journalCsvCell('payable'),
              journalCsvCell(item.expectationId),
              journalCsvCell(item.reference, true),
              journalCsvCell(null),
              journalCsvCell(item.account),
              journalCsvCell(item.direction),
              journalCsvCell(item.asset),
              journalCsvCell(fmt(item.originalAmount.raw, item.originalAmount.decimals)),
              journalCsvCell(fmt(item.remainingAmount.raw, item.remainingAmount.decimals)),
              journalCsvCell(item.dueAt?.toISOString().slice(0, 10) ?? null),
              journalCsvCell(item.daysPastDue),
              journalCsvCell(item.bucket),
              journalCsvCell(null),
            ]))
          }
          for (const item of report.unexplainedMoney.items) {
            await write(io.stdout, journalCsvRow([
              journalCsvCell('unexplained'),
              journalCsvCell(null),
              journalCsvCell(null),
              journalCsvCell(item.movementId),
              journalCsvCell(item.account),
              journalCsvCell(item.role),
              journalCsvCell(item.asset),
              journalCsvCell(fmt(item.amount.raw, item.amount.decimals)),
              journalCsvCell(fmt(item.amount.raw, item.amount.decimals)),
              journalCsvCell(item.occurredAt.toISOString().slice(0, 10)),
              journalCsvCell(item.daysSinceMovement),
              journalCsvCell(item.bucket),
              journalCsvCell(item.exceptionCode),
            ]))
          }
        } else {
          await write(io.stdout, `\nAging report as of ${report.asOf.toISOString().slice(0, 10)}\n`)
          if (report.receivables.items.length > 0) {
            await write(io.stdout, `\n=== RECEIVABLES ===\n`)
            for (const a of report.receivables.byAsset) {
              await write(io.stdout, `\n${shortAsset(a.asset)}  Total remaining: ${fmt(a.totalRemaining.raw, a.totalRemaining.decimals)}\n`)
              const rows: string[][] = [['Bucket', 'Count', 'Total']]
              for (const b of a.buckets) {
                if (b.count > 0) rows.push([b.bucket, String(b.count), fmt(b.total.raw, b.total.decimals)])
              }
              await write(io.stdout, table(rows))
            }
          } else {
            await write(io.stdout, '\nNo open receivables.\n')
          }
          if (report.payables.items.length > 0) {
            await write(io.stdout, `\n=== PAYABLES ===\n`)
            for (const a of report.payables.byAsset) {
              await write(io.stdout, `\n${shortAsset(a.asset)}  Total remaining: ${fmt(a.totalRemaining.raw, a.totalRemaining.decimals)}\n`)
              const rows: string[][] = [['Bucket', 'Count', 'Total']]
              for (const b of a.buckets) {
                if (b.count > 0) rows.push([b.bucket, String(b.count), fmt(b.total.raw, b.total.decimals)])
              }
              await write(io.stdout, table(rows))
            }
          } else {
            await write(io.stdout, '\nNo open payables.\n')
          }
          if (report.unexplainedMoney.items.length > 0) {
            await write(io.stdout, `\n=== UNEXPLAINED MONEY ===\n`)
            const rows: string[][] = [['Role', 'Asset', 'Bucket', 'Count', 'Total']]
            for (const g of report.unexplainedMoney.byRoleAndAsset) {
              for (const b of g.buckets) {
                if (b.count > 0) rows.push([g.role, shortAsset(g.asset), b.bucket, String(b.count), fmt(b.total.raw, b.total.decimals)])
              }
            }
            await write(io.stdout, table(rows))
          } else {
            await write(io.stdout, '\nNo unexplained money.\n')
          }
        }
        return 0
      })
    }

    if (sub === 'intercompany') {
      const asOf = date(args, 'as-of')
      return withStore(args, io, async (store) => {
        const report = await intercompanyReport({
          store,
          tenantId,
          ...(asOf !== undefined ? { asOf } : {}),
        })
        if (isJson) {
          await write(io.stdout, json(intercompanyReportJson(report)))
        } else {
          await write(io.stdout, `\nIntercompany balances${report.asOf !== null ? ` as of ${report.asOf.toISOString().slice(0, 10)}` : ''}\n`)
          if (report.rows.length === 0) {
            await write(io.stdout, '\nNo transfers between entities of this tenant.\n')
          } else {
            const label = (id: string, name: string | null) => (id === 'none' ? 'none' : name !== null ? `${id} (${name})` : id)
            const rows: string[][] = [['From', 'To', 'Asset', 'Paid A→B', 'Paid B→A', 'Net', 'Owed by']]
            for (const r of report.rows) {
              rows.push([
                label(r.entityA, r.nameA),
                label(r.entityB, r.nameB),
                shortAsset(r.asset),
                fmt(r.paidAToB, r.decimals),
                fmt(r.paidBToA, r.decimals),
                fmt(r.net, r.decimals),
                r.owedBy === null ? '—' : r.owedBy === 'none' ? 'none' : r.owedBy,
              ])
            }
            await write(io.stdout, table(rows))
            if (!report.agreed) {
              await write(io.stdout, `\nDISAGREEMENT: a transfer between entities is posted on only one side, or the two sides state different amounts. A pair that disagrees is marked below.\n`)
              const rows2: string[][] = [['From', 'To', 'Asset', 'Agreed']]
              for (const r of report.rows) rows2.push([label(r.entityA, r.nameA), label(r.entityB, r.nameB), shortAsset(r.asset), r.agreed ? 'yes' : 'NO'])
              await write(io.stdout, table(rows2))
            }
          }
        }
        return report.agreed ? 0 : 1
      })
    }

    if (sub === 'gains') {
      const assetIdStr = string(args, 'asset')
      if (assetIdStr === undefined) throw new UsageError('gains requires --asset <id>.')
      const assetId = parseAsset(assetIdStr) as AssetId
      const account = string(args, 'account')
      const from = date(args, 'from')
      const to = date(args, 'to')
      const methodArg = string(args, 'method') ?? 'fifo'
      if (!isCostBasisMethod(methodArg)) {
        throw new UsageError(`--method must be ${COST_BASIS_METHODS.join(' or ')}, not ${JSON.stringify(methodArg)}.`)
      }
      const method: CostBasisMethod = methodArg
      const reportingArg = string(args, 'reporting-asset')
      const reportingAsset = reportingArg === undefined ? undefined : (reportingArg === 'native' || reportingArg.includes(':') ? parseAsset(reportingArg) : reportingArg) as AssetId
      const costsFile = string(args, 'opening-costs')
      const openingCosts = costsFile === undefined ? undefined : await readOpeningCosts(resolve(io.cwd, costsFile), reportingAsset ?? ('USD' as AssetId))
      return withStore(args, io, async (store) => {
        const report = await costBasis({
          store,
          tenantId,
          asset: assetId,
          method,
          ...(account !== undefined ? { account } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(reportingAsset !== undefined ? { reportingAsset } : {}),
          ...(openingCosts !== undefined ? { openingCosts } : {}),
          ...entity,
        })
        if (isJson) {
          await write(io.stdout, json(costBasisJson(report)))
        } else {
          await write(io.stdout, `\nRealised gains: ${shortAsset(report.asset)} (${report.method.toUpperCase()}) → ${shortAsset(report.reportingAsset)}\n`)
          if (report.from || report.to) {
            await write(io.stdout, `Period: ${report.from?.toISOString().slice(0, 10) ?? '(all)'} – ${report.to?.toISOString().slice(0, 10) ?? '(present)'}\n`)
          }
          if (report.disposals.length > 0) {
            await write(io.stdout, `\n=== DISPOSALS ===\n`)
            const rows: string[][] = [['Date', 'Movement', 'Amount', 'Proceeds', 'Cost', 'Gain/Loss']]
            for (const d of report.disposals) {
              rows.push([
                d.occurredAt.toISOString().slice(0, 10),
                d.movementId.slice(0, 8),
                fmt(d.amount.raw, d.amount.decimals),
                d.proceeds !== null ? fmt(d.proceeds.raw, d.proceeds.decimals) : '—',
                fmt(d.cost.raw, d.cost.decimals),
                d.gain !== null ? fmt(d.gain.raw, d.gain.decimals) : '—',
              ])
            }
            await write(io.stdout, table(rows))
            const { totalProceeds, totalCost, realizedGain } = report
            await write(io.stdout, `\nTotal proceeds: ${totalProceeds !== null ? fmt(totalProceeds.raw, totalProceeds.decimals) : '—'}\n`)
            await write(io.stdout, `Total cost:     ${fmt(totalCost.raw, totalCost.decimals)}\n`)
            await write(io.stdout, `Realised gain:  ${realizedGain !== null ? fmt(realizedGain.raw, realizedGain.decimals) : '—'}\n`)
          } else {
            await write(io.stdout, '\nNo disposals in period.\n')
          }
          if (report.transfers.length > 0) {
            await write(io.stdout, `\n=== TRANSFERS BETWEEN OWN WALLETS (no gain) ===\n`)
            const rows: string[][] = [['Date', 'From', 'To', 'Amount', 'Cost carried']]
            for (const t of report.transfers) {
              rows.push([t.occurredAt.toISOString().slice(0, 10), shortAccount(t.fromAccount), shortAccount(t.toAccount), fmt(t.amount.raw, t.amount.decimals), fmt(t.cost.raw, t.cost.decimals)])
            }
            await write(io.stdout, table(rows))
          }
          if (report.openLots.length > 0) {
            await write(io.stdout, `\n=== OPEN LOTS ===\n`)
            const rows: string[][] = [['Acquired', 'From', 'Wallet', 'Remaining', 'Cost']]
            for (const l of report.openLots) {
              rows.push([
                l.occurredAt.toISOString().slice(0, 10),
                l.openingId !== null ? 'opening' : l.movementId!.slice(0, 8),
                shortAccount(l.account),
                fmt(l.remainingAmount.raw, l.remainingAmount.decimals),
                l.costKnown ? fmt(l.remainingCost.raw, l.remainingCost.decimals) : 'unknown',
              ])
            }
            await write(io.stdout, table(rows))
          }
          if (report.unvaluedCredits.length > 0) {
            await write(io.stdout, `\nNote: ${report.unvaluedCredits.length} credit(s) had no valuation; their lots have an unknown cost.\n`)
            await write(io.stdout, `Run "nostro value" to fetch prices, then re-run this report.\n`)
          }
          if (report.unvaluedOpenings.length > 0) {
            await write(io.stdout, `\nNote: ${report.unvaluedOpenings.length} opening balance(s) have no cost; their lots have an unknown cost.\n`)
            await write(io.stdout, `Give each one's cost with --opening-costs <file.json>: {"<wallet>": {"<asset>": "<cost>"}}.\n`)
          }
          await write(io.stdout, `\nThis report is bookkeeping only — not tax advice. Local tax rules differ.\n`)
        }
        return 0
      })
    }

    if (sub === 'changes') {
      if (knownAt === undefined) throw new UsageError('changes requires --known-at <date>.')
      const asOf = date(args, 'as-of')
      const knownAtBefore = date(args, 'known-at-before')
      return withStore(args, io, async (store) => {
        const result = await reportChanges({
          store,
          tenantId,
          knownAt,
          ...(asOf !== undefined ? { asOf } : {}),
          ...(knownAtBefore !== undefined ? { knownAtBefore } : {}),
          ...entity,
        })
        if (isJson) {
          await write(io.stdout, json(reportChangesJson(result)))
        } else {
          const label = knownAtBefore !== undefined
            ? `Changes between ${knownAtBefore.toISOString().slice(0, 19)}Z and ${knownAt.toISOString().slice(0, 19)}Z`
            : `Changes up to ${knownAt.toISOString().slice(0, 19)}Z`
          await write(io.stdout, `\n${label}\n`)
          if (result.entries.length === 0) {
            await write(io.stdout, 'No changes in this window.\n')
          } else {
            const rows: string[][] = [['Seq', 'Kind', 'Posted', 'Effective', 'Description', 'Movement']]
            for (const e of result.entries) {
              rows.push([
                String(e.seq),
                e.kind,
                e.postedAt.toISOString().slice(0, 10),
                e.effectiveAt.toISOString().slice(0, 10),
                e.description.slice(0, 50),
                e.movementId?.slice(0, 8) ?? '',
              ])
            }
            await write(io.stdout, table(rows))
          }
        }
        return 0
      })
    }

    if (sub === 'holdings') {
      const asOf = date(args, 'as-of')
      const prices = strings(args, 'price')
      const all = flag(args, 'all')
      const isCsv = flag(args, 'csv')
      const methodArg = string(args, 'method') ?? 'fifo'
      if (!isCostBasisMethod(methodArg)) {
        throw new UsageError(`--method must be ${COST_BASIS_METHODS.join(' or ')}, not ${JSON.stringify(methodArg)}.`)
      }
      const method: CostBasisMethod = methodArg
      const reportingArg = string(args, 'reporting-asset')
      const reportingAsset = reportingArg === undefined ? undefined : (reportingArg === 'native' || reportingArg.includes(':') ? parseAsset(reportingArg) : reportingArg) as AssetId
      const costsFile = string(args, 'opening-costs')
      const openingCosts = costsFile === undefined ? undefined : await readOpeningCosts(resolve(io.cwd, costsFile), reportingAsset ?? ('USD' as AssetId))
      return withStore(args, io, async (store) => {
        const report = await holdings({
          store,
          tenantId,
          method,
          prices,
          all,
          ...(asOf !== undefined ? { asOf } : {}),
          ...(knownAt !== undefined ? { knownAt } : {}),
          ...entity,
          ...(reportingAsset !== undefined ? { reportingAsset } : {}),
          ...(openingCosts !== undefined ? { openingCosts } : {}),
        })
        if (isJson) {
          await write(io.stdout, json(holdingsJson(report)))
        } else if (isCsv) {
          const j = holdingsJson(report)
          const columns = ['row_type', 'entity', 'account', 'asset', 'quantity', 'cost', 'price', 'market_value', 'unrealised_gain', 'unknown_cost_units', 'lot_quantity', 'lot_mismatch', 'incomplete_reasons']
          await write(io.stdout, journalCsvRow(columns.map((c) => journalCsvCell(c))))
          const line = (
            rowType: string,
            r: {
              entity?: string | null
              account?: string
              asset: string
              quantity: string
              cost: string
              price: string | null
              marketValue: string | null
              unrealisedGain: string | null
              unknownCostUnits: string
              lotQuantity: string
              lotMismatch: boolean
            },
            reasons = '',
          ) =>
            journalCsvRow([
              rowType,
              r.entity ?? null,
              r.account ?? null,
              r.asset === '' ? null : r.asset,
              r.quantity,
              r.cost,
              r.price,
              r.marketValue,
              r.unrealisedGain,
              r.unknownCostUnits,
              r.lotQuantity,
              String(r.lotMismatch),
              reasons === '' ? null : reasons,
            ].map((c) => journalCsvCell(c, true)))
          for (const r of j.rows) await write(io.stdout, line('holding', r))
          for (const t of j.assetTotals) await write(io.stdout, line('asset_total', t))
          await write(io.stdout, line('grand_total', {
            asset: '',
            quantity: '',
            cost: j.grandTotal.cost,
            price: null,
            marketValue: j.grandTotal.marketValue,
            unrealisedGain: j.grandTotal.unrealisedGain,
            unknownCostUnits: '',
            lotQuantity: '',
            lotMismatch: !j.grandTotal.complete,
          }, j.grandTotal.incompleteReasons.join('; ')))
        } else {
          const j = holdingsJson(report)
          await write(io.stdout, `\nHoldings${asOf !== undefined ? ` as of ${asOf.toISOString().slice(0, 10)}` : ''} (${report.method.toUpperCase()}) → ${report.reportingAsset}\n`)
          if (j.rows.length === 0) {
            await write(io.stdout, '\nNo holdings.\n')
          } else {
            const dash = (v: string | null) => v ?? '—'
            const rows: string[][] = [['Entity', 'Wallet', 'Asset', 'Quantity', 'Cost', 'Price', 'Market value', 'Unrealised gain', 'Flags']]
            for (const [i, r] of report.rows.entries()) {
              const jr = j.rows[i]!
              const flags: string[] = []
              if (r.unknownCostUnits !== 0n) flags.push(`unknown cost ${jr.unknownCostUnits}`)
              if (r.lotMismatch) flags.push('lots ≠ journal')
              rows.push([
                r.entity ?? '—',
                shortAccount(r.account),
                shortAsset(r.asset),
                jr.quantity,
                jr.cost,
                dash(jr.price),
                dash(jr.marketValue),
                dash(jr.unrealisedGain),
                flags.join('; '),
              ])
            }
            await write(io.stdout, table(rows))
            await write(io.stdout, `\n=== ASSET TOTALS ===\n`)
            const totals: string[][] = [['Asset', 'Quantity', 'Cost', 'Price', 'Market value', 'Unrealised gain']]
            for (const [i, t] of report.assetTotals.entries()) {
              const jt = j.assetTotals[i]!
              totals.push([shortAsset(t.asset), jt.quantity, jt.cost, dash(jt.price), dash(jt.marketValue), dash(jt.unrealisedGain)])
            }
            await write(io.stdout, table(totals))
            await write(io.stdout, `\n=== GRAND TOTAL (${report.grandTotal.reportingAsset}) ===\n`)
            await write(io.stdout, `Cost: ${j.grandTotal.cost}  Market value: ${dash(j.grandTotal.marketValue)}  Unrealised gain: ${dash(j.grandTotal.unrealisedGain)}\n`)
            if (!report.grandTotal.complete) {
              await write(io.stdout, `Incomplete: ${report.grandTotal.incompleteReasons.join('; ')}\n`)
            }
          }
        }
        return 0
      })
    }

    throw new UsageError(`Unknown report type ${JSON.stringify(sub)}. Use trial-balance, ledger, balance-sheet, income, aging, intercompany, changes, gains or holdings.`)
  },
}
