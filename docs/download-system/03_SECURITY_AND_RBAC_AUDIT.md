# 03 — Super Admin Authorization & Security Audit

---

## 1. Existing Administrator Roles & Permission System Audit

### 1.1 How Super Administrators Are Identified (`VERIFIED`)
- **Database Schema (`Helpers/admin-helper.js:97-115`):** Documents in the `admin` MongoDB collection contain `role`:
  - Regular admins created via `/superuser/add-admin` are hardcoded to `role: 'admin'` (`admin-helper.js:108`).
  - Super administrators carry `role: 'superuser'`.
  - Finance team members live in `finance_team` (`role: 'finance_admin'` or `'finance'`, `Helpers/permissions-helper.js:51-58`).
  - Teachers live in `teachers` (`config/collections.js:10`) or `users` (`primaryRole: 'EDUCATOR'`).
  - Students live in `users` (`config/collections.js:8`).

### 1.2 Authentication Flow & Session Security (`VERIFIED`)
- **Super Admin / Admin Authentication (`routes/admin-auth.js:293-477`):**
  - Step 1: Email + bcrypt password verification (`bcrypt.compare`), rejecting suspended/disabled accounts (`L308`).
  - Step 2: Mandatory **6-digit cryptographic OTP** (`crypto.randomInt(100000, 1000000)`) hashed with HMAC-SHA256 using `SESSION_SECRET`, 5-minute expiry, constant-time `crypto.timingSafeEqual` verification, **brute-force lockout after 5 wrong OTP attempts** (`L442-460`), plus `express-rate-limit` (`15 req / 15 min` login, `10 req / 10 min` OTP, `3 req / 10 min` resend).
  - Step 3: Session fixation protection (`regenerateSession(req)` + `rotateCsrfToken(req, res)` at `L468-470`).
- **Session Cookie Hardening (`app.js:500-531`):**
  - MongoDB-backed session store (`connect-mongo`, `sessions` collection, 24h TTL).
  - Cookie `zeitnah.sid`: `httpOnly: true`, `sameSite: 'lax'`, `secure: isProduction` (`NODE_ENV === 'production'`), behind `app.set('trust proxy', 'loopback')`.

### 1.3 Server-Side Role Validation vs. Frontend Visibility (`VERIFIED`)
- **Strong Pattern (`middleware/auth.js:38-68, 140-160`):**
  - `verifySuperuser` calls `validateAndRefreshAdmin(req, res)` on **every request**:
    1. Verifies `req.session.adminloggedIn && req.session.admin._id`.
    2. Validates `ObjectId.isValid(sessionAdmin._id)`.
    3. Re-fetches the live document from MongoDB `admin` collection (`adminHelpers.getAdminById`).
    4. Fails closed with `503` on DB error or `401/403` + `clearAdminSession(req)` if deleted/revoked.
    5. Checks `result.admin.role !== 'superuser'`.
  - **Privilege Tampering Resistance:** Because `verifySuperuser` fetches the live `admin` record from MongoDB on every request rather than trusting client-supplied fields or stale session role data, normal admins cannot elevate privileges via cookie manipulation or frontend DOM tampering.
  - **UI Visibility Separation:** `middleware/admin-locals.js:19` sets `res.locals.isSuperuser = Boolean(admin && admin.role === 'superuser')` solely for Handlebars rendering (`{{#if isSuperuser}}`).

### 1.4 Existing Authorization Gaps Identified (`VERIFIED`)
1. **Unscoped Video OTP Endpoint (`routes/admin-curriculum.js:585-621` — MEDIUM-HIGH):**
   - `GET /class-video/:videoId` uses `verifyAdminOrTeacherLogin` only. Any logged-in normal admin (even `moderation_admin` or `jobs_admin` without `manage_classes`) or any teacher (even for courses not assigned to them) can request a VdoCipher playback OTP for any `videoId`.
2. **Permissive Course Preview in Admin (`routes/admin-curriculum.js:680-750`):**
   - `GET /watch-class/:chapterCode/:classId` requires `verifyLogin` + `requireCapability('manage_classes')`. Normal admins with `role: 'admin'` have `manage_classes` (`permissions-helper.js:84`), so they can watch classes. Download endpoints MUST NOT reuse `requireCapability('manage_classes')` — they must require `verifySuperuser` strictly!
3. **Existing `/course/:id/backup` Lacks CSRF/Origin Audit Parity on Failures (`routes/admin-platform.js:199-216`):**
   - Properly gated by `verifyLogin, verifySuperuser, validateObjectIds(['id'])`, but uses `GET` (triggering immediate heavy ZIP stream without rate limit or concurrency limit), and skips `logAudit` if `downloadCourseBackup` throws or the client disconnects early.
4. **`user-panel-zeitnah` `isPlatformAdmin` Distinction (`VERIFIED`):**
   - In `user-panel-zeitnah/backend/src/common/utils/role-normalization.util.ts` (`courses.controller.ts:292`), `isPlatformAdmin` gates HLS conversion. User-panel JWTs are issued to platform users (`users` collection), separate from `admin-panel` (`admin` collection). **Download endpoints must live exclusively in `admin-panel` and require an `admin` session with `role === 'superuser'` (2FA/OTP verified), never student/user JWTs.**

---

## 2. Strict Super-Admin Permission Model (Target Design)

Every operation below **must** execute middleware chain `[verifyAdminLogin, verifySuperuser, ...]` independently on the backend. Frontend `{{#if isSuperuser}}` is strictly cosmetic. Note: **Even admins with `manage_all` custom capability array MUST NOT pass unless `liveAdmin.role === 'superuser'`.** `verifySuperuser` enforces `result.admin.role === 'superuser'` (`middleware/auth.js:152`).

| Operation | HTTP Method & Route | Required Guards | Object-Level Check | Re-validation Before Link Mint? |
|---|---|---|---|---|
| **Check Download Eligibility / Pre-Flight** | `GET /admin/downloads/preflight` | `verifyAdminLogin`, `verifySuperuser`, `validateObjectIds` | Verify `courseId` (and `chapterCode` / `classId` belong strictly to that hierarchy) | Yes (DB role check) |
| **Individual Class Download (Direct File)** | `POST /admin/downloads/class/:classId/asset` | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf`, `validateObjectIds(['classId'])`, `downloadRateLimiter` | Verify `classId` exists in `courses` and requested `assetId` / `assetType` belongs to that exact class | **Yes** — live `verifySuperuser` check immediately prior to `getSignedS3Url` |
| **Individual Class Package (Small Sync ZIP)** | `POST /admin/downloads/jobs` (`scope='class'`) or `GET /admin/downloads/jobs/:jobId/file` | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf` (POST) | Verify ownership of `jobId` (`job.requestedBy.adminId === req.session.admin._id` OR `superuser` audit view; require exact creator or any active superuser—recommended **creator + active superuser**) | **Yes** — re-check `verifySuperuser` when generating download URL |
| **Chapter Bulk Job Creation** | `POST /admin/downloads/jobs` | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf`, `downloadJobCreateLimiter` | Verify `courseId` & `chapterCode` pair exist together in `courses` | Yes (at queue time) |
| **Download Job Status / Polling** | `GET /admin/downloads/jobs/:jobId` | `verifyAdminLogin`, `verifySuperuser`, `validateObjectIds(['jobId'])` | Verify `jobId` exists; reject non-superusers `403` | Yes |
| **Download History List** | `GET /admin/downloads/jobs` | `verifyAdminLogin`, `verifySuperuser` | Returns paginated `download_jobs` | Yes |
| **Job Cancellation** | `POST /admin/downloads/jobs/:jobId/cancel` | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf`, `validateObjectIds(['jobId'])` | Verify job is in `QUEUED` or `PROCESSING`; atomic update in MongoDB | Yes |
| **Job Retry** | `POST /admin/downloads/jobs/:jobId/retry` | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf`, `validateObjectIds(['jobId'])`, `downloadJobCreateLimiter` | Verify job is `FAILED`, `PARTIAL`, `CANCELLED`, or `EXPIRED`; re-resolves current chapter items | Yes |
| **Temporary Download Link Generation** | `POST /admin/downloads/jobs/:jobId/download-link` (or `GET .../download`) | `verifyAdminLogin`, `verifySuperuser`, `verifyCsrf` (POST), `validateObjectIds(['jobId'])` | Verify `job.status` in `['COMPLETED','PARTIAL']`, `expiresAt > now`, S3 `HeadObject` confirms archive exists | **Yes** — `verifySuperuser` re-runs live DB lookup right before signing 120s S3 URL |

---

## 3. Threat Model & Security Controls

| Threat Vector | Attack Scenario | Severity | Mandatory Control in Phase 2 |
|---|---|---|---|
| **Broken Access Control / Vertical Privilege Escalation** | Normal `admin`, `finance_admin`, `teacher`, or student calls `/admin/downloads/...` directly via `curl` or browser console. | **CRITICAL** | `verifySuperuser` on every download router/endpoint (`router.use(verifyAdminLogin, verifySuperuser)` at top of `routes/admin-downloads.js`). Zero exceptions. |
| **IDOR (Insecure Direct Object Reference)** | Attacker substitutes `chapterCode`, `classId`, `exerciseId`, or `jobId` to read arbitrary S3 keys or another user's private files. | **HIGH** | Never accept raw S3 keys, URLs, or file paths from request body/query! Accept only validated `courseId` (ObjectId), `chapterCode` (alphanumeric `^[a-zA-Z0-9_-]+$`), `classId` (ObjectId), `exerciseId` (ObjectId), `jobId` (ObjectId), and resolve S3 keys solely from DB `courses` lookup. |
| **SSRF (Server-Side Request Forgery)** | Malicious external URL stored in `videoUrl` or `exercise.file` (e.g., `http://169.254.169.254/latest/meta-data/`) fetched by server archive worker. | **HIGH** | **Strict Key-Only Allowlist:** `extractPathFromUrl(val)` already rejects non-configured S3 hosts (`config/s3-storage.js:116-154`). Worker must reject any `s3` or `exercise` asset whose `extractPathFromUrl` returns `null` (never fall back to generic `axios.get(rawUrl)`). For VdoCipher `/files`, validate redirect URL is `https:` and matches VdoCipher/AWS hostnames, disabling redirects to private IP CIDRs. |
| **Path Traversal & ZIP Slip** | Class/Chapter/Exercise title like `../../etc/passwd` or `..\config\.env` escapes local temp folder or extracts outside target folder when unpacked by Super Admin. | **HIGH** | Sanitize every segment using strict allowlist (`sanitizeZipSegment`): strip `\0`, `/`, `\`, control chars `[\x00-\x1F\x7F]`, collapse `..`, trim leading/trailing dots/spaces, cap segment length (e.g. 80 chars), guarantee non-empty fallback (`Untitled`), and resolve relative POSIX paths asserting `!rel.startsWith('..')`. Same sanitizer used in `Content-Disposition` (`filename*=UTF-8''...` + ASCII fallback). |
| **Signed URL Leakage** | Pre-signed S3 URLs containing `X-Amz-Signature` / `X-Amz-Credential` leak into `audit_logs`, `error_reports`, browser history, `Referer` headers, or `manifest.json`. | **HIGH** | Keep S3 URL TTL **120 seconds** (`expiresIn: 120`) for download links; return signed URLs via `POST` JSON or `302` with `Cache-Control: no-store, private` and `Referrer-Policy: no-referrer`; never pass signed URLs to `logAudit`, `logger`, `manifest.json`, or MongoDB `download_jobs`. |
| **Session Hijacking / Mid-Job Role Revocation** | Super admin account is demoted or deleted while a 20-minute chapter ZIP job is processing, or stolen cookie used after revocation. | **MEDIUM-HIGH** | `verifySuperuser` validates live MongoDB `admin` document before issuing final link; worker re-checks `adminHelpers.getAdminById(job.requestedBy.adminId)` (`role === 'superuser'`) before transitioning job to `COMPLETED` / `READY`. |
| **DoS / Disk & Queue Exhaustion** | Rapidly clicking "Download Chapter" triggers 20 simultaneous 25 GB ZIP builds, filling EC2 `/tmp` or saturating S3/CPU across PM2 workers. | **HIGH** | Per-superuser cap: max **2 concurrent** active (`QUEUED`/`PROCESSING`) jobs; global cluster cap via MongoDB atomic count; strict `express-rate-limit` (`e.g. 10 job creates / 15 min`, `60 status checks / min`); max archive size threshold (e.g. `MAX_ARCHIVE_BYTES = 50 GiB`); S3 multipart streaming upload avoids persisting multi-GB ZIPs on local EC2 disk! |
| **Temporary File Leakage** | S3 temporary archives or crash-orphaned local temp files persist indefinitely. | **MEDIUM** | Store temp archives in S3 under `downloads/temp-archives/<jobId>/<uuid>.zip` (never public), set S3 Lifecycle expiration `1 day`, run hourly MongoDB + S3 `DeleteObjectCommand` cleanup cron for `expiresAt < now`, and clean any local temp scratches in `finally` + startup sweep (`app.js:40`). |
| **Credential / DRM Key Exposure** | `VDOCIPHER_API_SECRET`, `AWS_SECRET_ACCESS_KEY`, or `SESSION_SECRET` leaked in error responses, `video-info.json`, or `manifest.json`. | **CRITICAL** | Never serialize `err.config` or Axios headers (`Authorization`) into logs, `download_jobs.error`, `manifest.json`, or HTTP responses. Only record sanitized error codes/messages (e.g. `VDOCIPHER_DRM_UNAVAILABLE`, `S3_OBJECT_MISSING`). |
