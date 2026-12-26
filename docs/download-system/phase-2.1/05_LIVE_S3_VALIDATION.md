# Phase 2.1 — Live AWS S3 Integration Validation Status

- **Overall Classification:** **BLOCKED** (No dedicated non-production / staging S3 bucket was configured in the workspace environment; `.env` points to a single configured bucket without `DOWNLOAD_STAGING_S3_BUCKET` or `staging`/`dev`/`test` designation).
- **Safety Compliance:** In strict accordance with Phase 2.1 safety rules (*"Never use production course files. Do not modify production AWS configuration"*), **zero read/write/delete test operations were executed against the configured bucket**.

---

## 1. Check-by-Check Classification

| S3 Integration Check | Classification | Verification Performed & Blocker Details |
|---|---|---|
| `headS3Object`, `getSignedS3DownloadUrl`, `createS3MultipartUploadStream` code & signature audit | **PASS (Code / Unit Mock)** | Verified fail-closed error handling, RFC 5987 UTF-8 `Content-Disposition`, private `CacheControl: 'private, no-store, max-age=0'`, TTL clamp (`30s–900s`), `leavePartsOnError: false`, `VersionId` capture from `Upload.done()`. |
| `deleteTemporaryArchive` versioned bucket noncurrent-version + delete-marker cleanup | **PASS (Mocked S3 Client Unit Test)** | Added `ListObjectVersionsCommand` + `VersionId` deletion logic (`test/download-system.test.js` verified primary `VersionId`, noncurrent `VersionId`, and `DeleteMarker` cleanup in 1 call). |
| Local HTTP `Range` (`206 Partial Content`) & signed attachment streaming simulation | **PASS (Local Loopback Mock S3 Server)** | Executed real Chromium / `fetch` full (`200`) and byte-range (`206`, `bytes=0-1023`) downloads during isolated E2E suite. |
| Live AWS S3 `HeadObject` / `GetObject` / Multipart Upload / Multipart Abort / Object Delete | **BLOCKED** | No isolated staging S3 bucket (`DOWNLOAD_STAGING_S3_BUCKET`) or non-production IAM credentials exist in the current environment. |
| Live S3 Bucket Region, Encryption, Versioning & Lifecycle Rule Inspection | **BLOCKED** | Requires read-only inspection against the target production/staging AWS account outside this local workstation. |

---

## 2. Production S3 Prerequisites Before Activation

1. **Private Access Only:** Confirm the target S3 bucket blocks all public access (`BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets = true`).
2. **S3 Lifecycle Safety Net Rule (Prefix `downloads/temp-archives/`):**
   - Expire current object versions after **2 days** (`Days: 2`) as belt-and-suspenders fallback behind the 24h MongoDB cleanup worker.
   - If bucket versioning is enabled: `NoncurrentVersionExpiration: 1 day` + `ExpiredObjectDeleteMarker: true`.
   - `AbortIncompleteMultipartUpload`: `DaysAfterInitiation: 1` to guarantee interrupted large multipart uploads never accrue storage charges.
3. **IAM Least Privilege (Admin Panel Role):**
   - `s3:HeadObject`, `s3:GetObject`, `s3:ListBucket` (scoped to course asset prefixes + `downloads/temp-archives/*`)
   - `s3:PutObject`, `s3:DeleteObject`, `s3:DeleteObjectVersion`, `s3:ListBucketVersions`, `s3:AbortMultipartUpload` scoped specifically to `arn:aws:s3:::<bucket>/downloads/temp-archives/*` (and course upload prefixes where already needed).
4. **Staging Sign-Off Step:** Before flipping `ENABLE_SUPERADMIN_DOWNLOADS=true` in production, run one small staging test upload -> download -> `206` Range resume -> expiration delete against an authorized staging prefix or staging bucket.
