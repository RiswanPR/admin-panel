# 05 — Database, API & Audit Trail Design

---

## 1. Compatibility Assessment (`admin-panel` & `user-panel-zeitnah`)

- **Shared MongoDB Cluster:** Both `admin-panel` (native `mongodb` driver `^5.9.2`) and `user-panel-zeitnah/backend` (Mongoose `^9.13.1`) read and write the same `courses` and `audit_logs` collections (`VERIFIED`).
- **Scope Separation:**
  - All download endpoints **live exclusively in `admin-panel`** behind `verifyAdminLogin` + `verifySuperuser` + session CSRF.
  - `user-panel-zeitnah/backend` **must NOT expose any download endpoints**. Its only Phase 2 change is an additive schema/service fix so `POST /api/courses/video/:classId/convert-to-hls` preserves `originalVideoUrl` instead of discarding it.

---

## 2. MongoDB Schema Changes

### 2.1 Existing `courses` Collection (Additive Optional Fields — 100% Backward Compatible)
In `admin-panel` (`Helpers/class-helper.js`, `Helpers/course-helper.js`) and `user-panel-zeitnah` (`course.schema.ts`):

- On `chapters[].classes[]`:
  - `originalVideoUrl`: `string | null` — Preserves raw uploaded MP4/MOV S3 key even if `videoUrl` is later updated to `hls/.../playlist.m3u8`.
  - `originalFilename`: `string | null` — Sanitized original upload filename (e.g. `Lecture_04_Foundation.mp4`).
  - `videoSizeBytes`: `number | null` — Exact uploaded video byte size (`files.video[0].size`).
  - `videoMimeType`: `string | null` — e.g. `video/mp4`, `video/quicktime`.
  - `vdocipherDownloadable`: `boolean | null` — Cached API probe flag (optional).
  - `materials`: `Array<{ _id, title, file, originalFilename, sizeBytes, mimeType, type, order }>` — Future-ready optional array alongside `exercises[]` if dedicated non-exercise materials are added later.
- On `chapters[].classes[].exercises[]`:
  - `originalFilename`: `string | null` — Original filename uploaded via `multer`.
  - `sizeBytes`: `number | null` — Exact byte size (`req.file.size`).
  - `mimeType`: `string | null` — Verified MIME type.

> **Note:** Existing documents missing these fields continue working seamlessly; Pre-Flight falls back to S3 `HeadObjectCommand` for `sizeBytes` and sanitized `title + ext` for filenames.

### 2.2 New Collection: `download_jobs` (`config/collections.js`)
Justified because PM2 runs in `cluster` mode (`instances: 'max'`) with no Redis in `admin-panel`. Reusing MongoDB avoids adding a new Redis/BullMQ dependency while giving durable cross-worker locking, progress tracking, history, and retry metadata.

```js
// Document structure for `download_jobs`
{
  _id: ObjectId,
  jobCode: "DL-20261224-8F3A1C",     // Human-friendly reference
  scope: "chapter" | "class",
  courseId: ObjectId,
  courseName: String,
  chapterCode: String,               // e.g. "17350123456<courseId>"
  chapterTitle: String,
  classId: ObjectId | null,          // Set only when scope === "class"

  options: {
    includeVideos: Boolean,
    includeExercises: Boolean,
    includeMaterials: Boolean,
    includeThumbnails: Boolean,
    compressionLevel: Number         // 0 or 1
  },

  status: "QUEUED" | "PROCESSING" | "COMPLETED" | "PARTIAL" | "FAILED" | "CANCELLED" | "EXPIRED",
  cancelRequested: Boolean,

  requestedBy: {
    adminId: ObjectId,
    name: String,
    email: String,
    role: "superuser"                // Enforced at creation
  },

  stats: {
    totalClasses: Number,
    requestedFileCount: Number,
    availableFileCount: Number,
    unavailableFileCount: Number,
    processedFileCount: Number,
    failedFileCount: Number,
    estimatedBytes: Number,
    processedBytes: Number,
    archiveSizeBytes: Number | null,
    progressPercent: Number          // 0..100
  },

  itemsSummary: {
    unavailableItems: [
      { classId: String, classTitle: String, assetType: String, reasonCode: String, message: String }
    ],
    failedItems: [
      { classId: String, classTitle: String, assetType: String, error: String }
    ]
  },

  storage: {
    provider: "s3",
    bucket: String,
    archiveKey: String | null,       // "downloads/temp-archives/<jobId>/<slug>.zip" (NEVER store signed URL)
    archiveFilename: String,         // Sanitized ZIP filename
    sha256: String | null
  },

  worker: {
    pid: Number | null,
    hostname: String | null,
    claimedAt: Date | null,
    heartbeatAt: Date | null,
    attempt: Number                  // Incremented on retry
  },

  failureReason: String | null,      // Sanitized error message (never raw Axios headers/secrets)
  createdAt: Date,
  startedAt: Date | null,
  completedAt: Date | null,
  expiresAt: Date | null,            // completedAt + 24h
  cleanedAt: Date | null,
  updatedAt: Date
}
```

### 2.3 Required MongoDB Indexes (`Helpers/index-helper.js`)
```js
[collection.DOWNLOAD_JOBS_COLLECTION, { status: 1, createdAt: 1 }],                 // Worker queue claim
[collection.DOWNLOAD_JOBS_COLLECTION, { 'requestedBy.adminId': 1, createdAt: -1 }], // Super Admin history
[collection.DOWNLOAD_JOBS_COLLECTION, { courseId: 1, chapterCode: 1, createdAt: -1 }],
[collection.DOWNLOAD_JOBS_COLLECTION, { status: 1, expiresAt: 1 }],                 // Expiry cleanup sweep
[collection.DOWNLOAD_JOBS_COLLECTION, { status: 1, 'worker.heartbeatAt': 1 }],      // Stale worker reaper
[collection.DOWNLOAD_JOBS_COLLECTION, { jobCode: 1 }, { unique: true }],
[collection.AUDIT_LOG_COLLECTION, { action: 1, createdAt: -1 }],                    // Filter download audit logs
[collection.AUDIT_LOG_COLLECTION, { entityType: 1, entityId: 1, createdAt: -1 }]
```

---

## 3. Job Lifecycle State Machine

```text
               +-----------+
               |  QUEUED   |<--------------------------+ (Retry by Superuser)
               +-----+-----+                           |
                     | (Worker atomic claim)           |
                     v                                 |
               +-----------+    (cancelRequested)  +---+-------+
               |PROCESSING +---------------------->| CANCELLED |
               +--+--+--+--+                       +-----------+
                  |  |  |
   (All ok)       |  |  | (0 files / fatal err / worker crash)
   +--------------+  |  +----------------+
   v                 | (Some unavailable |
+-----------+        |  or partial fail) v
| COMPLETED |        v             +-----------+
+-----+-----+  +-----------+       |  FAILED   +---(Retry)--> QUEUED
      |        |  PARTIAL  |       +-----------+
      |        +-----+-----+
      |              |
      +------+-------+
             | (expiresAt < now & S3 object deleted)
             v
       +-----------+
       |  EXPIRED  |
       +-----------+
```

---

## 4. API Endpoints & Contracts (`routes/admin-downloads.js`)

Mounted at `/admin/downloads` with router-wide guard:
`router.use(verifyAdminLogin, verifySuperuser)` + `validateObjectIds` + `verifyCsrf` on all `POST` endpoints + dedicated `downloadLimiter`.

### 4.1 Pre-Flight Eligibility & Size Estimation
- **Endpoint:** `GET /admin/downloads/preflight`
- **Query:** `scope=chapter|class`, `courseId`, `chapterCode`, `classId` (required if `scope=class`), `includeVideos=true|false`, `includeExercises=true|false`, `includeMaterials=true|false`, `includeThumbnails=true|false`
- **Response (`200 OK`):**
```json
{
  "success": true,
  "scope": "chapter",
  "course": { "id": "66f1...", "name": "Revit BIM Masterclass", "type": "online" },
  "chapter": { "uniqueCode": "1735012345666f1...", "title": "Module 01 - Families" },
  "summary": {
    "totalClasses": 12,
    "requestedFiles": 24,
    "availableFiles": 22,
    "unavailableFiles": 2,
    "estimatedBytes": 4831838208,
    "estimatedHuman": "4.50 GB",
    "recommendedMode": "async_archive",
    "maxArchiveBytes": 53687091200,
    "exceedsMaxSize": false
  },
  "items": [
    {
      "classId": "66f2...",
      "title": "01 - Creating Parametric Families",
      "video": { "source": "s3", "eligible": true, "status": "AVAILABLE", "sizeBytes": 412849201, "ext": ".mp4" },
      "exercisesCount": 2,
      "exercisesAvailableCount": 2,
      "exercisesBytes": 14502010
    }
  ]
}
```

### 4.2 Direct Single-Class Asset Download
- **Endpoint:** `POST /admin/downloads/class/:classId/asset`
- **Body:** `{ courseId, chapterCode, assetType: "video" | "exercise" | "material", exerciseId?: string }`
- **Behavior:** Re-validates `verifySuperuser`, resolves exact S3 key from MongoDB (`originalVideoUrl || videoUrl` for S3, or official `/files` if VdoCipher downloadable), generates 120s S3 signed URL with `ResponseContentDisposition: attachment; filename="..."`, logs `download.class.asset` audit event, and returns JSON `{ success: true, downloadUrl, filename, sizeBytes, expiresInSeconds: 120 }` (`Cache-Control: no-store`).
- **Unavailable Response (`409 Conflict`):** `{ success: false, code: "DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL", message: "This VdoCipher DRM video cannot be exported via API." }`

### 4.3 Create Bulk / Package Download Job
- **Endpoint:** `POST /admin/downloads/jobs`
- **Body:** `{ scope: "chapter" | "class", courseId, chapterCode, classId?, includeVideos: true, includeExercises: true, includeMaterials: true, includeThumbnails: false }`
- **Guards:** Max 2 active jobs per superuser (`429`), max `50 GiB` estimated (`413 Payload Too Large` / `400`), non-empty available count (`400 EMPTY_DOWNLOAD`).
- **Response (`202 Accepted`):** `{ success: true, jobId: "...", jobCode: "DL-...", status: "QUEUED" }`

### 4.4 Poll Job Status & List Job History
- **Get Single Job:** `GET /admin/downloads/jobs/:jobId` → returns sanitized `download_jobs` projection (never internal bucket secrets or raw stack traces).
- **List History:** `GET /admin/downloads/jobs?page=1&limit=15&status=all` → returns paginated jobs + active count badge.

### 4.5 Mint Fresh Archive Download Link
- **Endpoint:** `POST /admin/downloads/jobs/:jobId/download-link`
- **Guards:** `verifySuperuser` + `verifyCsrf`. Verifies `status` in `['COMPLETED', 'PARTIAL']`, `expiresAt > new Date()`, and `HeadObjectCommand` confirms archive exists in S3.
- **Response (`200 OK`):** `{ success: true, downloadUrl: "https://...X-Amz-Expires=120...", filename: "Module_01.zip", sizeBytes: 4791024100, expiresInSeconds: 120, status: "COMPLETED" }` (`Cache-Control: no-store`).

### 4.6 Cancel or Retry Job
- **Cancel:** `POST /admin/downloads/jobs/:jobId/cancel` → Sets `cancelRequested: true` (or directly `CANCELLED` if still `QUEUED`). Logs `download.job.cancel`.
- **Retry:** `POST /admin/downloads/jobs/:jobId/retry` → Allowed on `FAILED`, `PARTIAL`, `CANCELLED`, `EXPIRED`; resets progress & re-queues job (`attempt + 1`). Logs `download.job.retry`.

---

## 5. Complete Audit Trail Design

Reuses existing `audit_logs` collection (`Helpers/audit-helper.js:48-119`, `middleware/audit.js`) — **zero duplicate audit system needed.**

### 5.1 Event Taxonomy
- `download.preflight` (`status: 'success'`) — optional or skipped on read-only browse; audit mutations and link grants rigorously!
- `download.class.asset` — Direct single-class video or exercise download link minted
- `download.job.create` — Chapter/class package job queued
- `download.job.complete` — Worker finished (`COMPLETED` or `PARTIAL`)
- `download.job.fail` — Worker failed (`status: 'failed'`)
- `download.job.cancel` — Cancelled by super admin
- `download.job.retry` — Retried by super admin
- `download.job.link_issued` — Pre-signed archive link issued to super admin
- `download.job.expired` — Archive deleted & marked `EXPIRED` by cleanup job
- `download.access.denied` — Non-superuser / invalid session attempted download endpoint (`status: 'failed'`)

### 5.2 Audit Document Payload Mapping (Compatible with `audit-helper.js`)
```js
await auditHelper.logAction({
  actor: superuserDoc,
  req, // Captures ipAddress (x-forwarded-for / remoteAddress) & userAgent automatically
  action: 'download.job.link_issued',
  entityType: 'course_download',
  entityId: String(job._id),
  entityName: `${courseName} / ${chapterTitle}`,
  status: 'success', // or 'failed'
  message: `Issued archive link for job ${job.jobCode} (${finalStatus})`,
  metadata: {
    adminId: String(superuserDoc._id),
    adminRole: superuserDoc.role,      // Always 'superuser'
    courseId: String(job.courseId),
    chapterId: job.chapterCode,
    classId: job.classId ? String(job.classId) : null,
    downloadType: job.scope,           // 'class_asset' | 'class_package' | 'chapter_bulk'
    jobId: String(job._id),
    jobCode: job.jobCode,
    requestedFileCount: job.stats.requestedFileCount,
    availableFileCount: job.stats.availableFileCount,
    unavailableFileCount: job.stats.unavailableFileCount,
    archiveSizeBytes: job.stats.archiveSizeBytes,
    requestedAt: job.createdAt,
    completedAt: job.completedAt,
    finalStatus: job.status,
    failureReason: job.failureReason || null
  }
});
```
> **Secret Scrubbing Guarantee:** Signed URLs, S3 credentials, `VDOCIPHER_API_SECRET`, and session tokens must NEVER be passed into `metadata` or `message`. `audit-helper.js:4-20` (`SENSITIVE_KEY_REGEX`) provides a second defense-in-depth scrubbing layer.
