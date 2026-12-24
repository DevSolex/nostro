import { describe, expect, it } from 'vitest'
import { NATIVE, Money, asset } from '../src/money/index.js'
import {
  claimableBalanceFromJson,
  claimableBalanceJson,
  confirmationFromJson,
  confirmationJson,
  discoveryRuleJson,
  originFromJson,
  originJson,
  refundLinkJson,
  tokenFromJson,
  tokenJson,
  walletLimitJson,
} from '../src/model/json.js'
import type { ClaimableBalance, MovementOrigin, TokenRegistration, WalletLimit, DiscoveryRule } from '../src/model/types.js'
import type { RefundLink } from '../src/store/store.js'
import {
  assertValidConfirmationStatus,
  assertValidMovementOrigin,
  assertValidNewAccountOpening,
  assertValidNewClaimableBalance,
  assertValidNewDiscoveryRule,
  assertValidNewInternalTransferLink,
  assertValidNewToken,
  assertValidNewWalletLimit,
  ValidationError,
} from '../src/model/validate.js'

const ACCOUNT = 'GDKOLQZXXQGYI6IXLGMD5CKFUWGE5HLSCXHTIOONIYKD2NXEQB7HV3SW'
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const TX_HASH = 'a'.repeat(64)
const NOW = new Date('2026-01-02T03:04:05.000Z')
const AMOUNT = Money.parse('12.5000000', NATIVE)

describe('model JSON converters not yet covered elsewhere', () => {
  it('round-trips refund links, origins and tokens', () => {
    const link: RefundLink = {
      id: 'r1',
      tenantId: 't',
      creditMovementId: 'm1',
      refundMovementId: 'm2',
      amount: AMOUNT,
      residualAmount: Money.parse('2.5000000', NATIVE),
      createdAt: NOW,
    }
    expect(refundLinkJson(link)).toEqual({
      id: 'r1',
      creditMovementId: 'm1',
      refundMovementId: 'm2',
      asset: NATIVE,
      amount: '12.5000000',
      residualAmount: '2.5000000',
      createdAt: NOW.toISOString(),
    })

    const origin: MovementOrigin = {
      balanceId: 'b1',
      creator: ACCOUNT,
      memo: { type: 'text', value: 'hello' },
      txHash: TX_HASH,
      ledger: 123,
    }
    expect(originFromJson(originJson(origin))).toEqual(origin)
    expect(originJson(null)).toBe(null)
    expect(originFromJson(null)).toBe(null)

    const token: TokenRegistration = {
      network: 'testnet',
      asset: asset('USDC', ISSUER),
      canonicalAsset: null,
      contractId: `C${'A'.repeat(55)}`,
      decimals: 7,
      symbol: 'USDC',
      name: 'USD Coin',
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(tokenFromJson(tokenJson(token))).toEqual(token)
  })

  it('round-trips claimable balances and confirmations', () => {
    const claimable: ClaimableBalance = {
      id: 'c1',
      tenantId: 't',
      seq: 1,
      network: 'testnet',
      account: ACCOUNT,
      balanceId: 'b1',
      asset: NATIVE,
      amount: AMOUNT,
      creator: ACCOUNT,
      memo: { type: 'text', value: 'hello' },
      txHash: TX_HASH,
      ledger: 123,
      claimableFrom: NOW,
      claimableUntil: null,
      conditions: null,
      status: 'waiting',
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(claimableBalanceFromJson(claimableBalanceJson(claimable), 't')).toEqual(claimable)

    const confirmation = {
      tenantId: 't',
      movementId: 'm1',
      status: 'confirmed' as const,
      horizon: 'horizon.example',
      checkedAt: NOW,
      firstAttemptAt: NOW,
      attempts: 2,
      evidence: { reason: 'ok' },
    }
    expect(confirmationFromJson(confirmationJson(confirmation), 't', 'm1')).toEqual(confirmation)
    expect(confirmationJson(null)).toBe(null)
    expect(confirmationFromJson(null)).toBe(null)
  })

  it('serializes wallet limits and discovery rules', () => {
    const limit: WalletLimit = {
      id: 'l1',
      tenantId: 't',
      account: ACCOUNT,
      asset: NATIVE,
      minAmount: AMOUNT,
      maxAmount: null,
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(walletLimitJson(limit)).toEqual({
      id: 'l1',
      account: ACCOUNT,
      asset: NATIVE,
      minAmount: '12.5000000',
      maxAmount: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })

    const rule: DiscoveryRule = {
      id: 'd1',
      tenantId: 't',
      sponsor: ACCOUNT,
      maxAccounts: 10,
      lastRunAt: NOW,
      lastCount: 3,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(discoveryRuleJson(rule)).toEqual({
      id: 'd1',
      sponsor: ACCOUNT,
      maxAccounts: 10,
      lastRunAt: NOW.toISOString(),
      lastCount: 3,
      lastError: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })
  })
})

describe('validation branches not yet covered elsewhere', () => {
  it('validates internal transfer links', () => {
    const valid = {
      tenantId: 't',
      network: 'testnet',
      txHash: TX_HASH,
      movementIds: ['m1', 'm2'] as const,
      sameEntity: true,
    }
    expect(() => assertValidNewInternalTransferLink(valid)).not.toThrow()
    expect(() => assertValidNewInternalTransferLink({ ...valid, txHash: 'xyz' })).toThrow(ValidationError)
    expect(() => assertValidNewInternalTransferLink({ ...valid, movementIds: ['m1', 'm1'] })).toThrow(ValidationError)
    expect(() => assertValidNewInternalTransferLink({ ...valid, sameEntity: undefined as never })).toThrow(ValidationError)
  })

  it('validates origins, tokens and claimables', () => {
    const origin: MovementOrigin = { balanceId: null, creator: null, memo: null, txHash: null, ledger: null }
    expect(() => assertValidMovementOrigin(origin)).not.toThrow()
    expect(() => assertValidMovementOrigin({ ...origin, txHash: 'xyz' })).toThrow(ValidationError)
    expect(() => assertValidMovementOrigin({ ...origin, ledger: 0 })).toThrow(ValidationError)

    const token = {
      network: 'testnet',
      asset: asset('USDC', ISSUER),
      canonicalAsset: asset('USDC', ISSUER),
      contractId: `C${'A'.repeat(55)}`,
      decimals: 7,
      symbol: 'USDC',
      name: 'USD Coin',
    }
    expect(() => assertValidNewToken(token)).not.toThrow()
    expect(() => assertValidNewToken({ ...token, decimals: 39 })).toThrow(ValidationError)
    expect(() => assertValidNewToken({ ...token, contractId: 'bad' })).toThrow(ValidationError)
    expect(() => assertValidNewToken({ ...token, asset: 'bad' as never })).toThrow(ValidationError)

    const claimable = {
      tenantId: 't',
      network: 'testnet',
      account: ACCOUNT,
      balanceId: 'b1',
      asset: NATIVE,
      amount: AMOUNT,
      creator: null,
      memo: null,
      txHash: null,
      ledger: null,
      claimableFrom: null,
      claimableUntil: null,
      conditions: null,
      status: 'waiting' as const,
    }
    expect(() => assertValidNewClaimableBalance(claimable)).not.toThrow()
    expect(() => assertValidNewClaimableBalance({ ...claimable, txHash: 'xyz' })).toThrow(ValidationError)
    expect(() => assertValidNewClaimableBalance({ ...claimable, ledger: 0 })).toThrow(ValidationError)
    expect(() => assertValidNewClaimableBalance({ ...claimable, status: 'bad' as never })).toThrow(ValidationError)
    expect(() => assertValidConfirmationStatus('bad' as never)).toThrow(ValidationError)
  })

  it('validates account openings, wallet limits and discovery rules', () => {
    const opening = {
      tenantId: 't',
      network: 'testnet',
      account: ACCOUNT,
      ledger: 1,
      balances: [{ amount: AMOUNT, lastModifiedLedger: null }],
      note: null,
    }
    expect(() => assertValidNewAccountOpening(opening)).not.toThrow()
    expect(() => assertValidNewAccountOpening({ ...opening, ledger: 0 })).toThrow(ValidationError)
    expect(() => assertValidNewAccountOpening({ ...opening, balances: [] })).toThrow(ValidationError)
    expect(() =>
      assertValidNewAccountOpening({
        ...opening,
        balances: [
          { amount: AMOUNT, lastModifiedLedger: null },
          { amount: AMOUNT, lastModifiedLedger: null },
        ],
      }),
    ).toThrow(ValidationError)
    expect(() =>
      assertValidNewAccountOpening({ ...opening, balances: [{ amount: AMOUNT, lastModifiedLedger: 0 }] }),
    ).toThrow(ValidationError)

    const limit = { tenantId: 't', account: ACCOUNT, asset: NATIVE, minAmount: AMOUNT, maxAmount: null }
    expect(() => assertValidNewWalletLimit(limit)).not.toThrow()
    expect(() => assertValidNewWalletLimit({ ...limit, minAmount: null })).toThrow(ValidationError)
    expect(() => assertValidNewWalletLimit({ ...limit, minAmount: Money.parse('1', asset('X', ISSUER)) })).toThrow(
      ValidationError,
    )
    expect(() => assertValidNewWalletLimit({ ...limit, minAmount: Money.parse('-1', NATIVE) })).toThrow(
      ValidationError,
    )
    expect(() =>
      assertValidNewWalletLimit({ ...limit, minAmount: AMOUNT, maxAmount: Money.parse('1.0000000', NATIVE) }),
    ).toThrow(ValidationError)

    const rule = { tenantId: 't', sponsor: ACCOUNT, maxAccounts: 5 }
    expect(() => assertValidNewDiscoveryRule(rule)).not.toThrow()
    expect(() => assertValidNewDiscoveryRule({ ...rule, maxAccounts: 0 })).toThrow(ValidationError)
  })
})
