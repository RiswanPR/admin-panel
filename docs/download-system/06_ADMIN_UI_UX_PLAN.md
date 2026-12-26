# 06 — Admin Panel UI/UX Plan

---

## 1. Current Course-Management UI Audit (`VERIFIED`)

All course management templates use Bootstrap 5 + custom Zeitnah theme CSS variables (`views/Layout/layout.hbs:130-235`) supporting Light Mode (`--surface`, `--brand: #0f172a`, `--brand-2: #1e3a5f`, `--brand-accent: #10b981`) and Dark Mode (`html[data-theme="dark"]` with `--bg: #050c17`, `--brand: #9fd5b2`, `--brand-2: #70bf8e`).

1. **Course Management (`views/admin/courses.hbs`):**
   - Already renders an `{{#if ../isSuperuser}}` **Download Backup** button on grid cards (`L166-172`) and table rows (`L288-292`), calling `downloadBackup()` (`L667-710`) → `GET /course/:id/backup`.
   - **UX Gap:** Uses a silent hidden `<iframe>` + 5-minute blind timer; gives no progress, size preview, or DRM unavailability warning.
2. **Course Chapters (`views/admin/course-chapters.hbs`) & Global Chapters (`views/admin/chapters.hbs`):**
   - Grid cards (`L103-179`) show **Edit** / **Delete** + class/exercise count pills (`🎥`, `📝`), and table rows (`L197-272`) show **Edit** / **Delete**. **Zero chapter download controls exist.**
3. **Chapter Classes (`views/admin/view-classes.hbs`) & All Classes (`views/admin/all-classes.hbs`):**
   - Cards/rows show `S3 Cloud` vs `VdoCipher` badge (`L129-141`), `Exercises` link, **Preview** button (`previewS3Video` / `previewVideo`), **Edit**, and **Delete**. **Zero class download controls exist.**
   - Note: `view-classes.hbs:21` currently has `{{class.title}}` instead of `{{chapter.title}}` in its hero header (`VERIFIED` minor template bug worth keeping in mind).
4. **Watch Class Preview (`views/admin/watch-class.hbs`):**
   - Right sidebar has an **Admin Actions** card (`L140-156`) with Edit Class, Back to Chapter, All Chapters. Ideal place for an `{{#if isSuperuser}}` **Download Class Assets** action block.
5. **Class Exercises (`views/admin/view-exercises.hbs`):**
   - Already offers **View File** (`openFile` modal with `#downloadLink`, `L677-695`).
6. **Sidebar Navigation (`views/partials/Admin-Header.hbs`):**
   - Already styles Superuser-only items with `.superuser-nav-item` and `.su-badge` (`SU` badge, e.g., `Admin RBAC`, `Finance Portal` at `L44-61`).

---

## 2. Recommended Placements & New Controls (`Superuser Only`)

> **Critical Rule:** Every download button, modal, route, and JS initializer is conditionally rendered inside `{{#if isSuperuser}}` / `{{#if ../isSuperuser}}` AND backed by server-side `verifySuperuser`. Normal admins, teachers, and students never see the UI nor can they invoke endpoints.

### 2.1 Placement Map

| Page / Partial | Exact UI Element | Placement |
|---|---|---|
| **`views/partials/Admin-Header.hbs`** | Sidebar link: **Download Center** (`href="/admin/downloads"`) with `.superuser-nav-item` + `<span class="su-badge">SU</span>` | Under `PLATFORM` or `ACADEMY` section for superusers |
| **`views/admin/course-chapters.hbs` & `chapters.hbs`** | **Download Chapter** button (`btn-outline-secondary` / Zeitnah mint accent) | Card footer alongside Edit/Delete (`{{#if ../isSuperuser}}`); Table Action column icon button; plus **Eligibility pill** (`S3 Ready`, `Mixed`, `DRM Locked`) |
| **`views/admin/view-classes.hbs`** | **Download Chapter** button in Hero header (`L28`, next to `Add Class`) + per-class **Download** dropdown/modal button (`Download Class` / `Video Only` / `Exercises`) + Eligibility chip (`Video + N Materials`, `Materials Only (DRM Video Locked)`, `Unavailable`) | Hero action bar + Card footer (`L174-213`) + Table Action column (`L288-308`) |
| **`views/admin/all-classes.hbs`** | Per-class **Download** button | Card footer & Table Actions (for `{{#if ../isSuperuser}}`) |
| **`views/admin/watch-class.hbs`** | **Download Class** card/button inside **Admin Actions** (`L140-156`) | Right sidebar under **Admin Actions** |
| **`views/admin/download-jobs.hbs` (New Page) & Shared Global Drawer** | **Active Download Jobs + History Table** | Accessible via Sidebar **Download Center** and a floating/header pill when active jobs `> 0` |

---

## 3. Download Configuration Modal Specification

Triggered when clicking **Download Chapter** or **Download Class** (calls `GET /admin/downloads/preflight?...` first):

1. **Modal Header (Zeitnah Surface Tokens):**
   - Title: `<i class="fa-solid fa-cloud-arrow-down"></i> Download Chapter: <Chapter Title>` (or `Download Class: <Class Title>`)
   - Course & source summary badge (e.g., `Online (S3)` or `Recording (VdoCipher)`).
2. **Pre-Flight Loading & Summary Banner:**
   - Displays skeleton spinner while fetching `/admin/downloads/preflight`.
   - Renders 3 KPI pills using `--surface-2`, `--border`, `--green`, `--yellow`, `--red`:
     - **Available Files:** e.g. `18 files` (green chip)
     - **Unavailable Files:** e.g. `2 files` (amber/red chip with expandable tooltip/list showing why—e.g. `VdoCipher DRM protected`)
     - **Estimated Archive Size:** e.g. `3.42 GB` (computed live; updates dynamically as checkboxes toggle!)
3. **Configuration Checkboxes (Default Checked):**
   - `[x]` **Include Videos** (shows sub-note: e.g. `8 S3 MP4s (3.35 GB), 2 VdoCipher DRM unavailable`) — disabled cleanly if `0` videos available.
   - `[x]` **Include Learning Materials** (future-ready toggle; hidden or labeled `(0 available)` until class `materials[]` exist).
   - `[x]` **Include Exercise Resources** (`PDF, Excel, AutoCAD, ZIP` — shows count & MB total).
   - `[ ]` **Include Thumbnails & Chapter Cover** (optional metadata images).
4. **Warnings & Guardrails inside Modal:**
   - If `unavailableFiles > 0`: Clear alert box: *"Unavailable DRM-protected videos are excluded from the archive and documented in `manifest.json`. DRM playback is never bypassed."*
   - If `estimatedBytes > 50 GiB`: Red alert + disabled submit: *"Selected package exceeds the 50 GB archive limit. Download classes individually or uncheck videos."*
   - If `availableFiles === 0`: Disabled submit button with message *"No downloadable files match your selection."*
5. **Primary Actions (Single Class vs. Chapter):**
   - **Chapter Modal:** `[Cancel]` `[Prepare Chapter ZIP]` (`POST /admin/downloads/jobs`).
   - **Class Modal:** Offers quick buttons when direct download applies: `[Download Video Direct]` (`POST .../asset`), `[Download Exercises Only]`, `[Prepare Complete Class ZIP]`.

---

## 4. Download Progress, Active Jobs & History Interface

- **Active Jobs Banner / Toast (`layout.hbs` or `Admin-Header.hbs` for `isSuperuser`):**
  - Lightweight polling (`every 3s` ONLY while active `QUEUED` / `PROCESSING` jobs exist; stops automatically when idle).
  - Shows progress bar (`processedFileCount / availableFileCount`, `processedBytes / estimatedBytes`, status badge).
- **Download Center Page (`/admin/downloads` — `views/admin/download-jobs.hbs`):**
  - **KPI Row:** Active Jobs, Ready to Download, Partial / Warnings, Expired / Cleaned.
  - **Jobs Table & Cards (preserving Zeitnah `.toolbar-card`, `.premium-table`, dark/light CSS vars):**
    - Columns: `Job Code`, `Course / Chapter (or Class)`, `Scope`, `Progress / Size`, `Status` (`QUEUED`, `PROCESSING`, `COMPLETED`, `PARTIAL`, `FAILED`, `CANCELLED`, `EXPIRED`), `Expires In`, `Actions`.
    - **Action Buttons per State:**
      - `QUEUED` / `PROCESSING`: **Cancel** (`POST /admin/downloads/jobs/:id/cancel` with CSRF token).
      - `COMPLETED` / `PARTIAL`: **Download ZIP** (calls `POST .../download-link` to mint 120s S3 signed URL and initiates browser download via `<a href=... rel="noreferrer">` or `window.location.assign`) + **Inspect Manifest Summary** modal (shows `unavailableItems` & `failedItems`).
      - `FAILED` / `CANCELLED` / `EXPIRED`: **Retry** (`POST /admin/downloads/jobs/:id/retry`).

---

## 5. Design System Preservation Checklist (`VERIFIED` Tokens)
- Maintain `views/Layout/layout.hbs` light & dark CSS variables: `--bg`, `--surface`, `--surface-2`, `--border`, `--text`, `--muted`, `--brand`, `--brand-2`, `--green`, `--yellow`, `--red`, `--chip-*-bg`, `--chip-*-text`.
- Reuse `.hero-card`, `.stat-card`, `.toolbar-card`, `.premium-table`, SweetAlert2 confirmation dialogs, and CSRF header injection (`X-CSRF-Token` from meta/input).
