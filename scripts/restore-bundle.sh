#!/usr/bin/env bash
#
# Migration only: restore a BytePlus export bundle onto this EC2 host.
#
#   restore-bundle.sh s3://pa-documents-406868032413-my/_migration/pa-bundle-<ts>.tgz [--rehearsal]
#
# Makes the bucket mirror the export exactly (sync --delete), so never run it after the
# cutover. --rehearsal blanks SMTP_HOST so restored reminders can't email real customers.

set -euo pipefail

BUNDLE="${1:?usage: restore-bundle.sh <s3-uri> [--rehearsal]}"
REHEARSAL="${2:-}"
BUCKET=pa-documents-406868032413-my
export AWS_DEFAULT_REGION=ap-southeast-5
REPO=/root/personal-accounts
WORK=/root/migration
COMPOSE="docker compose -f docker-compose.prod.yml"

rm -rf "$WORK" && mkdir -p "$WORK"
aws s3 cp "$BUNDLE" "$WORK/bundle.tgz"
tar xzf "$WORK/bundle.tgz" -C "$WORK"
SRC=$(find "$WORK" -maxdepth 1 -type d -name 'pa-export-*' | head -1)
[ -n "$SRC" ] || { echo "no pa-export-* directory in bundle" >&2; exit 1; }
for f in pa.dump manifest.sha256 env nginx-site; do
  [ -s "$SRC/$f" ] || { echo "bundle is missing $f" >&2; exit 1; }
done

echo "== .env"
{
  grep -v '^MINIO_' "$SRC/env"
  echo "AWS_REGION=ap-southeast-5"
  echo "S3_BUCKET=$BUCKET"
} > "$REPO/.env"
[ "$REHEARSAL" = "--rehearsal" ] && sed -i 's/^SMTP_HOST=.*/SMTP_HOST=/' "$REPO/.env"
chmod 600 "$REPO/.env"
# Every kept line must be byte-identical: a drifted AES_SECRET_KEY makes the LHDN secret undecryptable.
OLD=$(grep -vE '^(MINIO_|SMTP_HOST=)' "$SRC/env" | sha256sum)
NEW=$(grep -vE '^(AWS_REGION=|S3_BUCKET=|SMTP_HOST=)' "$REPO/.env" | sha256sum)
[ "$OLD" = "$NEW" ] || { echo ".env rewrite changed a kept line — aborting" >&2; exit 1; }
echo "kept lines identical"

echo "== TLS + nginx"
rm -rf /etc/letsencrypt
cp -a "$SRC/letsencrypt" /etc/letsencrypt
mkdir -p /etc/letsencrypt/renewal-hooks/pre /etc/letsencrypt/renewal-hooks/post
printf '#!/bin/sh\nsystemctl stop nginx\n' > /etc/letsencrypt/renewal-hooks/pre/stop-nginx.sh
printf '#!/bin/sh\nsystemctl start nginx\n' > /etc/letsencrypt/renewal-hooks/post/start-nginx.sh
chmod +x /etc/letsencrypt/renewal-hooks/pre/stop-nginx.sh /etc/letsencrypt/renewal-hooks/post/start-nginx.sh
cp "$SRC/nginx-site" /etc/nginx/sites-available/personal-accountant
ln -sf /etc/nginx/sites-available/personal-accountant /etc/nginx/sites-enabled/personal-accountant
nginx -t
systemctl reload nginx

if [ -d "$SRC/old-backups" ]; then
  mkdir -p /root/byteplus-backups
  cp -a "$SRC/old-backups/." /root/byteplus-backups/
fi

echo "== files → s3://$BUCKET"
aws s3 sync "$SRC/files/" "s3://$BUCKET/" --delete --exclude '_migration/*' --only-show-errors
echo "bucket objects (excluding _migration/): $(aws s3 ls "s3://$BUCKET/" --recursive | grep -vc ' _migration/' || true)"
echo "manifest entries: $(wc -l < "$SRC/manifest.sha256")"

echo "== postgres"
cd "$REPO"
$COMPOSE up -d postgres
until $COMPOSE exec -T postgres pg_isready -U pa_user -d personal_accountant >/dev/null 2>&1; do sleep 2; done
$COMPOSE exec -T postgres pg_restore --clean --if-exists --no-owner -U pa_user -d personal_accountant < "$SRC/pa.dump"
echo "documents rows: $($COMPOSE exec -T postgres psql -U pa_user -d personal_accountant -tAc 'select count(*) from documents')"

# Baked into the api image by the next build, where verify-documents.js reads it.
cp "$SRC/manifest.sha256" "$REPO/apps/api/manifest.sha256"
echo "restore done — next: DEPLOY_BRANCH=production-aws ./personal-accounts/scripts/deploy.sh from /root"
