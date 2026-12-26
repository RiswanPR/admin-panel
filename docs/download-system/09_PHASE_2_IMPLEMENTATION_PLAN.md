# 09 — Phase 2 Implementation Plan (Awaiting Approval)

**Status:** PROPOSED — Do NOT execute until explicit Phase 2 sign-off and Pre-Phase-2 Environment Checks complete.

---

## 1. Pre-Phase-2 Verification Checklist (Blockers to Confirm First)
Before writing implementation code in Phase 2, confirm these `UNKNOWN` / `REQUIRES PROVIDER CONFIRMATION` items on production/staging:
1. **VdoCipher Account Policy Check (`REQUIRES PROVIDER CONFIRMATION`):** Verify on VdoCipher Dashboard & test API call whether `/api/videos/{id}/files` returns `isDownloadable: true` for any existing recorded courses, or if VdoCipher DRM strictly blocks API export (expected). Decide whether to enable `ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=true` for *future* uploads.
2. **Production S3 & EC2 Inspection (`UNKNOWN`):**
   - Verify AWS S3 bucket region matches EC2 server region (`$0.00` internal transfer).
   - Verify S3 bucket CORS & `GetObject` / `HeadObject` / `AbortMultipartUpload` IAM permissions on the EC2 IAM role/keys.
   - Verify live `/etc/nginx` configuration has `proxy_read_timeout` and does not buffer large S3 redirects/streams.
   - Add S3 Lifecycle Rule on prefix `downloads/temp-archives/`: `ExpireCurrentVersion` = `1 day`, `AbortIncompleteMultipartUpload` = `1 day`.

---

## 2. Phased Implementation Roadmap

### Sub-Phase 2A — Data Integrity, HLS Preservation & S3 Primitives
1. **Preserve Original Video Pointer on HLS Conversion (`user-panel-zeitnah/backend`):**
   - Update `src/modules/courses/schemas/course.schema.ts` to add optional `originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType`.
   - Update `src/modules/courses/courses.service.ts` (`convertVideoToHls` at `L3486-3493`) to set `originalVideoUrl: existingOriginal || videoTarget` when updating `videoUrl` to `hls/.../playlist.m3u8`, and align `getClassVideoSource` default (`L161-164`).
   - Run non-destructive backfill script (`scripts/backfill-hls-originals.js`) to populate `originalVideoUrl` for existing `.m3u8` classes whose original `.mp4`/`.mov` passes S3 `HeadObject`.
2. **Capture Upload Metadata Forward (`admin-panel`):**
   - Update `Helpers/class-helper.js` (`addClass`, `updateClass`) & `Helpers/course-helper.js` (`addExercise`, `updateExercise`) to persist `originalFilename`, `sizeBytes`, `mimeType`, and optional private VdoCipher S3 archive (`ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3`).
3. **S3 Storage Primitives (`admin-panel/config/s3-storage.js`):**
   - Add `headS3Object(key)` (`HeadObjectCommand`), `getSignedS3DownloadUrl(key, filename, contentType, expiresIn = 120)` (`ResponseContentDisposition` + `ResponseContentType`), and `createS3MultipartUploadStream(destKey, contentType)` returning `{ passThrough, donePromise, abortFn }`.

### Sub-Phase 2B — Core Download Service, Worker & Backup Helper Hardening
1. **Schema & Indexes (`config/collections.js`, `Helpers/index-helper.js`):**
   - Add `DOWNLOAD_JOBS_COLLECTION: 'download_jobs'` and the indexes specified in `05_API_AND_DATABASE_DESIGN.md`.
2. **Implement `Helpers/download-helper.js`:**
   - Pre-flight engine (`buildDownloadPreflight`): hierarchy validation, HLS original fallback resolution, VdoCipher `/files` eligibility probe (strictly non-DRM-bypassing), bounded S3 `HeadObject` batching, filename/ZIP-path sanitizer (`sanitizeZipSegment` + Windows reserved checks + collision suffixing).
   - Direct class asset signer (`issueClassAssetDownloadUrl`).
   - Job lifecycle manager (`createDownloadJob`, `getJobStatus`, `listDownloadJobs`, `cancelDownloadJob`, `retryDownloadJob`, `issueArchiveDownloadUrl`).
3. **Implement `Helpers/download-worker-helper.js`:**
   - MongoDB atomic job claim (`findOneAndUpdate`) safe across PM2 cluster workers + global concurrency cap (`MAX_GLOBAL_DOWNLOAD_JOBS`).
   - Streaming pipeline: S3 `GetObjectCommand` → `crypto.createHash('sha256')` PassThrough → `archiver('zip', { forceZip64: true })` (per-entry `{ store: true }` for `.mp4`/`.mov`/`.zip`, `zlib: { level: 1 }` for docs) → `@aws-sdk/lib-storage` `Upload` to `downloads/temp-archives/<jobId>/<slug>.zip`.
   - Heartbeat updater (`10s`), `cancelRequested` AbortController check, `manifest.json` generator, `COMPLETED` / `PARTIAL` / `FAILED` transitions, startup stale-job reaper, and hourly S3 + DB expiry cleanup (`node-cron` in `app.js`).
4. **Upgrade Existing `Helpers/backup-helper.js` & Tighten `/class-video/:videoId`:**
   - Add `forceZip64: true`, HLS `originalVideoUrl` resolution, and `res.on('close')` stream abort to `downloadCourseBackup`.
   - Tighten `GET /class-video/:videoId` (`routes/admin-curriculum.js:585`) to check `manage_classes` for normal admins or `teacherOwnsCourse` for teachers.

### Sub-Phase 2C — Superuser Routes, Security Guards & Audit Integration
1. **Create `routes/admin-downloads.js` and mount at `/admin/downloads` in `app.js`:**
   - Enforce `router.use(verifyAdminLogin, verifySuperuser)` on ALL routes.
   - Add `verifyCsrf` on all `POST` endpoints + dedicated rate limiters (`downloadCreateLimiter`, `downloadStatusLimiter`).
   - Add structured `audit-helper.js` logging for every download request, completion, failure, link mint, cancel, retry, and expiry—strictly scrubbing URLs/tokens/secrets.

### Sub-Phase 2D — Admin Panel UI/UX Integration
1. Update `views/partials/Admin-Header.hbs` (superuser `Download Center` sidebar item).
2. Add `views/admin/download-jobs.hbs` + shared Download Configuration Modal & Active Jobs drawer (rendered strictly under `{{#if isSuperuser}}`), keeping Zeitnah dark/light palette intact.
3. Wire buttons in `views/admin/course-chapters.hbs`, `views/admin/chapters.hbs`, `views/admin/view-classes.hbs`, `views/admin/all-classes.hbs`, and `views/admin/watch-class.hbs`.

### Sub-Phase 2E — Automated Testing & Staged Validation
1. Author `test/download-system.test.js` covering all 20 cases from `08_TEST_MATRIX.md` (with mock S3/Mongo unit + Express integration tests).
2. Verify all existing suites (`npm run test:all` in `admin-panel` & `npm test` in `user-panel-zeitnah/backend`) pass with 0 regressions.
3. Stage test a real >4.5 GB multi-class chapter archive to verify ZIP64 header validity, RAM ceiling `< 100 MB` under PM2 cluster mode, and 24h cleanup.

---

## 3. Rollback & Backward Compatibility Strategy
- **Feature Toggle (`ENABLE_SUPERADMIN_DOWNLOADS=false`):** Routes return `503 Feature Disabled` and UI hides new buttons cleanly if disabled.
- **Additive Schema Only:** Zero existing collections or fields are renamed or removed; rollback requires zero database down-migrations.
- **Existing Endpoints Untouched:** `/course/:id/backup`, student playback APIs, and teacher portals continue working independently.
