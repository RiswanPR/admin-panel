# 07 — Performance & Streaming Benchmark Report

---

## 1. Controlled Local ZIP64 Streaming Benchmark (`MEASURED`)

Executed locally on macOS (Node.js `v20.20.2`) using `archiver (^7.0.1)` configured identically to `Helpers/download-worker-helper.js` (`zlib: { level: 1 }`, `forceZip64: true`, per-entry `store: true` for compressed video streams) piping a 256 MB synthetic stream directly into a `PassThrough` sink:

| Metric | Measured Result | Notes |
|---|---|---|
| **Synthetic Video Input Size** | `256 MB` | Zero disk files read or written |
| **ZIP64 Output Size** | `256.00 MB` | Overhead < 0.01% in `store` mode |
| **Wall Duration** | `0.233 s` | Local stream-only benchmark |
| **Stream Throughput** | `1098.7 MB/s` | Eliminates zlib CPU bottleneck on `.mp4`/`.mov`/`.zip` |
| **Process RSS Before** | `52.9 MB` | — |
| **Process Peak RSS** | `60.9 MB` | — |
| **RSS Delta** | **`+8.0 MB`** | Proves bounded memory behavior without video buffering |

---

## 2. Production S3-to-S3 Architecture Characteristics

- **Memory Bounding:** `createS3MultipartUploadStream` uses `partSize: 16 MiB` and `queueSize: 2` (`~32 MB` upload buffer window per active job) plus `256 KB` `PassThrough`/`Transform` high-water marks. With `MAX_GLOBAL_DOWNLOAD_JOBS=2`, combined archive worker RAM stays well below PM2's `2.5G` restart limit (`ecosystem.config.js`).
- **Disk Usage:** **0 MB EC2 temp disk** used during chapter archive builds (streamed S3 → Node pipe → S3 multipart upload).
- **Concurrency Safety:** Global slot documents (`worker_slot:0..1`) in `download_control` guarantee cluster-wide concurrency enforcement via single atomic `findOneAndUpdate` operations rather than racy `countDocuments()` queries.

## 3. Unverified Production Capacity Warning

- **`MAX_ARCHIVE_BYTES=53687091200` (50 GiB) is a configurable target, NOT a production-proven capacity benchmark.**
- Before enabling 10–50 GB archives in production, run a staged benchmark on the target EC2 instance verifying:
  1. Same-region EC2 ↔ S3 network interface throughput and sustained upload/download stability (`3.6M`+ sockets / `90s` heartbeat lease headroom).
  2. Absence of PM2 event-loop starvation under simultaneous upload & chapter archive workloads.
  3. Live AWS S3 egress and 24-hour temporary archive prefix lifecycle expiration behavior.
