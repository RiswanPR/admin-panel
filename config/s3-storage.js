/**
 * Amazon S3 Storage helpers.
 *
 * uploadToS3(buffer, destPath, mimeType)
 *   → uploads buffer to S3 with the original content type
 *   → returns the S3 object key that should be stored in MongoDB
 *
 * deleteFromS3(destPath)
 *   → deletes a file from S3 (silently ignores "not found")
 */

const {
  S3Client,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
} = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { PassThrough } = require('stream');
const fs = require('fs');
const logger = require('../Helpers/logger');

if (
  !process.env.AWS_REGION ||
  !process.env.AWS_ACCESS_KEY_ID ||
  !process.env.AWS_SECRET_ACCESS_KEY ||
  !process.env.AWS_S3_BUCKET_NAME
) {
  console.warn('⚠️ Missing AWS S3 environment variables. File uploads will fail.');
}

const s3Client = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});
const bucketName = process.env.AWS_S3_BUCKET_NAME;
const bucketRegion = process.env.AWS_REGION;
const signedUrlExpiresIn = Number(process.env.AWS_S3_SIGNED_URL_EXPIRES || 60 * 60);
const isPublicBucket = String(process.env.AWS_S3_PUBLIC || process.env.AWS_S3_BUCKET_PUBLIC || '')
  .toLowerCase() === 'true';

const encodeS3Key = (key) => encodeURIComponent(key).replace(/%2F/g, '/');

const getPublicUrl = (key) => {
  if (!bucketName || !bucketRegion || !key) return null;
  return `https://${bucketName}.s3.${bucketRegion}.amazonaws.com/${encodeS3Key(key)}`;
};

const normalizeKey = (destPath) => String(destPath || '')
  .replace(/^\/+/, '')
  .replace(/\\/g, '/');

/**
 * Upload a Buffer, Stream, or File Path to Amazon S3.
 *
 * @param {Buffer|Readable|string} bufferOrStreamOrPath - file data, stream, or file path on disk
 * @param {string} destPath   - storage path, e.g. "course-images/abc123.jpg"
 * @param {string} mimeType   - MIME type, e.g. "image/jpeg"
 * @returns {Promise<string>} S3 object key
 */
const uploadToS3 = async (bufferOrStreamOrPath, destPath, mimeType) => {
  let shouldUnlink = false;
  try {
    const key = normalizeKey(destPath);
    let body = bufferOrStreamOrPath;

    if (typeof bufferOrStreamOrPath === 'string') {
      body = fs.createReadStream(bufferOrStreamOrPath);
      shouldUnlink = true;
    }

    const upload = new Upload({
      client: s3Client,
      params: {
        Bucket: bucketName,
        Key: key,
        Body: body,
        ContentType: mimeType || 'application/octet-stream',
        CacheControl: 'public, max-age=31536000',
      },
    });

    await upload.done();

    return key;
  } catch (err) {
    throw err;
  } finally {
    if (shouldUnlink && typeof bufferOrStreamOrPath === 'string' && fs.existsSync(bufferOrStreamOrPath)) {
      fs.unlink(bufferOrStreamOrPath, () => {});
    }
  }
};

/**
 * Delete a file from Amazon S3 by its storage path.
 * Silently ignores "file not found" errors.
 *
 * @param {string} destPath  - e.g. "course-images/abc123.jpg"
 * @returns {Promise<void>}
 */
const deleteFromS3 = async (destPath) => {
  try {
    const key = extractPathFromUrl(destPath);
    if (!key) return;

    const command = new DeleteObjectCommand({
      Bucket: bucketName,
      Key: key,
    });
    await s3Client.send(command);
  } catch (err) {
    console.warn('S3 delete warning:', err.message);
  }
};

/**
 * Extract the storage path from an S3 URL or return an already-normalized key.
 * Returns null for non-S3 external URLs and local placeholder filenames.
 *
 * @param {string} url
 * @returns {string|null}
 */
const extractPathFromUrl = (url) => {
  if (!url || typeof url !== 'string') return null;
  try {
    const value = url.trim();

    if (!/^https?:\/\//i.test(value)) {
      const key = normalizeKey(value);
      if (!key || !key.includes('/')) return null;
      return key;
    }

    const parsed = new URL(value);
    const host = parsed.hostname;
    const pathname = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

    if (host === `${bucketName}.s3.${bucketRegion}.amazonaws.com`) {
      return pathname;
    }

    if (host === `${bucketName}.s3.amazonaws.com`) {
      return pathname;
    }

    if (host === `s3.${bucketRegion}.amazonaws.com` || host === 's3.amazonaws.com') {
      const prefix = `${bucketName}/`;
      return pathname.startsWith(prefix) ? pathname.slice(prefix.length) : null;
    }

    return null;
  } catch {
    return null;
  }
};

const getSignedS3Url = async (key, expiresIn = signedUrlExpiresIn) => {
  const objectKey = extractPathFromUrl(key);
  if (!objectKey) return null;

  const command = new GetObjectCommand({
    Bucket: bucketName,
    Key: objectKey,
  });

  return getSignedUrl(s3Client, command, { expiresIn });
};

const getS3ReadUrl = async (value, options = {}) => {
  if (!value || typeof value !== 'string') return null;
  const key = extractPathFromUrl(value);

  if (!key) {
    return /^https?:\/\//i.test(value) ? value : null;
  }

  if (isPublicBucket) {
    return getPublicUrl(key);
  }

  return getSignedS3Url(key, options.expiresIn);
};

/**
 * Upload a local file to Amazon S3 using streaming (for large files like videos).
 *
 * @param {string} filePath   - absolute path to the local file
 * @param {string} destPath   - storage path, e.g. "class-videos/abc123.mp4"
 * @param {string} mimeType   - MIME type, e.g. "video/mp4"
 * @returns {Promise<string>} S3 object key
 */
const uploadFileToS3 = async (filePath, destPath, mimeType) => {
  const fileStream = fs.createReadStream(filePath);
  try {
    const key = normalizeKey(destPath);
    logger.info(`Starting S3 multipart upload for: ${key}`);

    const upload = new Upload({
      client: s3Client,
      params: {
        Bucket: bucketName,
        Key: key,
        Body: fileStream,
        ContentType: mimeType || 'application/octet-stream',
        CacheControl: 'public, max-age=31536000',
      },
      // ── Multipart tuning for large video uploads (up to 5 GiB) ──
      // 10 MB parts, 2 concurrent uploads → peak ~20 MB RAM buffer.
      // This protects memory on constrained servers and prevents PM2 restarts.
      // leavePartsOnError: false → SDK calls AbortMultipartUpload on failure
      // so orphaned S3 parts don't accumulate and incur storage costs.
      partSize: 10 * 1024 * 1024,
      queueSize: 2,
      leavePartsOnError: false,
    });

    await upload.done();
    logger.info(`S3 multipart upload completed: ${key}`);
    return key;
  } catch (err) {
    throw err;
  } finally {
    fileStream.destroy();
  }
};

/**
 * Get a readable stream for an S3 object by its key.
 * Used by backup helper to stream files directly into ZIP archives.
 *
 * @param {string} key - S3 object key (or URL to extract key from)
 * @returns {Promise<{stream: Readable, contentType: string}|null>}
 */
const getS3ObjectStream = async (key) => {
  const objectKey = extractPathFromUrl(key) || normalizeKey(key);
  if (!objectKey) return null;

  try {
    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: objectKey,
    });
    const response = await s3Client.send(command);
    return {
      stream: response.Body,
      contentType: response.ContentType || 'application/octet-stream',
      contentLength: Number.isFinite(Number(response.ContentLength)) ? Number(response.ContentLength) : null,
      etag: response.ETag || null,
    };
  } catch (err) {
    console.warn('S3 stream warning:', err.message);
    return null;
  }
};

/**
 * Retrieve S3 object metadata via HeadObject without downloading content.
 * Returns { exists, key, sizeBytes, contentType, etag, lastModified } or
 * { exists: false, reason, error } when missing or unreachable.
 */
const headS3Object = async (keyOrUrl) => {
  const objectKey = extractPathFromUrl(keyOrUrl);
  if (!objectKey || !bucketName) {
    return { exists: false, key: null, reason: 'INVALID_STORAGE_REFERENCE' };
  }

  try {
    const response = await s3Client.send(
      new HeadObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
      })
    );
    return {
      exists: true,
      key: objectKey,
      sizeBytes: Number.isFinite(Number(response.ContentLength)) ? Number(response.ContentLength) : null,
      contentType: response.ContentType || 'application/octet-stream',
      etag: response.ETag || null,
      lastModified: response.LastModified || null,
    };
  } catch (err) {
    const statusCode = err?.$metadata?.httpStatusCode;
    const errName = String(err?.name || err?.Code || '');
    if (statusCode === 404 || errName === 'NotFound' || errName === 'NoSuchKey') {
      return { exists: false, key: objectKey, reason: 'S3_OBJECT_MISSING' };
    }
    return {
      exists: false,
      key: objectKey,
      reason: 'PROVIDER_TEMPORARILY_UNAVAILABLE',
      error: err.message,
    };
  }
};

const encodeRFC5987ValueChars = (str) =>
  encodeURIComponent(String(str || 'download'))
    .replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const sanitizeContentDispositionFilename = (filename) => {
  const raw = String(filename || 'download').replace(/[\r\n\0"/\\]/g, '_').trim() || 'download';
  const asciiFallback = raw
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[;]/g, '_')
    .slice(0, 180)
    .trim() || 'download';
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRFC5987ValueChars(raw.slice(0, 180))}`;
};

/**
 * Generate a short-lived pre-signed S3 download URL enforcing attachment headers.
 * Fails closed (throws) when storage key is invalid, bucket is unconfigured, or signing fails.
 */
const getSignedS3DownloadUrl = async (
  keyOrUrl,
  { filename = 'download', contentType = 'application/octet-stream', expiresIn } = {}
) => {
  if (!bucketName) {
    throw new Error('AWS_S3_BUCKET_NAME is not configured.');
  }
  const objectKey = extractPathFromUrl(keyOrUrl);
  if (!objectKey) {
    throw new Error('Invalid or untrusted S3 object reference.');
  }

  const configuredTtl = Number(process.env.DOWNLOAD_SIGNED_URL_TTL_SECONDS || 120);
  const ttl = Math.max(30, Math.min(900, Number(expiresIn) || configuredTtl || 120));

  const command = new GetObjectCommand({
    Bucket: bucketName,
    Key: objectKey,
    ResponseContentDisposition: sanitizeContentDispositionFilename(filename),
    ...(contentType ? { ResponseContentType: String(contentType) } : {}),
  });

  const url = await getSignedUrl(s3Client, command, { expiresIn: ttl });
  if (!url) {
    throw new Error('Failed to generate signed download URL.');
  }
  return { url, expiresIn: ttl, key: objectKey };
};

const AWS_S3_MIN_PART_BYTES = 16 * 1024 * 1024; // 16 MiB baseline
const AWS_S3_UNKNOWN_SIZE_PART_BYTES = 32 * 1024 * 1024; // 32 MiB baseline when file sizes are unknown
const AWS_S3_DEFAULT_SAFE_MAX_PART_BYTES = 64 * 1024 * 1024; // Keeps SDK buffers <=128 MiB under queueSize=1 on 2 GB EC2 hosts
const AWS_S3_MAX_PART_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB AWS technical part ceiling
const AWS_S3_MAX_PARTS = 10000;
const AWS_S3_TARGET_PARTS = 7500; // Margin below 10,000 AWS part ceiling
const AWS_S3_MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024 * 1024; // 5 TiB AWS single-object ceiling

/**
 * Dynamically size S3 multipart upload parameters based on @aws-sdk/lib-storage buffering:
 * Upload accumulates chunks into full `partSize` Buffers per concurrent `queueSize` (~(queueSize+1)*partSize RAM).
 * Uses `queueSize = 1` above 16 MiB and caps `partSize` at `safeMaxPartBytes` (64 MiB default) so EC2 hosts
 * never OOM, while supporting up to ~625 GiB at safe default RAM and automatic part escalation on underestimates.
 */
const calculateDynamicMultipartConfig = (input = 0) => {
  const opts = typeof input === 'object' && input !== null
    ? input
    : { expectedBytes: input };

  const est = Number(opts.expectedBytes) || 0;
  const hasUnknownSizes = Boolean(opts.hasUnknownSizes);
  const escalatedMin = Number(opts.escalatedMinPartBytes) || 0;
  const configuredCap = Number(process.env.S3_MULTIPART_MAX_PART_BYTES);
  const safeMaxPartBytes = Number.isFinite(configuredCap) && configuredCap >= AWS_S3_MIN_PART_BYTES
    ? Math.min(AWS_S3_MAX_PART_BYTES, configuredCap)
    : AWS_S3_DEFAULT_SAFE_MAX_PART_BYTES;

  let partSize = (hasUnknownSizes || est <= 0)
    ? AWS_S3_UNKNOWN_SIZE_PART_BYTES
    : AWS_S3_MIN_PART_BYTES;

  if (est > AWS_S3_TARGET_PARTS * AWS_S3_MIN_PART_BYTES) {
    const rawRequired = Math.ceil((est * 1.25) / AWS_S3_TARGET_PARTS);
    const eightMiB = 8 * 1024 * 1024;
    partSize = Math.max(partSize, Math.ceil(rawRequired / eightMiB) * eightMiB);
  }

  if (escalatedMin > 0) {
    partSize = Math.max(partSize, escalatedMin);
  }

  partSize = Math.max(AWS_S3_MIN_PART_BYTES, Math.min(safeMaxPartBytes, partSize));

  // Strictly bound active SDK Buffer copies in RAM:
  // queueSize=1 caps active SDK Buffers to <= (1+1)*partSize (<= 128 MiB at 64 MiB parts)
  const queueSize = partSize <= AWS_S3_MIN_PART_BYTES ? 2 : 1;
  return {
    partSize,
    queueSize,
    safeMaxPartBytes,
    maxEstimatedCapacityBytes: partSize * AWS_S3_MAX_PARTS,
    awsMaxObjectBytes: AWS_S3_MAX_OBJECT_BYTES,
  };
};

/**
 * Create a bounded multipart upload stream backed by PassThrough -> S3 Upload.
 * Dynamically adapts S3 partSize cleanly within EC2 RAM limits.
 */
const createS3MultipartUploadStream = (
  destKey,
  contentType = 'application/zip',
  {
    expectedBytes = 0,
    hasUnknownSizes = false,
    escalatedMinPartBytes = 0,
    partSize,
    queueSize,
    highWaterMark = 256 * 1024,
  } = {}
) => {
  if (!bucketName) {
    throw new Error('AWS_S3_BUCKET_NAME is not configured.');
  }
  const key = normalizeKey(destKey);
  if (!key || key.includes('..')) {
    throw new Error('Invalid destination S3 archive key.');
  }

  const dynamic = calculateDynamicMultipartConfig({ expectedBytes, hasUnknownSizes, escalatedMinPartBytes });
  const resolvedPartSize = Number.isFinite(Number(partSize)) && Number(partSize) >= 5 * 1024 * 1024
    ? Math.min(AWS_S3_MAX_PART_BYTES, Number(partSize))
    : dynamic.partSize;
  const resolvedQueueSize = Number.isFinite(Number(queueSize)) && Number(queueSize) >= 1
    ? Math.min(2, Number(queueSize))
    : dynamic.queueSize;

  const passThrough = new PassThrough({ highWaterMark });
  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: bucketName,
      Key: key,
      Body: passThrough,
      ContentType: contentType || 'application/zip',
      CacheControl: 'private, no-store, max-age=0',
    },
    partSize: resolvedPartSize,
    queueSize: resolvedQueueSize,
    leavePartsOnError: false,
  });

  const donePromise = upload.done().then((result) => ({
    key,
    bucket: bucketName,
    etag: result?.ETag || null,
    versionId: result?.VersionId || null,
    partSize: resolvedPartSize,
  }));

  const abort = async () => {
    try {
      if (typeof upload.abort === 'function') {
        await upload.abort();
      }
    } catch (abortErr) {
      logger.warn(`S3 multipart abort warning for "${key}": ${abortErr.message}`);
    } finally {
      passThrough.destroy();
    }
  };

  return {
    passThrough,
    donePromise,
    abort,
    key,
    bucket: bucketName,
    partSize: resolvedPartSize,
    queueSize: resolvedQueueSize,
    safeMaxPartBytes: dynamic.safeMaxPartBytes,
  };
};

/**
 * Delete a temporary S3 archive object (plus versionId and noncurrent versions/delete markers when enabled).
 * Returns { deleted, reason } and does NOT claim success on transient S3 failures.
 */
const TEMP_ARCHIVE_PREFIX = 'downloads/temp-archives/';

const deleteTemporaryArchive = async (keyOrUrl, { versionId = null, deleteAllVersions = true, clientOverride = null } = {}) => {
  const objectKey = extractPathFromUrl(keyOrUrl);
  if (!objectKey) {
    return { deleted: false, reason: 'INVALID_STORAGE_REFERENCE' };
  }
  // Defense-in-depth invariant: archive cleanup MUST NEVER delete source videos, exercises, or non-temp keys
  if (!objectKey.startsWith(TEMP_ARCHIVE_PREFIX) || objectKey.includes('..')) {
    return { deleted: false, key: objectKey, reason: 'REFUSED_NON_TEMP_ARCHIVE_KEY' };
  }
  if (!bucketName) {
    return { deleted: false, reason: 'BUCKET_NOT_CONFIGURED' };
  }

  const activeClient = clientOverride || s3Client;
  let deletedVersions = 0;

  try {
    await activeClient.send(
      new DeleteObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        ...(versionId ? { VersionId: versionId } : {}),
      })
    );
    deletedVersions += 1;

    if (deleteAllVersions) {
      try {
        let keyMarker;
        let versionIdMarker;
        let pages = 0;
        const maxPages = 50;

        do {
          const listed = await activeClient.send(
            new ListObjectVersionsCommand({
              Bucket: bucketName,
              Prefix: objectKey,
              MaxKeys: 1000,
              ...(keyMarker ? { KeyMarker: keyMarker } : {}),
              ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
            })
          );

          const matching = [
            ...(Array.isArray(listed?.Versions) ? listed.Versions : []),
            ...(Array.isArray(listed?.DeleteMarkers) ? listed.DeleteMarkers : []),
          ].filter((item) => item && item.Key === objectKey && item.VersionId && item.VersionId !== versionId);

          for (const item of matching) {
            await activeClient.send(
              new DeleteObjectCommand({
                Bucket: bucketName,
                Key: objectKey,
                VersionId: item.VersionId,
              })
            );
            deletedVersions += 1;
          }

          keyMarker = listed?.IsTruncated ? listed.NextKeyMarker : undefined;
          versionIdMarker = listed?.IsTruncated ? listed.NextVersionIdMarker : undefined;
          pages += 1;
        } while (keyMarker && pages < maxPages);
      } catch (verErr) {
        const verStatus = verErr?.$metadata?.httpStatusCode;
        if (verStatus !== 403 && verStatus !== 404 && verErr?.name !== 'AccessDenied') {
          logger.warn(`S3 version cleanup warning for "${objectKey}": ${verErr.message}`);
        }
      }
    }

    return { deleted: true, key: objectKey, deletedVersions };
  } catch (err) {
    const statusCode = err?.$metadata?.httpStatusCode;
    const errName = String(err?.name || err?.Code || '');
    if (statusCode === 404 || errName === 'NoSuchKey' || errName === 'NotFound') {
      return { deleted: true, alreadyMissing: true, key: objectKey, deletedVersions: 0 };
    }
    logger.warn(`Temporary archive deletion failed for "${objectKey}": ${err.message}`);
    return { deleted: false, key: objectKey, reason: err.message || 'S3_DELETE_FAILED' };
  }
};

module.exports = {
  s3Client,
  bucketName,
  uploadToS3,
  uploadFileToS3,
  deleteFromS3,
  extractPathFromUrl,
  getPublicUrl,
  getSignedS3Url,
  getS3ReadUrl,
  getS3ObjectStream,
  headS3Object,
  getSignedS3DownloadUrl,
  createS3MultipartUploadStream,
  calculateDynamicMultipartConfig,
  AWS_S3_MAX_OBJECT_BYTES,
  deleteTemporaryArchive,
  sanitizeContentDispositionFilename,
};
