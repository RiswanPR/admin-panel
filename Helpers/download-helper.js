'use strict';

const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const {
  headS3Object,
  getSignedS3DownloadUrl,
  deleteTemporaryArchive,
} = require('../config/s3-storage');
const vdocipherHelper = require('./vdocipher-helper');
const sourceHelper = require('./download-source-helper');
const auditHelper = require('./audit-helper');
const adminHelpers = require('./admin-helper');
const { normalizePagination, buildPaginationMeta } = require('./pagination-helper');

const VALID_JOB_STATUSES = new Set([
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

const MAX_VDOCIPHER_PREFLIGHT_PROBES = 25;
const MAX_INLINE_UNAVAILABLE_ITEMS = 200;
const MAX_JOB_RETRY_ATTEMPTS = 3;

const isDownloadsEnabled = () =>
  String(process.env.ENABLE_SUPERADMIN_DOWNLOADS || 'false').trim().toLowerCase() === 'true';

const getLimitsConfig = () => ({
  maxGlobalJobs: Math.max(1, Number(process.env.MAX_GLOBAL_DOWNLOAD_JOBS) || 1),
  maxPerAdminActiveJobs: Math.max(1, Number(process.env.MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS) || 2),
  archiveTtlHours: Math.max(1, Number(process.env.DOWNLOAD_ARCHIVE_TTL_HOURS) || 24),
  signedUrlTtlSeconds: Math.max(30, Math.min(900, Number(process.env.DOWNLOAD_SIGNED_URL_TTL_SECONDS) || 120)),
  archiveVdoOriginals: String(process.env.ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3 || 'false').trim().toLowerCase() === 'true',
});

const formatBytesHuman = (bytes) => {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return 'Unknown';
  if (num === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
  const val = num / Math.pow(1024, idx);
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
};

const parseBool = (val, defaultVal = true) => {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return defaultVal;
};

const mapWithConcurrency = async (items, limit, workerFn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
};

const safeLogDownloadAudit = async ({ actor, req, action, entityType = 'course_download', entityId = '', entityName = '', status = 'success', message = '', metadata = {} }) => {
  try {
    await auditHelper.logAction({
      actor,
      req,
      action,
      entityType,
      entityId,
      entityName,
      status,
      message,
      metadata,
    });
  } catch {
    // Non-blocking audit hook
  }
};

const getHierarchyOrThrow = async ({ courseId, chapterCode, classId = null, scope = 'chapter', database = db.get() }) => {
  const cleanChapter = String(chapterCode || '').trim();
  if (!ObjectId.isValid(courseId)) {
    const err = new Error('Invalid course identifier.');
    err.statusCode = 400;
    throw err;
  }
  if (!cleanChapter || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanChapter)) {
    const err = new Error('Invalid chapter identifier.');
    err.statusCode = 400;
    throw err;
  }

  const course = await database
    .collection(collection.COURSE_COLLECTION)
    .findOne({ _id: new ObjectId(courseId) });

  if (!course) {
    const err = new Error('Course not found.');
    err.statusCode = 404;
    throw err;
  }

  const chapter = (course.chapters || []).find((ch) => String(ch.uniqueCode) === cleanChapter);
  if (!chapter) {
    const err = new Error('Chapter not found in specified course.');
    err.statusCode = 404;
    throw err;
  }

  let targetClass = null;
  if (scope === 'class') {
    if (!classId || !ObjectId.isValid(classId)) {
      const err = new Error('Invalid class identifier.');
      err.statusCode = 400;
      throw err;
    }
    targetClass = (chapter.classes || []).find((c) => String(c._id) === String(classId));
    if (!targetClass) {
      const err = new Error('Class not found in specified chapter.');
      err.statusCode = 404;
      throw err;
    }
  }

  return { course, chapter, targetClass };
};

/**
 * Evaluate download eligibility and sizes for a class or chapter without leaking internal storage keys.
 */
const buildDownloadPreflight = async (
  {
    scope = 'chapter',
    courseId,
    chapterCode,
    classId = null,
    includeVideos = true,
    includeExercises = true,
    includeThumbnails = false,
  },
  {
    headFn = headS3Object,
    vdoHelper = vdocipherHelper,
    database = db.get(),
  } = {}
) => {
  const normalizedScope = String(scope || 'chapter').trim().toLowerCase() === 'class' ? 'class' : 'chapter';
  const opts = {
    includeVideos: parseBool(includeVideos, true),
    includeExercises: parseBool(includeExercises, true),
    includeThumbnails: parseBool(includeThumbnails, false),
  };

  const { course, chapter, targetClass } = await getHierarchyOrThrow({
    courseId,
    chapterCode,
    classId,
    scope: normalizedScope,
    database,
  });

  const limits = getLimitsConfig();
  const classes = normalizedScope === 'class'
    ? [targetClass]
    : [...(chapter.classes || [])].sort((a, b) => (a.order || 0) - (b.order || 0));

  let vdoProbesUsed = 0;
  let requestedFiles = 0;
  let availableFiles = 0;
  let unavailableFiles = 0;
  let knownEstimatedBytes = 0;
  let unknownSizeFilesCount = 0;
  const unavailableItems = [];

  // Optional chapter cover thumbnail when in chapter scope
  let chapterCoverMeta = null;
  if (normalizedScope === 'chapter' && opts.includeThumbnails && chapter.imageName) {
    requestedFiles += 1;
    const coverRes = await sourceHelper.resolveS3AssetSource(chapter.imageName, {
      fallbackExt: '.jpg',
      fallbackMime: 'image/jpeg',
      headFn,
    });
    if (coverRes.eligible) {
      availableFiles += 1;
      if (Number.isFinite(coverRes.sizeBytes)) knownEstimatedBytes += coverRes.sizeBytes;
      else unknownSizeFilesCount += 1;
      chapterCoverMeta = { eligible: true, sizeBytes: coverRes.sizeBytes, ext: coverRes.ext };
    } else {
      unavailableFiles += 1;
      chapterCoverMeta = { eligible: false, reason: coverRes.reason };
      unavailableItems.push({
        classId: null,
        classTitle: chapter.title || 'Chapter Cover',
        assetType: 'chapter_cover',
        reasonCode: coverRes.reason,
        message: 'Chapter cover image could not be located in storage.',
      });
    }
  }

  const resolvedClasses = await mapWithConcurrency(classes, 6, async (cls) => {
    const classEntry = {
      classId: String(cls._id),
      title: cls.title || 'Untitled Class',
      order: Number(cls.order) || 0,
      video: null,
      exercises: [],
      thumbnail: null,
    };

    if (opts.includeVideos) {
      requestedFiles += 1;
      let allowProbe = true;
      if (String(cls.videoSource || '').toLowerCase() === 'vdocipher' || (!cls.videoSource && cls.videoId)) {
        if (vdoProbesUsed >= MAX_VDOCIPHER_PREFLIGHT_PROBES) {
          allowProbe = false;
        } else {
          vdoProbesUsed += 1;
        }
      }

      const vidRes = await sourceHelper.resolveClassVideoSource(cls, {
        courseType: course.type || 'recording',
        probeProvider: allowProbe,
        headFn,
        vdoHelper,
      });

      if (vidRes.eligible) {
        availableFiles += 1;
        if (Number.isFinite(vidRes.sizeBytes)) knownEstimatedBytes += vidRes.sizeBytes;
        else unknownSizeFilesCount += 1;
      } else {
        unavailableFiles += 1;
        if (unavailableItems.length < MAX_INLINE_UNAVAILABLE_ITEMS) {
          unavailableItems.push({
            classId: String(cls._id),
            classTitle: cls.title || 'Untitled Class',
            assetType: 'video',
            reasonCode: vidRes.reason || 'UNAVAILABLE',
            message: describeReason(vidRes.reason, vidRes.provider),
          });
        }
      }

      classEntry.video = {
        provider: vidRes.provider || cls.videoSource || 'unknown',
        eligible: Boolean(vidRes.eligible),
        reason: vidRes.reason || (vidRes.eligible ? 'AVAILABLE' : 'UNAVAILABLE'),
        reasonLabel: describeReason(vidRes.reason, vidRes.provider),
        resolutionPath: vidRes.resolutionPath || null,
        sizeBytes: vidRes.sizeBytes ?? null,
        ext: vidRes.ext || '.mp4',
      };
    }

    if (opts.includeExercises) {
      const exList = [...(cls.exercises || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
      for (const ex of exList) {
        requestedFiles += 1;
        const exRes = await sourceHelper.resolveS3AssetSource(ex.file, {
          fallbackExt: ex.type === 'excel' ? '.xlsx' : (ex.type === 'autocad' ? '.dwg' : (ex.type === 'zip' ? '.zip' : '.pdf')),
          storedSizeBytes: ex.sizeBytes ?? null,
          headFn,
        });

        if (exRes.eligible) {
          availableFiles += 1;
          if (Number.isFinite(exRes.sizeBytes)) knownEstimatedBytes += exRes.sizeBytes;
          else unknownSizeFilesCount += 1;
        } else {
          unavailableFiles += 1;
          if (unavailableItems.length < MAX_INLINE_UNAVAILABLE_ITEMS) {
            unavailableItems.push({
              classId: String(cls._id),
              classTitle: cls.title || 'Untitled Class',
              assetType: 'exercise',
              assetTitle: ex.title || 'Exercise',
              reasonCode: exRes.reason || 'S3_OBJECT_MISSING',
              message: describeReason(exRes.reason, 's3'),
            });
          }
        }

        classEntry.exercises.push({
          exerciseId: String(ex._id),
          title: ex.title || 'Untitled Exercise',
          type: ex.type || 'pdf',
          eligible: Boolean(exRes.eligible),
          reason: exRes.reason || (exRes.eligible ? 'AVAILABLE' : 'S3_OBJECT_MISSING'),
          sizeBytes: exRes.sizeBytes ?? null,
          ext: exRes.ext || '.pdf',
        });
      }
    }

    if (opts.includeThumbnails && cls.thumbnail) {
      requestedFiles += 1;
      const thumbRes = await sourceHelper.resolveS3AssetSource(cls.thumbnail, {
        fallbackExt: '.jpg',
        fallbackMime: 'image/jpeg',
        headFn,
      });
      if (thumbRes.eligible) {
        availableFiles += 1;
        if (Number.isFinite(thumbRes.sizeBytes)) knownEstimatedBytes += thumbRes.sizeBytes;
        else unknownSizeFilesCount += 1;
      } else {
        unavailableFiles += 1;
      }
      classEntry.thumbnail = {
        eligible: Boolean(thumbRes.eligible),
        reason: thumbRes.reason,
        sizeBytes: thumbRes.sizeBytes ?? null,
        ext: thumbRes.ext || '.jpg',
      };
    }

    return classEntry;
  });

  const hasUnknownSizes = unknownSizeFilesCount > 0;
  const estimatedHuman = availableFiles === 0
    ? '0 B'
    : (knownEstimatedBytes > 0
      ? `${hasUnknownSizes ? '~' : ''}${formatBytesHuman(knownEstimatedBytes)}${hasUnknownSizes ? ` (+ ${unknownSizeFilesCount} unknown)` : ''}`
      : `Unknown (${unknownSizeFilesCount} file(s))`);

  return {
    scope: normalizedScope,
    course: {
      id: String(course._id),
      name: course.name || 'Untitled Course',
      type: course.type || 'recording',
    },
    chapter: {
      uniqueCode: String(chapter.uniqueCode),
      title: chapter.title || chapter.name || 'Untitled Chapter',
      order: Number(chapter.order) || 0,
    },
    targetClass: targetClass ? {
      id: String(targetClass._id),
      title: targetClass.title || 'Untitled Class',
      order: Number(targetClass.order) || 0,
    } : null,
    options: opts,
    summary: {
      totalClasses: classes.length,
      requestedFiles,
      availableFiles,
      unavailableFiles,
      knownEstimatedBytes,
      unknownSizeFilesCount,
      hasUnknownSizes,
      estimatedHuman,
      partialArchiveRequired: availableFiles > 0 && unavailableFiles > 0,
      hasDownloadableAssets: availableFiles > 0,
    },
    chapterCover: chapterCoverMeta,
    items: resolvedClasses,
    unavailableItems,
  };
};

function describeReason(code, provider) {
  switch (code) {
    case 'AVAILABLE':
      return 'Download ready';
    case 'ORIGINAL_EXPORT_DISABLED':
      return 'VdoCipher original file export is disabled for this video.';
    case 'ORIGINAL_FILE_MISSING':
      return 'Original source video file was not found on VdoCipher.';
    case 'UNTRUSTED_REDIRECT':
      return 'Provider download redirect hostname is not in VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS.';
    case 'MISSING_REDIRECT':
      return 'Provider export endpoint returned no download redirect URL.';
    case 'PROVIDER_API_ERROR':
      return `${provider === 'vdocipher' ? 'VdoCipher' : 'Provider'} export API returned an error.`;
    case 'EXPIRED_DOWNLOAD_AUTHORIZATION':
      return 'VdoCipher download authorization expired or credentials rejected (401/403/410).';
    case 'PROVIDER_STREAM_OPEN_FAILED':
      return 'Unable to open verified upstream media stream.';
    case 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL':
      return 'VdoCipher DRM protected — raw original export is disabled by provider.';
    case 'PROVIDER_EXPORT_UNVERIFIED':
      return 'VdoCipher original export capability is unverified for bulk scan or API secret missing.';
    case 'HLS_ORIGINAL_MISSING':
      return 'Converted to HLS playlist and original S3 video file was not found.';
    case 'S3_OBJECT_MISSING':
      return 'Source file missing from S3 bucket.';
    case 'INVALID_STORAGE_REFERENCE':
      return 'Invalid or unrecognized storage reference.';
    case 'PROVIDER_TEMPORARILY_UNAVAILABLE':
      return `${provider === 'vdocipher' ? 'VdoCipher' : 'Storage'} service temporarily unavailable.`;
    case 'ACCESS_DENIED':
      return 'Access denied by storage provider.';
    default:
      return 'Unavailable for download.';
  }
}

/**
 * Generate a short-lived direct download link for a single class video OR single exercise resource.
 */
const issueClassAssetDownload = async (
  {
    courseId,
    chapterCode,
    classId,
    assetType = 'video',
    exerciseId = null,
    actor,
    req = null,
  },
  {
    headFn = headS3Object,
    signS3DownloadFn = getSignedS3DownloadUrl,
    vdoHelper = vdocipherHelper,
    database = db.get(),
  } = {}
) => {
  if (!actor || actor.role !== 'superuser') {
    const err = new Error('Access Denied — Superuser only.');
    err.statusCode = 403;
    throw err;
  }

  const { course, chapter, targetClass } = await getHierarchyOrThrow({
    courseId,
    chapterCode,
    classId,
    scope: 'class',
    database,
  });

  const normalizedType = String(assetType || 'video').trim().toLowerCase();
  const limits = getLimitsConfig();

  if (normalizedType === 'video') {
    const resolved = await sourceHelper.resolveClassVideoSource(targetClass, {
      courseType: course.type || 'recording',
      probeProvider: true,
      verifyExportLink: false,
      headFn,
      vdoHelper,
    });

    if (!resolved.eligible) {
      await safeLogDownloadAudit({
        actor,
        req,
        action: 'download.class.asset',
        entityId: String(targetClass._id),
        entityName: targetClass.title,
        status: 'failed',
        message: `Single class video unavailable (${resolved.reason})`,
        metadata: {
          adminId: String(actor._id),
          adminRole: actor.role,
          courseId: String(course._id),
          chapterId: String(chapter.uniqueCode),
          classId: String(targetClass._id),
          downloadType: 'class_video',
          requestedFileCount: 1,
          availableFileCount: 0,
          failureReason: resolved.reason,
        },
      });
      const err = new Error(describeReason(resolved.reason, resolved.provider));
      err.statusCode = 409;
      err.code = resolved.reason;
      throw err;
    }

    const baseTitle = sourceHelper.sanitizeZipSegment(
      resolved.originalFilename ? resolved.originalFilename.replace(/\.[^.]+$/, '') : targetClass.title,
      'class-video'
    );
    const filename = `${baseTitle}${resolved.ext || '.mp4'}`;
    let downloadUrl;
    let expiresInSeconds = limits.signedUrlTtlSeconds;

    if (resolved.storageKey) {
      const signed = await signS3DownloadFn(resolved.storageKey, {
        filename,
        contentType: resolved.contentType,
        expiresIn: limits.signedUrlTtlSeconds,
      });
      downloadUrl = signed.url;
      expiresInSeconds = signed.expiresIn;
    } else if (resolved.provider === 'vdocipher' && resolved.videoId) {
      const rawLink = await vdoHelper.getOfficialOriginalDownloadLink(
        resolved.videoId,
        resolved.vdoFileId,
        { returnDetailed: true }
      );
      const linkInfo = rawLink && typeof rawLink === 'object' && 'ok' in rawLink
        ? rawLink
        : (rawLink && rawLink.url ? { ok: true, ...rawLink } : { ok: false, reason: 'ORIGINAL_EXPORT_DISABLED' });

      if (!linkInfo.ok || !linkInfo.url) {
        const failReason = linkInfo.reason || 'ORIGINAL_EXPORT_DISABLED';
        await safeLogDownloadAudit({
          actor,
          req,
          action: 'download.class.asset',
          entityId: String(targetClass._id),
          entityName: targetClass.title,
          status: 'failed',
          message: `Single class video export failed (${failReason})`,
          metadata: {
            adminId: String(actor._id),
            adminRole: actor.role,
            courseId: String(course._id),
            chapterId: String(chapter.uniqueCode),
            classId: String(targetClass._id),
            downloadType: 'class_video',
            requestedFileCount: 1,
            availableFileCount: 0,
            failureReason: failReason,
            providerStatusCode: linkInfo.diagnostics?.statusCode ?? null,
            redirectHostname: linkInfo.diagnostics?.redirectHostname || null,
          },
        });
        const err = new Error(describeReason(failReason, resolved.provider));
        err.statusCode = 409;
        err.code = failReason;
        throw err;
      }
      downloadUrl = linkInfo.url;
      expiresInSeconds = null; // Managed externally by VdoCipher redirect
    } else {
      const err = new Error('Unsupported video download provider.');
      err.statusCode = 400;
      throw err;
    }

    await safeLogDownloadAudit({
      actor,
      req,
      action: 'download.class.asset',
      entityId: String(targetClass._id),
      entityName: `${course.name} / ${chapter.title || chapter.name} / ${targetClass.title}`,
      status: 'success',
      message: `Issued single class video download link (${filename})`,
      metadata: {
        adminId: String(actor._id),
        adminRole: actor.role,
        courseId: String(course._id),
        chapterId: String(chapter.uniqueCode),
        classId: String(targetClass._id),
        downloadType: 'class_video',
        provider: resolved.provider,
        requestedFileCount: 1,
        availableFileCount: 1,
        sizeBytes: resolved.sizeBytes ?? null,
        linkIssued: true,
      },
    });

    return {
      downloadUrl,
      filename,
      contentType: resolved.contentType,
      sizeBytes: resolved.sizeBytes ?? null,
      provider: resolved.provider,
      expiresInSeconds,
    };
  }

  if (normalizedType === 'exercise') {
    if (!exerciseId || !ObjectId.isValid(exerciseId)) {
      const err = new Error('Valid exerciseId is required.');
      err.statusCode = 400;
      throw err;
    }

    const exercise = (targetClass.exercises || []).find((ex) => String(ex._id) === String(exerciseId));
    if (!exercise) {
      const err = new Error('Exercise resource not found in specified class.');
      err.statusCode = 404;
      throw err;
    }

    const resolved = await sourceHelper.resolveS3AssetSource(exercise.file, {
      fallbackExt: exercise.type === 'excel' ? '.xlsx' : (exercise.type === 'autocad' ? '.dwg' : (exercise.type === 'zip' ? '.zip' : '.pdf')),
      storedSizeBytes: exercise.sizeBytes ?? null,
      headFn,
    });

    if (!resolved.eligible || !resolved.storageKey) {
      const err = new Error(describeReason(resolved.reason, 's3'));
      err.statusCode = 409;
      err.code = resolved.reason;
      throw err;
    }

    const baseTitle = sourceHelper.sanitizeZipSegment(
      exercise.originalFilename ? exercise.originalFilename.replace(/\.[^.]+$/, '') : exercise.title,
      'exercise'
    );
    const filename = `${baseTitle}${resolved.ext}`;
    const signed = await signS3DownloadFn(resolved.storageKey, {
      filename,
      contentType: resolved.contentType,
      expiresIn: limits.signedUrlTtlSeconds,
    });

    await safeLogDownloadAudit({
      actor,
      req,
      action: 'download.class.asset',
      entityId: String(exercise._id),
      entityName: `${targetClass.title} / ${exercise.title}`,
      status: 'success',
      message: `Issued exercise download link (${filename})`,
      metadata: {
        adminId: String(actor._id),
        adminRole: actor.role,
        courseId: String(course._id),
        chapterId: String(chapter.uniqueCode),
        classId: String(targetClass._id),
        exerciseId: String(exercise._id),
        downloadType: 'class_exercise',
        requestedFileCount: 1,
        availableFileCount: 1,
        sizeBytes: resolved.sizeBytes ?? null,
        linkIssued: true,
      },
    });

    return {
      downloadUrl: signed.url,
      filename,
      contentType: resolved.contentType,
      sizeBytes: resolved.sizeBytes ?? null,
      provider: 's3',
      expiresInSeconds: signed.expiresIn,
    };
  }

  const err = new Error('Complete class packages and multi-file archives must use POST /admin/downloads/jobs.');
  err.statusCode = 400;
  throw err;
};

const getQuotaDocId = (adminId) => `admin_quota:${String(adminId)}`;

const reservePerAdminQuotaSlot = async (database, adminId, jobId, maxPerAdmin) => {
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  const quotaId = getQuotaDocId(adminId);
  const now = new Date();

  try {
    await controlCol.updateOne(
      { _id: quotaId },
      {
        $setOnInsert: {
          type: 'admin_quota',
          adminId: String(adminId),
          activeCount: 0,
          activeJobIds: [],
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    // Tolerate concurrent initial upsert E11000 race on MongoDB unique _id
    if (err?.code !== 11000) throw err;
  }

  const reserved = await controlCol.findOneAndUpdate(
    {
      _id: quotaId,
      activeCount: { $lt: maxPerAdmin },
      activeJobIds: { $ne: String(jobId) },
    },
    {
      $inc: { activeCount: 1 },
      $push: { activeJobIds: String(jobId) },
      $set: { updatedAt: now },
    },
    { returnDocument: 'after' }
  );

  const doc = reserved && reserved.value !== undefined ? reserved.value : reserved;
  return Boolean(doc);
};

const releasePerAdminQuotaSlot = async (database, adminId, jobId) => {
  if (!database || !adminId || !jobId) return;
  const controlCol = database.collection(collection.DOWNLOAD_CONTROL_COLLECTION);
  const quotaId = getQuotaDocId(adminId);
  await controlCol.findOneAndUpdate(
    {
      _id: quotaId,
      activeJobIds: String(jobId),
    },
    {
      $pull: { activeJobIds: String(jobId) },
      $inc: { activeCount: -1 },
      $set: { updatedAt: new Date() },
    }
  ).catch(() => {});
};

/**
 * Atomically create an asynchronous class-package or chapter bulk ZIP job.
 * Enforces server-side limits, duplicate request deduplication, and atomic per-admin queue concurrency.
 */
const createDownloadJob = async (
  {
    scope = 'chapter',
    courseId,
    chapterCode,
    classId = null,
    includeVideos = true,
    includeExercises = true,
    includeThumbnails = false,
    actor,
    req = null,
  },
  deps = {}
) => {
  if (!actor || actor.role !== 'superuser') {
    const err = new Error('Access Denied — Superuser only.');
    err.statusCode = 403;
    throw err;
  }

  // Re-run preflight server-side so client tampering cannot bypass checks
  const preflight = await buildDownloadPreflight(
    { scope, courseId, chapterCode, classId, includeVideos, includeExercises, includeThumbnails },
    deps
  );

  const limits = getLimitsConfig();

  if (!preflight.summary.hasDownloadableAssets) {
    const err = new Error('No downloadable files are available for the selected scope and options.');
    err.statusCode = 400;
    err.code = 'EMPTY_DOWNLOAD';
    throw err;
  }

  const database = deps.database || db.get();
  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);

  const fingerprintRaw = JSON.stringify({
    adminId: String(actor._id),
    scope: preflight.scope,
    courseId: preflight.course.id,
    chapterCode: preflight.chapter.uniqueCode,
    classId: preflight.targetClass?.id || null,
    options: preflight.options,
  });
  const requestFingerprint = crypto.createHash('sha256').update(fingerprintRaw).digest('hex');

  // Check for existing active identical request (idempotency & duplicate click safety)
  const existingActive = await jobsCol.findOne({
    requestFingerprint,
    status: { $in: ['QUEUED', 'PROCESSING'] },
  });
  if (existingActive) {
    return { deduplicated: true, job: sanitizeJobForAdmin(existingActive) };
  }

  const jobId = new ObjectId();
  const reserved = await reservePerAdminQuotaSlot(database, actor._id, jobId, limits.maxPerAdminActiveJobs);
  if (!reserved) {
    const raceExistingAfterQuota = await jobsCol.findOne({
      requestFingerprint,
      status: { $in: ['QUEUED', 'PROCESSING'] },
    });
    if (raceExistingAfterQuota) {
      return { deduplicated: true, job: sanitizeJobForAdmin(raceExistingAfterQuota) };
    }
    const err = new Error(`You already have the maximum of ${limits.maxPerAdminActiveJobs} active download jobs queued or processing.`);
    err.statusCode = 429;
    err.code = 'PER_ADMIN_QUEUE_LIMIT_REACHED';
    throw err;
  }

  const now = new Date();
  const randomTag = crypto.randomBytes(3).toString('hex').toUpperCase();
  const jobCode = `DL-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomTag}`;
  const rawArchiveBase = preflight.scope === 'class'
    ? `${preflight.course.name} - ${preflight.targetClass?.title || 'Class'}`
    : `${preflight.course.name} - ${preflight.chapter.title}`;
  const archiveFilename = `${sourceHelper.sanitizeZipSegment(rawArchiveBase, 'archive', 100)}.zip`;

  const jobDoc = {
    _id: jobId,
    jobCode,
    requestFingerprint,
    scope: preflight.scope,
    courseId: new ObjectId(preflight.course.id),
    courseName: preflight.course.name,
    chapterCode: preflight.chapter.uniqueCode,
    chapterTitle: preflight.chapter.title,
    classId: preflight.targetClass ? new ObjectId(preflight.targetClass.id) : null,
    classTitle: preflight.targetClass?.title || null,
    options: preflight.options,
    status: 'QUEUED',
    cancelRequested: false,
    requestedBy: {
      adminId: new ObjectId(actor._id),
      name: actor.Name || actor.Email || 'Superuser',
      email: actor.Email || '',
      role: 'superuser',
    },
    stats: {
      totalClasses: preflight.summary.totalClasses,
      requestedFileCount: preflight.summary.requestedFiles,
      availableFileCount: preflight.summary.availableFiles,
      unavailableFileCount: preflight.summary.unavailableFiles,
      processedFileCount: 0,
      failedFileCount: 0,
      estimatedBytes: preflight.summary.knownEstimatedBytes,
      unknownSizeFilesCount: preflight.summary.unknownSizeFilesCount,
      processedBytes: 0,
      archiveSizeBytes: null,
      progressPercent: 0,
    },
    unavailableItemsPreview: (preflight.unavailableItems || []).slice(0, 50),
    failedItemsPreview: [],
    storage: {
      provider: 's3',
      bucket: process.env.AWS_S3_BUCKET_NAME || '',
      archiveKey: null,
      archiveFilename,
      pendingCleanupKeys: [],
      sha256: null,
    },
    worker: {
      attempt: 0,
      attemptId: null,
      slotId: null,
      pid: null,
      claimedAt: null,
      heartbeatAt: null,
      leaseExpiresAt: null,
    },
    failureReason: null,
    cleanupAttempts: 0,
    lastCleanupError: null,
    createdAt: now,
    startedAt: null,
    completedAt: null,
    expiresAt: null,
    cleanedAt: null,
    updatedAt: now,
  };

  try {
    await jobsCol.insertOne(jobDoc);
  } catch (insertErr) {
    await releasePerAdminQuotaSlot(database, actor._id, jobId);
    if (insertErr?.code === 11000) {
      const raceExisting = await jobsCol.findOne({
        requestFingerprint,
        status: { $in: ['QUEUED', 'PROCESSING'] },
      });
      if (raceExisting) {
        return { deduplicated: true, job: sanitizeJobForAdmin(raceExisting) };
      }
    }
    throw insertErr;
  }

  await safeLogDownloadAudit({
    actor,
    req,
    action: 'download.job.create',
    entityId: String(jobId),
    entityName: `${preflight.course.name} / ${preflight.chapter.title}`,
    status: 'success',
    message: `Queued ${preflight.scope} archive job ${jobCode} (${preflight.summary.availableFiles} available, ${preflight.summary.unavailableFiles} unavailable)`,
    metadata: {
      adminId: String(actor._id),
      adminRole: actor.role,
      courseId: preflight.course.id,
      chapterId: preflight.chapter.uniqueCode,
      classId: preflight.targetClass?.id || null,
      downloadType: preflight.scope === 'class' ? 'class_package' : 'chapter_bulk',
      jobId: String(jobId),
      jobCode,
      requestedFileCount: preflight.summary.requestedFiles,
      availableFileCount: preflight.summary.availableFiles,
      estimatedBytes: preflight.summary.knownEstimatedBytes,
      requestedAt: now,
      finalStatus: 'QUEUED',
    },
  });

  return { deduplicated: false, job: sanitizeJobForAdmin(jobDoc) };
};

const assertJobOwnership = (job, actor) => {
  if (!job) {
    const err = new Error('Download job not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!actor || actor.role !== 'superuser' || String(job.requestedBy?.adminId) !== String(actor._id)) {
    const err = new Error('Access Denied — You do not own this download job.');
    err.statusCode = 403;
    throw err;
  }
};

const sanitizeJobForAdmin = (job) => {
  if (!job) return null;
  return {
    _id: String(job._id),
    jobCode: job.jobCode,
    scope: job.scope,
    courseId: String(job.courseId),
    courseName: job.courseName,
    chapterCode: job.chapterCode,
    chapterTitle: job.chapterTitle,
    classId: job.classId ? String(job.classId) : null,
    classTitle: job.classTitle || null,
    options: job.options || {},
    status: job.status,
    cancelRequested: Boolean(job.cancelRequested),
    stats: job.stats || {},
    estimatedHuman: formatBytesHuman(job.stats?.estimatedBytes),
    archiveSizeHuman: job.stats?.archiveSizeBytes ? formatBytesHuman(job.stats.archiveSizeBytes) : null,
    archiveFilename: job.storage?.archiveFilename || 'archive.zip',
    unavailableItemsPreview: Array.isArray(job.unavailableItemsPreview) ? job.unavailableItemsPreview : [],
    failedItemsPreview: Array.isArray(job.failedItemsPreview) ? job.failedItemsPreview : [],
    attempt: Number(job.worker?.attempt || 0),
    failureReason: job.failureReason || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    expiresAt: job.expiresAt,
    updatedAt: job.updatedAt,
    isDownloadReady: ['COMPLETED', 'PARTIAL'].includes(job.status) && (!job.expiresAt || new Date(job.expiresAt) > new Date()),
  };
};

const getJobForAdmin = async (jobId, actor, { database = db.get() } = {}) => {
  if (!ObjectId.isValid(jobId)) {
    const err = new Error('Invalid job identifier.');
    err.statusCode = 400;
    throw err;
  }
  const job = await database
    .collection(collection.DOWNLOAD_JOBS_COLLECTION)
    .findOne({ _id: new ObjectId(jobId) });

  assertJobOwnership(job, actor);
  return sanitizeJobForAdmin(job);
};

const listJobsForAdmin = async (actor, { page = 1, limit = 15, status = 'all', database = db.get() } = {}) => {
  if (!actor || actor.role !== 'superuser') {
    const err = new Error('Access Denied — Superuser only.');
    err.statusCode = 403;
    throw err;
  }

  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const cleanStatus = String(status || 'all').trim().toUpperCase();
  const baseQuery = { 'requestedBy.adminId': new ObjectId(actor._id) };
  const listQuery = { ...baseQuery };
  if (cleanStatus !== 'ALL' && VALID_JOB_STATUSES.has(cleanStatus)) {
    listQuery.status = cleanStatus;
  }

  const { page: pageNum, limit: limitNum, skip } = normalizePagination({ page, limit }, 15, 50);

  const [total, docs, activeCount, readyCount, partialCount, failedCount] = await Promise.all([
    jobsCol.countDocuments(listQuery),
    jobsCol.find(listQuery).sort({ createdAt: -1 }).skip(skip).limit(limitNum).toArray(),
    jobsCol.countDocuments({ ...baseQuery, status: { $in: ['QUEUED', 'PROCESSING'] } }),
    jobsCol.countDocuments({ ...baseQuery, status: 'COMPLETED' }),
    jobsCol.countDocuments({ ...baseQuery, status: 'PARTIAL' }),
    jobsCol.countDocuments({ ...baseQuery, status: 'FAILED' }),
  ]);

  return {
    jobs: docs.map(sanitizeJobForAdmin),
    summary: { activeCount, readyCount, partialCount, failedCount },
    pagination: buildPaginationMeta(pageNum, limitNum, total),
    filters: { status: cleanStatus === 'ALL' ? 'all' : cleanStatus },
  };
};

const issueArchiveDownloadUrl = async (
  jobId,
  actor,
  req = null,
  {
    headFn = headS3Object,
    signS3DownloadFn = getSignedS3DownloadUrl,
    getAdminByIdFn = adminHelpers.getAdminById,
    database = db.get(),
  } = {}
) => {
  if (!ObjectId.isValid(jobId)) {
    const err = new Error('Invalid job identifier.');
    err.statusCode = 400;
    throw err;
  }

  // Revalidate live superuser record immediately prior to minting URL
  const liveAdmin = await getAdminByIdFn(actor?._id);
  if (!liveAdmin || liveAdmin.role !== 'superuser' || (liveAdmin.status && liveAdmin.status !== 'active')) {
    const err = new Error('Access Denied — Live superuser verification failed.');
    err.statusCode = 403;
    throw err;
  }

  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const job = await jobsCol.findOne({ _id: new ObjectId(jobId) });
  assertJobOwnership(job, liveAdmin);

  if (!['COMPLETED', 'PARTIAL'].includes(job.status)) {
    const statusCode = job.status === 'EXPIRED' ? 410 : 409;
    const err = new Error(`Archive is not downloadable in status "${job.status}".`);
    err.statusCode = statusCode;
    err.code = job.status === 'EXPIRED' ? 'ARCHIVE_EXPIRED' : 'JOB_NOT_READY';
    throw err;
  }

  const now = new Date();
  if (job.expiresAt && new Date(job.expiresAt) <= now) {
    const err = new Error('Temporary archive has expired. Please retry the download job.');
    err.statusCode = 410;
    err.code = 'ARCHIVE_EXPIRED';
    throw err;
  }

  if (!job.storage?.archiveKey || !job.storage?.sha256) {
    const err = new Error('Archive storage metadata or integrity hash missing.');
    err.statusCode = 500;
    err.code = 'ARCHIVE_INTEGRITY_MISSING';
    throw err;
  }

  // Confirm object still exists in S3 & matches expected byte size
  const head = await headFn(job.storage.archiveKey);
  if (!head.exists) {
    const err = new Error('Temporary archive object is no longer present in S3.');
    err.statusCode = 410;
    err.code = 'ARCHIVE_OBJECT_MISSING';
    throw err;
  }
  if (
    Number.isFinite(Number(job.stats?.archiveSizeBytes)) &&
    Number.isFinite(Number(head.sizeBytes)) &&
    Number(head.sizeBytes) !== Number(job.stats.archiveSizeBytes)
  ) {
    const err = new Error('Archive integrity mismatch detected.');
    err.statusCode = 500;
    err.code = 'ARCHIVE_INTEGRITY_MISMATCH';
    throw err;
  }

  const limits = getLimitsConfig();
  const signed = await signS3DownloadFn(job.storage.archiveKey, {
    filename: job.storage.archiveFilename || 'archive.zip',
    contentType: 'application/zip',
    expiresIn: limits.signedUrlTtlSeconds,
  });

  await safeLogDownloadAudit({
    actor: liveAdmin,
    req,
    action: 'download.job.link_issued',
    entityId: String(job._id),
    entityName: `${job.courseName} / ${job.chapterTitle}`,
    status: 'success',
    message: `Issued temporary archive link for job ${job.jobCode} (${job.status})`,
    metadata: {
      adminId: String(liveAdmin._id),
      adminRole: liveAdmin.role,
      courseId: String(job.courseId),
      chapterId: job.chapterCode,
      classId: job.classId ? String(job.classId) : null,
      downloadType: job.scope === 'class' ? 'class_package' : 'chapter_bulk',
      jobId: String(job._id),
      jobCode: job.jobCode,
      requestedFileCount: job.stats?.requestedFileCount ?? 0,
      availableFileCount: job.stats?.availableFileCount ?? 0,
      archiveSizeBytes: job.stats?.archiveSizeBytes ?? head.sizeBytes ?? null,
      requestedAt: job.createdAt,
      completedAt: job.completedAt,
      finalStatus: job.status,
      linkIssued: true,
    },
  });

  return {
    downloadUrl: signed.url,
    filename: job.storage.archiveFilename || 'archive.zip',
    sizeBytes: head.sizeBytes ?? job.stats?.archiveSizeBytes ?? null,
    expiresInSeconds: signed.expiresIn,
    expiresAt: job.expiresAt,
    status: job.status,
    sha256: job.storage.sha256,
  };
};

const cancelDownloadJob = async (jobId, actor, req = null, { database = db.get() } = {}) => {
  if (!ObjectId.isValid(jobId)) {
    const err = new Error('Invalid job identifier.');
    err.statusCode = 400;
    throw err;
  }

  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const existing = await jobsCol.findOne({ _id: new ObjectId(jobId) });
  assertJobOwnership(existing, actor);

  if (!['QUEUED', 'PROCESSING'].includes(existing.status)) {
    const err = new Error(`Cannot cancel job in "${existing.status}" status.`);
    err.statusCode = 409;
    throw err;
  }

  const now = new Date();
  let updated;
  if (existing.status === 'QUEUED') {
    const res = await jobsCol.findOneAndUpdate(
      { _id: existing._id, status: 'QUEUED' },
      {
        $set: {
          status: 'CANCELLED',
          cancelRequested: true,
          failureReason: 'Cancelled by super administrator before worker start.',
          completedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );
    updated = res?.value !== undefined ? res.value : res;
    if (updated) {
      await releasePerAdminQuotaSlot(database, actor._id, existing._id);
    }
  }

  if (!updated) {
    const res = await jobsCol.findOneAndUpdate(
      { _id: existing._id, status: 'PROCESSING' },
      {
        $set: {
          cancelRequested: true,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );
    updated = res?.value !== undefined ? res.value : res;
  }

  await safeLogDownloadAudit({
    actor,
    req,
    action: 'download.job.cancel',
    entityId: String(existing._id),
    entityName: `${existing.courseName} / ${existing.chapterTitle}`,
    status: 'success',
    message: `Cancellation requested for job ${existing.jobCode}`,
    metadata: {
      adminId: String(actor._id),
      adminRole: actor.role,
      courseId: String(existing.courseId),
      chapterId: existing.chapterCode,
      jobId: String(existing._id),
      jobCode: existing.jobCode,
      finalStatus: updated?.status || existing.status,
    },
  });

  return sanitizeJobForAdmin(updated || existing);
};

const retryDownloadJob = async (jobId, actor, req = null, deps = {}) => {
  if (!ObjectId.isValid(jobId)) {
    const err = new Error('Invalid job identifier.');
    err.statusCode = 400;
    throw err;
  }

  const database = deps.database || db.get();
  const jobsCol = database.collection(collection.DOWNLOAD_JOBS_COLLECTION);
  const existing = await jobsCol.findOne({ _id: new ObjectId(jobId) });
  assertJobOwnership(existing, actor);

  if (!['FAILED', 'PARTIAL', 'CANCELLED', 'EXPIRED'].includes(existing.status)) {
    const err = new Error(`Only FAILED, PARTIAL, CANCELLED, or EXPIRED jobs can be retried (current: ${existing.status}).`);
    err.statusCode = 409;
    throw err;
  }

  if (Number(existing.worker?.attempt || 0) >= MAX_JOB_RETRY_ATTEMPTS) {
    const err = new Error(`Maximum retry attempts (${MAX_JOB_RETRY_ATTEMPTS}) reached for job ${existing.jobCode}. Start a fresh download instead.`);
    err.statusCode = 409;
    err.code = 'MAX_RETRIES_EXCEEDED';
    throw err;
  }

  // Re-validate source hierarchy & limits server-side before re-queueing
  const preflight = await buildDownloadPreflight(
    {
      scope: existing.scope,
      courseId: String(existing.courseId),
      chapterCode: existing.chapterCode,
      classId: existing.classId ? String(existing.classId) : null,
      ...(existing.options || {}),
    },
    deps
  );

  const limits = getLimitsConfig();
  if (!preflight.summary.hasDownloadableAssets) {
    const err = new Error('No downloadable files currently remain for this selection.');
    err.statusCode = 400;
    throw err;
  }

  const reserved = await reservePerAdminQuotaSlot(database, actor._id, existing._id, limits.maxPerAdminActiveJobs);
  if (!reserved) {
    const err = new Error(`Maximum of ${limits.maxPerAdminActiveJobs} active download jobs reached.`);
    err.statusCode = 429;
    throw err;
  }

  // Best-effort cleanup of old archive if retrying a PARTIAL/COMPLETED leftover
  if (existing.storage?.archiveKey) {
    await deleteTemporaryArchive(existing.storage.archiveKey).catch(() => {});
  }

  const now = new Date();
  const updatedRes = await jobsCol.findOneAndUpdate(
    {
      _id: existing._id,
      status: { $in: ['FAILED', 'PARTIAL', 'CANCELLED', 'EXPIRED'] },
    },
    {
      $set: {
        status: 'QUEUED',
        cancelRequested: false,
        failureReason: null,
        startedAt: null,
        completedAt: null,
        expiresAt: null,
        cleanedAt: null,
        updatedAt: now,
        'stats.totalClasses': preflight.summary.totalClasses,
        'stats.requestedFileCount': preflight.summary.requestedFiles,
        'stats.availableFileCount': preflight.summary.availableFiles,
        'stats.unavailableFileCount': preflight.summary.unavailableFiles,
        'stats.processedFileCount': 0,
        'stats.failedFileCount': 0,
        'stats.estimatedBytes': preflight.summary.knownEstimatedBytes,
        'stats.unknownSizeFilesCount': preflight.summary.unknownSizeFilesCount,
        'stats.processedBytes': 0,
        'stats.archiveSizeBytes': null,
        'stats.progressPercent': 0,
        unavailableItemsPreview: (preflight.unavailableItems || []).slice(0, 50),
        failedItemsPreview: [],
        'storage.archiveKey': null,
        'storage.sha256': null,
        'worker.attemptId': null,
        'worker.slotId': null,
        'worker.leaseExpiresAt': null,
      },
    },
    { returnDocument: 'after' }
  );

  const updated = updatedRes?.value !== undefined ? updatedRes.value : updatedRes;
  if (!updated) {
    await releasePerAdminQuotaSlot(database, actor._id, existing._id);
    const err = new Error('Job state changed concurrently; retry aborted.');
    err.statusCode = 409;
    throw err;
  }

  await safeLogDownloadAudit({
    actor,
    req,
    action: 'download.job.retry',
    entityId: String(existing._id),
    entityName: `${existing.courseName} / ${existing.chapterTitle}`,
    status: 'success',
    message: `Re-queued download job ${existing.jobCode}`,
    metadata: {
      adminId: String(actor._id),
      adminRole: actor.role,
      courseId: String(existing.courseId),
      chapterId: existing.chapterCode,
      jobId: String(existing._id),
      jobCode: existing.jobCode,
      finalStatus: 'QUEUED',
    },
  });

  return sanitizeJobForAdmin(updated);
};

module.exports = {
  VALID_JOB_STATUSES,
  MAX_JOB_RETRY_ATTEMPTS,
  isDownloadsEnabled,
  getLimitsConfig,
  formatBytesHuman,
  parseBool,
  describeReason,
  buildDownloadPreflight,
  issueClassAssetDownload,
  createDownloadJob,
  getJobForAdmin,
  listJobsForAdmin,
  issueArchiveDownloadUrl,
  cancelDownloadJob,
  retryDownloadJob,
  reservePerAdminQuotaSlot,
  releasePerAdminQuotaSlot,
  sanitizeJobForAdmin,
};
