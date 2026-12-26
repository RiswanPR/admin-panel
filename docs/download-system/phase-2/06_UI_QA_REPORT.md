# 06 — Admin UI/UX QA Report

---

## 1. Template Verification & Visibility Isolation (`VERIFIED`)

All modified and newly created Handlebars views were rendered inside `views/Layout/layout.hbs` using `express-handlebars` under both `canAccessDownloads: true` and `canAccessDownloads: false`, with every inline `<script>` block compiled through Node `vm.Script` and `<script type="application/json">` verified with `JSON.parse`:

| Template | Controls Added | Visibility Gate | Inline Script / JSON Check |
|---|---|---|---|
| `views/partials/Admin-Header.hbs` | Sidebar **Download Center** link (`.superuser-nav-item` + `SU` badge) + `{{> admin/download-modal}}` include | `{{#if canAccessDownloads}}` | Verified (`PASS`) |
| `views/partials/admin/download-modal.hbs` | Shared `#znDownloadConfigModal`: course/target banner, Available/Unavailable/Size pills, Video/Exercise/Thumbnail checkboxes, partial archive warning, direct video/exercise buttons, Prepare Archive button | `{{#if canAccessDownloads}}` | `vm.Script` compiled cleanly (`PASS`) |
| `views/admin/download-jobs.hbs` | **Download Center**: KPI summary tiles, status filter, jobs table, progress bar, Download/Cancel/Retry buttons, Unavailable Breakdown modal, visibility-aware 4s active polling | Server-gated `/admin/downloads` (`verifySuperuser`) | `JSON.parse` & `vm.Script` compiled cleanly (`PASS`) |
| `views/admin/course-chapters.hbs` | **Download Chapter** button on cards & table action row | `{{#if ../canAccessDownloads}}` (absent when `false`) | Verified (`PASS`) |
| `views/admin/chapters.hbs` | **Download Chapter** button on cards & table action row | `{{#if ../canAccessDownloads}}` (absent when `false`) | Verified (`PASS`) |
| `views/admin/view-classes.hbs` | Hero **Download Chapter** button (`{{#if canAccessDownloads}}{{#if courseId}}`) + **Download Class** on cards & table | `{{#if canAccessDownloads}}` / `{{#if ../canAccessDownloads}}` (absent when `false`) | Verified (`PASS`) |
| `views/admin/all-classes.hbs` | **Download Class** button on cards & table | `{{#if ../canAccessDownloads}}` (absent when `false`) | Verified (`PASS`) |
| `views/admin/watch-class.hbs` | **Download Class Assets** button inside sidebar Admin Actions | `{{#if canAccessDownloads}}` (absent when `false`) | Verified (`PASS`) |

## 2. Design Language & Interaction Guardrails
- Preserved Zeitnah light/dark CSS tokens (`--surface`, `--surface-2`, `--border`, `--text`, `--muted`, `--brand`, `--brand-2`, `--chip-*-bg`, `--progress-bg`) and Bootstrap 4/5 modal bridge from `layout.hbs`.
- **Disabled Empty Actions:** `#znDlPrepareBtn` remains disabled whenever `availableFiles === 0` or `exceedsMaxSize === true`.
- **Partial & DRM Warnings:** Modal explicitly distinguishes DRM-locked VdoCipher videos from downloadable S3 videos/exercises and displays `#znDlPartialNotice` prior to queueing.
- **Efficient Polling:** `download-jobs.hbs` polls **only** when `QUEUED`/`PROCESSING` jobs exist, pauses when `document.visibilityState === 'hidden'`, and pauses when any `.modal.show` is open.
- **Browser End-to-End Note:** Visual CSS rendering in a live desktop/mobile browser with an active Express server was not executed during this local code-and-template validation step and should be spot-checked in staging after `ENABLE_SUPERADMIN_DOWNLOADS=true`.
