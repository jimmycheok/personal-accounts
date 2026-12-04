import { test } from 'node:test';
import assert from 'node:assert/strict';
import { s3ClientConfig, bucketName, storageType } from '../services/StorageService.js';

test('s3ClientConfig: MinIO endpoint keeps today\'s config', () => {
  const cfg = s3ClientConfig({ MINIO_ENDPOINT: 'http://minio:9000', MINIO_ACCESS_KEY: 'a', MINIO_SECRET_KEY: 'b' });
  assert.equal(cfg.endpoint, 'http://minio:9000');
  assert.equal(cfg.forcePathStyle, true);
  assert.deepEqual(cfg.credentials, { accessKeyId: 'a', secretAccessKey: 'b' });
  assert.equal(cfg.region, 'us-east-1');
});

test('s3ClientConfig: no endpoint means AWS S3 on the default credential chain', () => {
  assert.deepEqual(s3ClientConfig({ AWS_REGION: 'ap-southeast-1' }), { region: 'ap-southeast-1' });
});

test('bucketName: S3_BUCKET wins, then MINIO_BUCKET, then pa-documents', () => {
  assert.equal(bucketName({ S3_BUCKET: 's3b', MINIO_BUCKET: 'mb' }), 's3b');
  assert.equal(bucketName({ MINIO_BUCKET: 'mb' }), 'mb');
  assert.equal(bucketName({}), 'pa-documents');
});

test('storageType: minio when endpoint set, aws_s3 otherwise', () => {
  assert.equal(storageType({ MINIO_ENDPOINT: 'http://minio:9000' }), 'minio');
  assert.equal(storageType({}), 'aws_s3');
});
