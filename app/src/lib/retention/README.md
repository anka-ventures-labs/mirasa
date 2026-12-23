# Retention sweep

Deletes or redacts personal data on the schedule promised on `/privacy`. Design:
`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md` §6.1, §6.2, §6.6. Schema: `database/migrations/021_retention.sql`.

| Class | What goes | When |
|---|---|---|
| R1 | raw intake media of a published job | 90 days after publication |
| R2 | raw intake media and the frozen bundle of a rejected or cancelled job | 14 days after closing |
| R3 | drafts never submitted: media, contents, intake chat | 30 days after the last edit, upload or chat |
| R4 | leads and their notices | `leads.retain_until` (12 months) |
| R5 | questions, askers and their notices | 12 months |
| R6 | Mira chat text (rows stay for accounting) | 12 months |
| R7 | owner reply tokens | 30 days after expiry |

Access deadlines apply even in dry run. Expired questions and leads stop appearing in accounts
and notifications. Chat retries keep the idempotency key and return a conflict without a second
charge. Opening a new draft retires an idle one without deleting its payload or moving its deadline.

## Before enforcing

1. Schedule `POST /api/cron/retention` with `CRON_SECRET`. A tick handles at most 200 tasks in under
   60 seconds; `moreWork: true` in the response means call it again.
2. The storage credentials need, on the private bucket: list objects, versions and multipart uploads,
   abort uploads, delete objects and object versions.
3. Every class starts in `dry_run`, which only counts. Review seven days of
   `GET /api/ops/retention/runs`, and settle decisions OD-R2 and OD-R3.
4. Enforce one class at a time as the migration role, in the order R3, R7, R2, R1, R5, R6, R4:

   ```sql
   UPDATE app_config SET value = jsonb_set(value, '{R3}', '"enforce"') WHERE key = 'retention_mode';
   ```

Use `"off"` to stop a class. Work already deleted cannot be restored. A missing or misspelt mode
counts as `dry_run`.

## Operating

- `/api/ops/health` lists overdue counts and raises `retention_tasks_failing` (three failed attempts),
  `retention_run_failed` or `retention_status_unavailable` in `alerts`. The HTTP status stays 200.
- Hold a subject (dispute, legal request) as `mirasa_ops`:
  `SELECT * FROM retention_hold_place('leads', '<id>', 'reason', NULL, '<operator>');`
  `already_started` means some data may be gone. End it with `retention_hold_release(hold_id, operator)`.
- `object_key_ownership` on a failed task means a draft's media rows and object keys disagree. Nothing
  was deleted; repair the rows and the next tick retries.

## Known limits

- The turn-redaction exception is bound to the migration owner plus a claimed task. A dedicated NOLOGIN
  role, as the design suggests, needs the cluster bootstrap because migrations cannot create roles.
- Takedown and consent-withdrawal requests have no entry point yet.
- Published FAQ and dossier text is not scanned for copied personal data.

## Verification

`npx vitest run tests/e5-retention.test.ts` (needs PostgreSQL 17). The S3 driver was also run by hand
against MinIO 2025-10-15 with versioning off and on.
