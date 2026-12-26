# 09 — Deployment & Rollback Plan

---

## 1. Safe Rollout Sequence (When Explicit Production Approval Is Given)

1. **Pre-Deployment AWS & Provider Checks:**
   - Configure S3 Lifecycle Rule on bucket prefix `downloads/temp-archives/`: `Expiration: 1 day` + `AbortIncompleteMultipartUpload: 1 day`.
   - Confirm EC2 instance role/IAM keys allow `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`, `s3:ListBucketMultipartUploads` (prefix-restricted if applicable).
   - Confirm EC2 and S3 bucket sit in the same AWS region.
   - *(Optional)* Verify VdoCipher account dashboard/API settings if original downloads are desired for `recording` courses.
2. **Deploy Code With Feature Flag OFF (`ENABLE_SUPERADMIN_DOWNLOADS=false`):**
   - Deploy updated `user-panel-zeitnah/backend` first (preserves `originalVideoUrl` on any new HLS conversions and strips private metadata from student responses).
   - Deploy updated `admin-panel` with `ENABLE_SUPERADMIN_DOWNLOADS=false` and `ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=false`.
   - On startup, `ensureIndexes` registers additive indexes on `download_jobs` and `audit_logs` cleanly; all download UI controls remain hidden and all `/admin/downloads` routes return `503`.
3. **Optional Legacy HLS Metadata Backfill (Dry-Run First):**
   - Run `node scripts/backfill-hls-originals.js` (read-only dry run) and inspect summary JSON.
   - If verified matches look clean and backed up, run `node scripts/backfill-hls-originals.js --apply`.
4. **Controlled Activation (`ENABLE_SUPERADMIN_DOWNLOADS=true`):**
   - Enable `ENABLE_SUPERADMIN_DOWNLOADS=true` in staging/production `.env` and gracefully reload PM2.
   - Validate single-class download, small chapter archive, Download Center polling, and expiry cleanup in logs before running multi-GB chapter downloads.

---

## 2. Emergency Rollback Procedure

1. **Instant Kill-Switch (No Code Revert Needed):**
   - Set `ENABLE_SUPERADMIN_DOWNLOADS=false` in `.env` and reload PM2.
   - **Immediate Effect:**
     - All Super Admin download buttons disappear across admin templates.
     - All `/admin/downloads/*` routes reject requests with `503`.
     - Worker loop stops claiming `QUEUED` jobs immediately.
     - Existing student playback (`user-panel-zeitnah`), teacher classes, course uploads, and `/course/:id/backup` remain **100% unaffected**.
     - Cleanup maintenance loop **continues running** so existing temporary archives in `downloads/temp-archives/` expire and delete automatically.
2. **Code Revert (If Needed):**
   - All schema additions (`download_jobs`, `download_control`, optional fields on `courses`) are strictly additive. Older builds simply ignore them with zero database rollback required.
