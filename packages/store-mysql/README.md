# @nostro-labs/store-mysql

MySQL store for [nostro](https://github.com/nostro-labs/nostro). Passes the same Store
conformance suite as nostro's in-memory store. Requires MySQL 8.0.16 or newer; MariaDB is
not supported (CHECK constraints and trigger semantics differ).

```sh
npm install @nostro-labs/nostro @nostro-labs/store-mysql
```

```ts
import { MysqlStore } from '@nostro-labs/store-mysql'

const store = new MysqlStore({
  connectionString: process.env.MYSQL_URL,
  database: 'nostro',
})
await store.migrate() // creates the database and applies pending migrations; safe to run concurrently
```

- Amounts are `DECIMAL(40,0)` raw units plus decimals, never floats.
- Uniqueness, positive amounts and closed value sets are enforced by the database as well as in code.
- Concurrent workers are safe: rows a write depends on are locked with `SELECT ... FOR UPDATE` inside
  a `READ COMMITTED` transaction. Per-tenant locks are rows in `event_locks`, held until commit.
- Event writers serialize per tenant. A deadlock (`errno 1213`) rolls the transaction back and retries
  it up to three times, so the callback may run more than once; keep side effects outside it.
- Text memos are stored as BLOBs, because a Stellar text memo can contain NUL and a MySQL `TEXT`
  column must not be relied on to preserve it through every client and collation.
- JSON payloads are stored as `LONGTEXT` with binary collation and parsed in the application.
- **Schema integrity:** Every applied migration is stored with its SHA-256 checksum in `migrations`.
  `migrate()` and the first `transaction()` refuse a newer database with `SchemaVersionError`, and
  `migrate()` refuses an edited migration with `SchemaChecksumError`. `store.checkSchema()` (and
  `nostro migrate --check`) compares tables, columns, indexes, constraints and triggers against a
  fresh migration without modifying anything.

- **Batched writes:** `insertMovements()`, `insertExpectations()`, and `emitAll()` run with a fixed
  number of statements per batch, splitting at 1,000 rows or 2 MiB per statement (well below
  `max_allowed_packet`). Entity assignments and existence checks are resolved in single bulk queries.

Pass `pool` instead of `connectionString` to share a pool you manage; the store will not end it.

## Privileges and settings

The database user needs the following on the nostro database:

```sql
CREATE USER 'nostro_user'@'%' IDENTIFIED BY 'strong_password';
GRANT ALL PRIVILEGES ON `nostro`.* TO 'nostro_user'@'%';
-- Required for trigger creation when the binary log is enabled (MySQL default):
GRANT TRIGGER ON `nostro`.* TO 'nostro_user'@'%';
FLUSH PRIVILEGES;
```

If the binary log is enabled (the default on most MySQL 8.0 setups), you also need one of:

- **Option A** — give the user `SUPER`:
  ```sql
  GRANT SUPER ON *.* TO 'nostro_user'@'%';
  ```
- **Option B** — set the global variable (no `SUPER` required):
  ```sql
  SET GLOBAL log_bin_trust_function_creators = 1;
  ```

`migrate()` probes trigger creation before making any changes. If the privilege is missing it stops
with a message that names the setting and the grant, and the database is left untouched.

**Resumable migrations.** Each migration version is recorded _after_ its statements finish. DDL
helpers check `information_schema` before executing, so a deployment stopped mid-migration can be
re-run and will only apply the remaining statements. A database left stuck by an earlier release
will finish correctly with the new code.

**Status:** 0.1.0, early: API may change before 1.0.
