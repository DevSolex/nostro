/**
 * The API's schemas, in one place: the server validates requests with them,
 * and the OpenAPI document is built from them, so the two cannot disagree.
 * The response schemas describe nostro's JSON wire format (`model/json.ts`
 * in core); a test checks real responses against them.
 */
import {
  CLAIMABLE_STATUSES,
  DISPOSITIONS,
  EXCEPTION_CODES,
  EXPECTATION_STATUSES,
  JOURNAL_ENTRY_KINDS,
  LINE_ROLES,
  CHART_ROLES,
  MOVEMENT_KINDS,
} from '@nostro-labs/nostro'
import type { ProblemCode } from './problem.js'

export const DEFAULT_LIMIT = 100
export const MAX_LIMIT = 500
export const ACCOUNT = '^G[A-Z2-7]{55}$'
export const UINT64 = '^[0-9]{1,20}$'
const AMOUNT = '^[0-9]+(\\.[0-9]+)?$'
const HASH = '^[0-9a-f]{64}$'

const paging = {
  after: { type: 'integer', minimum: 0, description: 'Return records after this `seq`: the `next` of the previous page.' },
  limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
} as const

const orderedPaging = {
  ...paging,
  order: { enum: ['asc', 'desc'], default: 'asc', description: 'Page direction by `seq`.' },
} as const

const range = {
  from: { type: 'string', format: 'date-time', description: 'Effective on or after this instant.' },
  to: { type: 'string', format: 'date-time', description: 'Effective strictly before this instant.' },
} as const

const listQuery = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, properties: { ...paging, ...properties } }) as const

const orderedListQuery = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, properties: { ...orderedPaging, ...properties } }) as const

const statuses = EXPECTATION_STATUSES.join('|')

/** Path parameters: an id with a NUL cannot name anything, and PostgreSQL would refuse to look. */
export const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[^\\u0000]+$' } },
} as const

/** A webhook destination's name, e.g. `webhook` or an operator-named backup. */
export const consumerParams = {
  type: 'object',
  required: ['consumer'],
  properties: { consumer: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[^\\u0000]+$' } },
} as const

const movementFilters = {
  disposition: { enum: [...DISPOSITIONS] },
  account: { type: 'string', pattern: ACCOUNT },
  entityId: { type: 'string', minLength: 1, maxLength: 100 },
  txHash: { type: 'string', pattern: HASH },
  from: { type: 'string', format: 'date-time', description: 'Occurred on or after this instant.' },
  to: { type: 'string', format: 'date-time', description: 'Occurred strictly before this instant.' },
  fromLedger: { type: 'integer', minimum: 1, description: 'Ledger sequence on or after this value.' },
  toLedger: { type: 'integer', minimum: 1, description: 'Ledger sequence strictly before this value.' },
  counterparty: { type: 'string', pattern: ACCOUNT },
  kind: { enum: [...MOVEMENT_KINDS] },
  asset: { type: 'string', minLength: 1, maxLength: 200 },
  direction: { enum: ['credit', 'debit'] },
  amount: { type: 'string', pattern: AMOUNT },
  minAmount: { type: 'string', pattern: AMOUNT },
  maxAmount: { type: 'string', pattern: AMOUNT },
  decimals: { type: 'integer', minimum: 0, maximum: 38, description: 'Required with amount filters for `contract:` assets.' },
} as const

const expectationFilters = {
  status: { type: 'string', pattern: `^(${statuses})(,(${statuses}))*$`, description: 'One or more, comma separated.' },
  account: { type: 'string', pattern: ACCOUNT },
  asset: { type: 'string', minLength: 1, maxLength: 200 },
  direction: { enum: ['credit', 'debit'] },
  amount: { type: 'string', pattern: AMOUNT },
  minAmount: { type: 'string', pattern: AMOUNT },
  maxAmount: { type: 'string', pattern: AMOUNT },
  decimals: { type: 'integer', minimum: 0, maximum: 38, description: 'Required with amount filters for `contract:` assets.' },
  dueFrom: { type: 'string', format: 'date-time' },
  dueTo: { type: 'string', format: 'date-time' },
  overdue: { type: 'string', enum: ['true', 'false'] },
  referencePrefix: { type: 'string', minLength: 1, maxLength: 256 },
} as const

const exceptionFilters = {
  status: { enum: ['open', 'resolved', 'dismissed'] },
  code: { enum: [...EXCEPTION_CODES] },
  movementId: { type: 'string', minLength: 1, maxLength: 128 },
  expectationId: { type: 'string', minLength: 1, maxLength: 128 },
} as const

/** Querystring schemas, by route. */
export const query = {
  movements: orderedListQuery({
    ...movementFilters,
    counterAsset: { type: 'string', minLength: 1, description: 'Path-payment counter asset (`native` or `CODE:ISSUER`).' },
    memo: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: '^[^\\u0000]+$',
      description:
        'Exact match on the stored memo value, of any memo type: the text of a text memo, the decimal digits of an id memo, or the 64 hex characters of a hash or return memo.',
    },
  }),
  movementsCsv: {
    type: 'object',
    additionalProperties: false,
    properties: { ...movementFilters, includeMemo: { type: 'string', enum: ['true', 'false'] } },
  } as const,
  expectations: orderedListQuery(expectationFilters),
  expectationsCsv: {
    type: 'object',
    additionalProperties: false,
    properties: { ...expectationFilters },
  } as const,
  expectationByReference: {
    type: 'object',
    additionalProperties: false,
    required: ['reference'],
    properties: {
      reference: { type: 'string', minLength: 1, maxLength: 256, description: 'The expectation reference.' },
    },
  } as const,
  paymentRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['network'],
    properties: {
      network: {
        enum: ['public', 'testnet'],
        description: 'The network the payment will be made on. An expectation does not record one. `testnet` adds `network_passphrase` to the link.',
      },
    },
  } as const,
  exceptions: orderedListQuery(exceptionFilters),
  exceptionsCsv: {
    type: 'object',
    additionalProperties: false,
    properties: { ...exceptionFilters },
  } as const,
  allocationsCsv: {
    type: 'object',
    additionalProperties: false,
    properties: {
      movementId: { type: 'string', minLength: 1, maxLength: 128 },
      expectationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
  } as const,
  events: listQuery({ type: { type: 'string', minLength: 1, maxLength: 512, description: 'Only these event types, comma separated, for example `expectation.settled,expectation.cancelled`.' } }),
  schedules: {
    type: 'object',
    additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      activeOnly: { type: 'string', enum: ['true', 'false'] },
    },
  } as const,
  webhookAttempts: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...paging,
      after: { ...paging.after, description: 'Return attempts older than this `seq`: the `next` of the previous page.' },
      outcome: { enum: ['success', 'failure'] },
    },
  },
  journal: orderedListQuery({ ...range, entityId: { type: 'string', minLength: 1, maxLength: 100 } }),
  journalCsv: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...range,
      entityId: { type: 'string', minLength: 1, maxLength: 100 },
      inReportingCurrency: { type: 'boolean' },
      dimension: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: 100 },
          { type: 'array', items: { type: 'string', minLength: 1, maxLength: 100 } },
        ],
      },
    },
  },
  openings: {
    type: 'object',
    additionalProperties: false,
    properties: {
      network: { type: 'string', minLength: 1, maxLength: 64 },
      account: { type: 'string', pattern: ACCOUNT },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
    },
  } as const,
  operatorKeys: {
    type: 'object',
    additionalProperties: false,
    properties: {
      tenant: { type: 'string', minLength: 1, maxLength: 128 },
    },
  } as const,
  audit: orderedListQuery({
    keyId: { type: 'string', minLength: 1, maxLength: 128 },
    subjectId: { type: 'string', minLength: 1, maxLength: 255 },
    operationId: { type: 'string', minLength: 1, maxLength: 128 },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
  }),
  decisionReplay: {
    type: 'object',
    additionalProperties: false,
    properties: {
      from: { type: 'string', format: 'date-time' },
      to: { type: 'string', format: 'date-time' },
      threshold: { type: 'number', minimum: 0, maximum: 1 },
      margin: { type: 'number', minimum: 0, maximum: 1 },
      strategy: {
        anyOf: [
          { type: 'string', minLength: 1 },
          { type: 'array', items: { type: 'string', minLength: 1 } },
        ],
      },
      limit: { type: 'integer', minimum: 1, maximum: 5000 },
    },
  },
  claimableBalances: listQuery({
    account: { type: 'string', pattern: ACCOUNT },
    network: { type: 'string', minLength: 1, maxLength: 64 },
    status: { enum: [...CLAIMABLE_STATUSES] },
    all: { type: 'string', enum: ['true', 'false'] },
  }),
  tokens: {
    type: 'object',
    additionalProperties: false,
    properties: {
      network: { type: 'string', minLength: 1, maxLength: 64 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
    },
  } as const,
} as const

export const expectationBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reference', 'account', 'amount'],
  properties: {
    reference: { type: 'string', minLength: 1, maxLength: 256, description: 'Yours, unique within the tenant.' },
    account: { type: 'string', pattern: ACCOUNT },
    amount: { type: 'string', pattern: AMOUNT, description: 'A decimal string, never a JSON number; never rounded.' },
    asset: { type: 'string', minLength: 1, description: '`native`, `CODE:ISSUER`, `contract:C...`, or `pool:<64 lowercase hex>`.' },
    direction: { enum: ['credit', 'debit'] },
    muxedId: { anyOf: [{ type: 'string', pattern: UINT64 }, { const: 'issue' }] },
    memo: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'text' }, value: { type: 'string', minLength: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'id' }, value: { type: 'string', minLength: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'hash' }, value: { type: 'string', pattern: HASH } },
        },
      ],
    },
    payers: { type: 'array', maxItems: 100, items: { type: 'string', pattern: ACCOUNT } },
    dueAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
    metadata: { type: 'object', maxProperties: 50, additionalProperties: { type: 'string', maxLength: 1024 } },
    fingerprint: { type: 'boolean', description: 'When true, allocate a unique sub-unit suffix and add it to `amount`.' },
  },
} as const

const resolveDecision = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'allocations', 'note'],
      properties: {
        action: { const: 'apply' },
        allocations: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['reference'],
            properties: {
              reference: { type: 'string', minLength: 1, maxLength: 256 },
              amount: { type: 'string', pattern: AMOUNT, description: 'Without one: what is left of the movement and still owing.' },
            },
          },
        },
        note: { type: 'string', minLength: 1, maxLength: 2000 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'note'],
      properties: { action: { const: 'ignore' }, note: { type: 'string', minLength: 1, maxLength: 2000 } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'note'],
      properties: {
        action: { const: 'close' },
        status: { enum: ['resolved', 'dismissed'], description: 'Default `resolved`.' },
        note: { type: 'string', minLength: 1, maxLength: 2000 },
      },
    },
  ],
} as const

export const resolveBody = resolveDecision

export const batchResolveBody = {
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'decisions'],
  properties: {
    mode: { enum: ['atomic', 'row'] },
    decisions: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['exceptionId', 'decision'],
        properties: {
          exceptionId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[^\\u0000]+$' },
          decision: resolveDecision,
        },
      },
    },
  },
} as const


export const cancelExpectationBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason'],
  properties: { reason: { type: 'string', minLength: 1, maxLength: 2000 } },
} as const

export const amendExpectationBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason'],
  properties: {
    reason: { type: 'string', minLength: 1, maxLength: 2000 },
    amount: { type: 'string', pattern: AMOUNT, description: 'A decimal string, never a JSON number; never rounded.' },
    muxedId: { anyOf: [{ type: 'string', pattern: UINT64 }, { type: 'null' }] },
    memo: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'text' }, value: { type: 'string', minLength: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'id' }, value: { type: 'string', minLength: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'value'],
          properties: { type: { const: 'hash' }, value: { type: 'string', pattern: HASH } },
        },
        { type: 'null' },
      ],
    },
    payers: { type: 'array', maxItems: 100, items: { type: 'string', pattern: ACCOUNT } },
    dueAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
    expiresAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
    metadata: { type: 'object', maxProperties: 50, additionalProperties: { type: 'string', maxLength: 1024 } },
  },
} as const

/** Replay is a compare-and-set: `expectedSeq` is the position the caller just read. */
export const replayBody = {
  type: 'object',
  additionalProperties: false,
  required: ['expectedSeq', 'toSeq', 'actor'],
  properties: {
    expectedSeq: { type: 'integer', minimum: 0, description: 'The position in the status response; the compare fails if it moved.' },
    toSeq: { type: 'integer', minimum: 0, description: 'The position to rewind to; events after it are sent again.' },
    actor: { type: 'string', minLength: 1, maxLength: 200, description: 'Who asked, kept in the replay audit trail.' },
  },
} as const

export const manualJournalLine = {
  type: 'object',
  additionalProperties: false,
  required: ['account', 'role', 'side', 'amount'],
  properties: {
    account: { type: 'string', minLength: 1 },
    role: { enum: [...LINE_ROLES] },
    side: { enum: ['debit', 'credit'] },
    amount: { type: 'string', pattern: AMOUNT, description: 'A decimal string, never a JSON number; never rounded.' },
    asset: { type: 'string', minLength: 1, description: '`native`, `CODE:ISSUER`, `contract:C...`, or `pool:<64 lowercase hex>`.' },
    entityId: { type: 'string', minLength: 1, maxLength: 100, description: 'The entity this line belongs to.' },
  },
} as const

export const reverseJournalBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason'],
  properties: {
    reason: { type: 'string', minLength: 1 },
    note: { type: 'string' },
    postedBy: { type: 'string' },
    effectiveAt: { type: 'string', format: 'date-time' },
  },
} as const

export const postJournalBody = {
  type: 'object',
  additionalProperties: false,
  required: ['description', 'reason', 'lines'],
  properties: {
    description: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
    note: { type: 'string' },
    postedBy: { type: 'string' },
    effectiveAt: { type: 'string', format: 'date-time' },
    lines: {
      type: 'array',
      minItems: 2,
      items: manualJournalLine,
    },
  },
} as const

// Responses.

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] })
const str = { type: 'string' }
const int = { type: 'integer' }
const time = { type: 'string', format: 'date-time' }
const amount = { type: 'string', pattern: AMOUNT }
const record = (properties: Record<string, object>, optional: Record<string, object> = {}) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties: { ...properties, ...optional },
})

const PROBLEM_CODES: readonly ProblemCode[] = [
  'unauthorized',
  'forbidden',
  'invalid_request',
  'body_too_large',
  'unsupported_media_type',
  'invalid_expectation',
  'invalid_resolution',
  'invalid_account',
  'resolution_refused',
  'not_found',
  'reference_taken',
  'muxed_id_taken',
  'fingerprint_taken',
  'expectation_conflict',
  'event_history_pruned',
  'consumer_position_conflict',
  'invalid_replay',
  'config_managed',
  'has_open_expectations',
  'entity_exists',
  'account_assigned',
  'invalid_key',
  'invalid_export',
  'internal',
  'not_supported',
  'not_payable',
  'expectation_closed',
  'journal_already_reversed',
  'chart_conflict',
  'unclassified_account',
  'too_many_requests',
]

export const createTokenBody = {
  type: 'object',
  additionalProperties: false,
  required: ['network', 'asset', 'decimals'],
  properties: {
    network: { type: 'string', minLength: 1, maxLength: 64 },
    asset: { type: 'string', minLength: 1, maxLength: 128 },
    decimals: { type: 'integer', minimum: 0, maximum: 38 },
    canonicalAsset: { type: 'string', minLength: 1, maxLength: 128 },
    contractId: { type: 'string', pattern: '^C[A-Z2-7]{55}$' },
    symbol: { type: 'string', minLength: 1, maxLength: 64 },
    name: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const

export const createRoundBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    account: { type: 'string', pattern: ACCOUNT },
  },
} as const

/** A `G...` account, the only kind the watch list takes. */
export const accountBody = {
  type: 'object',
  additionalProperties: false,
  required: ['account'],
  properties: { account: { type: 'string', pattern: ACCOUNT } },
} as const

export const accountParams = {
  type: 'object',
  required: ['account'],
  properties: { account: { type: 'string', pattern: ACCOUNT } },
} as const

export const removeAccountQuery = {
  type: 'object',
  additionalProperties: false,
  properties: { force: { type: 'boolean' } },
} as const

export const walletLimitsQuery = {
  type: 'object',
  additionalProperties: false,
  properties: {
    account: { type: 'string', pattern: ACCOUNT },
    asset: { type: 'string', minLength: 1 },
  },
} as const

export const walletLimitBody = {
  type: 'object',
  additionalProperties: false,
  required: ['account', 'asset'],
  properties: {
    account: { type: 'string', pattern: ACCOUNT },
    asset: { type: 'string', minLength: 1, description: '`native` or `CODE:ISSUER`.' },
    minAmount: { anyOf: [{ type: 'string', pattern: AMOUNT }, { type: 'null' }] },
    maxAmount: { anyOf: [{ type: 'string', pattern: AMOUNT }, { type: 'null' }] },
  },
} as const

export const removeWalletLimitQuery = {
  type: 'object',
  additionalProperties: false,
  required: ['account', 'asset'],
  properties: {
    account: { type: 'string', pattern: ACCOUNT },
    asset: { type: 'string', minLength: 1 },
  },
} as const

export const components = {
  AccountBody: accountBody,
  CancelExpectationBody: cancelExpectationBody,
  AmendExpectationBody: amendExpectationBody,
  ReplayBody: replayBody,
  PostJournalBody: postJournalBody,
  ReverseJournalBody: reverseJournalBody,
  Memo: record({ type: { enum: ['text', 'id', 'hash', 'return'] }, value: str }),
  MovementOrigin: record({
    balanceId: nullable(str),
    creator: nullable(str),
    memo: nullable(ref('Memo')),
    txHash: nullable(str),
    ledger: nullable(int),
  }),
  MovementConfirmation: record({
    status: { enum: ['confirmed', 'different', 'absent', 'unavailable'] },
    horizon: str,
    checkedAt: time,
    firstAttemptAt: time,
    attempts: int,
    evidence: nullable({}),
  }),
  Movement: record({
    id: str,
    seq: int,
    network: str,
    source: str,
    externalId: str,
    revision: int,
    account: str,
    entityId: nullable(str),
    direction: { enum: ['credit', 'debit'] },
    kind: { enum: [...MOVEMENT_KINDS] },
    amount,
    asset: str,
    counterparty: nullable(str),
    muxedId: nullable({ type: 'string', pattern: UINT64 }),
    memo: nullable(ref('Memo')),
    origin: nullable(ref('MovementOrigin')),
    ledger: int,
    txHash: nullable(str),
    operationId: nullable(str),
    occurredAt: time,
    enrichment: { enum: ['complete', 'missing'] },
    disposition: { enum: [...DISPOSITIONS] },
    ignoredReason: nullable(str),
    createdAt: time,
  }, {
    counterAmount: nullable(amount),
    counterAsset: nullable(str),
  }),
  Expectation: record({
    id: str,
    seq: int,
    reference: str,
    account: str,
    direction: { enum: ['credit', 'debit'] },
    amount,
    asset: str,
    muxedId: nullable({ type: 'string', pattern: UINT64 }),
    memo: nullable(ref('Memo')),
    payers: { type: 'array', items: str },
    dueAt: nullable(time),
    expiresAt: nullable(time),
    status: { enum: [...EXPECTATION_STATUSES] },
    cancelReason: nullable(str),
    metadata: { type: 'object', additionalProperties: str },
    fingerprintSuffix: nullable({ type: 'string', pattern: UINT64 }),
    createdAt: time,
    updatedAt: time,
  }, { scheduleId: str, schedulePeriod: nullable(str) }),
  ReversedAllocation: record({
    id: str, movementId: str, expectationId: str, amount, asset: str, strategy: str,
    score: nullable({ type: 'number' }), decision: nullable({}), createdAt: time,
    reversedAt: time, reversalReason: str,
  }),
  Allocation: record({
    id: str,
    movementId: str,
    expectationId: str,
    amount,
    asset: str,
    strategy: str,
    score: nullable({ type: 'number', minimum: 0, maximum: 1 }),
    decision: nullable({ description: 'Why the engine made this allocation; null for manual or migrated rows.' }),
    createdAt: time,
  }),
  Exception: record({
    id: str,
    seq: int,
    code: { enum: [...EXCEPTION_CODES] },
    status: { enum: ['open', 'resolved', 'dismissed'] },
    movementId: nullable(str),
    expectationId: nullable(str),
    account: nullable(str),
    amount: nullable(amount),
    asset: nullable(str),
    detail: str,
    evidence: { description: 'Why the engine decided what it did; any JSON.' },
    openedAt: time,
    resolvedAt: nullable(time),
    resolutionNote: nullable(str),
  }),
  JournalLine: record({
    account: str,
    entityId: nullable(str),
    role: { enum: [...LINE_ROLES] },
    side: { enum: ['debit', 'credit'] },
    amount,
    asset: str,
    expectationId: nullable(str),
    exceptionId: nullable(str),
  }, {
    dimensions: {
      description: "A copy of the linked expectation's metadata at posting time (issue #217).",
      anyOf: [{ type: 'object', additionalProperties: { type: 'string' } }, { type: 'null' }],
    },
    rule: {
      description: 'The posting rule that chose the account: its label, or `#<index>` for a rule without one; null when the chart was used (issue #212).',
      anyOf: [{ type: 'string' }, { type: 'null' }],
    },
  }),
  JournalEntry: record({
    id: str,
    seq: int,
    movementId: nullable(str),
    expectationId: nullable(str),
    reversesEntryId: nullable(str),
    postingNo: nullable(int),
    kind: { enum: [...JOURNAL_ENTRY_KINDS] },
    effectiveAt: time,
    postedAt: time,
    description: str,
    lines: { type: 'array', items: ref('JournalLine') },
  }),
  MovementDecidedEvent: record({
    id: str,
    seq: int,
    type: { const: 'movement.decided' },
    subjectId: str,
    createdAt: time,
    data: record({
      movement: ref('Movement'),
      previous: { enum: [...DISPOSITIONS] },
      allocations: { type: 'array', items: ref('Allocation') },
    }),
  }),
  ExpectationPartiallyPaidEvent: record({
    id: str,
    seq: int,
    type: { const: 'expectation.partially_paid' },
    subjectId: str,
    createdAt: time,
    data: record({
      expectation: ref('Expectation'),
      allocation: ref('Allocation'),
    }),
  }),
  ExpectationSettledEvent: record({
    id: str,
    seq: int,
    type: { const: 'expectation.settled' },
    subjectId: str,
    createdAt: time,
    data: record({
      expectation: ref('Expectation'),
      allocation: ref('Allocation'),
    }),
  }),
  ExpectationCancelledEvent: record({
    id: str,
    seq: int,
    type: { const: 'expectation.cancelled' },
    subjectId: str,
    createdAt: time,
    data: record({
      expectation: ref('Expectation'),
      allocation: { type: 'null' },
    }),
  }),
  AllocationReversedEvent: record({
    id: str, seq: int, type: { const: 'allocation.reversed' }, subjectId: str, createdAt: time,
    data: record({ allocation: ref('ReversedAllocation'), expectation: ref('Expectation'), movement: ref('Movement') }),
  }),
  ExpectationAmendedEvent: record({
    id: str,
    seq: int,
    type: { const: 'expectation.amended' },
    subjectId: str,
    createdAt: time,
    data: record({
      expectation: ref('Expectation'),
      previous: ref('Expectation'),
      reason: str,
    }),
  }),
  ExceptionOpenedEvent: record({
    id: str,
    seq: int,
    type: { const: 'exception.opened' },
    subjectId: str,
    createdAt: time,
    data: record({
      exception: ref('Exception'),
    }),
  }),
  ExceptionResolvedEvent: record({
    id: str,
    seq: int,
    type: { const: 'exception.resolved' },
    subjectId: str,
    createdAt: time,
    data: record({
      exception: ref('Exception'),
    }),
  }),
  ExceptionDismissedEvent: record({
    id: str,
    seq: int,
    type: { const: 'exception.dismissed' },
    subjectId: str,
    createdAt: time,
    data: record({
      exception: ref('Exception'),
    }),
  }),
  ExpectationCreatedEvent: record({
    id: str,
    seq: int,
    type: { const: 'expectation.created' },
    subjectId: str,
    createdAt: time,
    data: record({
      expectation: ref('Expectation'),
    }),
  }),
  MovementRecordedEvent: record({
    id: str,
    seq: int,
    type: { const: 'movement.recorded' },
    subjectId: str,
    createdAt: time,
    data: record({
      movement: ref('Movement'),
    }),
  }),
  JournalPostedEvent: record({
    id: str,
    seq: int,
    type: { const: 'journal.posted' },
    subjectId: str,
    createdAt: time,
    data: record({
      entry: ref('JournalEntry'),
    }),
  }),
  ClaimableBalance: record({
    id: str,
    seq: int,
    network: str,
    account: str,
    balanceId: str,
    amount,
    asset: str,
    creator: nullable(str),
    memo: nullable(ref('Memo')),
    txHash: nullable(str),
    ledger: nullable(int),
    claimableFrom: nullable(time),
    claimableUntil: nullable(time),
    conditions: nullable({}),
    status: { enum: [...CLAIMABLE_STATUSES] },
    createdAt: time,
    updatedAt: time,
  }),
  ClaimableBalanceEntry: record({
    id: str,
    seq: int,
    network: str,
    account: str,
    balanceId: str,
    amount,
    asset: str,
    creator: nullable(str),
    memo: nullable(ref('Memo')),
    txHash: nullable(str),
    ledger: nullable(int),
    claimableFrom: nullable(time),
    claimableUntil: nullable(time),
    conditions: nullable({}),
    status: { enum: [...CLAIMABLE_STATUSES] },
    createdAt: time,
    updatedAt: time,
    matchingExpectation: nullable(record({
      id: str,
      reference: str,
      amount,
      asset: str,
      status: { enum: [...EXPECTATION_STATUSES] },
    })),
  }),
  ClaimableBalancePage: record({
    data: { type: 'array', items: ref('ClaimableBalanceEntry') },
    next: nullable(int),
  }),
  TokenRegistration: record({
    network: str,
    asset: str,
    canonicalAsset: nullable(str),
    contractId: nullable(str),
    decimals: int,
    symbol: nullable(str),
    name: nullable(str),
    createdAt: time,
    updatedAt: time,
  }),
  TokenList: record({
    data: { type: 'array', items: ref('TokenRegistration') },
  }),
  ClaimableBalanceWaitingEvent: record({
    id: str,
    seq: int,
    type: { const: 'claimable_balance.waiting' },
    subjectId: str,
    createdAt: time,
    data: record({
      claimableBalance: ref('ClaimableBalance'),
    }),
  }),
  Event: {
    type: 'object',
    oneOf: [
      ref('MovementDecidedEvent'),
      ref('ExpectationPartiallyPaidEvent'),
      ref('ExpectationSettledEvent'),
      ref('ExpectationCancelledEvent'),
      ref('AllocationReversedEvent'),
      ref('ExpectationAmendedEvent'),
      ref('ExceptionOpenedEvent'),
      ref('ExceptionResolvedEvent'),
      ref('ExceptionDismissedEvent'),
      ref('ExpectationCreatedEvent'),
      ref('MovementRecordedEvent'),
      ref('JournalPostedEvent'),
      ref('ClaimableBalanceWaitingEvent'),
    ],
    discriminator: {
      propertyName: 'type',
      mapping: {
        'movement.decided': '#/components/schemas/MovementDecidedEvent',
        'expectation.partially_paid': '#/components/schemas/ExpectationPartiallyPaidEvent',
        'expectation.settled': '#/components/schemas/ExpectationSettledEvent',
        'expectation.cancelled': '#/components/schemas/ExpectationCancelledEvent',
        'allocation.reversed': '#/components/schemas/AllocationReversedEvent',
        'expectation.amended': '#/components/schemas/ExpectationAmendedEvent',
        'exception.opened': '#/components/schemas/ExceptionOpenedEvent',
        'exception.resolved': '#/components/schemas/ExceptionResolvedEvent',
        'exception.dismissed': '#/components/schemas/ExceptionDismissedEvent',
        'expectation.created': '#/components/schemas/ExpectationCreatedEvent',
        'movement.recorded': '#/components/schemas/MovementRecordedEvent',
        'journal.posted': '#/components/schemas/JournalPostedEvent',
        'claimable_balance.waiting': '#/components/schemas/ClaimableBalanceWaitingEvent',
      },
    },
  },
  DeliveryAttempt: record({
    id: str,
    seq: int,
    eventId: str,
    eventSeq: int,
    at: time,
    httpStatus: nullable(int),
    error: nullable(str),
    durationMs: int,
    outcome: { enum: ['success', 'failure'] },
    reason: nullable(str),
  }),
  ConsumerStatus: record({
    tenantId: str,
    consumer: str,
    position: int,
    latestSeq: int,
    lag: int,
    lastAttempt: nullable(ref('DeliveryAttempt')),
    lastSuccess: nullable(ref('DeliveryAttempt')),
    lastFailure: nullable(ref('DeliveryAttempt')),
  }),
  Rewind: record({
    id: str,
    tenantId: str,
    consumer: str,
    fromSeq: int,
    toSeq: int,
    actor: str,
    at: time,
  }),
  WebhookConsumerList: record({ data: { type: 'array', items: ref('ConsumerStatus') } }),
  RefundLink: record({id:str,creditMovementId:str,refundMovementId:str,asset:str,amount:str,residualAmount:str,createdAt:{type:'string',format:'date-time'}}),
  MovementDetail: record({
    movement: ref('Movement'),
    allocations: { type: 'array', items: ref('Allocation') },
    exceptions: { type: 'array', items: ref('Exception') },
    journal: { type: 'array', items: ref('JournalEntry') },
    refunds: { type: 'array', items: ref('RefundLink') },
    decision: nullable({ description: 'The recorded engine decision snapshot for this movement, or null.' }),
    confirmation: nullable(ref('MovementConfirmation')),
  }),
  SourceRecord: record({
    network: str,
    kind: { enum: ['effect', 'operation', 'transaction'] },
    id: str,
    digest: str,
    json: {},
    firstSeenAt: time,
  }),
  SourceRecords: { type: 'array', items: ref('SourceRecord') },
  ExplainDecision: record({
    movementId: str,
    status: { enum: ['agree', 'disagree', 'unreplayable'] },
    engineVersion: str,
    recordedEngineVersion: str,
    recorded: nullable({}),
    current: nullable({}),
    reason: nullable(str),
  }),
  ReplayRow: record({
    movementId: str,
    decidedAt: time,
    recorded: {},
    proposed: nullable({}),
    change: { enum: ['none', 'would_settle', 'would_go_to_person', 'would_change_expectation', 'would_change_exception', 'unreplayable'] },
    laterManual: nullable(record({ expectationId: str, agrees: { type: 'boolean' } })),
    reason: nullable(str),
  }),
  ReplayReport: record({
    engineVersion: str,
    replayed: int,
    unchanged: int,
    wouldSettle: int,
    wouldGoToPerson: int,
    wouldChangeExpectation: int,
    wouldChangeException: int,
    unreplayable: int,
    truncated: { type: 'boolean' },
    rows: { type: 'array', items: ref('ReplayRow') },
  }),
  PaymentRequest: record({
    expectationId: str,
    reference: str,
    network: { enum: ['public', 'testnet'] },
    account: { ...str, description: 'The G... account to pay.' },
    muxedAddress: { ...nullable(str), description: 'The M... address issued for this expectation, or null without a muxed id.' },
    memo: { ...nullable(ref('Memo')), description: 'The memo to send with a payment to `account`, or null when none can identify the payment.' },
    amount: { ...amount, description: 'What is still owed: the expected amount less what is allocated.' },
    asset: str,
    uri: { ...nullable(str), description: 'An unsigned SEP-7 `web+stellar:pay` link, or null for a contract token.' },
    warnings: { type: 'array', items: record({ code: { enum: ['no_memo', 'no_link', 'expired'] }, detail: str }) },
  }),
  ExpectationDetail: record({
    expectation: ref('Expectation'),
    allocations: { type: 'array', items: ref('Allocation') },
  }),
  ExceptionDetail: record({
    exception: ref('Exception'),
    movement: nullable(ref('Movement')),
    expectation: nullable(ref('Expectation')),
  }),
  Resolution: record({
    movement: nullable(ref('Movement')),
    allocations: { type: 'array', items: ref('Allocation') },
    closed: { type: 'array', items: ref('Exception') },
    opened: nullable(ref('Exception')),
    journalEntry: nullable(ref('JournalEntry')),
    alreadyApplied: { type: 'boolean' },
  }),
  BatchResolveResult: record({
    index: int,
    exceptionId: str,
    result: nullable(ref('Resolution')),
    error: nullable(record({ code: str, detail: str })),
  }),
  BatchResolution: record({
    mode: { enum: ['atomic', 'row'] },
    applied: int,
    errors: int,
    results: { type: 'array', items: ref('BatchResolveResult') },
  }),
  Problem: record({
    type: { const: 'about:blank' },
    title: str,
    status: int,
    code: { enum: [...PROBLEM_CODES] },
    detail: str,
  }),
  SyncState: record({
    network: str,
    source: str,
    cursor: nullable(str),
    lastAttemptAt: time,
    lastSuccessAt: nullable(time),
    caughtUp: { type: 'boolean' },
    lastError: nullable(str),
    lastErrorAt: nullable(time),
  }),
  WatchedAccount: record({
    account: str,
    source: { enum: ['config', 'api', 'discovered'] },
    addedAt: time,
    sync: { type: 'array', items: ref('SyncState') },
  }),
  WatchedAccountList: record({ data: { type: 'array', items: ref('WatchedAccount') } }),
  WalletLimit: record({
    id: str,
    account: str,
    asset: str,
    minAmount: nullable(amount),
    maxAmount: nullable(amount),
    createdAt: time,
    updatedAt: time,
  }),
  WalletLimitList: record({ data: { type: 'array', items: ref('WalletLimit') } }),
  PostingRule: record({ account_code: str }, {
    label: str,
    role: { enum: [...LINE_ROLES] },
    asset: str,
    account: str,
    counterparty: str,
    direction: { enum: ['credit', 'debit'] },
    kind: str,
    expectationRefPrefix: str,
    metadataKey: str,
    metadataValue: str,
  }),
  ChartOfAccounts: record({
    cash: { type: 'string', description: 'The cash account template; {network} and {account} are filled in per wallet.' },
    ...Object.fromEntries(CHART_ROLES.map((role) => [role, str])),
    rules: { type: 'array', items: ref('PostingRule') },
  }),
  TenantChart: record({
    version: { ...nullable(int), description: 'The stored version; null when the tenant has stored no chart and the default applies.' },
    note: nullable(str),
    createdAt: nullable(time),
    chart: ref('ChartOfAccounts'),
  }),
  RoundError: record({
    account: nullable(str),
    message: str,
  }),
  RoundSummary: record({
    movementsInserted: int,
    movementsDecided: int,
    errors: { type: 'array', items: ref('RoundError') },
  }),
  Entity: record({
    id: str,
    name: str,
    createdAt: time,
  }),
  EntityList: record({ data: { type: 'array', items: ref('Entity') } }),
  AccountEntity: record({
    tenantId: str,
    network: str,
    account: str,
    entityId: str,
    createdAt: time,
  }),
  AccountEntityList: record({ data: { type: 'array', items: ref('AccountEntity') } }),
  AccountOpening: record({
    id: str,
    tenantId: str,
    network: str,
    account: str,
    ledger: int,
    occurredAt: time,
    note: nullable(str),
    balances: {
      type: 'array',
      items: record({ asset: str, amount: str, lastModifiedLedger: nullable(int) }),
    },
    createdAt: time,
  }),
  AccountOpeningList: record({ data: { type: 'array', items: ref('AccountOpening') } }),
  ApiKeySummary: record({
    id: str,
    tenant: str,
    label: str,
    scopes: { type: 'array', items: str },
    createdAt: time,
    revokedAt: nullable(time),
    lastUsedAt: nullable(time),
  }),
  ApiKeyCreated: record({
    id: str,
    tenant: str,
    label: str,
    scopes: { type: 'array', items: str },
    key: str,
    createdAt: time,
  }),
  ApiKeyList: record({ data: { type: 'array', items: ref('ApiKeySummary') } }),
  ApiWriteAuditEntry: record({
    seq: int,
    requestId: str,
    tenantId: str,
    startedAt: time,
    finishedAt: nullable(time),
    keyId: str,
    keyLabel: nullable(str),
    method: { enum: ['POST', 'DELETE'] },
    operationId: str,
    subjectId: nullable(str),
    bodySha256: nullable(str),
    statusCode: nullable(int),
    problemCode: nullable(str),
  }),
  ApiWriteAuditList: record({ data: { type: 'array', items: ref('ApiWriteAuditEntry') }, next: nullable(int) }),
  Round: record({
    id: str,
    tenantId: str,
    account: nullable(str),
    state: { enum: ['queued', 'running', 'done', 'failed'] },
    queuedAt: time,
    startedAt: nullable(time),
    finishedAt: nullable(time),
    summary: nullable(ref('RoundSummary')),
    error: nullable(str),
  }),
  ...Object.fromEntries(
    ['Movement', 'Expectation', 'Exception', 'JournalEntry', 'Event', 'DeliveryAttempt'].map((name) => [
      `${name}Page`,
      record({ data: { type: 'array', items: ref(name) }, next: nullable(int) }),
    ]),
  ),
} as const

export { ref }


export const entityBody = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 128 },
    name: { type: 'string', minLength: 1, maxLength: 200 },
  },
} as const

export const entityAccountBody = {
  type: 'object',
  additionalProperties: false,
  required: ['account'],
  properties: {
    account: { type: 'string', pattern: ACCOUNT },
    network: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9-]*$' },
  },
} as const

export const operatorKeyBody = {
  type: 'object',
  additionalProperties: false,
  required: ['tenant', 'label', 'scopes'],
  properties: {
    tenant: { type: 'string', minLength: 1, maxLength: 128 },
    label: { type: 'string', minLength: 1, maxLength: 80 },
    scopes: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
  },
} as const

export const exportBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    entityId: { type: 'string', minLength: 1, maxLength: 100 },
    account: { type: 'string', pattern: ACCOUNT },
    asset: { type: 'string', minLength: 1, maxLength: 200 },
    currency: { type: 'string', minLength: 1, maxLength: 16 },
    ledger: { type: 'string', minLength: 1, maxLength: 200 },
    includeUnmatched: { type: 'string', enum: ['true', 'false'] },
    accountMap: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } },
    commodityMap: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } },
  },
} as const

export const scheduleBody = {
  type: 'object',
  additionalProperties: false,
  required: ['referencePattern','account','amount','cadence','startAt'],
  properties: {
    dueAfterDays: { type: 'integer', minimum: 0, maximum: 3650000 },
    expiresAfterDays: { type: 'integer', minimum: 0, maximum: 3650000 },
    referencePattern: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)?$' },
    asset: { type: 'string' },
    direction: { type: 'string', enum: ['credit','debit'] },
    memo: { type: 'object', additionalProperties: false, required: ['type','value'], properties: { type: { type: 'string', enum: ['text','id','hash','return'] }, value: { type: 'string' } } },
    payers: { type: 'array', items: { type: 'string' } },
    cadence: {
      oneOf: [
        { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { const: 'daily' } } },
        { type: 'object', additionalProperties: false, required: ['kind','day'], properties: { kind: { const: 'weekly' }, day: { type: 'integer', minimum: 0, maximum: 6 } } },
        { type: 'object', additionalProperties: false, required: ['kind','day'], properties: { kind: { const: 'monthly' }, day: { type: 'integer', minimum: 1, maximum: 31 } } },
      ],
    },
    startAt: { type: 'string', format: 'date-time' },
    endAt: { type: 'string', format: 'date-time' },
  },
} as const


export const schedules = {
  type: 'object',
  additionalProperties: false,
  properties: {
    after: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
    activeOnly: { type: 'string', enum: ['true', 'false'] },
  },
} as const
