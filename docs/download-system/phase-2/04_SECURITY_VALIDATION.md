# 04 — Security Validation Report

---

## 1. Access Control & Privilege Separation (Verified in `test/download-system.test.js`)

- **Strict Superuser Enforcement:** Every route in `routes/admin-downloads.js` passes `verifyAdminLogin` then `verifySuperuser`, which re-queries `admin` in MongoDB and asserts `liveAdmin.role === 'superuser'`.
  - Normal `admin` accounts (which hold `manage_courses` and `manage_classes`) receive **HTTP 403**.
  - Custom capability admins holding `capabilities: ['manage_all']` (when `role !== 'superuser'`) also receive **HTTP 403**.
  - Teacher sessions, finance sessions, and `user-panel-zeitnah` student JWTs have no access (`401`/`403`; zero download endpoints added to `user-panel-zeitnah`).
- **Job Ownership Policy:** `assertJobOwnership` requires `String(job.requestedBy.adminId) === String(actor._id)` alongside `actor.role === 'superuser'`. Verified via cross-superuser access tests (`Superuser B` receives `403` attempting to poll or cancel `Superuser A`'s job).
- **Mid-Job Role Revocation:** Worker re-checks `adminHelpers.getAdminById(job.requestedBy.adminId)` before publishing `COMPLETED`/`PARTIAL` archives; demoting the requester aborts S3 upload and marks job `FAILED (REQUESTER_PRIVILEGE_REVOKED)`. Live superuser verification also runs again inside `issueArchiveDownloadUrl`.
- **Legacy `/class-video/:videoId` Remediation:** Fixed unscoped VdoCipher OTP preview route (`routes/admin-curriculum.js`) to verify `manage_classes` (for admins) or `teacherOwnsCourse` (for teachers) and validate `videoId` syntax before calling VdoCipher.

---

## 2. Injection, Traversal, SSRF & Credential Hygiene

- **No Client-Supplied Storage Keys:** No route accepts S3 keys or external URLs from `req.body` or `req.query`; assets are resolved strictly by validated `courseId`, `chapterCode`, `classId`, and `exerciseId` hierarchy lookups in MongoDB `courses`.
- **SSRF Protection:** `download-source-helper.js` relies on `extractPathFromUrl()` (`config/s3-storage.js`), rejecting non-configured S3 hosts and metadata endpoints (`169.254.169.254`). VdoCipher download redirects (`Helpers/vdocipher-helper.js`) enforce `https:`, whitelist `.vdocipher.com` / `.cloudfront.net` / `.amazonaws.com`, block private CIDRs, and strip `Authorization` headers across redirects.
- **ZIP Slip & Filename Sanitization:** `sanitizeZipSegment` + `dedupeEntryName` remove `..`, `\0`, `/`, `\`, control chars, trailing dots/spaces, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`). `sanitizeContentDispositionFilename` applies RFC 5987 UTF-8 encoding alongside ASCII fallbacks.
- **Signed URL & Secret Non-Disclosure:**
  - `download_jobs`, `audit_logs`, `manifest.json`, and preflight responses never contain pre-signed `X-Amz-Signature` URLs, `AWS_SECRET_ACCESS_KEY`, `VDOCIPHER_API_SECRET`, or internal storage keys.
  - All `/admin/downloads` responses include `Cache-Control: no-store, no-cache, must-revalidate, private` and `Referrer-Policy: no-referrer`.
  - Pre-signed URLs act as temporary bearer credentials (`DOWNLOAD_SIGNED_URL_TTL_SECONDS=120`); role revocation blocks *new* URL issuance immediately while previously issued URLs expire within `<= 120s`.
- **Student/Teacher Metadata Leakage Guard:** Added `stripPrivateMediaMetadataFrom*` in `user-panel-zeitnah/backend/src/modules/courses/courses.service.ts` and `stripPrivateMediaMetadataForTeacher` in `admin-panel/routes/teacher.js`.
