# Non-interactive operation · 1.1.2

Run on a persistent licensed machine. Read the [terms](../../LICENSE) before accepting them. Each backup/restore uses the normal license check, which can bind the installation and count against usage. Do not use a personal machine key on an ephemeral hosted runner. For the private pilot see [GitHub Actions](github/README.md). The following describes local mode.

## First backup

Set the environment for the **source** in a secret manager or trusted shell. Start from [the English example](en.json) and copy it as smoonb.config.json, updating its optional $schema reference to ./node_modules/smoonb/src/automation/schema.json. Omit --config entirely for built-in defaults. The CLI does not auto-load project files.

```sh
npm install --save-exact smoonb@1.1.2
npx smoonb check --non-interactive --config smoonb.config.json
npx smoonb backup --non-interactive --accept-terms --config smoonb.config.json
```

The local read-only check performs no license request or remote writes. It checks the Node major, bundled CLI version and Docker Engine when needed, available bytes and output access, selected API reads and PostgreSQL version/access in a read-only transaction. Docker may pull a missing client image. Read probes cannot establish all write permissions, delivery of email, quota availability or that disk space will suffice. Actual operations repeat preflight before authorization. Use Node LTS 22, 24 or 26. The CLI is pinned at 2.122.1. Docker is needed for SQL. Network access must allow the chosen services.

## Restore

Use a separate environment with **destination** credentials only. Supply the exact backupId returned by backup, its parent as the output directory, and the new project reference twice (environment and confirmation). Substitute both placeholders before running. Never restore untrusted archives. SHA-256 detects changes relative to the manifest, it does not authenticate whoever wrote it.

```sh
npx smoonb check --non-interactive --operation restore --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
npx smoonb restore --non-interactive --accept-terms --config smoonb.config.json --backup-id <backupId> --confirm-target <destination-ref>
```

Automatic restore accepts completed inventory-bearing automation backups only. Use the interactive workflow for legacy archives. Keep the backup immutable. An empty source with no restorable application schema may still require manual setup. A database restore checks for existing application objects, Auth users and Storage data. Functions and Storage require empty selected destinations. Targeted settings changes can update an existing destination. An output-directory lock limits concurrent local restores for the same target. Serialize jobs across hosts yourself.

### Recovering a failed run

Check the exit status, `errors[].detail` and `restore-*/report.json`. Keep the entire directory. For a recorded 1.1.2 failure, repeat the original command with the returned identifier.

```powershell
npx smoonb restore --non-interactive --accept-terms --config smoonb.config.json --backup-id $backupId --confirm-target $target --resume $restoreId
```

Each attempt uses normal licensing. Keep the version, license key, restore config, target, backup and output directory unchanged. The authenticated local journal records stages and receipts. Resume rechecks restored rows, schema, triggers, Functions, readable Auth fields and uploaded objects where applicable. Database settings and Realtime may be reapplied. Stop application writes and serialize runs. Investigate unacknowledged writes, crashes, abandoned locks, partial Functions deployments or drift. Use another empty project when uncertain. Never edit the journal or delete data to force recovery. Incomplete 1.1.0 runs have no journal. Completed 1.1.0 automation backups with inventory remain usable on empty targets.

Check compares writable Auth fields against the API. Derived mail customization maps are verified after PATCH. Test email delivery separately. SQL checks application trigger definitions and state, including on managed tables. Storage creates buckets and objects via API, verifies SHA-256 and then reconciles identity, ownership, creation time and user metadata for those uploads. This last SQL update is an exception to [Supabase's read-only guidance](https://supabase.com/docs/guides/storage/schema/design) and depends on service version and privileges. Errors stop the run. Validate access policies before enabling application traffic.

## Configuration and secrets

[Schema](../../src/automation/schema.json) · [Complete example](en.json). JSON, configVersion 1 required when supplied. Unknown keys and invalid types fail. Explicit --report and --output-dir override SMOONB_REPORT and SMOONB_OUTPUT_DIR, then output.report and output.directory, then json and ./backups. Paths are relative to the process working directory. Language is en (default) or pt-BR for human summaries. JSON uses stable codes.

All remote backup switches default to true. databaseSeparated covers schema, data and roles. Storage requires database for inventory. Migrations and custom roles are auxiliary exports, not independent restore steps. Database restores Auth rows. The Storage step uses the dump as an inventory. Selecting Auth settings separately does not import users. localEnvironment and supabaseTemp are false only. No .env files are mapped, copied or written. No automated telemetry. Secrets must never appear in config or CLI options.

| Environment name | When required |
|---|---|
| SMOONB_LICENSE_KEY | Backup and restore only |
| SUPABASE_PROJECT_ID | Always, 20 lowercase alphanumeric characters |
| SUPABASE_DB_URL, SUPABASE_POSTGRES_MAJOR | SQL or Storage. Hosted direct or shared session pooler on 5432, database postgres, percent-encoded password, SSL required. Use matching major 15, 16 or 17. |
| SUPABASE_ACCESS_TOKEN | Auth, Realtime, Functions or Storage backup |
| SUPABASE_SERVICE_ROLE_KEY | Storage only |
| NEXT_PUBLIC_SUPABASE_URL | Optional for Storage, derived from and checked against the project ref |
| SUPABASE_SMTP_PASSWORD | Auth restore/check when the backup requires custom SMTP |

No anonymous key is required. Store credentials for a single operation per process. Protect output as sensitive data including SQL, user records, object names and function code. There is no built-in encryption or upload in 1.1.2.

All six restore.components switches default to true. Set unneeded switches to false, including absent components. remapServiceUrls defaults to true. requireEmptyTarget and rejectIncompleteBackup cannot be disabled. realtimeLimits defaults to strict. keep-destination accepts only recognized positive capacity limits after a second verification. Security and functional differences always fail. SMTP acceptance does not verify email delivery.

## Results and limits

stdout is one JSON document by default. Use --report text for a human summary. Redirect JSON outside the backup directory. reportVersion 1 includes operation, version, durationSeconds, components, warnings, errors, status and exitCode. Capture backupId or restoreId when present. Status can be success, success_with_warnings, incomplete or failed. Licensing is skipped by check, never by backup/restore.

| Exit | Meaning |
|---|---|
| 0 | Success, inspect warnings |
| 1 | Incomplete operation, inspect component results and preserved files |
| 2 | CLI, configuration, prerequisites or credentials missing |
| 3 | License denied |
| 4 | Connectivity, access probe or licensing service failure |
| 5 | Backup missing, corrupt, incomplete or unsupported |
| 6 | Target, version or protection check failed |
| 7 | Unexpected internal failure |

Storage backup streams files and ZIP64, with metadata proportional to object count. Allow space for downloads plus ZIP, SQL and temporary files. Database and Storage are not an atomic snapshot. Restore still loads the dump and ZIP into memory. Multi-GiB restores have not been certified. [Roadmap](roadmap.md).

## Storage performance in 1.1.3

Downloads start with up to two lanes and grow by one after two successful rounds, up to eight by default. Set `SMOONB_STORAGE_CONCURRENCY` to 1–32 concurrent transfers per process. One selects serial downloads. This ceiling bounds open files and connections independently of the number of objects.

Transient failures halve concurrency. Downloads share a cooldown with exponential backoff, jitter, Retry-After and up to four attempts per object. Delays above two minutes stop the batch to avoid an early request. Listing requests time out after 30 seconds. A 120-second idle transfer timeout restarts only that object.

Set `SMOONB_PROGRESS=1` to emit numeric Storage events to stderr every 15 seconds during transfers and at bucket completion. JSON output remains on stdout. The estimate uses object counts and may vary with file sizes. Check verifiedFiles, retries, transferMs, transferredBytes, peakConcurrency and archiveMs. Verification compares two listings with the database inventory and rechecks SHA-256 during ZIP creation.

Allow disk space for staged objects and the ZIP. File data streams through bounded buffers. Metadata grows with path count. Database and Storage do not provide an atomic snapshot together. On discrepancies keep the files, check source changes and repeat in a quiet window. After interruption confirm the run, license and artifact state before retrying. Transient download recovery cannot resume from a discarded runner disk.

## Restoring Storage in 1.1.4

The CLI streams ZIP and ZIP64 entries and checks paths, duplicates, available sizes and CRC before writing. It downloads every uploaded object through the authenticated API and compares SHA-256 after optional URL remapping. Use only trusted backups and verify their provenance and signature first.

`SMOONB_STORAGE_CONCURRENCY` also applies to restore, from 1 to 32 with a default of 8. Provide private temporary space for one expanded object per active transfer and the metadata reconciliation SQL. Inventory memory grows with path count. Database restore still reads the dump into memory. Uploads use standard HTTP without partial object resume. Preserve the journal and inspect the destination after interruptions.

`MANAGED_DATA_REQUIRES_MIGRATION` stops writes when Supabase data needs a separate migration. Keep the backup. A new export alone will not resolve it. Reprovision Vault secrets securely and review cron history and jobs separately before enabling any schedule at the destination.
