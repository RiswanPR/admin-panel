# Phase 2.1 — Multi-GB & ZIP64 Performance Benchmark Report

- **Status:** **PASS (Measured Local Stream-to-Disk Benchmark up to 4.55 GiB ZIP64 + 2 Concurrent Jobs)** | **NOT EXECUTED for 25–50 GiB** (explicitly excluded per resource/cost safety rule) | **BLOCKED for Real S3 Egress** (no staging S3 bucket; network bottleneck measured cleanly at local disk/loopback).
- **Hardware / Runtime Measured On:** Apple Silicon macOS host, Node.js `v20.20.2`, real `download-worker-helper` pipeline (`Readable` -> SHA-256 + byte-limit `Transform` -> `archiver` ZIP64 (`zlib: { level: 1 }, forceZip64: true`) -> `PassThrough` (`highWaterMark: 256 KiB`) -> disk write stream + disk SHA-256 verification).

---

## 1. Measured Multi-Tier Benchmark Results

| Test Tier | Parallel Jobs | Generated Archive Size | Elapsed Time | Aggregate Throughput | Peak RSS | Peak V8 Heap | CPU Util (User+Sys) | Event-Loop Delay p99 | Independent Integrity Verification |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **100 MiB** | 1 | 104,858,788 B | **0.28 s** | 353.4 MiB/s | 102.0 MiB | 25.5 MiB | 101.0% | 29.07 ms | **PASS** (`python3 zipfile.testzip()` CRC + ZIP64 + SHA-256 match) |
| **500 MiB** | 1 | 524,289,186 B | **1.24 s** | 404.2 MiB/s | 116.2 MiB | 26.2 MiB | 105.7% | 42.83 ms | **PASS** (SHA-256 exact match) |
| **1 GiB** | 1 | 1,073,743,010 B | **2.22 s** | 460.9 MiB/s | 115.7 MiB | 24.7 MiB | 107.0% | 27.54 ms | **PASS** (SHA-256 exact match) |
| **2 GiB** | 1 | 2,147,484,837 B | **4.46 s** | 459.0 MiB/s | 104.5 MiB | 25.4 MiB | 105.0% | 37.81 ms | **PASS** (SHA-256 exact match) |
| **4.55 GiB (ZIP64)** | 1 | 4,885,526,768 B | **9.81 s** | 475.0 MiB/s | **102.1 MiB** | **28.0 MiB** | 107.9% | 28.10 ms | **PASS** (`python3 zipfile.testzip()` CRC & >4 GiB ZIP64 valid; 4 entries + SHA-256 match) |
| **2 × 512 MiB Concurrent** | 2 | 536,872,099 B ea | **2.21 s** | 464.0 MiB/s | **91.3 MiB** | **24.2 MiB** | 108.8% | 40.76 ms | **PASS** (Both jobs completed cleanly with flat memory) |

---

## 2. Key Architectural Findings (Measured vs Estimated)

1. **Zero Full-File Memory Buffering Proven (MEASURED):** Scaling archive volume **46×** (from `100 MiB` to `4.55 GiB`) kept Node Peak RSS completely flat at **~102–116 MiB** and V8 Heap at **24–28 MiB**. Zero multi-GB temp files were staged on local disk for intermediate entries (`store: true` skips redundant compression on `.mp4`/`.mov`/`.zip`).
2. **ZIP64 Boundary Integrity Confirmed (MEASURED):** The `4,885,526,768`-byte (`> 4 GiB` classic 32-bit ZIP limit) archive passed Python's independent `zipfile.ZipFile.testzip()` structural + CRC-32 audit cleanly.
3. **Production S3 Throughput & EC2 Caveats (ESTIMATED — REQUIRES PRODUCTION INFRASTRUCTURE OBSERVATION):**
   - Over real EC2-to-S3 links (same region, e.g. `ap-south-1` VPC S3 Gateway Endpoint), real multipart upload throughput depends on EC2 instance network baseline (typically **40–150 MiB/s** on small/medium instances vs **475 MiB/s** local loopback), so a **10 GiB** archive would take roughly **1.5–4.5 minutes** over real S3 rather than 21s locally.
   - Because `createS3MultipartUploadStream` uses `partSize: 16 MiB, queueSize: 2`, each active job pins at most **~32–48 MiB** of in-flight upload part buffers (≤ 96 MiB across 2 global concurrent jobs).

---

## 3. Recommended Initial Production Limit

- **Do NOT launch with `MAX_ARCHIVE_BYTES=50 GiB` immediately.** Although code enforces any configured limit cleanly, EC2 network bursts/credits and client browser download timeouts make huge archives risky before live observation.
- **Recommended Initial Production Setting:**
  ```env
  MAX_ARCHIVE_BYTES=10737418240   # 10 GiB conservative launch ceiling
  MAX_GLOBAL_DOWNLOAD_JOBS=2
  MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS=2
  ```
- Increase to `25 GiB` or `50 GiB` only after measuring live same-region EC2-to-S3 throughput and S3 Gateway Endpoint presence in production.
