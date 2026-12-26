# Phase 2.2 — Staging Cloud Validation Report (AWS S3 & VdoCipher)

> **HONEST DISCLOSURE:** Live AWS S3 integration tests and live VdoCipher official export probes are **BLOCKED** due to missing non-production cloud infrastructure on this workstation. In strict adherence to Phase 2.2 rules, the production bucket was **NOT** touched, no chargeable AWS resources were created, and mocked/loopback simulation tests are **NOT** substituted for live AWS S3 verification.

---

## 1. Staging Environment Inspection Findings

| Resource Check | Observed Status | Result |
|---|---|---|
| `AWS CLI` (`which aws`) | Missing (`aws not found`) | **BLOCKED** |
| Dedicated Staging S3 Bucket (`DOWNLOAD_STAGING_S3_BUCKET`) | Unset (`false`) | **BLOCKED** |
| Non-Prod AWS IAM Profile (`AWS_PROFILE`) | Unset (`false`); `.env` bucket treated as production and skipped | **BLOCKED** |
| Dedicated Staging VdoCipher Asset (`STAGING_VDOCIPHER_VIDEO_ID`) | Unset (`false`); production course video IDs skipped | **BLOCKED** |
| Bucket Region / Encryption / Versioning / Public Access Block Inspection | Cannot inspect without read-only AWS CLI / staging bucket access | **BLOCKED** |

---

## 2. Live Cloud E2E Matrix (14-Step Cloud Checklist)

| # | Check | Classification | Reason |
|---|---|---|---|
| 1 | Upload synthetic test files (`mp4`, `mov`, `pdf`, `jpg`) to staging prefix | **BLOCKED** | Requires staging bucket & IAM credentials |
| 2 | Isolated MongoDB course/chapter creation (verified locally in concurrency/E2E) | **PASS** *(DB layer)* | Live S3 object linking remains **BLOCKED** |
| 3–4 | Live S3 signed download URL + full download | **BLOCKED** | No staging S3 bucket |
| 5–6 | Live S3 multipart upload for class & chapter ZIP64 archives | **BLOCKED** | No staging S3 bucket |
| 7–8 | Download from real S3, extract independently, verify SHA-256 | **BLOCKED** | Local stream-to-disk ZIP64 + CRC passed (`06_REGRESSION_TEST_RESULTS.md`), live S3 egress **BLOCKED** |
| 9–10 | Real S3 HTTP `206` Range requests & expired URL renewal | **BLOCKED** | Local loopback HTTP `206` passed; real S3 **BLOCKED** |
| 11–12 | Real S3 active multipart upload cancellation + zero orphaned parts | **BLOCKED** | No staging S3 bucket |
| 13–14 | Real S3 archive expiration cleanup & versioned noncurrent purge | **BLOCKED** | Paginated `ListObjectVersions` unit-verified; live S3 **BLOCKED** |
| 15 | VdoCipher live `/api/videos/{id}/files` export check on staging video | **BLOCKED** | No `STAGING_VDOCIPHER_VIDEO_ID`; DRM fallback stays safely `UNAVAILABLE` / `PARTIAL` |
| 16 | Greater-than-4 GiB cloud ZIP64 transfer test | **NOT EXECUTED** | Blocked behind staging S3 bucket availability AND explicit resource/egress cost approval |

---

## 3. Exact Setup Required to Unblock Cloud Staging Validation

### Option A — AWS Console Setup
1. **Create Staging Bucket:** Name e.g. `zeitnah-downloads-staging-ap-south-1` in the same region as production EC2 (`ap-south-1`).
2. **Block All Public Access:** Keep all 4 S3 Block Public Access checkboxes **ON**.
3. **Encryption & Versioning:** Enable SSE-S3 (AES-256) or SSE-KMS matching production; enable **Bucket Versioning** to verify Phase 2.2 versioned cleanup rules.
4. **Apply Lifecycle Policy:** Paste `docs/download-system/phase-2.2/03_S3_LIFECYCLE_POLICY.json` (merge alongside any existing rules; verify zero collisions).
5. **Create Staging IAM User/Role Policy:** Attach `docs/download-system/phase-2.2/02_AWS_IAM_POLICY.json` substituting `REPLACE_WITH_BUCKET_NAME` with the staging bucket name (omit the optional KMS statement if using SSE-S3).

### Option B — AWS CLI Setup (Exact Commands — Do Not Run Against Production)
```bash
export REGION="ap-south-1"
export STAGING_BUCKET="zeitnah-downloads-staging-${RANDOM}"

aws s3api create-bucket --bucket "$STAGING_BUCKET" --region "$REGION" \
  --create-bucket-configuration LocationConstraint="$REGION"

aws s3api put-public-access-block --bucket "$STAGING_BUCKET" \
  --public-access-block-configuration "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

aws s3api put-bucket-versioning --bucket "$STAGING_BUCKET" \
  --versioning-configuration Status=Enabled

aws s3api put-bucket-encryption --bucket "$STAGING_BUCKET" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

aws s3api put-bucket-lifecycle-configuration --bucket "$STAGING_BUCKET" \
  --lifecycle-configuration file://docs/download-system/phase-2.2/03_S3_LIFECYCLE_POLICY.json
```
Once provisioned, verify Bucket ACL/Public Access/Versioning/Encryption and run small synthetic upload → download → `206` Range → multipart abort → versioned delete checks against `STAGING_BUCKET` before requesting approval to activate in production.
