/**
 * Audit handlers (sidebar-facing)
 *
 * The sidebar reads from these to render the Activity panel. The actual
 * audit log lives in policy/audit.ts; this
 * module just adapts it to Harbor's internal `registerHandler`
 * mechanism so the sidebar can `browserAPI.runtime.sendMessage` for
 * records.
 */

import { registerHandler } from './types';
import { Audit } from '../policy/audit';

export function registerAuditHandlers(): void {
  registerHandler('audit.query', (message, _sender, sendResponse) => {
    const filters = (message as { filters?: Parameters<typeof Audit.query>[0] }).filters || {};
    try {
      const records = Audit.query(filters);
      sendResponse({ ok: true, records });
    } catch (e) {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return false;
  });

  registerHandler('audit.summarize', (message, _sender, sendResponse) => {
    const sinceMs = (message as { sinceMs?: number }).sinceMs;
    try {
      sendResponse({ ok: true, summary: Audit.summarize({ sinceMs }) });
    } catch (e) {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return false;
  });

}
