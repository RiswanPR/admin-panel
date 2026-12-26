'use strict';

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { verifyAdminLogin, verifySuperuser } = require('../middleware/auth');
const { verifyCsrf } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');
const downloadHelper = require('../Helpers/download-helper');
const downloadWorkerHelper = require('../Helpers/download-worker-helper');
const logger = require('../Helpers/logger');

const wantsJson = (req) => Boolean(
  req.xhr ||
  req.headers?.accept?.indexOf('json') > -1 ||
  req.is?.('json') ||
  req.method !== 'GET'
);

const downloadCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many download requests. Please wait before starting another archive.' },
});

const downloadReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many download status checks. Please slow down polling.' },
});

// Prevent caching of sensitive job payloads and short-lived download URLs
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Audit & enforce strict superuser-only access across ALL routes on /admin/downloads
router.use(verifyAdminLogin, (req, res, next) => {
  if (req.session?.admin?.role !== 'superuser') {
    logAudit(req, {
      action: 'download.access.denied',
      entityType: 'course_download',
      entityName: req.originalUrl || req.path,
      status: 'failed',
      message: 'Non-superuser admin attempted to access superadmin download endpoint',
      metadata: {
        method: req.method,
        path: req.originalUrl || req.path,
        role: req.session?.admin?.role || 'unknown',
      },
    });
  }
  return verifySuperuser(req, res, next);
});

const requireDownloadsFeatureEnabled = (req, res, next) => {
  if (downloadHelper.isDownloadsEnabled()) {
    return next();
  }
  const msg = 'Super administrator course downloads are currently disabled (ENABLE_SUPERADMIN_DOWNLOADS=false).';
  if (wantsJson(req)) {
    return res.status(503).json({
      success: false,
      code: 'FEATURE_DISABLED',
      message: msg,
    });
  }
  return res.status(503).render('error', { message: msg });
};

const handleRouteError = (req, res, err, fallbackMsg = 'Download operation failed.') => {
  const status = Number(err?.statusCode) || 500;
  const safeMessage = err?.message || fallbackMsg;
  if (status >= 500) {
    logger.error('Admin Downloads Error:', safeMessage);
  }
  if (wantsJson(req)) {
    return res.status(status).json({
      success: false,
      ...(err?.code ? { code: err.code } : {}),
      message: safeMessage,
    });
  }
  return res.status(status).render('error', { message: safeMessage });
};

// GET /admin/downloads — Download Center Page
router.get('/', requireDownloadsFeatureEnabled, downloadReadLimiter, async (req, res) => {
  try {
    const actor = res.locals.sessionAdmin || req.session.admin;
    const status = String(req.query.status || 'all').trim();
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 15;

    const data = await downloadHelper.listJobsForAdmin(actor, { status, page, limit });
    const limits = downloadHelper.getLimitsConfig();

    if (req.headers?.accept?.includes('application/json')) {
      return res.json({ success: true, ...data, limits });
    }

    return res.render('admin/download-jobs', {
      admins: true,
      currentPage: 'downloads',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Download Center' }],
      jobs: data.jobs,
      summary: data.summary,
      pagination: data.pagination,
      filters: data.filters,
      limits: {
        ...limits,
        maxArchiveHuman: downloadHelper.formatBytesHuman(limits.maxArchiveBytes),
      },
    });
  } catch (err) {
    return handleRouteError(req, res, err, 'Unable to load Download Center.');
  }
});

// GET /admin/downloads/preflight — Evaluate Eligibility & Estimated Size
router.get(
  '/preflight',
  requireDownloadsFeatureEnabled,
  downloadReadLimiter,
  validateObjectIds(['courseId', 'classId']),
  async (req, res) => {
    try {
      const preflight = await downloadHelper.buildDownloadPreflight({
        scope: req.query.scope || 'chapter',
        courseId: req.query.courseId,
        chapterCode: req.query.chapterCode,
        classId: req.query.classId || null,
        includeVideos: req.query.includeVideos,
        includeExercises: req.query.includeExercises,
        includeThumbnails: req.query.includeThumbnails,
      });
      return res.json({ success: true, preflight });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to evaluate download eligibility.');
    }
  }
);

// POST /admin/downloads/class/:classId/asset — Direct Single Class Video or Exercise Download
router.post(
  '/class/:classId/asset',
  requireDownloadsFeatureEnabled,
  downloadCreateLimiter,
  verifyCsrf,
  validateObjectIds(['classId', 'courseId', 'exerciseId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const result = await downloadHelper.issueClassAssetDownload({
        courseId: req.body.courseId || req.query.courseId,
        chapterCode: req.body.chapterCode || req.query.chapterCode,
        classId: req.params.classId,
        assetType: req.body.assetType || 'video',
        exerciseId: req.body.exerciseId || null,
        actor,
        req,
      });

      return res.json({ success: true, ...result });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to prepare class asset download.');
    }
  }
);

// POST /admin/downloads/jobs — Queue Bulk Chapter or Complete Class Archive
router.post(
  '/jobs',
  requireDownloadsFeatureEnabled,
  downloadCreateLimiter,
  verifyCsrf,
  validateObjectIds(['courseId', 'classId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const created = await downloadHelper.createDownloadJob({
        scope: req.body.scope || 'chapter',
        courseId: req.body.courseId,
        chapterCode: req.body.chapterCode,
        classId: req.body.classId || null,
        includeVideos: req.body.includeVideos,
        includeExercises: req.body.includeExercises,
        includeThumbnails: req.body.includeThumbnails,
        actor,
        req,
      });

      downloadWorkerHelper.nudgeWorker();

      return res.status(created.deduplicated ? 200 : 202).json({
        success: true,
        deduplicated: created.deduplicated,
        job: created.job,
        message: created.deduplicated
          ? 'An identical download job is already queued or processing.'
          : `Archive job ${created.job.jobCode} queued.`,
      });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to queue download archive job.');
    }
  }
);

// GET /admin/downloads/jobs — List Jobs for Active Superuser
router.get('/jobs', requireDownloadsFeatureEnabled, downloadReadLimiter, async (req, res) => {
  try {
    const actor = res.locals.sessionAdmin || req.session.admin;
    const data = await downloadHelper.listJobsForAdmin(actor, {
      status: req.query.status || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 15,
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return handleRouteError(req, res, err, 'Unable to list download jobs.');
  }
});

// GET /admin/downloads/jobs/:jobId — Poll Single Job Status
router.get(
  '/jobs/:jobId',
  requireDownloadsFeatureEnabled,
  downloadReadLimiter,
  validateObjectIds(['jobId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const job = await downloadHelper.getJobForAdmin(req.params.jobId, actor);
      return res.json({ success: true, job });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to retrieve download job.');
    }
  }
);

// POST /admin/downloads/jobs/:jobId/download-link — Mint Fresh 120s Pre-Signed Archive URL
router.post(
  '/jobs/:jobId/download-link',
  requireDownloadsFeatureEnabled,
  downloadCreateLimiter,
  verifyCsrf,
  validateObjectIds(['jobId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const linkResult = await downloadHelper.issueArchiveDownloadUrl(req.params.jobId, actor, req);
      return res.json({ success: true, ...linkResult });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to generate archive download link.');
    }
  }
);

// POST /admin/downloads/jobs/:jobId/cancel — Cooperative Cancellation
router.post(
  '/jobs/:jobId/cancel',
  requireDownloadsFeatureEnabled,
  downloadCreateLimiter,
  verifyCsrf,
  validateObjectIds(['jobId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const job = await downloadHelper.cancelDownloadJob(req.params.jobId, actor, req);
      return res.json({ success: true, job, message: `Job ${job.jobCode} cancellation processed.` });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to cancel download job.');
    }
  }
);

// POST /admin/downloads/jobs/:jobId/retry — Retry Terminal / Expired Job
router.post(
  '/jobs/:jobId/retry',
  requireDownloadsFeatureEnabled,
  downloadCreateLimiter,
  verifyCsrf,
  validateObjectIds(['jobId']),
  async (req, res) => {
    try {
      const actor = res.locals.sessionAdmin || req.session.admin;
      const job = await downloadHelper.retryDownloadJob(req.params.jobId, actor, req);
      downloadWorkerHelper.nudgeWorker();
      return res.status(202).json({ success: true, job, message: `Job ${job.jobCode} re-queued.` });
    } catch (err) {
      return handleRouteError(req, res, err, 'Unable to retry download job.');
    }
  }
);

module.exports = router;
