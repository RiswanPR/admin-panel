const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');
const FormData = require('form-data');
const fs = require('fs');
const http = require('http');
const https = require('https');
const logger = require('./logger');

const API_SECRET =
  String(
    process.env.VDOCIPHER_API_SECRET || ''
  ).trim();

const API_URL =
  'https://dev.vdocipher.com/api/videos';


// =========================
// AXIOS CLIENT
// =========================
const client = axios.create({
  timeout: 0,
  maxBodyLength: Infinity,
  maxContentLength: Infinity,
  httpAgent: new http.Agent({
    keepAlive: true,
    maxSockets: 10
  }),
  httpsAgent: new https.Agent({
    keepAlive: true,
    maxSockets: 10
  })
});


// =========================
// INTERNAL UPLOAD
// =========================
async function uploadToS3(
  uploadLink,
  clientPayload,
  filePath
) {
  const form = new FormData();

  // VdoCipher payload
  Object.entries(clientPayload).forEach(
    ([key, value]) => {
      if (key !== 'uploadLink') {
        form.append(key, value);
      }
    }
  );

  // REQUIRED S3 policy fields
  form.append(
    'success_action_status',
    '201'
  );

  form.append(
    'success_action_redirect',
    ''
  );

  // file — provide knownLength so the multipart Content-Length
  // header is accurate; some S3 POST policies reject chunked
  // transfer-encoding for large files without it.
  const fileStats = fs.statSync(filePath);
  const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });

  form.append(
    'file',
    stream,
    { knownLength: fileStats.size }
  );

  logger.info(`Starting VdoCipher S3 transfer for: "${filePath}" (${(fileStats.size / (1024 * 1024)).toFixed(2)} MB)`);

  try {

    await client.post(
      uploadLink,
      form,
      {
        headers: form.getHeaders()
      }
    );

    logger.info(`VdoCipher S3 transfer completed successfully for: "${filePath}"`);
    return true;

  } finally {
    stream.destroy();
  }
}
module.exports = {

  // =========================
  // UPLOAD VIDEO
  // =========================
  uploadVideo: async (
    filePath,
    title
  ) => {
    try {

      if (!API_SECRET) {
        throw new Error(
          'VDOCIPHER_API_SECRET missing'
        );
      }



      // create upload session
      const createRes =
        await client.put(
          API_URL,
          null,
          {
            params: { title },
            headers: {
              Authorization:
                `Apisecret ${API_SECRET}`
            }
          }
        );

      const data = createRes.data;

      const videoId =
        data.videoId;

      const clientPayload =
        data.clientPayload;

      const uploadLink =
        clientPayload?.uploadLink;

      if (!videoId) {
        throw new Error(
          'Video ID missing'
        );
      }

      if (!uploadLink) {
        throw new Error(
          'Upload URL missing'
        );
      }



      // upload
      try {
        await uploadToS3(
          uploadLink,
          clientPayload,
          filePath
        );
      } catch (err) {

        // retry once on transient network errors
        const isTransient =
          err.code === 'ECONNRESET' ||
          err.code === 'ETIMEDOUT' ||
          err.message.includes('ECONNRESET') ||
          err.message.includes('ETIMEDOUT');

        if (isTransient) {
          console.warn('⚠️ VdoCipher upload transient error, retrying in 2s:', err.code || err.message);
          await new Promise(r => setTimeout(r, 2000));
          await uploadToS3(
            uploadLink,
            clientPayload,
            filePath
          );
        } else {
          throw err;
        }
      }



      return {
        success: true,
        videoId
      };

    } catch (err) {
      console.error(
        '❌ VdoCipher Upload Error:',
        err.response?.data ||
        err.message
      );

      return {
        success: false,
        error:
          err.response?.data?.message ||
          err.message
      };
    }
  },


  // =========================
  // DELETE VIDEO
  // =========================
  deleteVideo: async (videoId) => {
    try {

      if (!videoId) return true;

      const response = await client.delete(
        API_URL,
        {
          params: {
            videos: videoId
          },
          headers: {
            Accept: 'application/json',
            Authorization:
              `Apisecret ${API_SECRET}`,
            'Content-Type':
              'application/json'
          }
        }
      );



      return true;

    } catch (err) {
      console.error(
        '❌ VdoCipher Delete Error:',
        err.response?.data || err.message
      );

      return false;
    }
  },

  getVideoInfo: async (videoId) => {
    try {
      if (!videoId || !API_SECRET) return null;

      const response = await client.get(
        `${API_URL}/${videoId}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Apisecret ${API_SECRET}`,
          },
        }
      );

      return response.data || null;
    } catch (err) {
      console.warn('⚠️ VdoCipher getVideoInfo:', err.response?.data?.message || err.message);
      return null;
    }
  },

  // =========================
  // INSPECT DOWNLOAD ELIGIBILITY & GET OFFICIAL ORIGINAL STREAM
  // =========================
  /**
   * Inspect official VdoCipher `/files` API for an explicitly downloadable original source file.
   * Never calls OTP playback endpoints and never settles for arbitrary encoded renditions.
   *
   * @param {string} videoId - VdoCipher video ID
   * @returns {Promise<{eligible: boolean, reason: string, fileId?: string, sizeBytes?: number|null, ext?: string, title?: string}>}
   */
  inspectDownloadEligibility: async (videoId) => {
    const cleanId = String(videoId || '').trim();
    if (!cleanId || !/^[a-zA-Z0-9_-]+$/.test(cleanId)) {
      return { eligible: false, reason: 'INVALID_STORAGE_REFERENCE' };
    }
    if (!API_SECRET) {
      return { eligible: false, reason: 'PROVIDER_EXPORT_UNVERIFIED' };
    }

    try {
      const filesUrl = `${API_URL}/${encodeURIComponent(cleanId)}/files`;
      const filesResponse = await client.get(filesUrl, {
        timeout: 8000,
        headers: {
          Authorization: `Apisecret ${API_SECRET}`,
          Accept: 'application/json',
        },
      });

      const files = filesResponse.data;
      if (!Array.isArray(files) || files.length === 0) {
        return { eligible: false, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' };
      }

      // Strictly require original source file with explicit isDownloadable === true
      const originalFile = files.find(
        (f) => f && f.encryption_type === 'original' && f.isDownloadable === true
      );

      if (!originalFile || !originalFile.id) {
        return { eligible: false, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' };
      }

      const rawMime = String(originalFile.mime_type || originalFile.mimetype || '').toLowerCase();
      let ext = '.mp4';
      if (rawMime.includes('quicktime')) ext = '.mov';

      return {
        eligible: true,
        reason: 'AVAILABLE',
        fileId: String(originalFile.id),
        sizeBytes: Number.isFinite(Number(originalFile.size)) && Number(originalFile.size) > 0
          ? Number(originalFile.size)
          : null,
        ext,
      };
    } catch (err) {
      const status = err.response?.status;
      if (status === 401 || status === 403 || status === 404) {
        return { eligible: false, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' };
      }
      logger.warn(`VdoCipher inspectDownloadEligibility (${cleanId}): ${err.response?.data?.message || err.message}`);
      return { eligible: false, reason: 'PROVIDER_TEMPORARILY_UNAVAILABLE' };
    }
  },

  /**
   * Resolve a verified official VdoCipher download redirect URL strictly for `encryption_type === 'original'`
   * and `isDownloadable === true`. Validates HTTPS + trusted destination host.
   */
  getOfficialOriginalDownloadLink: async (videoId, fileIdOverride = null) => {
    const cleanId = String(videoId || '').trim();
    if (!cleanId || !API_SECRET) return null;

    let fileId = fileIdOverride;
    let sizeBytes = null;
    let ext = '.mp4';

    if (!fileId) {
      const probe = await module.exports.inspectDownloadEligibility(cleanId);
      if (!probe.eligible || !probe.fileId) {
        return null;
      }
      fileId = probe.fileId;
      sizeBytes = probe.sizeBytes;
      ext = probe.ext || '.mp4';
    }

    const fileDetailUrl = `${API_URL}/${encodeURIComponent(cleanId)}/files/${encodeURIComponent(String(fileId))}`;
    const fileDetailRes = await client.get(fileDetailUrl, {
      timeout: 8000,
      headers: {
        Authorization: `Apisecret ${API_SECRET}`,
        Accept: 'application/json',
      },
    });

    const downloadUrl = fileDetailRes.data?.redirect || fileDetailRes.data?.url;
    if (!downloadUrl || !(await validateTrustedVdoDownloadUrl(downloadUrl))) {
      logger.warn(`Rejected untrusted or missing VdoCipher download redirect for ${cleanId}`);
      return null;
    }

    return { url: downloadUrl, fileId, sizeBytes, ext };
  },

  /**
   * Get an official original downloadable video stream from VdoCipher.
   * Uses ONLY `/api/videos/{videoId}/files` for `encryption_type === 'original' && isDownloadable === true`.
   * Does not call OTP endpoints and never forwards VdoCipher credentials to the redirect target.
   *
   * @param {string} videoId - VdoCipher video ID
   * @returns {Promise<{stream: Readable, contentType: string, contentLength: number|null}|null>}
   */
  getVideoDownloadStream: async (videoId, opts = {}) => {
    try {
      const linkInfo = await module.exports.getOfficialOriginalDownloadLink(videoId);
      if (!linkInfo || !linkInfo.url) {
        return null;
      }

      const dnsLookupFn = opts.dnsLookupFn;
      if (!(await validateTrustedVdoDownloadUrl(linkInfo.url, { dnsLookupFn }))) {
        throw new Error('Untrusted VdoCipher download origin rejected');
      }

      const pinnedAgent = createPinnedSsrfAgent({ dnsLookupFn });

      // Stream from validated HTTPS VdoCipher origin using DNS-pinned SSRF agent without forwarding provider credentials
      const dlResponse = await axios.get(linkInfo.url, {
        responseType: 'stream',
        timeout: 0,
        maxRedirects: 2,
        httpsAgent: pinnedAgent,
        beforeRedirect: (options) => {
          const nextProto = String(options.protocol || '').toLowerCase();
          const nextHost = String(options.hostname || '').toLowerCase();
          const nextPath = String(options.path || '/');
          if (nextProto !== 'https:' || !isTrustedVdoDownloadHost(nextHost, nextPath)) {
            throw new Error('Untrusted redirect host blocked');
          }
          if (options.headers) {
            delete options.headers.Authorization;
            delete options.headers.authorization;
            delete options.headers.Cookie;
            delete options.headers.cookie;
            delete options.headers['Proxy-Authorization'];
            delete options.headers['proxy-authorization'];
          }
        },
      });

      const resolvedFinalUrl = dlResponse?.request?.res?.responseUrl;
      const connectedRemoteIp = dlResponse?.request?.socket?.remoteAddress;
      if (connectedRemoteIp && isPrivateOrDisallowedIp(connectedRemoteIp)) {
        try { dlResponse.data?.destroy?.(); } catch {}
        throw new Error('Blocked connection to disallowed remote IP');
      }
      if (resolvedFinalUrl && !(await validateTrustedVdoDownloadUrl(resolvedFinalUrl, { dnsLookupFn }))) {
        try { dlResponse.data?.destroy?.(); } catch {}
        throw new Error('Untrusted final redirect destination blocked');
      }

      return {
        stream: dlResponse.data,
        contentType: dlResponse.headers['content-type'] || 'video/mp4',
        contentLength: Number.isFinite(Number(dlResponse.headers['content-length']))
          ? Number(dlResponse.headers['content-length'])
          : linkInfo.sizeBytes || null,
      };
    } catch (err) {
      logger.warn(`VdoCipher download stream skipped (${videoId}): ${err.response?.data?.message || err.message}`);
      return null;
    }
  },

  isPrivateOrDisallowedIp,
  isTrustedVdoDownloadHost,
  isTrustedVdoDownloadUrl,
  validateTrustedVdoDownloadUrl,
  createPinnedSsrfAgent,
};

function parseIPv6Hextets(ip) {
  let clean = String(ip || '').trim().toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);
  if (!net.isIPv6(clean)) return null;

  // Expand IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
  if (clean.includes('.')) {
    const lastColon = clean.lastIndexOf(':');
    const v4Part = clean.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octs = v4Part.split('.').map(Number);
    const hi = ((octs[0] << 8) | octs[1]).toString(16);
    const lo = ((octs[2] << 8) | octs[3]).toString(16);
    clean = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  return full.map((h) => parseInt(h, 16));
}

function isDisallowedIPv4Bytes(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT RFC6598)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function isPrivateOrDisallowedIp(ip) {
  const clean = String(ip || '').trim().toLowerCase();
  if (!clean) return true;
  if (net.isIPv4(clean)) {
    const [a, b, c, d] = clean.split('.').map(Number);
    return isDisallowedIPv4Bytes(a, b, c, d);
  }
  const w = parseIPv6Hextets(clean);
  if (!w) return true;

  // Unspecified ::/128 or Loopback ::1/128
  if (w.slice(0, 7).every((x) => x === 0) && (w[7] === 0 || w[7] === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or NAT64 64:ff9b::/96 -> inspect embedded IPv4
  const isV4Mapped = w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff;
  const isV4Compat = w.slice(0, 6).every((x) => x === 0);
  const isNat64WellKnown = w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
  if (isV4Mapped || isV4Compat || isNat64WellKnown) {
    return isDisallowedIPv4Bytes((w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff);
  }
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return true; // Local NAT64 64:ff9b:1::/48
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // Discard 100::/64
  if (w[0] === 0x2001 && w[1] === 0x0000) return true; // Teredo 2001::/32
  if (w[0] === 0x2001 && w[1] === 0x0002 && w[2] === 0x0000) return true; // Benchmarking 2001:2::/48
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // Documentation 2001:db8::/32
  if (w[0] === 0x2002) { // 6to4 2002::/16 — embedded IPv4 in w[1],w[2]
    return isDisallowedIPv4Bytes((w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff);
  }
  if ((w[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((w[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((w[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  return false;
}

function getConfiguredTrustedVdoHosts() {
  return String(process.env.VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function isTrustedVdoDownloadHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host || net.isIP(host)) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  ) {
    return false;
  }

  // Strictly trust official first-party VdoCipher domains ONLY
  if (host === 'vdocipher.com' || host.endsWith('.vdocipher.com')) {
    return true;
  }

  // Strictly trust explicit operator-configured exact hostnames (no wildcard S3/CloudFront suffixes)
  const configured = getConfiguredTrustedVdoHosts();
  for (const exactHost of configured) {
    if (!exactHost.includes('*') && host === exactHost) {
      return true;
    }
  }

  // Note: Arbitrary S3 bucket prefixes such as vdocipher-*.s3.amazonaws.com are NEVER implicitly trusted.
  return false;
}

function isTrustedVdoDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    return isTrustedVdoDownloadHost(parsed.hostname);
  } catch {
    return false;
  }
}

async function validateTrustedVdoDownloadUrl(rawUrl, { dnsLookupFn } = {}) {
  if (!isTrustedVdoDownloadUrl(rawUrl)) return false;
  try {
    const parsed = new URL(String(rawUrl).trim());
    const lookupFn = typeof dnsLookupFn === 'function'
      ? dnsLookupFn
      : (hostname) => dns.lookup(hostname, { all: true });
    const records = await lookupFn(parsed.hostname);
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.every((rec) => rec && !isPrivateOrDisallowedIp(rec.address));
  } catch {
    return false;
  }
}

/**
 * Create a per-download HTTPS agent that validates destination hostname AND pins
 * DNS resolution directly to connect(), eliminating DNS-rebinding TOCTOU races.
 */
function createPinnedSsrfAgent({ dnsLookupFn } = {}) {
  const resolveAll = typeof dnsLookupFn === 'function'
    ? dnsLookupFn
    : (hostname) => dns.lookup(hostname, { all: true });

  return new https.Agent({
    keepAlive: false,
    lookup: (hostname, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      const wantAll = Boolean(typeof options === 'object' && options?.all);
      if (!isTrustedVdoDownloadHost(hostname)) {
        return cb(new Error('Untrusted destination hostname blocked by SSRF agent'));
      }
      Promise.resolve(resolveAll(hostname))
        .then((records) => {
          if (!Array.isArray(records) || records.length === 0) {
            return cb(new Error('DNS lookup returned no addresses'));
          }
          const valid = [];
          for (const rec of records) {
            if (!rec || !rec.address || isPrivateOrDisallowedIp(rec.address)) {
              return cb(new Error(`Disallowed IP address blocked (${rec?.address || 'empty'})`));
            }
            valid.push({ address: rec.address, family: rec.family || (net.isIPv6(rec.address) ? 6 : 4) });
          }
          if (wantAll) return cb(null, valid);
          return cb(null, valid[0].address, valid[0].family);
        })
        .catch((err) => cb(err));
    },
  });
}