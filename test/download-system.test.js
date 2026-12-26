'use strict';

/**
 * Automated Test Suite: Super Admin Class & Chapter Download System (Phase 2)
 *
 * Covers:
 * - Data integrity, HLS original resolution & backfill script (dry-run vs --apply)
 * - VdoCipher DRM strict non-bypass & trusted redirect validation
 * - S3 storage primitives (HeadObject, Signed Download URL, Multipart upload/abort, delete fail-safe)
 * - Strict Superuser-only RBAC, CSRF, ownership isolation, /class-video/:videoId scoping, feature flag toggle
 * - Cluster-safe atomic worker slots, per-admin quota race safety, duplicate deduplication & fencing tokens
 * - Streaming ZIP64 generation, path traversal & duplicate sanitization, independent `unzip` extraction & SHA-256 verification
 * - Mid-entry corruption abort (no broken PARTIAL), archive size limit abort, cleanup failure & retry, and audit log scrubbing
 * - Handlebars template & inline script compilation checks
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const crypto = require('crypto');
const http = require('http');
const { PassThrough, Readable } = require('stream');
const { execFileSync } = require('child_process');
const { test, describe, before, after, beforeEach } = require('node:test');
const express = require('express');
const exphbs = require('express-handlebars');
const { ObjectId } = require('mongodb');

// Ensure baseline AWS/session env vars exist before importing app modules in offline unit tests
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-phase2';
process.env.AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || 'test-secret-key';
process.env.AWS_S3_BUCKET_NAME = process.env.AWS_S3_BUCKET_NAME || 'zeitnah-test-bucket';

const dbConfig = require('../config/connection');
const collection = require('../config/collections');
const s3Storage = require('../config/s3-storage');
const vdocipherHelper = require('../Helpers/vdocipher-helper');
const sourceHelper = require('../Helpers/download-source-helper');
const downloadHelper = require('../Helpers/download-helper');
const workerHelper = require('../Helpers/download-worker-helper');
const backupHelper = require('../Helpers/backup-helper');
const { runBackfill } = require('../scripts/backfill-hls-originals');
const adminDownloadsRouter = require('../routes/admin-downloads');
const adminCurriculumRouter = require('../routes/admin-curriculum');
const { ensureCsrfToken } = require('../middleware/csrf');
const { injectAdminLocals } = require('../middleware/admin-locals');

// ─────────────────────────────────────────────────────────────────────────────
// Lightweight In-Memory MongoDB Mock (with atomic $lt / $inc / $push / $pull / arrayFilters)
// ─────────────────────────────────────────────────────────────────────────────
function cloneDoc(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof ObjectId) return new ObjectId(val);
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) return val.map(cloneDoc);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneDoc(v);
  }
  return out;
}

function getDeepValue(obj, fieldPath) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, fieldPath)) return obj[fieldPath];
  const parts = fieldPath.split('.');
  let curr = obj;
  for (const part of parts) {
    if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
    curr = curr[part];
  }
  return curr;
}

function setDeepValue(obj, fieldPath, value) {
  const parts = fieldPath.split('.');
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!curr[p] || typeof curr[p] !== 'object') curr[p] = {};
    curr = curr[p];
  }
  curr[parts[parts.length - 1]] = value;
}

function cmpVal(a, b) {
  if (a instanceof ObjectId && b instanceof ObjectId) return String(a) === String(b);
  if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const tb = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return ta === tb;
  }
  return a === b;
}

function matchesCondition(actual, cond) {
  if (cond instanceof RegExp) return cond.test(String(actual ?? ''));
  if (cond instanceof ObjectId) return String(actual) === String(cond);
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
    for (const [op, val] of Object.entries(cond)) {
      if (op === '$in') {
        if (!Array.isArray(val) || !val.some((v) => cmpVal(actual, v))) return false;
      } else if (op === '$ne') {
        if (Array.isArray(actual)) {
          if (actual.some((el) => cmpVal(el, val))) return false;
        } else if (cmpVal(actual, val)) {
          return false;
        }
      } else if (op === '$lt') {
        const na = actual instanceof Date ? actual.getTime() : Number(actual);
        const nb = val instanceof Date ? val.getTime() : Number(val);
        if (!(na < nb)) return false;
      } else if (op === '$lte') {
        const na = actual instanceof Date ? actual.getTime() : Number(actual);
        const nb = val instanceof Date ? val.getTime() : Number(val);
        if (!(na <= nb)) return false;
      } else if (op === '$gt') {
        const na = actual instanceof Date ? actual.getTime() : Number(actual);
        const nb = val instanceof Date ? val.getTime() : Number(val);
        if (!(na > nb)) return false;
      } else if (op === '$exists') {
        const exists = actual !== undefined;
        if (Boolean(val) !== exists) return false;
      }
    }
    return true;
  }
  if (Array.isArray(actual)) {
    return actual.some((el) => cmpVal(el, cond));
  }
  return cmpVal(actual, cond);
}

function matchesQuery(doc, query = {}) {
  for (const [key, cond] of Object.entries(query || {})) {
    if (key === '$or') {
      if (!Array.isArray(cond) || !cond.some((sub) => matchesQuery(doc, sub))) return false;
      continue;
    }
    if (key === '$and') {
      if (!Array.isArray(cond) || !cond.every((sub) => matchesQuery(doc, sub))) return false;
      continue;
    }
    // Support nested array dot-path matching e.g. 'chapters.classes.videoUrl', 'storage.pendingCleanupKeys.0'
    if (key.includes('.')) {
      const parts = key.split('.');
      const matchNested = (cur, idx) => {
        if (idx === parts.length) return matchesCondition(cur, cond);
        if (cur === null || cur === undefined) return false;
        if (Array.isArray(cur)) {
          if (/^\d+$/.test(parts[idx])) {
            return matchNested(cur[Number(parts[idx])], idx + 1);
          }
          return cur.some((el) => matchNested(el, idx));
        }
        return matchNested(cur[parts[idx]], idx + 1);
      };
      if (!matchNested(doc, 0)) return false;
    } else {
      if (!matchesCondition(doc[key], cond)) return false;
    }
  }
  return true;
}

function applyUpdateOps(doc, update = {}, { isInsert = false, arrayFilters = [] } = {}) {
  if (update.$setOnInsert && isInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) {
      if (getDeepValue(doc, k) === undefined) setDeepValue(doc, k, cloneDoc(v));
    }
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.includes('$[') && arrayFilters.length) {
        // Basic arrayFilters handler for backfill test: 'chapters.$[ch].classes.$[cls].field'
        const chFilter = arrayFilters.find((f) => Object.keys(f).some((fk) => fk.startsWith('ch.')));
        const clsFilter = arrayFilters.find((f) => Object.keys(f).some((fk) => fk.startsWith('cls.')));
        const field = k.split('.').pop();
        for (const ch of doc.chapters || []) {
          if (chFilter && String(ch.uniqueCode) !== String(chFilter['ch.uniqueCode'])) continue;
          for (const cls of ch.classes || []) {
            if (clsFilter) {
              let clsMatched = true;
              for (const [fk, fv] of Object.entries(clsFilter)) {
                if (fk === '$or') {
                  const passesOr =
                    cls.originalVideoUrl === undefined ||
                    cls.originalVideoUrl === null ||
                    cls.originalVideoUrl === '';
                  if (!passesOr) { clsMatched = false; break; }
                } else if (fk.startsWith('cls.')) {
                  const prop = fk.slice(4);
                  if (!cmpVal(cls[prop], fv)) { clsMatched = false; break; }
                }
              }
              if (!clsMatched) continue;
            }
            cls[field] = cloneDoc(v);
          }
        }
      } else {
        setDeepValue(doc, k, cloneDoc(v));
      }
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      const cur = Number(getDeepValue(doc, k) || 0);
      setDeepValue(doc, k, cur + Number(v));
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      const arr = Array.isArray(getDeepValue(doc, k)) ? [...getDeepValue(doc, k)] : [];
      arr.push(cloneDoc(v));
      setDeepValue(doc, k, arr);
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      const arr = Array.isArray(getDeepValue(doc, k)) ? [...getDeepValue(doc, k)] : [];
      if (!arr.some((el) => cmpVal(el, v))) arr.push(cloneDoc(v));
      setDeepValue(doc, k, arr);
    }
  }
  if (update.$pull) {
    for (const [k, v] of Object.entries(update.$pull)) {
      const arr = Array.isArray(getDeepValue(doc, k)) ? getDeepValue(doc, k) : [];
      setDeepValue(doc, k, arr.filter((el) => !cmpVal(el, v)));
    }
  }
}

class MockCursor {
  constructor(items) {
    this.items = [...items];
    this.pos = 0;
  }
  sort(spec) {
    const [[field, dir]] = Object.entries(spec || {});
    if (field) {
      this.items.sort((a, b) => {
        const va = getDeepValue(a, field);
        const vb = getDeepValue(b, field);
        const na = va instanceof Date ? va.getTime() : va;
        const nb = vb instanceof Date ? vb.getTime() : vb;
        if (na < nb) return -1 * dir;
        if (na > nb) return 1 * dir;
        return 0;
      });
    }
    return this;
  }
  skip(n) {
    this.items = this.items.slice(n);
    return this;
  }
  limit(n) {
    this.items = this.items.slice(0, n);
    return this;
  }
  async toArray() {
    return this.items.map((d) => cloneDoc(d));
  }
  async hasNext() {
    return this.pos < this.items.length;
  }
  async next() {
    return cloneDoc(this.items[this.pos++]);
  }
}

class MockCollection {
  constructor(name) {
    this.name = name;
    this.docs = [];
  }
  async insertOne(doc) {
    const copy = cloneDoc(doc);
    if (!copy._id) copy._id = new ObjectId();
    // Simulate unique index constraints for download_jobs
    if (this.name === collection.DOWNLOAD_JOBS_COLLECTION) {
      if (this.docs.some((d) => d.jobCode === copy.jobCode)) {
        const err = new Error('Duplicate jobCode');
        err.code = 11000;
        throw err;
      }
      if (
        copy.requestFingerprint &&
        ['QUEUED', 'PROCESSING'].includes(copy.status) &&
        this.docs.some((d) => d.requestFingerprint === copy.requestFingerprint && ['QUEUED', 'PROCESSING'].includes(d.status))
      ) {
        const err = new Error('Duplicate active requestFingerprint');
        err.code = 11000;
        throw err;
      }
    }
    this.docs.push(copy);
    return { insertedId: copy._id };
  }
  async findOne(query = {}) {
    const found = this.docs.find((d) => matchesQuery(d, query));
    return found ? cloneDoc(found) : null;
  }
  find(query = {}) {
    return new MockCursor(this.docs.filter((d) => matchesQuery(d, query)));
  }
  async countDocuments(query = {}) {
    return this.docs.filter((d) => matchesQuery(d, query)).length;
  }
  async updateOne(filter, update, options = {}) {
    let idx = this.docs.findIndex((d) => matchesQuery(d, filter));
    if (idx === -1) {
      if (!options.upsert) return { matchedCount: 0, modifiedCount: 0 };
      const fresh = {};
      for (const [k, v] of Object.entries(filter || {})) {
        if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof ObjectId)) {
          fresh[k] = cloneDoc(v);
        }
      }
      applyUpdateOps(fresh, update, { isInsert: true, arrayFilters: options.arrayFilters || [] });
      this.docs.push(fresh);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }
    const target = this.docs[idx];
    const before = JSON.stringify(target);
    applyUpdateOps(target, update, { isInsert: false, arrayFilters: options.arrayFilters || [] });
    return { matchedCount: 1, modifiedCount: JSON.stringify(target) !== before ? 1 : 0 };
  }
  async findOneAndUpdate(filter, update, options = {}) {
    let candidates = this.docs.filter((d) => matchesQuery(d, filter));
    if (options.sort) {
      const [[field, dir]] = Object.entries(options.sort);
      candidates.sort((a, b) => {
        const va = getDeepValue(a, field);
        const vb = getDeepValue(b, field);
        const na = va instanceof Date ? va.getTime() : va;
        const nb = vb instanceof Date ? vb.getTime() : vb;
        return (na < nb ? -1 : na > nb ? 1 : 0) * dir;
      });
    }
    const target = candidates[0];
    if (!target) return null;
    const beforeSnap = cloneDoc(target);
    applyUpdateOps(target, update, { isInsert: false });
    return options.returnDocument === 'after' ? cloneDoc(target) : beforeSnap;
  }
  async createIndex() {
    return 'ok';
  }
}

class MockDb {
  constructor() {
    this.collections = new Map();
  }
  collection(name) {
    if (!this.collections.has(name)) {
      this.collections.set(name, new MockCollection(name));
    }
    return this.collections.get(name);
  }
  clear() {
    this.collections.clear();
  }
}

function httpRequest(server, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== null && body !== undefined
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : null;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite
// ─────────────────────────────────────────────────────────────────────────────
describe('Super Admin Class & Chapter Download System (Phase 2)', () => {
  const mockDb = new MockDb();
  const originalDbGet = dbConfig.get;

  before(() => {
    dbConfig.get = () => mockDb;
  });

  after(async () => {
    await workerHelper.stopDownloadWorkerLoop();
    dbConfig.get = originalDbGet;
  });

  beforeEach(() => {
    mockDb.clear();
    process.env.ENABLE_SUPERADMIN_DOWNLOADS = 'true';
    process.env.MAX_GLOBAL_DOWNLOAD_JOBS = '2';
    process.env.MAX_PER_ADMIN_ACTIVE_DOWNLOAD_JOBS = '2';
    process.env.DOWNLOAD_ARCHIVE_TTL_HOURS = '24';
    process.env.DOWNLOAD_SIGNED_URL_TTL_SECONDS = '120';
    process.env.ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3 = 'false';
  });

  test('Source Resolver prioritizes explicit originalVideoUrl, rejects .m3u8 & ambiguous HLS, and preserves VdoCipher DRM strictly', async () => {
    const s3Objects = new Map([
      ['classes/videos/orig-1.mp4', { sizeBytes: 4096, contentType: 'video/mp4' }],
      ['classes/videos/legacy-only.mp4', { sizeBytes: 8192, contentType: 'video/mp4' }],
      ['classes/videos/ambig.mp4', { sizeBytes: 1000, contentType: 'video/mp4' }],
      ['classes/videos/ambig.mov', { sizeBytes: 1200, contentType: 'video/quicktime' }],
      ['vault/originals/v1.mp4', { sizeBytes: 2048, contentType: 'video/mp4' }],
    ]);

    const headFn = async (key) => {
      const hit = s3Objects.get(key);
      return hit ? { exists: true, key, ...hit } : { exists: false, key, reason: 'S3_OBJECT_MISSING' };
    };

    // 1. HLS class WITH explicit originalVideoUrl -> returns originalVideoUrl, NOT .m3u8
    const r1 = await sourceHelper.resolveClassVideoSource(
      {
        videoSource: 's3',
        videoUrl: 'hls/classes/videos/orig-1/playlist.m3u8',
        originalVideoUrl: 'classes/videos/orig-1.mp4',
      },
      { courseType: 'online', headFn }
    );
    assert.strictEqual(r1.eligible, true);
    assert.strictEqual(r1.storageKey, 'classes/videos/orig-1.mp4');

    // 2. HLS class WITHOUT originalVideoUrl -> resolves single unambiguous legacy .mp4
    const r2 = await sourceHelper.resolveClassVideoSource(
      {
        videoSource: 's3',
        videoUrl: 'hls/classes/videos/legacy-only/playlist.m3u8',
      },
      { courseType: 'online', headFn }
    );
    assert.strictEqual(r2.eligible, true);
    assert.strictEqual(r2.resolutionPath, 'verified_legacy_hls_mapping');
    assert.strictEqual(r2.storageKey, 'classes/videos/legacy-only.mp4');

    // 3. HLS class with AMBIGUOUS .mp4 + .mov -> refuses to guess
    const r3 = await sourceHelper.resolveClassVideoSource(
      {
        videoSource: 's3',
        videoUrl: 'hls/classes/videos/ambig/playlist.m3u8',
      },
      { courseType: 'online', headFn }
    );
    assert.strictEqual(r3.eligible, false);
    assert.strictEqual(r3.reason, 'HLS_ORIGINAL_MISSING');

    // 4. SSRF check: external non-S3 HTTP URL rejected
    const r4 = await sourceHelper.resolveClassVideoSource(
      {
        videoSource: 's3',
        videoUrl: 'http://169.254.169.254/latest/meta-data/',
      },
      { courseType: 'online', headFn }
    );
    assert.strictEqual(r4.eligible, false);
    assert.strictEqual(r4.reason, 'INVALID_STORAGE_REFERENCE');

    // 5. Private archival key used when present
    const r5 = await sourceHelper.resolveClassVideoSource(
      {
        videoSource: 'vdocipher',
        videoId: 'vdo-locked-1',
        archivedOriginalKey: 'vault/originals/v1.mp4',
      },
      { courseType: 'recording', headFn }
    );
    assert.strictEqual(r5.eligible, true);
    assert.strictEqual(r5.provider, 's3_archive');

    // 6. VdoCipher DRM locked -> returns DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL
    const r6 = await sourceHelper.resolveClassVideoSource(
      { videoSource: 'vdocipher', videoId: 'vdo-drm-1' },
      {
        courseType: 'recording',
        headFn,
        vdoHelper: {
          inspectDownloadEligibility: async () => ({
            eligible: false,
            reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL',
          }),
        },
      }
    );
    assert.strictEqual(r6.eligible, false);
    assert.strictEqual(r6.reason, 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL');

    // 7. S3 HeadObject missing object -> S3_OBJECT_MISSING
    const r7 = await sourceHelper.resolveClassVideoSource(
      { videoSource: 's3', videoUrl: 'classes/videos/missing.mp4' },
      { courseType: 'online', headFn }
    );
    assert.strictEqual(r7.eligible, false);
    assert.strictEqual(r7.reason, 'S3_OBJECT_MISSING');
  });

  test('backfill-hls-originals is dry-run by default, skips ambiguous matches, and updates verified matches idempotently on --apply', async () => {
    const coursesCol = mockDb.collection(collection.COURSE_COLLECTION);
    const cId = new ObjectId();
    const clsVerifiedId = new ObjectId();
    const clsAmbigId = new ObjectId();
    const clsMissingId = new ObjectId();

    await coursesCol.insertOne({
      _id: cId,
      name: 'Backfill Test Course',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-BF-1',
          title: 'Module BF',
          classes: [
            { _id: clsVerifiedId, title: 'Verified HLS', videoSource: 's3', videoUrl: 'hls/classes/videos/v-ok/playlist.m3u8' },
            { _id: clsAmbigId, title: 'Ambiguous HLS', videoSource: 's3', videoUrl: 'hls/classes/videos/v-ambig/playlist.m3u8' },
            { _id: clsMissingId, title: 'Missing HLS', videoSource: 's3', videoUrl: 'hls/classes/videos/v-miss/playlist.m3u8' },
          ],
        },
      ],
    });

    const headFn = async (key) => {
      if (key === 'classes/videos/v-ok.mp4') return { exists: true, key, sizeBytes: 555000 };
      if (key === 'classes/videos/v-ambig.mp4' || key === 'classes/videos/v-ambig.mov') {
        return { exists: true, key, sizeBytes: 111000 };
      }
      return { exists: false, key, reason: 'S3_OBJECT_MISSING' };
    };

    const drySummary = await runBackfill({ database: mockDb, apply: false, headFn, log: () => {} });
    assert.strictEqual(drySummary.mode, 'DRY_RUN');
    assert.strictEqual(drySummary.verifiedMatchable, 1);
    assert.strictEqual(drySummary.ambiguousSkipped, 1);
    assert.strictEqual(drySummary.missingOriginal, 1);
    assert.strictEqual(drySummary.updatedClasses, 0);

    // Ensure DB untouched in dry-run
    const afterDry = await coursesCol.findOne({ _id: cId });
    assert.strictEqual(afterDry.chapters[0].classes[0].originalVideoUrl, undefined);

    const applySummary = await runBackfill({ database: mockDb, apply: true, headFn, log: () => {} });
    assert.strictEqual(applySummary.mode, 'APPLY');
    assert.strictEqual(applySummary.updatedClasses, 1);

    const afterApply = await coursesCol.findOne({ _id: cId });
    assert.strictEqual(afterApply.chapters[0].classes[0].originalVideoUrl, 'classes/videos/v-ok.mp4');
    assert.strictEqual(afterApply.chapters[0].classes[0].videoUrl, 'hls/classes/videos/v-ok/playlist.m3u8');
    assert.strictEqual(afterApply.chapters[0].classes[1].originalVideoUrl, undefined);

    // Second apply is idempotent (0 updates)
    const secondRun = await runBackfill({ database: mockDb, apply: true, headFn, log: () => {} });
    assert.strictEqual(secondRun.alreadyPopulated, 1);
    assert.strictEqual(secondRun.updatedClasses, 0);
  });

  test('Super Admin RBAC, CSRF, feature flag, ownership isolation & /class-video/:videoId scoping', async () => {
    const suAId = new ObjectId();
    const suBId = new ObjectId();
    const normalAdminId = new ObjectId();
    const customCapAdminId = new ObjectId();
    const courseId = new ObjectId();
    const classId = new ObjectId();

    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: suAId,
      Name: 'Super A',
      Email: 'sua@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: suBId,
      Name: 'Super B',
      Email: 'sub@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: normalAdminId,
      Name: 'Normal Admin',
      Email: 'admin@zeitnah.test',
      role: 'admin',
      status: 'active',
    });
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: customCapAdminId,
      Name: 'Jobs Admin',
      Email: 'jobs@zeitnah.test',
      role: 'jobs_admin',
      capabilities: ['manage_all'], // Explicit custom manage_all array MUST NOT bypass verifySuperuser!
      status: 'active',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'RBAC Test Course',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-RBAC',
          title: 'Chapter RBAC',
          order: 1,
          classes: [
            { _id: classId, title: 'Class 1', order: 1, videoSource: 'vdocipher', videoId: 'vdo-test-123', exercises: [] },
          ],
        },
      ],
    });

    const app = express();
    app.use(express.json());
    let activeSession = {};
    app.use((req, res, next) => {
      req.session = activeSession;
      next();
    });
    app.use(ensureCsrfToken);
    app.use('/admin/downloads', injectAdminLocals({ setAdminsFlag: true }), adminDownloadsRouter);
    app.use('/', adminCurriculumRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      // 1. Unauthenticated JSON request rejected 401
      activeSession = {};
      const rUnauth = await httpRequest(server, 'GET', `/admin/downloads/preflight?scope=chapter&courseId=${courseId}&chapterCode=CH-RBAC`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rUnauth.status, 401);

      // 2. Normal admin with manage_classes rejected 403 + audit logged
      activeSession = { adminloggedIn: true, admin: { _id: normalAdminId, role: 'admin' }, csrfToken: 'tok-norm' };
      const rNorm = await httpRequest(server, 'GET', `/admin/downloads/preflight?scope=chapter&courseId=${courseId}&chapterCode=CH-RBAC`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rNorm.status, 403);

      // 3. Normal admin with custom `manage_all` capabilities still rejected 403
      activeSession = { adminloggedIn: true, admin: { _id: customCapAdminId, role: 'jobs_admin', capabilities: ['manage_all'] }, csrfToken: 'tok-cap' };
      const rCap = await httpRequest(server, 'GET', `/admin/downloads/preflight?scope=chapter&courseId=${courseId}&chapterCode=CH-RBAC`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rCap.status, 403);

      // Also test jobs_admin WITHOUT manage_all (e.g. moderation_admin) is blocked 403 on GET /class-video/:videoId
      const modAdminId = new ObjectId();
      await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
        _id: modAdminId,
        Name: 'Mod Admin',
        Email: 'mod@zeitnah.test',
        role: 'moderation_admin',
        status: 'active',
      });
      activeSession = { adminloggedIn: true, admin: { _id: modAdminId, role: 'moderation_admin' }, csrfToken: 'tok-mod' };
      const rVdoDenied = await httpRequest(server, 'GET', '/class-video/vdo-test-123', {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rVdoDenied.status, 403);

      // 4. Superuser without CSRF rejected 403 on POST
      activeSession = { adminloggedIn: true, admin: { _id: suAId, role: 'superuser' }, csrfToken: 'tok-su-a' };
      const rNoCsrf = await httpRequest(server, 'POST', `/admin/downloads/class/${classId}/asset`, {
        headers: { Accept: 'application/json' },
        body: { courseId: String(courseId), chapterCode: 'CH-RBAC', assetType: 'video' },
      });
      assert.strictEqual(rNoCsrf.status, 403);

      // 5. Feature flag disabled rejects 503
      process.env.ENABLE_SUPERADMIN_DOWNLOADS = 'false';
      const rDisabled = await httpRequest(server, 'GET', `/admin/downloads/preflight?scope=chapter&courseId=${courseId}&chapterCode=CH-RBAC`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rDisabled.status, 503);
      assert.strictEqual(rDisabled.json?.code, 'FEATURE_DISABLED');
      process.env.ENABLE_SUPERADMIN_DOWNLOADS = 'true';

      // 6. Verify audit logged download.access.denied
      const deniedLogs = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({ action: 'download.access.denied' }).toArray();
      assert.ok(deniedLogs.length >= 2);

      // 7. Job ownership isolation: Job created by Superuser A cannot be read/cancelled by Superuser B
      const jobId = new ObjectId();
      await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).insertOne({
        _id: jobId,
        jobCode: 'DL-OWN-01',
        scope: 'chapter',
        courseId,
        chapterCode: 'CH-RBAC',
        status: 'QUEUED',
        requestedBy: { adminId: suAId, role: 'superuser' },
        createdAt: new Date(),
      });
      activeSession = { adminloggedIn: true, admin: { _id: suBId, role: 'superuser' }, csrfToken: 'tok-su-b' };
      const rCrossGet = await httpRequest(server, 'GET', `/admin/downloads/jobs/${jobId}`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(rCrossGet.status, 403);
      const rCrossCancel = await httpRequest(server, 'POST', `/admin/downloads/jobs/${jobId}/cancel`, {
        headers: { Accept: 'application/json', 'X-CSRF-Token': 'tok-su-b' },
      });
      assert.strictEqual(rCrossCancel.status, 403);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('Single-class asset download & Preflight unknown size handling', async () => {
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const clsS3Id = new ObjectId();
    const exId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Single Asset Course',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-SINGLE',
          title: 'Single Module',
          order: 1,
          classes: [
            {
              _id: clsS3Id,
              title: 'Beam Design: Case/1',
              order: 1,
              videoSource: 's3',
              videoUrl: 'classes/videos/beam.mp4',
              exercises: [
                { _id: exId, title: 'CON', file: 'exercises/calc.xlsx', type: 'excel' },
              ],
            },
          ],
        },
      ],
    });

    // Simulate unknown byte size on S3 HeadObject (ContentLength omitted)
    const preflight = await downloadHelper.buildDownloadPreflight(
      { scope: 'class', courseId: String(courseId), chapterCode: 'CH-SINGLE', classId: String(clsS3Id) },
      {
        headFn: async (key) => ({ exists: true, key, sizeBytes: null, contentType: 'application/octet-stream' }),
      }
    );
    assert.strictEqual(preflight.summary.availableFiles, 2);
    assert.strictEqual(preflight.summary.hasUnknownSizes, true);
    assert.strictEqual(preflight.summary.unknownSizeFilesCount, 2);
    assert.ok(preflight.summary.estimatedHuman.includes('Unknown'));

    // Single video signed download
    const vRes = await downloadHelper.issueClassAssetDownload(
      {
        courseId: String(courseId),
        chapterCode: 'CH-SINGLE',
        classId: String(clsS3Id),
        assetType: 'video',
        actor,
      },
      {
        headFn: async (key) => ({ exists: true, key, sizeBytes: 123456, contentType: 'video/mp4' }),
        signS3DownloadFn: async (key, { filename, contentType }) => ({
          url: `https://signed.example.com/${key}?X-Amz-Signature=SECRET123&name=${encodeURIComponent(filename)}`,
          expiresIn: 120,
          key,
        }),
      }
    );
    assert.strictEqual(vRes.filename, 'Beam Design Case 1.mp4');
    assert.strictEqual(vRes.sizeBytes, 123456);
    assert.ok(vRes.downloadUrl.includes('X-Amz-Signature'));

    // Exercise with Windows reserved name 'CON' gets safely prefixed '_CON.xlsx'
    const eRes = await downloadHelper.issueClassAssetDownload(
      {
        courseId: String(courseId),
        chapterCode: 'CH-SINGLE',
        classId: String(clsS3Id),
        assetType: 'exercise',
        exerciseId: String(exId),
        actor,
      },
      {
        headFn: async (key) => ({ exists: true, key, sizeBytes: 4200, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        signS3DownloadFn: async (key, { filename }) => ({
          url: `https://signed.example.com/${key}?X-Amz-Signature=SECRET456`,
          expiresIn: 120,
          key,
        }),
      }
    );
    assert.strictEqual(eRes.filename, '_CON.xlsx');

    // Audit log must NEVER store signed URLs!
    const logs = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({ action: 'download.class.asset' }).toArray();
    assert.strictEqual(logs.length, 2);
    assert.ok(!JSON.stringify(logs).includes('X-Amz-Signature'));
  });

  test('Per-admin concurrency limit & duplicate job submission races behave atomically', async () => {
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };

    const chapters = ['CH-1', 'CH-2', 'CH-3', 'CH-4', 'CH-5'].map((code, idx) => ({
      uniqueCode: code,
      title: `Chapter ${idx + 1}`,
      order: idx + 1,
      classes: [
        { _id: new ObjectId(), title: `Cls ${idx + 1}`, order: 1, videoSource: 's3', videoUrl: `classes/videos/c${idx}.mp4`, exercises: [] },
      ],
    }));

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Race Course',
      type: 'online',
      chapters,
    });

    const headFn = async (key) => ({ exists: true, key, sizeBytes: 1000, contentType: 'video/mp4' });

    // Race 1: Same request submitted twice concurrently -> 1 created + 1 deduplicated
    const [dup1, dup2] = await Promise.all([
      downloadHelper.createDownloadJob({ scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-1', actor }, { headFn }),
      downloadHelper.createDownloadJob({ scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-1', actor }, { headFn }),
    ]);
    assert.strictEqual(dup1.job._id, dup2.job._id);
    assert.ok(dup1.deduplicated || dup2.deduplicated);

    // Race 2: Create 4 more distinct chapter jobs concurrently (quota limit = 2 total active, 1 slot already used by CH-1!)
    const attempts = await Promise.allSettled(
      ['CH-2', 'CH-3', 'CH-4', 'CH-5'].map((ch) =>
        downloadHelper.createDownloadJob({ scope: 'chapter', courseId: String(courseId), chapterCode: ch, actor }, { headFn })
      )
    );
    const succeeded = attempts.filter((r) => r.status === 'fulfilled');
    const rejected = attempts.filter((r) => r.status === 'rejected');
    assert.strictEqual(succeeded.length, 1);
    assert.strictEqual(rejected.length, 3);
    assert.ok(rejected.every((r) => r.reason?.statusCode === 429));
  });

  test('Worker atomic global slot claim, ZIP64 archive extraction via OS unzip, SHA-256 integrity, and mixed DRM PARTIAL manifest', async () => {
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const clsS3Id = new ObjectId();
    const clsDupId = new ObjectId();
    const clsVdoId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };

    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: suId,
      Name: 'SU',
      Email: 'su@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });

    const videoPayload = Buffer.from('FAKE_MP4_HEADER_AND_FRAMES_0123456789'.repeat(200));
    const dupVideoPayload = Buffer.from('DUPLICATE_NAME_VIDEO_BYTES_ABCDEFG'.repeat(100));
    const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

    const mockS3Store = new Map([
      ['classes/videos/l1.mp4', videoPayload],
      ['classes/videos/l2.mp4', dupVideoPayload],
      ['exercises/e1.pdf', pdfPayload],
    ]);

    const uploadedArchives = new Map();

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Revit: Structures/2026',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-ZIP',
          title: '../Escape\\Chapter',
          order: 1,
          classes: [
            {
              _id: clsS3Id,
              title: 'Intro',
              order: 1,
              videoSource: 's3',
              videoUrl: 'classes/videos/l1.mp4',
              exercises: [{ _id: new ObjectId(), title: 'Plan Sheet', file: 'exercises/e1.pdf', type: 'pdf' }],
            },
            {
              _id: clsDupId,
              title: 'Intro',
              order: 1, // Deliberately identical order + title to verify deduplication!
              videoSource: 's3',
              videoUrl: 'classes/videos/l2.mp4',
              exercises: [],
            },
            {
              _id: clsVdoId,
              title: 'DRM Protected Recording',
              order: 3,
              videoSource: 'vdocipher',
              videoId: 'vdo-locked-99',
              exercises: [],
            },
          ],
        },
      ],
    });

    const headFn = async (key) => {
      const buf = mockS3Store.get(key);
      return buf ? { exists: true, key, sizeBytes: buf.length, contentType: 'application/octet-stream' } : { exists: false, key, reason: 'S3_OBJECT_MISSING' };
    };
    const getStreamFn = async (key) => {
      const buf = mockS3Store.get(key);
      if (!buf) return null;
      return { stream: Readable.from(buf), contentLength: buf.length, contentType: 'application/octet-stream' };
    };
    const createMultipartFn = (key) => {
      const passThrough = new PassThrough();
      const chunks = [];
      passThrough.on('data', (c) => chunks.push(c));
      const donePromise = new Promise((resolve) => {
        passThrough.on('end', () => {
          const finalBuf = Buffer.concat(chunks);
          uploadedArchives.set(key, finalBuf);
          resolve({ key, bucket: 'zeitnah-test-bucket', etag: '"mock-etag"' });
        });
      });
      return {
        passThrough,
        donePromise,
        abort: async () => { passThrough.destroy(); },
        key,
      };
    };

    const created = await downloadHelper.createDownloadJob(
      { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-ZIP', actor },
      {
        headFn,
        vdoHelper: { inspectDownloadEligibility: async () => ({ eligible: false, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' }) },
      }
    );

    // Concurrent worker poll race: 3 workers race -> 1 processes, 2 get queue_empty / slot limit cleanly
    const [w1, w2, w3] = await Promise.all([
      workerHelper.pollAndProcessNextJob({
        database: mockDb,
        headFn,
        getStreamFn,
        createMultipartFn,
        deleteArchiveFn: async () => ({ deleted: true }),
        vdoHelper: { inspectDownloadEligibility: async () => ({ eligible: false, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' }) },
      }),
      workerHelper.pollAndProcessNextJob({ database: mockDb }),
      workerHelper.pollAndProcessNextJob({ database: mockDb }),
    ]);

    const processedRuns = [w1, w2, w3].filter((w) => w.processed);
    assert.strictEqual(processedRuns.length, 1);
    assert.strictEqual(processedRuns[0].status, 'PARTIAL');

    const jobAfter = await downloadHelper.getJobForAdmin(created.job._id, actor);
    assert.strictEqual(jobAfter.status, 'PARTIAL');

    const storedJobRaw = await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).findOne({ _id: new ObjectId(created.job._id) });
    const zipBuffer = uploadedArchives.get(storedJobRaw.storage.archiveKey);
    assert.ok(Buffer.isBuffer(zipBuffer) && zipBuffer.length > 0);

    // Independent OS archive verification using `unzip -t` + actual extraction!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-dl-verify-'));
    try {
      const zipPath = path.join(tmpDir, 'test.zip');
      const extractDir = path.join(tmpDir, 'out');
      fs.mkdirSync(extractDir);
      fs.writeFileSync(zipPath, zipBuffer);

      // Verify ZIP structure & Zip Slip safety
      execFileSync('unzip', ['-t', zipPath]);
      execFileSync('unzip', ['-q', zipPath, '-d', extractDir]);

      // Locate manifest.json cleanly inside sanitized directory tree
      const walkFiles = (dir) => {
        let out = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out = out.concat(walkFiles(full));
          else out.push(path.relative(extractDir, full));
        }
        return out;
      };
      const relFiles = walkFiles(extractDir);
      assert.ok(relFiles.every((f) => !f.includes('..')));

      const manifestRel = relFiles.find((f) => f.endsWith('manifest.json'));
      assert.ok(manifestRel, 'manifest.json must exist in archive');
      const manifest = JSON.parse(fs.readFileSync(path.join(extractDir, manifestRel), 'utf8'));

      assert.strictEqual(manifest.status, 'PARTIAL');
      assert.strictEqual(manifest.stats.includedFiles, 3); // 2 videos + 1 exercise
      assert.strictEqual(manifest.stats.unavailableFiles, 1); // DRM recording
      assert.strictEqual(manifest.unavailableFiles[0].reasonCode, 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL');

      // Check extracted file SHA-256 equals manifest record & original buffer!
      const v1Entry = manifest.includedFiles.find((e) => e.archivePath.includes('01 - Intro/video.mp4'));
      assert.ok(v1Entry);
      const extractedV1 = fs.readFileSync(path.join(extractDir, v1Entry.archivePath));
      assert.deepStrictEqual(extractedV1, videoPayload);
      const actualHash = crypto.createHash('sha256').update(extractedV1).digest('hex');
      assert.strictEqual(v1Entry.sha256, actualHash);

      // Check ordered duplicate class names produce distinct folders '01 - Intro/video.mp4' & '02 - Intro/video.mp4'
      const v2Entry = manifest.includedFiles.find((e) => e.archivePath.includes('02 - Intro/video.mp4'));
      assert.ok(v2Entry);
      assert.ok(relFiles.some((f) => f.endsWith('video-unavailable.txt')));
      // Verify direct dedupeEntryName handles identical names cleanly
      const sSet = new Set();
      assert.strictEqual(sourceHelper.dedupeEntryName(sSet, 'Intro', '.mp4'), 'Intro.mp4');
      assert.strictEqual(sourceHelper.dedupeEntryName(sSet, 'Intro', '.mp4'), 'Intro (2).mp4');
      assert.strictEqual(sourceHelper.dedupeEntryName(sSet, 'INTRO', '.mp4'), 'INTRO (3).mp4');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Mint archive download link after completion
    const linkInfo = await downloadHelper.issueArchiveDownloadUrl(
      created.job._id,
      actor,
      null,
      {
        headFn: async () => ({ exists: true, sizeBytes: zipBuffer.length }),
        signS3DownloadFn: async (key) => ({ url: `https://signed.example.com/${key}?X-Amz-Signature=ARCHIVE`, expiresIn: 120 }),
      }
    );
    assert.strictEqual(linkInfo.status, 'PARTIAL');
    assert.strictEqual(linkInfo.sizeBytes, zipBuffer.length);
  });

  test('Mid-entry upstream stream failure aborts archive cleanly (never publishes corrupted PARTIAL), and stale worker fencing prevents overwrite', async () => {
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };

    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: suId,
      Name: 'SU',
      Email: 'su@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Corruption Guard Course',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-FAIL',
          title: 'Mid Failure Chapter',
          order: 1,
          classes: [
            { _id: new ObjectId(), title: 'Broken Stream', order: 1, videoSource: 's3', videoUrl: 'classes/videos/broken.mp4', exercises: [] },
          ],
        },
      ],
    });

    const created = await downloadHelper.createDownloadJob(
      { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-FAIL', actor },
      { headFn: async (key) => ({ exists: true, key, sizeBytes: 50000 }) }
    );

    let abortedUpload = false;
    let deletedAttemptArchive = false;

    const workerRes = await workerHelper.pollAndProcessNextJob({
      database: mockDb,
      headFn: async (key) => ({ exists: true, key, sizeBytes: 50000 }),
      getStreamFn: async () => {
        // Emit 500 bytes then crash mid-entry!
        const s = new Readable({
          read() {
            this.push(Buffer.alloc(500, 0x41));
            this.destroy(new Error('Simulated S3 socket reset mid-entry'));
          },
        });
        return { stream: s, contentLength: 50000 };
      },
      createMultipartFn: (key) => {
        const passThrough = new PassThrough();
        return {
          passThrough,
          donePromise: new Promise(() => {}),
          abort: async () => { abortedUpload = true; passThrough.destroy(); },
          key,
        };
      },
      deleteArchiveFn: async () => {
        deletedAttemptArchive = true;
        return { deleted: true };
      },
    });

    assert.strictEqual(workerRes.status, 'FAILED');
    assert.strictEqual(abortedUpload, true);
    assert.strictEqual(deletedAttemptArchive, true);

    const jobAfter = await downloadHelper.getJobForAdmin(created.job._id, actor);
    assert.strictEqual(jobAfter.status, 'FAILED');

    // Now test stale worker attempt fencing: simulate retry assigning attemptId-new, while stale worker holds attemptId-old
    const retried = await downloadHelper.retryDownloadJob(created.job._id, actor, null, {
      headFn: async (key) => ({ exists: true, key, sizeBytes: 50000 }),
    });
    assert.strictEqual(retried.status, 'QUEUED');

    const freshClaim = await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).findOneAndUpdate(
      { _id: new ObjectId(created.job._id), status: 'QUEUED' },
      { $set: { status: 'PROCESSING', 'worker.attemptId': 'attempt-NEW' }, $inc: { 'worker.attempt': 1 } },
      { returnDocument: 'after' }
    );
    assert.strictEqual(freshClaim.worker.attemptId, 'attempt-NEW');

    // Stale worker tries renewing fence with attempt-OLD -> returns null (fenced!)
    const staleRenew = await workerHelper.renewLeaseFenced(mockDb, {
      jobId: new ObjectId(created.job._id),
      attemptId: 'attempt-OLD',
      slotId: 'worker_slot:0',
      ownerToken: 'old-owner',
    });
    assert.strictEqual(staleRenew, null);
  });

  test('Role revocation during processing & archive cleanup failure/retry behave safely', async () => {
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };

    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: suId,
      Name: 'SU',
      Email: 'su@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Revoke Test',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-REV',
          title: 'Revoke Chapter',
          order: 1,
          classes: [
            { _id: new ObjectId(), title: 'C1', order: 1, videoSource: 's3', videoUrl: 'classes/videos/c1.mp4', exercises: [] },
          ],
        },
      ],
    });

    const created = await downloadHelper.createDownloadJob(
      { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-REV', actor },
      { headFn: async (key) => ({ exists: true, key, sizeBytes: 100 }) }
    );

    // Demote superuser right before worker completes final check
    await mockDb.collection(collection.ADMIN_COLLECTION).updateOne({ _id: suId }, { $set: { role: 'admin' } });

    const res = await workerHelper.pollAndProcessNextJob({
      database: mockDb,
      headFn: async (key) => ({ exists: true, key, sizeBytes: 100 }),
      getStreamFn: async () => ({ stream: Readable.from(Buffer.alloc(100, 1)), contentLength: 100 }),
      createMultipartFn: (key) => {
        const pt = new PassThrough();
        pt.resume();
        return { passThrough: pt, donePromise: Promise.resolve({ key }), abort: async () => { pt.destroy(); }, key };
      },
      deleteArchiveFn: async () => ({ deleted: true }),
    });
    assert.strictEqual(res.status, 'FAILED');
    assert.strictEqual(res.reason, 'REQUESTER_PRIVILEGE_REVOKED');

    // Cleanup failure MUST NOT mark job EXPIRED until S3 delete succeeds
    const expId = new ObjectId();
    await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).insertOne({
      _id: expId,
      jobCode: 'DL-EXP-1',
      status: 'COMPLETED',
      courseName: 'Revoke Test',
      chapterTitle: 'Revoke Chapter',
      requestedBy: { adminId: suId, role: 'superuser' },
      storage: { archiveKey: 'downloads/temp-archives/exp/a.zip' },
      expiresAt: new Date(Date.now() - 60000),
      cleanupAttempts: 0,
    });

    const failClean = await workerHelper.runDownloadMaintenanceCycle({
      database: mockDb,
      deleteArchiveFn: async () => ({ deleted: false, reason: 'S3_503_SLOW_DOWN' }),
    });
    assert.strictEqual(failClean.cleanupFailures, 1);
    assert.strictEqual(failClean.expiredCleanedJobs, 0);
    let doc = await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).findOne({ _id: expId });
    assert.strictEqual(doc.status, 'COMPLETED');
    assert.strictEqual(doc.cleanupAttempts, 1);

    // Retry cleanup succeeds -> now marks EXPIRED
    const okClean = await workerHelper.runDownloadMaintenanceCycle({
      database: mockDb,
      deleteArchiveFn: async () => ({ deleted: true }),
    });
    assert.strictEqual(okClean.expiredCleanedJobs, 1);
    doc = await mockDb.collection(collection.DOWNLOAD_JOBS_COLLECTION).findOne({ _id: expId });
    assert.strictEqual(doc.status, 'EXPIRED');
    assert.ok(doc.cleanedAt);
  });

  test('Handlebars Admin UI templates hide/show download controls cleanly & compile inline JS scripts', async () => {
    const appInstance = express();
    const hbsEngine = exphbs.create({
      extname: 'hbs',
      defaultLayout: 'layout',
      layoutsDir: path.join(__dirname, '../views/Layout'),
      partialsDir: path.join(__dirname, '../views/partials'),
      helpers: {
        eq: (a, b) => String(a) === String(b),
        gt: (a, b) => a > b,
        lt: (a, b) => a < b,
        or: (...args) => args.slice(0, -1).some(Boolean),
        and: (...args) => args.slice(0, -1).every(Boolean),
        not: (v) => !v,
        inc: (v) => Number(v || 0) + 1,
        add: (a, b) => Number(a || 0) + Number(b || 0),
        dec: (v) => Math.max(1, Number(v || 1) - 1),
        ifEquals: function (a, b, opts) { return String(a) === String(b) ? opts.fn(this) : opts.inverse(this); },
        formatDate: (d) => (d ? new Date(d).toISOString().slice(0, 10) : ''),
        formatDateTime: (d) => (d ? new Date(d).toISOString() : ''),
        formatDuration: (s) => `${Number(s) || 0}s`,
        formatMoney: (v) => String(v ?? '0'),
        encodeURIComponent: (v) => encodeURIComponent(String(v || '')),
        safeJson: (v) => JSON.stringify(v === undefined ? null : v).replace(/<\//g, '<\\/'),
      },
    });
    appInstance.engine('hbs', hbsEngine.engine);
    appInstance.set('view engine', 'hbs');
    appInstance.set('views', path.join(__dirname, '../views'));

    const sampleJobs = [
      {
        _id: '66f100000000000000000001',
        jobCode: 'DL-20261226-AAA111',
        scope: 'chapter',
        courseName: 'BIM Masterclass',
        chapterTitle: 'Module 01',
        attempt: 1,
        status: 'PARTIAL',
        stats: { progressPercent: 100, processedFileCount: 5, availableFileCount: 5, unavailableFileCount: 1 },
        estimatedHuman: '1.20 GB',
        archiveSizeHuman: '1.18 GB',
        expiresAt: new Date(Date.now() + 3600000),
        isDownloadReady: true,
        unavailableItemsPreview: [{ classTitle: 'Lesson 2', assetType: 'video', reasonCode: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL', message: 'DRM locked' }],
      },
    ];

    const renderView = (view, ctx) =>
      new Promise((resolve, reject) => {
        hbsEngine.renderView(path.join(__dirname, '../views', `${view}.hbs`), ctx, (err, html) => {
          if (err) reject(err);
          else resolve(html);
        });
      });

    const viewsToRender = [
      {
        name: 'admin/download-jobs',
        ctx: {
          currentPage: 'downloads',
          jobs: sampleJobs,
          summary: { activeCount: 0, readyCount: 0, partialCount: 1, failedCount: 0 },
          pagination: { page: 1, totalPages: 1, total: 1 },
          filters: { status: 'all' },
          limits: { archiveTtlHours: 24 },
        },
        expectTrue: ['znDownloadConfigModal', 'DL-20261226-AAA111', '/admin/downloads'],
      },
      {
        name: 'admin/course-chapters',
        ctx: {
          courseName: 'Course X',
          courseId: '66f100000000000000000099',
          chapters: [{ courseId: '66f100000000000000000099', uniqueCode: 'CH1', title: 'Ch1', package: 'Course X', description: 'Desc', classes: [] }],
        },
        expectTrue: ['Download Chapter', 'znDownloadConfigModal'],
        expectFalse: ['Download Chapter', 'znDownloadConfigModal'],
      },
      {
        name: 'admin/chapters',
        ctx: {
          chapters: [{ courseId: '66f100000000000000000099', uniqueCode: 'CH1', title: 'Ch1', package: 'Course X', description: 'Desc', classes: [] }],
        },
        expectTrue: ['Download Chapter'],
        expectFalse: ['Download Chapter'],
      },
      {
        name: 'admin/view-classes',
        ctx: {
          courseId: '66f100000000000000000099',
          courseName: 'Course X',
          courseType: 'online',
          chapter: {
            uniqueCode: 'CH1',
            title: 'Ch1',
            classes: [{ _id: '66f100000000000000000077', title: 'C1', order: 1, duration: 60, videoSource: 's3', exercises: [] }],
          },
        },
        expectTrue: ['Download Chapter', 'Download Class'],
        expectFalse: ['Download Chapter', 'Download Class'],
      },
      {
        name: 'admin/all-classes',
        ctx: {
          classes: [{ _id: '66f100000000000000000077', courseId: '66f100000000000000000099', courseName: 'Course X', chapterTitle: 'Ch1', chapterCode: 'CH1', title: 'C1', order: 1, duration: 60, videoSource: 's3', exercisesCount: 0 }],
        },
        expectTrue: ['Download Class'],
        expectFalse: ['Download Class'],
      },
      {
        name: 'admin/watch-class',
        ctx: {
          course: { _id: '66f100000000000000000099', name: 'Course X' },
          chapter: { title: 'Ch1' },
          chapterCode: 'CH1',
          classData: { _id: '66f100000000000000000077', title: 'C1', duration: 60, videoSource: 's3', videoUrl: 'classes/videos/a.mp4', order: 1, createdAt: new Date(), exercises: [] },
        },
        expectTrue: ['Download Class Assets'],
        expectFalse: ['Download Class Assets'],
      },
    ];

    for (const v of viewsToRender) {
      const htmlTrue = await renderView(v.name, {
        layout: path.join(__dirname, '../views/Layout/layout.hbs'),
        admins: true,
        isSuperuser: true,
        enableSuperadminDownloads: true,
        canAccessDownloads: true,
        csrfToken: 'csrf-test',
        ...v.ctx,
      });
      for (const needle of v.expectTrue || []) {
        assert.ok(htmlTrue.includes(needle), `${v.name} missing "${needle}" when enabled`);
      }

      const scriptMatches = [...htmlTrue.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
      for (const m of scriptMatches) {
        const attrs = m[1] || '';
        if (/\bsrc=/i.test(attrs)) continue;
        const body = m[2].trim();
        if (!body) continue;
        if (/type\s*=\s*["']application\/json["']/i.test(attrs)) {
          JSON.parse(body);
        } else {
          new vm.Script(body);
        }
      }

      if (v.expectFalse) {
        const htmlFalse = await renderView(v.name, {
          layout: path.join(__dirname, '../views/Layout/layout.hbs'),
          admins: true,
          isSuperuser: false,
          enableSuperadminDownloads: false,
          canAccessDownloads: false,
          csrfToken: 'csrf-test',
          ...v.ctx,
        });
        for (const needle of v.expectFalse) {
          assert.ok(!htmlFalse.includes(needle), `${v.name} leaked "${needle}" when disabled/non-superuser`);
        }
      }
    }
  });

  test('Unlimited archive sizes accepted without arbitrary caps; bounded-RAM S3 multipart scaling & unknown-size escalation', async () => {
    const s3Storage = require('../config/s3-storage');
    // 1. Small known archive -> 16 MiB parts, queueSize=2 (<=48 MiB active SDK buffers)
    const smallCfg = s3Storage.calculateDynamicMultipartConfig({ expectedBytes: 2 * 1024 ** 3 });
    assert.strictEqual(smallCfg.partSize, 16 * 1024 * 1024);
    assert.strictEqual(smallCfg.queueSize, 2);

    // 2. Unknown size -> 32 MiB baseline parts, queueSize=1 (<=64 MiB active SDK buffers, ~312.5 GiB part headroom)
    const unknownCfg = s3Storage.calculateDynamicMultipartConfig({ expectedBytes: 0, hasUnknownSizes: true });
    assert.strictEqual(unknownCfg.partSize, 32 * 1024 * 1024);
    assert.strictEqual(unknownCfg.queueSize, 1);

    // 3. Large 150 GiB estimate -> scaled partSize (>16 MiB) with queueSize=1
    const large150GiBCfg = s3Storage.calculateDynamicMultipartConfig({ expectedBytes: 150 * 1024 ** 3 });
    assert.ok(large150GiBCfg.partSize > 16 * 1024 * 1024);
    assert.strictEqual(large150GiBCfg.queueSize, 1);

    // 4. Multi-TiB estimate -> capped at safeMaxPartBytes (64 MiB default) & queueSize=1 so EC2 RAM cannot OOM
    const twoTiBCfg = s3Storage.calculateDynamicMultipartConfig({ expectedBytes: 2 * 1024 ** 4 });
    assert.strictEqual(twoTiBCfg.partSize, twoTiBCfg.safeMaxPartBytes);
    assert.strictEqual(twoTiBCfg.queueSize, 1);

    // Job creation MUST NOT reject a 150 GiB estimated download
    const suId = new ObjectId();
    const courseId = new ObjectId();
    const actor = { _id: suId, Name: 'SU', Email: 'su@zeitnah.test', role: 'superuser' };
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({ _id: suId, role: 'superuser', status: 'active' });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Massive Multi-Hundred-GB Course',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-UNLIM',
          title: 'Unlimited',
          order: 1,
          classes: [
            { _id: new ObjectId(), title: 'Huge Asset', order: 1, videoSource: 's3', videoUrl: 'classes/videos/huge.mp4', exercises: [] },
          ],
        },
      ],
    });

    const preflight = await downloadHelper.buildDownloadPreflight(
      { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-UNLIM' },
      { headFn: async (key) => ({ exists: true, key, sizeBytes: 150 * 1024 ** 3 }) }
    );
    assert.strictEqual(preflight.summary.knownEstimatedBytes, 150 * 1024 ** 3);
    assert.strictEqual(preflight.summary.exceedsMaxSize, undefined);

    const created = await downloadHelper.createDownloadJob(
      { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-UNLIM', actor },
      { headFn: async (key) => ({ exists: true, key, sizeBytes: 150 * 1024 ** 3 }) }
    );
    assert.strictEqual(created.job.status, 'QUEUED');

    // Verify dynamic expectedBytes passed to createMultipartFn AND storage upload rejection aborts/cleans cleanly
    let observedExpectedBytes = 0;
    let aborted = false;
    let deleted = false;
    const res = await workerHelper.pollAndProcessNextJob({
      database: mockDb,
      headFn: async (key) => ({ exists: true, key, sizeBytes: 3 * 1024 * 1024 }),
      getStreamFn: async () => ({ stream: Readable.from(Buffer.alloc(3 * 1024 * 1024, 0x42)), contentLength: 3 * 1024 * 1024 }),
      createMultipartFn: (key, ct, opts) => {
        observedExpectedBytes = opts?.expectedBytes || 0;
        const pt = new PassThrough();
        pt.resume();
        const donePromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('EntityTooLarge: Storage backend rejected upload')), 25);
        });
        return { passThrough: pt, donePromise, abort: async () => { aborted = true; pt.destroy(); }, key };
      },
      deleteArchiveFn: async () => { deleted = true; return { deleted: true }; },
    });
    assert.strictEqual(observedExpectedBytes, 150 * 1024 ** 3);
    assert.strictEqual(res.status, 'FAILED');
    assert.ok(String(res.reason).includes('STORAGE_UPLOAD_FAILED'));
    assert.strictEqual(aborted, true);
    assert.strictEqual(deleted, true);
  });

  test('Phase 2.2 hardening: strict VdoCipher origin allowlist, full IPv4/IPv6 CIDR SSRF & DNS-pinned lookup', async () => {
    const vdoHelper = require('../Helpers/vdocipher-helper');
    // Broad arbitrary CloudFront, arbitrary S3, and vdocipher-* spoofed S3 buckets must be rejected
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://evil-attacker.cloudfront.net/file.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://random-bucket.s3.amazonaws.com/file.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://vdocipher-attacker.s3.ap-south-1.amazonaws.com/v.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('http://cdn.vdocipher.com/file.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://user:pass@cdn.vdocipher.com/file.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://cdn.vdocipher.com/exports/video.mp4'), true);

    // Operator allowlist requires exact hostnames (wildcards rejected)
    process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS = 'd1z78r8i505acl.cloudfront.net,*.wildcard-disallowed.net';
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://d1z78r8i505acl.cloudfront.net/v.mp4'), true);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://sub.wildcard-disallowed.net/v.mp4'), false);
    assert.strictEqual(vdoHelper.isTrustedVdoDownloadUrl('https://evil.cloudfront.net/v.mp4'), false);
    delete process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS;

    // Comprehensive IPv4 & IPv6 special-use CIDR checks (CGNAT, IPv4-mapped IPv6 hex, NAT64, benchmark, TEST-NET, multicast)
    for (const badIp of [
      '0.0.0.1', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
      '172.16.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1',
      '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1',
      '::', '::1', '::ffff:7f00:0001', '64:ff9b::10.0.0.1', 'fc00::1', 'fd12::1',
      'fe80::1', '2001:db8::1', '2002:7f00:1::1', 'ff02::1',
    ]) {
      assert.strictEqual(vdoHelper.isPrivateOrDisallowedIp(badIp), true, `Expected ${badIp} to be blocked`);
    }
    assert.strictEqual(vdoHelper.isPrivateOrDisallowedIp('52.95.110.1'), false);
    assert.strictEqual(vdoHelper.isPrivateOrDisallowedIp('2606:4700:4700::1111'), false);

    // Pinned SSRF Agent rejects connect-time DNS rebinding & pins validated public IP directly
    const blockingAgent = vdoHelper.createPinnedSsrfAgent({
      dnsLookupFn: async () => [{ address: '::ffff:7f00:0001', family: 6 }],
    });
    await new Promise((resolve) => {
      blockingAgent.options.lookup('cdn.vdocipher.com', {}, (err) => {
        assert.ok(err && err.message.includes('Disallowed IP'));
        resolve();
      });
    });

    const publicAgent = vdoHelper.createPinnedSsrfAgent({
      dnsLookupFn: async () => [{ address: '52.95.110.1', family: 4 }],
    });
    await new Promise((resolve, reject) => {
      publicAgent.options.lookup('cdn.vdocipher.com', {}, (err, addr, fam) => {
        if (err) return reject(err);
        assert.strictEqual(addr, '52.95.110.1');
        assert.strictEqual(fam, 4);
        resolve();
      });
    });

    // Public vs metadata DNS validation
    assert.strictEqual(
      await vdoHelper.validateTrustedVdoDownloadUrl('https://cdn.vdocipher.com/exports/v.mp4', {
        dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      false
    );
    assert.strictEqual(
      await vdoHelper.validateTrustedVdoDownloadUrl('https://cdn.vdocipher.com/exports/v.mp4', {
        dnsLookupFn: async () => [{ address: '52.95.110.1', family: 4 }],
      }),
      true
    );
  });

  test('Phase 2.2 hardening: S3 temp cleanup enforces prefix guard, exact key match, & paginated versioned delete', async () => {
    const prevBucket = process.env.AWS_S3_BUCKET_NAME;
    process.env.AWS_S3_BUCKET_NAME = 'test-bucket';
    delete require.cache[require.resolve('../config/s3-storage')];
    const s3Fresh = require('../config/s3-storage');

    // Must refuse non-temp source asset keys (classes/videos/*, course-images/*) unconditionally
    const sourceAssetRefused = await s3Fresh.deleteTemporaryArchive('classes/videos/source-lecture.mp4');
    assert.strictEqual(sourceAssetRefused.deleted, false);
    assert.strictEqual(sourceAssetRefused.reason, 'REFUSED_NON_TEMP_ARCHIVE_KEY');

    const sentCmds = [];
    let listCall = 0;
    const fakeClient = {
      send: async (cmd) => {
        const name = cmd.constructor.name;
        sentCmds.push({ name, input: cmd.input });
        if (name === 'ListObjectVersionsCommand') {
          listCall += 1;
          if (listCall === 1) {
            return {
              IsTruncated: true,
              NextKeyMarker: 'm1',
              NextVersionIdMarker: 'v1',
              Versions: [
                { Key: 'downloads/temp-archives/j1/a1/arch.zip', VersionId: 'v2' },
                { Key: 'downloads/temp-archives/j1/a1/arch.zip.other', VersionId: 'sibling-must-not-delete' },
              ],
            };
          }
          return {
            IsTruncated: false,
            Versions: [
              { Key: 'downloads/temp-archives/j1/a1/arch.zip', VersionId: 'v1' },
            ],
            DeleteMarkers: [
              { Key: 'downloads/temp-archives/j1/a1/arch.zip', VersionId: 'dm1' },
            ],
          };
        }
        return {};
      },
    };

    const res = await s3Fresh.deleteTemporaryArchive('downloads/temp-archives/j1/a1/arch.zip', {
      versionId: 'v2',
      deleteAllVersions: true,
      clientOverride: fakeClient,
    });
    assert.strictEqual(res.deleted, true);
    assert.strictEqual(res.deletedVersions, 3); // primary v2 + paginated v1 + dm1 (never deleted sibling .other)
    assert.ok(!sentCmds.some((c) => c.input?.VersionId === 'sibling-must-not-delete'));

    if (prevBucket === undefined) delete process.env.AWS_S3_BUCKET_NAME;
    else process.env.AWS_S3_BUCKET_NAME = prevBucket;
  });

  test('Phase 2.1 hardening: orphan admin_quota reconciliation & concurrent backfill guard', async () => {
    const suId = new ObjectId();
    const orphanJobId = new ObjectId();
    const oldTs = new Date(Date.now() - 120 * 1000);
    await mockDb.collection(collection.DOWNLOAD_CONTROL_COLLECTION).insertOne({
      _id: `admin_quota:${suId}`,
      type: 'admin_quota',
      adminId: String(suId),
      activeCount: 2,
      activeJobIds: [String(orphanJobId)],
      updatedAt: oldTs,
    });

    const summary = await workerHelper.runDownloadMaintenanceCycle({
      database: mockDb,
      deleteArchiveFn: async () => ({ deleted: true }),
    });
    assert.strictEqual(summary.reconciledAdminQuotas, 1);
    const updatedQuota = await mockDb.collection(collection.DOWNLOAD_CONTROL_COLLECTION).findOne({ _id: `admin_quota:${suId}` });
    assert.strictEqual(updatedQuota.activeCount, 0);
    assert.strictEqual(updatedQuota.activeJobIds.length, 0);

    // Concurrent class replacement guard in backfill script
    const courseId = new ObjectId();
    const clsId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Backfill Concurrency Test',
      type: 'online',
      chapters: [
        {
          uniqueCode: 'CH-BFC',
          classes: [
            { _id: clsId, title: 'HLS Class', videoSource: 's3', videoUrl: 'hls/classes/videos/sample/playlist.m3u8' },
          ],
        },
      ],
    });
    const { runBackfill } = require('../scripts/backfill-hls-originals');
    const bfSummary = await runBackfill({
      database: mockDb,
      apply: true,
      headFn: async (k) => {
        if (k === 'classes/videos/sample.mp4') {
          // Simulate concurrent admin replacement right during HEAD probe!
          await mockDb.collection(collection.COURSE_COLLECTION).updateOne(
            { _id: courseId },
            { $set: { 'chapters.0.classes.0.videoUrl': 'classes/videos/new-replacement.mp4' } }
          );
          return { exists: true, key: k, sizeBytes: 5000 };
        }
        return { exists: false };
      },
    });
    assert.strictEqual(bfSummary.conflictSkipped, 1);
    assert.strictEqual(bfSummary.updatedClasses, 0);
  });

  test('VdoCipher export hotfix: HTTP 200 JSON redirect, 302 Location, exact host allowlist, preflight guard, sanitized logs & failure reasons', async () => {
    const vdoHelper = require('../Helpers/vdocipher-helper');
    const logger = require('../Helpers/logger');
    const prevHosts = process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS;
    const prevSecret = process.env.VDOCIPHER_API_SECRET;
    const origWarn = logger.warn;
    const loggedWarnings = [];
    logger.warn = (msg) => loggedWarnings.push(String(msg || ''));

    try {
      process.env.VDOCIPHER_API_SECRET = 'super-secret-vdo-api-key-never-log';
      process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS = 'vdo-ap-southeast.s3.ap-southeast-1.amazonaws.com';

      const dnsPublic = async () => [{ address: '52.219.124.10', family: 4 }];
      const signedQueryToken = 'X-Amz-Signature=SECRET_SIG_TOKEN_SHOULD_NEVER_LOG';

      // 1. Official HTTP 200 JSON `{ redirect }` with missing `mime_type` but `format: "mov"` + `maxRedirects: 0`
      let seenMaxRedirects = null;
      const mockHttp200 = {
        get: async (url, cfg) => {
          if (url.endsWith('/files')) {
            return {
              status: 200,
              data: [{ id: 45201569, name: 'Lesson1.mov', format: 'mov', size: 26101666, encryption_type: 'original', isDownloadable: true }],
            };
          }
          seenMaxRedirects = cfg.maxRedirects;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: { redirect: `https://vdo-ap-southeast.s3.ap-southeast-1.amazonaws.com/orig.mov?${signedQueryToken}` },
          };
        },
      };

      const elig200 = await vdoHelper.inspectDownloadEligibility('6e22c3fe1c1d4176b4a709a954d5cea6', {
        verifyExportLink: true,
        dnsLookupFn: dnsPublic,
        httpClient: mockHttp200,
      });
      assert.strictEqual(elig200.eligible, true);
      assert.strictEqual(elig200.ext, '.mov');
      assert.strictEqual(elig200.sizeBytes, 26101666);
      assert.strictEqual(elig200.diagnostics.statusCode, 200);
      assert.strictEqual(elig200.diagnostics.redirectHostname, 'vdo-ap-southeast.s3.ap-southeast-1.amazonaws.com');
      assert.strictEqual(seenMaxRedirects, 0);

      // 2. HTTP 302 Location header support
      const mockHttp302 = {
        get: async (url, cfg) => {
          if (url.endsWith('/files')) {
            return { status: 200, data: [{ id: 'f302', format: 'mp4', size: 12345, encryption_type: 'original', isDownloadable: true }] };
          }
          assert.strictEqual(cfg.maxRedirects, 0);
          return {
            status: 302,
            headers: { location: `https://vdo-ap-southeast.s3.ap-southeast-1.amazonaws.com/orig.mp4?${signedQueryToken}` },
            data: '',
          };
        },
      };
      const link302 = await vdoHelper.getOfficialOriginalDownloadLink('vid302', null, {
        returnDetailed: true,
        dnsLookupFn: dnsPublic,
        httpClient: mockHttp302,
      });
      assert.strictEqual(link302.ok, true);
      assert.strictEqual(link302.diagnostics.statusCode, 302);
      assert.strictEqual(link302.diagnostics.redirectHostname, 'vdo-ap-southeast.s3.ap-southeast-1.amazonaws.com');

      // 3. Original export disabled
      const resDisabled = await vdoHelper.inspectDownloadEligibility('vidDisabled', {
        verifyExportLink: true,
        httpClient: {
          get: async () => ({ status: 200, data: [{ id: 1, encryption_type: 'original', isDownloadable: false }] }),
        },
      });
      assert.strictEqual(resDisabled.eligible, false);
      assert.strictEqual(resDisabled.reason, 'ORIGINAL_EXPORT_DISABLED');

      // 4. Original file missing (only encoded DRM renditions present)
      const resMissing = await vdoHelper.inspectDownloadEligibility('vidMissing', {
        verifyExportLink: true,
        httpClient: {
          get: async () => ({ status: 200, data: [{ id: 2, encryption_type: 'cenc', isDownloadable: false }] }),
        },
      });
      assert.strictEqual(resMissing.eligible, false);
      assert.strictEqual(resMissing.reason, 'ORIGINAL_FILE_MISSING');

      // 5. Untrusted redirect + sanitized warning check (never logs signed query or API secret!)
      const resUntrusted = await vdoHelper.inspectDownloadEligibility('vidUntrusted', {
        verifyExportLink: true,
        dnsLookupFn: dnsPublic,
        httpClient: {
          get: async (url) => {
            if (url.endsWith('/files')) {
              return { status: 200, data: [{ id: 3, format: 'mp4', encryption_type: 'original', isDownloadable: true }] };
            }
            return {
              status: 200,
              data: { redirect: `https://unlisted-bucket.s3.ap-south-1.amazonaws.com/video.mp4?${signedQueryToken}` },
            };
          },
        },
      });
      assert.strictEqual(resUntrusted.eligible, false);
      assert.strictEqual(resUntrusted.reason, 'UNTRUSTED_REDIRECT');
      assert.strictEqual(resUntrusted.diagnostics.redirectHostname, 'unlisted-bucket.s3.ap-south-1.amazonaws.com');

      // 6. Missing redirect
      const resNoRedir = await vdoHelper.inspectDownloadEligibility('vidEmptyRedirect', {
        verifyExportLink: true,
        httpClient: {
          get: async (url) => {
            if (url.endsWith('/files')) {
              return { status: 200, data: [{ id: 4, format: 'mp4', encryption_type: 'original', isDownloadable: true }] };
            }
            return { status: 200, data: {} };
          },
        },
      });
      assert.strictEqual(resNoRedir.eligible, false);
      assert.strictEqual(resNoRedir.reason, 'MISSING_REDIRECT');

      // 7. Expired authorization (HTTP 403/410) & Provider API error (HTTP 400)
      const resExpired = await vdoHelper.getOfficialOriginalDownloadLink('vidExpired', '4', {
        returnDetailed: true,
        httpClient: {
          get: async () => {
            const err = new Error('Forbidden');
            err.response = { status: 410, data: { message: 'Download link expired' } };
            throw err;
          },
        },
      });
      assert.strictEqual(resExpired.ok, false);
      assert.strictEqual(resExpired.reason, 'EXPIRED_DOWNLOAD_AUTHORIZATION');

      const resApiErr = await vdoHelper.getOfficialOriginalDownloadLink('vidBad', '5', {
        returnDetailed: true,
        httpClient: {
          get: async () => {
            const err = new Error('Bad Request');
            err.response = { status: 400, data: { message: 'Bad parameters' } };
            throw err;
          },
        },
      });
      assert.strictEqual(resApiErr.ok, false);
      assert.strictEqual(resApiErr.reason, 'PROVIDER_API_ERROR');

      // Ensure ZERO signed query parameters or API secrets leaked into logged warnings
      assert.ok(loggedWarnings.length >= 4);
      for (const line of loggedWarnings) {
        assert.ok(!line.includes(signedQueryToken), `Signed query leaked into log: ${line}`);
        assert.ok(!line.includes('super-secret-vdo-api-key-never-log'), 'API secret leaked into log');
      }

      // 8. Preflight does NOT present untrusted export redirect as downloadable, AND worker persists failedItemsPreview on NO_FILES_INCLUDED
      const suId = new ObjectId();
      await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
        _id: suId,
        name: 'Vdo Superuser',
        email: 'vdosu@example.com',
        role: 'superuser',
        status: 'active',
      });
      const courseId = new ObjectId();
      const classId = new ObjectId();
      await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
        _id: courseId,
        name: 'Vdo Course',
        type: 'recording',
        chapters: [
          {
            uniqueCode: 'CH-VDO-FAIL',
            title: 'Module 16',
            classes: [
              { _id: classId, title: 'Chapter 1', order: 1, videoSource: 'vdocipher', videoId: '6e22c3fe1c1d4176b4a709a954d5cea6' },
            ],
          },
        ],
      });

      const untrustedVdoMock = {
        inspectDownloadEligibility: async (_vid, opt = {}) => {
          if (opt.verifyExportLink) {
            return {
              eligible: false,
              reason: 'UNTRUSTED_REDIRECT',
              diagnostics: { statusCode: 200, redirectHostname: 'untrusted.s3.amazonaws.com', reason: 'UNTRUSTED_REDIRECT', eligible: false },
            };
          }
          return { eligible: true, reason: 'AVAILABLE', fileId: '999', sizeBytes: 1000, ext: '.mp4' };
        },
        getVideoDownloadStreamWithDiagnostics: async () => ({
          stream: null,
          reason: 'UNTRUSTED_REDIRECT',
          diagnostics: { statusCode: 200, redirectHostname: 'untrusted.s3.amazonaws.com', reason: 'UNTRUSTED_REDIRECT', eligible: false },
        }),
      };

      const preflight = await downloadHelper.buildDownloadPreflight(
        { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-VDO-FAIL' },
        { database: mockDb, headFn: async () => ({ exists: false }), vdoHelper: untrustedVdoMock }
      );
      assert.strictEqual(preflight.summary.availableFiles, 0);
      assert.strictEqual(preflight.summary.unavailableFiles, 1);
      assert.strictEqual(preflight.unavailableItems[0].reasonCode, 'UNTRUSTED_REDIRECT');

      // Direct createDownloadJob where source passed metadata check (`eligible: true`) but stream open returned UNTRUSTED_REDIRECT
      // -> verify NO_FILES_INCLUDED persists failedItemsPreview + stats.failedFileCount
      const createdFailJob = await downloadHelper.createDownloadJob(
        { scope: 'chapter', courseId: String(courseId), chapterCode: 'CH-VDO-FAIL', actor: { _id: suId, role: 'superuser', name: 'Vdo SU' } },
        {
          database: mockDb,
          headFn: async () => ({ exists: false }),
          vdoHelper: {
            inspectDownloadEligibility: async () => ({ eligible: true, reason: 'AVAILABLE', fileId: '999', sizeBytes: 1000, ext: '.mp4' }),
          },
        }
      );

      const workerFailRes = await workerHelper.pollAndProcessNextJob({
        database: mockDb,
        headFn: async () => ({ exists: false }),
        getStreamFn: async () => null,
        createMultipartFn: () => ({
          passThrough: new PassThrough(),
          donePromise: Promise.resolve({}),
          abort: async () => {},
          key: 'k',
        }),
        deleteArchiveFn: async () => ({ deleted: true }),
        vdoHelper: untrustedVdoMock,
      });
      assert.strictEqual(workerFailRes.status, 'FAILED');
      const storedFailed = await downloadHelper.getJobForAdmin(createdFailJob.job._id, { _id: suId, role: 'superuser' }, { database: mockDb });
      assert.strictEqual(storedFailed.status, 'FAILED');
      assert.strictEqual(storedFailed.failureReason, 'NO_FILES_INCLUDED (UNTRUSTED_REDIRECT)');
      assert.strictEqual(storedFailed.stats.failedFileCount, 1);
      assert.strictEqual(storedFailed.failedItemsPreview.length, 1);
      assert.strictEqual(storedFailed.failedItemsPreview[0].reasonCode, 'UNTRUSTED_REDIRECT');
      assert.strictEqual(storedFailed.failedItemsPreview[0].redirectHostname, 'untrusted.s3.amazonaws.com');
    } finally {
      logger.warn = origWarn;
      if (prevHosts === undefined) delete process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS;
      else process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS = prevHosts;
      if (prevSecret === undefined) delete process.env.VDOCIPHER_API_SECRET;
      else process.env.VDOCIPHER_API_SECRET = prevSecret;
    }
  });
});
