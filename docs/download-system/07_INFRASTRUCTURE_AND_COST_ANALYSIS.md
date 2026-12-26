# 07 — Infrastructure, Performance & Cost Analysis

This report strictly separates **VERIFIED** settings observed in the codebase, **ESTIMATED** scaling figures, and **UNKNOWN** runtime metrics requiring live AWS/EC2 verification prior to Phase 2 rollout.

---

## 1. Current Infrastructure Baseline

| Component | Observed Configuration / Fact | Status | Operational Implication for Multi-GB Downloads |
|---|---|---|---|
| **Node.js HTTP Server** | `requestTimeout = 3600000` (1h), `headersTimeout = 3660000`, `timeout = 3600000`, `keepAliveTimeout = 65000` (`bin/www:68-71`) | **VERIFIED** | Supports 1-hour long HTTP transfers, **but** unnecessary when large ZIPs are downloaded directly from S3 pre-signed URLs. |
| **PM2 Process Manager** | `instances: 'max'`, `exec_mode: 'cluster'`, `max_memory_restart: '2.5G'`, `--max-old-space-size=2048` (`ecosystem.config.js:1-19`) | **VERIFIED** | Multiple Express workers exist concurrently; per-process memory limits mean streaming must stay `<< 100 MB` per job; in-memory queues cannot coordinate across cluster workers! |
| **Nginx Reverse Proxy** | Reference template `nginx-upload.conf.example` sets `client_max_body_size 5500M`, `proxy_request_buffering off`, `proxy_read_timeout 3600s` | **VERIFIED** (template only); Live production `/etc/nginx` config is **UNKNOWN** | If live Nginx uses default `proxy_buffering on` / `proxy_max_temp_file_size 1024m` for downloads, streaming huge ZIPs *through* Node/Nginx could fill Nginx proxy cache or drop at 60s default `proxy_read_timeout`! Direct S3 signed URLs bypass Nginx completely. |
| **EC2 Storage / RAM / vCPU** | Local `./temp/videos` & `./temp/exercises` cleaned every 2h (`app.js:40-75`); backup JSONs in `./backups/` (`settings-helper.js:8`) | Exact EC2 instance type, EBS root GiB free space, RAM, and vCPU count are **UNKNOWN** | Cannot safely write 25–50 GB temp ZIP files to EC2 local disk without risking root disk exhaustion (`ENOSPC`) and taking down Mongo/logs/uploads! **Streaming S3 → `archiver` → S3 Multipart (`@aws-sdk/lib-storage`) eliminates local archive disk footprint.** |
| **Redis / Queue Systems** | `admin-panel` has **NO Redis** dependency or env var (`package.json`, `.env`). `user-panel-zeitnah` has `@upstash/redis` REST KV (`redis.service.ts`) + unused `ioredis` package. | **VERIFIED** | **BullMQ cannot run against `@upstash/redis` REST** and would require provisioning a stateful Redis TCP instance solely for `admin-panel`. MongoDB atomic job queue (`download_jobs`) fits existing stack cleanly. |
| **AWS S3 Region & SDK** | `@aws-sdk/client-s3 ^3.1063.0`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner`. Multipart `partSize: 10 MB`, `queueSize: 2` (`s3-storage.js:206-207`) | **VERIFIED**; Actual S3 bucket region vs EC2 region alignment is **UNKNOWN** | Same-region EC2 ↔ S3 traffic costs `$0.00/GB`; cross-region would add ~$0.02/GB + latency. |
| **Compression Middleware** | `app.use(compression())` (`app.js:89`) | **VERIFIED** | Node `compression` skips `application/zip` by default when `Content-Type: application/zip`, or adds CPU overhead if misconfigured; direct S3 download bypasses Express completely. |

---

## 2. Architecture Comparison

| Option | Memory Footprint | Disk Footprint | PM2 Cluster Safe? | Reverse Proxy Timeout Risk | Resume / Range? | Verdict |
|---|---|---|---|---|---|---|
| **1. Direct S3 Signed Downloads (Single Asset)** | **0 MB** on Node | **0 MB** on EC2 | **Yes** | **Zero** (Nginx bypassed) | **Yes (Native S3 `206`)** | **BEST for single videos & exercises** |
| **2. Sync HTTP Streaming ZIP (`backup-helper.js`)** | ~10–30 MB | **0 MB** | Single-request bound; restart loses all | **HIGH** on >2 GB chapters | **No** (no `Content-Length`) | **Keep only for tiny single-class packages (< 500 MB)** |
| **3. BullMQ + Redis Worker** | Low (~50 MB) | 0 MB if piped to S3 | **Yes** | **Zero** | **Yes** | **REJECTED for Phase 2** (no TCP Redis in `admin-panel`; Upstash REST incompatible) |
| **4. MongoDB Job Queue + S3-Staged Streaming ZIP (Recommended)** | **~32–64 MB** per active job (`partSize: 16 MB`, `queueSize: 2` + `archiver` window) | **0 MB** (or `< 10 MB` metadata) | **Yes** (MongoDB `findOneAndUpdate` atomic claim + lease heartbeat) | **Zero** (async polling + S3 download link) | **Yes (Native S3 `206` on final `.zip`)** | **BEST for Chapter Bulk Downloads (500 MB – 50 GB)** |

> **Why S3 Multipart Streaming Avoids Memory & Disk Exhaustion:**
> `archiver('zip', { zlib: { level: 0 }, forceZip64: true })` (or `level: 1` for `.pdf`/`.xlsx`/`.dwg`, `store: true` per entry for `.mp4`/`.mov`/`.zip`!) emits chunks to a Node `PassThrough` stream fed directly into `@aws-sdk/lib-storage` `Upload`. AWS SDK reads 16 MB parts (`queueSize: 2` max concurrent part uploads = **~32 MB RAM**) and streams parts straight to S3 without ever writing a 50 GB temp file to EC2 disk or buffering the video in V8 heap!

> **CPU Optimization Insight:** Setting per-entry `{ store: true }` (ZIP method `0` = STORED) for already-compressed `.mp4`, `.mov`, and `.zip` files avoids wasting 100% vCPU running DEFLATE on multi-GB video frames—boosting ZIP throughput from ~30–60 MB/s to **200+ MB/s** (`INFERRED`)!

---

## 3. Resource Requirements Estimate by Archive Size

> **Note:** Figures below are **ESTIMATED** for **async S3-staged ZIP (`store: true` for video/zip, `zlib level 1` for PDF/XLS/DWG)** assuming same-region EC2 ↔ S3 (`~1 Gbps / ~100–125 MB/s` practical single-stream S3 upload/download ceiling `INFERRED`). Actual production throughput depends on EC2 instance network bandwidth (**UNKNOWN**).

| Target Chapter Size | Peak Node RAM / Job (`Upload queueSize=2, partSize=16MB` + `archiver`) | EC2 Temp Disk Used | Peak CPU Usage (Single PM2 Worker) | Estimated Build Time (@ 80–120 MB/s) | S3 Temp Storage Cost (24h TTL @ $0.023/GB/mo) | S3 Egress Cost per Admin Download (@ $0.09/GB) |
|---|---|---|---|---|---|---|
| **500 MB** | ~35–45 MB | **0 MB** | < 10% of 1 vCPU | ~5–8 seconds | < $0.001 | ~$0.045 |
| **2 GB** | ~40–55 MB | **0 MB** | ~10–15% of 1 vCPU | ~18–30 seconds | ~$0.0015 | ~$0.18 |
| **10 GB** | ~45–65 MB | **0 MB** | ~15–25% of 1 vCPU | ~1.5–2.5 minutes | ~$0.008 | ~$0.90 |
| **25 GB** | ~50–70 MB | **0 MB** | ~15–30% of 1 vCPU | ~3.5–6 minutes | ~$0.02 | ~$2.25 |
| **50 GB** | ~55–75 MB | **0 MB** | ~20–35% of 1 vCPU | ~7–12 minutes | ~$0.04 | ~$4.50 |

*(Note: Because `ecosystem.config.js` sets `max_memory_restart: '2.5G'`, a ~75 MB overhead per active archive job fits easily inside Node's budget as long as global concurrent jobs are capped!)*

---

## 4. Concurrency, Scaling & Cost Controls

1. **Cluster Concurrency Cap:**
   - Even with `instances: 'max'`, enforce a **MongoDB-coordinated global max active jobs** (e.g., `MAX_GLOBAL_DOWNLOAD_JOBS = 2` across all PM2 workers, queried via `countDocuments({ status: 'PROCESSING' })` / atomic semaphore, plus `MAX_PER_ADMIN_ACTIVE_JOBS = 2`).
   - Prevents N PM2 workers from simultaneously pulling 8 × 50 GB streams and saturating EC2 NIC bandwidth or triggering AWS S3 `503 SlowDown`.
2. **S3 Multipart Part Sizing Limit (`VERIFIED` AWS S3 constraint):**
   - AWS S3 multipart upload allows maximum **10,000 parts** per object.
   - At `partSize = 16 MiB`, max ZIP size = `10,000 × 16 MiB = 160 GiB` — comfortably exceeds our 50 GiB archive cap! (Note: existing `s3-storage.js` uses `partSize = 10 MiB`, allowing up to 100 GiB.)
3. **Egress Cost Protection:**
   - Deduplicate: if a super admin clicks **Download Chapter** for the exact same unmodified chapter within the 24h TTL window with identical options, optionally offer to reuse the existing unexpired `COMPLETED` archive instead of re-generating and storing a second 25 GB ZIP!
   - Enforce **24-hour S3 Lifecycle rule** (`Expiration: 1 day` + `AbortIncompleteMultipartUpload: 1 day`) on prefix `downloads/temp-archives/` so orphaned multipart parts from a hard server crash never accumulate hidden S3 storage bills.
4. **Horizontal Scalability:**
   - Because job state, progress, locks, and generated ZIPs all live in **MongoDB + S3** (zero local state or local disk ZIP storage), additional EC2 instances behind a Load Balancer share the queue and serve download links seamlessly. If archive generation load grows heavy in the future, the worker module (`download-worker-helper.js`) can be extracted into a standalone dedicated PM2 worker process (`instances: 1`, non-HTTP) without changing any API or DB schema.
