# Database migrations

## Conventions

Migrations are forward-only and expand-compatible. A deployment rollback runs
the previous application image against the newer additive schema; it does not
run destructive down migrations. Never edit or remove an applied migration.
Add a new numbered file for every subsequent schema change.

SQL filenames must match `NNN_lowercase_name.sql`, with exactly three digits
and only lowercase letters, digits and underscores after the first underscore.
Discovery rejects every `.sql` file (case-insensitive extension) that violates
this rule, rather than silently skipping it.

Migrations must use unqualified object names and inherit the caller's schema.
A conservative text guard rejects the standalone tokens `public` and
`search_path`, case-insensitively, even in comments, quoted identifiers and
string literals. One form is exempt: `LANGUAGE plpgsql SET search_path =
pg_catalog, pg_temp AS` in a function definition, which pins that function's
own name lookup to the system catalog and leaves the schema the migration runs
in alone. Do not change the schema through dynamic SQL or session
settings; the text guard is a project convention check, not a SQL parser or a
sandbox for arbitrary SQL.

`demos_jobs_tasks` and `demos_jobs_idempotency` deliberately retain the
upstream extension's published column/primary-key shapes; they are
third-party-owned integration tables rather than application schema.

## Running and testing

Set `DATABASE_URL` in the shell or the project's `.env` and run `npm run migrate` before starting or replacing workers. Shell variables take precedence. The runner serializes migrators with a bounded
PostgreSQL advisory lock, applies each file transactionally, and records its
SHA-256 checksum in `schema_migration` (keyed by `schema_migration_id`).

Run `npm run test:integration` with Docker available to start a disposable PostgreSQL container, apply the migrations and check deletion/restore behavior, concurrent board deletion, and durable task execution. The command binds a random loopback port and removes its container on success or failure. CI runs it for every push and pull request.

To use an existing disposable database instead, set `NOTE_UNDO_TEST_DATABASE_URL` and run `node --test test/integration/note-undo.postgres.test.js`. The test creates and removes its own random schema and selects it through the connection's `search_path`; it does not test the deployed database's `public` schema. It applies every accepted SQL migration in the same sorted order as the deployment runner. New migrations affect the tested schema only when they follow the unqualified-name convention above. Both paths share the filename and schema-token guards, and the unit suite checks the checked-in migrations against them.

### Jobs schema validation

Workers validate the jobs schema before the task runner starts
and again every 30 seconds. The validator compares columns (type, nullability and
default), primary keys, indexes, check constraints, table privileges, the
receipts table and the extension's migration ledger, and it tolerates extra
columns that are nullable without a default and extra non-unique indexes. A
difference in either direction, a table behind the installed extension or one
ahead of it after a rollback, stops only the task runner. `/demos/jobs`
answers unavailable and names the table, `/healthz` keeps answering 200 and
reports the difference as `checks.jobs`, and the log names the table and what
differs. While the runner is stopped, Forget me still erases a visitor's jobs,
receipts and job-idempotency rows directly through PostgreSQL and fails closed
only if PostgreSQL cannot service the erasure or ambiguous legacy rows remain.
A comparison that cannot run (no connection, a timeout) changes
nothing. `scripts/deploy.sh` runs the same comparison with the new image
(`node scripts/check-jobs-schema.mjs`, read-only) after migrating and before
replacing any replica, and stops the deploy on a difference. An extension
upgrade that needs a schema change therefore needs its migration in the same
release.

## Migration reference

### 001_application_schema.sql

Creates the board and note tables and indexes. Repairs invalid legacy values before applying constraints that mirror the RPC validation rules.

### 002_demo_jobs.sql

Creates `demos_jobs_tasks` and `demos_jobs_idempotency` with indexes for recovery, cleanup and expiry. The worker starts with automatic migrations disabled.

### 003_demo_jobs_erasure_columns.sql

Adds nullable user IDs to both jobs tables and a tenant ID to the idempotency table. The new indexes support deleting records by owner.

### 004_note_deletion_undo.sql

The note deletion and its visitor-owned snapshot commit in one statement. Restoring consumes the receipt and inserts the note in one statement. An existing note wins over the snapshot. Expired receipts are removed once a minute.

### 005_demo_jobs_trace_context.sql

Adds the nullable W3C trace context columns
used by durable tasks. Existing rows remain valid without tracing. Task writes
run with automatic DDL disabled.

### 006_demo_jobs_identity_receipts.sql

Brings both tables to the extension's
receipt schema with task status and attempt checks, the tenant identity stamp and
its per-tenant dispatch index, the `demos_jobs_tasks_receipts` enqueue receipt
table and idempotency owner tokens. Workers of the earlier release can keep
serving while it is applied and after a rollback. The integration suite
checks the migrated tables with the extension's schema validator.

### 007_demo_jobs_anonymous_identity.sql

Qualifies legacy simulate-work rows whose
only input was the fixed duration/mode form and which carry no caller key,
request ID, trace context, stored result or error. It applies the same rule to old workers writing
during rotation. Jobs carrying an unknown identity, input or correlation key
remain unqualified. The runner reports incomplete erasure while an ambiguous
row remains. The previous browser supplied a UUID just as an API caller could,
so historical browser rows can require this recovery too. Complete the worker
rotation, let outstanding legacy jobs reach a terminal state, then retry after
their ten-minute retention and the next five-minute cleanup sweep. Newer
workers erase eligible owned data even when a legacy row requires retry. The
receipt ledger has its own expiration. New jobs and receipts
carry the trusted tenant and visitor identity and are erased together.

### 008_board_note_capacity.sql

Adds the nullable `capacity_owner` columns, `board_capacity_limit` and `board_capacity_usage` tables, accounting triggers, and compaction helpers. Applying it takes `ACCESS EXCLUSIVE` on `board` and `note` (and `SHARE ROW EXCLUSIVE` on `note_deletion`) through the usage backfill and six index builds. Pre-migration rows and writes from earlier rolling-deploy or rollback images carry `capacity_owner IS NULL` and accumulate under `visitor:legacy`, which is exempt from the per-visitor cap (and excluded from the per-visitor max-utilization gauge) so rollback to earlier images remains usable while per-board (384 notes, 512 KiB) and fleet (256 boards, 8,192 notes, 8 MiB) caps still bound writes. Before deploying `008_board_note_capacity.sql`, check current `board`, `note`, and `note_deletion` row and byte totals against those fleet and per-board limits: existing over-budget collections keep their contents, and increases in an over-budget dimension are refused until rows age out or are compacted.

The database enforces board and fleet limits after a rollback. A pre-008
worker does not run the protected board compactor. Old notes on
`stress-me-out` can therefore keep the board full until someone removes
them or compaction resumes after an upgrade. Workers that do not recognize
a storage limit can return a generic write error instead of `FULL`.

### 009_job_receipt_admission.sql

Adds a ledger for job submission allowances.
A task insert with a permit checks its expiry and charges the allowance in
the same statement that inserts a receipt. Existing workers can keep writing
during migration and their live receipts count toward the fleet allowance.
Earlier workers do not enforce the job network allowance. Drain them before
relying on the new allowance or 10-minute receipt retention. A rollback to a
worker with the old cleanup can delete a live receipt. A retry with that key
can then enqueue a second job.

### 010_board_source_capacity.sql

Adds nullable network stamps to boards and notes.
Apply it before replacing workers. Previously stored rows and inserts from older
workers omit the stamp and continue to count against the existing storage limits.
Delete and restore preserve the stamp through the undo receipt. Forget me detaches
the identity stamp while the network allowance stays charged until the stored row
or undo receipt is removed.

### 011_board_source_share.sql

Caps the network share at 16 boards, 512 notes, and
512 KiB. Existing rows and undo receipts keep their charges. A network above its
new share can retain its content, decrease its usage, and restore an undo receipt
without growing its charge. An older worker can surface a generic write error when
an edit would increase an over-budget charge on a stamped record.

### 012_demo_jobs_pending_capacity.sql

Brings `demos_jobs_tasks` to the extension's
task schema version 8. This adds the nullable `pending_input_bytes` column, the
`demos_jobs_tasks_pending` table that statement triggers keep at the number and
input bytes of pending tasks per tenant and visitor, an index on the age of pending
tasks, claim debits settled by a deferred trigger, and the
`demos_jobs_tasks_sampler` lease table. It counts the tasks already pending when it
runs. The statements find the table's schema in the
catalog and pin the trigger functions to `pg_catalog`. Applying it takes
`SHARE ROW EXCLUSIVE` on `demos_jobs_tasks`. Workers of the previous release accept
the migrated tables and keep running jobs, and the triggers count their rows too.

### 013_protected_board_share.sql

Each network address on `stress-me-out` may retain up to 96 notes and 128 KiB.
This additional share leaves room on the example board for other addresses.
The migration holds `SHARE ROW EXCLUSIVE` on `board`, `note` and
`note_deletion` while it updates the accounting function and counts stamped
notes, including archived notes and undo receipts. Existing rows above the
share keep their contents. Increases in a full dimension must wait for usage
to fall. A delete followed by an undo preserves the charge.

Apply before rotating workers. Pre-010 workers can insert unstamped rows
outside the network share. Workers predating 013 can show a generic write
error when the new share is full. Board slugs are fixed at creation. Directly
changing the example slug in SQL would invalidate the per-address counters.
