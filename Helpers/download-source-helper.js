'use strict';

const path = require('path');
const {
  extractPathFromUrl,
  headS3Object,
} = require('../config/s3-storage');
const vdocipherHelper = require('./vdocipher-helper');

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.dwg': 'application/acad',
  '.zip': 'application/zip',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const isPlaylistManifestPath = (value) =>
  String(value || '')
    .split('?')[0]
    .trim()
    .toLowerCase()
    .endsWith('.m3u8');

/**
 * Sanitize a single directory or filename segment (without extension) for ZIP and HTTP downloads.
 * Strips directory traversal, control chars, illegal FS chars, trailing dots/spaces, and Windows device names.
 */
const sanitizeZipSegment = (rawName, fallback = 'Untitled', maxLength = 80) => {
  if (!rawName || typeof rawName !== 'string') return fallback;

  let normalized = rawName.normalize('NFKC');
  normalized = normalized
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!normalized || normalized === '.' || normalized === '..') {
    return fallback;
  }

  // Guard Windows reserved names even with dot suffixes
  const upperBase = normalized.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(upperBase)) {
    normalized = `_${normalized}`;
  }

  if (normalized.length > maxLength) {
    normalized = normalized.slice(0, maxLength).replace(/[.\s]+$/g, '');
  }

  return normalized || fallback;
};

/**
 * Extract safe lowercase extension (with leading dot) from an S3 key, filename, or URL.
 */
const getExtFromStorageRef = (ref, fallback = '') => {
  if (!ref || typeof ref !== 'string') return fallback;
  const trimmed = ref.trim();

  const s3Key = extractPathFromUrl(trimmed);
  if (s3Key) {
    const ext = path.posix.extname(s3Key).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  }

  try {
    const urlPath = new URL(trimmed).pathname;
    const ext = path.posix.extname(urlPath).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  } catch {
    const clean = trimmed.split('?')[0].split('#')[0];
    const ext = path.posix.extname(clean).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  }

  return fallback;
};

const getMimeTypeForExt = (ext, fallback = 'application/octet-stream') => {
  const cleanExt = String(ext || '').toLowerCase();
  return MIME_MAP[cleanExt] || fallback;
};

/**
 * Deduplicate an archive entry path or folder name within a tracked Set (case-insensitive for Windows/macOS).
 */
const dedupeEntryName = (seenSet, rawBase, ext = '') => {
  const cleanBase = sanitizeZipSegment(rawBase, 'Untitled');
  const cleanExt = ext && /^\.[a-z0-9]{1,10}$/i.test(ext) ? ext.toLowerCase() : '';
  let candidate = `${cleanBase}${cleanExt}`;
  let counter = 2;
  while (seenSet.has(candidate.toLowerCase())) {
    candidate = `${cleanBase} (${counter})${cleanExt}`;
    counter += 1;
  }
  seenSet.add(candidate.toLowerCase());
  return candidate;
};

/**
 * Derive unambiguous legacy original S3 candidate keys from an HLS manifest path (`hls/<prefix>/playlist.m3u8`).
 * Returns verified match only if exact single S3 object exists (`.mp4` vs `.mov`), never ambiguous.
 */
const resolveLegacyHlsOriginal = async (hlsVideoUrl, headFn = headS3Object) => {
  const hlsKey = extractPathFromUrl(hlsVideoUrl);
  if (!hlsKey || !/^hls\/(.+)\/[^/]+\.m3u8$/i.test(hlsKey)) {
    return { found: false, reason: 'HLS_ORIGINAL_MISSING' };
  }

  const match = hlsKey.match(/^hls\/(.+)\/[^/]+\.m3u8$/i);
  const rawPrefix = match?.[1];
  if (!rawPrefix || rawPrefix.includes('..')) {
    return { found: false, reason: 'INVALID_STORAGE_REFERENCE' };
  }

  const candidates = [`${rawPrefix}.mp4`, `${rawPrefix}.mov`];
  const probes = await Promise.all(candidates.map((key) => headFn(key)));

  const existing = [];
  let transientFailure = false;
  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i];
    if (probe?.exists) {
      existing.push({ key: candidates[i], probe });
    } else if (probe?.reason === 'PROVIDER_TEMPORARILY_UNAVAILABLE') {
      transientFailure = true;
    }
  }

  if (existing.length === 1) {
    return {
      found: true,
      key: existing[0].key,
      sizeBytes: existing[0].probe.sizeBytes ?? null,
      contentType: existing[0].probe.contentType || getMimeTypeForExt(getExtFromStorageRef(existing[0].key, '.mp4')),
      ext: getExtFromStorageRef(existing[0].key, '.mp4'),
    };
  }

  if (existing.length > 1) {
    // Ambiguous multiple formats (.mp4 + .mov both present): refuse to guess
    return { found: false, reason: 'HLS_ORIGINAL_MISSING', ambiguous: true };
  }

  return {
    found: false,
    reason: transientFailure ? 'PROVIDER_TEMPORARILY_UNAVAILABLE' : 'HLS_ORIGINAL_MISSING',
  };
};

/**
 * Resolve downloadable source for a single class video with strict priority:
 * 1. Verified explicit `originalVideoUrl` (non-HLS S3 object)
 * 2. Confirmed direct non-HLS `videoUrl` (`videoSource === 's3'`)
 * 3. Unambiguous verified legacy HLS original mapping (when `videoUrl` is `.m3u8`)
 * 4. Verified private archival S3 object (`archivedOriginalKey`)
 * 5. Official VdoCipher API original export (`encryption_type === 'original' && isDownloadable === true`)
 * 6. UNAVAILABLE with explicit reason code
 *
 * NEVER returns `.m3u8` HLS playlists or bypasses VdoCipher DRM.
 */
const resolveClassVideoSource = async (
  classDoc,
  {
    courseType = 'recording',
    probeProvider = true,
    verifyExportLink = true,
    headFn = headS3Object,
    vdoHelper = vdocipherHelper,
  } = {}
) => {
  if (!classDoc || typeof classDoc !== 'object') {
    return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: 'unknown' };
  }

  const normalizedSource = String(classDoc.videoSource || '').trim().toLowerCase();
  const explicitOriginalRef = classDoc.originalVideoUrl ? String(classDoc.originalVideoUrl).trim() : '';
  const directVideoRef = classDoc.videoUrl ? String(classDoc.videoUrl).trim() : '';
  const archivedVaultRef = classDoc.archivedOriginalKey ? String(classDoc.archivedOriginalKey).trim() : '';

  // 1. Verified explicit originalVideoUrl (S3)
  if (explicitOriginalRef) {
    if (isPlaylistManifestPath(explicitOriginalRef)) {
      return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: 's3' };
    }
    const key = extractPathFromUrl(explicitOriginalRef);
    if (!key) {
      return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: 's3' };
    }
    const head = await headFn(key);
    if (!head.exists) {
      return {
        eligible: false,
        reason: head.reason || 'S3_OBJECT_MISSING',
        provider: 's3',
      };
    }
    const ext = getExtFromStorageRef(key, '.mp4');
    return {
      eligible: true,
      reason: 'AVAILABLE',
      resolutionPath: 'explicit_original',
      provider: 's3',
      storageKey: key,
      ext,
      contentType: head.contentType || getMimeTypeForExt(ext, 'video/mp4'),
      sizeBytes: head.sizeBytes ?? (Number(classDoc.videoSizeBytes) || null),
      originalFilename: classDoc.originalFilename || null,
    };
  }

  // 2 & 3. Direct S3 videoUrl or HLS-converted S3 class without originalVideoUrl yet
  const isS3Class = normalizedSource === 's3' || (!normalizedSource && String(courseType).toLowerCase() === 'online' && directVideoRef);
  if (isS3Class) {
    if (!directVideoRef) {
      // Fallback to archived vault copy if somehow present
      if (!archivedVaultRef) {
        return { eligible: false, reason: 'S3_OBJECT_MISSING', provider: 's3' };
      }
    } else if (isPlaylistManifestPath(directVideoRef)) {
      // Never return .m3u8 as downloadable file; attempt strict unambiguous legacy mapping
      const legacy = await resolveLegacyHlsOriginal(directVideoRef, headFn);
      if (legacy.found) {
        return {
          eligible: true,
          reason: 'AVAILABLE',
          resolutionPath: 'verified_legacy_hls_mapping',
          provider: 's3',
          storageKey: legacy.key,
          ext: legacy.ext,
          contentType: legacy.contentType,
          sizeBytes: legacy.sizeBytes,
          originalFilename: classDoc.originalFilename || null,
        };
      }
      if (!archivedVaultRef) {
        return { eligible: false, reason: legacy.reason || 'HLS_ORIGINAL_MISSING', provider: 's3' };
      }
    } else {
      const directKey = extractPathFromUrl(directVideoRef);
      if (!directKey) {
        return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: 's3' };
      }
      const head = await headFn(directKey);
      if (head.exists) {
        const ext = getExtFromStorageRef(directKey, '.mp4');
        return {
          eligible: true,
          reason: 'AVAILABLE',
          resolutionPath: 'direct_s3_original',
          provider: 's3',
          storageKey: directKey,
          ext,
          contentType: head.contentType || getMimeTypeForExt(ext, 'video/mp4'),
          sizeBytes: head.sizeBytes ?? (Number(classDoc.videoSizeBytes) || null),
          originalFilename: classDoc.originalFilename || null,
        };
      }
      if (!archivedVaultRef) {
        return { eligible: false, reason: head.reason || 'S3_OBJECT_MISSING', provider: 's3' };
      }
    }
  }

  // 4. Verified private archival S3 copy (`vault/originals/...`)
  if (archivedVaultRef) {
    const vaultKey = extractPathFromUrl(archivedVaultRef);
    if (!vaultKey || isPlaylistManifestPath(vaultKey)) {
      return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: 's3_archive' };
    }
    const head = await headFn(vaultKey);
    if (head.exists) {
      const ext = getExtFromStorageRef(vaultKey, '.mp4');
      return {
        eligible: true,
        reason: 'AVAILABLE',
        resolutionPath: 'private_archival_vault',
        provider: 's3_archive',
        storageKey: vaultKey,
        ext,
        contentType: head.contentType || getMimeTypeForExt(ext, 'video/mp4'),
        sizeBytes: head.sizeBytes ?? (Number(classDoc.videoSizeBytes) || null),
        originalFilename: classDoc.originalFilename || null,
      };
    }
    return { eligible: false, reason: head.reason || 'S3_OBJECT_MISSING', provider: 's3_archive' };
  }

  // 5. Official VdoCipher API original export (NEVER OTP, strictly official /files original)
  if (classDoc.videoId && (normalizedSource === 'vdocipher' || normalizedSource === 'vdo' || !normalizedSource)) {
    if (!probeProvider) {
      return {
        eligible: false,
        reason: 'PROVIDER_EXPORT_UNVERIFIED',
        provider: 'vdocipher',
        videoId: String(classDoc.videoId),
      };
    }

    const probe = await vdoHelper.inspectDownloadEligibility(classDoc.videoId, { verifyExportLink });
    if (probe && probe.eligible && probe.fileId) {
      const ext = probe.ext || '.mp4';
      return {
        eligible: true,
        reason: 'AVAILABLE',
        resolutionPath: 'vdocipher_official_export',
        provider: 'vdocipher',
        videoId: String(classDoc.videoId),
        vdoFileId: String(probe.fileId),
        ext,
        contentType: getMimeTypeForExt(ext, 'video/mp4'),
        sizeBytes: probe.sizeBytes ?? (Number(classDoc.videoSizeBytes) || null),
        originalFilename: classDoc.originalFilename || null,
        diagnostics: probe.diagnostics || null,
      };
    }

    return {
      eligible: false,
      reason: probe?.reason || 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL',
      provider: 'vdocipher',
      videoId: String(classDoc.videoId),
      diagnostics: probe?.diagnostics || null,
    };
  }

  return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE', provider: normalizedSource || 'unknown' };
};

/**
 * Resolve an S3-hosted exercise / resource attachment safely.
 */
const resolveS3AssetSource = async (
  rawRef,
  { fallbackExt = '.pdf', fallbackMime = 'application/octet-stream', storedSizeBytes = null, headFn = headS3Object } = {}
) => {
  if (!rawRef || typeof rawRef !== 'string') {
    return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE' };
  }

  const key = extractPathFromUrl(rawRef);
  if (!key) {
    return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE' };
  }

  const head = await headFn(key);
  if (!head.exists) {
    return {
      eligible: false,
      reason: head.reason || 'S3_OBJECT_MISSING',
    };
  }

  const ext = getExtFromStorageRef(key, fallbackExt);
  return {
    eligible: true,
    reason: 'AVAILABLE',
    provider: 's3',
    storageKey: key,
    ext,
    contentType: head.contentType || getMimeTypeForExt(ext, fallbackMime),
    sizeBytes: head.sizeBytes ?? (Number(storedSizeBytes) || null),
  };
};

module.exports = {
  MIME_MAP,
  isPlaylistManifestPath,
  sanitizeZipSegment,
  getExtFromStorageRef,
  getMimeTypeForExt,
  dedupeEntryName,
  resolveLegacyHlsOriginal,
  resolveClassVideoSource,
  resolveS3AssetSource,
};
