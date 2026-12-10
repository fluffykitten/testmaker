// @ts-nocheck
// Supabase Edge Function: sync-google-sheet
// Syncs live exam results from quiz_submissions to linked Google Sheets via a Google Service Account.
// Preserves custom teacher columns outside TestMaker's managed column ranges.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-teacher-session",
};

const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const DEFAULT_TABS = {
  gradebook: true,
  itemAnalysis: false,
  responseMatrix: false,
  writtenResponses: false,
  proctoringLog: false,
};

let cachedToken: { accessToken: string; expiresAtMs: number; clientEmail: string } | null = null;

function roundMark(value: unknown, maxDecimals = 2): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** maxDecimals;
  const rounded = Math.round((num + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getServiceAccountConfig(): { client_email: string; private_key: string } | null {
  const raw = Deno.env.get("GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON") || "";
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.client_email && parsed?.private_key) {
      return {
        client_email: String(parsed.client_email).trim(),
        private_key: String(parsed.private_key),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeStr(input: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(input));
}

function pemToPkcs8Bytes(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getGoogleAccessToken(sa: { client_email: string; private_key: string }): Promise<string> {
  const nowMs = Date.now();
  if (
    cachedToken &&
    cachedToken.clientEmail === sa.client_email &&
    nowMs < cachedToken.expiresAtMs - 60_000
  ) {
    return cachedToken.accessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncodeStr(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncodeStr(
    JSON.stringify({
      iss: sa.client_email,
      scope: SHEETS_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      exp: nowSec + 3600,
      iat: nowSec,
    })
  );
  const signingInput = `${header}.${claim}`;

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Bytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson?.access_token) {
    throw new Error(
      `Google OAuth token failed (${tokenRes.status}): ${tokenJson?.error_description || tokenJson?.error || "Unknown error"}`
    );
  }

  cachedToken = {
    accessToken: String(tokenJson.access_token),
    expiresAtMs: nowMs + (Number(tokenJson.expires_in) || 3500) * 1000,
    clientEmail: sa.client_email,
  };
  return cachedToken.accessToken;
}

function columnIndexToLetter(colCount: number): string {
  let n = Math.max(1, Math.floor(colCount));
  let res = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    res = String.fromCharCode(65 + rem) + res;
    n = Math.floor((n - 1) / 26);
  }
  return res;
}

function sanitizeSheetTitle(baseTitle: string, tabPrefix = ""): string {
  const cleanPrefix = String(tabPrefix || "")
    .replace(/[:\\/?*[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleanBase = String(baseTitle || "Sheet")
    .replace(/[:\\/?*[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const combined = cleanPrefix ? `${cleanPrefix} - ${cleanBase}` : cleanBase;
  return (combined || "Sheet").slice(0, 100).trim();
}

function escapeSheetTitleForA1(title: string): string {
  return `'${String(title).replace(/'/g, "''")}'`;
}

function deriveGrade(pct: number, thresholds?: Record<string, number> | null): string {
  const rounded = Math.round(pct * 10) / 10;
  const aStar = typeof thresholds?.aStar === "number" ? thresholds.aStar : 90;
  const a = typeof thresholds?.a === "number" ? thresholds.a : 80;
  const b = typeof thresholds?.b === "number" ? thresholds.b : 70;
  const c = typeof thresholds?.c === "number" ? thresholds.c : 60;
  const d = typeof thresholds?.d === "number" ? thresholds.d : 50;
  const e = typeof thresholds?.e === "number" ? thresholds.e : 40;
  if (rounded >= aStar) return "A*";
  if (rounded >= a) return "A";
  if (rounded >= b) return "B";
  if (rounded >= c) return "C";
  if (rounded >= d) return "D";
  if (rounded >= e) return "E";
  return "U";
}

function formatIsoDisplay(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function stringifyAnswer(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

async function googleSheetsRequest(accessToken: string, url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const apiMsg = body?.error?.message || res.statusText || "Google Sheets API error";
    const err: any = new Error(`${res.status}: ${apiMsg}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function buildTabsPayload(
  submissions: any[],
  quizMeta: { title?: string; quizCode?: string; gradeThresholds?: Record<string, number> | null },
  syncTabs: Record<string, boolean>,
  tabPrefix: string
) {
  const tabs: Array<{ title: string; colCount: number; rows: Array<Array<string | number>> }> = [];
  const sorted = [...submissions].sort((a, b) => {
    const pctDiff = (Number(b.percentage) || 0) - (Number(a.percentage) || 0);
    if (pctDiff !== 0) return pctDiff;
    return String(a.student_name || "").localeCompare(String(b.student_name || ""));
  });

  if (syncTabs.gradebook !== false) {
    const header = [
      "#",
      "Student Name",
      "Class",
      "Seat / No.",
      "Status",
      "Score",
      "Total Marks",
      "Percentage (%)",
      "Grade",
      "Teacher Adj.",
      "Violations",
      "Duration (s)",
      "Submitted At (UTC)",
      "Submission ID",
    ];
    const rows: Array<Array<string | number>> = [header];
    sorted.forEach((sub, idx) => {
      const pct = Number(sub.percentage) || 0;
      rows.push([
        idx + 1,
        String(sub.student_name || "Candidate"),
        String(sub.student_class || ""),
        String(sub.candidate_number || ""),
        String(sub.status || "submitted"),
        roundMark(sub.score),
        roundMark(sub.total_marks),
        Number(pct.toFixed(1)),
        deriveGrade(pct, quizMeta.gradeThresholds),
        roundMark(sub.teacher_adjusted_marks),
        Number(sub.violations_count) || 0,
        Number(sub.duration_seconds) || 0,
        formatIsoDisplay(sub.submitted_at),
        String(sub.id || ""),
      ]);
    });
    tabs.push({
      title: sanitizeSheetTitle("Executive Gradebook", tabPrefix),
      colCount: header.length,
      rows,
    });
  }

  if (syncTabs.itemAnalysis) {
    const header = [
      "Q#",
      "Topic",
      "Style",
      "Max Marks",
      "Responses",
      "Mean Score",
      "Correct Rate (%)",
    ];
    const itemStats = new Map<
      string,
      { label: string; topic: string; style: string; maxMarks: number; count: number; earnedSum: number; correctCount: number }
    >();
    sorted.forEach((sub) => {
      const qResults = Array.isArray(sub.question_results) ? sub.question_results : [];
      qResults.forEach((qr: any, idx: number) => {
        const key = String(qr?.questionNumber || idx + 1);
        const existing = itemStats.get(key) || {
          label: `Q${key}`,
          topic: String(qr?.topic || "General"),
          style: String(qr?.questionStyle || qr?.questionType || ""),
          maxMarks: Number(qr?.maxMarks) || 0,
          count: 0,
          earnedSum: 0,
          correctCount: 0,
        };
        existing.count += 1;
        existing.earnedSum = roundMark(existing.earnedSum + roundMark(qr?.earnedMarks));
        if (qr?.isCorrect) existing.correctCount += 1;
        if (qr?.maxMarks) existing.maxMarks = Math.max(existing.maxMarks, Number(qr.maxMarks));
        itemStats.set(key, existing);
      });
    });
    const rows: Array<Array<string | number>> = [header];
    Array.from(itemStats.entries()).forEach(([_k, item]) => {
      const mean = item.count > 0 ? Number((item.earnedSum / item.count).toFixed(2)) : 0;
      const rate = item.count > 0 ? Number(((item.correctCount / item.count) * 100).toFixed(1)) : 0;
      rows.push([item.label, item.topic, item.style, item.maxMarks, item.count, mean, rate]);
    });
    tabs.push({
      title: sanitizeSheetTitle("Item Analysis", tabPrefix),
      colCount: header.length,
      rows,
    });
  }

  if (syncTabs.responseMatrix) {
    const qLabels: string[] = [];
    const seen = new Set<string>();
    sorted.forEach((sub) => {
      const qResults = Array.isArray(sub.question_results) ? sub.question_results : [];
      qResults.forEach((qr: any, idx: number) => {
        const label = `Q${qr?.questionNumber || idx + 1}`;
        if (!seen.has(label)) {
          seen.add(label);
          qLabels.push(label);
        }
      });
    });
    const header = ["Student Name", "Class", "Total Score", ...qLabels];
    const rows: Array<Array<string | number>> = [header];
    sorted.forEach((sub) => {
      const qResults = Array.isArray(sub.question_results) ? sub.question_results : [];
      const marksByLabel = new Map<string, number | string>();
      qResults.forEach((qr: any, idx: number) => {
        marksByLabel.set(`Q${qr?.questionNumber || idx + 1}`, roundMark(qr?.earnedMarks));
      });
      rows.push([
        String(sub.student_name || "Candidate"),
        String(sub.student_class || ""),
        roundMark(sub.score),
        ...qLabels.map((lbl) => marksByLabel.get(lbl) ?? ""),
      ]);
    });
    tabs.push({
      title: sanitizeSheetTitle("Response Matrix", tabPrefix),
      colCount: header.length,
      rows,
    });
  }

  if (syncTabs.writtenResponses) {
    const header = [
      "Student Name",
      "Class",
      "Q#",
      "Question Style",
      "Student Response",
      "Earned Marks",
      "Max Marks",
      "AI / Teacher Feedback",
      "Teacher Notes",
    ];
    const rows: Array<Array<string | number>> = [header];
    sorted.forEach((sub) => {
      const qResults = Array.isArray(sub.question_results) ? sub.question_results : [];
      qResults.forEach((qr: any, idx: number) => {
        const style = String(qr?.questionStyle || qr?.questionType || "");
        const isWritten = /structured|writing|essay|short|open|explain|describe/i.test(style) ||
          (typeof qr?.studentAnswer === "string" && qr.studentAnswer.length > 40);
        if (!isWritten) return;
        rows.push([
          String(sub.student_name || "Candidate"),
          String(sub.student_class || ""),
          `Q${qr?.questionNumber || idx + 1}`,
          style,
          stringifyAnswer(qr?.studentAnswer),
          roundMark(qr?.earnedMarks),
          roundMark(qr?.maxMarks),
          String(qr?.aiFeedback || ""),
          String(sub.teacher_notes || ""),
        ]);
      });
    });
    tabs.push({
      title: sanitizeSheetTitle("Written Responses", tabPrefix),
      colCount: header.length,
      rows,
    });
  }

  if (syncTabs.proctoringLog) {
    const header = [
      "Student Name",
      "Class",
      "Total Violations",
      "Strike #",
      "Type",
      "Severity",
      "Detail",
    ];
    const rows: Array<Array<string | number>> = [header];
    sorted.forEach((sub) => {
      const logs = Array.isArray(sub.proctoring_logs) ? sub.proctoring_logs : [];
      if (logs.length === 0) return;
      logs.forEach((log: any, idx: number) => {
        rows.push([
          String(sub.student_name || "Candidate"),
          String(sub.student_class || ""),
          Number(sub.violations_count) || logs.length,
          Number(log?.strike) || idx + 1,
          String(log?.type || ""),
          String(log?.severity || "warning"),
          String(log?.detail || log?.event || ""),
        ]);
      });
    });
    tabs.push({
      title: sanitizeSheetTitle("Proctoring Log", tabPrefix),
      colCount: header.length,
      rows,
    });
  }

  return tabs;
}

async function syncSingleLink(
  supabase: any,
  accessToken: string,
  link: any,
  publishedQuizzesCache: any[]
): Promise<{ rowCount: number }> {
  const spreadsheetId = String(link.spreadsheet_id || "").trim();
  if (!spreadsheetId) throw new Error("Missing spreadsheet_id");

  // 1. Load tombstones so deleted rows never come back in Sheets
  const { data: tombstoneRow } = await supabase
    .from("app_config")
    .select("value")
    .eq("key", "deleted_submission_ids")
    .maybeSingle();
  const tombstonedIds = new Set<string>(
    Array.isArray(tombstoneRow?.value) ? tombstoneRow.value.map((x: unknown) => String(x)) : []
  );

  // 2. Fetch live submissions for this exam (by quiz_id or quiz_code)
  const cleanCode = String(link.quiz_code || "").trim().toUpperCase();
  const { data: rowsById, error: subErr } = await supabase
    .from("quiz_submissions")
    .select(
      "id, quiz_id, quiz_code, quiz_title, subject, student_name, student_class, candidate_number, submitted_at, duration_seconds, score, total_marks, percentage, violations_count, proctoring_logs, raw_answers, question_results, topic_breakdown, status, teacher_adjusted_marks, teacher_notes"
    )
    .or(
      cleanCode
        ? `quiz_id.eq.${link.quiz_id},quiz_code.eq.${cleanCode}`
        : `quiz_id.eq.${link.quiz_id}`
    );

  if (subErr) throw new Error(`Failed to load quiz_submissions: ${subErr.message}`);

  const activeSubmissions = (rowsById || []).filter((r: any) => !tombstonedIds.has(String(r.id)));
  const matchedQuiz = publishedQuizzesCache.find(
    (q: any) => q?.id === link.quiz_id || String(q?.quizCode || "").toUpperCase() === cleanCode
  );
  const syncTabs = { ...DEFAULT_TABS, ...(link.sync_tabs || {}) };
  const builtTabs = buildTabsPayload(
    activeSubmissions,
    {
      title: matchedQuiz?.title || activeSubmissions[0]?.quiz_title || cleanCode,
      quizCode: cleanCode,
      gradeThresholds: matchedQuiz?.gradeThresholds || null,
    },
    syncTabs,
    link.tab_prefix || ""
  );

  // 3. Inspect target spreadsheet & create any missing tabs
  const meta = await googleSheetsRequest(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=spreadsheetId,properties.title,sheets(properties(sheetId,title))`
  );
  const existingSheets = new Map<string, number>();
  (meta?.sheets || []).forEach((s: any) => {
    if (s?.properties?.title !== undefined) {
      existingSheets.set(String(s.properties.title), Number(s.properties.sheetId));
    }
  });

  const missingTabs = builtTabs.filter((t) => !existingSheets.has(t.title));
  if (missingTabs.length > 0) {
    const addRes = await googleSheetsRequest(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          requests: missingTabs.map((t) => ({
            addSheet: {
              properties: {
                title: t.title,
                gridProperties: { frozenRowCount: 1 },
              },
            },
          })),
        }),
      }
    );

    const addedReplies = addRes?.replies || [];
    const formatRequests: any[] = [];
    addedReplies.forEach((rep: any, idx: number) => {
      const sheetId = rep?.addSheet?.properties?.sheetId;
      const tab = missingTabs[idx];
      if (sheetId !== undefined && tab) {
        formatRequests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: 0,
              endColumnIndex: tab.colCount,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 0.06, green: 0.3, blue: 0.51 },
                textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
              },
            },
            fields: "userEnteredFormat(backgroundColor,textFormat)",
          },
        });
      }
    });

    if (formatRequests.length > 0) {
      await googleSheetsRequest(
        accessToken,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
        {
          method: "POST",
          body: JSON.stringify({ requests: formatRequests }),
        }
      );
    }
  }

  // 4. Clear ONLY TestMaker managed columns (preserving custom teacher columns to the right)
  const clearRanges = builtTabs.map(
    (t) => `${escapeSheetTitleForA1(t.title)}!A1:${columnIndexToLetter(t.colCount)}`
  );
  if (clearRanges.length > 0) {
    await googleSheetsRequest(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchClear`,
      {
        method: "POST",
        body: JSON.stringify({ ranges: clearRanges }),
      }
    );
  }

  // 5. Write fresh rows in one batchUpdate
  const dataToWrite = builtTabs.map((t) => ({
    range: `${escapeSheetTitleForA1(t.title)}!A1`,
    majorDimension: "ROWS",
    values: t.rows,
  }));
  if (dataToWrite.length > 0) {
    await googleSheetsRequest(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "USER_ENTERED",
          data: dataToWrite,
        }),
      }
    );
  }

  return { rowCount: activeSubmissions.length };
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "flush_dirty");

    const sa = getServiceAccountConfig();
    if (action === "get_bot_email") {
      if (!sa) {
        return jsonResponse({ configured: false, botEmail: null });
      }
      return jsonResponse({ configured: true, botEmail: sa.client_email });
    }

    if (!sa) {
      return jsonResponse(
        {
          ok: false,
          configured: false,
          error:
            "Google Service Account secret (GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON) is not configured in Supabase Edge Function Secrets.",
        },
        200
      );
    }

    const accessToken = await getGoogleAccessToken(sa);

    if (action === "test_connection") {
      const spreadsheetId = String(body?.spreadsheetId || "").trim();
      if (!spreadsheetId) {
        return jsonResponse({ ok: false, error: "Please provide a valid Google Sheet URL or ID." }, 400);
      }
      try {
        const meta = await googleSheetsRequest(
          accessToken,
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=spreadsheetId,properties.title,sheets(properties(title))`
        );
        return jsonResponse({
          ok: true,
          spreadsheetId: meta.spreadsheetId,
          title: meta?.properties?.title || "Untitled Spreadsheet",
          botEmail: sa.client_email,
        });
      } catch (err: any) {
        const msg = String(err?.message || err);
        const hint = msg.includes("403") || msg.includes("404")
          ? `Share this Google Sheet with ${sa.client_email} as Editor, then try again.`
          : msg;
        return jsonResponse({ ok: false, error: hint, botEmail: sa.client_email }, 200);
      }
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_ANON_KEY") || "";
    const supabase = createClient(supabaseUrl, supabaseKey);

    const { data: pubRow } = await supabase
      .from("app_config")
      .select("value")
      .eq("key", "published_quizzes")
      .maybeSingle();
    const publishedQuizzesCache = Array.isArray(pubRow?.value) ? pubRow.value : [];

    if (action === "sync_quiz") {
      const quizId = String(body?.quizId || "").trim();
      if (!quizId) {
        return jsonResponse({ ok: false, error: "quizId is required" }, 400);
      }

      const { data: link, error: linkErr } = await supabase
        .from("quiz_sheet_links")
        .select("*")
        .eq("quiz_id", quizId)
        .maybeSingle();

      if (linkErr) {
        return jsonResponse({ ok: false, error: linkErr.message }, 500);
      }
      if (!link) {
        return jsonResponse({ ok: false, error: "No Google Sheet is linked to this exam yet." }, 404);
      }

      await supabase
        .from("quiz_sheet_links")
        .update({ syncing_since: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", link.id);

      try {
        const { rowCount } = await syncSingleLink(supabase, accessToken, link, publishedQuizzesCache);
        const syncedAt = new Date().toISOString();
        await supabase
          .from("quiz_sheet_links")
          .update({
            needs_sync: false,
            syncing_since: null,
            last_synced_at: syncedAt,
            last_synced_row_count: rowCount,
            last_error: null,
            updated_at: syncedAt,
          })
          .eq("id", link.id);

        return jsonResponse({ ok: true, rowCount, syncedAt });
      } catch (err: any) {
        const errMsg = String(err?.message || err);
        const friendly =
          errMsg.includes("403") || errMsg.includes("404")
            ? `Permission denied — make sure the Sheet is shared with ${sa.client_email} as Editor.`
            : errMsg;
        await supabase
          .from("quiz_sheet_links")
          .update({
            syncing_since: null,
            last_error: friendly,
            updated_at: new Date().toISOString(),
          })
          .eq("id", link.id);
        return jsonResponse({ ok: false, error: friendly }, 200);
      }
    }

    if (action === "flush_dirty") {
      const staleLockCutoff = new Date(Date.now() - 2 * 60_000).toISOString();
      const { data: dirtyLinks, error: dirtyErr } = await supabase
        .from("quiz_sheet_links")
        .select("*")
        .eq("enabled", true)
        .eq("needs_sync", true)
        .order("last_dirty_at", { ascending: true })
        .limit(5);

      if (dirtyErr) {
        return jsonResponse({ ok: false, error: dirtyErr.message }, 500);
      }

      const candidates = (dirtyLinks || []).filter(
        (l: any) => !l.syncing_since || l.syncing_since < staleLockCutoff
      );
      const results: Array<{ quizId: string; ok: boolean; rowCount?: number; error?: string }> = [];

      for (const link of candidates) {
        await supabase
          .from("quiz_sheet_links")
          .update({ syncing_since: new Date().toISOString() })
          .eq("id", link.id);
        try {
          const { rowCount } = await syncSingleLink(supabase, accessToken, link, publishedQuizzesCache);
          const syncedAt = new Date().toISOString();
          await supabase
            .from("quiz_sheet_links")
            .update({
              needs_sync: false,
              syncing_since: null,
              last_synced_at: syncedAt,
              last_synced_row_count: rowCount,
              last_error: null,
              updated_at: syncedAt,
            })
            .eq("id", link.id);
          results.push({ quizId: link.quiz_id, ok: true, rowCount });
        } catch (err: any) {
          const errMsg = String(err?.message || err);
          await supabase
            .from("quiz_sheet_links")
            .update({
              syncing_since: null,
              last_error: errMsg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", link.id);
          results.push({ quizId: link.quiz_id, ok: false, error: errMsg });
        }
      }

      return jsonResponse({ ok: true, processed: results.length, results });
    }

    return jsonResponse({ ok: false, error: `Unknown action: ${action}` }, 400);
  } catch (err: any) {
    console.error("sync-google-sheet error:", err);
    return jsonResponse({ ok: false, error: err?.message || "Unexpected error" }, 500);
  }
});
