/**
 * Proves every document survived the MinIO → S3 move: each row's file is read back
 * through StorageService and its SHA-256 compared to the manifest taken at the source.
 *
 *   node scripts/verify-documents.js --manifest manifest.sha256
 *
 * Exit 0 only when nothing is missing, changed, or left over in the bucket.
 */
// dotenv must run before any model/service import, so those imports are dynamic.
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: resolve(__dirname, '../../../.env') });

const { S3Client, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
const { sequelize, Document } = await import('../models/index.js');
const { default: StorageService, s3ClientConfig, bucketName } = await import('../services/StorageService.js');
const { parseManifest, reconcile } = await import('../services/documentVerification.js');

sequelize.options.logging = false;

const flag = process.argv.indexOf('--manifest');
if (flag === -1 || !process.argv[flag + 1]) {
  console.error('usage: node scripts/verify-documents.js --manifest <file>');
  process.exit(2);
}
const manifest = parseManifest(readFileSync(process.argv[flag + 1], 'utf8'));

const rows = (await Document.findAll({ attributes: ['storage_path'], raw: true })).map((r) => r.storage_path);

const actual = new Map();
for (const path of rows) {
  try {
    actual.set(path, createHash('sha256').update(await StorageService.download(path)).digest('hex'));
  } catch (err) {
    console.error(`read failed: ${path}: ${err.name}: ${err.message}`);
    actual.set(path, null);
  }
}

const s3 = new S3Client(s3ClientConfig());
const storageKeys = [];
let ContinuationToken;
do {
  const res = await s3.send(new ListObjectsV2Command({ Bucket: bucketName(), ContinuationToken }));
  for (const obj of res.Contents || []) if (!obj.Key.startsWith('_migration/')) storageKeys.push(obj.Key);
  ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
} while (ContinuationToken);

const result = reconcile({ rows, manifest, actual, storageKeys });
console.log(`total: ${result.total} rows, ${manifest.size} in manifest, ${storageKeys.length} in bucket`);
for (const key of ['missingAtSource', 'missingInStorage', 'mismatched', 'extraInStorage']) {
  if (result[key].length) console.log(`${key} (${result[key].length}):\n  ${result[key].join('\n  ')}`);
}
console.log(result.ok ? 'OK: every document matches the source' : 'FAIL');

await sequelize.close();
process.exit(result.ok ? 0 : 1);
