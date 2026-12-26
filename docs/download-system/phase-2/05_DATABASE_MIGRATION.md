# 05 — Database Schema & Migration Documentation

---

## 1. Additive Schema Changes (Zero Breaking Changes)

### 1.1 `courses` Collection (`admin-panel` & `user-panel-zeitnah`)
- **Embedded `chapters[].classes[]` additions (all optional):**
  - `originalVideoUrl` (`string | null`) — Verified non-HLS original S3 video key/URL.
  - `originalFilename` (`string | null`) — Sanitized original uploaded filename (max 200 chars).
  - `videoSizeBytes` (`number | null`) — Uploaded video size in bytes.
  - `videoMimeType` (`string | null`) — Uploaded MIME type (`video/mp4`, `video/quicktime`).
  - `archivedOriginalKey` (`string | null`) — Private vault S3 key (`vault/originals/<courseId>/<classId><ext>`), populated **only** if `ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=true`.
- **Embedded `chapters[].classes[].exercises[]` additions (all optional):**
  - `originalFilename` (`string | null`)
  - `sizeBytes` (`number | null`)
  - `mimeType` (`string | null`)

### 1.2 New Collections (`config/collections.js`)
- **`download_jobs`:** Stores compact job state, hierarchy refs, options, worker fencing (`attempt`, `attemptId`, `slotId`, `leaseExpiresAt`, `heartbeatAt`), file/byte counters, capped preview slices (`unavailableItemsPreview` max 50 items, full list written inside `manifest.json` to keep job documents well under 16 MB BSON), storage key & SHA-256, `pendingCleanupKeys[]`, and `expiresAt`.
- **`download_control`:** Coordinates cluster-safe atomic global worker slot documents (`worker_slot:0`..`N-1`) and atomic per-admin active job quotas (`admin_quota:<adminId>`).

### 1.3 Indexes Registered (`Helpers/index-helper.js`)
- `download_jobs`: `{ status: 1, createdAt: 1 }`, `{ 'requestedBy.adminId': 1, createdAt: -1 }`, `{ courseId: 1, chapterCode: 1, createdAt: -1 }`, `{ status: 1, expiresAt: 1 }`, `{ status: 1, 'worker.leaseExpiresAt': 1 }`, `{ jobCode: 1 } (unique)`, `{ requestFingerprint: 1 } (unique partial on QUEUED|PROCESSING)`.
- `audit_logs`: `{ action: 1, createdAt: -1 }`, `{ entityType: 1, entityId: 1, createdAt: -1 }`.

---

## 2. Backfill Migration Script (`scripts/backfill-hls-originals.js`)

- **Purpose:** Recovers verified `originalVideoUrl` pointers for existing S3 classes previously converted to HLS (`.m3u8`) without altering `videoUrl`.
- **Safety:**
  - Dry-run by default (`node scripts/backfill-hls-originals.js`); requires explicit `--apply` flag to write.
  - Derives exact prefix from `hls/<prefix>/playlist.m3u8` and runs S3 `HeadObject` against `<prefix>.mp4` and `<prefix>.mov`.
  - Updates ONLY when **exactly one** format exists and `originalVideoUrl` is unset (idempotent). Skips ambiguous `.mp4 + .mov` matches cleanly.
  - **NOT run against production database** during Phase 2.

---

## 3. Required Production S3 Lifecycle Rule (Operator Prerequisite)

Add the following lifecycle rule on the S3 bucket prefix `downloads/temp-archives/` (not applied automatically in Phase 2):
- **Expire current object versions:** `1 day`
- **Abort incomplete multipart uploads:** `1 day` (ensures abrupt OS `SIGKILL` crashes never retain orphan multipart parts)
