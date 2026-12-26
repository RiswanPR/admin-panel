# 01 — Master Audit: Zeitnah Chapter & Class Download System (Phase 1)

- **Project:** Zeitnah Academy / Zeitnah AEC Hub (`admin-panel` & `user-panel-zeitnah`)
- **Audit Scope:** Read-only architecture, storage, DRM, RBAC, UI/UX, infrastructure, and planning audit for a Super Admin–exclusive Class & Chapter Download System
- **Audit Date:** 2026-12-24
- **Mode:** STRICT READ-ONLY AUDIT (no source code, config, dependency, or database modifications performed)

### Evidence Classification Legend
Every statement in this audit suite uses the following evidence tags:
- **VERIFIED**: Directly observed in repository source code, configuration, templates, or schemas.
- **INFERRED**: Logically deduced from multiple verified code paths, defaults, or architectural constraints.
- **UNKNOWN**: Runtime environment property not determinable from repository source alone (e.g., EC2 root volume size, live S3 bucket storage totals, active PM2 vCPU count, Nginx live config on production host).
- **REQUIRES PROVIDER CONFIRMATION**: Depends on external SaaS/account configuration (e.g., VdoCipher account dashboard settings, API plan entitlements, AWS S3 bucket lifecycle/CORS rules).

---

## 1. Executive Summary

The Zeitnah LMS already contains an existing course-level ZIP backup feature (`GET /course/:id/backup` via `Helpers/backup-helper.js`) restricted to `verifySuperuser`, alongside dual video storage routing across **Amazon S3** (for `online` courses) and **VdoCipher DRM** (for `recording` courses). However, extending this into a production-grade **Chapter & Class Download System** exposes **five critical architectural & operational realities**:

1. **VdoCipher Raw Original Videos Are Not Guaranteed Retrievable & Local Uploads Are Deleted (`VERIFIED` / `REQUIRES PROVIDER CONFIRMATION`):**
   - `Helpers/class-helper.js` uploads recorded-course videos to VdoCipher (`L58-76`) and immediately unlinks the temporary disk file (`L79-81`). No archival copy is saved to S3.
   - `Helpers/vdocipher-helper.js` (`L280-341`) attempts to download a file via `GET https://dev.vdocipher.com/api/videos/{videoId}/files` filtered by `f.encryption_type === 'original' && f.isDownloadable`.
   - `Helpers/backup-helper.js` (`L17-18, L234`) explicitly warns that DRM-protected VdoCipher videos often cannot be downloaded programmatically and falls back to generating `video-info.json`. Whether VdoCipher's `/files` API exposes `isDownloadable: true` on production videos **REQUIRES PROVIDER CONFIRMATION** and cannot rely on DRM circumvention.
2. **HLS Conversion Overwrites S3 `videoUrl` With `.m3u8` (`VERIFIED` — CRITICAL BLOCKER):**
   - In `user-panel-zeitnah/backend/src/modules/courses/courses.service.ts` (`L3486-3493`), converting an S3 video to HLS overwrites `chapters[].classes[].videoUrl` in MongoDB from the uploaded MP4 key (e.g., `classes/videos/123.mp4`) to `hls/classes/videos/123/playlist.m3u8`.
   - `Helpers/backup-helper.js` (`L202-206`) assumes `classData.videoUrl` is the video file itself; on HLS-converted lessons, streaming `classData.videoUrl` yields a tiny `.m3u8` text playlist rather than `.mp4` video bytes, even though the original MP4 object may still exist in S3 (`INFERRED`).
3. **Synchronous HTTP ZIP Streaming Fails at Multi-GB Scale (`VERIFIED`):**
   - `backup-helper.js` streams `archiver('zip')` directly over a single HTTP GET response (`courses.hbs:703` via hidden `<iframe>` with a 5-minute cleanup timer). Node.js `http.Server` timeouts are 3600s (`bin/www:68-71`), and PM2 runs in `cluster` mode (`ecosystem.config.js:5-6`). A 10–50 GB chapter download cannot safely complete over a single synchronous browser GET request without resume/retry support, progress telemetry, or timeout resilience.
4. **No Dedicated "Learning Materials" Entity Exists Beyond Exercises (`VERIFIED`):**
   - Inside `courses.chapters[].classes[]`, attachments are stored solely in `exercises[]` (`_id`, `title`, `file`, `type`, `order`), supporting PDF, Excel, AutoCAD `.dwg`, and `.zip` (`config/multer.js:61-67`, `Helpers/course-helper.js:738-788`). Course-wide `assignments` (`Helpers/assignment-helper.js`) exist separately by `courseId`/`teacherId` with `attachments[]` and `submissions[]`, but have no chapter/class foreign key.
5. **Super Admin Gate Is Strong on `verifySuperuser`, With One Unscoped Preview Endpoint (`VERIFIED`):**
   - `verifySuperuser` (`middleware/auth.js:140-160`) re-validates the session against MongoDB (`adminHelpers.getAdminById`) on every request and checks `result.admin.role !== 'superuser'`.
   - However, `GET /class-video/:videoId` (`routes/admin-curriculum.js:585-621`) uses `verifyAdminOrTeacherLogin` without course ownership or `manage_classes` checks (an existing IDOR/excessive-privilege issue).

### Overall Verdict: **CONDITIONAL GO**
Proceeding to Phase 2 implementation is recommended **ONLY** if the architecture decouples single-class S3 direct signed downloads from asynchronous, MongoDB-backed, S3-staged Chapter ZIP jobs, resolves the HLS `.m3u8` vs. original MP4 pointer (`originalVideoUrl`), enforces `verifySuperuser` + CSRF + audit logging on all download routes, and treats unavailable VdoCipher originals strictly as non-bypassable `UNAVAILABLE` entries with explicit manifest reporting.

---

## 2. Current Architecture Findings (Exact File Paths & Line References)

### 2.1 Admin Panel Architecture (`admin-panel`) — `VERIFIED`
- **Runtime & Framework:** Node.js + Express `^4.18.2` (`package.json:45`), `express-handlebars` `^7.0.7` (`app.js:169-410`), native `mongodb` driver `^5.9.2` (`config/connection.js`, `package.json:53`), `express-session` + `connect-mongo` (`app.js:500-530`).
- **Portals & Route Mounting Order (`app.js:636-650`):**
  - `/admin/community` (`routes/admin-community.js`)
  - `/admin/catalogue` (`routes/admin-catalogue.js`)
  - `/admin` (`routes/admin-governance.js`)
  - `/finance` (`routes/finance.js`)
  - `/teacher` (`routes/teacher.js`)
  - `/` (`adminAuthRouter`, `adminStudentsRouter`, `adminTeachersRouter`, `adminFinanceTeamRouter`, `adminGamificationRouter`, `adminPlatformRouter`, `adminCurriculumRouter`)
- **Process Model (`ecosystem.config.js:1-20`):** PM2 `cluster` mode, `instances: 'max'`, `max_memory_restart: '2.5G'`, `node_args: '--max-old-space-size=2048'`.
- **HTTP Timeouts (`bin/www:68-71`):** `server.requestTimeout = 3600000` (1 hour), `headersTimeout = 3660000`, `keepAliveTimeout = 65000`, `timeout = 3600000`.
- **Security Middleware:** `helmet` CSP (`app.js:117-146`), `express-rate-limit` global limiter 300 req/15 min (`app.js:152-163`), `mongoSanitize` (`app.js:423-443`), cross-origin POST/PUT/PATCH/DELETE `Origin`/`Referer` verification (`app.js:445-486`), CSRF double-check via session token (`middleware/csrf.js`, `app.js:551-593`).

### 2.2 User Panel Backend Architecture (`user-panel-zeitnah/backend`) — `VERIFIED`
- **Runtime & Framework:** NestJS `^11.0.1` + Mongoose `^9.13.1` connecting to the **shared MongoDB database** (`courses`, `users`, `student_fee_ledgers`, `audit_logs`, etc.).
- **Shared Storage & Caching:** AWS SDK `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (`src/common/aws/s3.service.ts`, `signed-url.service.ts`), Upstash REST Redis (`@upstash/redis` in `src/modules/redis/redis.service.ts`). Note: `ioredis` is listed in `user-panel-zeitnah/backend/package.json:45` and referenced in a comment (`redis.constants.ts:1`), while `redis.service.ts` uses `@upstash/redis`. `admin-panel` has **no Redis dependency**.
- **Video Playback & HLS Conversion (`src/modules/courses/courses.service.ts`, `courses.controller.ts`, `hls.service.ts`):**
  - Supports VdoCipher OTP playback and S3 signed URL / HLS `.m3u8` proxied playlist playback.
  - Exposes `POST /api/courses/video/:classId/convert-to-hls` (`courses.controller.ts:289-295`), gated by `JwtAuthGuard` + `isPlatformAdmin(req.user)`.

### 2.3 Course → Chapter → Class → Exercise Data Model — `VERIFIED`
- **MongoDB Collection:** `courses` (`config/collections.js:7`). Embedded hierarchical document (`Helpers/course-helper.js:97-112, 419-431`; `Helpers/class-helper.js:90-101`; `user-panel-zeitnah/backend/src/modules/courses/schemas/course.schema.ts`):
  - **Course:** `_id`, `name`, `Total_Fees`, `price`, `courseFee`, `currency`, `accessType` (`free`|`paid`), `type` (`online`|`recording`), `description`, `image` (S3 key), `order`, `chapters[]`.
  - **Chapter (embedded in `course.chapters[]`, `_id: false`):** `uniqueCode` (string timestamp + courseId), `title`, `package`, `order`, `description`, `imageName` (S3 key), `courseId`, `classes[]`. Note: `views/admin/watch-class.hbs:71` references `chapter.name` while `course-helper.js:420` writes `chapter.title` (`backup-helper.js:176` falls back `chapter.title || chapter.name`).
  - **Class (embedded in `chapter.classes[]`):** `_id` (ObjectId), `title`, `order`, `duration` (numeric seconds in admin, string in Mongoose schema), `description`, `thumbnail` (S3 key), `videoSource` (`'s3'` | `'vdocipher'`), `videoId` (VdoCipher ID or null), `videoUrl` (S3 key/URL or `.m3u8` HLS key or null), `createdAt`, `exercises[]`.
  - **Exercise (embedded in `class.exercises[]`):** `_id` (ObjectId), `title`, `file` (S3 key), `type` (`'pdf'` | `'excel'` | `'autocad'` | `'zip'`), `order`.
- **Standalone Related Collections:**
  - `assignments` (`config/collections.js:11`, `Helpers/assignment-helper.js:27-37`): scoped to `courseId` & `teacherId` (`attachments[]`, `submissions[]`) — **not linked to chapter or class**.
  - `cover_images` (`config/collections.js:12`): reusable Media Library thumbnails selected by `coverImageUrl`.

### 2.4 Complete Video Lifecycle Trace (Upload → Storage → Playback → Deletion) — `VERIFIED`

1. **Upload Ingestion (Browser → Express + Multer Disk):**
   - **UI:** `views/admin/add-class.hbs:95-146` (or `teacher/add-class`) sends `multipart/form-data` with `video` (`.mp4`/`.mov`, max **5 GB**) and `coverImageUrl` (Media Library S3 key).
   - **Middleware:** `config/multer.js:121-141` (`uploadClass`) stores video to `./temp/videos/<timestamp>-<rand>.<ext>`.
   - **Route:** `routes/admin-curriculum.js:510-590` (requires `verifyLogin` + `requireCapability('manage_classes')`) or `routes/teacher.js:397-494` (`verifyTeacherLogin` + `teacherOwnsCourse`). Extracts video duration via `clientDuration` or `ffprobe-static` (`L543-562`), inspects `course.type || 'recording'`.
2. **Provider Routing & Storage (`Helpers/class-helper.js:43-118`, `391-415`):**
   - **Path A — Online-Session Courses (`course.type === 'online'`):** Streams temp file via AWS S3 multipart upload (`uploadFileToS3` in `config/s3-storage.js:191-225`, 10 MB partSize, queueSize 2, max 5 GiB) to `classes/videos/<ts>-<rand>.<ext>` (on `addClass`) or `class-videos/<ObjectId>.<ext>` (on `updateClass`). Sets `videoSource = 's3'`, `videoUrl = <S3 key>`, `videoId = null`. Deletes temp disk file (`L79-81`, `L410`).
   - **Path B — Recorded Courses (`course.type === 'recording'` or unset):** Calls `vdocipherHelper.uploadVideo(videoPath, title)` (`Helpers/vdocipher-helper.js:109-215`) which requests upload credentials (`PUT https://dev.vdocipher.com/api/videos`) and streams the file via FormData to VdoCipher's S3 bucket. Sets `videoSource = 'vdocipher'`, `videoId = <vdoId>`, `videoUrl = null`. **Immediately deletes local temp file** (`L79-81`).
   - **Post-Upload Optional HLS Conversion (`user-panel-zeitnah` only):** `CoursesService.convertVideoToHls` (`courses.service.ts:3448-3496`) + `HlsService.convertVideoToHls` (`hls.service.ts:53-163`) downloads an S3 MP4 into `/tmp/hls-*`, transcodes 720p H.264 `.ts` + `playlist.m3u8` via `ffmpeg`, uploads segments to `hls/<prefix>/playlist.m3u8`, and **overwrites `videoUrl` in MongoDB with `hls/<prefix>/playlist.m3u8`** (leaving the original MP4 unreferenced in S3).
   - **Note on Fallback Mismatch:** `courses.service.ts:161-164` falls back to `'s3'` for `type === 'recording'` and `'vdocipher'` otherwise when `videoSource` is empty—the exact inverse of `class-helper.js` when creating classes (`online` -> `'s3'`, `recording` -> `'vdocipher'`).
3. **Playback:**
   - **Admin Panel (`routes/admin-curriculum.js:585-621, 675-745`, `views/admin/view-classes.hbs:630-687`, `views/admin/watch-class.hbs:30-45, 204-219`):**
     - `s3`: `decorateClass` (`Helpers/image-url-helper.js:55-71`) calls `getS3ReadUrl` (`config/s3-storage.js:168-182`), returning a 1-hour (`AWS_S3_SIGNED_URL_EXPIRES || 3600`) pre-signed URL rendered in HTML5 `<video>`.
     - `vdocipher`: Frontend fetches `GET /class-video/:videoId`, which requests a 300s OTP from VdoCipher API and renders `https://player.vdocipher.com/v2/?otp=...&playbackInfo=...` inside an `<iframe>`.
   - **User Panel (`user-panel-zeitnah/.../courses.service.ts:3219-3306`):** Enforces JWT auth, enrollment, and fee-ledger access (`student_fee_ledgers`), then issues VdoCipher OTP (with watermark payload), 24h S3 signed URL for raw MP4, or proxied HLS playlist with signed `.ts` segment URLs (`playlist.m3u8?pt=...`).
4. **Deletion:**
   - **Single Class (`Helpers/class-helper.js:152-255`):** Deletes S3 video (`deleteFromS3`) if `videoSource === 's3'`, or VdoCipher video (`vdocipherHelper.deleteVideo`) if `videoId`, plus all `exercises[].file` objects from S3 (note: thumbnail S3 deletion on class delete is commented out at `L210-217`, and HLS directory cleanup if converted is absent).
   - **Chapter / Course (`Helpers/course-helper.js:22-79, 186-218, 483-532`):** Recursively deletes chapter cover, all class videos (S3 or VdoCipher), thumbnails, and exercises, then pulls chapter / deletes course document.

### 2.5 Existing Download & Background Job Infrastructure — `VERIFIED`
- **Existing Download Utilities:**
  - `Helpers/backup-helper.js`: `downloadCourseBackup(courseId, res)` via `GET /course/:id/backup` (`routes/admin-platform.js:199-216`, superuser-only). Uses `archiver ^7.0.1`. **No chapter-only or class-only endpoints exist.**
  - `Helpers/settings-helper.js`: `exportStudentsCSV`, `exportCoursesJSON`, `fullBackup` (writes sync to `backups/` and serves via `res.download()` then `fs.unlinkSync()`).
- **Existing Background Jobs:**
  - `node-cron ^4.2.1` (`app.js:68-85`): runs orphaned temp upload cleanup (`>2h` in `temp/videos`, `temp/exercises`) every 2h, and student expiry check daily at `00:00`.
  - `Helpers/finance-scheduler-helper.js`: `setInterval` every 15 min (`unref()`-ed) with in-memory `isRunning` lock. **Important limitation:** Under PM2 `cluster` mode (`instances: 'max'`), in-memory locks/queues are isolated per worker unless coordinated via MongoDB or Redis.

---

## 3. Confirmed Source-File Availability Summary

| Asset Category | Storage Location | Source Retained? | Authorized Server Download? | Metadata / Size / Original Name? | Notes |
|---|---|---|---|---|---|
| **Online Course Videos (`videoSource='s3'`, MP4/MOV)** | AWS S3 (`classes/videos/...` or `class-videos/...`) | **Yes** (`VERIFIED`) | **Yes** via S3 SDK / pre-signed URL (`VERIFIED`) | Size/ContentType via S3 `HeadObject` (`VERIFIED`); Original filename **not saved** (`VERIFIED`) | Unless overwritten by HLS conversion (`CRITICAL`) |
| **HLS-Converted S3 Videos (`videoUrl` ends with `.m3u8`)** | AWS S3 (`hls/<prefix>/playlist.m3u8` + `.ts`) | Original MP4 left in S3 at pre-HLS key, **pointer lost in DB** (`INFERRED`) | `.m3u8`/`.ts` readable; original MP4 key lost unless derived or preserved (`VERIFIED`) | Original key not tracked (`VERIFIED`) | **Must fix HLS pointer preservation before bulk ZIP** |
| **Recorded Course Videos (`videoSource='vdocipher'`)** | VdoCipher Cloud (`videoId`) | Temp upload deleted (`class-helper.js:79`); DRM in VdoCipher (`VERIFIED`) | **API checks `/files` (`vdocipher-helper.js:280`)**, but DRM-protected videos typically forbid raw download (`REQUIRES PROVIDER CONFIRMATION`) | Duration & title via `/videos/{id}`; file bytes only if downloadable (`VERIFIED`) | **Never bypass DRM; classify unavailable if VdoCipher rejects/returns none** |
| **Class Exercises / Materials (`exercises[]`)** | AWS S3 (`exercises/<ts>-<rand>.<ext>`) | **Yes** (`VERIFIED`) | **Yes** via S3 SDK / pre-signed URL (`VERIFIED`) | `title`, `type` in DB; size via S3 `HeadObject`; original filename **not saved** (`VERIFIED`) | PDF, XLS/XLSX, DWG, ZIP |
| **Thumbnails & Covers** | AWS S3 (`courses/`, `covers/`, `chapter-images/`) | **Yes** (`VERIFIED`) | **Yes** (`VERIFIED`) | Size via `HeadObject` (`VERIFIED`) | Useful as optional class/chapter metadata in ZIP |
| **Course Assignments (`assignments` collection)** | AWS S3 + MongoDB (`assignments`) | **Yes** (`VERIFIED`) | **Yes** if linked by `courseId` (`VERIFIED`) | `title`, `attachments[]`, `submissions[]` (`VERIFIED`) | Course-scoped only, not linked to chapter/class |

*(See `02_VIDEO_SOURCE_CAPABILITY_MATRIX.md` for the full provider and cost matrix.)*

---

## 4. Technical Blockers & Findings

1. **BLOCKER-1 (HLS Metadata Overwrite):** `user-panel-zeitnah` `convertVideoToHls` mutates `videoUrl` in place from `.mp4` to `hls/.../playlist.m3u8` without preserving `originalVideoUrl`. Phase 2 must support resolving/restoring the original MP4 key and stop overwriting `originalVideoUrl` in future HLS conversions.
2. **BLOCKER-2 (VdoCipher Original Source Unavailability):** Because `admin-panel` unlinks uploaded MP4/MOV files right after `vdocipherHelper.uploadVideo()`, and VdoCipher DRM protects processed streams, any existing VdoCipher class where `/api/videos/{id}/files` has no `isDownloadable: true` original file **cannot** be downloaded legally/technically. Phase 1 classifies these as `UNAVAILABLE (DRM_PROTECTED)` unless VdoCipher account config supports original download or S3 archival copies are stored on future uploads.
3. **BLOCKER-3 (PM2 Cluster State Isolation & Sync HTTP Timeouts):** `ecosystem.config.js` runs multiple Node worker processes (`instances: 'max'`). Synchronous HTTP ZIP streaming (`backup-helper.js`) lacks `forceZip64`, abort propagation on client disconnect, retry/range support, and multi-worker job tracking, risking broken downloads and `max_memory_restart` crashes for multi-GB chapters.
4. **BLOCKER-4 (Missing Byte-Size & Filename Persistence):** Neither `classes[]` nor `exercises[]` stores `sizeBytes` or `originalFilename`. Pre-download size estimation requires batched S3 `HeadObjectCommand` lookups (plus caching) or schema backfill.
5. **BLOCKER-5 (Unscoped Existing Preview Endpoint):** `GET /class-video/:videoId` (`routes/admin-curriculum.js:585`) only enforces `verifyAdminOrTeacherLogin`, allowing any admin/teacher who guesses a `videoId` to mint a VdoCipher OTP.

---

## 5. Security Risks & Severity Classifications

| ID | Risk | Severity | Current Status / Proposed Mitigation |
|---|---|---|---|
| **SEC-01** | **DRM Circumvention / Key Exposure** | **CRITICAL** | Never decrypt VdoCipher streams or call OTP endpoints for download. Only use official `/files` metadata if provider-authorized, or dual-archive authorized source MP4s to private S3 on upload. |
| **SEC-02** | **Broken Access Control on Download & Video Endpoints** | **CRITICAL** | Enforce `verifyAdminLogin` + `verifySuperuser` + live DB role revalidation on every download route; never rely on `{{#if isSuperuser}}` alone. Remediate `/class-video/:videoId` scope. |
| **SEC-03** | **ZIP Slip / Path Traversal via Chapter/Class/Exercise Titles** | **HIGH** | Strict multi-layer sanitization (`path.posix.basename`, allowlist regex, control-char/dot-segment stripping, collision suffixing `01 - Title (2)`), preventing `../` inside archives or `Content-Disposition`. |
| **SEC-04** | **Signed URL & Token Leakage** | **HIGH** | Short TTL (120s–300s) on S3 download pre-signed URLs; `Referrer-Policy: no-referrer`; never store signed URLs or `VDOCIPHER_API_SECRET` in `audit_logs`, `manifest.json`, or `download_jobs`. |
| **SEC-05** | **SSRF via External Video/Attachment URLs** | **HIGH** | `getS3ObjectStream` and downloaders must restrict to validated configured `AWS_S3_BUCKET_NAME` object keys (`extractPathFromUrl`), rejecting arbitrary `http(s)://` URLs or non-S3 hosts. |
| **SEC-06** | **Resource / Disk Exhaustion & Queue DoS** | **HIGH** | Cap per-superuser concurrent jobs (e.g., max 2 active jobs), global worker concurrency (max 1–2 jobs per node), max archive size cap (configurable e.g. 50 GB), stream via S3 multipart upload instead of full local ZIP persistence when possible, and enforce TTL cleanup cron. |
| **SEC-07** | **Session Hijacking / Mid-Job Role Demotion** | **MEDIUM** | Revalidate `superuser` status in MongoDB both when queuing a job AND right before minting each download URL (`validateAndRefreshAdmin` + `verifySuperuser`). |
| **SEC-08** | **CSRF on State-Changing Download Actions** | **MEDIUM** | All job creation (`POST`), cancellation (`POST`), and retry (`POST`) endpoints must require `verifyCsrf` (`X-CSRF-Token` / `_csrf`) and same-origin validation (`app.js:445`). |

---

## 6. Recommended Architecture Summary

1. **Single-Class Downloads (`Video`, `Materials`, or `Complete Package`):**
   - **Individual Video (S3 MP4) or Single Attachment (PDF/XLS/DWG/ZIP):** Issue an on-demand **short-lived S3 Pre-Signed URL** (120s–300s TTL) with `ResponseContentDisposition: attachment; filename="..."` + `ResponseContentType` **after** `verifySuperuser` DB check and audit logging. Browser downloads directly from S3 with native **HTTP Range Request (`206 Partial Content`)**, multi-GB support, zero Node.js RAM/CPU overhead, and browser pause/resume.
   - **Complete Class Package (Video + Exercises) when >1 file:** Either stream sequentially using `archiver` with `forceZip64: true` and `res.on('close')` abort handling (safe for single classes ≤ 5 GB with dedicated timeout/rate-limit guards) OR enqueue the unified async job pipeline for classes > threshold (e.g. > 2 GB).
2. **Chapter Bulk Downloads (Asynchronous MongoDB Job + Streaming Worker + Temporary S3 Archive):**
   - **Avoid BullMQ/Redis for `admin-panel`:** `admin-panel` has no Redis dependency (`user-panel-zeitnah` uses serverless `@upstash/redis` REST, which is incompatible with BullMQ's persistent Lua/blocking TCP semantics). Adding a standalone Redis server increases ops surface unnecessarily.
   - **MongoDB-Coordinated Worker (`download_jobs` collection):** Super admin clicks **Download Chapter** → `POST /downloads/jobs` creates a `QUEUED` job in MongoDB (atomic claim via `findOneAndUpdate` ensures exact single execution across PM2 cluster workers).
   - **Zero-Memory-Buffering Stream Pipeline:** Worker pipes S3 object streams (`GetObjectCommand`) sequentially into `archiver('zip', { zlib: { level: 1 }, forceZip64: true })` (level 1 or 0 `store` for already-compressed MP4/ZIP to slash CPU!), piping archive output directly into `@aws-sdk/lib-storage` `Upload` multipart stream (`downloads/temp-archives/<jobId>/<slug>.zip`, `partSize: 10 MiB, queueSize: 2`, ~20 MB RAM peak!). Updates progress in MongoDB atomically.
   - **Delivery & Cleanup:** Upon `COMPLETED` / `PARTIAL`, Super Admin receives a 5-minute S3 pre-signed `GetObject` URL (supporting `Range` requests & resume for 10–50 GB archives across any PM2 worker or reverse proxy). A cleanup cron + S3 Lifecycle rule deletes expired archives after **24 hours** (`EXPIRED`).

---

## 7. Dependencies, Complexity, Migration & Compatibility

- **Required New Dependencies:** **None strictly required** for Phase 2 core! `archiver (^7.0.1)`, `@aws-sdk/client-s3 (^3.1063.0)`, `@aws-sdk/lib-storage (^3.1063.0)`, `@aws-sdk/s3-request-presigner (^3.1073.0)`, `node-cron (^4.2.1)`, `axios`, and `mongodb (^5.9.2)` are already installed in `admin-panel/package.json`. Optional: `@aws-sdk/client-s3` `HeadObjectCommand` (already inside installed package).
- **Estimated Implementation Complexity:** **Medium–High (5–7 engineering days + 2 days QA/load testing)**.
- **Files Requiring Modification in Phase 2 (`admin-panel` & optional additive sync in `user-panel-zeitnah`):**
  - *New:* `Helpers/download-helper.js`, `Helpers/download-worker-helper.js`, `routes/admin-downloads.js`, `views/admin/download-jobs.hbs` (or partial modal/drawer).
  - *Modified (`admin-panel`):* `config/collections.js`, `config/s3-storage.js` (`headS3Object`, `getSignedS3DownloadUrl`), `Helpers/index-helper.js`, `Helpers/class-helper.js` (optional archival + metadata capture), `Helpers/course-helper.js` (metadata capture on exercise upload), `Helpers/vdocipher-helper.js` (strict `/files` inspect-only without OTP fallback myths), `Helpers/backup-helper.js` (fix ZIP64 / HLS pointer / abort), `routes/admin-curriculum.js` (tighten `/class-video/:videoId` + expose UI flags), `routes/admin-platform.js` (`mount` download routes / `/course/:id/backup` alignment), `app.js` (mount `/downloads` or `/admin/downloads`, startup stale-job recovery + TTL cron), `views/admin/courses.hbs`, `views/admin/course-chapters.hbs`, `views/admin/chapters.hbs`, `views/admin/view-classes.hbs`, `views/admin/all-classes.hbs`, `views/admin/watch-class.hbs`, `views/partials/Admin-Header.hbs`.
  - *Modified (`user-panel-zeitnah/backend`):* `src/modules/courses/schemas/course.schema.ts` (additive optional metadata fields), `src/modules/courses/courses.service.ts` (`convertVideoToHls` must preserve `originalVideoUrl` instead of discarding original key; fix `getClassVideoSource` default parity).
- **Migration Requirements:** Additive only (no destructive schema changes). Optional backfill script to detect existing HLS-converted classes (`videoUrl` ending `.m3u8`) and populate `originalVideoUrl` if `hls/<key>` maps back to existing S3 `HeadObject` MP4. Add S3 Lifecycle expiration rule (`24h` / `1d` prefix expiration on `downloads/temp-archives/`).
- **Backward Compatibility:** **100% preserved.** Existing student playback (`GET /api/courses/video/:classId`, VdoCipher OTP, HLS playlists) and teacher workflows are untouched, except fixing `convertVideoToHls` to preserve `originalVideoUrl` additively.
- **Production Readiness Assessment:** Existing `/course/:id/backup` is **NOT** production-ready for large multi-GB chapters or HLS classes. With Phase 2's S3-staged async ZIP worker, direct signed URLs, and manifest transparency, the system will be production-ready up to **50 GB** per chapter archive (subject to S3 lifecycle/egress budget sign-off and VdoCipher source policy confirmation).
