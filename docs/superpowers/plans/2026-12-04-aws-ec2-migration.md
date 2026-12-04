# AWS EC2 Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve `personal-accountant.nxfgroup.xyz` from one EC2 instance in AWS account nexusforge, with the 43 MinIO documents moved to S3 byte-for-byte and proven so.

**Architecture:** `StorageService` gains an S3 mode, used when `MINIO_ENDPOINT` is unset, which runs on the instance role's credentials. The EC2 deploy config lives on a `production-aws` branch until cutover. Data moves in one bundle: BytePlus → laptop → S3 `_migration/` → EC2. A SHA-256 manifest taken at the source is reconciled against every document row and every S3 key, read back through `StorageService` itself.

**Tech Stack:** Node 20 ESM, `@aws-sdk/client-s3` (already a dependency), `node:test`, Docker Compose, Ubuntu 24.04, nginx, certbot, AWS CLI (`--profile nexusforge`), SSM.

**Spec:** `docs/superpowers/specs/2026-12-04-aws-ec2-migration-design.md`

## Global Constraints

- Every AWS CLI call: `--profile nexusforge --region ap-southeast-1`. Account `406868032413`.
- Bucket `pa-documents-406868032413`. Role and instance profile `pa-prod-ec2`. Security group `pa-prod-web`.
- **No `git commit`, `git push`, PR or merge without Jimmy's explicit go-ahead in that message.** Each "Gate" step stops and asks.
- Never `db:seed:all`. Never print `.env` values, MinIO credentials or AWS keys. Strip `MINIO_*`, add `AWS_REGION`/`S3_BUCKET`, and keep every other `.env` line byte-identical.
- Logins on the real app are done by Jimmy. Claude never types his password.
- BytePlus stays untouched apart from exports and the cutover's `stop api` until Jimmy confirms that EC2 works.
- Comments: none or 1–2 lines, why only.

## Review Focus

1. **The API container can't get role credentials** (IMDS hop limit). Uploads and downloads would fail with `CredentialsProviderError`, and only in prod. Task 6 runs `verify-documents.js` *inside the api container*, so the check uses the same credential path as the app.
2. **A document row whose file was already missing in MinIO.** The migration would look like it lost the file. `reconcile` reports it as `missingAtSource`, separately from copy failures (Task 2 test).
3. **An S3 object that no row points at**, e.g. a rehearsal upload or a file deleted on BytePlus after the rehearsal. The restore uses `s3 sync --delete`, and `reconcile` flags `extraInStorage` (Task 2 test).
4. **Manifest paths with a leading `./`, or CRLF line endings, from `sha256sum`.** Without normalising them every file would mismatch. `parseManifest` normalises both (Task 2 test).
5. **The AES key drifts when `.env` is rewritten**, so the LHDN secret no longer decrypts. Task 3's `restore-bundle.sh` compares checksums of the kept lines, and Task 6 opens the LHDN settings.

---

### Task 1: S3 mode in StorageService

Branch `chore/aws-migration`, worktree `/Users/jimmy/Desktop/Appbay/personal-accountant-chore-aws-migration`.

**Files:**
- Modify: `apps/api/services/StorageService.js:7-21` and the two `'minio'` literals (lines 43, 90)
- Modify: `apps/api/routes/settings.js:161`: message becomes `'Storage connection successful!'`
- Test: `apps/api/tests/storageConfig.test.js`

**Interfaces:**
- Produces (named exports from `StorageService.js`, with the default export unchanged):
  - `s3ClientConfig(env = process.env) -> object`
  - `bucketName(env = process.env) -> string`
  - `storageType(env = process.env) -> 'minio' | 'aws_s3'`

- [ ] **Step 1: Write failing tests** in `apps/api/tests/storageConfig.test.js` (`node:test` + `node:assert/strict`, the same style as `paymentClassification.test.js`):
  - `s3ClientConfig: MinIO endpoint keeps today's config`: given `{ MINIO_ENDPOINT:'http://minio:9000', MINIO_ACCESS_KEY:'a', MINIO_SECRET_KEY:'b' }`, expect `endpoint === 'http://minio:9000'`, `forcePathStyle === true`, `credentials` deep-equal `{ accessKeyId:'a', secretAccessKey:'b' }` and `region === 'us-east-1'`.
  - `s3ClientConfig: no endpoint means AWS S3 on the default credential chain`: given `{ AWS_REGION:'ap-southeast-1' }`, expect deep-equal `{ region:'ap-southeast-1' }`, with no `endpoint`, `credentials` or `forcePathStyle` key.
  - `bucketName: S3_BUCKET wins, then MINIO_BUCKET, then pa-documents`: three asserts.
  - `storageType: minio when endpoint set, aws_s3 otherwise`.
- [ ] **Step 2: Run and see it fail.** Run `cd apps/api && node --test tests/storageConfig.test.js`. Expected: FAIL, because `s3ClientConfig` is not exported.
- [ ] **Step 3: Implement.** `getS3Client()` becomes `new S3Client(s3ClientConfig())`, and `getBucket()` becomes `bucketName()`. `upload()` and `getUsage()` return `storageType()`. Keep the MinIO-branch fallbacks (`pa_minio`, and so on) as they are; local dev sets the endpoint explicitly, so they are harmless.
- [ ] **Step 4: Run all API tests.** Run `cd apps/api && npm test`. Expected: all pass, including the two existing files.

### Task 2: Document migration verifier

Same branch and worktree.

**Files:**
- Create: `apps/api/services/documentVerification.js` (pure, no I/O)
- Create: `apps/api/scripts/verify-documents.js` (CLI, I/O)
- Test: `apps/api/tests/documentVerification.test.js`

**Interfaces:**
- Consumes: `s3ClientConfig`, `bucketName` and the default `StorageService.download(path) -> Buffer` (Task 1).
- Produces:
  - `parseManifest(text: string) -> Map<path, sha256hex>`: the lines are `sha256sum` output. It strips a leading `./` and trailing `\r`, and skips blank lines.
  - `reconcile({ rows: string[], manifest: Map, actual: Map<path, sha|null>, storageKeys: string[] }) -> { ok, total, missingAtSource[], missingInStorage[], mismatched[], extraInStorage[] }`.
    - `rows` are `documents.storage_path`.
    - `actual` is the SHA of the bytes read through StorageService, or `null` when the read failed.
    - `storageKeys` are the bucket keys, excluding `_migration/`.
    - `ok` is true only when all four lists are empty.
- CLI: `node scripts/verify-documents.js --manifest <file>`. It prints `total` and each non-empty list, then exits 0 if `ok` and 1 otherwise. It loads models the same way `scripts/remove-mileage-journal-entries.js` does, uses `Document.findAll({ paranoid:false, attributes:['storage_path'] })`, and lists keys with `ListObjectsV2` through `new S3Client(s3ClientConfig())`, paginated.

- [ ] **Step 1: Write failing tests** in `documentVerification.test.js`:
  - `parseManifest strips ./ and CRLF`: `'abc  ./receipts/2026/10/x.pdf\r\n\n'` gives a Map with the single entry `receipts/2026/10/x.pdf → abc`.
  - `reconcile: all match is ok`: 2 rows, a manifest with the same SHAs, `actual` matching, `storageKeys` the same 2 paths. Expect `ok === true` and `total === 2`.
  - `reconcile: row not in manifest is missingAtSource, not a copy failure`.
  - `reconcile: read failure (null) is missingInStorage`.
  - `reconcile: sha differs is mismatched`.
  - `reconcile: storage key with no row is extraInStorage`.
- [ ] **Step 2: Run and see it fail.** Run `cd apps/api && node --test tests/documentVerification.test.js`. Expected: FAIL, because the module is not found.
- [ ] **Step 3: Implement** `parseManifest` and `reconcile`, then the CLI. The SHA is computed with `crypto.createHash('sha256')`.
- [ ] **Step 4: Run** `cd apps/api && npm test`. Expected: all pass.
- [ ] **Step 5: Smoke-test the CLI against local MinIO.** Run `docker-compose up -d postgres minio` and upload one document through the local app. Then:
  - Write a one-line manifest by hand from `sha256sum` of that file.
  - Run `node scripts/verify-documents.js --manifest m.txt`. Expected: `total: 1`, exit 0.
  - Edit one hex character in the manifest and run it again. Expected: it is listed under `mismatched`, exit 1.
- [ ] **Step 6: Gate.** Show Jimmy the diff (Tasks 1 and 2). On his go-ahead: commit, push `chore/aws-migration`, and open a PR to `main`. Jimmy merges.

### Task 3: `production-aws` deploy branch

Worktree `/Users/jimmy/Desktop/Appbay/personal-accountant-production-aws`, branch `production-aws`. It is created from `origin/production` and rebased onto `origin/main` after Task 2 merges.

**Files:**
- Modify: `docker-compose.prod.yml`
  - Delete the `minio` and `minio-init` services, the `minio_data` volume, and all five `MINIO_*` vars in `api`.
  - Add `AWS_REGION: ${AWS_REGION}` and `S3_BUCKET: ${S3_BUCKET}` to `api`.
  - Add a top-level `x-logging: &default-logging { driver: json-file, options: { max-size: "10m", max-file: "3" } }`, and give every service `logging: *default-logging`.
- Modify: `scripts/deploy.sh:48-50`. Use `BRANCH="${DEPLOY_BRANCH:-production}"` for the checkout and `reset --hard origin/$BRANCH`.
- Create: `scripts/ec2-bootstrap.sh`, the EC2 user-data, run as root once:
  - `apt-get install -y docker.io docker-compose-v2 nginx certbot git` and `snap install aws-cli --classic`.
  - `/etc/docker/daemon.json` = `{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}`, then restart docker.
  - A 2G swapfile.
  - `git clone -b production-aws https://github.com/jimmycheok/personal-accounts.git /root/personal-accounts`.
  - Remove `/etc/nginx/sites-enabled/default`.
- Create: `scripts/restore-bundle.sh <s3-uri> [--rehearsal]`, migration-only, run as root on EC2:
  1. Download the bundle and extract it to `/root/migration`.
  2. Write `.env`: `grep -v '^MINIO_'` the old file, then append `AWS_REGION=ap-southeast-1` and `S3_BUCKET=pa-documents-406868032413`. With `--rehearsal`, also `sed -i 's/^SMTP_HOST=.*/SMTP_HOST=/'`.
  3. Check the `.env` rewrite: `sha256sum` of the old file minus the `MINIO_|SMTP_HOST` lines must equal the same filter of the new file minus `AWS_REGION|S3_BUCKET`. Abort if they differ.
  4. Restore `/etc/letsencrypt`. Write `renewal-hooks/pre/stop-nginx.sh` (`systemctl stop nginx`) and `post/start-nginx.sh` (`systemctl start nginx`), both executable. Install the nginx site into `sites-available`, symlink it into `sites-enabled`, then run `nginx -t && systemctl reload nginx`.
  5. `aws s3 sync /root/migration/files/ s3://pa-documents-406868032413/ --delete --exclude '_migration/*'`.
  6. `docker compose -f docker-compose.prod.yml up -d postgres`. Wait for `pg_isready`, then `pg_restore --clean --if-exists --no-owner -U pa_user -d personal_accountant < pa.dump`.
  7. Copy `manifest.sha256` to `/root/personal-accounts/apps/api/manifest.sha256`, so the api container can read it after the build.
- Verify:
  - `bash -n` on all three scripts.
  - `DB_PASSWORD=x MONGO_PASSWORD=x docker compose -f docker-compose.prod.yml config -q` exits 0.
  - `grep -ci minio docker-compose.prod.yml` gives `0`.
- [ ] **Step 1:** Create the worktree and branch from `origin/production`, and rebase onto `origin/main` (Task 1 and 2 merged).
- [ ] **Step 2:** Make the compose and deploy.sh edits, then run the verify commands above. Expected: all pass.
- [ ] **Step 3:** Write the two scripts, then run `bash -n`. Expected: no output.
- [ ] **Step 4: Gate.** Show Jimmy the diff. On his go-ahead, commit and push `production-aws` (a new branch, so no force is needed). `production` is not touched.

### Task 4: AWS resources

Everything here uses the nexusforge profile.

- [ ] **Step 1: Bucket.**
  - `s3api create-bucket --bucket pa-documents-406868032413 --create-bucket-configuration LocationConstraint=ap-southeast-1`.
  - `put-public-access-block` with all four set true.
  - `put-bucket-encryption` with AES256.
  - `put-bucket-versioning Status=Enabled`.
  - Verify: `get-public-access-block`, `get-bucket-versioning` and `get-bucket-encryption` show those values.
- [ ] **Step 2: Role.**
  - `iam create-role pa-prod-ec2` with an `ec2.amazonaws.com` trust policy, then attach `AmazonSSMManagedInstanceCore`.
  - `put-role-policy pa-s3-documents`: `s3:GetObject`/`PutObject`/`DeleteObject` on `arn:aws:s3:::pa-documents-406868032413/*` and `s3:ListBucket` on `arn:aws:s3:::pa-documents-406868032413`.
  - `create-instance-profile pa-prod-ec2` and `add-role-to-instance-profile`.
  - Verify: `iam get-instance-profile` lists the role.
- [ ] **Step 3: Security group** `pa-prod-web` in the default VPC, with ingress tcp/80 and tcp/443 from `0.0.0.0/0` and `::/0` and nothing else. Verify that `describe-security-groups` shows exactly two ports.
- [ ] **Step 4: Instance.**
  - AMI from `ssm get-parameter /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id`.
  - `run-instances`: `t3.medium`, a 30 GiB gp3 root, `--iam-instance-profile Name=pa-prod-ec2`, `--metadata-options HttpTokens=required,HttpPutResponseHopLimit=2,HttpEndpoint=enabled`, `--user-data file://scripts/ec2-bootstrap.sh` (from the Task 3 worktree), SG `pa-prod-web`, no key pair, and the tag `Name=pa-prod`.
- [ ] **Step 5: Elastic IP.** Run `allocate-address`, then `associate-address`. Tell Jimmy the EIP.
- [ ] **Step 6: Verify the host.**
  - `ssm describe-instance-information` shows the instance `Online`.
  - `ssm send-command AWS-RunShellScript`: `docker --version; docker compose version; nginx -v; aws --version; cat /etc/docker/daemon.json; git -C /root/personal-accounts rev-parse --abbrev-ref HEAD`. Expected: all present, and the branch is `production-aws`.
  - `aws s3 ls s3://pa-documents-406868032413` succeeds from the instance, which proves the role.

### Task 5: Export bundle on BytePlus (rehearsal and cutover use the same steps)

Run through the BytePlus web xterm in Jimmy's Chrome, in `~/personal-accounts`.

- [ ] **Step 1: Export.** In `/root/pa-export-<ts>/`, create:
  - `pa.dump`: `docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U pa_user -d personal_accountant --format=custom`. Abort if it is empty.
  - `files/`: `docker compose -f docker-compose.prod.yml run --rm -v "$PWD/files:/export" --entrypoint sh minio-init -c 'mc alias set local http://minio:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null && mc mirror local/$MINIO_BUCKET /export'`. The credentials stay in the container env.
  - `manifest.sha256`: `(cd files && find . -type f -exec sha256sum {} +)`.
  - Also copy `env` (a copy of `.env`), `letsencrypt/` (`cp -a /etc/letsencrypt`), `nginx-site` (`/etc/nginx/sites-available/personal-accountant`) and `old-backups/` (`~/pa-backup-*.dump`).
- [ ] **Step 2: Check the source before it leaves.**
  - `wc -l < manifest.sha256` must equal `SELECT count(*) FROM documents` (43 at recon).
  - Every row's path must be in the manifest: `psql -tAc "select storage_path from documents"` piped against the manifest paths. Report any missing path to Jimmy **before going on**. A missing path means the file was already gone in MinIO.
- [ ] **Step 3:** `tar czf pa-bundle-<ts>.tgz -C /root pa-export-<ts>`, then `sha256sum` it and record the hash.
- [ ] **Step 4: Gate.** Ask Jimmy to approve downloading `pa-bundle-<ts>.tgz` (give the size) through BytePlus File management.
- [ ] **Step 5:** On the laptop, check the `sha256sum` matches Step 3. Then `aws s3 cp` it to `s3://pa-documents-406868032413/_migration/`.

### Task 6: Rehearsal on EC2 (no downtime)

- [ ] **Step 1:** Through SSM, run `bash /root/personal-accounts/scripts/restore-bundle.sh s3://pa-documents-406868032413/_migration/pa-bundle-<ts>.tgz --rehearsal`. Expected: exit 0, and the `.env` checksum check passes.
- [ ] **Step 2:** `cd /root && DEPLOY_BRANCH=production-aws ./personal-accounts/scripts/deploy.sh`. Expected: it finishes, and every container is up (`docker ps`).
- [ ] **Step 3: File integrity, the core check.** Run `docker compose -f docker-compose.prod.yml exec -T api node scripts/verify-documents.js --manifest manifest.sha256`. Expected: `total: 43`, every list empty, exit 0. This reads each file back through `StorageService` on the role's credentials and compares its SHA to the BytePlus manifest. Separately, `aws s3 ls --recursive` minus `_migration/` must show the same object count.
- [ ] **Step 4: App checks**, through `curl --resolve personal-accountant.nxfgroup.xyz:443:<EIP>`:
  - `/health` returns 200.
  - `/api/v1/invoices` returns 401.
  - The api logs show `✓ Agenda jobs scheduled`.
- [ ] **Step 5: Jimmy's browser checks.** Jimmy adds `<EIP> personal-accountant.nxfgroup.xyz` to `/etc/hosts`, then:
  - Logs in.
  - Opens 3 old attachments.
  - Uploads one new one.
  - Generates an invoice PDF.
  - Opens the LHDN settings page.

  Then re-run the Step 3 command. Expected: it fails with exactly 1 `missingAtSource`, the new upload, which proves new uploads land in S3. Jimmy then removes the hosts line.
- [ ] **Step 6: Reset for the real run.** `docker compose -f docker-compose.prod.yml down -v`. S3 is cleaned by the cutover's `sync --delete`.

### Task 7: Cutover (Jimmy present)

- [ ] **Step 1:** A day ahead, Jimmy sets the A-record TTL to 60s and confirms there is no AAAA record.
- [ ] **Step 2:** On BytePlus, `docker compose -f docker-compose.prod.yml stop api`.
- [ ] **Step 3:** Task 5 in full, with a new `<ts>`.
- [ ] **Step 4:** Task 6, Steps 1–4, **without** `--rehearsal`. Step 3 must show `total: N` (the current count) and be all clean. **Stop if it is not clean.** Then run Rollback A.
- [ ] **Step 5:** Jimmy points the A record at the EIP. Verify `dig +short personal-accountant.nxfgroup.xyz` gives the EIP, then `curl https://personal-accountant.nxfgroup.xyz/health` returns 200 with a valid certificate. Jimmy logs in and opens one attachment.
- [ ] **Rollback A** (before Step 5): `docker compose ... start api` on BytePlus. **Rollback B** (after Step 5): Jimmy points DNS back. Anything written on EC2 since is lost, so decide within minutes.

### Task 8: Wrap-up

- [ ] **Step 1:** On EC2, `certbot renew --dry-run`. Expected: success, with nginx stopped and started by the hooks. `systemctl is-enabled certbot.timer` gives `enabled`.
- [ ] **Step 2: Gate.** On Jimmy's go-ahead, reset `production` to `production-aws` and run `git push --force-with-lease origin production`. On EC2, `deploy.sh` then runs with no `DEPLOY_BRANCH`.
- [ ] **Step 3: Clean up the bundle.** Delete `_migration/` **including every version**: `s3api list-object-versions --prefix _migration/`, then `delete-objects` with each VersionId and DeleteMarker. Also delete the laptop copy and the BytePlus `pa-export-*` and `pa-bundle-*`. Verify that `list-object-versions --prefix _migration/` is empty.
- [ ] **Step 4:** Update the docs for S3: CLAUDE.md (the Storage section and the Gotenberg/MinIO mentions), README, and the memory notes `prod-server-access` and `deploy-seeder-prerequisites`. Gate: commit and push on Jimmy's go-ahead.
- [ ] **Step 5:** Tell Jimmy that BytePlus can be retired, and wait for his confirmation. Claude does not shut anything down on BytePlus.
