# Phase 2.1 — VdoCipher Original Export Verification Status

- **Overall Live Provider Verification:** **BLOCKED** (No dedicated `STAGING_VDOCIPHER_VIDEO_ID` staging asset configured; safety rules forbid testing live file downloads against production course DRM assets).
- **Fallback & Strict Compliance Verification:** **PASS** (Code audit + unit/security tests + mocked live E2E server verification).

---

## 1. Check Classification Summary

| Check | Classification | Details & Evidence |
|---|---|---|
| **VdoCipher Original-File API Usage** | **PASS (Code Audit & Mocked Integration)** | `Helpers/vdocipher-helper.js` `inspectDownloadEligibility` & `getOfficialOriginalDownloadLink` exclusively inspect `GET https://dev.vdocipher.com/api/videos/{id}/files`, requiring `encryption_type === 'original' && isDownloadable === true`. Zero calls to OTP playback endpoints, zero key extraction, zero DRM circumvention. |
| **Strict Destination & Redirect SSRF Validation** | **PASS (Hardened & Unit-Tested)** | Phase 2.1 removed broad `*.cloudfront.net` / `*.amazonaws.com` suffixes from `isTrustedVdoDownloadHost`. Allowed destinations require `https://`, zero embedded credentials, strict trust (`*.vdocipher.com`, explicit operator `VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS`, or `vdocipher-*` S3 hosts), and DNS resolution rejecting loopback/private/link-local/metadata IPs (`169.254.169.254`, `127.0.0.1`, `10.x`, `172.16-31.x`, `192.168.x`, `fc00::/7`), plus credential stripping (`Authorization`, `Cookie`, `Proxy-Authorization`) on redirect hops. |
| **Graceful `UNAVAILABLE` & `PARTIAL` Chapter Archive Behavior** | **PASS (Live Server & Playwright E2E)** | Tested mixed S3 + VdoCipher chapter in isolated live admin server: modal preflight surfaced `Unavailable: 1`, rendered `#znDlPartialNotice`, allowed downloadable S3 videos + exercises into archive (`PARTIAL`), and emitted `manifest.json` + `video-unavailable.txt` without exposing secrets. |
| **Automatic Future Archival Disabled** | **PASS** | `ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3=false` remains default & disabled across `.env.example` and runtime code. |
| **Live VdoCipher Account Original Export Probe** | **BLOCKED** | Requires a dedicated test video uploaded to VdoCipher with original file retention & export enabled on the account. |

---

## 2. Production Operational Guidance

- Because recorded VdoCipher classes typically only expose DASH/HLS DRM renditions (`isDownloadable !== true`), most recorded classes will deterministically classify as `DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL` (`UNAVAILABLE`), while all associated S3 exercises, online S3 recordings, and HLS classes with preserved originals download normally.
- If Zeitnah enables official original-file export for specific VdoCipher assets via CDN distribution (e.g., a dedicated VdoCipher CloudFront hostname), add that exact hostname to `VDOCIPHER_TRUSTED_DOWNLOAD_HOSTS` in `.env` prior to export—broad wildcards remain disabled by default.
