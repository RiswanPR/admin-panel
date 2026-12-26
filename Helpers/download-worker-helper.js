'use strict';

const archiver = require('archiver');
const crypto = require('crypto');
const os = require('os');
const { Transform } = require('stream');
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const {
  headS3Object,
  getS3ObjectStream,
  createS3MultipartUploadStream,
  deleteTemporaryArchive,
} = require('../config/s3-storage');
const vdocipherHelper = require('./vdocipher-helper');
const sourceHelper = require('./download-source-helper');
const downloadHelper = require('./download-helper');
const adminHelpers = require('./admin-helper');
const auditHelper = require('./audit-helper');
const logger = require('./logger');

const DEFAULT_POLL_INTERVAL_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 10000;
const LEASE_DURATION_MS = 90000;

const WORKER_INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

let pollTimer = null;
let maintenanceTimer = null;
let isShuttingDown = false;
const activeAttemptContexts = new Map();

const safeAudit = async (payload) => {
  try {
    await auditHelper.logAction({ entityType: 'course_download', ...payload });
  } catch {
    // Non-blocking audit hook
  }
};

const sanitizeFailureMessage = (err) => {
  const raw = String(err?.message || err || 'Download worker error').trim();
  // Strip any accidental signed query strings or header strings
  return raw
    .replace(/https?:\/\/[^\s?]+\?[^\s]+/gi, '[URL_REDACTED]')
    .replace(/Apisecret\s+\S+/gi, 'Apisecret [REDACTED]')
    .slice(0, 300);
};

const buildSlotIds = (maxSlots) =>
  Array.from({ length: Math.max(1, maxSlots) }, (_, i) => `worker_slot:${i}`);

const ensureGlobalSlots = async (database, maxSlots) => {
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  const slotIds = buildSlotIds(maxSlots);
  const now = new Date();
  await Promise.all(
    slotIds.map((slotId, index) =>
      controlCol.updateOne(
        { _id: slotId },
        {
          $setOnInsert: {
            type: 'worker_slot',
            slotIndex: index,
            status: 'IDLE',
            ownerToken: null,
            jobId: null,
            attemptId: null,
            leaseExpiresAt: new Date(0),
            updatedAt: now,
          },
        },
        { upsert: true }
      )
    )
  );
  return slotIds;
};

/**
 * Atomically acquire one global concurrency slot across all PM2 workers/instances.
 * Eliminates countDocuments()-then-claim TOCTOU races.
 */
const claimGlobalSlot = async (database, maxSlots, ownerToken, leaseMs = LEASE_DURATION_MS) => {
  const slotIds = await ensureGlobalSlots(database, maxSlots);
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const res = await controlCol.findOneAndUpdate(
    {
      _id: { $in: slotIds },
      $or: [
        { status: 'IDLE' },
        { leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'CLAIMED',
        ownerToken,
        claimedAt: now,
        leaseExpiresAt,
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  const doc = res?.value !== undefined ? res.value : res;
  return doc || null;
};

const releaseGlobalSlot = async (database, slotId, ownerToken) => {
  if (!database || !slotId || !ownerToken) return;
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  await controlCol.findOneAndUpdate(
    { _id: slotId, ownerToken },
    {
      $set: {
        status: 'IDLE',
        ownerToken: null,
        jobId: null,
        attemptId: null,
        leaseExpiresAt: new Date(0),
        updatedAt: new Date(),
      },
    }
  ).catch(() => {});
};

const renewLeaseFenced = async (database, { jobId, attemptId, slotId, ownerToken, leaseMs = LEASE_DURATION_MS }) => {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);

  const [jobRes] = await Promise.all([
    jobsCol.findOneAndUpdate(
      { _id: jobId, status: 'PROCESSING', 'worker.attemptId': attemptId },
      {
        $set: {
          'worker.heartbeatAt': now,
          'worker.leaseExpiresAt': leaseExpiresAt,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    ),
    controlCol.findOneAndUpdate(
      { _id: slotId, ownerToken },
      { $set: { leaseExpiresAt, updatedAt: now } }
    ).catch(() => null),
  ]);

  const jobDoc = jobRes?.value !== undefined ? jobRes.value : jobRes;
  return jobDoc || null;
};

/**
 * Pipe an upstream readable stream into `archiver` while validating integrity and computing SHA-256.
 * Rejects with `midEntryCorrupted: true` if stream errors or terminates before `expectedSizeBytes` AFTER append began.
 */
const appendValidatedEntry = (
  archive,
  upstreamStream,
  archivePath,
  { store = false, expectedSizeBytes = null, signal = null } = {}
) => {
  return new Promise((resolve, reject) => {
    let settled = false;
    let entryStarted = false;
    let bytesRead = 0;
    const hash = crypto.createHash('sha256');

    const cleanup = () => {
      archive.removeListener('entry', onEntry);
      archive.removeListener('error', onArchiveError);
      upstreamStream.removeListener('error', onUpstreamError);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err, midEntryCorrupted = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { upstreamStream.destroy(); } catch {}
      const wrapped = err instanceof Error ? err : new Error(String(err || 'Stream failed'));
      wrapped.midEntryCorrupted = Boolean(midEntryCorrupted);
      reject(wrapped);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        bytesRead,
        sha256: hash.digest('hex'),
      });
    };

    const meter = new Transform({
      highWaterMark: 128 * 1024,
      transform(chunk, encoding, cb) {
        entryStarted = true;
        bytesRead += chunk.length;
        hash.update(chunk);
        cb(null, chunk);
      },
      flush(cb) {
        if (
          Number.isFinite(Number(expectedSizeBytes)) &&
          Number(expectedSizeBytes) > 0 &&
          bytesRead !== Number(expectedSizeBytes)
        ) {
          return cb(new Error(`Upstream entry truncated (${bytesRead}/${expectedSizeBytes} bytes)`));
        }
        cb();
      },
    });

    const onUpstreamError = (err) => {
      fail(err, entryStarted || true);
    };

    const onArchiveError = (err) => {
      fail(err, true);
    };

    let archiveAppended = false;
    let meterFinished = false;

    const tryFinish = () => {
      if (archiveAppended && meterFinished) {
        succeed();
      }
    };

    const onEntry = (entry) => {
      if (entry.name === archivePath) {
        archiveAppended = true;
        tryFinish();
      }
    };

    const onAbort = () => {
      fail(new Error('Job aborted or cancelled'), true);
    };

    meter.on('finish', () => {
      meterFinished = true;
      tryFinish();
    });
    meter.on('error', (err) => fail(err, true));
    upstreamStream.on('error', onUpstreamError);
    archive.on('entry', onEntry);
    archive.on('error', onArchiveError);
    if (signal) {
      if (signal.aborted) {
        return fail(new Error('Job aborted or cancelled'), true);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    upstreamStream.pipe(meter);
    entryStarted = true;
    archive.append(meter, { name: archivePath, store: Boolean(store) });
  });
};

/**
 * Execute a single claimed download job under strict attempt-level fencing.
 */
const processClaimedJob = async (
  database,
  job,
  { attemptId, slotId, ownerToken },
  deps = {}
) => {
  const {
    headFn = headS3Object,
    getStreamFn = getS3ObjectStream,
    createMultipartFn = createS3MultipartUploadStream,
    deleteArchiveFn = deleteTemporaryArchive,
    vdoHelper = vdocipherHelper,
    getAdminByIdFn = adminHelpers.getAdminById,
  } = deps;

  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const limits = downloadHelper.getLimitsConfig();
  const abortController = new AbortController();
  activeAttemptContexts.set(attemptId, { abortController, jobId: job._id });

  const archiveFilename = job.storage?.archiveFilename || 'archive.zip';
  const attemptArchiveKey = `downloads/temp-archives/${String(job._id)}/${attemptId}/${archiveFilename}`;

  // Register attempt key in pendingCleanupKeys BEFORE starting S3 upload
  await jobsCol.updateOne(
    { _id: job._id, status: 'PROCESSING', 'worker.attemptId': attemptId },
    {
      $addToSet: { 'storage.pendingCleanupKeys': attemptArchiveKey },
      $set: { updatedAt: new Date() },
    }
  );

  const actorForAudit = {
    _id: job.requestedBy?.adminId,
    Name: job.requestedBy?.name,
    Email: job.requestedBy?.email,
    role: 'superuser',
  };

  await safeAudit({
    actor: actorForAudit,
    action: 'download.job.start',
    entityId: String(job._id),
    entityName: `${job.courseName} / ${job.chapterTitle}`,
    status: 'success',
    message: `Worker started job ${job.jobCode} (attempt ${job.worker?.attempt || 1})`,
    metadata: {
      adminId: String(job.requestedBy?.adminId || ''),
      adminRole: 'superuser',
      courseId: String(job.courseId),
      chapterId: job.chapterCode,
      classId: job.classId ? String(job.classId) : null,
      downloadType: job.scope === 'class' ? 'class_package' : 'chapter_bulk',
      jobId: String(job._id),
      jobCode: job.jobCode,
      attemptId,
      finalStatus: 'PROCESSING',
    },
  });

  let heartbeatHandle = null;
  let uploadHandle = null;
  let archive = null;
  let fatalReason = null;
  let escalatedForRetry = false;
  const unavailableItems = [];
  const failedItems = [];
  let processedFileCount = 0;
  let processedBytes = 0;

  try {
    // 1. Fetch fresh course/chapter/classes snapshot from DB
    const course = await database.collection(collection.COURSE_COLLECTION).findOne({
      _id: new ObjectId(job.courseId),
    });
    if (!course) {
      throw new Error('Source course no longer exists.');
    }
    const chapter = (course.chapters || []).find((ch) => String(ch.uniqueCode) === String(job.chapterCode));
    if (!chapter) {
      throw new Error('Source chapter no longer exists.');
    }

    const opts = job.options || { includeVideos: true, includeExercises: true, includeThumbnails: false };
    const allClasses = job.scope === 'class'
      ? (chapter.classes || []).filter((c) => String(c._id) === String(job.classId))
      : [...(chapter.classes || [])].sort((a, b) => (a.order || 0) - (b.order || 0));

    if (!allClasses.length) {
      throw new Error('Target class or chapter has no classes remaining.');
    }

    // 2. Heartbeat loop: refreshes lease AND polls cancelRequested + superuser status
    let cancelledDetected = Boolean(job.cancelRequested);
    heartbeatHandle = setInterval(async () => {
      try {
        const renewed = await renewLeaseFenced(database, {
          jobId: job._id,
          attemptId,
          slotId,
          ownerToken,
        });
        if (!renewed || renewed.cancelRequested || isShuttingDown || !downloadHelper.isDownloadsEnabled()) {
          cancelledDetected = Boolean(renewed?.cancelRequested);
          fatalReason = cancelledDetected
            ? 'CANCELLED_BY_ADMIN'
            : (!downloadHelper.isDownloadsEnabled() ? 'FEATURE_FLAG_DISABLED' : 'WORKER_SHUTTING_DOWN');
          abortController.abort();
        }
      } catch {
        // Retry on next tick
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeatHandle.unref === 'function') heartbeatHandle.unref();

    // 3. Setup dynamic S3 multipart upload stream (bounded SDK RAM + unknown/underestimate part escalation)
    const escalatedMinPartBytes = Number(job.worker?.escalatedMinPartBytes) || 0;
    const hasUnknownSizes = (Number(job.stats?.unknownSizeFilesCount) || 0) > 0;
    uploadHandle = createMultipartFn(attemptArchiveKey, 'application/zip', {
      expectedBytes: Number(job.stats?.estimatedBytes) || 0,
      hasUnknownSizes,
      escalatedMinPartBytes,
    });
    const activePartSize = Number(uploadHandle?.partSize) || (16 * 1024 * 1024);
    const safeMaxPartBytes = Number(uploadHandle?.safeMaxPartBytes) || (64 * 1024 * 1024);
    const safePartLimitBytes = activePartSize * 9500;
    archive = archiver('zip', { zlib: { level: 1 }, forceZip64: true });

    let archiveBytesTotal = 0;
    const archiveSha256 = crypto.createHash('sha256');
    const outputCounter = new Transform({
      highWaterMark: 256 * 1024,
      transform(chunk, encoding, cb) {
        archiveBytesTotal += chunk.length;
        if (archiveBytesTotal > safePartLimitBytes) {
          fatalReason = activePartSize < safeMaxPartBytes
            ? 'PART_LIMIT_ESCALATION_NEEDED'
            : 'STORAGE_TECHNICAL_PART_CEILING_EXCEEDED';
          abortController.abort();
          return cb(new Error('Archive exceeded current multipart part window.'));
        }
        archiveSha256.update(chunk);
        cb(null, chunk);
      },
    });

    if (uploadHandle && uploadHandle.donePromise && typeof uploadHandle.donePromise.catch === 'function') {
      uploadHandle.donePromise.catch((upErr) => {
        if (!fatalReason) {
          const msg = String(upErr?.message || '');
          fatalReason = (/exceeded\s+\d+\s+parts/i.test(msg) && activePartSize < safeMaxPartBytes)
            ? 'PART_LIMIT_ESCALATION_NEEDED'
            : `STORAGE_UPLOAD_FAILED: ${sanitizeFailureMessage(upErr)}`;
        }
        abortController.abort();
      });
    }

    archive.on('error', (err) => {
      if (!fatalReason) fatalReason = sanitizeFailureMessage(err);
      abortController.abort();
    });

    outputCounter.on('error', (err) => {
      if (!fatalReason) fatalReason = sanitizeFailureMessage(err);
      abortController.abort();
    });

    if (uploadHandle && uploadHandle.passThrough) {
      uploadHandle.passThrough.on('error', (err) => {
        if (!fatalReason) fatalReason = `STORAGE_STREAM_FAILED: ${sanitizeFailureMessage(err)}`;
        abortController.abort();
      });
    }

    archive.pipe(outputCounter).pipe(uploadHandle.passThrough);

    const courseFolder = sourceHelper.sanitizeZipSegment(course.name, 'Course');
    const chapterNum = String(Number(chapter.order) || 1).padStart(2, '0');
    const chapterFolder = sourceHelper.sanitizeZipSegment(`${chapterNum} - ${chapter.title || chapter.name || 'Chapter'}`, 'Chapter');
    const rootPrefix = `${courseFolder}/${chapterFolder}`;

    const includedEntries = [];
    const classNameSeen = new Set();

    const checkCancelledOrLostFence = async () => {
      if (abortController.signal.aborted || isShuttingDown || !downloadHelper.isDownloadsEnabled()) {
        if (!fatalReason && !downloadHelper.isDownloadsEnabled()) {
          fatalReason = 'FEATURE_FLAG_DISABLED';
        }
        throw new Error(fatalReason || 'Job aborted');
      }
      const current = await jobsCol.findOne(
        { _id: job._id },
        { projection: { status: 1, cancelRequested: 1, 'worker.attemptId': 1 } }
      );
      if (!current || current.status !== 'PROCESSING' || current.worker?.attemptId !== attemptId) {
        fatalReason = 'STALE_WORKER_FENCED';
        abortController.abort();
        throw new Error('Worker lost attempt fence');
      }
      if (current.cancelRequested) {
        cancelledDetected = true;
        fatalReason = 'CANCELLED_BY_ADMIN';
        abortController.abort();
        throw new Error('Cancelled by super administrator');
      }
    };

    const persistProgress = async () => {
      const denom = Math.max(1, Number(job.stats?.availableFileCount) || 1);
      const pct = Math.min(99, Math.round((processedFileCount / denom) * 100));
      await jobsCol.updateOne(
        { _id: job._id, status: 'PROCESSING', 'worker.attemptId': attemptId },
        {
          $set: {
            'stats.processedFileCount': processedFileCount,
            'stats.failedFileCount': failedItems.length,
            'stats.processedBytes': processedBytes,
            'stats.progressPercent': pct,
            updatedAt: new Date(),
          },
        }
      ).catch(() => {});
    };

    // Optional chapter cover
    if (job.scope === 'chapter' && opts.includeThumbnails && chapter.imageName) {
      await checkCancelledOrLostFence();
      const coverSrc = await sourceHelper.resolveS3AssetSource(chapter.imageName, { fallbackExt: '.jpg', headFn });
      if (coverSrc.eligible && coverSrc.storageKey) {
        const s3Res = await getStreamFn(coverSrc.storageKey);
        if (s3Res && s3Res.stream) {
          const entryPath = `${rootPrefix}/chapter-cover${coverSrc.ext}`;
          const { bytesRead, sha256 } = await appendValidatedEntry(archive, s3Res.stream, entryPath, {
            store: false,
            expectedSizeBytes: s3Res.contentLength ?? coverSrc.sizeBytes,
            signal: abortController.signal,
          });
          processedFileCount += 1;
          processedBytes += bytesRead;
          includedEntries.push({ archivePath: entryPath, assetType: 'chapter_cover', sizeBytes: bytesRead, sha256 });
        } else {
          failedItems.push({ classId: null, assetType: 'chapter_cover', reason: 'S3_STREAM_OPEN_FAILED' });
        }
      } else {
        unavailableItems.push({ classId: null, assetType: 'chapter_cover', reason: coverSrc.reason });
      }
    }

    // 4. Sequentially iterate classes & assets
    for (let idx = 0; idx < allClasses.length; idx++) {
      await checkCancelledOrLostFence();
      const cls = allClasses[idx];
      const classPrefixNum = String(idx + 1).padStart(2, '0');
      const classFolder = sourceHelper.dedupeEntryName(
        classNameSeen,
        `${classPrefixNum} - ${sourceHelper.sanitizeZipSegment(cls.title, 'Class')}`
      );
      const classPath = `${rootPrefix}/${classFolder}`;

      if (opts.includeThumbnails && cls.thumbnail) {
        await checkCancelledOrLostFence();
        const thumbSrc = await sourceHelper.resolveS3AssetSource(cls.thumbnail, { fallbackExt: '.jpg', headFn });
        if (thumbSrc.eligible && thumbSrc.storageKey) {
          const s3Res = await getStreamFn(thumbSrc.storageKey);
          if (s3Res && s3Res.stream) {
            const entryPath = `${classPath}/thumbnail${thumbSrc.ext}`;
            const { bytesRead, sha256 } = await appendValidatedEntry(archive, s3Res.stream, entryPath, {
              store: false,
              expectedSizeBytes: s3Res.contentLength ?? thumbSrc.sizeBytes,
              signal: abortController.signal,
            });
            processedFileCount += 1;
            processedBytes += bytesRead;
            includedEntries.push({ classId: String(cls._id), archivePath: entryPath, assetType: 'thumbnail', sizeBytes: bytesRead, sha256 });
            await persistProgress();
          } else {
            failedItems.push({ classId: String(cls._id), classTitle: cls.title, assetType: 'thumbnail', reason: 'S3_STREAM_OPEN_FAILED' });
          }
        }
      }

      if (opts.includeVideos) {
        await checkCancelledOrLostFence();
        const vidSrc = await sourceHelper.resolveClassVideoSource(cls, {
          courseType: course.type || 'recording',
          probeProvider: true,
          verifyExportLink: false,
          headFn,
          vdoHelper,
        });

        if (vidSrc.eligible && vidSrc.storageKey) {
          const s3Res = await getStreamFn(vidSrc.storageKey);
          if (!s3Res || !s3Res.stream) {
            failedItems.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'video',
              provider: vidSrc.provider || 's3',
              reason: 'S3_STREAM_OPEN_FAILED',
              reasonCode: 'S3_STREAM_OPEN_FAILED',
              message: 'Unable to open S3 object stream.',
            });
          } else {
            const ext = vidSrc.ext || '.mp4';
            const entryPath = `${classPath}/video${ext}`;
            const { bytesRead, sha256 } = await appendValidatedEntry(archive, s3Res.stream, entryPath, {
              store: true, // Do NOT waste CPU compressing MP4/MOV
              expectedSizeBytes: s3Res.contentLength ?? vidSrc.sizeBytes,
              signal: abortController.signal,
            });
            processedFileCount += 1;
            processedBytes += bytesRead;
            includedEntries.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'video',
              provider: vidSrc.provider,
              archivePath: entryPath,
              sizeBytes: bytesRead,
              sha256,
            });
            await persistProgress();
          }
        } else if (vidSrc.eligible && vidSrc.provider === 'vdocipher' && vidSrc.videoId) {
          const vdoRes = typeof vdoHelper.getVideoDownloadStreamWithDiagnostics === 'function'
            ? await vdoHelper.getVideoDownloadStreamWithDiagnostics(vidSrc.videoId, { fileIdOverride: vidSrc.vdoFileId })
            : await vdoHelper.getVideoDownloadStream(vidSrc.videoId);
          if (!vdoRes || !vdoRes.stream) {
            const failReason = vdoRes?.reason || 'PROVIDER_STREAM_OPEN_FAILED';
            failedItems.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'video',
              provider: 'vdocipher',
              reason: failReason,
              reasonCode: failReason,
              statusCode: vdoRes?.diagnostics?.statusCode ?? null,
              redirectHostname: vdoRes?.diagnostics?.redirectHostname || null,
              message: downloadHelper.describeReason(failReason, 'vdocipher'),
            });
          } else {
            const ext = vdoRes.ext || vidSrc.ext || '.mp4';
            const entryPath = `${classPath}/video${ext}`;
            const { bytesRead, sha256 } = await appendValidatedEntry(archive, vdoRes.stream, entryPath, {
              store: true,
              expectedSizeBytes: vdoRes.contentLength ?? vidSrc.sizeBytes,
              signal: abortController.signal,
            });
            processedFileCount += 1;
            processedBytes += bytesRead;
            includedEntries.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'video',
              provider: 'vdocipher',
              archivePath: entryPath,
              sizeBytes: bytesRead,
              sha256,
            });
            await persistProgress();
          }
        } else {
          unavailableItems.push({
            classId: String(cls._id),
            classTitle: cls.title,
            assetType: 'video',
            provider: vidSrc.provider || cls.videoSource || 'unknown',
            reasonCode: vidSrc.reason || 'UNAVAILABLE',
            message: downloadHelper.describeReason(vidSrc.reason, vidSrc.provider),
          });
          // Small explanatory note inside folder (never contains secrets/URLs)
          const noteBuf = Buffer.from(
            `Class: ${cls.title || 'Untitled'}\nStatus: UNAVAILABLE\nReason: ${vidSrc.reason || 'UNAVAILABLE'}\nDetails: ${downloadHelper.describeReason(vidSrc.reason, vidSrc.provider)}\n`,
            'utf8'
          );
          archive.append(noteBuf, { name: `${classPath}/video-unavailable.txt`, store: false });
        }
      }

      if (opts.includeExercises) {
        const exercises = [...(cls.exercises || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
        const exSeen = new Set();
        for (let exIdx = 0; exIdx < exercises.length; exIdx++) {
          await checkCancelledOrLostFence();
          const ex = exercises[exIdx];
          const fallbackExt = ex.type === 'excel' ? '.xlsx' : (ex.type === 'autocad' ? '.dwg' : (ex.type === 'zip' ? '.zip' : '.pdf'));
          const exSrc = await sourceHelper.resolveS3AssetSource(ex.file, {
            fallbackExt,
            storedSizeBytes: ex.sizeBytes ?? null,
            headFn,
          });
          if (!exSrc.eligible || !exSrc.storageKey) {
            unavailableItems.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'exercise',
              assetTitle: ex.title || 'Exercise',
              reasonCode: exSrc.reason || 'S3_OBJECT_MISSING',
              message: downloadHelper.describeReason(exSrc.reason, 's3'),
            });
            continue;
          }

          const s3Res = await getStreamFn(exSrc.storageKey);
          if (!s3Res || !s3Res.stream) {
            failedItems.push({
              classId: String(cls._id),
              classTitle: cls.title,
              assetType: 'exercise',
              assetTitle: ex.title || 'Exercise',
              reason: 'S3_STREAM_OPEN_FAILED',
            });
            continue;
          }

          const exNum = String(exIdx + 1).padStart(2, '0');
          const baseEx = `${exNum} - ${sourceHelper.sanitizeZipSegment(ex.title, 'Exercise')}`;
          const safeExName = sourceHelper.dedupeEntryName(exSeen, baseEx, exSrc.ext || fallbackExt);
          const entryPath = `${classPath}/exercises/${safeExName}`;
          const isCompressed = (exSrc.ext || fallbackExt) === '.zip';

          const { bytesRead, sha256 } = await appendValidatedEntry(archive, s3Res.stream, entryPath, {
            store: isCompressed,
            expectedSizeBytes: s3Res.contentLength ?? exSrc.sizeBytes,
            signal: abortController.signal,
          });
          processedFileCount += 1;
          processedBytes += bytesRead;
          includedEntries.push({
            classId: String(cls._id),
            classTitle: cls.title,
            assetType: 'exercise',
            assetTitle: ex.title,
            archivePath: entryPath,
            sizeBytes: bytesRead,
            sha256,
          });
          await persistProgress();
        }
      }
    }

    // Never publish empty archive when zero real assets were packaged
    if (includedEntries.length === 0) {
      const topReason = failedItems[0]?.reasonCode || failedItems[0]?.reason || unavailableItems[0]?.reasonCode || '';
      fatalReason = topReason ? `NO_FILES_INCLUDED (${topReason})` : 'NO_FILES_INCLUDED';
      await uploadHandle.abort();
      try { archive.abort(); } catch {}
      throw new Error('Zero files could be included in archive.');
    }

    // 5. Re-verify requester is STILL an active superuser before finalizing archive!
    const liveRequester = await getAdminByIdFn(job.requestedBy?.adminId);
    if (!liveRequester || liveRequester.role !== 'superuser' || (liveRequester.status && liveRequester.status !== 'active')) {
      fatalReason = 'REQUESTER_PRIVILEGE_REVOKED';
      await uploadHandle.abort();
      try { archive.abort(); } catch {}
      throw new Error('Superuser privileges revoked prior to archive completion.');
    }

    await checkCancelledOrLostFence();

    // 6. Write complete manifest.json inside archive root folder
    const finalStatus = (unavailableItems.length > 0 || failedItems.length > 0) ? 'PARTIAL' : 'COMPLETED';
    const manifestDoc = {
      manifestVersion: '2.0',
      generatedAt: new Date().toISOString(),
      jobCode: job.jobCode,
      jobId: String(job._id),
      scope: job.scope,
      status: finalStatus,
      course: { id: String(course._id), name: course.name, type: course.type },
      chapter: { uniqueCode: chapter.uniqueCode, title: chapter.title || chapter.name },
      stats: {
        totalClasses: allClasses.length,
        includedFiles: includedEntries.length,
        unavailableFiles: unavailableItems.length,
        failedFiles: failedItems.length,
        totalUncompressedBytes: processedBytes,
      },
      includedFiles: includedEntries,
      unavailableFiles: unavailableItems,
      failedFiles: failedItems,
    };

    archive.append(Buffer.from(JSON.stringify(manifestDoc, null, 2), 'utf8'), {
      name: `${rootPrefix}/manifest.json`,
      store: false,
    });

    await archive.finalize();
    const uploadMeta = await uploadHandle.donePromise;

    const completedAt = new Date();
    const expiresAt = new Date(completedAt.getTime() + limits.archiveTtlHours * 3600 * 1000);
    const finalArchiveSha = archiveSha256.digest('hex');

    // 7. Fenced completion transition
    const completionRes = await jobsCol.findOneAndUpdate(
      { _id: job._id, status: 'PROCESSING', 'worker.attemptId': attemptId },
      {
        $set: {
          status: finalStatus,
          completedAt,
          expiresAt,
          updatedAt: completedAt,
          'stats.processedFileCount': processedFileCount,
          'stats.failedFileCount': failedItems.length,
          'stats.unavailableFileCount': unavailableItems.length,
          'stats.processedBytes': processedBytes,
          'stats.archiveSizeBytes': archiveBytesTotal,
          'stats.progressPercent': 100,
          unavailableItemsPreview: unavailableItems.slice(0, 50),
          failedItemsPreview: failedItems.slice(0, 50),
          'storage.archiveKey': attemptArchiveKey,
          'storage.archiveVersionId': uploadMeta?.versionId || null,
          'storage.sha256': finalArchiveSha,
          'worker.leaseExpiresAt': null,
        },
        $pull: { 'storage.pendingCleanupKeys': attemptArchiveKey },
      },
      { returnDocument: 'after' }
    );

    const finalized = completionRes?.value !== undefined ? completionRes.value : completionRes;
    if (!finalized) {
      // Lost fence right at finish line: delete orphaned S3 object so nothing leaks
      await deleteArchiveFn(attemptArchiveKey).catch(() => {});
      return { status: 'FENCED' };
    }

    await safeAudit({
      actor: actorForAudit,
      action: finalStatus === 'PARTIAL' ? 'download.job.partial' : 'download.job.complete',
      entityId: String(job._id),
      entityName: `${job.courseName} / ${job.chapterTitle}`,
      status: 'success',
      message: `Job ${job.jobCode} finished with status ${finalStatus} (${includedEntries.length} files, ${archiveBytesTotal} bytes)`,
      metadata: {
        adminId: String(job.requestedBy?.adminId || ''),
        adminRole: 'superuser',
        courseId: String(job.courseId),
        chapterId: job.chapterCode,
        classId: job.classId ? String(job.classId) : null,
        downloadType: job.scope === 'class' ? 'class_package' : 'chapter_bulk',
        jobId: String(job._id),
        jobCode: job.jobCode,
        requestedFileCount: job.stats?.requestedFileCount ?? 0,
        availableFileCount: includedEntries.length,
        unavailableFileCount: unavailableItems.length,
        failedFileCount: failedItems.length,
        archiveSizeBytes: archiveBytesTotal,
        requestedAt: job.createdAt,
        completedAt,
        finalStatus,
      },
    });

    return { status: finalStatus, archiveKey: attemptArchiveKey, archiveSizeBytes: archiveBytesTotal, sha256: finalArchiveSha };
  } catch (err) {
    if (heartbeatHandle) clearInterval(heartbeatHandle);
    try { if (archive) archive.abort(); } catch {}
    if (uploadHandle) await uploadHandle.abort().catch(() => {});

    // Always try deleting partial/aborted S3 artifact cleanly
    const delAttempt = await deleteArchiveFn(attemptArchiveKey).catch(() => ({ deleted: false }));

    const isCancelled = fatalReason === 'CANCELLED_BY_ADMIN';
    const isFenced = fatalReason === 'STALE_WORKER_FENCED';
    const escalationsUsed = Number(job.worker?.partEscalations || 0);
    const shouldEscalate = fatalReason === 'PART_LIMIT_ESCALATION_NEEDED' && escalationsUsed < 2 && !isShuttingDown;
    const targetStatus = shouldEscalate ? 'QUEUED' : (isCancelled ? 'CANCELLED' : 'FAILED');
    const cleanReason = fatalReason || sanitizeFailureMessage(err);
    const now = new Date();

    if (!isFenced && shouldEscalate) {
      const nextPartBytes = Math.min(
        Number(uploadHandle?.safeMaxPartBytes) || (64 * 1024 * 1024),
        (Number(uploadHandle?.partSize) || (16 * 1024 * 1024)) * 2
      );
      const escOps = {
        $set: {
          status: 'QUEUED',
          failureReason: null,
          updatedAt: now,
          'worker.attemptId': null,
          'worker.slotId': null,
          'worker.leaseExpiresAt': null,
          'worker.escalatedMinPartBytes': nextPartBytes,
        },
        $inc: { 'worker.partEscalations': 1 },
      };
      if (delAttempt?.deleted) {
        escOps.$pull = { 'storage.pendingCleanupKeys': attemptArchiveKey };
      }
      await jobsCol.findOneAndUpdate(
        { _id: job._id, status: 'PROCESSING', 'worker.attemptId': attemptId },
        escOps
      ).catch(() => {});
      escalatedForRetry = true;
      return { status: 'ESCALATED_REQUEUED', escalatedMinPartBytes: nextPartBytes };
    }

    if (!isFenced) {
      const updateOps = {
        $set: {
          status: targetStatus,
          failureReason: isCancelled ? 'Cancelled by super administrator.' : cleanReason,
          completedAt: now,
          updatedAt: now,
          'stats.processedFileCount': processedFileCount,
          'stats.failedFileCount': failedItems.length,
          'stats.unavailableFileCount': unavailableItems.length,
          'stats.processedBytes': processedBytes,
          unavailableItemsPreview: unavailableItems.slice(0, 50),
          failedItemsPreview: failedItems.slice(0, 50),
          'worker.leaseExpiresAt': null,
        },
      };
      if (delAttempt?.deleted) {
        updateOps.$pull = { 'storage.pendingCleanupKeys': attemptArchiveKey };
      }

      await jobsCol.findOneAndUpdate(
        { _id: job._id, status: 'PROCESSING', 'worker.attemptId': attemptId },
        updateOps
      ).catch(() => {});

      await safeAudit({
        actor: actorForAudit,
        action: isCancelled ? 'download.job.cancel' : 'download.job.fail',
        entityId: String(job._id),
        entityName: `${job.courseName} / ${job.chapterTitle}`,
        status: isCancelled ? 'success' : 'failed',
        message: `Job ${job.jobCode} ${targetStatus.toLowerCase()}: ${cleanReason}`,
        metadata: {
          adminId: String(job.requestedBy?.adminId || ''),
          adminRole: 'superuser',
          courseId: String(job.courseId),
          chapterId: job.chapterCode,
          jobId: String(job._id),
          jobCode: job.jobCode,
          finalStatus: targetStatus,
          failureReason: cleanReason,
        },
      });
    }

    return { status: isFenced ? 'FENCED' : targetStatus, reason: cleanReason };
  } finally {
    if (heartbeatHandle) clearInterval(heartbeatHandle);
    activeAttemptContexts.delete(attemptId);
    if (!escalatedForRetry) {
      await downloadHelper.releasePerAdminQuotaSlot(database, job.requestedBy?.adminId, job._id);
    }
  }
};

/**
 * Claim and run at most ONE queued job using atomic global slot semaphore + atomic job claim.
 */
const pollAndProcessNextJob = async (deps = {}) => {
  if (isShuttingDown || !downloadHelper.isDownloadsEnabled()) {
    return { processed: false, reason: isShuttingDown ? 'shutting_down' : 'feature_disabled' };
  }

  const database = deps.database || db.get();
  if (!database) {
    return { processed: false, reason: 'db_unavailable' };
  }

  const limits = downloadHelper.getLimitsConfig();
  const ownerToken = `${WORKER_INSTANCE_ID}:${crypto.randomBytes(4).toString('hex')}`;
  const slot = await claimGlobalSlot(database, limits.maxGlobalJobs, ownerToken, LEASE_DURATION_MS);
  if (!slot) {
    return { processed: false, reason: 'global_concurrency_full' };
  }

  const attemptId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);
  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);

  let claimedJob = null;
  try {
    const claimRes = await jobsCol.findOneAndUpdate(
      { status: 'QUEUED' },
      {
        $set: {
          status: 'PROCESSING',
          cancelRequested: false,
          startedAt: now,
          'worker.attemptId': attemptId,
          'worker.slotId': slot._id,
          'worker.pid': process.pid,
          'worker.claimedAt': now,
          'worker.heartbeatAt': now,
          'worker.leaseExpiresAt': leaseExpiresAt,
          updatedAt: now,
        },
        $inc: { 'worker.attempt': 1 },
      },
      { sort: { createdAt: 1 }, returnDocument: 'after' }
    );
    claimedJob = claimRes?.value !== undefined ? claimRes.value : claimRes;

    if (!claimedJob) {
      await releaseGlobalSlot(database, slot._id, ownerToken);
      return { processed: false, reason: 'queue_empty' };
    }

    // Store jobId onto slot metadata for observability
    await database.collection(collection.DOWNLOAD_CONTROL_COLLECTION).updateOne(
      { _id: slot._id, ownerToken },
      { $set: { jobId: claimedJob._id, attemptId } }
    ).catch(() => {});

    const outcome = await processClaimedJob(database, claimedJob, {
      attemptId,
      slotId: slot._id,
      ownerToken,
    }, deps);

    return { processed: true, jobId: String(claimedJob._id), ...outcome };
  } finally {
    await releaseGlobalSlot(database, slot._id, ownerToken);
  }
};

/**
 * Recover stale PROCESSING jobs (expired worker lease) & clean up expired/aborted S3 objects idempotently.
 * Safe to run even when ENABLE_SUPERADMIN_DOWNLOADS=false.
 */
const runDownloadMaintenanceCycle = async ({
  database = db.get(),
  deleteArchiveFn = deleteTemporaryArchive,
  now = new Date(),
  limit = 100,
} = {}) => {
  if (!database) return { skipped: true, reason: 'db_unavailable' };

  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const summary = {
    recoveredStaleJobs: 0,
    expiredCleanedJobs: 0,
    pendingKeysCleaned: 0,
    cleanupFailures: 0,
  };

  // 1. Reap stale PROCESSING jobs whose worker lease expired
  const staleJobs = await jobsCol
    .find({ status: 'PROCESSING', 'worker.leaseExpiresAt': { $lt: now } })
    .limit(limit)
    .toArray();

  for (const job of staleJobs) {
    const staleAttemptId = job.worker?.attemptId;
    const reapRes = await jobsCol.findOneAndUpdate(
      { _id: job._id, status: 'PROCESSING', 'worker.attemptId': staleAttemptId },
      {
        $set: {
          status: 'FAILED',
          failureReason: 'Worker lease expired after unexpected interruption. Retry to rebuild.',
          completedAt: now,
          updatedAt: now,
          'worker.leaseExpiresAt': null,
        },
      },
      { returnDocument: 'after' }
    );
    const reaped = reapRes?.value !== undefined ? reapRes.value : reapRes;
    if (reaped) {
      summary.recoveredStaleJobs += 1;
      await downloadHelper.releasePerAdminQuotaSlot(database, job.requestedBy?.adminId, job._id);
      await safeAudit({
        actor: {
          _id: job.requestedBy?.adminId,
          Name: job.requestedBy?.name,
          Email: job.requestedBy?.email,
          role: 'superuser',
        },
        action: 'download.job.fail',
        entityId: String(job._id),
        entityName: `${job.courseName} / ${job.chapterTitle}`,
        status: 'failed',
        message: `Recovered stale worker lease for job ${job.jobCode}`,
        metadata: {
          adminId: String(job.requestedBy?.adminId || ''),
          adminRole: 'superuser',
          jobId: String(job._id),
          jobCode: job.jobCode,
          finalStatus: 'FAILED',
          failureReason: 'WORKER_LEASE_EXPIRED',
        },
      });
    }
  }

  // 2. Clean up expired COMPLETED / PARTIAL temporary S3 archives
  const expiredJobs = await jobsCol
    .find({ status: { $in: ['COMPLETED', 'PARTIAL'] }, expiresAt: { $lte: now } })
    .limit(limit)
    .toArray();

  for (const job of expiredJobs) {
    const archiveKey = job.storage?.archiveKey;
    const archiveVersionId = job.storage?.archiveVersionId || null;
    let delRes = { deleted: true };
    if (archiveKey) {
      delRes = await deleteArchiveFn(archiveKey, { versionId: archiveVersionId, deleteAllVersions: true });
    }

    if (delRes && delRes.deleted) {
      await jobsCol.updateOne(
        { _id: job._id, status: { $in: ['COMPLETED', 'PARTIAL'] } },
        {
          $set: {
            status: 'EXPIRED',
            cleanedAt: now,
            updatedAt: now,
            lastCleanupError: null,
          },
        }
      );
      summary.expiredCleanedJobs += 1;
      await safeAudit({
        actor: {
          _id: job.requestedBy?.adminId,
          Name: job.requestedBy?.name,
          Email: job.requestedBy?.email,
          role: 'superuser',
        },
        action: 'download.job.expired',
        entityId: String(job._id),
        entityName: `${job.courseName} / ${job.chapterTitle}`,
        status: 'success',
        message: `Expired temporary archive cleaned for job ${job.jobCode}`,
        metadata: {
          adminId: String(job.requestedBy?.adminId || ''),
          adminRole: 'superuser',
          jobId: String(job._id),
          jobCode: job.jobCode,
          archiveSizeBytes: job.stats?.archiveSizeBytes ?? null,
          finalStatus: 'EXPIRED',
        },
      });
    } else {
      // Explicitly DO NOT mark EXPIRED / cleaned if S3 deletion failed!
      summary.cleanupFailures += 1;
      const errMsg = delRes?.reason || 'S3 deletion failed';
      await jobsCol.updateOne(
        { _id: job._id },
        {
          $inc: { cleanupAttempts: 1 },
          $set: { lastCleanupError: errMsg, updatedAt: now },
        }
      );
      await safeAudit({
        actor: {
          _id: job.requestedBy?.adminId,
          Name: job.requestedBy?.name,
          Email: job.requestedBy?.email,
          role: 'superuser',
        },
        action: 'download.cleanup.fail',
        entityId: String(job._id),
        entityName: `${job.courseName} / ${job.chapterTitle}`,
        status: 'failed',
        message: `Failed cleaning expired archive for job ${job.jobCode}: ${errMsg}`,
        metadata: {
          adminId: String(job.requestedBy?.adminId || ''),
          adminRole: 'superuser',
          jobId: String(job._id),
          jobCode: job.jobCode,
          failureReason: errMsg,
        },
      });
    }
  }

  // 3. Clean lingering pendingCleanupKeys on FAILED/CANCELLED/EXPIRED jobs
  const dirtyJobs = await jobsCol
    .find({
      status: { $in: ['FAILED', 'CANCELLED', 'EXPIRED'] },
      'storage.pendingCleanupKeys.0': { $exists: true },
    })
    .limit(limit)
    .toArray();

  for (const job of dirtyJobs) {
    const keys = Array.isArray(job.storage?.pendingCleanupKeys) ? job.storage.pendingCleanupKeys : [];
    for (const key of keys) {
      const delRes = await deleteArchiveFn(key, { deleteAllVersions: true });
      if (delRes && delRes.deleted) {
        await jobsCol.updateOne(
          { _id: job._id },
          { $pull: { 'storage.pendingCleanupKeys': key }, $set: { updatedAt: now } }
        );
        summary.pendingKeysCleaned += 1;
      } else {
        summary.cleanupFailures += 1;
        await jobsCol.updateOne(
          { _id: job._id },
          {
            $inc: { cleanupAttempts: 1 },
            $set: { lastCleanupError: delRes?.reason || 'S3_CLEANUP_FAILED', updatedAt: now },
          }
        );
      }
    }
  }

  // 4. Reconcile orphaned admin_quota slots caused by crash between quota reservation and job insert
  summary.reconciledAdminQuotas = 0;
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  const quotaDocs = await controlCol
    .find({ type: 'admin_quota', activeCount: { $gt: 0 } })
    .limit(limit)
    .toArray();
  const orphanGraceCutoff = new Date(now.getTime() - 30 * 1000);

  for (const qDoc of quotaDocs) {
    const trackedIds = Array.isArray(qDoc.activeJobIds) ? qDoc.activeJobIds : [];
    const trackedObjIds = trackedIds.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : null)).filter(Boolean);
    const liveJobs = trackedObjIds.length
      ? await jobsCol
          .find({ _id: { $in: trackedObjIds }, status: { $in: ['QUEUED', 'PROCESSING'] } }, { projection: { _id: 1 } })
          .toArray()
      : [];
    const liveSet = new Set(liveJobs.map((j) => String(j._id)));

    const missingIds = trackedIds.filter((id) => !liveSet.has(String(id)));
    if (missingIds.length === 0 && qDoc.activeCount === liveSet.size) continue;

    // Only reap entries missing from download_jobs if the quota doc itself isn't in a sub-30s mid-insert window
    const updatedRecently = qDoc.updatedAt && new Date(qDoc.updatedAt) > orphanGraceCutoff;
    if (missingIds.length > 0 && updatedRecently) continue;

    const validIds = trackedIds.filter((id) => liveSet.has(String(id)));
    await controlCol.updateOne(
      { _id: qDoc._id, updatedAt: qDoc.updatedAt },
      {
        $set: {
          activeJobIds: validIds,
          activeCount: validIds.length,
          updatedAt: now,
        },
      }
    );
    summary.reconciledAdminQuotas += 1;
  }

  return summary;
};

const nudgeWorker = () => {
  if (!downloadHelper.isDownloadsEnabled() || isShuttingDown) return;
  setImmediate(() => {
    pollAndProcessNextJob().catch((err) => {
      logger.warn(`[DownloadWorker] Poller tick warning: ${err.message}`);
    });
  });
};

const startDownloadWorkerLoop = ({ pollMs = DEFAULT_POLL_INTERVAL_MS } = {}) => {
  isShuttingDown = false;
  if (!pollTimer && downloadHelper.isDownloadsEnabled()) {
    pollTimer = setInterval(() => {
      pollAndProcessNextJob().catch((err) => {
        logger.warn(`[DownloadWorker] Poll interval warning: ${err.message}`);
      });
    }, Math.max(2000, Number(pollMs) || DEFAULT_POLL_INTERVAL_MS));
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  if (!maintenanceTimer) {
    maintenanceTimer = setInterval(() => {
      runDownloadMaintenanceCycle().catch((err) => {
        logger.warn(`[DownloadWorker] Maintenance warning: ${err.message}`);
      });
    }, 15 * 60 * 1000);
    if (typeof maintenanceTimer.unref === 'function') maintenanceTimer.unref();
  }
};

const stopDownloadWorkerLoop = async () => {
  isShuttingDown = true;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  for (const [, ctx] of activeAttemptContexts) {
    try { ctx.abortController.abort(); } catch {}
  }
};

module.exports = {
  LEASE_DURATION_MS,
  claimGlobalSlot,
  releaseGlobalSlot,
  renewLeaseFenced,
  appendValidatedEntry,
  processClaimedJob,
  pollAndProcessNextJob,
  runDownloadMaintenanceCycle,
  nudgeWorker,
  startDownloadWorkerLoop,
  stopDownloadWorkerLoop,
};
