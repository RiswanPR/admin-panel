# Phase 2.2 — Production Deployment, Activation & Rollback Runbook

> **DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.** No production code, `.env`, database, AWS bucket, or PM2 service has been modified.

---

## 1. Verified Production Process & Config Reference

| Component | Verified Fact (Repository Evidence) | Production Host Verification Needed |
|---|---|---|
| **Admin Panel PM2 Process** | Name: **`zeitnah-admin`**, script: `./bin/www`, cluster config in `admin-panel/ecosystem.config.js` (`max_memory_restart: '2.5G'`, `--max-old-space-size=2048`). Historical `backend-deploy-raw.txt` snapshot also showed `zeitnah-admin` (`pid 49304`) running on host. | Confirm exact working directory on EC2 (`pm2 show zeitnah-admin \| grep cwd`). |
| **User Panel Backend PM2 Process** | Name: **`user-api`**, script path: **`/opt/zeitnah/user-panel/backend/dist/main.js`**, exec cwd: **`/opt/zeitnah/user-panel/backend`** (verified in `zeitnah-drm-recovery/phase-3/backend-deploy-raw.txt` & `DEPLOYED_ARTIFACT_VERIFICATION.md`). | Confirm `pm2 status` healthy before swap. |

---

## 2. Conservative Production Environment Configuration (`.env`)

Add to `admin-panel/.env` during release deploy (feature flag strictly `false` initially):

```env
ENABLE_SUPERADMIN_DOWNLOADS=false
ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=false
DOWNLOAD_SIGNED_URL_TTL_SECONDS=120
DOWNLOAD_ARCHIVE_TTL_HOURS=24
MAX_GLOBAL_DOWNLOAD_JOBS=1
MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS=2
# No application-level archive size cap (unlimited ZIP64 + dynamic S3 multipart sizing up to AWS 5 TiB object / 10,000 part technical limits)
# Add exact CDN hostname ONLY if VdoCipher official exports redirect via a verified host:
# VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS=
```
*No arbitrary archive size limit (`2 GiB`, `10 GiB`, or `50 GiB`) is enforced; S3 multipart `partSize` scales dynamically (`16 MiB` baseline, scaling up cleanly to stay safely below AWS S3's 10,000-part ceiling while bounding in-flight upload buffers).*

---

## 3. Coordinated Rollout Sequence (When Approved & Staging Cloud Passed)

1. **AWS S3 Pre-Checks:**
   - Apply IAM policy (`02_AWS_IAM_POLICY.json`) to EC2/runtime role (using verified bucket ARN + optional KMS key ARN; using `s3:GetObject`, never `s3:HeadObject`).
   - Apply S3 Lifecycle rules (`03_S3_LIFECYCLE_POLICY.json`) for `downloads/temp-archives/` preserving all existing rules on source prefixes.
2. **Deploy Code With Feature Flag OFF (`ENABLE_SUPERADMIN_DOWNLOADS=false`):**
   - Build & deploy `release/course-hls-original-preservation` (`275cd70`) to `/opt/zeitnah/user-panel/backend` and restart `user-api`.
   - Deploy `release/superadmin-downloads` (`bd0526b`+) to `admin-panel` host directory with `ENABLE_SUPERADMIN_DOWNLOADS=false`, then gracefully reload:
     ```bash
     pm2 reload zeitnah-admin --update-env
     pm2 reload user-api --update-env
     ```
3. **Run HLS Backfill Dry-Run First:**
   ```bash
   node scripts/backfill-hls-originals.js
   # Review candidate counts & ambiguous/missing entries; only then apply if approved:
   # node scripts/backfill-hls-originals.js --apply
   ```
4. **Verify Existing Baseline Regressions Before Enabling Downloads:**
   - Confirm student S3 / HLS / VdoCipher playback, teacher preview, course upload/replace, and existing `/course/:id/backup` succeed.
5. **Controlled Feature Activation:**
   - Set `ENABLE_SUPERADMIN_DOWNLOADS=true` in `admin-panel/.env`, run `pm2 reload zeitnah-admin --update-env`.
   - Monitor logs (`pm2 logs zeitnah-admin --lines 100`), RSS/CPU (`pm2 monit`), MongoDB `download_jobs` & `audit_logs` (`entityType: 'course_download'`), and S3 `downloads/temp-archives/` prefix for 24–48h.

---

## 4. Emergency Rollback Procedure (< 10 Seconds)

1. **Immediate Feature Kill Switch (Zero Code Revert):**
   ```bash
   # Edit admin-panel/.env -> set ENABLE_SUPERADMIN_DOWNLOADS=false
   pm2 reload zeitnah-admin --update-env
   ```
   - Verified in Phase 2.2 process-reload testing: active `bin/www` worker exits `0` on `SIGINT`, reloaded worker returns `503` across `/admin/downloads*`, hides UI download controls, halts worker claims, frees quotas/slots cleanly, and keeps automated cleanup running safely.
2. **Full Git Rollback (If Needed):**
   - Checkout prior production commit (`e4dc843` on `admin-panel`; `release/phoenix-20261211` `25f2c84` on `user-panel-zeitnah/backend`), rebuild backend (`npm run build`), and `pm2 reload`. No database migrations or collection drops are required (all additions are backward-compatible).
