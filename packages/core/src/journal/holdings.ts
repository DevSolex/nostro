/**
 * Holdings report (issue #222): one row per wallet and asset, with quantity,
 * cost, closing price, market value and unrealised gain.
 *
 * Quantity comes from the `cash` journal lines (debit positive, credit negative),
 * so opening balances and custom cash account codes are included. Cost comes
 * from the open lots of `costBasis()`, with the same FIFO/LIFO method and the
 * same exclusive `asOf` ceiling. Closing prices are supplied by the accountant;
 * nothing is fetched from a market. All arithmetic is exact bigint arithmetic.
 *
 * Gaps are reported rather than hidden: an asset with no price has an empty
 * market value and unrealised gain, unknown-cost units are counted and suppress
 * the gain, and a disagreement between open lots and the journal is flagged.
 */
import type { AssetId } from '../money/index.js'
import { Money, STROOP_DECIMALS } from '../money/index.js'
import { InvalidAssetError, parseAsset } from '../money/index.js'
import type { PriceFraction } from '../model/index.js'
import { ValidationError } from '../model/index.js'
import type { Store } from '../store/index.js'
import type { CostBasisMethod, OpeningCosts } from './cost-basis.js'
import { COST_BASIS_METHODS, costBasis, isCostBasisMethod } from './cost-basis.js'
import { convertAmount } from './valuation.js'
import { decimalString, scanEntries } from './reports.js'
import { DEFAULT_CHART } from './chart.js'

export interface HoldingsRow {
  /** Entity the wallet belongs to, or null when unassigned. */
  readonly entity: string | null
  /** Wallet (G...) or the cash account code when the chart has no `{account}` placeholder. */
  readonly account: string
  readonly asset: AssetId
  readonly decimals: number
  /** Signed journal balance: debit positive, credit negative. */
  readonly quantity: bigint
  /** Remaining cost of open lots, in the reporting asset. */
  readonly cost: bigint
  /** Closing price in the reporting asset per unit, or null when unpriced. */
  readonly price: PriceFraction | null
  /** Quantity valued at `price`, in the reporting asset, or null when unpriced. */
  readonly marketValue: bigint | null
  /** Market value minus cost, or null when the amount cannot be computed honestly. */
  readonly unrealisedGain: bigint | null
  /** Units whose lot cost is unknown. */
  readonly unknownCostUnits: bigint
  /** Remaining units in the open lots, to compare against `quantity`. */
  readonly lotQuantity: bigint
  /** True when `lotQuantity` differs from `quantity`. */
  readonly lotMismatch: boolean
}

export interface HoldingsAssetTotal {
  readonly asset: AssetId
  readonly decimals: number
  readonly quantity: bigint
  readonly cost: bigint
  readonly price: PriceFraction | null
  readonly marketValue: bigint | null
  readonly unrealisedGain: bigint | null
  readonly unknownCostUnits: bigint
  readonly lotQuantity: bigint
  readonly lotMismatch: boolean
}

export interface HoldingsGrandTotal {
  readonly reportingAsset: AssetId
  readonly decimals: number
  readonly cost: bigint
  /** Sum of priced rows; null when no row has a price. */
  readonly marketValue: bigint | null
  /** Sum of row gains; null when any row has no gain. */
  readonly unrealisedGain: bigint | null
  readonly complete: boolean
  readonly incompleteReasons: readonly string[]
}

export interface HoldingsReport {
  readonly asOf: Date | null
  readonly knownAt: Date | null
  readonly reportingAsset: AssetId
  readonly reportingDecimals: number
  readonly method: CostBasisMethod
  readonly all: boolean
  readonly rows: readonly HoldingsRow[]
  readonly assetTotals: readonly HoldingsAssetTotal[]
  readonly grandTotal: HoldingsGrandTotal
}

export interface HoldingsOptions {
  readonly store: Store
  readonly tenantId: string
  /** Effective-date ceiling (exclusive), as in `trialBalance`. */
  readonly asOf?: Date
  /** Reproduce the report as it was known at this instant. */
  readonly knownAt?: Date
  /** Only wallets belonging to this entity. Opening balances inherit their wallet's entity. */
  readonly entityId?: string
  /** Lot matching method for cost; default fifo. */
  readonly method?: CostBasisMethod
  /** Closing prices as `<asset>=<decimal>`, in the reporting asset, once per asset. */
  readonly prices?: readonly string[]
  /** Include rows with a zero journal balance. Default false. */
  readonly all?: boolean
  /** Reporting asset when there are no stored valuations, or to confirm them. */
  readonly reportingAsset?: AssetId
  /** Cost of opening balances, keyed by wallet then asset (as in `costBasis`). */
  readonly openingCosts?: OpeningCosts
}

const PRICE_RE = /^(\d+)(?:\.(\d+))?$/

/** Decimal places of a price denominator that is a power of ten. */
function fractionDecimals(denominator: bigint): number {
  let d = denominator
  let places = 0
  while (d > 1n && d % 10n === 0n) {
    d /= 10n
    places += 1
  }
  return places
}

/** Parse `<asset>=<decimal>` entries, allowing comma-separated lists. */
export function parseHoldingsPrices(
  entries: readonly string[],
  reportingAsset: AssetId,
): ReadonlyMap<AssetId, PriceFraction> {
  const prices = new Map<AssetId, PriceFraction>()
  for (const entry of entries) {
    for (const raw of entry.split(',')) {
      const spec = raw.trim()
      if (spec === '') throw new ValidationError('price', 'an empty price; use <asset>=<decimal>, e.g. native=0.2512')
      const eq = spec.indexOf('=')
      if (eq <= 0) throw new ValidationError('price', `${JSON.stringify(spec)} must be <asset>=<decimal>, e.g. native=0.2512`)
      const assetText = spec.slice(0, eq).trim()
      const decimalText = spec.slice(eq + 1).trim()
      let asset: AssetId
      try {
        asset = assetText === reportingAsset ? reportingAsset : parseAsset(assetText)
      } catch (err) {
        throw new ValidationError('price', err instanceof InvalidAssetError ? err.message : `invalid asset ${JSON.stringify(assetText)}`)
      }
      if (asset === reportingAsset) {
        throw new ValidationError('price', `the reporting asset ${asset} is worth 1; do not give a price for it`)
      }
      if (prices.has(asset)) throw new ValidationError('price', `duplicate price for ${asset}; give one closing price per asset`)
      const match = PRICE_RE.exec(decimalText)
      if (match === null) {
        throw new ValidationError('price', `${JSON.stringify(decimalText)} is not a non-negative decimal price`)
      }
      const [, whole = '0', fraction = ''] = match
      prices.set(asset, { n: BigInt(whole + fraction), d: 10n ** BigInt(fraction.length) })
    }
  }
  return prices
}

/** Invert `cashAccount(template, network, account)` back to its wallet and network. */
function cashCodeParser(template: string): (code: string) => { readonly network: string | null; readonly account: string } {
  const regex = new RegExp(
    '^' +
      template
        .split(/(\{network\}|\{account\})/)
        .map((part) =>
          part === '{network}'
            ? '(?<network>[^:]+)'
            : part === '{account}'
              ? '(?<account>.+?)'
              : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('') +
      '$',
  )
  return (code: string) => {
    const groups = regex.exec(code)?.groups
    return {
      network: groups?.network ?? null,
      account: groups?.account ?? code,
    }
  }
}

interface LotSummary {
  quantity: bigint
  cost: bigint
  unknownUnits: bigint
}

export async function holdings(options: HoldingsOptions): Promise<HoldingsReport> {
  const { store, tenantId, asOf, knownAt, entityId } = options
  const method = options.method ?? 'fifo'
  if (!isCostBasisMethod(method)) {
    throw new ValidationError('method', `unknown cost basis method ${JSON.stringify(method)}; use ${COST_BASIS_METHODS.join(' or ')}`)
  }
  const all = options.all === true

  const valuations = await store.listValuations({ tenantId })
  const storedReporting = new Set(valuations.map((v) => v.reportingAsset))
  if (storedReporting.size > 1) {
    throw new ValidationError('reportingAsset', `stored valuations use mixed reporting assets (${[...storedReporting].sort().join(', ')}); cannot mix currencies in one report`)
  }
  const storedAsset = [...storedReporting][0]
  const reportingAsset = options.reportingAsset ?? storedAsset ?? ('USD' as AssetId)
  if (storedAsset !== undefined && storedAsset !== reportingAsset) {
    throw new ValidationError('reportingAsset', `stored valuations use ${storedAsset}; cannot report in ${reportingAsset}`)
  }
  let reportingDecimals = STROOP_DECIMALS
  for (const v of valuations) {
    if (v.value.asset !== reportingAsset) {
      throw new ValidationError('reportingAsset', `stored valuation ${v.movementId} is in ${v.value.asset}, not ${reportingAsset}`)
    }
    if (reportingDecimals !== v.value.decimals && v.value.asset === reportingAsset) {
      throw new ValidationError('reportingAsset', `stored valuations of ${reportingAsset} use mixed decimals (${reportingDecimals} and ${v.value.decimals})`)
    }
    reportingDecimals = v.value.decimals
  }
  for (const byAsset of Object.values(options.openingCosts ?? {})) {
    for (const cost of Object.values(byAsset)) {
      if (cost.asset !== reportingAsset) {
        throw new ValidationError('openingCosts', `opening cost is in ${cost.asset}; expected the reporting asset ${reportingAsset}`)
      }
      if (cost.decimals !== reportingDecimals) {
        throw new ValidationError('openingCosts', `opening cost has ${cost.decimals} decimals; expected ${reportingDecimals} for ${reportingAsset}`)
      }
    }
  }
  const prices = parseHoldingsPrices(options.prices ?? [], reportingAsset)

  const chart = (await store.getTenantChart(tenantId))?.chart ?? DEFAULT_CHART
  const parseCashCode = cashCodeParser(chart.cash)
  const accountEntities = new Map((await store.listAccountEntities({ tenantId })).map((a) => [`${a.network}\0${a.account}`, a.entityId]))
  const byAccountOnly = new Map<string, string | null>()
  for (const a of accountEntities) {
    const key = a[0].slice(a[0].indexOf('\0') + 1)
    if (!byAccountOnly.has(key)) byAccountOnly.set(key, a[1])
  }
  const entityOf = (lineEntity: string | null, network: string | null, wallet: string): string | null => {
    if (lineEntity !== null) return lineEntity
    if (network !== null && accountEntities.has(`${network}\0${wallet}`)) return accountEntities.get(`${network}\0${wallet}`) ?? null
    return byAccountOnly.get(wallet) ?? null
  }

  const postedBefore = knownAt !== undefined ? new Date(knownAt.getTime() + 1) : undefined
  interface Slot {
    entity: string | null
    account: string
    asset: AssetId
    decimals: number
    quantity: bigint
  }
  const slots = new Map<string, Slot>()
  for await (const entry of scanEntries(store, tenantId, asOf, undefined, postedBefore)) {
    for (const line of entry.lines) {
      if (line.role !== 'cash') continue
      const { network, account } = parseCashCode(line.account)
      const entity = entityOf(line.entityId ?? null, network, account)
      if (entityId !== undefined && entity !== entityId) continue
      const key = `${account}\0${line.amount.asset}\0${line.amount.decimals}`
      const slot = slots.get(key)
      const signed = line.side === 'debit' ? line.amount.raw : -line.amount.raw
      if (slot === undefined) {
        slots.set(key, { entity, account, asset: line.amount.asset, decimals: line.amount.decimals, quantity: signed })
      } else {
        slot.quantity += signed
        if (slot.entity === null && entity !== null) slot.entity = entity
      }
    }
  }

  const visible = [...slots.values()]
    .filter((s) => all || s.quantity !== 0n)
    .sort((a, b) =>
      (a.entity ?? '').localeCompare(b.entity ?? '') ||
      a.account.localeCompare(b.account) ||
      a.asset.localeCompare(b.asset),
    )
  const activeAssets = [...new Set(visible.map((s) => s.asset))].sort()

  const lotsByAsset = new Map<AssetId, Map<string, LotSummary>>()
  for (const asset of activeAssets) {
    const cb = await costBasis({
      store,
      tenantId,
      asset,
      method,
      ...(asOf === undefined ? {} : { asOf }),
      reportingAsset,
      ...(options.openingCosts === undefined ? {} : { openingCosts: options.openingCosts }),
    })
    const byWallet = new Map<string, LotSummary>()
    for (const lot of cb.openLots) {
      const summary = byWallet.get(lot.account) ?? { quantity: 0n, cost: 0n, unknownUnits: 0n }
      summary.quantity += lot.remainingAmount.raw
      summary.cost += lot.remainingCost.raw
      if (!lot.costKnown) summary.unknownUnits += lot.remainingAmount.raw
      byWallet.set(lot.account, summary)
    }
    lotsByAsset.set(asset, byWallet)
  }

  const unitPrice = { n: 10n ** BigInt(reportingDecimals), d: 10n ** BigInt(reportingDecimals) }
  const rows: HoldingsRow[] = visible.map((slot) => {
    const price = prices.get(slot.asset) ?? (slot.asset === reportingAsset ? unitPrice : null)
    const marketValue =
      price === null
        ? null
        : price.n === 0n
          ? 0n
          : convertAmount(
              Money.fromRaw(slot.quantity, slot.asset, slot.decimals),
              price,
              reportingAsset,
              reportingDecimals,
            ).raw
    const summary = lotsByAsset.get(slot.asset)?.get(slot.account) ?? { quantity: 0n, cost: 0n, unknownUnits: 0n }
    const lotMismatch = summary.quantity !== slot.quantity
    const unrealisedGain =
      marketValue === null || summary.unknownUnits !== 0n || lotMismatch ? null : marketValue - summary.cost
    return {
      entity: slot.entity,
      account: slot.account,
      asset: slot.asset,
      decimals: slot.decimals,
      quantity: slot.quantity,
      cost: summary.cost,
      price,
      marketValue,
      unrealisedGain,
      unknownCostUnits: summary.unknownUnits,
      lotQuantity: summary.quantity,
      lotMismatch,
    }
  })

  const assetTotals: HoldingsAssetTotal[] = activeAssets.map((asset) => {
    const group = rows.filter((r) => r.asset === asset)
    const quantity = group.reduce((sum, r) => sum + r.quantity, 0n)
    const cost = group.reduce((sum, r) => sum + r.cost, 0n)
    const unknownCostUnits = group.reduce((sum, r) => sum + r.unknownCostUnits, 0n)
    const lotQuantity = group.reduce((sum, r) => sum + r.lotQuantity, 0n)
    const marketValue = group.every((r) => r.marketValue !== null)
      ? group.reduce((sum, r) => sum + (r.marketValue ?? 0n), 0n)
      : null
    const unrealisedGain = group.every((r) => r.unrealisedGain !== null)
      ? group.reduce((sum, r) => sum + (r.unrealisedGain ?? 0n), 0n)
      : null
    return {
      asset,
      decimals: group[0]!.decimals,
      quantity,
      cost,
      price: group[0]!.price,
      marketValue,
      unrealisedGain,
      unknownCostUnits,
      lotQuantity,
      lotMismatch: group.some((r) => r.lotMismatch) || lotQuantity !== quantity,
    }
  })

  const reasons: string[] = []
  for (const total of assetTotals) {
    if (total.price === null) reasons.push(`no price for ${total.asset}`)
  }
  for (const row of rows) {
    if (row.unknownCostUnits !== 0n) {
      reasons.push(`unknown cost for ${decimalString(row.unknownCostUnits, row.decimals)} ${row.asset} in ${row.account}`)
    }
    if (row.lotMismatch) {
      reasons.push(`open lots for ${row.asset} in ${row.account} differ from the journal balance`)
    }
  }

  const priced = rows.filter((r) => r.marketValue !== null)
  const grandTotal: HoldingsGrandTotal = {
    reportingAsset,
    decimals: reportingDecimals,
    cost: rows.reduce((sum, r) => sum + r.cost, 0n),
    marketValue: priced.length > 0 ? priced.reduce((sum, r) => sum + (r.marketValue ?? 0n), 0n) : null,
    unrealisedGain: rows.every((r) => r.unrealisedGain !== null)
      ? rows.reduce((sum, r) => sum + (r.unrealisedGain ?? 0n), 0n)
      : null,
    complete: reasons.length === 0,
    incompleteReasons: reasons,
  }

  return {
    asOf: asOf ?? null,
    knownAt: knownAt ?? null,
    reportingAsset,
    reportingDecimals,
    method,
    all,
    rows,
    assetTotals,
    grandTotal,
  }
}

/** The wire shape shared by the CLI's `--json` and `GET /v1/reports/holdings`. */
export function holdingsJson(report: HoldingsReport) {
  const priceJson = (p: PriceFraction | null) => (p === null ? null : decimalString(p.n, fractionDecimals(p.d)))
  const dec = report.reportingDecimals
  const rowJson = (r: HoldingsRow) => ({
    entity: r.entity,
    account: r.account,
    asset: r.asset,
    quantity: decimalString(r.quantity, r.decimals),
    cost: decimalString(r.cost, dec),
    price: priceJson(r.price),
    marketValue: r.marketValue === null ? null : decimalString(r.marketValue, dec),
    unrealisedGain: r.unrealisedGain === null ? null : decimalString(r.unrealisedGain, dec),
    unknownCostUnits: decimalString(r.unknownCostUnits, r.decimals),
    lotQuantity: decimalString(r.lotQuantity, r.decimals),
    lotMismatch: r.lotMismatch,
  })
  const totalJson = (t: HoldingsAssetTotal) => ({
    asset: t.asset,
    quantity: decimalString(t.quantity, t.decimals),
    cost: decimalString(t.cost, dec),
    price: priceJson(t.price),
    marketValue: t.marketValue === null ? null : decimalString(t.marketValue, dec),
    unrealisedGain: t.unrealisedGain === null ? null : decimalString(t.unrealisedGain, dec),
    unknownCostUnits: decimalString(t.unknownCostUnits, t.decimals),
    lotQuantity: decimalString(t.lotQuantity, t.decimals),
    lotMismatch: t.lotMismatch,
  })
  return {
    asOf: report.asOf?.toISOString() ?? null,
    knownAt: report.knownAt?.toISOString() ?? null,
    reportingAsset: report.reportingAsset,
    reportingDecimals: report.reportingDecimals,
    method: report.method,
    all: report.all,
    rows: report.rows.map(rowJson),
    assetTotals: report.assetTotals.map(totalJson),
    grandTotal: {
      reportingAsset: report.grandTotal.reportingAsset,
      cost: decimalString(report.grandTotal.cost, dec),
      marketValue: report.grandTotal.marketValue === null ? null : decimalString(report.grandTotal.marketValue, dec),
      unrealisedGain: report.grandTotal.unrealisedGain === null ? null : decimalString(report.grandTotal.unrealisedGain, dec),
      complete: report.grandTotal.complete,
      incompleteReasons: report.grandTotal.incompleteReasons,
    },
  }
}
