/**
 * The MySQL schema, as ordered migrations.
 *
 * Append new migrations; never edit one that has shipped.
 *
 * How to add a new value to a closed list (e.g. EXCEPTION_CODES, LINE_ROLES, EVENT_TYPES):
 * 1. Add the value to the exported constant in `@nostro-labs/nostro`.
 * 2. Leave existing migrations untouched with their literal lists so their checksums never change.
 * 3. Append a new migration that updates the CHECK constraint using the imported list from `@nostro-labs/nostro`.
 * 4. Update `SCHEMA_LISTS` and regenerate the schema manifest.
 */
import {
  DISPOSITIONS as CORE_DISPOSITIONS,
  EVENT_TYPES as CORE_EVENT_TYPES,
  EXCEPTION_CODES as CORE_EXCEPTION_CODES,
  EXPECTATION_STATUSES as CORE_EXPECTATION_STATUSES,
  JOURNAL_ENTRY_KINDS as CORE_JOURNAL_ENTRY_KINDS,
  LINE_ROLES as CORE_LINE_ROLES,
  MOVEMENT_KINDS as CORE_MOVEMENT_KINDS,
  migrationChecksum,
} from '@nostro-labs/nostro'

const DB_RE = /^[A-Za-z0-9_$]{1,64}$/

export function quoteSchema(schema: string): string {
  if (!DB_RE.test(schema)) {
    throw new Error(`Invalid database name ${JSON.stringify(schema)}: use letters, digits, _ and $.`)
  }
  return `\`${schema}\``
}

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ')

const KINDS = list(['transfer', 'mint', 'burn', 'clawback', 'fee'])
const DIRECTIONS = list(['credit', 'debit'])
const DISPOSITIONS = list(['pending', 'allocated', 'partial', 'exception', 'ignored'])
const MEMO_TYPES = list(['text', 'id', 'hash', 'return'])
const EXPECTATION_STATUSES = list(['open', 'partially_paid', 'settled', 'cancelled'])
const EXCEPTION_STATUSES = list(['open', 'resolved', 'dismissed'])
const LINE_ROLES = list([
  'cash',
  'issued',
  'receivable',
  'payable',
  'unapplied',
  'customer_credit',
  'unexplained',
  'network_fees',
  'uncategorized_income',
  'uncategorized_expense',
  'conversion',
])
const ENTRY_KINDS = list(['initial', 'reclass', 'correction'])
const MANUAL_ENTRY_KINDS = list(['initial', 'reclass', 'correction', 'conversion', 'manual'])
const CURRENT_LINE_ROLES = list([
  'cash',
  'issued',
  'receivable',
  'payable',
  'unapplied',
  'customer_credit',
  'unexplained',
  'network_fees',
  'uncategorized_income',
  'uncategorized_expense',
  'conversion',
  'refund_clearing',
  'deposit_clearing',
  'redemption_payable',
  'clawback',
  'due_to',
  'due_from',
  'in_transit',
  'opening_balance',
  'other',
])
const CURRENT_ENTRY_KINDS = list(['initial', 'reclass', 'correction', 'conversion', 'manual', 'opening'])
const ACCRUAL_ENTRY_KINDS = list(['initial', 'reclass', 'correction', 'conversion', 'manual', 'opening', 'accrual'])
const EVENT_TYPES = list([
  'movement.decided',
  'expectation.partially_paid',
  'expectation.settled',
  'expectation.cancelled',
  'allocation.reversed',
  'expectation.amended',
  'exception.opened',
  'exception.resolved',
  'exception.dismissed',
  'expectation.created',
  'movement.recorded',
  'journal.posted',
  'claimable_balance.waiting',
])
const EXCEPTION_CODES = list([
  'UNMATCHED_NO_CANDIDATE',
  'AMBIGUOUS_MATCH',
  'WRONG_ASSET',
  'OVERPAYMENT',
  'DUPLICATE_PAYMENT',
  'PARTIAL_UNRESOLVED',
  'LATE_BEYOND_WINDOW',
  'EXPECTATION_EXPIRED',
  'MEMO_MISSING',
  'MEMO_MALFORMED',
  'MEMO_TRUNCATED',
  'UNEXPECTED_CREDIT',
  'UNEXPECTED_DEBIT',
  'REFUND_UNLINKED',
  'BALANCE_ATTESTATION_FAILED',
  'SOURCE_GAP_DETECTED',
  'ENRICHMENT_MISSING',
])

const ENGINE = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin ROW_FORMAT=DYNAMIC'
const T = 'VARCHAR(191)'
const TIME = 'DATETIME(6)'
const MONEY = 'DECIMAL(40, 0)'

const appendOnly = (s: string, table: string, message: string, guard = ''): string[] => {
  const condition = guard === '' ? '' : `  IF ${guard} THEN\n    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${message}';\n  END IF;`
  const body = condition === '' ? `  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${message}';` : condition
  return [
    `CREATE TRIGGER ${table}_append_only_u BEFORE UPDATE ON ${s}.${table}
       FOR EACH ROW BEGIN
     ${body}
       END`,
    `CREATE TRIGGER ${table}_append_only_d BEFORE DELETE ON ${s}.${table}
       FOR EACH ROW BEGIN
     ${body}
       END`,
  ]
}

export const MIGRATIONS: readonly ((s: string) => readonly string[])[] = [
  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.movements (
       id             ${T} PRIMARY KEY,
       seq            BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       tenant_id      ${T} NOT NULL,
       network        ${T} NOT NULL,
       source         ${T} NOT NULL,
       external_id    ${T} NOT NULL,
       revision       INT NOT NULL CHECK (revision >= 1),
       account        ${T} NOT NULL,
       direction      ${T} NOT NULL CONSTRAINT movements_direction_check CHECK (direction IN (${DIRECTIONS})),
       kind           ${T} NOT NULL CONSTRAINT movements_kind_check CHECK (kind IN (${KINDS})),
       asset          ${T} NOT NULL,
       decimals       SMALLINT NOT NULL CONSTRAINT movements_decimals_check CHECK (decimals BETWEEN 0 AND 38),
       amount         ${MONEY} NOT NULL CONSTRAINT movements_amount_check CHECK (amount > 0),
       counterparty   ${T},
       muxed_id       DECIMAL(20, 0),
       memo_type      ${T} CONSTRAINT movements_memo_type_check CHECK (memo_type IN (${MEMO_TYPES})),
       memo_value     ${T},
       memo_text      BLOB,
       ledger         BIGINT NOT NULL CONSTRAINT movements_ledger_check CHECK (ledger >= 1),
       tx_hash        ${T},

       operation_id   ${T},
       occurred_at    ${TIME} NOT NULL,
       enrichment     ${T} NOT NULL CONSTRAINT movements_enrichment_check CHECK (enrichment IN ('complete', 'missing')),
       disposition    ${T} NOT NULL CONSTRAINT movements_disposition_check CHECK (disposition IN (${DISPOSITIONS})),
       ignored_reason TEXT,
       created_at     ${TIME} NOT NULL,
       CONSTRAINT movements_dedupe UNIQUE (tenant_id, network, source, external_id),
       CONSTRAINT movements_ignored_reason_check CHECK ((disposition = 'ignored') = (ignored_reason IS NOT NULL))
     )${ENGINE}`,
    `CREATE INDEX movements_queue ON ${s}.movements (tenant_id, disposition, seq)`,
    `CREATE INDEX movements_account ON ${s}.movements (tenant_id, account, seq)`,

    `CREATE TABLE IF NOT EXISTS ${s}.expectations (
       id            ${T} PRIMARY KEY,
       seq           BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       tenant_id     ${T} NOT NULL,
       reference     ${T} NOT NULL,
       account       ${T} NOT NULL,
       direction     ${T} NOT NULL CONSTRAINT expectations_direction_check CHECK (direction IN (${DIRECTIONS})),
       asset         ${T} NOT NULL,
       decimals      SMALLINT NOT NULL CONSTRAINT expectations_decimals_check CHECK (decimals BETWEEN 0 AND 38),
       amount        ${MONEY} NOT NULL CONSTRAINT expectations_amount_check CHECK (amount > 0),
       muxed_id      DECIMAL(20, 0),
       memo_type     ${T} CONSTRAINT expectations_memo_type_check CHECK (memo_type IN (${MEMO_TYPES})),
       memo_value    ${T},
       memo_text     BLOB,
       payers        LONGTEXT NOT NULL,
       due_at        ${TIME},
       expires_at    ${TIME},
       status        ${T} NOT NULL CONSTRAINT expectations_status_check CHECK (status IN (${EXPECTATION_STATUSES})),
       cancel_reason TEXT,
       metadata      LONGTEXT NOT NULL,
       created_at    ${TIME} NOT NULL,
       updated_at    ${TIME} NOT NULL,
       CONSTRAINT expectations_reference_unique UNIQUE (tenant_id, reference)
     )${ENGINE}`,
    `CREATE INDEX expectations_candidates ON ${s}.expectations (tenant_id, account, asset, status)`,
    `CREATE INDEX expectations_muxed ON ${s}.expectations (tenant_id, account, muxed_id)`,

    `CREATE TABLE IF NOT EXISTS ${s}.allocations (
       id             ${T} PRIMARY KEY,
       seq            BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       tenant_id      ${T} NOT NULL,
       movement_id    ${T} NOT NULL REFERENCES ${s}.movements (id),
       expectation_id ${T} NOT NULL REFERENCES ${s}.expectations (id),
       asset          ${T} NOT NULL,
       decimals       SMALLINT NOT NULL,
       amount         ${MONEY} NOT NULL CONSTRAINT allocations_amount_check CHECK (amount > 0),
       strategy       ${T} NOT NULL,
       score          DOUBLE CHECK (score BETWEEN 0 AND 1),
       created_at     ${TIME} NOT NULL,
       CONSTRAINT allocations_unique UNIQUE (movement_id, expectation_id)
     )${ENGINE}`,
    `CREATE INDEX allocations_expectation ON ${s}.allocations (expectation_id)`,
    `CREATE INDEX allocations_tenant ON ${s}.allocations (tenant_id, movement_id)`,

    `CREATE TABLE IF NOT EXISTS ${s}.exceptions (
       id              ${T} PRIMARY KEY,
       seq             BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       tenant_id       ${T} NOT NULL,
       code            ${T} NOT NULL CONSTRAINT exceptions_code_check CHECK (code IN (${EXCEPTION_CODES})),
       status          ${T} NOT NULL CONSTRAINT exceptions_status_check CHECK (status IN (${EXCEPTION_STATUSES})),
       movement_id     ${T} REFERENCES ${s}.movements (id),
       expectation_id  ${T} REFERENCES ${s}.expectations (id),
       account         ${T},
       asset           ${T},
       decimals        SMALLINT,
       amount          ${MONEY},
       detail          TEXT NOT NULL,
       evidence        LONGTEXT NOT NULL,
       opened_at       ${TIME} NOT NULL,
       resolved_at     ${TIME},
       resolution_note TEXT,
       CONSTRAINT exceptions_subject_check CHECK (movement_id IS NOT NULL OR expectation_id IS NOT NULL OR account IS NOT NULL),
       CONSTRAINT exceptions_amount_check CHECK ((amount IS NULL) = (asset IS NULL) AND (asset IS NULL) = (decimals IS NULL))
     )${ENGINE}`,
    `CREATE INDEX exceptions_queue ON ${s}.exceptions (tenant_id, status, code)`,
    `CREATE INDEX exceptions_movement ON ${s}.exceptions (movement_id)`,

    `CREATE TABLE IF NOT EXISTS ${s}.cursors (
       tenant_id ${T} NOT NULL,
       network   ${T} NOT NULL,
       source    ${T} NOT NULL,
       account   ${T} NOT NULL,
       value     ${T},
       PRIMARY KEY (tenant_id, network, source, account)
     )${ENGINE}`,

    `CREATE TABLE IF NOT EXISTS ${s}.event_locks (
       lock_key ${T} NOT NULL PRIMARY KEY
     )${ENGINE}`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.journal_entries (
       id           ${T} PRIMARY KEY,
       seq          BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       tenant_id    ${T} NOT NULL,
       movement_id  ${T} REFERENCES ${s}.movements (id),
       posting_no   INT CONSTRAINT journal_entries_posting_check CHECK (posting_no >= 1),
       kind         ${T} NOT NULL CONSTRAINT journal_entries_kind_check CHECK (kind IN (${ENTRY_KINDS})),
       effective_at ${TIME} NOT NULL,
       posted_at    ${TIME} NOT NULL,
       description  TEXT NOT NULL,
       CONSTRAINT journal_entries_posting_unique UNIQUE (movement_id, posting_no),
       CONSTRAINT journal_entries_posting_pair_check CHECK ((movement_id IS NULL) = (posting_no IS NULL))
     )${ENGINE}`,
    `CREATE INDEX journal_entries_effective ON ${s}.journal_entries (tenant_id, effective_at)`,

    `CREATE TABLE IF NOT EXISTS ${s}.journal_lines (
       entry_id       ${T} NOT NULL REFERENCES ${s}.journal_entries (id),
       line_no        SMALLINT NOT NULL CONSTRAINT journal_lines_line_no_check CHECK (line_no >= 1),
       tenant_id      ${T} NOT NULL,
       account        ${T} NOT NULL,
       role           ${T} NOT NULL CONSTRAINT journal_lines_role_check CHECK (role IN (${LINE_ROLES})),
       side           ${T} NOT NULL CONSTRAINT journal_lines_side_check CHECK (side IN ('debit', 'credit')),
       asset          ${T} NOT NULL,
       decimals       SMALLINT NOT NULL CONSTRAINT journal_lines_decimals_check CHECK (decimals BETWEEN 0 AND 38),
       amount         ${MONEY} NOT NULL CONSTRAINT journal_lines_amount_check CHECK (amount > 0),
       expectation_id ${T} REFERENCES ${s}.expectations (id),
       exception_id   ${T} REFERENCES ${s}.exceptions (id),
       PRIMARY KEY (entry_id, line_no)
     )${ENGINE}`,
    `CREATE INDEX journal_lines_account ON ${s}.journal_lines (tenant_id, account, asset)`,
    ...appendOnly(s, 'journal_entries', 'the journal is append-only'),
    ...appendOnly(s, 'journal_lines', 'the journal is append-only'),
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.events (
       seq        BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       id         ${T} PRIMARY KEY,
       tenant_id  ${T} NOT NULL,
       type       ${T} NOT NULL CONSTRAINT events_type_check CHECK (type IN (${EVENT_TYPES})),
       subject_id ${T} NOT NULL,
       payload    LONGTEXT NOT NULL,
       created_at ${TIME} NOT NULL
     )${ENGINE}`,
    `CREATE INDEX events_tenant ON ${s}.events (tenant_id, seq)`,
    ...appendOnly(s, 'events', 'the event log is append-only'),
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.journal_period_actions (
       seq            BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       tenant_id      ${T} NOT NULL,
       action         ${T} NOT NULL CONSTRAINT journal_period_actions_action_check CHECK (action IN ('close', 'reopen')),
       closed_through ${TIME},
       note           TEXT,
       reason         TEXT,
       created_at     ${TIME} NOT NULL,
       CONSTRAINT journal_period_actions_shape_check CHECK (
         (action = 'close' AND closed_through IS NOT NULL AND reason IS NULL) OR
         (action = 'reopen' AND closed_through IS NULL AND note IS NULL AND reason IS NOT NULL)
       )
     )${ENGINE}`,
    `CREATE INDEX journal_period_actions_tenant ON ${s}.journal_period_actions (tenant_id, seq)`,
    ...appendOnly(s, 'journal_period_actions', 'journal period actions are append-only'),
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.expectation_reference_index (
       tenant_id      ${T} NOT NULL,
       normalized     ${T} NOT NULL,
       expectation_id ${T} NOT NULL REFERENCES ${s}.expectations (id),
       PRIMARY KEY (tenant_id, normalized, expectation_id)
     )${ENGINE}`,
    `CREATE INDEX expectation_reference_keys ON ${s}.expectation_reference_index (tenant_id, normalized)`,
  ],

  (s) => [
    `ALTER TABLE ${s}.exceptions DROP CHECK exceptions_code_check`,
    `ALTER TABLE ${s}.exceptions ADD CONSTRAINT exceptions_code_check CHECK (code IN (${EXCEPTION_CODES}))`,
    `ALTER TABLE ${s}.events DROP CHECK events_type_check`,
    `ALTER TABLE ${s}.events ADD CONSTRAINT events_type_check CHECK (type IN (${EVENT_TYPES}))`,
    `ALTER TABLE ${s}.exceptions ADD COLUMN expired_expectation ${T}
       GENERATED ALWAYS AS (CASE WHEN code = 'EXPECTATION_EXPIRED' THEN expectation_id END) STORED`,
    `CREATE UNIQUE INDEX exceptions_expiry_once ON ${s}.exceptions (tenant_id, expired_expectation)`,
    `CREATE TRIGGER expectations_muxed_id_insert_unique BEFORE INSERT ON ${s}.expectations
       FOR EACH ROW BEGIN
         IF NEW.muxed_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM ${s}.expectations e
            WHERE e.tenant_id = NEW.tenant_id AND e.account = NEW.account
              AND e.muxed_id = NEW.muxed_id AND e.id <> NEW.id
         ) THEN
           SIGNAL SQLSTATE '23000' SET MESSAGE_TEXT = 'expectation_muxed_id_unique: muxed id already used on account', MYSQL_ERRNO = 1062;
         END IF;
       END`,
    `CREATE TRIGGER expectations_muxed_id_update_unique BEFORE UPDATE ON ${s}.expectations
       FOR EACH ROW BEGIN
         IF NEW.muxed_id <=> OLD.muxed_id THEN
           SET NEW.muxed_id = OLD.muxed_id;
         ELSEIF NEW.muxed_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM ${s}.expectations e
            WHERE e.tenant_id = NEW.tenant_id AND e.account = NEW.account
              AND e.muxed_id = NEW.muxed_id AND e.id <> NEW.id
         ) THEN
           SIGNAL SQLSTATE '23000' SET MESSAGE_TEXT = 'expectation_muxed_id_unique: muxed id already used on account', MYSQL_ERRNO = 1062;
         END IF;
       END`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.exports (
       tenant_id        ${T} NOT NULL,
       destination      ${T} NOT NULL,
       last_seq         BIGINT NOT NULL DEFAULT 0,
       last_exported_at ${TIME} NOT NULL,
       control_totals   LONGTEXT NOT NULL,
        checksum         LONGTEXT NOT NULL,
       PRIMARY KEY (tenant_id, destination)
     )${ENGINE}`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.accrual_modes (
       tenant_id ${T} NOT NULL PRIMARY KEY,
       active    TINYINT(1) NOT NULL DEFAULT 0
     )${ENGINE}`,
  ],

  (s) => [
    `CREATE INDEX exceptions_expectation ON ${s}.exceptions (tenant_id, expectation_id)`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.event_prune_state (
       tenant_id      ${T} NOT NULL PRIMARY KEY,
       pruned_through BIGINT NOT NULL DEFAULT 0 CONSTRAINT event_prune_state_through_check CHECK (pruned_through >= 0)
     )${ENGINE}`,
    `DROP TRIGGER IF EXISTS ${s}.events_append_only_d`,
    `CREATE TRIGGER events_append_only_d BEFORE DELETE ON ${s}.events
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_event_prune, 'off') <> 'on' THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the event log is append-only';
         END IF;
       END`,
  ],

  (s) => [
    `ALTER TABLE ${s}.journal_entries DROP CHECK journal_entries_kind_check`,
    `ALTER TABLE ${s}.journal_entries ADD CONSTRAINT journal_entries_kind_check CHECK (kind IN (${MANUAL_ENTRY_KINDS}))`,
    `ALTER TABLE ${s}.journal_lines DROP CHECK journal_lines_role_check`,
    `ALTER TABLE ${s}.journal_lines ADD CONSTRAINT journal_lines_role_check CHECK (role IN (${LINE_ROLES}, 'other'))`,
    `CREATE TABLE IF NOT EXISTS ${s}.movement_valuations (
       tenant_id       ${T} NOT NULL,
       movement_id     ${T} NOT NULL REFERENCES ${s}.movements (id),
       reporting_asset ${T} NOT NULL,
       price_n         ${MONEY} NOT NULL,
       price_d         ${MONEY} NOT NULL,
       price_source    ${T} NOT NULL,
       price_timestamp ${TIME} NOT NULL,
       decimals        SMALLINT NOT NULL CONSTRAINT movement_valuations_decimals_check CHECK (decimals BETWEEN 0 AND 38),
       value           ${MONEY} NOT NULL,
       valued_at       ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, movement_id)
     )${ENGINE}`,
    `CREATE INDEX movement_valuations_reporting ON ${s}.movement_valuations (tenant_id, reporting_asset)`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.refund_links (
       seq               BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       id                ${T} PRIMARY KEY,
       tenant_id         ${T} NOT NULL,
       credit_movement_id ${T} NOT NULL REFERENCES ${s}.movements (id),
       refund_movement_id ${T} NOT NULL UNIQUE REFERENCES ${s}.movements (id),
       asset             ${T} NOT NULL,
       decimals          SMALLINT NOT NULL CONSTRAINT refund_links_decimals_check CHECK (decimals BETWEEN 0 AND 38),
       amount            ${MONEY} NOT NULL CONSTRAINT refund_links_amount_check CHECK (amount > 0),
       residual_amount   ${MONEY} NOT NULL,
       created_at        ${TIME} NOT NULL,
       CONSTRAINT refund_links_residual_check CHECK (residual_amount >= 0 AND residual_amount <= amount)
     )${ENGINE}`,
    `CREATE INDEX refund_credit ON ${s}.refund_links (tenant_id, credit_movement_id, seq)`,
    `CREATE INDEX movements_transaction ON ${s}.movements (tenant_id, account, tx_hash)`,
    `CREATE TRIGGER refund_links_append_only_u BEFORE UPDATE ON ${s}.refund_links
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only'`,
    `CREATE TRIGGER refund_links_append_only_d BEFORE DELETE ON ${s}.refund_links
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only'`,
    `ALTER TABLE ${s}.journal_lines DROP CHECK journal_lines_role_check`,
    `ALTER TABLE ${s}.journal_lines ADD CONSTRAINT journal_lines_role_check CHECK (role IN (${LINE_ROLES}, 'other', 'refund_clearing'))`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.webhook_delivery_attempts (
       seq         BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       id          ${T} PRIMARY KEY,
       tenant_id   ${T} NOT NULL,
       consumer    ${T} NOT NULL,
       event_id    ${T} NOT NULL,
       event_seq   BIGINT NOT NULL CONSTRAINT webhook_delivery_attempts_event_seq_check CHECK (event_seq >= 0),
       attempt_at  ${TIME} NOT NULL,
       http_status INT,
       error       TEXT,
       duration_ms INT NOT NULL CONSTRAINT webhook_delivery_attempts_duration_check CHECK (duration_ms >= 0),
       outcome     ${T} NOT NULL CONSTRAINT webhook_delivery_attempts_outcome_check CHECK (outcome IN ('success', 'failure')),
       CONSTRAINT webhook_delivery_attempts_status_check CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599)
     )${ENGINE}`,
    `CREATE INDEX webhook_attempts_consumer ON ${s}.webhook_delivery_attempts (tenant_id, consumer, seq DESC)`,
    `CREATE INDEX webhook_attempts_age ON ${s}.webhook_delivery_attempts (tenant_id, consumer, attempt_at)`,

    `CREATE TABLE IF NOT EXISTS ${s}.webhook_rewinds (
       seq       BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
       id        ${T} PRIMARY KEY,
       tenant_id ${T} NOT NULL,
       consumer  ${T} NOT NULL,
       from_seq  BIGINT NOT NULL CONSTRAINT webhook_rewinds_from_check CHECK (from_seq >= 0),
       to_seq    BIGINT NOT NULL CONSTRAINT webhook_rewinds_to_check CHECK (to_seq >= 0),
       actor     ${T} NOT NULL,
       at        ${TIME} NOT NULL,
       CONSTRAINT webhook_rewinds_direction_check CHECK (to_seq < from_seq)
     )${ENGINE}`,
    `CREATE INDEX webhook_rewinds_consumer ON ${s}.webhook_rewinds (tenant_id, consumer, seq DESC)`,
  ],

  (s) => [
    `ALTER TABLE ${s}.expectations ADD COLUMN fingerprint_suffix ${MONEY}
       CONSTRAINT expectations_fingerprint_positive CHECK (fingerprint_suffix > 0)`,
    `ALTER TABLE ${s}.expectations ADD COLUMN open_fingerprint ${MONEY}
       GENERATED ALWAYS AS (CASE WHEN status = 'open' THEN fingerprint_suffix END) STORED`,
    `CREATE UNIQUE INDEX expectations_fingerprint ON ${s}.expectations (tenant_id, account, asset, open_fingerprint)`,
  ],

  (s) => [
    `ALTER TABLE ${s}.journal_entries DROP CHECK journal_entries_kind_check`,
    `ALTER TABLE ${s}.journal_entries ADD CONSTRAINT journal_entries_kind_check CHECK (kind IN (${CURRENT_ENTRY_KINDS}))`,
    `ALTER TABLE ${s}.journal_lines DROP CHECK journal_lines_role_check`,
    `ALTER TABLE ${s}.journal_lines ADD CONSTRAINT journal_lines_role_check CHECK (role IN (${CURRENT_LINE_ROLES}))`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.account_openings (
       id          ${T} PRIMARY KEY,
       tenant_id   ${T} NOT NULL,
       network     ${T} NOT NULL,
       account     ${T} NOT NULL,
       ledger      BIGINT NOT NULL CONSTRAINT account_openings_ledger_check CHECK (ledger >= 1),
       occurred_at ${TIME} NOT NULL,
       balances_json LONGTEXT NOT NULL,
       note        TEXT,
       created_at  ${TIME} NOT NULL,
       UNIQUE (tenant_id, network, account)
     )${ENGINE}`,
    `CREATE INDEX account_openings_tenant ON ${s}.account_openings (tenant_id, network, account)`,
  ],

  (s) => [
    `ALTER TABLE ${s}.movements ADD COLUMN entity_id ${T}`,
    `CREATE INDEX movements_entity ON ${s}.movements (tenant_id, entity_id, seq)`,
    `ALTER TABLE ${s}.journal_lines ADD COLUMN entity_id ${T}`,
    `CREATE INDEX journal_lines_entity ON ${s}.journal_lines (tenant_id, entity_id, entry_id)`,

    `CREATE TABLE IF NOT EXISTS ${s}.entities (
       id         ${T} NOT NULL,
       tenant_id  ${T} NOT NULL,
       name       ${T} NOT NULL,
       created_at ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, id)
     )${ENGINE}`,

    `CREATE TABLE IF NOT EXISTS ${s}.account_entities (
       tenant_id  ${T} NOT NULL,
       network    ${T} NOT NULL,
       account    ${T} NOT NULL,
       entity_id  ${T} NOT NULL,
       created_at ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, network, account)
     )${ENGINE}`,
    `CREATE INDEX account_entities_entity ON ${s}.account_entities (tenant_id, entity_id)`,

    `CREATE TABLE IF NOT EXISTS ${s}.internal_transfer_links (
       id          ${T} PRIMARY KEY,
       tenant_id   ${T} NOT NULL,
       network     ${T} NOT NULL,
       tx_hash     ${T} NOT NULL,
       movement_a  ${T} NOT NULL REFERENCES ${s}.movements (id),
       movement_b  ${T} NOT NULL REFERENCES ${s}.movements (id),
       same_entity TINYINT(1) NOT NULL,
       created_at  ${TIME} NOT NULL,
       CONSTRAINT internal_transfer_movements_check CHECK (movement_a <> movement_b),
       -- The network and transaction are fixed by the movements. Adding them here
       -- would take the key past InnoDB's 3072-byte limit.
       UNIQUE (tenant_id, movement_a, movement_b),
       KEY internal_transfer_tx (tenant_id, network, tx_hash)
     )${ENGINE}`,
    `CREATE TRIGGER internal_transfer_unique_movement BEFORE INSERT ON ${s}.internal_transfer_links
       FOR EACH ROW BEGIN
         IF EXISTS (
           SELECT 1 FROM ${s}.internal_transfer_links l
            WHERE l.tenant_id = NEW.tenant_id
              AND (l.movement_a IN (NEW.movement_a, NEW.movement_b)
                OR l.movement_b IN (NEW.movement_a, NEW.movement_b))
         ) THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a movement is already part of another internal transfer';
         END IF;
       END`,
  ],

  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.api_keys (
       id           ${T} PRIMARY KEY,
       tenant_id    ${T} NOT NULL,
       label        TEXT NOT NULL,
       digest       CHAR(64) NOT NULL,
       scopes       LONGTEXT NOT NULL,
       created_at   ${TIME} NOT NULL,
       revoked_at   ${TIME},
       last_used_at ${TIME},
       CONSTRAINT api_keys_digest_unique UNIQUE (digest)
     )${ENGINE}`,
    `CREATE INDEX api_keys_tenant ON ${s}.api_keys (tenant_id, created_at)`,

    `CREATE TABLE IF NOT EXISTS ${s}.watched_accounts (
       tenant_id ${T} NOT NULL,
       account   ${T} NOT NULL,
       source    ${T} NOT NULL CONSTRAINT watched_accounts_source_check CHECK (source IN ('config', 'api')),
       added_at  ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, account)
     )${ENGINE}`,

    `CREATE TABLE IF NOT EXISTS ${s}.sync_state (
       tenant_id       ${T} NOT NULL,
       network         ${T} NOT NULL,
       source          ${T} NOT NULL,
       account         ${T} NOT NULL,
        \`cursor\`      ${T},
       last_attempt_at ${TIME} NOT NULL,
       last_success_at ${TIME},
       caught_up       TINYINT(1) NOT NULL,
       last_error      TEXT,
       last_error_at   ${TIME},
        PRIMARY KEY (tenant_id, network, source, account)
      )${ENGINE}`,
   ],

   (s) => [
     `ALTER TABLE ${s}.allocations ADD COLUMN decision LONGTEXT`,
     `CREATE TABLE IF NOT EXISTS ${s}.decisions (
        seq         BIGINT NOT NULL AUTO_INCREMENT UNIQUE KEY,
        tenant_id   ${T} NOT NULL,
        movement_id ${T} NOT NULL REFERENCES ${s}.movements (id),
        decided_at  ${TIME} NOT NULL,
        snapshot    LONGTEXT NOT NULL,
        CONSTRAINT decisions_unique UNIQUE (tenant_id, movement_id)
      )${ENGINE}`,
     `CREATE INDEX decisions_range ON ${s}.decisions (tenant_id, decided_at, seq)`,
     `CREATE TABLE IF NOT EXISTS ${s}.schedules (
        id                ${T} PRIMARY KEY,
        tenant_id         ${T} NOT NULL,
        reference_pattern ${T} NOT NULL,
        account           ${T} NOT NULL,
        direction         ${T} NOT NULL CONSTRAINT schedules_direction_check CHECK (direction IN (${DIRECTIONS})),
        asset             ${T} NOT NULL,
        decimals          SMALLINT NOT NULL CONSTRAINT schedules_decimals_check CHECK (decimals BETWEEN 0 AND 38),
        amount            ${MONEY} NOT NULL CONSTRAINT schedules_amount_check CHECK (amount > 0),
        memo_type         ${T} CONSTRAINT schedules_memo_type_check CHECK (memo_type IN (${MEMO_TYPES})),
        memo_value        ${T},
        memo_text         BLOB,
        payers            LONGTEXT NOT NULL,
        cadence           LONGTEXT NOT NULL,
        start_at          ${TIME} NOT NULL,
        end_at            ${TIME},
        ended_at          ${TIME},
        created_at        ${TIME} NOT NULL,
        updated_at        ${TIME} NOT NULL
      )${ENGINE}`,
     `CREATE INDEX schedules_tenant ON ${s}.schedules (tenant_id, ended_at, start_at)`,
   ],

  (s) => [
    `CREATE INDEX movements_tx_hash ON ${s}.movements (tenant_id, tx_hash)`,
    `CREATE INDEX movements_ledger ON ${s}.movements (tenant_id, ledger, seq)`,
    `CREATE INDEX movements_occurred ON ${s}.movements (tenant_id, occurred_at, seq)`,
    `CREATE INDEX movements_counterparty ON ${s}.movements (tenant_id, counterparty, seq)`,
    `CREATE INDEX movements_kind ON ${s}.movements (tenant_id, kind, seq)`,
  ],

  (s) => [
    `ALTER TABLE ${s}.events DROP CHECK events_type_check`,
    `ALTER TABLE ${s}.events ADD CONSTRAINT events_type_check CHECK (type IN (${EVENT_TYPES}))`,
  ],  // Numbered export batches. Each mark from `exports` becomes batch 0.
  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.export_batches (
       tenant_id   ${T} NOT NULL,
       destination ${T} NOT NULL,
       number      INT NOT NULL,
       format      ${T} NOT NULL,
       first_seq   BIGINT NOT NULL,
       last_seq    BIGINT NOT NULL,
       entity_id   ${T},
       line_count  INT NOT NULL,
       totals      LONGTEXT NOT NULL,
       checksum    ${T} NOT NULL,
       created_at  ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, destination, number)
     )${ENGINE}`,
    `INSERT IGNORE INTO ${s}.export_batches (tenant_id, destination, number, format, first_seq, last_seq, entity_id, line_count, totals, checksum, created_at)
       SELECT tenant_id, destination, 0, '', 1, last_seq, NULL, 0, '{}', '', last_exported_at FROM ${s}.exports`,
  ],
  // Store SHA-256 checksums on applied migrations. migrate() adds the column before it runs any
  // migration (it needs it to verify them), so this only settles its type: MySQL 8.0 has no
  // ADD COLUMN IF NOT EXISTS, and a plain ADD COLUMN would fail on every database.
  (s) => [
    `ALTER TABLE ${s}.migrations MODIFY COLUMN checksum VARCHAR(64)`,
  ],
  // Tenant removal audit log and tenant-scoped delete guards on append-only tables.
  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.tenant_removals (
       id                ${T} PRIMARY KEY,
       removed_tenant_id ${T} NOT NULL,
       removed_at        ${TIME} NOT NULL,
       actor             TEXT NOT NULL,
       reason            TEXT NOT NULL,
       row_counts        LONGTEXT NOT NULL
     )${ENGINE}`,
    `CREATE INDEX tenant_removals_tenant ON ${s}.tenant_removals (removed_tenant_id, removed_at)`,
    `DROP TRIGGER IF EXISTS ${s}.journal_entries_append_only_d`,
    `CREATE TRIGGER journal_entries_append_only_d BEFORE DELETE ON ${s}.journal_entries
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only';
         END IF;
       END`,
    `DROP TRIGGER IF EXISTS ${s}.journal_lines_append_only_d`,
    `CREATE TRIGGER journal_lines_append_only_d BEFORE DELETE ON ${s}.journal_lines
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only';
         END IF;
       END`,
    `DROP TRIGGER IF EXISTS ${s}.journal_period_actions_append_only_d`,
    `CREATE TRIGGER journal_period_actions_append_only_d BEFORE DELETE ON ${s}.journal_period_actions
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'journal period actions are append-only';
         END IF;
       END`,
    `DROP TRIGGER IF EXISTS ${s}.refund_links_append_only_d`,
    `CREATE TRIGGER refund_links_append_only_d BEFORE DELETE ON ${s}.refund_links
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only';
         END IF;
       END`,
    `DROP TRIGGER IF EXISTS ${s}.events_append_only_d`,
    `CREATE TRIGGER events_append_only_d BEFORE DELETE ON ${s}.events
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_event_prune, 'off') <> 'on'
            AND (COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id) THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the event log is append-only';
         END IF;
       END`,
  ],
  // Tenant-scoped keyset pages must not scan other tenants' sequence rows.
  (s) => [
    `CREATE INDEX movements_tenant_seq ON ${s}.movements (tenant_id, seq)`,
    `CREATE INDEX expectations_tenant_seq ON ${s}.expectations (tenant_id, seq)`,
    `CREATE INDEX exceptions_tenant_seq ON ${s}.exceptions (tenant_id, seq)`,
    `CREATE INDEX journal_entries_tenant_seq ON ${s}.journal_entries (tenant_id, seq)`,
  ],
  (s) => [
    `UPDATE ${s}.exceptions x JOIN ${s}.expectations e ON e.tenant_id = x.tenant_id AND e.id = x.expectation_id
     SET x.evidence = JSON_SET(x.evidence, '$.expiresAt',
       CONCAT(LEFT(DATE_FORMAT(e.expires_at, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z'))
     WHERE x.code = 'EXPECTATION_EXPIRED'`,
    `ALTER TABLE ${s}.exceptions MODIFY COLUMN expired_expectation ${T}
       GENERATED ALWAYS AS (CASE WHEN code = 'EXPECTATION_EXPIRED' AND status = 'open' THEN expectation_id END) STORED`,
    `CREATE INDEX expectations_expiry ON ${s}.expectations (tenant_id, status, expires_at)`,
  ],
  (s) => [
    `ALTER TABLE ${s}.expectations ADD COLUMN schedule_id TEXT`,
    `ALTER TABLE ${s}.expectations ADD COLUMN schedule_period TEXT`,
    `ALTER TABLE ${s}.schedules ADD COLUMN due_after_days INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE ${s}.schedules ADD COLUMN expires_after_days INTEGER`,
    `ALTER TABLE ${s}.schedules ADD COLUMN generated_through DATETIME(6)`,
    `UPDATE ${s}.expectations SET schedule_id = JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.scheduleId')), schedule_period = JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.schedulePeriod'))`,
  ],
  (s) => [
    `ALTER TABLE ${s}.allocations ADD COLUMN reversed_at ${TIME}, ADD COLUMN reversal_reason TEXT,
       ADD COLUMN live_expectation ${T} GENERATED ALWAYS AS (CASE WHEN reversed_at IS NULL THEN expectation_id END) STORED,
       DROP INDEX allocations_unique, ADD UNIQUE INDEX allocations_unique (movement_id, live_expectation)`,
    `ALTER TABLE ${s}.events DROP CHECK events_type_check`,
    `ALTER TABLE ${s}.events ADD CONSTRAINT events_type_check CHECK (type IN (${EVENT_TYPES}))`,
  ],
  // Query indexes for movements (asset, seq) and expectations (due_at), plus append-only api_writes audit table.
  (s) => [
    `CREATE INDEX movements_tenant_asset_seq ON ${s}.movements (tenant_id, asset, seq)`,
    `CREATE INDEX expectations_tenant_due_at ON ${s}.expectations (tenant_id, due_at)`,
    `CREATE TABLE ${s}.api_writes (
       seq          BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       request_id   VARCHAR(128) NOT NULL,
       phase        VARCHAR(16) NOT NULL CONSTRAINT api_writes_phase_check CHECK (phase IN ('started', 'finished')),
       tenant_id    VARCHAR(128) NOT NULL,
       occurred_at  DATETIME(6) NOT NULL,
       key_id       VARCHAR(128) NOT NULL,
       key_label    VARCHAR(255),
       method       VARCHAR(16) NOT NULL CONSTRAINT api_writes_method_check CHECK (method IN ('POST', 'DELETE')),
       operation_id VARCHAR(128) NOT NULL,
       subject_id   VARCHAR(255),
       body_sha256  VARCHAR(64),
       status_code  INTEGER,
       problem_code VARCHAR(128)
     ) ENGINE=InnoDB`,
    `CREATE INDEX api_writes_tenant_seq ON ${s}.api_writes (tenant_id, seq)`,
    `CREATE INDEX api_writes_tenant_request ON ${s}.api_writes (tenant_id, request_id)`,
    `CREATE INDEX api_writes_tenant_key ON ${s}.api_writes (tenant_id, key_id, seq)`,
    `CREATE INDEX api_writes_tenant_subject ON ${s}.api_writes (tenant_id, subject_id, seq)`,
    `CREATE INDEX api_writes_tenant_operation ON ${s}.api_writes (tenant_id, operation_id, seq)`,
    `CREATE TRIGGER api_writes_append_only_u BEFORE UPDATE ON ${s}.api_writes
       FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'api_writes is append-only'; END`,
    `CREATE TRIGGER api_writes_append_only_d BEFORE DELETE ON ${s}.api_writes
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'api_writes is append-only';
         END IF;
       END`,
  ],
  // A period close records the blockers it accepted and why (issue #220).
  (s) => [
    `ALTER TABLE ${s}.journal_period_actions ADD COLUMN accepted_open TEXT NULL, ADD COLUMN blocker_counts LONGTEXT NULL`,
  ],
  (s) => [
    `CREATE TABLE ${s}.source_records (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, tenant_id ${T} NOT NULL, network ${T} NOT NULL,
      kind ${T} NOT NULL CHECK (kind IN ('effect','operation','transaction')), horizon_id ${T} NOT NULL,
      digest CHAR(64) NOT NULL, record_key CHAR(64) NOT NULL, json JSON NOT NULL, first_seen_at ${TIME} NOT NULL,
      UNIQUE KEY source_records_identity (record_key)
    )${ENGINE}`,
    `CREATE TABLE ${s}.movement_source_records (
      tenant_id ${T} NOT NULL, movement_id ${T} NOT NULL, source_record_id BIGINT NOT NULL,
      PRIMARY KEY (movement_id,source_record_id), KEY movement_source_records_tenant (tenant_id,movement_id),
      CONSTRAINT movement_source_records_movement_fk FOREIGN KEY (movement_id) REFERENCES ${s}.movements(id),
      CONSTRAINT movement_source_records_record_fk FOREIGN KEY (source_record_id) REFERENCES ${s}.source_records(id)
    )${ENGINE}`,
  ],
  (s) => [
    `CREATE TABLE ${s}.networks (
      label ${T} NOT NULL PRIMARY KEY, passphrase TEXT NOT NULL, pinned_at ${TIME} NOT NULL
    )${ENGINE}`,
  ],
  // API keys: an expiry, a rate limit and the key that replaced them (issue #255).
  // Existing keys get NULL in each: they never expire and use the server's default rate.
  (s) => [
    `ALTER TABLE ${s}.api_keys ADD COLUMN expires_at ${TIME} NULL,
       ADD COLUMN rate_per_minute INT NULL,
       ADD COLUMN replaced_by ${T} NULL,
       ADD CONSTRAINT api_keys_rate_positive CHECK (rate_per_minute IS NULL OR rate_per_minute > 0)`,
  ],
  // Find a payment by its memo, of any type (issue #258). A text memo is at most 28 bytes.
  (s) => [
    `CREATE INDEX movements_memo_value ON ${s}.movements (tenant_id, memo_value)`,
    `CREATE INDEX movements_memo_text ON ${s}.movements (tenant_id, memo_text(28))`,
  ],
  (s) => [
    `ALTER TABLE ${s}.journal_entries
       ADD COLUMN expectation_id ${T} REFERENCES ${s}.expectations (id) AFTER movement_id,
       DROP CHECK journal_entries_posting_pair_check,
       ADD CONSTRAINT journal_entries_posting_pair_check CHECK (
         (movement_id IS NOT NULL AND expectation_id IS NULL AND posting_no IS NOT NULL) OR
         (movement_id IS NULL AND expectation_id IS NOT NULL AND posting_no IS NOT NULL) OR
         (movement_id IS NULL AND expectation_id IS NULL AND posting_no IS NULL)
       ),
       DROP CHECK journal_entries_kind_check,
       ADD CONSTRAINT journal_entries_kind_check CHECK (kind IN (${ACCRUAL_ENTRY_KINDS})),
       ADD CONSTRAINT journal_entries_expectation_posting_unique UNIQUE (tenant_id, expectation_id, posting_no)`,
    `DROP TRIGGER ${s}.journal_entries_append_only_u`,
    `DROP TRIGGER ${s}.journal_entries_append_only_d`,
    `CREATE TEMPORARY TABLE legacy_accrual_entries AS
       SELECT grouped.id, grouped.expectation_id,
            ROW_NUMBER() OVER (PARTITION BY grouped.tenant_id, grouped.expectation_id ORDER BY grouped.seq) AS posting_no
        FROM (
          SELECT e.id, e.tenant_id, e.seq, MIN(l.expectation_id) AS expectation_id
           FROM ${s}.journal_entries e
           JOIN ${s}.journal_lines l ON l.entry_id = e.id
          WHERE e.kind = 'manual'
            AND e.description LIKE 'Accrual for expectation %'
            AND l.expectation_id IS NOT NULL
          GROUP BY e.id, e.tenant_id, e.seq
        ) grouped`,
    `UPDATE ${s}.journal_entries e
       JOIN legacy_accrual_entries legacy ON legacy.id = e.id
        SET e.expectation_id = legacy.expectation_id, e.posting_no = legacy.posting_no, e.kind = 'accrual'`,
    `DROP TEMPORARY TABLE legacy_accrual_entries`,
    `CREATE TRIGGER journal_entries_append_only_u BEFORE UPDATE ON ${s}.journal_entries
       FOR EACH ROW BEGIN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only';
       END`,
    // Keep main's tenant removal check: removeTenant may delete this tenant's entries.
    `CREATE TRIGGER journal_entries_append_only_d BEFORE DELETE ON ${s}.journal_entries
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal is append-only';
         END IF;
       END`,
    `CREATE INDEX journal_entries_expectation ON ${s}.journal_entries (tenant_id, expectation_id, seq)`,
  ],
  // Reversal links and frozen dimension snapshots (issues #216, #217).
  (s) => [
    `ALTER TABLE ${s}.journal_entries ADD COLUMN reverses_entry_id ${T} NULL REFERENCES ${s}.journal_entries (id)`,
    `ALTER TABLE ${s}.journal_entries ADD CONSTRAINT journal_entries_reversal UNIQUE (tenant_id, reverses_entry_id)`,
    `ALTER TABLE ${s}.journal_lines ADD COLUMN dimensions JSON NULL`,
  ],
  // Webhook retry state, parked events and idempotency keys (issues #246, #249).
  (s) => [
    `CREATE TABLE IF NOT EXISTS ${s}.webhook_retry_states (
       tenant_id            ${T} NOT NULL,
       consumer             ${T} NOT NULL,
       consecutive_failures INT NOT NULL CONSTRAINT webhook_retry_states_failures_check CHECK (consecutive_failures >= 0),
       next_attempt_at      ${TIME} NOT NULL,
       last_failure_reason  TEXT,
       PRIMARY KEY (tenant_id, consumer)
     )${ENGINE}`,
    `CREATE TABLE IF NOT EXISTS ${s}.webhook_parked_events (
       id            ${T} PRIMARY KEY,
       tenant_id     ${T} NOT NULL,
       consumer      ${T} NOT NULL,
       event_seq     BIGINT NOT NULL CONSTRAINT webhook_parked_events_seq_check CHECK (event_seq >= 0),
       parked_at     ${TIME} NOT NULL,
       parked_reason TEXT NOT NULL,
       refusal_count INT NOT NULL CONSTRAINT webhook_parked_events_count_check CHECK (refusal_count >= 1)
     )${ENGINE}`,
    `CREATE INDEX webhook_parked_events_consumer ON ${s}.webhook_parked_events (tenant_id, consumer, event_seq)`,
    `CREATE TABLE IF NOT EXISTS ${s}.idempotency_keys (
       id            ${T} NOT NULL,
       tenant_id     ${T} NOT NULL,
       fingerprint   ${T} NOT NULL,
       status_code   INT NOT NULL CONSTRAINT idempotency_keys_status_check CHECK (status_code BETWEEN 100 AND 599),
       response_body LONGTEXT NOT NULL,
       created_at    ${TIME} NOT NULL,
       expires_at    ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, fingerprint)
     )${ENGINE}`,
    `CREATE INDEX idempotency_keys_expiry ON ${s}.idempotency_keys (expires_at)`,
  ],
  (s) => [
    `ALTER TABLE ${s}.allocations
       ADD CONSTRAINT allocations_movement_fk FOREIGN KEY (movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT,
       ADD CONSTRAINT allocations_expectation_fk FOREIGN KEY (expectation_id) REFERENCES ${s}.expectations(id) ON DELETE RESTRICT`,
    `ALTER TABLE ${s}.decisions
       ADD CONSTRAINT decisions_movement_fk FOREIGN KEY (movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT`,
    `ALTER TABLE ${s}.exceptions
       ADD CONSTRAINT exceptions_movement_fk FOREIGN KEY (movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT,
       ADD CONSTRAINT exceptions_expectation_fk FOREIGN KEY (expectation_id) REFERENCES ${s}.expectations(id) ON DELETE RESTRICT`,
    `ALTER TABLE ${s}.journal_entries
       ADD CONSTRAINT journal_entries_movement_fk FOREIGN KEY (movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT`,
    `ALTER TABLE ${s}.journal_lines
       ADD CONSTRAINT journal_lines_entry_fk FOREIGN KEY (entry_id) REFERENCES ${s}.journal_entries(id) ON DELETE RESTRICT,
       ADD CONSTRAINT journal_lines_expectation_fk FOREIGN KEY (expectation_id) REFERENCES ${s}.expectations(id) ON DELETE RESTRICT,
       ADD CONSTRAINT journal_lines_exception_fk FOREIGN KEY (exception_id) REFERENCES ${s}.exceptions(id) ON DELETE RESTRICT`,
    `ALTER TABLE ${s}.refund_links
       ADD CONSTRAINT refund_links_credit_fk FOREIGN KEY (credit_movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT,
       ADD CONSTRAINT refund_links_refund_fk FOREIGN KEY (refund_movement_id) REFERENCES ${s}.movements(id) ON DELETE RESTRICT`,
  ],
  (s) => [
    `CREATE INDEX allocations_tenant_seq ON ${s}.allocations (tenant_id, seq)`,
    `CREATE INDEX decisions_tenant_seq ON ${s}.decisions (tenant_id, seq)`,
    `CREATE INDEX refund_links_tenant_seq ON ${s}.refund_links (tenant_id, seq)`,
  ],

  (s) => [
    `DROP INDEX expectations_fingerprint ON ${s}.expectations`,
    `ALTER TABLE ${s}.expectations DROP COLUMN open_fingerprint`,
    `ALTER TABLE ${s}.expectations ADD COLUMN open_fingerprint ${MONEY}
       GENERATED ALWAYS AS (CASE WHEN status IN ('open', 'partially_paid') THEN fingerprint_suffix END) STORED`,
    `CREATE UNIQUE INDEX expectations_fingerprint ON ${s}.expectations (tenant_id, account, asset, open_fingerprint)`,
  ],
  // The rule that chose a line's account, and every version of a tenant's chart (issues #212, #213).
  (s) => [
    `ALTER TABLE ${s}.journal_lines ADD COLUMN rule TEXT NULL`,
    `CREATE TABLE IF NOT EXISTS ${s}.tenant_charts (
       tenant_id  ${T} NOT NULL,
       version    INT NOT NULL,
       chart      JSON NOT NULL,
       note       TEXT NULL,
       created_at ${TIME} NOT NULL,
       PRIMARY KEY (tenant_id, version),
       CONSTRAINT tenant_charts_version_check CHECK (version >= 1)
     )${ENGINE}`,
    `CREATE TRIGGER tenant_charts_append_only_u BEFORE UPDATE ON ${s}.tenant_charts
       FOR EACH ROW BEGIN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tenant charts are append-only';
       END`,
    `CREATE TRIGGER tenant_charts_append_only_d BEFORE DELETE ON ${s}.tenant_charts
       FOR EACH ROW BEGIN
         IF COALESCE(@nostro_tenant_removal, '') = '' OR @nostro_tenant_removal <> OLD.tenant_id THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'tenant charts are append-only';
         END IF;
       END`,
   ],
   // Counter-asset and origin fields recorded by newer Horizon normalizers.
   (s) => [
     `ALTER TABLE ${s}.movements
        ADD COLUMN counter_asset ${T},
        ADD COLUMN counter_decimals SMALLINT,
        ADD COLUMN counter_amount ${MONEY},
        ADD COLUMN origin_balance_id ${T},
        ADD COLUMN origin_creator ${T},
        ADD COLUMN origin_memo_type ${T},
        ADD COLUMN origin_memo_value ${T},
        ADD COLUMN origin_memo_text BLOB,
        ADD COLUMN origin_tx_hash ${T},
        ADD COLUMN origin_ledger BIGINT`,
   ],
 ]

export const SCHEMA_LISTS = {

  movementKinds: CORE_MOVEMENT_KINDS,
  dispositions: CORE_DISPOSITIONS,
  expectationStatuses: CORE_EXPECTATION_STATUSES,
  exceptionCodes: CORE_EXCEPTION_CODES,
  lineRoles: CORE_LINE_ROLES,
  journalEntryKinds: CORE_JOURNAL_ENTRY_KINDS,
  eventTypes: CORE_EVENT_TYPES,
} as const

const CANONICAL_DB = '`__nostro_schema__`'

export const MIGRATION_CHECKSUMS: readonly string[] = MIGRATIONS.map((m) =>
  migrationChecksum(m(CANONICAL_DB).join('\n;\n')),
)

/** Known checksums from published 0.1.0 releases for historical migrations. */
export const KNOWN_010_CHECKSUMS: Readonly<Record<number, readonly string[]>> = {}

export function isAcceptedMigrationChecksum(version: number, checksum: string): boolean {
  if (MIGRATION_CHECKSUMS[version - 1] === checksum) return true
  return KNOWN_010_CHECKSUMS[version]?.includes(checksum) ?? false
}
