# Move production from BytePlus to AWS EC2, files to S3

## Why

The BytePlus account that hosts production (`ECS-jimmy-playground`, ap-southeast-1) is
closing soon. Production has to be running on AWS (account `nexusforge`, `406868032413`)
before then. While moving, uploaded files leave the server disk (MinIO) for S3.

## Goals

- `https://personal-accountant.nxfgroup.xyz` served from one EC2 instance in nexusforge,
  with the same data, the same login and the same LHDN config.
- Uploaded documents in a private S3 bucket. All 43 existing attachments still open.
- No AWS access keys on the server.
- The 2026-12-04 outage (disk filled by an unrotated container log) cannot recur.

## Non-goals

- RDS, DocumentDB, ECS, a load balancer or any managed service other than S3. Everything
  else stays in Docker on the instance, as it is today (Jimmy's call).
- Moving DNS to Route 53. Jimmy manages DNS for `nxfgroup.xyz` himself.
- Moving MongoDB data. It holds only Agenda job state, and `config/agenda.js` re-creates
  all five schedules at boot (`agenda.every` is idempotent).
- CI/CD and infra-as-code. The instance is built once by hand or CLI. `scripts/deploy.sh`
  stays the deploy path.

## Anti-goals (a failure even if it "works")

- Any attachment link breaking, or any document row needing a rewrite to its path.
- A different `AES_SECRET_KEY` or `JWT_SECRET` on the new server. A different AES key makes
  the stored LHDN `client_secret_enc` undecryptable, and a different JWT secret logs the owner out.
- Running `db:seed:all` anywhere (it duplicates every journal entry, see CLAUDE.md).
- BytePlus switched off before EC2 is confirmed working.

## Current state (recon 2026-12-04)

| Thing | Today |
|---|---|
| Host | Ubuntu 24.04, 4 GB RAM, 20 GB disk, root shell via the BytePlus web console only |
| Code | `~/personal-accounts`, branch `production` @ `ad1f33b`, clean |
| Front door | host nginx :80/:443 → `127.0.0.1:8080` (web container), `client_max_body_size 20M` |
| TLS | Let's Encrypt in `/etc/letsencrypt`, renewed by `~/renew_certbox.sh` (stop nginx → `certbot renew` → start). No root crontab. |
| Postgres | 9.6 MB |
| Files | MinIO bucket `pa-documents`, 43 documents, 4.3 MB, every `documents.storage_type = 'minio'` |
| Mongo | 502 MB, Agenda state only |
| Exposure | MinIO :9000/:9001 is published to the internet |

`StorageService.js` already talks to MinIO through `@aws-sdk/client-s3`. Every download
goes through the API (`documents.js` calls `download()`), and `getSignedUrl` has no callers.
So the bucket can be fully private, and switching to S3 only changes how the client is built.

## Approaches considered

1. **One-shot cutover with a rehearsal: chosen.** Build EC2 + S3 alongside BytePlus,
   rehearse with a snapshot, then do a few minutes of downtime: stop the old API, take a
   final dump, restore, switch DNS. The data is about 10 MB, so the window is minutes.
2. **Run both and sync continuously.** Rejected: real effort for a single-owner app where a
   few minutes of downtime costs nothing.
3. **Managed services (RDS, etc.).** Rejected: Jimmy wants everything on EC2.
4. **Keep MinIO on EC2.** Rejected: moving files off the server disk is the point.

## Design

### AWS resources (nexusforge, ap-southeast-1)

- **S3 bucket** `pa-documents-406868032413`: Block Public Access on, default SSE-S3,
  versioning on (these are tax records, and a bad delete should be recoverable).
- **IAM role + instance profile** `pa-prod-ec2`:
  - `AmazonSSMManagedInstanceCore`.
  - An inline policy with `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on
    `arn:aws:s3:::pa-documents-406868032413/*` and `s3:ListBucket` on the bucket.
- **EC2**: Ubuntu 24.04, **t3.medium** (4 GB, the same as today, because the web image builds
  on the box and Gotenberg runs Chromium), 30 GB gp3, the instance profile above,
  **IMDSv2 required with hop limit 2** (without it the API container cannot reach the
  role's credentials).
- **Elastic IP** on the instance, so the DNS A record never changes.
- **Security group**: 80 and 443 from anywhere. **No port 22.** Access is through SSM
  Session Manager / `send-command` with `--profile nexusforge`.

### Code: `apps/api/services/StorageService.js` (branch `chore/aws-migration` → `main`)

- If `MINIO_ENDPOINT` is set, behave exactly as today. Local dev sets it in both
  `docker-compose.yml` and `.env.example`, so dev is unaffected.
- If it is unset, build `new S3Client({ region: process.env.AWS_REGION })` with no endpoint,
  no explicit credentials (the default chain picks up the instance role) and no `forcePathStyle`.
- Bucket: `S3_BUCKET`, falling back to `MINIO_BUCKET`, then to `pa-documents`.
- `upload()` and `getUsage()` report `aws_s3` instead of `minio` when on AWS.
- Drop the `localhost:9000` and `pa_minio` fallbacks only if no dev path relies on them
  (builder to check).

### Deploy config: `production` branch

- `docker-compose.prod.yml`:
  - Remove `minio`, `minio-init`, the `minio_data` volume and every `MINIO_*` variable.
  - Add `AWS_REGION` and `S3_BUCKET` to `api`.
  - Add a json-file logging limit (`max-size: 10m`, `max-file: 3`) to every service through
    an `x-logging` anchor.
- `scripts/deploy.sh`: unchanged, apart from anything the MinIO removal forces.
- The code PR goes to `main` as usual. The EC2 compose/deploy changes live on a separate
  branch **`production-aws`** (`production` rebased onto `main`, plus the compose change) until
  the cutover. *(Builder-check call)* That way `production` stays deployable to BytePlus, with
  no release freeze, and rollback never meets a MinIO-less config. After the cutover,
  `production` is reset to `production-aws`, using the usual `--force-with-lease`. Every push
  and PR waits for Jimmy's explicit go-ahead.

### Host setup on EC2

- Docker Engine + compose plugin, nginx, certbot.
- `/etc/docker/daemon.json` with the same log limits as a second guard.
- Clone the repo to `~/personal-accounts` and check out `production-aws`. The repo is
  public, so an anonymous HTTPS clone works and the server needs no GitHub credential.
- nginx site copied from BytePlus (same `server_name`, the same 20M body limit, proxy to `:8080`).
- `/etc/letsencrypt` carried over from BytePlus, so the existing certificate works on day one
  with no gap. Enable `certbot.timer` with `--pre-hook "systemctl stop nginx"` and
  `--post-hook "systemctl start nginx"` so renewal is no longer manual.

### Moving the data

There is no SSH into BytePlus and no keys should go onto it, so the bundle travels through
Jimmy's laptop:

1. On BytePlus, into one tarball:
   - `pg_dump -Fc` of the database.
   - An `mc mirror` of `pa-documents`, run in the existing `minio/mc` image on the compose
     network, with credentials from the container env so they are never printed.
   - `~/personal-accounts/.env`.
   - `/etc/letsencrypt` and the nginx site file.
   - The old `~/pa-backup-*.dump` files (about 500 KB), so nothing on the box is lost when
     the account closes.
2. Download it through the BytePlus console's File management. Jimmy approves the download.
3. `aws s3 cp --profile nexusforge` it to `s3://pa-documents-406868032413/_migration/`.
4. On EC2, through SSM:
   - Pull the bundle.
   - `aws s3 sync` the mirrored files to the bucket root, which keeps the keys identical.
   - Restore Postgres.
   - Write `.env`: drop `MINIO_*`, add `AWS_REGION` and `S3_BUCKET`, keep every other value
     byte-for-byte.
5. Delete `_migration/`, including its old versions (the bucket is versioned, so a plain
   delete keeps them), the local copy and the BytePlus tarball once the cutover is confirmed.
   The bundle holds the DB and secrets.

`deploy.sh` runs migrations and the guarded seeders as usual. The restored DB already has
them, so they are no-ops.

Who runs what *(builder-check call)*: Claude drives the BytePlus web console through Jimmy's
Chrome, as it did on 2026-12-04, and runs EC2 through SSM. Jimmy is present for the cutover
and does the DNS change.

Recon showed the BytePlus box hosts nothing else: one nginx site, one certificate
(`personal-accountant.nxfgroup.xyz`), and only `personal-accounts-*` containers. That makes
carrying over all of `/etc/letsencrypt` safe for `certbot.timer`.

### Rehearsal (no downtime)

Run "Moving the data" against a live snapshot, then start the stack on EC2 and test it with
`curl --resolve personal-accountant.nxfgroup.xyz:443:<EIP>` (or a hosts-file entry):

- Log in.
- The invoice list loads.
- Open three existing attachments.
- Upload a new one and check it lands in S3.
- Generate an invoice PDF.
- The LHDN settings page decrypts (proves the AES key).
- Agenda logs all five schedules.

During the rehearsal, blank `SMTP_HOST` in the EC2 `.env`. The restored DB and Agenda's
09:00 reminder job would otherwise email real customers a second time. Restore Postgres
**before** the first `deploy.sh` run on EC2. Then wipe the EC2 database for the real run.

### Cutover (Jimmy present)

1. A day ahead, Jimmy lowers the A-record TTL to 60s and checks there is no AAAA record
   pointing at BytePlus.
2. On BytePlus, stop `api` (users see 502, which is expected).
3. Final bundle → laptop → S3 → EC2 restore and sync. Start the stack.
4. Repeat the rehearsal checks through `--resolve`.
5. Jimmy points the A record at the EIP. Verify through the real hostname.
6. **Rollback** until step 5: start `api` on BytePlus again. After step 5: point DNS back.
   Anything written on EC2 in between would be lost, so roll back fast or not at all.
7. Leave BytePlus as it is until Jimmy confirms. Then the account can close.

## Left to the builder

- Exact IAM policy JSON, the SG/role/bucket CLI calls, and whether the SSM agent needs
  installing on the chosen AMI (Canonical's Ubuntu AMIs ship it as a snap).
- Whether to `UPDATE documents SET storage_type = 'aws_s3'` after the restore. Nothing reads
  the column today (`delete()` ignores it), so this is cosmetic.
- Copy changes like the "MinIO connection successful!" text in `routes/settings.js`.
- Updating CLAUDE.md, README and the memory notes once the move is done.

## Later, not now

- Copying `deploy.sh`'s pg_dump backups to S3, so backups stop living on the same disk as
  the database.
