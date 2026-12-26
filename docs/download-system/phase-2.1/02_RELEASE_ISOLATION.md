# Phase 2.1 — Release Isolation & Inventory

## 1. Repository State Overview

### 1.1 `admin-panel` (`/Users/riyas/Desktop/richuuuuuuuuuuuuuuu/admin-panel`)
- **Branch / Base Commit:** `main` at `e4dc843` (`origin/main` at `e4dc843`).
- **Isolation Status:** **CLEAN** — `git status` and `git diff --stat` confirm the working tree contains **only** Super Admin Download System Phase 2 implementation, Phase 1/2/2.1 documentation, and Phase 2.1 hardening fixes. No unrelated feature branches or temp files are mixed in.

### 1.2 `user-panel-zeitnah` (`/Users/riyas/Desktop/richuuuuuuuuuuuuuuu/user-panel-zeitnah`)
- **Branch / Base Commit:** `staging/bridge-v2-lease-rotation` at `03ae43b`. Separate worktree exists at `/private/tmp/atlas-dev` (`daf2338`, prunable).
- **Pre-existing Uncommitted Work (MUST BE EXCLUDED FROM DOWNLOAD RELEASE):**
  - Unfinished Bridge v2 / DRM lease rotation / UI/UX audit files across `backend/src/modules/courses/courses.controller.ts`, `courses.service.spec.ts`, `dto/*`, `active-stream.schema.ts`, `redis.service.ts`, `bridge-v2-lease.spec.ts`, `frontend/*`, `zeitnah-curriculum-*`, `zeitnah-drm-*`, `docs/ui-ux-audit/`, `scripts/`.
- **Phase 2 HLS Integrity Files Only (Targeted Release Scope):**
  1. `backend/src/modules/courses/schemas/course.schema.ts` (+33 lines: optional `originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType` on class; optional `originalFilename`, `sizeBytes`, `mimeType` on exercise)
  2. `backend/src/modules/courses/courses.service.ts` (HLS original-URL preservation in `convertVideoToHls` and private field exclusion in student serializers) — **NOTE:** `courses.service.ts` also carries pre-existing uncommitted Bridge v2 hunks in `heartbeat`/`stream` methods that MUST NOT be swept into an automated `git add backend/src/modules/courses/courses.service.ts`.
  3. `backend/src/modules/courses/phase2-course-hls-hardening.spec.ts` (+95 lines: regression unit tests for HLS original preservation and student DTO redaction)

---

## 2. Exact Release File Inventory

### `admin-panel` (Ready for isolated branch `release/superadmin-downloads-p21`)

**Modified Files (20):**
- `.env.example` (new file documenting feature flags safely without secrets)
- `Helpers/backup-helper.js`
- `Helpers/class-helper.js`
- `Helpers/course-helper.js`
- `Helpers/index-helper.js`
- `Helpers/vdocipher-helper.js`
- `app.js`
- `bin/www`
- `config/collections.js`
- `config/s3-storage.js`
- `middleware/admin-locals.js`
- `package.json`
- `routes/admin-curriculum.js`
- `routes/admin-platform.js`
- `routes/teacher.js`
- `views/admin/all-classes.hbs`
- `views/admin/chapters.hbs`
- `views/admin/course-chapters.hbs`
- `views/admin/view-classes.hbs`
- `views/admin/watch-class.hbs`
- `views/partials/Admin-Header.hbs`

**New Files:**
- `Helpers/download-source-helper.js`
- `Helpers/download-helper.js`
- `Helpers/download-worker-helper.js`
- `routes/admin-downloads.js`
- `scripts/backfill-hls-originals.js`
- `test/download-system.test.js`
- `views/admin/download-jobs.hbs`
- `views/partials/admin/download-modal.hbs`
- `docs/download-system/**` (architecture audit + Phase 2 + Phase 2.1 reports & screenshots)

---

## 3. Recommended Safe Release Branch Isolation Procedure (When Authorized)

1. **`admin-panel`**: Create clean branch directly from `main`:
   ```bash
   git checkout -b release/superadmin-downloads-p21
   ```
   (Verify `ENABLE_SUPERADMIN_DOWNLOADS=false` in production `.env` before deployment.)

2. **`user-panel-zeitnah/backend`**: Isolate ONLY the 3 HLS original-preservation changes onto a release branch off clean `main`/target base—using `git add -p backend/src/modules/courses/courses.service.ts` so **only** `convertVideoToHls` / course upload / student DTO sanitization hunks are staged, leaving all Bridge v2 / session-lease-rotation / frontend changes untouched:
   ```bash
   git stash push -u -m "pre-release-wip-bridge-v2"
   git checkout -b release/course-hls-original-preservation <clean-prod-commit>
   # Apply ONLY the Phase 2 schema, convertVideoToHls + sanitizer hunks, and phase2-course-hls-hardening.spec.ts
   ```
3. All pre-existing uncommitted files in `user-panel-zeitnah` remain **preserved untouched** on `staging/bridge-v2-lease-rotation`.
