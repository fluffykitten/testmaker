import { supabase } from '../lib/supabase';
import {
  DEFAULT_SHEET_SYNC_TABS,
  extractSpreadsheetId,
  normalizeSpreadsheetUrl,
  type QuizSheetLink,
  type QuizSheetSyncTabs,
} from '../lib/googleSheetsSyncUtils';

function mapRowToLink(row: any): QuizSheetLink {
  return {
    id: String(row.id),
    quizId: String(row.quiz_id),
    quizCode: String(row.quiz_code || ''),
    spreadsheetId: String(row.spreadsheet_id),
    spreadsheetUrl: String(row.spreadsheet_url),
    tabPrefix: String(row.tab_prefix || ''),
    syncTabs: {
      ...DEFAULT_SHEET_SYNC_TABS,
      ...(row.sync_tabs || {}),
      gradebook: true,
    },
    enabled: row.enabled !== false,
    needsSync: row.needs_sync === true,
    lastDirtyAt: row.last_dirty_at || null,
    lastSyncedAt: row.last_synced_at || null,
    lastSyncedRowCount:
      typeof row.last_synced_row_count === 'number' ? row.last_synced_row_count : null,
    lastError: row.last_error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getSheetBotEmail(): Promise<{
  configured: boolean;
  botEmail: string | null;
  error?: string;
}> {
  try {
    const { data, error } = await supabase.functions.invoke('sync-google-sheet', {
      body: { action: 'get_bot_email' },
    });
    if (error) {
      return { configured: false, botEmail: null, error: error.message };
    }
    return {
      configured: Boolean(data?.configured),
      botEmail: data?.botEmail || null,
    };
  } catch (err: any) {
    return {
      configured: false,
      botEmail: null,
      error: err?.message || 'Edge Function unavailable',
    };
  }
}

export async function getQuizSheetLink(quizId: string): Promise<QuizSheetLink | null> {
  if (!quizId) return null;
  try {
    const { data, error } = await (supabase.from('quiz_sheet_links' as any) as any)
      .select('*')
      .eq('quiz_id', quizId)
      .maybeSingle();
    if (error || !data) return null;
    return mapRowToLink(data);
  } catch {
    return null;
  }
}

export async function upsertQuizSheetLink(input: {
  quizId: string;
  quizCode: string;
  spreadsheetUrlOrId: string;
  tabPrefix?: string;
  syncTabs?: Partial<QuizSheetSyncTabs>;
  enabled?: boolean;
}): Promise<{ link?: QuizSheetLink; error?: string }> {
  const spreadsheetId = extractSpreadsheetId(input.spreadsheetUrlOrId);
  if (!spreadsheetId) {
    return { error: 'Invalid Google Sheet URL or ID. Paste the full docs.google.com/spreadsheets/d/... link.' };
  }

  const spreadsheetUrl = normalizeSpreadsheetUrl(input.spreadsheetUrlOrId, spreadsheetId);
  const syncTabs: QuizSheetSyncTabs = {
    ...DEFAULT_SHEET_SYNC_TABS,
    ...(input.syncTabs || {}),
    gradebook: true,
  };

  try {
    const { data, error } = await (supabase.from('quiz_sheet_links' as any) as any)
      .upsert(
        {
          quiz_id: input.quizId,
          quiz_code: (input.quizCode || '').trim().toUpperCase(),
          spreadsheet_id: spreadsheetId,
          spreadsheet_url: spreadsheetUrl,
          tab_prefix: (input.tabPrefix || '').trim(),
          sync_tabs: syncTabs,
          enabled: input.enabled !== false,
          needs_sync: true,
          last_dirty_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'quiz_id' }
      )
      .select('*')
      .single();

    if (error) {
      return { error: error.message };
    }
    return { link: mapRowToLink(data) };
  } catch (err: any) {
    return { error: err?.message || 'Failed to save Google Sheet link.' };
  }
}

export async function disconnectQuizSheetLink(quizId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await (supabase.from('quiz_sheet_links' as any) as any)
      .delete()
      .eq('quiz_id', quizId);
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to disconnect Google Sheet.' };
  }
}

export async function testGoogleSheetAccess(spreadsheetUrlOrId: string): Promise<{
  ok: boolean;
  title?: string;
  spreadsheetId?: string;
  botEmail?: string;
  error?: string;
}> {
  const spreadsheetId = extractSpreadsheetId(spreadsheetUrlOrId);
  if (!spreadsheetId) {
    return { ok: false, error: 'Please paste a valid Google Sheet URL or Spreadsheet ID.' };
  }
  try {
    const { data, error } = await supabase.functions.invoke('sync-google-sheet', {
      body: { action: 'test_connection', spreadsheetId },
    });
    if (error) {
      return { ok: false, error: error.message };
    }
    return {
      ok: Boolean(data?.ok),
      title: data?.title,
      spreadsheetId: data?.spreadsheetId || spreadsheetId,
      botEmail: data?.botEmail,
      error: data?.error,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to test Google Sheet connection.' };
  }
}

export async function triggerGoogleSheetSync(quizId: string): Promise<{
  ok: boolean;
  rowCount?: number;
  syncedAt?: string;
  error?: string;
}> {
  try {
    const { data, error } = await supabase.functions.invoke('sync-google-sheet', {
      body: { action: 'sync_quiz', quizId },
    });
    if (error) {
      return { ok: false, error: error.message };
    }
    return {
      ok: Boolean(data?.ok),
      rowCount: typeof data?.rowCount === 'number' ? data.rowCount : undefined,
      syncedAt: data?.syncedAt,
      error: data?.error,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to invoke sync-google-sheet function.' };
  }
}
