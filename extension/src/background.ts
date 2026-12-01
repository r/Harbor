/**
 * Harbor Extension - Background Script
 *
 * Main entry point for the extension's background service worker.
 * Initializes all modules and sets up message routing.
 */

import { browserAPI, getBrowserName, isSafari, isServiceWorker, serviceWorkerLifecycle, getFeatureSummary } from './browser-compat';
import { initializePolicyStore } from './policy/store';
import { initializeBridgeClient } from './llm/bridge-client';
import { rpcRequest, isNativeBridgeReady } from './llm/native-bridge';
import { initializeMcpHost, callTool } from './mcp/host';
import { cleanupExpiredGrants } from './policy/permissions';
import { initializeExtensionApi } from './extension-api';
import { initializeRouter } from './agents/background-router';
import { initializeHandlers } from './handlers';
import { initializePageApi } from './page-api/background';
import { initializeAgentTabs } from './handlers/agent-tabs-handlers';

console.log(`[Harbor] Extension starting on ${getBrowserName()}...`);
console.log('[Harbor] Browser features:', getFeatureSummary());

// =============================================================================
// Service Worker Lifecycle (Chrome MV3)
// =============================================================================

serviceWorkerLifecycle.onStartup(() => {
  console.log('[Harbor] Service worker startup - restoring state...');
  initializeBridgeClient();
});

serviceWorkerLifecycle.onInstalled((details) => {
  console.log(`[Harbor] Extension ${details.reason}${details.previousVersion ? ` from ${details.previousVersion}` : ''}`);
  if (details.reason === 'install') {
    console.log('[Harbor] First install - initializing...');
  } else if (details.reason === 'update') {
    console.log('[Harbor] Extension updated');
  }
});

serviceWorkerLifecycle.onSuspend(() => {
  console.log('[Harbor] Service worker suspending - saving state...');
});

// =============================================================================
// Module Initialization
// =============================================================================

initializePolicyStore();
initializeBridgeClient();
initializeMcpHost();
initializeExtensionApi();
initializeRouter();
initializePageApi();
initializeAgentTabs();
cleanupExpiredGrants();

// Register all message handlers
initializeHandlers();

// =============================================================================
// Safari: register injected.js as a main-world content script at runtime
// =============================================================================
//
// Firefox and Chrome declare this directly in the manifest
// ("world": "MAIN" in manifest.json / manifest.chrome.json's own
// content_scripts entry for dist/page-api/injected.js). Whether
// Safari 17.5 (this extension's floor, browser_specific_settings.safari.
// strict_min_version) accepts that manifest key for a declarative content
// script isn't something this checkout can verify: there's no Safari to
// test against here, and the fallback the maintainer settled on doesn't
// need an answer either way. So Safari never declares injected.js in
// manifest.safari.json's content_scripts (nor in web_accessible_resources,
// which a programmatically registered script doesn't need) — it's
// registered the way documented to work since Safari 16.4,
// scripting.registerContentScripts with world: "MAIN", here instead.
// `matches` is exactly manifest.safari.json's own host_permissions, not
// wider: Safari may reject the whole registration if it asks for a host
// the manifest never requested, which would leave Safari with no page
// API at all rather than a merely narrower one. Unverified at runtime —
// there's no Safari here to confirm Safari accepts even this.
if (isSafari()) {
  const INJECTED_MAIN_WORLD_SCRIPT_ID = 'harbor-injected-main-world';
  void browserAPI.scripting?.registerContentScripts?.([
    {
      id: INJECTED_MAIN_WORLD_SCRIPT_ID,
      js: ['page-api/injected.js'],
      matches: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: false,
    },
  ]).catch((err: unknown) => {
    // A service worker/background restart re-runs this module; Safari
    // rejects re-registering the same id rather than no-oping, which
    // isn't a failure worth logging.
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes(INJECTED_MAIN_WORLD_SCRIPT_ID)) {
      console.error('[Harbor:Safari] Could not register the main-world page API script:', err);
    }
  });
}

// =============================================================================
// Safari: Poll for pending tool calls from bridge (WASM servers run in extension)
// =============================================================================

if (isSafari()) {
  const POLL_INTERVAL = 500;
  
  async function pollPendingToolCalls() {
    if (!isNativeBridgeReady()) return;
    
    try {
      const response = await rpcRequest('mcp.poll_pending_calls', {}) as { calls?: Array<{
        call_id: string;
        serverId: string;
        toolName: string;
        args: Record<string, unknown>;
      }> };
      
      const calls = response?.calls || [];
      
      for (const call of calls) {
        console.log('[Harbor:Safari] Executing pending tool call:', call.call_id, call.serverId, call.toolName);
        
        try {
          const result = await callTool(call.serverId, call.toolName, call.args || {});
          await rpcRequest('mcp.submit_call_result', {
            call_id: call.call_id,
            result: result,
          });
          console.log('[Harbor:Safari] Tool call succeeded:', call.call_id);
        } catch (err) {
          await rpcRequest('mcp.submit_call_result', {
            call_id: call.call_id,
            error: err instanceof Error ? err.message : String(err),
          });
          console.error('[Harbor:Safari] Tool call failed:', call.call_id, err);
        }
      }
    } catch (err) {
      // Ignore poll errors (bridge may not be ready)
    }
  }
  
  setInterval(pollPendingToolCalls, POLL_INTERVAL);
  console.log('[Harbor:Safari] Started pending tool call polling');
}

// =============================================================================
// Debug Utilities
// =============================================================================

// Debug: expose callTool for console testing
(globalThis as Record<string, unknown>).debugCallTool = callTool;

console.log('[Harbor] Extension initialized.');
