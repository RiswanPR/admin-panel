# 04 — Download Architecture: Individual Class & Chapter Bulk Workflows

---

## 1. Individual Class Download Architecture

### 1.1 Supported Download Modes (Recommended: Support All 3)
Every class row/card should offer three explicit options inside a unified selector (or one-click action when only 1 asset type exists):
- **A. Video Only** — Fastest, supports direct S3 pre-signed download with HTTP Range Requests.
- **B. Learning Materials / Exercises Only** — Downloads single exercise directly via signed URL, or a small synchronous ZIP (`<Class> - Materials.zip`) if multiple exercises exist.
- **C. Complete Class Package (ZIP)** — Packages `video` (when available) + `exercises/` + `thumbnail` + `manifest.json` cleanly into a single `.zip` archive.

### 1.2 Strategy Comparison per Asset & Provider

| Scenario | Recommended Mechanism | Why? | HTTP Range / Resume? |
|---|---|---|---|
| **Single S3 Video (MP4/MOV)** | **Short-lived Pre-Signed S3 URL** (`120s` TTL) with `ResponseContentDisposition` & `ResponseContentType` | Zero Node.js RAM/CPU bandwidth; native AWS S3 CDN throughput; automatic HTTP `206 Partial Content` range requests for 5 GB files and browser pause/resume. | **Yes (Native S3)** (`VERIFIED`) |
| **Single S3 Exercise (PDF/XLS/DWG/ZIP)** | **Short-lived Pre-Signed S3 URL** (`120s` TTL) with `ResponseContentDisposition` | Instant download directly from S3 with sanitized original title + extension (e.g., `BOQ_Template.xlsx`). | **Yes (Native S3)** (`VERIFIED`) |
| **Single VdoCipher Video (`videoSource='vdocipher'`)** | **Pre-Flight Check Only (`/files` API):** If `isDownloadable=true` original exists, proxy-verify or return short-lived server-verified download or stage into package; **if DRM-locked (`isDownloadable=false` / null), block with explicit `UNAVAILABLE (DRM Protected)` badge.** | Preserves DRM strictly; prevents leaking VdoCipher `API_SECRET` or unverified links; avoids browser CORS/IP lock issues if provider ties signed link to server IP (`INFERRED`). | Conditional (`REQUIRES PROVIDER CONFIRMATION`) |
| **Complete Class Package (≤ 2 GB total)** | **Option 1: On-Demand Streaming ZIP** via `archiver` (`zlib: { level: 1 }`, `forceZip64: true`) piped to HTTP response OR **Option 2: Async Job (> 2 GB)** | For ≤ 2 GB classes, streaming S3 → archiver → `res` with `res.on('close')` abort gives instant UX; > 2 GB classes automatically promote to async Chapter-style S3 archive jobs to avoid proxy timeouts/disconnect loss. | Direct streaming has **no HTTP Range**; async S3-staged ZIP supports **full HTTP Range & resume**. |

### 1.3 Filenames, Headers & Edge Cases
- **`Content-Type` Mapping:**
  - `.mp4` → `video/mp4`, `.mov` → `video/quicktime`, `.pdf` → `application/pdf`, `.xls` → `application/vnd.ms-excel`, `.xlsx` → `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `.dwg` → `application/acad` (or `application/octet-stream`), `.zip` → `application/zip`.
- **`Content-Disposition` (RFC 5987 Safe):**
  - `attachment; filename="<ascii_sanitized>"; filename*=UTF-8''<rfc5987_encoded>`
  - Guarantees clean filenames instead of S3's random `17350123456-98212.mp4` keys.
- **Multiple Attachments & Naming Collisions:** Prefix exercises sequentially (`01 - Title.ext`, `02 - Title.ext`) or deduplicate identical sanitized names with ` (2)`, ` (3)`.
- **Download Eligibility Indicators:** Computed during class view/pre-flight:
  - `READY` (S3 MP4 + exercises available)
  - `PARTIAL` (Exercises available, VdoCipher video unavailable or HLS-missing original)
  - `UNAVAILABLE` (No exercises and VdoCipher DRM video unavailable)

---

## 2. Chapter Bulk Download Architecture

### 2.1 ZIP Streaming vs. Asynchronous S3-Staged ZIP Generation

| Dimension | Synchronous HTTP Streaming ZIP (Current `backup-helper.js`) | Async Worker + S3-Staged ZIP (Recommended for Chapters) |
|---|---|---|
| **Browser Timeout & Proxy Stability** | Fails if Nginx/Cloudflare/corporate proxy drops idle or long TCP connections; hidden iframe gives zero progress or error feedback. | **Immune:** `POST` returns `202 Accepted` (`jobId`) in `<100ms`; UI polls status; final download comes straight from S3 with `Range` resume support! |
| **PM2 Cluster Compatibility** | Runs inside whatever random PM2 worker handles the GET; worker restart kills the entire multi-GB download mid-way. | **Cluster-safe:** Job state lives in MongoDB (`download_jobs`); atomic lock lets any worker process or report status. |
| **Progress & Cancellation** | Impossible to show `%` or `bytesProcessed` cleanly; client disconnect doesn't abort S3 upstream (`backup-helper.js` bug). | Exact file-by-file & byte-level progress (`processedFiles / totalFiles`, `processedBytes / estimatedBytes`), clean abort signal (`AbortController`) on cancel. |
| **Large Archives (10 GB – 50 GB)** | Cannot resume if Wi-Fi blips at 18.4 GB (`Content-Length` unknown when streaming ZIP!). | **Resumable:** S3 `GetObject` knows exact `Content-Length` and supports HTTP `Range` requests natively. |
| **Extra Cost** | 0 temp S3 storage. | Negligible temp S3 storage (~$0.0008/GB for 24h TTL = **$0.04 for a 50 GB archive kept 24h**!). |

**Decision:** Use **Asynchronous Background ZIP Generation staged to Private S3** for all Chapter downloads (and optionally Class Packages `> 2 GB`), while supporting direct S3 signed URLs for single files and optional fast sync stream for tiny single-class packages (`< 500 MB`).

---

### 2.2 End-to-End Chapter Bulk Workflow
1. **Initiate & Pre-Flight (`GET /admin/downloads/preflight?scope=chapter...`):**
   - Backend validates `verifySuperuser`, resolves course & chapter by `courseId` + `chapterCode`.
   - Walks classes sorted by `order` ascending, determines source availability for each video/exercise/thumbnail, executes bounded S3 `HeadObjectCommand` lookups (concurrency `10`) to compute `estimatedBytes`, `availableFilesCount`, `unavailableFilesCount`, and per-item reasons.
   - Modal shows counts, estimated archive size, and checkboxes (**Videos**, **Exercises / Learning Materials**, **Class Thumbnails & Chapter Cover**).
2. **Enqueue (`POST /admin/downloads/jobs`):**
   - Validates superuser, CSRF, rate limits, active job concurrency limit (`<= 2` per admin), and estimated size cap.
   - Inserts `download_jobs` document with `status: 'QUEUED'` and immutable snapshot of requested options + resolved items. Logs `download.job.create` audit event. Returns `202` with `jobId`.
3. **Worker Acquisition & Zero-Buffering Pipeline:**
   - MongoDB atomic `findOneAndUpdate({ status: 'QUEUED' }, { $set: { status: 'PROCESSING', workerPid, heartbeatAt: now } })` across PM2 workers (triggered immediately via in-process nudge + 5s fallback poll on active workers).
   - Creates `archiver('zip', { zlib: { level: 1 }, forceZip64: true })` (NOTE: `level: 1` or `level: 0` (`store: true`) for MP4/MOV/ZIP avoids pointless CPU compression on already-compressed media, keeping throughput near network line speed!).
   - Streams `archive` output directly into AWS S3 `@aws-sdk/lib-storage` `Upload` (`Key: downloads/temp-archives/<jobId>/<safeChapter>.zip`, `partSize: 16 * 1024 * 1024`, `queueSize: 2` → ~32 MB peak RAM buffer!). Never buffers full videos or full ZIP in memory or EC2 root disk.
   - Appends each available file sequentially (`for ... of`), tracking `AbortController` between items and on `cancelRequested` DB flag check every file/2s.
4. **Manifest Transparency (`manifest.json`):**
   - Never silently skips unavailable files! Records every requested item in `manifest.json` with exact status (`INCLUDED`, `UNAVAILABLE`, `FAILED`) and reason (`DRM_PROTECTED`, `HLS_ORIGINAL_MISSING`, `S3_NOT_FOUND`, `STREAM_ERROR`), plus SHA-256 checksums for included S3 streams computed via pass-through `crypto.createHash('sha256')`!
5. **Completion, Delivery & Auto-Expiry:**
   - Final status is `COMPLETED` (all selected items packaged) or `PARTIAL` (archive built, ≥1 items unavailable/failed—clearly indicated in UI and `manifest.json`), or `FAILED` (0 files succeeded / fatal upload error).
   - Sets `expiresAt = now + 24 hours`. Super Admin polls `GET /admin/downloads/jobs/:jobId` and clicks **Download Archive** (`POST /admin/downloads/jobs/:jobId/download-link`), receiving a **120-second** S3 pre-signed URL (`verifySuperuser` re-checked!).
   - Scheduled hourly cleanup cron deletes S3 object (`DeleteObjectCommand`) when `expiresAt < now` and marks job `EXPIRED`, backed up by an S3 Bucket Lifecycle Rule (`1 day` expiry on `downloads/temp-archives/`).

---

### 2.3 Canonical Archive Directory Structure
Strictly matches the requested hierarchy while preserving original file extensions (`.mp4`, `.mov`, `.pdf`, `.xlsx`, `.dwg`, `.zip`, `.jpg`, `.png`):

```text
<Course Name>/
  <NN - Chapter Name>/
    chapter-cover.<ext>              (if included & available)
    01 - <Class Title>/
      video.<original_ext>           (S3 MP4/MOV or VdoCipher if API-downloadable)
      video-unavailable.txt          (ONLY when video unavailable — explains exact reason, zero secrets)
      thumbnail.<ext>                (if included)
      materials/                     (future dedicated learning materials, when present)
      exercises/
        01 - <Exercise Title>.<ext>
        02 - <Exercise Title>.<ext>
    02 - <Class Title>/
      video.<original_ext>
      exercises/
        01 - <Exercise Title>.<ext>
    manifest.json
```

### 2.4 Edge-Case Handling Rules
1. **Empty Chapters (`chapter.classes.length === 0`):** Pre-flight warns `"This chapter has 0 classes"` and disables **Start Download** unless chapter cover/metadata-only export is explicitly checked. Direct API requests reject empty chapters with `400 EMPTY_CHAPTER` unless `allowEmptyManifest: true`.
2. **Duplicate Class Names:** Prepending 2-digit zero-padded order index (`01 - Introduction`, `02 - Introduction`) already disambiguates order; if duplicate titles + same index occur, maintain a `Set` of seen paths per parent folder and append ` (2)`, ` (3)` deterministically before `.ext`.
3. **Invalid Filename Characters:** Strip `[<>:"/\\|?*\x00-\x1F\x7F]`, strip Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`), trim trailing dots/spaces (critical for Windows Explorer extraction!), collapse whitespace, truncate segment ≤ 80 UTF-8 characters.
4. **ZIP64 (>4 GiB / >65,535 Entries):** Explicitly pass `forceZip64: true` to `archiver('zip', ...)` (verified supported in installed `archiver ^7.0.1`). Without ZIP64, any archive > 4 GiB produces corrupt central directory headers!
5. **HLS Original Missing / VdoCipher Unavailable:** Record in `manifest.json` `unavailableFiles[]` AND drop a small human-readable `<classFolder>/video-unavailable.txt` note so admins browsing the unzipped folder immediately understand why no video file is present.
6. **Worker Crash / Mid-Stream Interruption:**
   - Heartbeat updated every 10s (`workerHeartbeatAt`). Startup/cron reaper detects stale `PROCESSING` jobs (`heartbeat older than 3 min`), calls `AbortMultipartUpload` (handled automatically by `@aws-sdk/lib-storage` `leavePartsOnError: false` within process, or S3 bucket 1-day `AbortIncompleteMultipartUpload` lifecycle rule on hard `SIGKILL` crash), transitions job to `FAILED` (`WORKER_INTERRUPTED`), and allows 1-click **Retry**.
7. **Archive Integrity:** Compute per-file SHA-256 via pass-through `Transform` stream while piping into `archiver` (`zero extra pass`), embed hashes + byte counts in `manifest.json`, and run `archiver` `'end'` / `'close'` verification before S3 Upload `.done()` resolves as `COMPLETED`/`PARTIAL`.
