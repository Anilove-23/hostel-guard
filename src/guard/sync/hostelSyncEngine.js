/**
 * guard/sync/hostelSyncEngine.js
 *
 * Offline-first sync engine for the Hostel Guard Terminal.
 * Mirrors syncEngine.js but targets /api/guard/hostel-* endpoints
 * and uses hostel_outpasses / hostel_action_logs Dexie tables.
 */

import { apiFetch } from '../../utils/api.js';
import {
  replaceHostelOutpassCache,
  upsertHostelOutpassCache,
  getPendingHostelLogs,
  getUnresolvedHostelLogCount,
  markHostelLogsSyncing,
  markHostelLogsSynced,
  markHostelLogFailed,
  markHostelLogRejected,
} from '../db/queries.js';

const SYNC_INTERVAL_MS = 30_000;
const LAST_HOSTEL_SYNC_KEY = 'hostel_guard_last_sync_at';

let _onHostelOutpassesUpdated = null;
let _syncIntervalId = null;
let _initialized = false;
let _isFlushing = false;

// ─── Pull Hostel Outpasses ──────────────────────────────────

export async function pullHostelOutpasses() {
  if (!navigator.onLine) return;
  try {
    const lastSync = localStorage.getItem(LAST_HOSTEL_SYNC_KEY);
    const url = lastSync && /^\d+$/.test(lastSync)
      ? `/api/guard/hostel-monitor?cursor=${encodeURIComponent(lastSync)}`
      : '/api/guard/hostel-monitor';

    const result = await apiFetch(url);

    const payload = result?.data || result;
    const isDelta = Boolean(payload?.delta);
    const syncCursor = payload?.sync_cursor;

    const rawList = Array.isArray(result)
      ? result
      : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.outpasses)
      ? payload.outpasses
      : Array.isArray(result?.outpasses)
      ? result.outpasses
      : [];

    if (isDelta) {
      await upsertHostelOutpassCache(rawList);
    } else {
      const activeApproved = rawList.filter(
        (o) => o.outp_status === 'Approved' && (o.is_active === true || o.is_active === 'true' || o.is_active === 1)
      );
      await replaceHostelOutpassCache(activeApproved);
      let nextPage = payload?.next_page;
      let hasMore = payload?.has_more;
      while (hasMore) {
        if (!nextPage) throw new Error('Incomplete hostel snapshot');
        const pageResult = await apiFetch(`/api/guard/hostel-monitor?page_after=${encodeURIComponent(nextPage)}&snapshot_cursor=${encodeURIComponent(syncCursor)}`);
        const pagePayload = pageResult?.data || pageResult;
        const pageRows = pagePayload?.data;
        if (!Array.isArray(pageRows) || pageRows.length === 0) throw new Error('Incomplete hostel snapshot');
        await upsertHostelOutpassCache(pageRows);
        if (pagePayload.has_more && (!pagePayload.next_page || pagePayload.next_page <= nextPage)) throw new Error('Hostel snapshot cursor did not advance');
        nextPage = pagePayload.next_page;
        hasMore = pagePayload.has_more;
      }
    }

    if (!/^\d+$/.test(String(syncCursor))) throw new Error('Server sync cursor missing');
    localStorage.setItem(LAST_HOSTEL_SYNC_KEY, String(syncCursor));
    _onHostelOutpassesUpdated?.();
    if (isDelta && payload?.has_more && String(syncCursor) !== lastSync) {
      await pullHostelOutpasses();
    }
  } catch (err) {
    console.warn('[HostelSyncEngine] pullHostelOutpasses failed:', err.message);
  }
}

// ─── Flush Hostel Queue ─────────────────────────────────────

export async function flushHostelOfflineQueue() {
  if (!navigator.onLine) return;
  if (_isFlushing) return;

  const pendingLogs = await getPendingHostelLogs();
  if (pendingLogs.length === 0) return;

  _isFlushing = true;

  try {
    const CHUNK_SIZE = 500;
    for (let i = 0; i < pendingLogs.length; i += CHUNK_SIZE) {
      const chunk = pendingLogs.slice(i, i + CHUNK_SIZE);
      const chunkIds = chunk.map((l) => l.id);

      await markHostelLogsSyncing(chunkIds);

      const response = await apiFetch('/api/guard/hostel-sync-logs', {
        method: 'POST',
        body: JSON.stringify({ logs: chunk }),
      });

      const responseData = response?.data || response;
      if (!Array.isArray(responseData?.synced_ids) || !Array.isArray(responseData?.failed_ids)) {
        throw new Error('Invalid sync response');
      }
      const syncedIds = responseData.synced_ids.filter(id => chunkIds.includes(id));
      const failedIds = responseData.failed_ids.filter(id => chunkIds.includes(id));
      const conflictReasons = new Map((responseData.conflicts || []).map(conflict => [conflict.id, conflict.reason]));

      if (syncedIds.length > 0) {
        await markHostelLogsSynced(syncedIds);
      }
      if (failedIds.length > 0) {
        for (const id of failedIds) await markHostelLogRejected(id, conflictReasons.get(id) || 'SERVER_REJECTED');
      }
      for (const id of chunkIds.filter(id => !syncedIds.includes(id) && !failedIds.includes(id))) {
        await markHostelLogFailed(id, 'MISSING_SERVER_ACK');
      }
    }
  } catch (err) {
    console.warn('[HostelSyncEngine] flushHostelOfflineQueue failed:', err.message);
    const allIds = pendingLogs.map((l) => l.id);
    for (const id of allIds) await markHostelLogFailed(id);
  } finally {
    _isFlushing = false;
  }
}

// ─── Flush then Pull ───────────────────────────────────────

async function hostelFlushThenPullUnlocked() {
  await flushHostelOfflineQueue();

  const remaining = await getUnresolvedHostelLogCount();
  if (remaining > 0) {
    console.warn(`[HostelSyncEngine] ${remaining} log(s) still unsynced — skipping pull.`);
    _onHostelOutpassesUpdated?.();
    return;
  }

  await pullHostelOutpasses();
}

export async function hostelFlushThenPull() {
  if (navigator.locks?.request) {
    return navigator.locks.request('hostel-gate-sync', hostelFlushThenPullUnlocked);
  }
  return hostelFlushThenPullUnlocked();
}

// ─── Init / Teardown ───────────────────────────────────────

export function initHostelSyncEngine(onHostelOutpassesUpdated) {
  _onHostelOutpassesUpdated = onHostelOutpassesUpdated;

  if (_initialized) {
    if (!_syncIntervalId) {
      hostelFlushThenPull();
      _syncIntervalId = setInterval(hostelFlushThenPull, SYNC_INTERVAL_MS);
    }
    return;
  }

  _initialized = true;
  hostelFlushThenPull();
  _syncIntervalId = setInterval(hostelFlushThenPull, SYNC_INTERVAL_MS);

  window.addEventListener('online', () => {
    console.log('[HostelSyncEngine] Back online — flushing + pulling.');
    hostelFlushThenPull();
  });

  console.log('[HostelSyncEngine] Initialized.');
}

export function destroyHostelSyncEngine() {
  clearInterval(_syncIntervalId);
  _syncIntervalId = null;
  _onHostelOutpassesUpdated = null;
  console.log('[HostelSyncEngine] Destroyed.');
}

export { flushHostelOfflineQueue as flushHostelQueue };
