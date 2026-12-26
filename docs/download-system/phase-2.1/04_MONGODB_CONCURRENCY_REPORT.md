# Phase 2.1 — Real MongoDB Multi-Process Concurrency Report

- **Status:** **PASS** (9/9 multi-process concurrency scenarios passed against a live isolated `mongod` v8.2.7 instance).
- **Environment:** Dedicated local `/opt/homebrew/bin/mongod` v8.2.7 on ephemeral localhost port & temporary `dbPath` with full `Helpers/index-helper.js` indexes applied (`download_jobs`, `download_control`, `audit_logs`, `courses`, `admins`).

---

## 1. Multi-Process Scenario Matrix & Results

| # | Test Scenario | Execution Method | Observed Behavior | Outcome |
|---|---|---|---|---|
| 1 | **Concurrent Duplicate Job Submission** | 3 parallel `createDownloadJob` invocations for identical `(admin, scope, course, chapter, options)` | Real MongoDB partial unique index on `requestFingerprint` + post-quota re-check ensured **exactly 1 DB document** was inserted (`deduplicated: false`), while the other 2 resolved cleanly with `{ deduplicated: true }` and released duplicate quota slots (`activeCount === 1`). | **PASS** |
| 2 | **Per-Admin Max 2 Queue Limit Race** | Superuser A (already holding 1 active job) launched 3 concurrent distinct chapter jobs | `reservePerAdminQuotaSlot` atomically admitted **1** additional job (`activeCount: 2`) and rejected **2** with HTTP `429 PER_ADMIN_QUEUE_LIMIT_REACHED`. | **PASS** |
| 3 | **5 Competing Worker Processes vs Max 2 Global Slots** | 4 queued jobs across Superuser A & Superuser B; spawned **5 independent Node.js child processes** simultaneously polling `pollAndProcessNextJob` | Atomic `claimGlobalSlot` on `worker_slot:0..1` allowed **exactly 2** worker processes to claim jobs; the other **3** exited immediately with `{ processed: false, reason: 'global_concurrency_full' }`. Subsequent 2-worker drain brought both `admin_quota` docs cleanly to `activeCount: 0`. | **PASS** |
| 4 | **Worker Crash (`SIGKILL`/exit 137) After Slot Claim** | Spawned child worker acquired `worker_slot` + `PROCESSING` lock (1.5s lease) and exited hard with code `137` without cleanup | Slot remained unavailable until 1.5s lease expiry; neither job nor slot leaked permanently. | **PASS** |
| 5 | **Simultaneous Maintenance Across Workers + Retry** | After lease expired, ran **two concurrent `runDownloadMaintenanceCycle` calls**; retried recovered `FAILED` job | Atomic fenced reap (`status: 'PROCESSING', 'worker.attemptId'`) ensured **exactly 1** cycle recovered the stale job (`m1 + m2 === 1`), released Superuser A quota, and `retryDownloadJob` transitioned cleanly back to `QUEUED` -> `COMPLETED`. | **PASS** |
| 6 | **Stale Worker Attempt Fencing** | Spawned stale worker child attempted `renewLeaseFenced` using prior crashed `attemptId` | Update filter mismatch returned `{ renewed: false }`, guaranteeing stale processes cannot corrupt or overwrite newer attempts. | **PASS** |
| 7 | **Cancel vs Simultaneous Retry Race** | Fired `Promise.allSettled([cancelDownloadJob, retryDownloadJob])` concurrently on same `QUEUED` job | Transitioned deterministically; after queue drain, `admin_quota.activeCount === 0` with zero leaked reservations. | **PASS** |
| 8 | **Mid-Job Feature Flag Kill Switch (`ENABLE_SUPERADMIN_DOWNLOADS=false`)** | Spawned worker began processing (`1200ms` stream); flipped `ENABLE_SUPERADMIN_DOWNLOADS='false'` mid-stream (~600ms) | `heartbeatHandle` / `checkCancelledOrLostFence` aborted cleanly with `reason: 'FEATURE_FLAG_DISABLED'`, aborted multipart upload, deleted partial archive, marked `FAILED`, left `0` claimed slots and `activeCount === 0`. | **PASS** |
| 9 | **Orphaned Quota Reservation Recovery** | Seeded crashed `admin_quota` holding non-existent job ID older than 30s grace window | `runDownloadMaintenanceCycle` Step 4 reconciled `activeJobIds` against live `QUEUED`/`PROCESSING` `download_jobs` -> reset `activeCount: 0`. | **PASS** |
| 10 | **HLS Backfill Concurrent Class Modification Guard** | Real MongoDB `updateOne` `arrayFilters` tested while replacing `cls.videoUrl` mid-HEAD probe | `modifiedCount === 0`, `conflictSkipped === 1`, `updatedClasses === 0` — concurrent class replacement was NOT overwritten. | **PASS** |

---

## 2. Concurrency Defect Uncovered Only Under Real MongoDB

Mocked unit tests passed cleanly in Phase 2, but real MongoDB 8.2.7 multi-process testing uncovered two race conditions in `Helpers/download-helper.js` (now fixed and regression-verified):
1. Simultaneous first-ever upsert `{ $setOnInsert }` on `admin_quota:<adminId>` can emit MongoDB `E11000` on `_id` when two requests initialize an admin's quota document concurrently.
2. When 3 identical clicks hit `createDownloadJob` simultaneously under a 2-slot per-admin cap, the 3rd request could hit `activeCount === 2` (`429`) in the microsecond before request #2's `E11000` rollback released its pre-allocated slot. Re-checking active `requestFingerprint` when quota appears full converts this into deterministic `{ deduplicated: true }` behavior.
