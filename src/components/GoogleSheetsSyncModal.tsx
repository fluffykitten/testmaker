import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import {
  DEFAULT_SHEET_SYNC_TABS,
  extractSpreadsheetId,
  type QuizSheetLink,
  type QuizSheetSyncTabs,
} from '../lib/googleSheetsSyncUtils';
import {
  disconnectQuizSheetLink,
  getQuizSheetLink,
  getSheetBotEmail,
  testGoogleSheetAccess,
  triggerGoogleSheetSync,
  upsertQuizSheetLink,
} from '../services/googleSheetsSyncService';
import './GoogleSheetsSyncModal.css';

interface GoogleSheetsSyncModalProps {
  isOpen: boolean;
  quizId: string;
  quizCode: string;
  quizTitle: string;
  existingLink: QuizSheetLink | null;
  onLinkUpdated: (link: QuizSheetLink | null) => void;
  onClose: () => void;
}

export function GoogleSheetsSyncModal({
  isOpen,
  quizId,
  quizCode,
  quizTitle,
  existingLink,
  onLinkUpdated,
  onClose,
}: GoogleSheetsSyncModalProps) {
  const backdropDismiss = useBackdropDismiss(onClose);

  const [botEmail, setBotEmail] = useState<string | null>(null);
  const [isBotConfigured, setIsBotConfigured] = useState<boolean>(true);
  const [botStatusError, setBotStatusError] = useState<string | null>(null);
  const [copiedBotEmail, setCopiedBotEmail] = useState<boolean>(false);

  const [sheetUrlInput, setSheetUrlInput] = useState<string>('');
  const [tabPrefixInput, setTabPrefixInput] = useState<string>('');
  const [syncTabs, setSyncTabs] = useState<QuizSheetSyncTabs>({ ...DEFAULT_SHEET_SYNC_TABS });
  const [enabled, setEnabled] = useState<boolean>(true);

  const [isTesting, setIsTesting] = useState<boolean>(false);
  const [isSavingAndSyncing, setIsSavingAndSyncing] = useState<boolean>(false);
  const [isSyncingNow, setIsSyncingNow] = useState<boolean>(false);
  const [isDisconnecting, setIsDisconnecting] = useState<boolean>(false);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSheetUrlInput(existingLink?.spreadsheetUrl || '');
    setTabPrefixInput(existingLink?.tabPrefix || '');
    setSyncTabs(existingLink?.syncTabs ? { ...existingLink.syncTabs, gradebook: true } : { ...DEFAULT_SHEET_SYNC_TABS });
    setEnabled(existingLink ? existingLink.enabled : true);
    setFeedback(null);
    setCopiedBotEmail(false);

    let cancelled = false;
    getSheetBotEmail().then((res) => {
      if (cancelled) return;
      setIsBotConfigured(res.configured);
      setBotEmail(res.botEmail);
      setBotStatusError(res.error || null);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, existingLink]);

  if (!isOpen) return null;

  const handleCopyBotEmail = async () => {
    if (!botEmail) return;
    try {
      await navigator.clipboard.writeText(botEmail);
      setCopiedBotEmail(true);
      setTimeout(() => setCopiedBotEmail(false), 2000);
    } catch {
      setFeedback({ type: 'info', text: `Copy this bot email manually: ${botEmail}` });
    }
  };

  const handleTestConnection = async () => {
    if (!extractSpreadsheetId(sheetUrlInput)) {
      setFeedback({ type: 'error', text: 'Paste a valid Google Sheet URL (docs.google.com/spreadsheets/d/...) first.' });
      return;
    }
    setIsTesting(true);
    setFeedback(null);
    try {
      const res = await testGoogleSheetAccess(sheetUrlInput);
      if (res.ok) {
        setFeedback({ type: 'success', text: `Connected to "${res.title || 'Google Sheet'}" successfully!` });
      } else {
        setFeedback({ type: 'error', text: res.error || 'Could not access this Google Sheet.' });
      }
    } finally {
      setIsTesting(false);
    }
  };

  const handleSaveAndSync = async () => {
    if (!extractSpreadsheetId(sheetUrlInput)) {
      setFeedback({ type: 'error', text: 'Paste a valid Google Sheet URL (docs.google.com/spreadsheets/d/...) first.' });
      return;
    }
    setIsSavingAndSyncing(true);
    setFeedback(null);
    try {
      const saved = await upsertQuizSheetLink({
        quizId,
        quizCode,
        spreadsheetUrlOrId: sheetUrlInput,
        tabPrefix: tabPrefixInput,
        syncTabs,
        enabled,
      });
      if (saved.error || !saved.link) {
        setFeedback({ type: 'error', text: saved.error || 'Failed to save link.' });
        return;
      }

      onLinkUpdated(saved.link);
      const syncRes = await triggerGoogleSheetSync(quizId);
      const refreshed = await getQuizSheetLink(quizId);
      if (refreshed) onLinkUpdated(refreshed);

      if (syncRes.ok) {
        setFeedback({
          type: 'success',
          text: `Saved & synced ${syncRes.rowCount ?? 0} submission(s) to Google Sheets!`,
        });
      } else {
        setFeedback({
          type: 'error',
          text: syncRes.error || 'Link saved, but initial sync failed. Share the Sheet with the bot email and click Sync Now.',
        });
      }
    } finally {
      setIsSavingAndSyncing(false);
    }
  };

  const handleSyncNow = async () => {
    if (!existingLink) return;
    setIsSyncingNow(true);
    setFeedback(null);
    try {
      const syncRes = await triggerGoogleSheetSync(quizId);
      const refreshed = await getQuizSheetLink(quizId);
      if (refreshed) onLinkUpdated(refreshed);

      if (syncRes.ok) {
        setFeedback({
          type: 'success',
          text: `Synced ${syncRes.rowCount ?? 0} submission(s) cleanly.`,
        });
      } else {
        setFeedback({ type: 'error', text: syncRes.error || 'Sync failed.' });
      }
    } finally {
      setIsSyncingNow(false);
    }
  };

  const handleDisconnect = async () => {
    if (!existingLink) return;
    setIsDisconnecting(true);
    setFeedback(null);
    try {
      const res = await disconnectQuizSheetLink(quizId);
      if (res.ok) {
        onLinkUpdated(null);
        setSheetUrlInput('');
        setTabPrefixInput('');
        setSyncTabs({ ...DEFAULT_SHEET_SYNC_TABS });
        setFeedback({ type: 'info', text: 'Google Sheet disconnected. Existing data in your Sheet was kept.' });
      } else {
        setFeedback({ type: 'error', text: res.error || 'Failed to disconnect.' });
      }
    } finally {
      setIsDisconnecting(false);
    }
  };

  const toggleTab = (key: keyof QuizSheetSyncTabs) => {
    if (key === 'gradebook') return;
    setSyncTabs((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const formattedLastSync = existingLink?.lastSyncedAt
    ? new Date(existingLink.lastSyncedAt).toLocaleString()
    : 'Not synced yet';

  return createPortal(
    <div
      className="gs-modal-overlay"
      onMouseDown={backdropDismiss.onMouseDown}
      onClick={backdropDismiss.onClick}
    >
      <div className="gs-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="gs-modal-header">
          <div>
            <h3>📊 Live Google Sheets Sync</h3>
            <p className="gs-modal-subtitle">
              {quizTitle} ({quizCode}) · Auto-updates on new submissions, mark edits &amp; MCQ regrades
            </p>
          </div>
          <button type="button" className="gs-modal-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="gs-modal-body">
          {/* Existing Sync Status Banner */}
          {existingLink && (
            <div className={`gs-status-banner ${existingLink.lastError ? 'is-error' : 'is-linked'}`}>
              <div>
                <strong>
                  {existingLink.lastError
                    ? '⚠️ Last Sync Error'
                    : existingLink.needsSync
                      ? '🔄 Sync Pending'
                      : '🟢 Connected & Live'}
                </strong>
                <div className="gs-status-meta">
                  Last synced: {formattedLastSync}
                  {typeof existingLink.lastSyncedRowCount === 'number'
                    ? ` · ${existingLink.lastSyncedRowCount} row(s)`
                    : ''}
                </div>
                {existingLink.lastError && <div className="gs-status-err">{existingLink.lastError}</div>}
              </div>
              <div className="gs-status-actions">
                <a
                  href={existingLink.spreadsheetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="gs-btn gs-btn-ghost"
                >
                  ↗ Open Sheet
                </a>
                <button
                  type="button"
                  className="gs-btn gs-btn-primary"
                  onClick={handleSyncNow}
                  disabled={isSyncingNow}
                >
                  {isSyncingNow ? 'Syncing...' : '↻ Sync Now'}
                </button>
              </div>
            </div>
          )}

          {/* Step 1: Service Account Email */}
          <div className="gs-step-box">
            <div className="gs-step-title">1. Share your Google Sheet with TestMaker Bot (Editor)</div>
            {isBotConfigured && botEmail ? (
              <div className="gs-bot-row">
                <code className="gs-bot-email">{botEmail}</code>
                <button type="button" className="gs-btn gs-btn-secondary" onClick={handleCopyBotEmail}>
                  {copiedBotEmail ? '✓ Copied' : '📋 Copy Bot Email'}
                </button>
              </div>
            ) : (
              <div className="gs-warning-box">
                ⚠️ Google Service Account secret (<code>GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON</code>) is not configured yet in Supabase Edge Function Secrets.
                {botStatusError ? ` (${botStatusError})` : ''}
              </div>
            )}
          </div>

          {/* Step 2: Sheet URL & Optional Prefix */}
          <div className="gs-step-box">
            <label className="gs-step-title" htmlFor="gs-sheet-url">
              2. Paste Google Sheet URL
            </label>
            <div className="gs-url-row">
              <input
                id="gs-sheet-url"
                type="text"
                className="gs-input"
                placeholder="https://docs.google.com/spreadsheets/d/..."
                value={sheetUrlInput}
                onChange={(e) => setSheetUrlInput(e.target.value)}
              />
              <button
                type="button"
                className="gs-btn gs-btn-secondary"
                onClick={handleTestConnection}
                disabled={isTesting || !sheetUrlInput.trim()}
              >
                {isTesting ? 'Testing...' : 'Test Access'}
              </button>
            </div>

            <div className="gs-prefix-row">
              <div>
                <label className="gs-label-sm" htmlFor="gs-tab-prefix">
                  Optional Tab Prefix (for shared master workbooks)
                </label>
                <input
                  id="gs-tab-prefix"
                  type="text"
                  className="gs-input"
                  placeholder="e.g. G12 English (leave blank for dedicated Sheet)"
                  value={tabPrefixInput}
                  onChange={(e) => setTabPrefixInput(e.target.value)}
                />
              </div>
              <label className="gs-toggle-label">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                Auto-sync enabled
              </label>
            </div>
          </div>

          {/* Step 3: Tabs Selection */}
          <div className="gs-step-box">
            <div className="gs-step-title">3. Tabs to Sync (Teacher columns to the right are preserved)</div>
            <div className="gs-tabs-grid">
              <label className="gs-tab-check is-locked">
                <input type="checkbox" checked readOnly disabled />
                <span>Executive Gradebook (Always on · Cols A–N)</span>
              </label>
              <label className="gs-tab-check">
                <input
                  type="checkbox"
                  checked={syncTabs.itemAnalysis}
                  onChange={() => toggleTab('itemAnalysis')}
                />
                <span>Item Analysis</span>
              </label>
              <label className="gs-tab-check">
                <input
                  type="checkbox"
                  checked={syncTabs.responseMatrix}
                  onChange={() => toggleTab('responseMatrix')}
                />
                <span>Response Matrix</span>
              </label>
              <label className="gs-tab-check">
                <input
                  type="checkbox"
                  checked={syncTabs.writtenResponses}
                  onChange={() => toggleTab('writtenResponses')}
                />
                <span>Written Responses</span>
              </label>
              <label className="gs-tab-check">
                <input
                  type="checkbox"
                  checked={syncTabs.proctoringLog}
                  onChange={() => toggleTab('proctoringLog')}
                />
                <span>Proctoring Log</span>
              </label>
            </div>
          </div>

          {feedback && (
            <div className={`gs-feedback is-${feedback.type}`}>
              {feedback.text}
            </div>
          )}
        </div>

        <div className="gs-modal-footer">
          {existingLink ? (
            <button
              type="button"
              className="gs-btn gs-btn-danger"
              onClick={handleDisconnect}
              disabled={isDisconnecting}
            >
              {isDisconnecting ? 'Disconnecting...' : 'Disconnect Sheet'}
            </button>
          ) : (
            <span />
          )}

          <div className="gs-footer-right">
            <button type="button" className="gs-btn gs-btn-ghost" onClick={onClose}>
              Close
            </button>
            <button
              type="button"
              className="gs-btn gs-btn-primary"
              onClick={handleSaveAndSync}
              disabled={isSavingAndSyncing || !sheetUrlInput.trim()}
            >
              {isSavingAndSyncing ? 'Saving & Syncing...' : existingLink ? 'Save & Sync Now' : 'Connect & Sync Now'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
