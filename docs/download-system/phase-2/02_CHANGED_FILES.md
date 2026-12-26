# 02 — Changed Files Inventory

Observed directly via `git status --short` in both repositories at the completion of Phase 2. Pre-existing uncommitted files in `user-panel-zeitnah` were preserved untouched.

---

## 1. `admin-panel` — New Files Created (Phase 2)

| File | Purpose |
|---|---|
| `Helpers/download-source-helper.js` | Source resolution engine (S3, HLS original, private vault, official VdoCipher original), reason codes, ZIP path/filename sanitization & deduplication |
| `Helpers/download-helper.js` | Preflight engine, direct single-class signed URLs, atomic per-admin quota, duplicate deduplication, job CRUD, cancel, retry, link issuance |
| `Helpers/download-worker-helper.js` | Cluster-safe MongoDB slot semaphore worker, attempt fencing, streaming ZIP64 + SHA-256 + S3 multipart upload, stale lease & TTL cleanup |
| `routes/admin-downloads.js` | Superuser-only Express router (`/admin/downloads/*`) with CSRF, rate limiters, ownership guards & audit logging |
| `views/partials/admin/download-modal.hbs` | Pre-flight Download Configuration Modal & client controller (`window.ZeitnahDownloads`) |
| `views/admin/download-jobs.hbs` | Super Admin Download Center UI (status filters, progress bars, cancel/retry/download, unavailable asset modal) |
| `scripts/backfill-hls-originals.js` | Dry-run-by-default idempotent backfill script verifying legacy HLS original MP4/MOV objects via S3 `HeadObject` |
| `.env.example` | Documented environment configuration template including Phase 2 feature flags and limits (no real secrets) |
| `test/download-system.test.js` | Automated Phase 2 unit, security, race, ZIP extraction, cleanup, and template compilation test suite |

## 2. `admin-panel` — Existing Files Modified (Phase 2)

| File | Summary of Changes |
|---|---|
| `config/collections.js` | Added `DOWNLOAD_JOBS_COLLECTION` (`download_jobs`) and `DOWNLOAD_CONTROL_COLLECTION` (`download_control`) |
| `Helpers/index-helper.js` | Added indexes for `download_jobs`, partial unique `requestFingerprint` active index, and `audit_logs` download query indexes |
| `config/s3-storage.js` | Added `headS3Object`, `getSignedS3DownloadUrl`, `createS3MultipartUploadStream`, `deleteTemporaryArchive`, RFC 5987 filename encoding |
| `Helpers/vdocipher-helper.js` | Added `inspectDownloadEligibility`, `getOfficialOriginalDownloadLink`, trusted redirect host checks, strict `original && isDownloadable` filtering |
| `Helpers/class-helper.js` | Captured `originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType`, gated `archivedOriginalKey`; cleaned old/deleted originals on delete/update |
| `Helpers/course-helper.js` | Cleaned `originalVideoUrl` / `archivedOriginalKey` in `deleteChapterFiles`; persisted `originalFilename`, `sizeBytes`, `mimeType` on exercises |
| `Helpers/backup-helper.js` | Reused `download-source-helper` for HLS-safe video resolution, added `forceZip64: true`, client disconnect stream abort |
| `middleware/admin-locals.js` | Exposed `enableSuperadminDownloads` and `canAccessDownloads` (`isSuperuser && enableSuperadminDownloads`) |
| `routes/admin-curriculum.js` | Scoped `GET /class-video/:videoId` (`manage_classes`/`teacherOwnsCourse`); captured exercise file metadata; passed `courseId`/`courseName` to `view-classes` |
| `routes/admin-platform.js` | Added abort/failure audit logging around `/course/:id/backup` |
| `routes/teacher.js` | Captured exercise metadata cleanly; stripped `originalVideoUrl`/`archivedOriginalKey`/internal metadata from teacher responses |
| `app.js` | Mounted `/admin/downloads` router with `injectAdminLocals({ setAdminsFlag: true })` before `/admin` governance router |
| `bin/www` | Started `downloadWorker.startDownloadWorkerLoop()` + initial maintenance cycle on server listen; added `stopDownloadWorkerLoop()` to graceful shutdown |
| `package.json` | Added `test:downloads` script and included `test/download-system.test.js` in `test:all` |
| `views/partials/Admin-Header.hbs` | Added `canAccessDownloads`-gated Download Center sidebar item and included `{{> admin/download-modal}}` |
| `views/admin/course-chapters.hbs` | Added `canAccessDownloads`-gated Download Chapter buttons (cards & table) |
| `views/admin/chapters.hbs` | Added `canAccessDownloads`-gated Download Chapter buttons (cards & table) |
| `views/admin/view-classes.hbs` | Added `canAccessDownloads`-gated Download Chapter hero button & Download Class buttons (cards & table) |
| `views/admin/all-classes.hbs` | Added `canAccessDownloads`-gated Download Class buttons (cards & table) |
| `views/admin/watch-class.hbs` | Added `canAccessDownloads`-gated Download Class Assets button |

## 3. `user-panel-zeitnah/backend` — Files Modified in Phase 2

*(Note: Other modified/untracked files in `user-panel-zeitnah` already existed prior to Phase 2 and were preserved intact.)*

| File | Summary of Changes |
|---|---|
| `src/modules/courses/schemas/course.schema.ts` | Added optional metadata fields (`originalFilename`, `sizeBytes`, `mimeType` on `Exercise`; `originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType`, `archivedOriginalKey` on `CourseClass`) |
| `src/modules/courses/courses.service.ts` | Fixed `convertVideoToHls` to preserve `originalVideoUrl` and reject `.m3u8` overwrite; added `stripPrivateMediaMetadataFrom*` across student serializers |
| `src/modules/courses/phase2-course-hls-hardening.spec.ts` | Added unit tests verifying `convertVideoToHls` original preservation & zero private-field leakage in student responses |
