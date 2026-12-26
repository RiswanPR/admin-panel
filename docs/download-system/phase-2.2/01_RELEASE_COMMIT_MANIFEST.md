# Phase 2.2 — Isolated Release Commit Manifest

> **Status:** Local release commits prepared on isolated branches. **NOT pushed, NOT merged, NOT deployed.**

---

## 1. Repository Release Branch Summary

### 1.1 Admin Panel (`/Users/riyas/Desktop/richuuuuuuuuuuuuuuu/admin-panel`)
- **Release Branch:** `release/superadmin-downloads`
- **Base Production Branch / Commit:** `main` (`e4dc843`)
- **Isolated Code Release Commit:** `bd0526bee1085535c752bff75707107ec7cacedc` (`bd0526b`)
- **Commit Message:** `feat(downloads): implement superadmin class & chapter download system (Phase 2.2 hardened)`
- **Scope (`29 files changed, 7042 insertions(+), 291 deletions(-)`):**
  - `.env.example` (conservative launch limits + disabled feature flags, zero secrets)
  - `Helpers/download-source-helper.js`, `Helpers/download-helper.js`, `Helpers/download-worker-helper.js`, `routes/admin-downloads.js`
  - `Helpers/vdocipher-helper.js` (strict explicit origin allowlist, full RFC6890/IANA IPv4+IPv6 CIDR checks, DNS-pinned `createPinnedSsrfAgent`)
  - `config/s3-storage.js` (signed URLs, multipart upload streaming with `VersionId`, prefix-guarded & paginated `deleteTemporaryArchive`)
  - `Helpers/backup-helper.js`, `Helpers/class-helper.js`, `Helpers/course-helper.js`, `Helpers/index-helper.js`
  - `app.js`, `bin/www` (graceful `SIGINT`/`SIGTERM`/`shutdown` lifecycle cleanup), `config/collections.js`, `middleware/admin-locals.js`, `package.json`
  - `routes/admin-curriculum.js` (scoped `GET /class-video/:videoId` + upload metadata capture), `routes/admin-platform.js`, `routes/teacher.js`
  - `scripts/backfill-hls-originals.js`, `test/download-system.test.js`
  - `views/admin/{all-classes,chapters,course-chapters,view-classes,watch-class,download-jobs}.hbs`, `views/partials/Admin-Header.hbs`, `views/partials/admin/download-modal.hbs`
- **Unrelated Work Status:** **CLEAN** (`main` untouched at `e4dc843`; Phase 2.2 documentation committed separately on top of `bd0526b`).

### 1.2 User Panel Backend (`/Users/riyas/Desktop/richuuuuuuuuuuuuuuu/user-panel-zeitnah`)
- **Isolated Worktree Path:** `/tmp/zn-release-backend`
- **Release Branch:** `release/course-hls-original-preservation`
- **Verified Production Baseline Base Commit:** `release/phoenix-20261211` (`25f2c84`)
- **Isolated Release Commit:** `275cd70760e5b13ae7b78665511ba73228f87c56` (`275cd70`)
- **Commit Message:** `feat(courses): preserve original S3 video keys across HLS conversion and redact private media fields`
- **Exact Scoped Diff (`3 files changed, 201 insertions(+), 2 deletions(-)`):**
  1. `backend/src/modules/courses/schemas/course.schema.ts` (+33 lines) — additive optional metadata fields (`originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType`, `archivedOriginalKey`; exercise `originalFilename`, `sizeBytes`, `mimeType`)
  2. `backend/src/modules/courses/courses.service.ts` (+73/-2 lines) — surgical isolation of `isPlaylistManifestPath`, `stripPrivateMediaMetadata*`, student response sanitization, and `convertVideoToHls` original preservation ONLY
  3. `backend/src/modules/courses/phase2-course-hls-hardening.spec.ts` (+95 lines) — HLS preservation & serializer redaction regression tests
- **Pre-existing WIP Preservation:** Primary workspace (`/Users/riyas/Desktop/richuuuuuuuuuuuuuuu/user-panel-zeitnah`, branch `staging/bridge-v2-lease-rotation` @ `03ae43b`) remains **100% untouched**, retaining all Bridge v2 session lease rotation, mobile playback, controller/DTO, frontend, and DRM audit edits outside this release commit.
