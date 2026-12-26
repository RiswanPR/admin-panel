# 03 — Super Admin Download API Reference

All endpoints are mounted under `/admin/downloads` in `admin-panel/routes/admin-downloads.js`.

**Global Guards Applied to All Routes:**
- `verifyAdminLogin` + live DB `verifySuperuser` (`admin.role === 'superuser'`, active account)
- Feature gate (`ENABLE_SUPERADMIN_DOWNLOADS=true`; returns `503 FEATURE_DISABLED` otherwise)
- `Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`, `Referrer-Policy: no-referrer`
- `verifyCsrf` + same-origin verification on all `POST` endpoints

---

## Endpoints

### 1. `GET /admin/downloads`
Renders the **Download Center** HTML view (`views/admin/download-jobs.hbs`), or returns JSON when `Accept: application/json`.
- **Query:** `status` (`all` | `QUEUED` | `PROCESSING` | `COMPLETED` | `PARTIAL` | `FAILED` | `CANCELLED` | `EXPIRED`), `page` (`1`), `limit` (`15`, max `50`).
- **Rate Limit:** 300 req / 15 min.

### 2. `GET /admin/downloads/preflight`
Evaluates downloadable eligibility, S3 sizes, and unavailable items without leaking internal S3 bucket keys or signed URLs.
- **Query Parameters:** `scope` (`chapter` | `class`), `courseId` (ObjectId), `chapterCode` (`[a-zA-Z0-9_-]{1,128}`), `classId` (ObjectId when `scope=class`), `includeVideos`, `includeExercises`, `includeThumbnails`.
- **Success (`200 OK`):** `{ success: true, preflight: { scope, course, chapter, targetClass, options, summary: { totalClasses, requestedFiles, availableFiles, unavailableFiles, knownEstimatedBytes, unknownSizeFilesCount, hasUnknownSizes, estimatedHuman, maxArchiveBytes, exceedsMaxSize, partialArchiveRequired, hasDownloadableAssets }, chapterCover, items, unavailableItems } }`

### 3. `POST /admin/downloads/class/:classId/asset`
Issues a short-lived signed download URL for a single class video (`assetType: 'video'`) or single exercise resource (`assetType: 'exercise'`).
- **Body:** `{ courseId, chapterCode, assetType: "video" | "exercise", exerciseId? }`
- **Success (`200 OK`):** `{ success: true, downloadUrl, filename, contentType, sizeBytes, provider, expiresInSeconds }`
- **Errors:** `400` (invalid params or multi-file request), `404` (hierarchy mismatch), `409` (`DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL` / `HLS_ORIGINAL_MISSING` / `S3_OBJECT_MISSING`), `503` (feature disabled).

### 4. `POST /admin/downloads/jobs`
Recomputes preflight server-side, enforces limits and per-admin atomic quota (`MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS`), deduplicates identical active requests, and enqueues an asynchronous ZIP64 job.
- **Body:** `{ scope: "chapter" | "class", courseId, chapterCode, classId?, includeVideos, includeExercises, includeThumbnails }`
- **Success (`202 Accepted` / `200 OK` if deduplicated):** `{ success: true, deduplicated: boolean, job, message }`
- **Errors:** `400` (`EMPTY_DOWNLOAD` / `ARCHIVE_SIZE_LIMIT_EXCEEDED`), `429` (`PER_ADMIN_QUEUE_LIMIT_REACHED` or rate limit).

### 5. `GET /admin/downloads/jobs`
Lists paginated jobs owned by the active superuser.
- **Query:** `status`, `page`, `limit`.
- **Success (`200 OK`):** `{ success: true, jobs, summary: { activeCount, readyCount, partialCount, failedCount }, pagination, filters }`.

### 6. `GET /admin/downloads/jobs/:jobId`
Polls status & progress for a single job owned by the active superuser.
- **Errors:** `400` invalid ObjectId, `403` non-owner, `404` not found.

### 7. `POST /admin/downloads/jobs/:jobId/download-link`
Revalidates live DB `superuser` status, ownership, job readiness (`COMPLETED` / `PARTIAL`), non-expiration, S3 `HeadObject` size/existence, and integrity SHA-256 metadata, then mints a 120s S3 `GetObject` pre-signed URL (`ResponseContentDisposition: attachment`).
- **Success (`200 OK`):** `{ success: true, downloadUrl, filename, sizeBytes, expiresInSeconds, expiresAt, status, sha256 }`
- **Errors:** `409` (not ready), `410` (`ARCHIVE_EXPIRED` / `ARCHIVE_OBJECT_MISSING`).

### 8. `POST /admin/downloads/jobs/:jobId/cancel`
Cancels `QUEUED` jobs immediately (releasing quota slot) or flags `PROCESSING` jobs (`cancelRequested: true`) for cooperative abort.

### 9. `POST /admin/downloads/jobs/:jobId/retry`
Re-queues `FAILED`, `PARTIAL`, `CANCELLED`, or `EXPIRED` jobs (up to `MAX_JOB_RETRY_ATTEMPTS = 3`), re-verifying hierarchy and per-admin quota.
