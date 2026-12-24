/**
 * The OpenAPI 3.1 document for the API, built from the same schemas the
 * server validates requests with. Served at `GET /v1/openapi.json`.
 */
import { readFileSync } from 'node:fs'
import {
  accountParams,
  batchResolveBody,
  components,
  createRoundBody,
  createTokenBody,
  entityAccountBody,
  entityBody,
  expectationBody,
  exportBody,
  operatorKeyBody,
  postJournalBody,
  query,
  reverseJournalBody,
  ref,
  removeAccountQuery,
  removeWalletLimitQuery,
  replayBody,
  resolveBody,
  walletLimitBody,
  walletLimitsQuery,
} from './schemas.js'
import { ROUTE_SCOPES } from './scopes.js'

/** This package's version, which is the API's. */
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: ref('Problem') } },
})

const ok = (schemaName: string, description = 'OK') => ({
  description,
  content: { 'application/json': { schema: ref(schemaName) } },
})

const errors = {
  '400': problem('The request was malformed: an unknown or invalid parameter or field (`invalid_request`).'),
  '401': problem('No valid API key (`unauthorized`).'),
  '403': problem('The API key lacks the scope this operation needs (`forbidden`).'),
  '500': problem('Something failed inside the server (`internal`); the detail says nothing more.'),
}

function webhookOp(eventType: string, schemaName: string, summary: string) {
  return {
    post: {
      summary,
      parameters: [
        {
          name: 'Nostro-Signature',
          in: 'header',
          required: true,
          schema: { type: 'string' },
          description: 'HMAC-SHA256 signature: t=<unix_timestamp>,v1=<hex_signature>',
        },
        {
          name: 'Nostro-Event-Id',
          in: 'header',
          required: true,
          schema: { type: 'string' },
          description: 'Unique event identifier',
        },
        {
          name: 'Nostro-Event-Type',
          in: 'header',
          required: true,
          schema: { type: 'string', const: eventType },
          description: 'The event type',
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ref(schemaName),
          },
        },
      },
      responses: {
        '200': {
          description: 'The event was received and stored; any 2xx status acknowledges receipt.',
        },
      },
    },
  }
}

/** Each property of a querystring schema, as an OpenAPI query parameter. */
function parameters(schema: { properties: Record<string, object>; required?: readonly string[] }) {
  return Object.entries(schema.properties).map(([name, s]) => ({ name, in: 'query', required: schema.required?.includes(name) ?? false, schema: s }))
}

const idParam = (what: string) => ({ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: `The ${what}'s id.` })
const consumerParam = { name: 'consumer', in: 'path', required: true, schema: { type: 'string' }, description: 'The webhook consumer name.' }

/** A key over its request limit. Every operation that needs a key can answer this when the server sets a limit. */
const tooManyRequests = {
  ...problem(
    'This API key is over its request limit (`too_many_requests`). Each key has a token bucket holding one minute of ' +
      'requests, at its own rate or the server default (`serve --api-rate`, 600 a minute).',
  ),
  headers: {
    'Retry-After': { description: 'Whole seconds, rounded up, until the key may send another request.', schema: { type: 'integer', minimum: 1 } },
  },
}

/**
 * Each operation lists the scope it needs under the bearer scheme (OpenAPI 3.1
 * allows role names on a non-OAuth security requirement). Taken from the same
 * table the server enforces, so the document cannot drift from it. Every such
 * operation needs a key, so each also lists the 429 a key over its limit gets.
 */
function withScopes<T extends { paths: Record<string, Record<string, object>> }>(doc: T): T {
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const scope = ROUTE_SCOPES[`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`]
      if (scope === undefined) continue
      ;(op as { security?: unknown }).security = [{ apiKey: [scope] }]
      const responses = (op as { responses?: Record<string, unknown> }).responses
      if (responses !== undefined) {
        const own = responses['429'] as { description?: string } | undefined
        responses['429'] =
          own === undefined
            ? tooManyRequests
            : { ...tooManyRequests, description: `${own.description ?? ''} Or: ${tooManyRequests.description}`.trim() }
      }
    }
  }
  return doc
}

/** One result per item, in order. `invalid`, `conflict` and `error` always carry a full problem. */
const batchResults = {
  type: 'object',
  required: ['data'],
  properties: {
    data: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'status'],
        properties: {
          index: { type: 'integer', minimum: 0 },
          reference: { type: ['string', 'null'] },
          status: { enum: ['created', 'unchanged', 'conflict', 'invalid', 'error', 'not_attempted'] },
          expectation: { type: 'object' },
          expected: { type: 'object' },
          received: {},
          problem: { type: 'object', required: ['type', 'title', 'status', 'code', 'detail'], properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, code: { type: 'string' }, detail: { type: 'string' } } },
        },
      },
    },
  },
} as const

export function buildOpenApi() {
  const doc = {
    openapi: '3.1.0',
    info: {
      title: 'nostro',
      version: VERSION,
      summary: 'Payment reconciliation and ledger-to-accounting for Stellar.',
      description:
        'Every amount is an exact decimal string beside its asset, never a JSON number, in both directions. ' +
        'Lists page by `seq`: pass a response\'s `next` back as `after`. Errors are RFC 9457 problem details with a stable `code`.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    security: [{ apiKey: [] }],
    paths: {
      '/v1/health': {
        get: {
          operationId: 'health',
          summary: 'Liveness',
          security: [],
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { type: 'object', required: ['ok'], properties: { ok: { const: true } } } } },
            },
          },
        },
      },
      '/v1/openapi.json': {
        get: {
          operationId: 'openapi',
          summary: 'This document',
          security: [],
          responses: { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/v1/chart': {
        get: {
          operationId: 'getChart',
          summary: "The tenant's chart of accounts: the latest stored version, or the default with version null (issue #213). Change it with `nostro chart set`.",
          responses: { '200': ok('TenantChart'), ...errors },
        },
      },
      '/v1/accounts': {
        get: {
          operationId: 'listAccounts',
          summary: 'Watched accounts, each with its sync state per network and source',
          responses: { '200': ok('WatchedAccountList'), ...errors },
        },
        post: {
          operationId: 'watchAccount',
          summary: 'Start watching a G... account; idempotent',
          requestBody: { required: true, content: { 'application/json': { schema: ref('AccountBody') } } },
          responses: {
            '200': ok('WatchedAccount', 'Already watched'),
            '201': {
              description: 'Now watched; sync starts on the next round',
              headers: { location: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: ref('WatchedAccount') } },
            },
            ...errors,
          },
        },
      },
      '/v1/claimable-balances': {
        get: {
          operationId: 'listClaimableBalances',
          summary: 'Waiting (or historical) claimable balances for watched accounts (#180)',
          parameters: parameters(query.claimableBalances as unknown as { properties: Record<string, object> }),
          responses: { '200': ok('ClaimableBalancePage'), ...errors },
        },
      },
      '/v1/tokens': {
        get: {
          operationId: 'listTokens',
          summary: 'Registered tokens (#178)',
          parameters: parameters(query.tokens as unknown as { properties: Record<string, object> }),
          responses: { '200': ok('TokenList'), ...errors },
        },
        post: {
          operationId: 'registerToken',
          summary: 'Register a token and fix its decimals (#178)',
          requestBody: { required: true, content: { 'application/json': { schema: createTokenBody } } },
          responses: {
            '201': ok('TokenRegistration', 'Registered'),
            '422': problem('Invalid token fields (`invalid_expectation`).'),
            ...errors,
          },
        },
      },
      '/v1/accounts/{account}': {
        delete: {
          operationId: 'unwatchAccount',
          summary: 'Stop syncing an account. Its movements, expectations and cursor are kept.',
          parameters: [
            { name: 'account', in: 'path', required: true, schema: accountParams.properties.account, description: 'The G... account.' },
            ...parameters(removeAccountQuery as unknown as { properties: Record<string, object> }),
          ],
          responses: {
            '204': { description: 'No longer watched' },
            '404': problem('The account is not on the watch list (`not_found`).'),
            '409': problem('The account comes from the service configuration (`config_managed`), or has open expectations and `force` was not set (`has_open_expectations`).'),
            ...errors,
          },
        },
      },
      '/v1/movements': {
        get: {
          operationId: 'listMovements',
          summary: 'Movements, in ingest order',
          parameters: parameters(query.movements),
          responses: { '200': ok('MovementPage'), ...errors },
        },
      },
      '/v1/movements/{id}': {
        get: {
          operationId: 'getMovement',
          summary: 'One movement, with what was allocated, any exceptions, its journal entries, and the recorded decision',
          parameters: [idParam('movement')],
          responses: { '200': ok('MovementDetail'), '404': problem('No such movement in this tenant (`not_found`).'), ...errors },
        },
      },
      '/v1/movements/{id}/source-records': {
        get: {
          operationId: 'getMovementSourceRecords',
          summary: 'Raw Horizon records retained for one movement',
          parameters: [idParam('movement')],
          responses: { '200': ok('SourceRecords'), '404': problem('No such movement in this tenant (`not_found`).'), ...errors },
        },
      },
      '/v1/movements/{id}/explain': {
        get: {
          operationId: 'explainMovement',
          summary: "Explain one movement's recorded decision and whether today's engine agrees",
          parameters: [idParam('movement')],
          responses: { '200': ok('ExplainDecision'), ...errors },
        },
      },
      '/v1/decisions/replay': {
        get: {
          operationId: 'replayDecisions',
          summary: 'Replay recorded decisions read-only with proposed matching options',
          parameters: parameters(query.decisionReplay as any),
          responses: { '200': ok('ReplayReport'), ...errors },
        },
      },
      '/v1/schedules': {
        get: {
          operationId: 'listSchedules',
          summary: 'List schedules',
          parameters: parameters(query.schedules),
          responses: { '200': ok('SchedulePage'), ...errors },
        },
        post: {
          operationId: 'createSchedule',
          summary: 'Create a schedule',
          requestBody: { required: true, content: { 'application/json': { schema: ref('CreateScheduleRequest') } } },
          responses: { '201': { ...ok('Schedule', 'Created'), headers: { location: { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/schedules/{id}': {
        get: {
          operationId: 'getSchedule',
          summary: 'Get one schedule',
          parameters: [idParam('schedule')],
          responses: { '200': ok('Schedule'), ...errors },
        },
      },
      '/v1/schedules/{id}/end': {
        post: {
          operationId: 'endSchedule',
          summary: 'End a schedule',
          parameters: [idParam('schedule')],
          responses: { '200': ok('Schedule'), ...errors },
        },
      },
  '/v1/expectations': {
        get: {
          operationId: 'listExpectations',
          summary: 'Expectations, in creation order',
          parameters: parameters(query.expectations),
          responses: { '200': ok('ExpectationPage'), ...errors },
        },
        post: {
          operationId: 'createExpectation',
          summary: 'Record what you are owed, or will pay',
          requestBody: { required: true, content: { 'application/json': { schema: expectationBody } } },
          responses: {
            '201': {
              ...ok('Expectation', 'Recorded'),
              headers: { Location: { description: 'Where it can be read back.', schema: { type: 'string' } } },
            },
            '409': problem('The reference, muxed id, or fingerprint suffix is already used (`reference_taken`, `muxed_id_taken`, `fingerprint_taken`).'),
            '422': problem('Well formed but not recordable exactly, e.g. more decimals than the asset has (`invalid_expectation`).'),
            ...errors,
          },
        },
      },
      '/v1/expectations/batch': {
        post: {
          operationId: 'batchCreateExpectations',
          summary: 'Create or compare up to 1000 expectations',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'array', minItems: 1, maxItems: 1000, items: expectationBody } } } },
          responses: {
            '200': { description: 'Every item was created or already matched.', content: { 'application/json': { schema: batchResults } } },
            '207': { description: 'At least one item is `invalid`, `conflict`, `error` or `not_attempted`. Every item still has a result.', content: { 'application/json': { schema: batchResults } } },
            '413': problem('The request exceeds the batch body limit.'),
            ...errors,
          },
        },
      },
      '/v1/expectations/by-reference': {
        get: {
          operationId: 'getExpectationByReference',
          summary: 'Look up an expectation by its unique reference',
          parameters: parameters(query.expectationByReference as any),
          responses: { '200': ok('ExpectationDetail'), '404': problem('No such expectation in this tenant (`not_found`).'), ...errors },
        },
      },
      '/v1/expectations/{id}': {
        get: {
          operationId: 'getExpectation',
          summary: 'One expectation, with what has been allocated to it',
          parameters: [idParam('expectation')],
          responses: { '200': ok('ExpectationDetail'), '404': problem('No such expectation in this tenant (`not_found`).'), ...errors },
        },
      },
      '/v1/expectations/{id}/payment-request': {
        get: {
          operationId: 'getPaymentRequest',
          summary: 'What a payer needs to settle an expectation: account, memo, amount and a SEP-7 link',
          description:
            'The memo is the one the expectation asks for; else its muxed id as MEMO_ID; else its reference as MEMO_TEXT when it fits in 28 bytes; ' +
            'else none, with a `no_memo` warning. The link names the G... account with that memo, and is not signed.',
          parameters: [idParam('expectation'), ...parameters(query.paymentRequest as any)],
          responses: {
            '200': ok('PaymentRequest'),
            '404': problem('No such expectation in this tenant (`not_found`).'),
            '409': problem('The expectation is settled or cancelled (`expectation_closed`).'),
            '422': problem('The expectation is a debit: money you pay, not money you ask for (`not_payable`).'),
            ...errors,
          },
        },
      },
      '/v1/allocations/{id}/reverse': {
        post: {
          operationId: 'reverseAllocation',
          summary: 'Reverse an allocation and reopen its payment for review',
          parameters: [idParam('allocation')],
          requestBody: { required: true, content: { 'application/json': { schema: ref('CancelExpectationBody') } } },
          responses: {
            '200': ok('ReversedAllocation'),
            '404': problem('Unknown allocation.'),
            '409': problem('Already reversed, refunded or accounting period closed.'),
            '422': problem('A reversal reason is required.'),
            ...errors,
          },
        },
      },
      '/v1/expectations/{id}/cancel': {
        post: {
          operationId: 'cancelExpectation',
          summary: 'Cancel an open expectation with no allocations',
          parameters: [idParam('expectation')],
          requestBody: { required: true, content: { 'application/json': { schema: ref('CancelExpectationBody') } } },
          responses: {
            '200': ok('Expectation'),
            '404': problem('No such expectation in this tenant (`not_found`).'),
            '409': problem('Cannot be cancelled in its current state (`expectation_conflict`).'),
            '422': problem('The cancellation is not valid (`invalid_expectation`).'),
            ...errors,
          },
        },
      },
      '/v1/expectations/{id}/amend': {
        post: {
          operationId: 'amendExpectation',
          summary: 'Change an open or part-paid expectation',
          parameters: [idParam('expectation')],
          requestBody: { required: true, content: { 'application/json': { schema: ref('AmendExpectationBody') } } },
          responses: {
            '200': ok('Expectation'),
            '404': problem('No such expectation in this tenant (`not_found`).'),
            '409': problem('The amendment is refused (`expectation_conflict` or `muxed_id_taken`).'),
            '422': problem('The amendment is not valid (`invalid_expectation`).'),
            ...errors,
          },
        },
      },
      '/v1/exceptions': {
        get: {
          operationId: 'listExceptions',
          summary: 'Exceptions, in the order they were opened',
          parameters: parameters(query.exceptions),
          responses: { '200': ok('ExceptionPage'), ...errors },
        },
      },
      '/v1/exceptions/{id}': {
        get: {
          operationId: 'getException',
          summary: 'One exception, with its movement and its expectation',
          parameters: [idParam('exception')],
          responses: { '200': ok('ExceptionDetail'), '404': problem('No such exception in this tenant (`not_found`).'), ...errors },
        },
      },
      '/v1/exceptions/{id}/resolve': {
        post: {
          operationId: 'resolveException',
          summary: 'Decide an exception: apply its movement to invoices, ignore it, or close the exception',
          description:
            'In one transaction with its journal adjustment. Whatever an application leaves over stays open, under an exception for exactly that amount.',
          parameters: [idParam('exception')],
          requestBody: { required: true, content: { 'application/json': { schema: resolveBody } } },
          responses: {
            '200': ok('Resolution'),
            '404': problem('No such exception in this tenant (`not_found`).'),
            '409': problem('The rules refuse it: a lookalike asset, too much, a movement already decided (`resolution_refused`).'),
            '422': problem('It cannot be carried out as asked: an unknown reference, or more decimals than the asset has (`invalid_resolution`).'),
            ...errors,
          },
        },
      },
      '/v1/exceptions/resolve': {
        post: {
          operationId: 'resolveExceptions',
          summary: 'Decide many exceptions in one call',
          requestBody: { required: true, content: { 'application/json': { schema: batchResolveBody } } },
          responses: {
            '200': ok('BatchResolution'),
            '207': ok('BatchResolution', 'Partial success in row mode'),
            '422': problem('The batch is not valid (`invalid_resolution`).'),
            ...errors,
          },
        },
      },
      '/v1/events': {
        get: {
          operationId: 'listEvents',
          summary: 'The event log, the same events webhooks deliver',
          parameters: parameters(query.events),
          responses: {
            '200': ok('EventPage'),
            '410': problem('The requested `after` position was pruned; resume after the reported sequence (`event_history_pruned`).'),
            ...errors,
          },
        },
      },
      '/v1/rounds': {
        post: {
          operationId: 'triggerRound',
          summary: 'Ask serve to run a sync and reconcile round now',
          requestBody: { content: { 'application/json': { schema: createRoundBody } } },
          responses: {
            '202': {
              description: 'Round queued or running',
              headers: { Location: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: ref('Round') } },
            },
            '429': problem('Rate limit exceeded: at most 5 requests per minute per tenant (`too_many_requests`).'),
            '501': problem('Manual rounds are not supported in this server configuration (`not_supported`).'),
            ...errors,
          },
        },
      },
      '/v1/rounds/{id}': {
        get: {
          operationId: 'getRound',
          summary: "Read a round's status and summary report",
          parameters: [idParam('round')],
          responses: {
            '200': ok('Round', 'The round record'),
            '404': problem('The round was not found or belongs to another tenant (`not_found`).'),
            '501': problem('Manual rounds are not supported in this server configuration (`not_supported`).'),
            ...errors,
          },
        },
      },
      '/v1/webhooks': {
        get: {
          operationId: 'listWebhookConsumers',
          summary: 'Every webhook consumer in this tenant and how far behind it is',
          description:
            'Consumers are discovered from saved positions, delivery attempts and replay audits, so a consumer configured with `--webhook-url` still appears before its first delivery round.',
          responses: { '200': ok('WebhookConsumerList'), ...errors },
        },
      },
      '/v1/webhooks/{consumer}/status': {
        get: {
          operationId: 'webhookStatus',
          summary: 'A consumer\'s position, lag and last delivery outcomes',
          description: '`lag` is `latestSeq - position`. It is zero only after every event has been acknowledged.',
          parameters: [consumerParam],
          responses: { '200': ok('ConsumerStatus'), ...errors },
        },
      },
      '/v1/webhooks/{consumer}/attempts': {
        get: {
          operationId: 'webhookAttempts',
          summary: 'The bounded, prunable log of POST attempts for a consumer',
          description: 'Newest first; page by passing `next` back as `after`. Failures include an `httpStatus` or a transport `error`.',
          parameters: [consumerParam, ...parameters(query.webhookAttempts)],
          responses: { '200': ok('DeliveryAttemptPage'), ...errors },
        },
      },
      '/v1/webhooks/{consumer}/replay': {
        post: {
          operationId: 'replayWebhook',
          summary: 'Rewind a consumer so the next delivery round resends events',
          description:
            'A compare-and-set on the consumer\'s position: if `expectedSeq` is stale the replay is refused with 409 and the caller must read the status and retry. The event log is never rewritten.',
          parameters: [consumerParam],
          requestBody: { required: true, content: { 'application/json': { schema: replayBody } } },
          responses: {
            '200': ok('Rewind', 'Rewound'),
            '409': problem('The position moved since the status was read (`consumer_position_conflict`).'),
            '410': problem('The requested position was pruned; resume after the reported sequence (`event_history_pruned`).'),
            '422': problem('The rewind does not move backwards, or is otherwise invalid (`invalid_replay`).'),
            ...errors,
          },
        },
      },
      '/v1/journal': {
        get: {
          operationId: 'listJournalEntries',
          summary: 'Journal entries, in posting order',
          parameters: parameters(query.journal),
          responses: { '200': ok('JournalEntryPage'), ...errors },
        },
        post: {
          operationId: 'postManualJournalEntry',
          summary: 'Post a manual journal entry',
          requestBody: { required: true, content: { 'application/json': { schema: postJournalBody } } },
          responses: {
            '201': ok('JournalEntry', 'Posted'),
            '409': problem('The rules refuse it: period closed or posting conflict (`resolution_refused`).'),
            '422': problem('The entry is not valid: unbalanced, touches cash without movement, or invalid asset/amount (`invalid_request`).'),
            ...errors,
          },
        },
      },
      '/v1/journal/{id}/reverse': {
        post: {
          operationId: 'reverseManualJournalEntry',
          summary: 'Reverse a manual journal entry once',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 1 } }],
          requestBody: { required: true, content: { 'application/json': { schema: reverseJournalBody } } },
          responses: {
            '201': ok('JournalEntry', 'Reversal posted'),
            '404': problem('No such entry in this tenant (`not_found`).'),
            '409': problem('The entry has already been reversed (`journal_already_reversed`).'),
            '422': problem('Only an unreversed manual entry can be reversed (`invalid_request`).'),
            ...errors,
          },
        },
      },
      '/v1/journal.csv': {
        get: {
          operationId: 'exportJournal',
          summary: 'The journal as CSV (RFC 4180), one row per line, streamed',
          parameters: parameters(query.journalCsv),
          responses: { '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/periods': {
        get: {
          operationId: 'listPeriods',
          summary: 'Every close and reopen recorded for this tenant, oldest first',
          parameters: [],
          responses: { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: ref('JournalPeriodAction') } } } }, ...errors },
        },
      },
      '/v1/periods/check': {
        get: {
          operationId: 'checkPeriod',
          summary: 'Check whether the books are ready to close through a date',
          description: 'Returns 200 when no blockers exist, 422 when there are. Blockers: pending movements, open exceptions, unsynced watched accounts, decided movements with no journal entry. Open unapplied/unexplained money is a warning only.',
          parameters: [{ name: 'through', in: 'query', required: true, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive upper bound to check.' }],
          responses: {
            '200': { description: 'OK — safe to close', content: { 'application/json': { schema: ref('PeriodCheckReport') } } },
            '422': { description: 'Blocked — resolve issues before closing', content: { 'application/json': { schema: ref('PeriodCheckReport') } } },
            ...errors,
          },
        },
      },
      '/v1/periods/close': {
        post: {
          operationId: 'closePeriod',
          summary: 'Close the accounting period through an inclusive instant',
          description: 'Runs the check first. Without blockers, closes immediately. With blockers, 422 unless `acceptOpen` is given (which records the reason in the audit log). Refused with 409 when the new cutoff is before the active one (use reopen first).',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['through'], properties: { through: { type: 'string', format: 'date-time' }, note: { type: 'string' }, acceptOpen: { type: 'string', description: 'Why blockers were accepted.' } } } } } },
          responses: { '200': ok('ClosePeriodResponse'), '409': problem('Backwards close (journal_period_backwards).'), '422': problem('Blockers present (journal_period_has_blockers).'), ...errors },
        },
      },
      '/v1/periods/reopen': {
        post: {
          operationId: 'reopenPeriod',
          summary: 'Reopen the closed period, requiring a reason',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['reason'], properties: { reason: { type: 'string' } } } } } },
          responses: { '200': ok('ReopenPeriodResponse'), '409': problem('No active close (journal_period_not_closed).'), ...errors },
        },
      },
      '/v1/reports/trial-balance': {
        get: {
          operationId: 'trialBalance',
          summary: 'Trial balance: per-account, per-asset totals and net balances',
          description:
            'Totals debits, credits and the net balance per account and asset as of an instant. ' +
            'The `balanced` flag is `true` when every asset balances across all accounts. ' +
            'Pass `knownAt` to reproduce the report as it was at that instant, regardless of later postings.',
          parameters: [
            { name: 'asOf', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Balance as of this instant (effective-date ceiling); omit for all-time.' },
            { name: 'knownAt', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Only include entries posted at or before this instant. Reproduces the report exactly as it was first seen.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
            { name: 'consolidated', in: 'query', required: false, schema: { type: 'string', enum: ['true', 'false'] }, description: 'Eliminate matched due-to/due-from amounts between entities of the tenant; cannot be combined with entityId.' },
            { name: 'by', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Split every account by this stored dimension.' },
          ],
          responses: { '200': ok('TrialBalanceReport'), ...errors },
        },
      },
      '/v1/reports/ledger': {
        get: {
          operationId: 'accountLedger',
          summary: 'Account ledger with opening balance and running total',
          description: 'Lists every line posted to an account for a given asset, with a running balance after each line and the transaction hash of its movement. Amounts are exact decimal strings.',
          parameters: [
            { name: 'account', in: 'query', required: true, schema: { type: 'string' }, description: 'Account code.' },
            { name: 'asset', in: 'query', required: true, schema: { type: 'string' }, description: 'Asset id, e.g. "native" or "USDC:GA5Z...".' },
            { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Range start (inclusive).' },
            { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Range end (exclusive).' },
            { name: 'knownAt', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Only include entries posted at or before this instant.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
          ],
          responses: { '200': ok('AccountLedgerReport'), ...errors },
        },
      },
      '/v1/reports/balance-sheet': {
        get: {
          operationId: 'balanceSheet',
          summary: 'Balance sheet: assets, liabilities, equity and current earnings',
          description:
            'Groups accounts by kind and adds a computed current-earnings line. ' +
            'One column per asset — no cross-asset arithmetic. ' +
            'The receivable and payable accounts appear in their own `paymentsApplied` section, with a note: nostro books the payment side of them. ' +
            'Amounts are exact decimal strings with the asset\'s full precision. A code with no standard prefix and no kind is refused with 422.',
          parameters: [
            { name: 'asOf', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Balance as of this instant; omit for all-time.' },
            { name: 'knownAt', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Only include entries posted at or before this instant.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
            { name: 'consolidated', in: 'query', required: false, schema: { type: 'string', enum: ['true', 'false'] }, description: 'Eliminate matched due-to/due-from amounts between entities of the tenant; cannot be combined with entityId.' },
          ],
          responses: {
            '200': ok('BalanceSheetReport'),
            '422': problem('An account code has no standard prefix and no kind (`unclassified_account`); every such code is listed. Start the server with `accountKinds` (`nostro serve --kinds <file.json>`).'),
            ...errors,
          },
        },
      },
      '/v1/reports/intercompany': {
        get: {
          operationId: 'intercompanyReport',
          summary: 'Balances between entities of the tenant, pair by pair',
          description:
            'One row per pair of entities and asset: what the first paid the second, what came back, the net, and who owes it. ' +
            'Entity "none" holds wallets that were never assigned an entity. `agreed` is false when a transfer is posted on only one side ' +
            '(typically because the other period was closed) or the two sides state different amounts; treat the net as needing review. ' +
            'Amounts are exact decimal strings.',
          parameters: [
            { name: 'asOf', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Only legs effective before this instant count; omit for everything posted.' },
          ],
          responses: { '200': ok('IntercompanyReport'), ...errors },
        },
      },
      '/v1/reports/income': {
        get: {
          operationId: 'incomeStatement',
          summary: 'Income statement for a period',
          description: 'Lists income and expense accounts and computes a net result per asset.',
          parameters: [
            { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Period start (inclusive).' },
            { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Period end (exclusive).' },
            { name: 'knownAt', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Only include entries posted at or before this instant.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
          ],
          responses: {
            '200': ok('IncomeStatementReport'),
            '422': problem('An account code has no standard prefix and no kind (`unclassified_account`); every such code is listed. Start the server with `accountKinds` (`nostro serve --kinds <file.json>`).'),
            ...errors,
          },
        },
      },
      '/v1/reports/gains': {
        get: {
          operationId: 'gainsReport',
          summary: 'Realised gains and open lots for one asset',
          description:
            'Lots are worked out from the full history of the asset, then filtered to the wallet, entity and period asked for. ' +
            'A transfer between two wallets of the same entity moves lots with their original dates and costs and realises no gain; ' +
            'a transfer between entities is a disposal and a new lot. Each wallet opening opens a lot dated at the opening, of unknown cost ' +
            '(listed in `unvaluedOpenings`); the command line takes opening costs with `--opening-costs`. ' +
            'Amounts are exact decimal strings. Bookkeeping only, not tax advice.',
          parameters: [
            { name: 'asset', in: 'query', required: true, schema: { type: 'string' }, description: '`native` or `CODE:ISSUER`.' },
            { name: 'account', in: 'query', required: false, schema: { type: 'string' }, description: 'Only this wallet.' },
            { name: 'method', in: 'query', required: false, schema: { enum: ['fifo', 'lifo'] }, description: 'Lot matching method; default fifo. Anything else is refused with 400.' },
            { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Period start (inclusive).' },
            { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Period end (exclusive); lots are as of this instant.' },
            { name: 'reportingAsset', in: 'query', required: false, schema: { type: 'string' }, description: 'Currency of the valuations; default: the valuations\' own.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only wallets belonging to this entity.' },
          ],
          responses: { '200': ok('GainsReport'), ...errors },
        },
      },
      '/v1/reports/aging': {
        get: {
          operationId: 'agingReport',
          summary: 'Aging of open expectations and unexplained money',
          description:
            'Groups open receivables, payables and unexplained journal balances by days past due. ' +
            'When `asOf` is set to a past date, expectation terms (amount, dueAt) are reconstructed ' +
            'from the amendment event log at that date. ' +
            'Returns 422 with `aging_history_pruned` if the event log was pruned past the point needed.',
          parameters: [
            { name: 'asOf', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Report as of this instant; defaults to now.' },
            { name: 'buckets', in: 'query', required: false, schema: { type: 'string' }, description: 'Comma-separated bucket boundaries in days, e.g. "30,60,90".' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
          ],
          responses: {
            '200': ok('AgingReport'),
            '422': problem('Event history was pruned past the point needed to reconstruct expectation state (`aging_history_pruned`).'),
            ...errors,
          },
        },
      },
      '/v1/reports/changes': {
        get: {
          operationId: 'reportChanges',
          summary: 'Journal entries that changed a report between two knownAt snapshots',
          description:
            'Returns the entries posted after `knownAtBefore` and at or before `knownAt`, ' +
            'filtered to `asOf` as the effective-date ceiling. ' +
            'The sum of `accountEffects` across all returned entries equals the difference between ' +
            'the two trial balances at those snapshots. ' +
            '`knownAt` is required; `knownAtBefore` defaults to the beginning of time.',
          parameters: [
            { name: 'asOf', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Effective-date ceiling; use the same value as the report you are explaining.' },
            { name: 'knownAt', in: 'query', required: true, schema: { type: 'string', format: 'date-time' }, description: 'Later snapshot boundary (inclusive).' },
            { name: 'knownAtBefore', in: 'query', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Earlier snapshot boundary (exclusive); omit to include all history up to knownAt.' },
            { name: 'entityId', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Only lines belonging to this entity.' },
          ],
          responses: { '200': ok('ReportChangesResult'), ...errors },
        },
      },
      '/v1/chart/move': {
        post: {
          operationId: 'moveAccount',
          summary: 'Move all balances from one account code to another',
          description:
            'Posts one manual journal entry per affected asset that zeroes `from` and credits `to`. ' +
            'Cash accounts (`assets:stellar:*`) are refused. ' +
            'If `from` already has a zero balance, nothing is posted and `moved` is 0.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['from', 'to'],
                  properties: {
                    from: { type: 'string', description: 'Source account code.' },
                    to: { type: 'string', description: 'Destination account code.' },
                    note: { type: 'string', description: 'Entry description.' },
                    effectiveAt: { type: 'string', format: 'date-time', description: 'Date the entry is posted; defaults to now.' },
                  },
                },
              },
            },
          },
          responses: {
            '200': ok('MoveAccountResult'),
            '409': problem('The effective date falls inside a closed accounting period (`resolution_refused`).'),
            '422': problem('`from` is a cash account (`invalid_request`).'),
            ...errors,
          },
        },
      },
      '/v1/limits': {
        get: {
          operationId: 'listWalletLimits',
          summary: 'List configured minimum and maximum wallet balance limits',
          parameters: parameters(walletLimitsQuery as unknown as { properties: Record<string, object> }),
          responses: { '200': ok('WalletLimitList'), ...errors },
        },
        put: {
          operationId: 'setWalletLimit',
          summary: 'Set or update a wallet balance limit for an account and asset',
          requestBody: { required: true, content: { 'application/json': { schema: walletLimitBody } } },
          responses: {
            '200': ok('WalletLimit'),
            '422': problem('Invalid asset or limit amount (`invalid_expectation`).'),
            ...errors,
          },
        },
        post: {
          operationId: 'createWalletLimit',
          summary: 'Create or update a wallet balance limit for an account and asset',
          requestBody: { required: true, content: { 'application/json': { schema: walletLimitBody } } },
          responses: {
            '200': ok('WalletLimit'),
            '422': problem('Invalid asset or limit amount (`invalid_expectation`).'),
            ...errors,
          },
        },
        delete: {
          operationId: 'removeWalletLimit',
          summary: 'Remove a wallet balance limit',
          parameters: parameters(removeWalletLimitQuery as unknown as { properties: Record<string, object>; required?: readonly string[] }),
          responses: {
            '204': { description: 'Removed' },
            '404': problem('No wallet limit exists for that account and asset (`not_found`).'),
            ...errors,
          },
        },
      },
      '/v1/entities': {
        get: {
          operationId: 'listEntities',
          summary: 'List entities for the caller tenant',
          responses: { '200': ok('EntityList'), ...errors },
        },
        post: {
          operationId: 'createEntity',
          summary: 'Create an entity',
          requestBody: { required: true, content: { 'application/json': { schema: entityBody } } },
          responses: {
            '201': {
              description: 'Created',
              headers: { location: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: ref('Entity') } },
            },
            '409': problem('An entity with this id already exists (`entity_exists`).'),
            ...errors,
          },
        },
      },
      '/v1/entities/{id}/accounts': {
        get: {
          operationId: 'listEntityAccounts',
          summary: 'List accounts assigned to an entity',
          parameters: [idParam('entity')],
          responses: { '200': ok('AccountEntityList'), '404': problem('Unknown entity (`not_found`).'), ...errors },
        },
        post: {
          operationId: 'assignEntityAccount',
          summary: 'Assign a wallet account to an entity',
          parameters: [idParam('entity')],
          requestBody: { required: true, content: { 'application/json': { schema: entityAccountBody } } },
          responses: {
            '201': {
              description: 'Assigned',
              headers: { location: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: ref('AccountEntity') } },
            },
            '404': problem('Unknown entity (`not_found`).'),
            '409': problem('Account is already assigned to an entity (`account_assigned`).'),
            ...errors,
          },
        },
      },
      '/v1/openings': {
        get: {
          operationId: 'listOpenings',
          summary: 'List account openings for the caller tenant',
          parameters: parameters(query.openings),
          responses: { '200': ok('AccountOpeningList'), ...errors },
        },
      },
      '/v1/operator/keys': {
        get: {
          operationId: 'listOperatorKeys',
          summary: 'List stored API keys across tenants or for one tenant',
          parameters: parameters(query.operatorKeys),
          responses: { '200': ok('ApiKeyList'), ...errors },
        },
        post: {
          operationId: 'createOperatorKey',
          summary: 'Create a stored API key for a tenant',
          requestBody: { required: true, content: { 'application/json': { schema: operatorKeyBody } } },
          responses: {
            '201': {
              description: 'Created; plain key returned once with Cache-Control: no-store',
              headers: {
                location: { schema: { type: 'string' } },
                'cache-control': { schema: { type: 'string' } },
              },
              content: { 'application/json': { schema: ref('ApiKeyCreated') } },
            },
            '422': problem('Invalid key input or disallowed scope (`invalid_key`).'),
            ...errors,
          },
        },
      },
      '/v1/operator/keys/{id}': {
        delete: {
          operationId: 'revokeOperatorKey',
          summary: 'Revoke a stored API key',
          parameters: [idParam('API key')],
          responses: { '200': ok('ApiKeySummary'), '404': problem('Unknown key (`not_found`).'), ...errors },
        },
      },
      '/v1/exports/{format}': {
        post: {
          operationId: 'exportAccounting',
          summary: 'Stream an accounting export (`quickbooks`, `xero`, `beancount`, `ofx`)',
          parameters: [{ name: 'format', in: 'path', required: true, schema: { enum: ['quickbooks', 'xero', 'beancount', 'ofx'] } }],
          requestBody: { required: false, content: { 'application/json': { schema: exportBody } } },
          responses: {
            '200': { description: 'Export stream', content: { 'text/plain': { schema: { type: 'string' } }, 'text/csv': { schema: { type: 'string' } }, 'application/x-ofx': { schema: { type: 'string' } } } },
            '422': problem('Invalid export options or missing map entry (`invalid_export`).'),
            ...errors,
          },
        },
      },
      '/v1/movements.csv': {
        get: {
          operationId: 'exportMovementsCsv',
          summary: 'Stream movements as CSV',
          parameters: parameters(query.movementsCsv),
          responses: { '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/expectations.csv': {
        get: {
          operationId: 'exportExpectationsCsv',
          summary: 'Stream expectations as CSV',
          parameters: parameters(query.expectationsCsv),
          responses: { '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/exceptions.csv': {
        get: {
          operationId: 'exportExceptionsCsv',
          summary: 'Stream exceptions as CSV',
          parameters: parameters(query.exceptionsCsv),
          responses: { '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/allocations.csv': {
        get: {
          operationId: 'exportAllocationsCsv',
          summary: 'Stream allocations as CSV',
          parameters: parameters(query.allocationsCsv),
          responses: { '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors },
        },
      },
      '/v1/audit': {
        get: {
          operationId: 'listAuditWrites',
          summary: 'List API write audit entries for the caller tenant',
          parameters: parameters(query.audit),
          responses: { '200': ok('ApiWriteAuditList'), ...errors },
        },
      },
    },
    webhooks: {
      'movement.decided': webhookOp('movement.decided', 'MovementDecidedEvent', "A movement's disposition changed"),
      'expectation.partially_paid': webhookOp('expectation.partially_paid', 'ExpectationPartiallyPaidEvent', 'An allocation part-paid an expectation'),
      'expectation.settled': webhookOp('expectation.settled', 'ExpectationSettledEvent', 'An allocation paid an expectation in full'),
      'expectation.cancelled': webhookOp('expectation.cancelled', 'ExpectationCancelledEvent', 'An expectation was cancelled'),
      'allocation.reversed': webhookOp('allocation.reversed', 'AllocationReversedEvent', 'A payment allocation was reversed'),
      'expectation.amended': webhookOp('expectation.amended', 'ExpectationAmendedEvent', 'An expectation was amended'),
      'exception.opened': webhookOp('exception.opened', 'ExceptionOpenedEvent', 'An exception was opened'),
      'exception.resolved': webhookOp('exception.resolved', 'ExceptionResolvedEvent', 'An exception was resolved'),
      'exception.dismissed': webhookOp('exception.dismissed', 'ExceptionDismissedEvent', 'An exception was dismissed'),
      'expectation.created': webhookOp('expectation.created', 'ExpectationCreatedEvent', 'A new expectation was recorded'),
      'movement.recorded': webhookOp('movement.recorded', 'MovementRecordedEvent', 'A new movement was ingested'),
      'journal.posted': webhookOp('journal.posted', 'JournalPostedEvent', 'A journal entry was posted'),
      'claimable_balance.waiting': webhookOp('claimable_balance.waiting', 'ClaimableBalanceWaitingEvent', 'A waiting claimable balance in a shown asset was discovered'),
    },
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'An API key; it decides the tenant.' },
      },
      schemas: {
    Schedule: { type: 'object', additionalProperties: false, required: ['id','referencePattern','account','direction','amount','asset','memo','payers','cadence','startAt','endAt','endedAt','createdAt','updatedAt'], properties: { id: { type: 'string' }, dueAfterDays: { type: 'integer', minimum: 0, maximum: 3650000, default: 0 }, expiresAfterDays: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] }, referencePattern: { type: 'string' }, account: { type: 'string' }, direction: { type: 'string', enum: ['credit','debit'] }, amount: { type: 'string' }, asset: { type: 'string' }, memo: { anyOf: [ref('Memo'), { type: 'null' }] }, payers: { type: 'array', items: { type: 'string' } }, cadence: { type: 'object', description: 'Daily, weekly or monthly. Monthly days 1–31 clamp to the last day of shorter months.' }, startAt: { type: 'string', format: 'date-time' }, endAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] }, endedAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] }, createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' } } },
    CreateScheduleRequest: { type: 'object', additionalProperties: false, required: ['referencePattern','account','amount','cadence','startAt'], properties: { dueAfterDays: { type: 'integer', minimum: 0, maximum: 3650000, default: 0 }, expiresAfterDays: { type: 'integer', minimum: 0, maximum: 3650000 }, referencePattern: { type: 'string' }, account: { type: 'string' }, amount: { type: 'string' }, asset: { type: 'string' }, direction: { type: 'string', enum: ['credit','debit'] }, memo: { type: 'object' }, payers: { type: 'array', items: { type: 'string' } }, cadence: { type: 'object', description: 'Daily, weekly or monthly. Monthly days 1–31 clamp to the last day of shorter months.' }, startAt: { type: 'string', format: 'date-time' }, endAt: { type: 'string', format: 'date-time' } } },
    SchedulePage: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: ref('Schedule') }, next: { type: 'string' } } },
        ...components,
        TrialBalanceLine: {
          type: 'object',
          required: ['account', 'asset', 'totalDebits', 'totalCredits', 'netBalance'],
          properties: {
            account: { type: 'string' },
            asset: { type: 'string' },
            totalDebits: { type: 'string', description: 'Exact decimal string with the asset\'s full precision, e.g. "100.0000000".' },
            totalCredits: { type: 'string', description: 'Exact decimal string with the asset\'s full precision, e.g. "100.0000000".' },
            netBalance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." },
          },
        },
        TrialBalanceReport: {
          type: 'object',
          required: ['balanced', 'consolidated', 'eliminations', 'assetTotals', 'lines'],
          properties: {
            balanced: { type: 'boolean' },
            consolidated: { type: 'boolean', description: 'True when matched intercompany amounts were removed.' },
            eliminations: { type: 'array', items: { $ref: '#/components/schemas/ConsolidationElimination' } },
            assetTotals: {
              type: 'array',
              items: {
                type: 'object',
                required: ['asset', 'net'],
                properties: { asset: { type: 'string' }, net: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." } },
              },
            },
            lines: { type: 'array', items: { $ref: '#/components/schemas/TrialBalanceLine' } },
          },
        },
        AccountLedgerLine: {
          type: 'object',
          required: ['entryId', 'seq', 'kind', 'effectiveAt', 'postedAt', 'description', 'side', 'amount', 'asset', 'movementId', 'txHash', 'runningBalance'],
          properties: {
            entryId: { type: 'string' },
            seq: { type: 'integer' },
            kind: { type: 'string' },
            effectiveAt: { type: 'string', format: 'date-time' },
            postedAt: { type: 'string', format: 'date-time' },
            description: { type: 'string' },
            side: { enum: ['debit', 'credit'] },
            amount: { type: 'string' },
            asset: { type: 'string' },
            movementId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            txHash: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'The Stellar transaction of the movement the entry posts; null for a manual entry.' },
            runningBalance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." },
          },
        },
        AccountLedgerReport: {
          type: 'object',
          required: ['account', 'asset', 'openingBalance', 'closingBalance', 'lines'],
          properties: {
            account: { type: 'string' },
            asset: { type: 'string' },
            openingBalance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." },
            closingBalance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." },
            lines: { type: 'array', items: { $ref: '#/components/schemas/AccountLedgerLine' } },
          },
        },
        BalanceSheetSection: {
          type: 'object',
          required: ['kind', 'accounts'],
          properties: {
            kind: { enum: ['asset', 'liability', 'equity'] },
            accounts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['account', 'asset', 'balance'],
                properties: { account: { type: 'string' }, asset: { type: 'string' }, balance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." } },
              },
            },
          },
        },
        PaymentsApplied: {
          type: 'object',
          required: ['note', 'accounts'],
          description: 'The chart\'s receivable and payable accounts, kept out of the sections: nostro books the payment side of them.',
          properties: {
            note: { type: 'string', description: 'One line that explains the section, to print with it.' },
            accounts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['account', 'role', 'kind', 'asset', 'balance'],
                properties: {
                  account: { type: 'string' },
                  role: { enum: ['receivable', 'payable'] },
                  kind: { enum: ['asset', 'liability', 'equity'], description: 'Where the balance counts in the balance check.' },
                  asset: { type: 'string' },
                  balance: { type: 'string', description: "Signed exact decimal string with the asset's full precision; positive = debit balance." },
                },
              },
            },
          },
        },
        BalanceSheetReport: {
          type: 'object',
          required: ['asOf', 'balanced', 'consolidated', 'eliminations', 'currentEarnings', 'sections', 'paymentsApplied'],
          properties: {
            asOf: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            balanced: { type: 'boolean' },
            consolidated: { type: 'boolean', description: 'True when matched intercompany amounts were removed.' },
            eliminations: { type: 'array', items: { $ref: '#/components/schemas/ConsolidationElimination' } },
            currentEarnings: {
              type: 'array',
              items: {
                type: 'object',
                required: ['asset', 'amount'],
                properties: { asset: { type: 'string' }, amount: { type: 'string' } },
              },
            },
            sections: { type: 'array', items: { $ref: '#/components/schemas/BalanceSheetSection' } },
            paymentsApplied: { $ref: '#/components/schemas/PaymentsApplied' },
          },
        },
        IncomeStatementLine: {
          type: 'object',
          required: ['account', 'kind', 'asset', 'amount'],
          properties: {
            account: { type: 'string' },
            kind: { enum: ['income', 'expense'] },
            asset: { type: 'string' },
            amount: { type: 'string', description: 'Positive = net income / net expense.' },
          },
        },
        LotSlice: {
          type: 'object',
          required: ['lotMovementId', 'lotOpeningId', 'acquiredAt', 'amount', 'cost', 'costKnown'],
          properties: {
            lotMovementId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            lotOpeningId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            acquiredAt: { type: 'string', format: 'date-time' },
            amount: { type: 'string' },
            cost: { type: 'string' },
            costKnown: { type: 'boolean' },
          },
        },
        GainsReport: {
          type: 'object',
          required: ['tenantId', 'entityId', 'account', 'asset', 'reportingAsset', 'method', 'from', 'to', 'realizedGain', 'totalProceeds', 'totalCost', 'unvaluedCredits', 'unvaluedCreditIds', 'unvaluedOpenings', 'openLots', 'disposals', 'transfers'],
          properties: {
            tenantId: { type: 'string' },
            entityId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            account: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            asset: { type: 'string' },
            reportingAsset: { type: 'string' },
            method: { enum: ['fifo', 'lifo'] },
            from: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            to: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            realizedGain: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Null when a disposal had no proceeds or took a lot of unknown cost.' },
            totalProceeds: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            totalCost: { type: 'string' },
            unvaluedCredits: { type: 'integer', minimum: 0 },
            unvaluedCreditIds: { type: 'array', items: { type: 'string' } },
            unvaluedOpenings: {
              type: 'array',
              items: {
                type: 'object',
                required: ['openingId', 'account', 'network', 'occurredAt', 'amount'],
                properties: { openingId: { type: 'string' }, account: { type: 'string' }, network: { type: 'string' }, occurredAt: { type: 'string', format: 'date-time' }, amount: { type: 'string' } },
              },
            },
            openLots: {
              type: 'array',
              items: {
                type: 'object',
                required: ['movementId', 'openingId', 'transferredBy', 'occurredAt', 'account', 'entityId', 'originalAmount', 'remainingAmount', 'originalCost', 'remainingCost', 'costKnown'],
                properties: {
                  movementId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  openingId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  transferredBy: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'The credit of the own transfer that brought the lot to this wallet.' },
                  occurredAt: { type: 'string', format: 'date-time', description: 'When the lot was first acquired.' },
                  account: { type: 'string' },
                  entityId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  originalAmount: { type: 'string' },
                  remainingAmount: { type: 'string' },
                  originalCost: { type: 'string' },
                  remainingCost: { type: 'string' },
                  costKnown: { type: 'boolean' },
                },
              },
            },
            disposals: {
              type: 'array',
              items: {
                type: 'object',
                required: ['movementId', 'occurredAt', 'account', 'entityId', 'amount', 'proceeds', 'cost', 'gain', 'missingCostAmount', 'lotsUsed'],
                properties: {
                  movementId: { type: 'string' },
                  occurredAt: { type: 'string', format: 'date-time' },
                  account: { type: 'string' },
                  entityId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  amount: { type: 'string' },
                  proceeds: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  cost: { type: 'string' },
                  gain: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  missingCostAmount: { type: 'string' },
                  lotsUsed: { type: 'array', items: { $ref: '#/components/schemas/LotSlice' } },
                },
              },
            },
            transfers: {
              type: 'array',
              items: {
                type: 'object',
                required: ['debitMovementId', 'creditMovementId', 'occurredAt', 'fromAccount', 'toAccount', 'amount', 'cost', 'missingCostAmount', 'lotsMoved'],
                properties: {
                  debitMovementId: { type: 'string' },
                  creditMovementId: { type: 'string' },
                  occurredAt: { type: 'string', format: 'date-time' },
                  fromAccount: { type: 'string' },
                  toAccount: { type: 'string' },
                  amount: { type: 'string' },
                  cost: { type: 'string' },
                  missingCostAmount: { type: 'string' },
                  lotsMoved: { type: 'array', items: { $ref: '#/components/schemas/LotSlice' } },
                },
              },
            },
          },
        },
        IncomeStatementReport: {
          type: 'object',
          required: ['from', 'to', 'lines', 'netResult'],
          properties: {
            from: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            to: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            lines: { type: 'array', items: { $ref: '#/components/schemas/IncomeStatementLine' } },
            netResult: {
              type: 'array',
              items: {
                type: 'object',
                required: ['asset', 'amount'],
                properties: { asset: { type: 'string' }, amount: { type: 'string', description: 'Positive = profit.' } },
              },
            },
          },
        },
        JournalPeriodAction: {
          type: 'object',
          required: ['action', 'through', 'note', 'reason', 'acceptedOpen', 'blockerCounts', 'at'],
          properties: {
            action: { enum: ['close', 'reopen'] },
            through: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }], description: 'The close’s inclusive upper bound; null for a reopen.' },
            note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            reason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            acceptedOpen: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Why blockers were accepted at close time.' },
            blockerCounts: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 }, description: 'Blocker counts recorded with an accepted close.' },
            at: { type: 'string', format: 'date-time' },
          },
        },
        PeriodCheckPending: {
          type: 'object',
          required: ['count', 'ids'],
          properties: { count: { type: 'integer' }, ids: { type: 'array', items: { type: 'string' }, description: 'At most 20 ids; the count is always exact.' } },
        },
        PeriodCheckSyncLag: {
          type: 'object',
          required: ['account', 'reason'],
          properties: { account: { type: 'string' }, reason: { enum: ['never_synced', 'last_success_before', 'not_caught_up'] } },
        },
        PeriodCheckSync: {
          type: 'object',
          required: ['count', 'accounts'],
          properties: { count: { type: 'integer' }, accounts: { type: 'array', items: ref('PeriodCheckSyncLag') } },
        },
        PeriodCheckOpenMoney: {
          type: 'object',
          required: ['role', 'asset', 'amount'],
          properties: { role: { enum: ['unapplied', 'unexplained'] }, asset: { type: 'string' }, amount: { type: 'string', description: 'Decimal string.' } },
        },
        PeriodCheckReport: {
          type: 'object',
          required: ['ok', 'through', 'pendingMovements', 'openExceptions', 'syncBehind', 'unpostedMovements', 'openMoney'],
          properties: {
            ok: { type: 'boolean', description: 'True when nothing blocks the close.' },
            through: { type: 'string', format: 'date-time' },
            pendingMovements: ref('PeriodCheckPending'),
            openExceptions: ref('PeriodCheckPending'),
            syncBehind: ref('PeriodCheckSync'),
            unpostedMovements: ref('PeriodCheckPending'),
            openMoney: { type: 'array', items: ref('PeriodCheckOpenMoney'), description: 'Warning only: money in unapplied/unexplained accounts.' },
          },
        },
        ClosePeriodResponse: {
          type: 'object',
          required: ['closed', 'through'],
          properties: { closed: { type: 'boolean' }, through: { type: 'string', format: 'date-time' } },
        },
        ReopenPeriodResponse: {
          type: 'object',
          required: ['reopened', 'reason'],
          properties: { reopened: { type: 'boolean' }, reason: { type: 'string' } },
        },
        AgingItem: {
          type: 'object',
          required: ['expectationId', 'reference', 'account', 'direction', 'asset', 'originalAmount', 'remainingAmount', 'dueAt', 'daysPastDue', 'bucket'],
          properties: {
            expectationId: { type: 'string' },
            reference: { type: 'string' },
            account: { type: 'string' },
            direction: { enum: ['credit', 'debit'] },
            asset: { type: 'string' },
            originalAmount: { type: 'string', description: 'Decimal string.' },
            remainingAmount: { type: 'string', description: 'Decimal string.' },
            dueAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            daysPastDue: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            bucket: { type: 'string' },
          },
        },
        AgingBucketSummary: {
          type: 'object',
          required: ['bucket', 'count', 'total'],
          properties: { bucket: { type: 'string' }, count: { type: 'integer' }, total: { type: 'string', description: 'Decimal string.' } },
        },
        AgingAssetSummary: {
          type: 'object',
          required: ['asset', 'totalRemaining', 'buckets'],
          properties: { asset: { type: 'string' }, totalRemaining: { type: 'string', description: 'Decimal string.' }, buckets: { type: 'array', items: ref('AgingBucketSummary') } },
        },
        AgingExpectations: {
          type: 'object',
          required: ['items', 'byAsset'],
          properties: { items: { type: 'array', items: ref('AgingItem') }, byAsset: { type: 'array', items: ref('AgingAssetSummary') } },
        },
        UnexplainedMoneyItem: {
          type: 'object',
          required: ['movementId', 'occurredAt', 'account', 'role', 'asset', 'amount', 'daysSinceMovement', 'bucket', 'exceptionCode'],
          properties: {
            movementId: { type: 'string' },
            occurredAt: { type: 'string', format: 'date-time' },
            account: { type: 'string' },
            role: { type: 'string' },
            asset: { type: 'string' },
            amount: { type: 'string', description: 'Decimal string.' },
            daysSinceMovement: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            bucket: { type: 'string' },
            exceptionCode: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        AgingReport: {
          type: 'object',
          required: ['tenantId', 'asOf', 'buckets', 'receivables', 'payables', 'unexplainedMoney'],
          properties: {
            tenantId: { type: 'string' },
            asOf: { type: 'string', format: 'date-time' },
            buckets: { type: 'array', items: { type: 'integer' } },
            receivables: ref('AgingExpectations'),
            payables: ref('AgingExpectations'),
            unexplainedMoney: {
              type: 'object',
              required: ['items', 'byRoleAndAsset'],
              properties: {
                items: { type: 'array', items: ref('UnexplainedMoneyItem') },
                byRoleAndAsset: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['role', 'asset', 'total', 'buckets'],
                    properties: {
                      role: { type: 'string' },
                      asset: { type: 'string' },
                      total: { type: 'string', description: 'Decimal string.' },
                      buckets: { type: 'array', items: ref('AgingBucketSummary') },
                    },
                  },
                },
              },
            },
          },
        },
        ReportChangesResult: {
          type: 'object',
          required: ['knownAtBefore', 'knownAt', 'entries'],
          properties: {
            knownAtBefore: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            knownAt: { type: 'string', format: 'date-time' },
            entries: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'seq', 'kind', 'postedAt', 'effectiveAt', 'description', 'movementId', 'accountEffects', 'effects'],
                properties: {
                  id: { type: 'string' },
                  seq: { type: 'integer' },
                  kind: { type: 'string' },
                  postedAt: { type: 'string', format: 'date-time' },
                  effectiveAt: { type: 'string', format: 'date-time' },
                  description: { type: 'string' },
                  movementId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  accountEffects: { type: 'object', description: 'Keyed by account and asset joined with U+0000.', additionalProperties: { type: 'string', description: 'Signed exact decimal string with the asset\'s full precision; positive = net debit.' } },
                  effects: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['account', 'asset', 'amount'],
                      properties: { account: { type: 'string' }, asset: { type: 'string' }, amount: { type: 'string', description: 'Signed exact decimal string; positive = net debit.' } },
                    },
                  },
                },
              },
            },
          },
        },
        ConsolidationElimination: {
          type: 'object',
          required: ['account', 'asset', 'role', 'removed'],
          properties: {
            account: { type: 'string', description: 'The account the matched intercompany amount was removed from.' },
            asset: { type: 'string' },
            role: { enum: ['due_from', 'due_to'] },
            removed: { type: 'string', description: 'Decimal string removed from this account\'s balance.' },
          },
        },
        IntercompanyPairRow: {
          type: 'object',
          required: ['entityA', 'entityB', 'nameA', 'nameB', 'asset', 'paidAToB', 'paidBToA', 'net', 'owedBy', 'agreed'],
          properties: {
            entityA: { type: 'string', description: 'First entity id, or "none" for wallets never assigned.' },
            entityB: { type: 'string', description: 'Second entity id, or "none".' },
            nameA: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            nameB: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            asset: { type: 'string' },
            paidAToB: { type: 'string', description: 'Decimal string the first entity paid the second.' },
            paidBToA: { type: 'string', description: 'Decimal string the second entity paid the first.' },
            net: { type: 'string', description: 'paidAToB − paidBToA; positive means the second entity owes the first.' },
            owedBy: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'The entity that owes the net amount, or null when it nets to zero.' },
            agreed: { type: 'boolean', description: 'False when the pair\'s two sides disagree; review before trusting the net.' },
          },
        },
        IntercompanyReport: {
          type: 'object',
          required: ['asOf', 'agreed', 'rows'],
          properties: {
            asOf: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
            agreed: { type: 'boolean', description: 'True when every pair agrees.' },
            rows: { type: 'array', items: { $ref: '#/components/schemas/IntercompanyPairRow' } },
          },
        },
        MoveAccountResult: {
          type: 'object',
          required: ['moved', 'assets'],
          properties: {
            moved: { type: 'integer', description: 'Number of journal entries posted (one per asset).' },
            assets: { type: 'array', items: { type: 'string' }, description: 'Assets that had balances moved.' },
          },
        },
      },
    },
  }
  return withScopes(doc)
}
