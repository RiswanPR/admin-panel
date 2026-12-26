# Phase 2.1 — Controlled Production Release & Rollback Plan

> **DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.** Current workspace flags remain disabled (`ENABLE_SUPERADMIN_DOWNLOADS=false`) and zero production systems have been touched.

---

## 1. Exact Environment Variable Checklist (`.env` Additions)

Add cleanly to `admin-panel/.env` (keep `ENABLE_SUPERADMIN_DOWNLOADS=false` on initial deploy until smoke checks succeed):

```env
# Super Admin Download System — Phase 2.1 Safe Defaults
ENABLE_SUPERADMIN_DOWNLOADS=false
ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=false
DOWNLOAD_SIGNED_URL_TTL_SECONDS=120
DOWNLOAD_ARCHIVE_TTL_HOURS=24
MAX_GLOBAL_DOWNLOAD_JOBS=2
MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS=2
MAX_ARCHIVE_BYTES=10737418240
# Optional only if VdoCipher official export redirects resolve through a known dedicated VdoCipher CloudFront host:
# VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS=
```

---

## 2. Pre-Deployment Infrastructure Prerequisites

1. **AWS S3 Lifecycle Policy (`downloads/temp-archives/`):**
   - Configure S3 expiration rule (`Expiration: 2 days`, `NoncurrentVersionExpiration: 1 day`, `ExpiredObjectDeleteMarker: true`, `AbortIncompleteMultipartUpload: 1 day`).
2. **AWS IAM Policy Verification:** Confirm EC2/app IAM role includes `s3:ListBucketVersions` and `s3:DeleteObjectVersion` (in addition to `GetObject`, `HeadObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload`) scoped cleanly.
3. **VPC S3 Gateway Endpoint:** Verify production VPC routes S3 traffic internally over AWS Gateway Endpoint to minimize NAT egress overhead during multipart ZIP64 uploads.
4. **MongoDB Indexes:** `Helpers/index-helper.js` `ensureIndexes()` idempotently provisions indexes on `download_jobs` and `download_control` at startup without downtime.

---

## 3. Ordered Deployment Procedure (When Approved)

1. **Deploy Isolated Branches:**
   - Merge/deploy `release/superadmin-downloads-p21` (`admin-panel`).
   - Merge/deploy isolated HLS metadata preservation branch (`user-panel-zeitnah/backend`, excluding Bridge v2 WIP).
2. **Reload Backend & Admin Panel Zero-Downtime:**
   ```bash
   pm2 reload zeitnah-admin --update-env
   pm2 reload zeitnah-backend --update-env
   ```
3. **HLS Original Backfill (Dry-Run First!):**
   ```bash
   node scripts/backfill-hls-originals.js          # Inspect WOULD_UPDATE / AMBIGUOUS_SKIPPED / CONFLICT_SKIPPED
   node scripts/backfill-hls-originals.js --apply  # Only after verifying dry-run output
   ```
4. **Controlled Activation:**
   - Perform brief live smoke check (superuser logs in, checks `/admin/downloads`, tests 1 small class asset/S3 download, verifies student HLS & VdoCipher playback work normally).
   - Flip `ENABLE_SUPERADMIN_DOWNLOADS=true` in `admin-panel/.env`, keep `MAX_ARCHIVE_BYTES=10737418240` (10 GiB), and reload `pm2 reload zeitnah-admin --update-env`.
   - Monitor RAM (`pm2 monit`), CloudWatch S3 prefix `downloads/temp-archives/`, `audit_logs` (`course_download`), and `download_jobs`. Increase `MAX_ARCHIVE_BYTES` toward `25–50 GiB` only after real EC2-to-S3 performance telemetry is confirmed.

---

## 4. Instant Emergency Rollback Plan

1. **Feature-Level Instant Kill Switch (< 10 seconds, Zero Code Deploy):**
   - Set `ENABLE_SUPERADMIN_DOWNLOADS=false` in `admin-panel/.env` and run `pm2 reload zeitnah-admin --update-env`.
   - Effect: All download UI controls hide immediately, endpoints fail closed (`503`), active worker attempts abort cleanly releasing quotas/slots, temporary archive cleanup continues safely, and student playback remains 100% unaffected.
2. **Code-Level Rollback:**
   - Re-deploy previous git tag/commit cleanly without dropping any MongoDB collections or schema fields (all schema changes `originalVideoUrl`, `originalFilename`, `videoSizeBytes`, `videoMimeType`, `sizeBytes`, `mimeType`, `download_jobs`, `download_control` are strictly additive and backward-compatible).
