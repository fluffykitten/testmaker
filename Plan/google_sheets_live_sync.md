# Live Google Sheets Sync — Implementation Blueprint

## 1. Overview & Design Goals

Replace download-only Excel reporting with an optional **Live Google Sheets Sync** per exam so newly submitted student scripts, manual mark edits, AI grading updates, bulk MCQ regrades, and deleted submissions automatically stay up to date in Google Sheets — even when no teacher has the TestMaker Results page open.

### Key Requirements Agreed
- **Background auto-sync:** Powered by a Supabase Postgres dirty-queue trigger + Edge Function (`sync-google-sheet`) authenticating via a school **Google Service Account** stored in Supabase Secrets.
- **Zero-burst rate-limit safety:** Coalesce concurrent writes (150 simultaneous student submissions or a 150-row bulk MCQ regrade) into **1 batch write** per exam via a ~15–30s dirty-flag debounce (`pg_cron`), staying well within Google Sheets API's 60 writes/min quota.
- **Flexible sheet mapping:** Each exam can connect to either a dedicated Google Sheet or a shared master Google Sheet (using an optional `tab_prefix` like `G12 English`).
- **Selectable report tabs:** `Executive Gradebook` enabled by default, with optional checkboxes for `Item Analysis`, `Response Matrix`, `Written Responses`, and `Proctoring Log`.
- **Edit-safe managed columns:** TestMaker only clears and rewrites its own managed column span (e.g., `A:N` on `Executive Gradebook`), leaving any custom teacher columns (`O+`) and custom tabs intact.

---

## 2. Architecture & Data Flow

```mermaid
flowchart LR
    A["Student Submits / Teacher Edits Marks / Bulk MCQ Regrade / Delete"] --> B["public.quiz_submissions (INSERT / UPDATE / DELETE)"]
    B --> C["Trigger: mark_quiz_sheet_dirty()"]
    C --> D["public.quiz_sheet_links (needs_sync = true, last_dirty_at = NOW())"]
    D -->|"Every 30s (pg_cron + pg_net)"| E["Edge Function: sync-google-sheet"]
    F["Teacher clicks 'Sync Now' in QuizResultsModal"] --> E
    E -->|"Reads submissions + question metadata"| G["Supabase Postgres"]
    E -->|"JWT -> OAuth2 Access Token"| H["Google Sheets API v4 (Managed Range Batch Write)"]
```

### How Regrading & Mark Edits Are Handled
- **Manual mark adjustments & AI grading:** Write `UPDATE`s to `public.quiz_submissions` (`score`, `percentage`, `question_results`, `teacher_adjusted_marks`, `teacher_notes`, `status`). The `AFTER UPDATE` trigger marks the linked Sheet dirty and the next flush updates the student's row and aggregates.
- **Bulk MCQ regrading:** Updates all affected `quiz_submissions` rows for the exam; all 150 `UPDATE`s flip the same `quiz_sheet_links.needs_sync` boolean, coalescing into **1 single batch write** to Google Sheets.
- **Question Editor changes:** Editing a question's answer key or max marks only updates the question definition until **Regrade** is clicked (which writes recalculated scores to `quiz_submissions` and triggers the Sheet sync).

---

## 3. Database Schema & Migration (`supabase/migrations/038_google_sheets_live_sync.sql`)

### 3.1 Table: `public.quiz_sheet_links`
| Column | Type | Notes |
|---|---|---|
| `id` | `uuid PRIMARY KEY DEFAULT gen_random_uuid()` | Row ID |
| `quiz_id` | `text NOT NULL UNIQUE` | Target quiz ID (1 link config per exam) |
| `quiz_code` | `text NOT NULL` | Uppercase quiz code for trigger/index lookup |
| `spreadsheet_id` | `text NOT NULL` | Extracted Google Spreadsheet ID |
| `spreadsheet_url` | `text NOT NULL` | Full Google Sheets URL for quick "Open Sheet" link |
| `tab_prefix` | `text NOT NULL DEFAULT ''` | Optional prefix for shared master workbooks |
| `sync_tabs` | `jsonb NOT NULL` | `{ gradebook: true, itemAnalysis: false, responseMatrix: false, writtenResponses: false, proctoringLog: false }` |
| `enabled` | `boolean NOT NULL DEFAULT true` | Pause/resume toggle |
| `needs_sync` | `boolean NOT NULL DEFAULT false` | Dirty queue flag |
| `last_dirty_at` | `timestamptz` | Timestamp of most recent submission/edit |
| `syncing_since` | `timestamptz` | Lightweight lock to prevent overlapping worker runs |
| `last_synced_at` | `timestamptz` | Timestamp of last successful Google Sheets write |
| `last_synced_row_count` | `integer` | Row count written in last sync |
| `last_error` | `text` | Latest error message surfaced in UI (cleared on success) |
| `created_by` | `uuid REFERENCES auth.users(id)` | Teacher who connected the Sheet |
| `created_at` / `updated_at` | `timestamptz` | Audit timestamps |

### 3.2 Indexes & RLS
- Partial queue index: `CREATE INDEX idx_quiz_sheet_links_dirty ON public.quiz_sheet_links (last_dirty_at) WHERE enabled = true AND needs_sync = true;`
- Lookup index: `CREATE INDEX idx_quiz_sheet_links_code ON public.quiz_sheet_links (UPPER(TRIM(quiz_code)));`
- **RLS:** Strictly `authenticated` teachers/admins (`EXISTS` / existing teacher auth helpers). Zero `anon` read/write access.

### 3.3 Dirty-Queue Trigger (`mark_quiz_sheet_dirty`)
- Attached to `public.quiz_submissions` (`AFTER INSERT OR UPDATE OR DELETE FOR EACH ROW`).
- Matches either `quiz_id = target_row.quiz_id` or `UPPER(TRIM(quiz_code)) = UPPER(TRIM(target_row.quiz_code))`.
- Executes `UPDATE public.quiz_sheet_links SET needs_sync = true, last_dirty_at = COALESCE(last_dirty_at, NOW()), updated_at = NOW() WHERE enabled = true AND ...`.
- Only dirties rows that actually have an active linked Sheet (O(1) indexed check, negligible impact on 150-student submit latency).

### 3.4 Scheduled Flush (`pg_cron` + `pg_net`)
- Cron runs every **30 seconds** (or 1 minute on standard `pg_cron` granularity + internal 15s sub-check if needed), checking `IF EXISTS (SELECT 1 FROM public.quiz_sheet_links WHERE enabled AND needs_sync)` before issuing an HTTP POST via `pg_net` to `sync-google-sheet` with `mode: 'flush_dirty'`. Zero Edge Function invocations when idle.

---

## 4. Supabase Edge Function (`supabase/functions/sync-google-sheet/index.ts`)

### 4.1 Supported Actions
1. `get_bot_email` (authenticated teacher): parses `client_email` from `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON` and returns it safely without exposing the private key.
2. `test_connection` (authenticated teacher, `{ spreadsheetId }`): mints an OAuth2 token and reads/checks spreadsheet metadata + write permission, returning clear guidance if not yet shared as Editor.
3. `sync_quiz` (authenticated teacher, `{ quizId }`): immediately syncs one linked exam ("Sync Now").
4. `flush_dirty` (service-role / `pg_cron`): queries `quiz_sheet_links` where `enabled = true AND needs_sync = true` (skipping rows with fresh `syncing_since < NOW() - interval '2 minutes'`), processes up to e.g. 5 exams per tick with bounded exponential backoff on `429`/`5xx`.

### 4.2 Google Service Account Auth
- Reads `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON` from `Deno.env.get(...)`.
- Signs a RS256 JWT assertion (`iss = client_email`, `scope = https://www.googleapis.com/auth/spreadsheets`, `aud = https://oauth2.googleapis.com/token`) using Web Crypto (`crypto.subtle`) and caches the short-lived access token (~55 min TTL in memory per warm isolate).

### 4.3 Tab Naming & Managed-Columns Sync
- **Tab naming helper:** If `tab_prefix` is empty, use `Executive Gradebook`, `Item Analysis`, etc.; if `tab_prefix` is set (e.g. `G12 Eng`), format as `<tab_prefix> - Gradebook` (respecting Google Sheets' 100-char tab title limit and stripping forbidden chars `: \ / ? * [ ]`).
- **Managed range overwrite (preserving columns `O+`):**
  1. Fetch existing sheet tabs (`spreadsheets.get?fields=sheets.properties`).
  2. Create any missing enabled tabs in one `spreadsheets.batchUpdate` (`addSheet`) and format header row (bold + frozen row 1) when newly created.
  3. Clear **only** TestMaker's managed column span per tab (e.g. `'TabName'!A1:N` for `Executive Gradebook`), never calling `values.clear` on unbounded columns `O+`.
  4. Write the sorted header + data rows (`values.batchUpdate` with `USER_ENTERED` so percentages/dates format cleanly) in one API call per spreadsheet.
  5. Clear `needs_sync = false`, update `last_synced_at`, `last_synced_row_count`, and clear `last_error = null`.

---

## 5. Frontend Integration

### 5.1 Service (`src/services/googleSheetsSyncService.ts`)
- `extractSpreadsheetId(urlOrId: string): string | null` (supports standard `/spreadsheets/d/<ID>/...` URLs and raw IDs).
- `getSheetBotEmail(): Promise<string>`
- `getQuizSheetLink(quizId: string): Promise<QuizSheetLink | null>`
- `upsertQuizSheetLink(linkInput): Promise<QuizSheetLink>`
- `disconnectQuizSheetLink(quizId: string): Promise<void>`
- `testGoogleSheetAccess(spreadsheetId: string): Promise<{ ok: boolean; title?: string; error?: string }>`
- `triggerGoogleSheetSync(quizId: string): Promise<{ ok: boolean; rowCount?: number; syncedAt?: string; error?: string }>`

### 5.2 UI (`src/components/GoogleSheetsSyncModal.tsx` & [QuizResultsModal.tsx](file:///c:/testmaker/src/components/QuizResultsModal.tsx))
- Add a **"Google Sheets Sync"** button in `QuizResultsModal` alongside Excel Export, showing a compact status pill when connected (`🟢 Sheet Synced`, `🔄 Syncing`, or `⚠️ Sheet Error`).
- Modal flow:
  1. **Step 1 — Share Sheet with Bot:** Read-only bot email box + one-click **Copy Email** button (`Editor` access instruction).
  2. **Step 2 — Sheet URL & Tab Prefix:** Paste Sheet URL + optional **Tab Prefix** input (for teachers combining multiple exams in one master workbook).
  3. **Step 3 — Tabs to Sync:** Checkboxes for `Executive Gradebook` (default on) + `Item Analysis`, `Response Matrix`, `Written Responses`, `Proctoring Log`.
  4. **Actions & Status:** **Test & Connect**, **Sync Now**, **Open Sheet**, **Disconnect**, plus last-synced timestamp, row count, and any permission error.

---

## 6. One-Time Admin Setup Checklist (Before Live Testing)

1. In Google Cloud Console, create/select a project and enable **Google Sheets API**.
2. Create a **Service Account** (no workspace domain-wide delegation required) and download its JSON key.
3. Add the JSON string as a Supabase Edge Function Secret named `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`.
4. Deploy `supabase/functions/sync-google-sheet` (`supabase functions deploy sync-google-sheet`).
5. Apply `supabase/migrations/038_google_sheets_live_sync.sql` and verify `pg_cron` + `pg_net` extensions are enabled.

---

## 7. Verification & Test Plan

- **Unit tests (`scripts/test-google-sheets-sync.mjs`):**
  - URL & spreadsheet ID parsing (`extractSpreadsheetId`).
  - Tab title sanitization & 100-char clamping with/without `tab_prefix`.
  - Managed column range calculation (`A1:N`) and row builder parity with `icmExcelExportService` (`Executive Gradebook` score, percentage, adjusted marks, violation count, timestamp).
- **Live integration checks:**
  - Connect a real test Sheet shared with the Service Account email; confirm `O+` teacher formula columns remain intact after sync.
  - Submit multiple test rows + trigger bulk MCQ regrade + single manual mark edit; verify Google Sheet updates within 1 debounce cycle without duplicate rows or rate-limit errors.
  - Test unshared Sheet URL and verify UI surfaces an actionable permission error with the Copy Bot Email button.
