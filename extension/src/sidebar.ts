// Make this a module to avoid global scope conflicts
export {};

import { browserAPI } from './browser-compat';
import { hydrateIcons, icon } from './icons';
import { configuredModelActions, modelsAvailableToAdd, type ConfiguredModel } from './sidebar-models';
import {
  builtinModelGroupHint,
  CHROME_BUILTIN_MODEL_ID,
  downloadBuiltInModel,
  hasNativeLanguageModel,
  sitesBackendHint,
  type NativeLanguageModel,
  type SitesBackend,
} from './sidebar-builtin-model';
import { getFeatureFlags, setFeatureFlags, type FeatureFlags } from './page-api/policy/feature-flags';
import {
  AGENT_PRESETS,
  agentFromForm,
  type AgentPresetId,
  type ConfiguredAgent,
} from './sidebar-agents';
import { AgentPanelController, type AgentBackendIO } from './sidebar-agent-controller';
import { initOutsideAgentsSection } from './sidebar-outside-agents';
import { initAgentTurnsSection } from './sidebar-agent-turns';
import { AgentFormState } from './agent-form-state';
import { buildAgentPresetDocsHint } from './agent-preset-docs-hint';
import { toolDisplayName } from './page-api/tool-id';

type SecretDecl = { name: string; label: string; type?: 'text' | 'password' };

type ServerStatus = {
  id: string;
  name: string;
  version: string;
  runtime?: 'wasm' | 'js' | 'remote';
  entrypoint?: string;
  remoteUrl?: string;
  tools?: Array<{ name: string }>;
  running: boolean;
  secretsDecl?: SecretDecl[];
};

type BridgeStatus = {
  ok: boolean;
  connected: boolean;
  bridgeReady?: boolean;
  lastCheck: number;
  error: string | null;
};

type ProviderInfo = {
  id: string;
  type: string;
  name: string;
  configured: boolean;
  needs_api_key: boolean;
  is_local: boolean;
  is_default: boolean;
  is_type_default: boolean;
  has_api_key: boolean;
  base_url?: string;
  available?: boolean;
};

type LlmConfig = {
  version: number;
  default_model?: string;
  default_provider?: string;
  providers: Record<string, {
    id: string;
    type: string;
    name: string;
    enabled: boolean;
    has_api_key: boolean;
    base_url?: string;
    is_type_default: boolean;
  }>;
};


type ModelInfo = {
  id: string;
  provider?: string;
  owned_by?: string;
};

// Server elements
const serversEl = document.getElementById('servers') as HTMLDivElement;
const serversListEl = document.getElementById('servers-list') as HTMLDivElement;
const addBtn = document.getElementById('add') as HTMLButtonElement;
const fileInput = document.getElementById('file') as HTMLInputElement;
const addRemoteBtn = document.getElementById('add-remote') as HTMLButtonElement;

// Remote server form elements
const remoteServerForm = document.getElementById('remote-server-form') as HTMLDivElement;
const remoteServerUrlInput = document.getElementById('remote-server-url') as HTMLInputElement;
const remoteServerNameInput = document.getElementById('remote-server-name') as HTMLInputElement;
const remoteServerTransportSelect = document.getElementById('remote-server-transport') as HTMLSelectElement;
const remoteServerAuthInput = document.getElementById('remote-server-auth') as HTMLInputElement;
const remoteServerTestBtn = document.getElementById('remote-server-test') as HTMLButtonElement;
const remoteServerSaveBtn = document.getElementById('remote-server-save') as HTMLButtonElement;
const remoteServerCancelBtn = document.getElementById('remote-server-cancel') as HTMLButtonElement;

// Server secrets (Configure credentials) form
const serverSecretsForm = document.getElementById('server-secrets-form') as HTMLDivElement;
const serverSecretsTitle = document.getElementById('server-secrets-title') as HTMLSpanElement;
const serverSecretsFields = document.getElementById('server-secrets-fields') as HTMLDivElement;
const serverSecretsSaveBtn = document.getElementById('server-secrets-save') as HTMLButtonElement;
const serverSecretsCancelBtn = document.getElementById('server-secrets-cancel') as HTMLButtonElement;
const serverSecretsCancelBtn2 = document.getElementById('server-secrets-cancel-btn') as HTMLButtonElement;

// Bridge notice: shown in the main view only while Harbor can't reach its bridge
const bridgeNotice = document.getElementById('bridge-notice') as HTMLDivElement;
const bridgeNoticeError = document.getElementById('bridge-notice-error') as HTMLParagraphElement;
const welcomeTitle = document.getElementById('welcome-title') as HTMLHeadingElement;

// Setup status panel
const setupStatusList = document.getElementById('setup-status-list') as HTMLDivElement;
const setupStatusBody = document.getElementById('setup-status-body') as HTMLDivElement;
const setupStatusToggle = document.getElementById('setup-status-toggle') as HTMLSpanElement;
const setupStatusHeader = document.getElementById('setup-status-header') as HTMLDivElement;
const openDebuggingLink = document.getElementById('open-debugging-link') as HTMLAnchorElement;
const DEBUGGING_URL = 'about:debugging#/runtime/this-firefox';

// LLM elements
const llmPanelHeader = document.getElementById('llm-panel-header') as HTMLDivElement;
const llmPanelToggle = document.getElementById('llm-panel-toggle') as HTMLSpanElement;
const llmPanelBody = document.getElementById('llm-panel-body') as HTMLDivElement;
const llmStatusIndicator = document.getElementById('llm-status-indicator') as HTMLDivElement;
const llmStatusText = document.getElementById('llm-status-text') as HTMLSpanElement;
const builtinModelGroup = document.getElementById('builtin-model-group') as HTMLDivElement;
const builtinModelGroupHintEl = document.getElementById('builtin-model-group-hint') as HTMLParagraphElement;
const configuredModelsEl = document.getElementById('configured-models') as HTMLDivElement;
const availableModelsSelect = document.getElementById('available-models') as HTMLSelectElement;
const addModelBtn = document.getElementById('add-model-btn') as HTMLButtonElement;
const refreshModelsBtn = document.getElementById('refresh-models-btn') as HTMLButtonElement;
const providersCountEl = document.getElementById('providers-count') as HTMLSpanElement;
const detectedProvidersEl = document.getElementById('detected-providers') as HTMLDivElement;
const apiKeyConfig = document.getElementById('api-key-config') as HTMLDivElement;
const apiKeyProviderName = document.getElementById('api-key-provider-name') as HTMLSpanElement;
const apiKeyInput = document.getElementById('api-key-input') as HTMLInputElement;
const apiKeySaveBtn = document.getElementById('api-key-save') as HTMLButtonElement;
const apiKeyCancelBtn = document.getElementById('api-key-cancel') as HTMLButtonElement;
const serversPanelHeader = document.getElementById('servers-panel-header') as HTMLDivElement;
const serversPanelToggle = document.getElementById('servers-panel-toggle') as HTMLSpanElement;

// Track which provider is being configured
let configuringProviderId: string | null = null;

// OAuth App Credentials elements
const oauthPanelHeader = document.getElementById('oauth-panel-header') as HTMLDivElement;
const oauthPanelToggle = document.getElementById('oauth-panel-toggle') as HTMLSpanElement;
const oauthPanelBody = document.getElementById('oauth-panel-body') as HTMLDivElement;
const oauthStatusIndicator = document.getElementById('oauth-status-indicator') as HTMLDivElement;
const oauthStatusText = document.getElementById('oauth-status-text') as HTMLSpanElement;
const oauthProvidersList = document.getElementById('oauth-providers-list') as HTMLDivElement;
const oauthConfigForm = document.getElementById('oauth-config-form') as HTMLDivElement;
const oauthConfigProviderName = document.getElementById('oauth-config-provider-name') as HTMLSpanElement;
const oauthClientIdInput = document.getElementById('oauth-client-id') as HTMLInputElement;
const oauthClientSecretInput = document.getElementById('oauth-client-secret') as HTMLInputElement;
const oauthConfigSaveBtn = document.getElementById('oauth-config-save') as HTMLButtonElement;
const oauthConfigCancelBtn = document.getElementById('oauth-config-cancel') as HTMLButtonElement;
const oauthHelpLink = document.getElementById('oauth-help-link') as HTMLAnchorElement;

// Track which OAuth provider is being configured
let configuringOAuthProvider: string | null = null;

// Cache available models
let cachedAvailableModels: ModelInfo[] = [];
// Cache configured models (the "Your models" list), so the "Run sites on"
// hint can name the default model without a second round trip.
let cachedConfiguredModels: ConfiguredModel[] = [];
// True once the person has changed the backend select or the default
// model this session — the "Run sites on" hint then adds a reload note,
// since a page only reads the choice when its own LanguageModel is made.
let sitesBackendChangedSinceLoad = false;

// Bridge status polling
const BRIDGE_STATUS_POLL_INTERVAL = 5000; // 5 seconds

hydrateIcons();

// =============================================================================
// Views: the main view, and Settings with everything technical
// =============================================================================

const mainView = document.getElementById('main-view') as HTMLElement;
const settingsView = document.getElementById('settings-view') as HTMLElement;

function showView(view: 'main' | 'settings'): void {
  mainView.hidden = view !== 'main';
  settingsView.hidden = view !== 'settings';
  window.scrollTo(0, 0);
}

document.getElementById('open-settings')?.addEventListener('click', () => showView('settings'));
document.getElementById('welcome-change-agent')?.addEventListener('click', () => showView('settings'));
document.getElementById('settings-back')?.addEventListener('click', () => showView('main'));

// =============================================================================
// Toast notification helper
// =============================================================================

function showToast(message: string, type: 'info' | 'error' | 'success' = 'info', duration = 3000): void {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = `toast ${type !== 'info' ? type : ''}`;
  toast.textContent = message;
  document.body.appendChild(toast);

  setTimeout(() => toast.remove(), duration);
}

function updateBridgeStatusUI(connected: boolean, error?: string | null): void {
  bridgeNotice.hidden = connected;
  welcomeTitle.textContent = connected ? 'Calm seas today' : 'Waiting at the dock';
  bridgeNoticeError.textContent = error ?? '';
  bridgeNoticeError.hidden = connected || !error;
}

let lastBridgeConnected = false;
let lastBridgeError: string | null = null;

function renderSetupStatus(): void {
  if (!setupStatusList) return;
  const bridgeOk = lastBridgeConnected;
  const bridgeErr = lastBridgeError;

  setupStatusList.innerHTML = '';
  // Bridge row (MCP and browser capture are solely Harbor)
  const bridgeRow = document.createElement('div');
  bridgeRow.className = 'setup-status-row';
  const bridgeDot = document.createElement('span');
  bridgeDot.className = `status-dot ${bridgeOk ? 'status-running' : 'status-stopped'}`;
  const bridgeLabel = document.createElement('span');
  bridgeLabel.className = 'label';
  bridgeLabel.textContent = 'Bridge';
  const bridgeContent = document.createElement('div');
  bridgeContent.innerHTML = bridgeOk
    ? '<span>Connected</span>'
    : `<span>Disconnected</span><div class="hint">Run in terminal: cd harbor/bridge-rs && ./install.sh --firefox-only --skip-build — then restart Firefox.</div>`;
  if (bridgeErr && !bridgeOk) {
    const errEl = document.createElement('div');
    errEl.className = 'hint';
    errEl.textContent = bridgeErr;
    bridgeContent.appendChild(errEl);
  }
  bridgeRow.append(bridgeDot, bridgeLabel, bridgeContent);
  setupStatusList.appendChild(bridgeRow);
}

/** Whether the model list was already loaded once with the bridge down (Chrome only). */
let modelsLoadedWithoutBridge = false;

async function checkBridgeStatus(): Promise<void> {
  try {
    const response = await browserAPI.runtime.sendMessage({ type: 'bridge_check_health' }) as BridgeStatus;
    lastBridgeError = response.error ?? null;
    const debugInfo = `connected: ${response.connected}, bridgeReady: ${response.bridgeReady}, error: ${response.error || 'none'}`;
    console.log('[Sidebar] Bridge status:', debugInfo);

    // Only consider fully ready when both connected AND bridgeReady
    const isReady = response.connected && response.bridgeReady;
    const wasReady = lastBridgeConnected;
    lastBridgeConnected = isReady;

    updateBridgeStatusUI(isReady, response.error);
    renderSetupStatus();

    // Chrome's on-device model needs no bridge, so in Chrome the model list
    // is loaded once even while the bridge is down. Firefox has no native
    // LanguageModel and keeps waiting for the bridge, as before.
    if (!isReady && !modelsLoadedWithoutBridge && hasNativeLanguageModel()) {
      modelsLoadedWithoutBridge = true;
      loadLlmProviders().catch(e => console.error('[Sidebar] Failed to load LLM providers:', e));
    }

    // If bridge just became fully ready, refresh all data immediately
    if (isReady && !wasReady) {
      console.log('[Sidebar] Bridge fully ready - refreshing all data...');
      // Refresh all data in parallel
      Promise.all([
        loadServers().catch(e => console.error('[Sidebar] Failed to load servers:', e)),
        loadLlmProviders().catch(e => console.error('[Sidebar] Failed to load LLM providers:', e)),
        loadAgentSettings().catch(e => console.error('[Sidebar] Failed to load agent settings:', e)),
        loadPermissions().catch(e => console.error('[Sidebar] Failed to load permissions:', e)),
        loadSessions().catch(e => console.error('[Sidebar] Failed to load sessions:', e)),
      ]);
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : 'Unknown error';
    console.error('[Sidebar] Failed to check bridge status:', errorMsg);
    lastBridgeError = errorMsg;
    updateBridgeStatusUI(false, errorMsg);
    renderSetupStatus();
    lastBridgeConnected = false;
  }
}

function startBridgeStatusPolling(): void {
  // Initial check
  checkBridgeStatus();
  // Periodic polling
  setInterval(checkBridgeStatus, BRIDGE_STATUS_POLL_INTERVAL);

  // When user switches back to Harbor sidebar, refresh immediately so we don't show stale "Disconnected"
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkBridgeStatus();
    }
  });
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

function renderServer(server: ServerStatus, bridgeConnected?: boolean): HTMLElement {
  const item = document.createElement('div');
  item.className = 'server';

  // Row 1: Header with name, badge, and action buttons
  const header = document.createElement('div');
  header.className = 'server-title';

  const nameContainer = document.createElement('span');
  nameContainer.style.display = 'flex';
  nameContainer.style.alignItems = 'center';
  nameContainer.style.gap = '6px';

  const name = document.createElement('span');
  name.textContent = server.name;
  nameContainer.appendChild(name);

  // Show runtime badge (JS, WASM, or Remote)
  const runtimeBadge = document.createElement('span');
  if (server.runtime === 'remote') {
    runtimeBadge.className = 'badge badge-remote';
    runtimeBadge.textContent = 'REMOTE';
  } else {
    runtimeBadge.className = 'badge badge-muted';
    runtimeBadge.textContent = server.runtime === 'js' ? 'JS' : 'WASM';
  }
  nameContainer.appendChild(runtimeBadge);

  // Action buttons container
  const actions = document.createElement('span');
  actions.className = 'server-actions';

  if (!server.running) {
    const startButton = document.createElement('button');
    startButton.className = 'btn btn-secondary btn-sm';
    startButton.textContent = 'Start';
    startButton.addEventListener('click', async () => {
      startButton.disabled = true;
      const response = await browserAPI.runtime.sendMessage({
        type: 'sidebar_validate_server',
        serverId: server.id,
      });
      if (!response?.ok) {
        console.error(response?.error || 'Failed to start server');
      }
      await loadServers();
      startButton.disabled = false;
    });
    actions.appendChild(startButton);
  } else {
    const stopButton = document.createElement('button');
    stopButton.className = 'btn btn-secondary btn-sm';
    stopButton.textContent = 'Stop';
    stopButton.addEventListener('click', async () => {
      stopButton.disabled = true;
      const response = await browserAPI.runtime.sendMessage({
        type: 'sidebar_stop_server',
        serverId: server.id,
      });
      if (!response?.ok) {
        console.error(response?.error || 'Failed to stop server');
      }
      await loadServers();
      await loadToolTesterServers();
      stopButton.disabled = false;
    });
    actions.appendChild(stopButton);
  }

  const removeButton = document.createElement('button');
  removeButton.className = 'btn btn-ghost btn-sm';
  removeButton.textContent = 'Unload';
  removeButton.addEventListener('click', async () => {
    removeButton.disabled = true;
    const response = await browserAPI.runtime.sendMessage({
      type: 'sidebar_remove_server',
      serverId: server.id,
    });
    if (!response?.ok) {
      console.error(response?.error || 'Failed to remove server');
    }
    await loadServers();
    await loadToolTesterServers();
    removeButton.disabled = false;
  });
  actions.appendChild(removeButton);

  if (server.secretsDecl?.length) {
    const configureButton = document.createElement('button');
    configureButton.className = 'btn btn-ghost btn-sm';
    configureButton.textContent = 'Configure';
    configureButton.title = 'Set credentials for this server';
    configureButton.addEventListener('click', () => openServerSecretsForm(server));
    actions.appendChild(configureButton);
  }

  header.appendChild(nameContainer);
  header.appendChild(actions);

  // Row 2: Status and tools info
  const meta = document.createElement('div');
  meta.className = 'server-meta';

  const statusDot = document.createElement('span');
  statusDot.className = `status-dot ${server.running ? 'status-running' : 'status-stopped'}`;
  meta.appendChild(statusDot);

  const statusText = document.createElement('span');
  const isStub = server.runtime === 'js' && server.running && bridgeConnected === false;
  statusText.textContent = server.running ? (isStub ? 'Running (Stub)' : 'Running') : 'Stopped';
  statusText.style.marginRight = '12px';
  meta.appendChild(statusText);
  if (isStub) {
    const stubHint = document.createElement('span');
    stubHint.className = 'status-stub-hint';
    stubHint.style.color = 'var(--color-text-muted)';
    stubHint.style.fontSize = '11px';
    stubHint.textContent = ' — Connect bridge for real tools';
    meta.appendChild(stubHint);
  }
  
  // Show remote URL for remote servers
  if (server.runtime === 'remote' && server.remoteUrl) {
    const urlText = document.createElement('span');
    urlText.textContent = server.remoteUrl;
    urlText.style.color = 'var(--color-text-muted)';
    urlText.style.fontSize = 'var(--text-xs)';
    urlText.style.fontFamily = 'var(--font-mono)';
    urlText.style.marginRight = '12px';
    urlText.style.wordBreak = 'break-all';
    meta.appendChild(urlText);
  }

  const toolNames = (server.tools || []).map((tool) => tool.name).join(', ');
  if (toolNames.length > 0) {
    const toolsText = document.createElement('span');
    toolsText.textContent = `Tools: ${toolNames}`;
    toolsText.style.color = 'var(--color-text-muted)';
    meta.appendChild(toolsText);
  }

  item.appendChild(header);
  item.appendChild(meta);
  return item;
}

let isLoadingServers = false;
async function loadServers(): Promise<void> {
  if (isLoadingServers) {
    console.log('[Sidebar] Already loading servers, skipping...');
    return;
  }
  isLoadingServers = true;
  
  try {
    const listEl = serversListEl || serversEl;
    listEl.innerHTML = '';
    const response = await browserAPI.runtime.sendMessage({ type: 'sidebar_get_servers' });
    if (!response?.ok) {
      listEl.textContent = response?.error || 'Failed to load servers';
      return;
    }
    const servers = response.servers as ServerStatus[];
    const bridgeConnected = response.bridgeConnected === true;
    if (!servers || servers.length === 0) {
      listEl.textContent = 'No servers installed.';
      return;
    }
    // Deduplicate by ID just in case
    const seen = new Set<string>();
    const uniqueServers = servers.filter(s => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });
    uniqueServers.forEach((server) => listEl.appendChild(renderServer(server, bridgeConnected)));
    // Keep Tool Tester dropdown in sync (e.g. after adding or starting a server)
    loadToolTesterServers().catch((e) => console.warn('[Sidebar] Tool Tester refresh:', e));
  } finally {
    isLoadingServers = false;
  }
}

// Server secrets (Configure) form state and actions
let configuringSecretsServer: ServerStatus | null = null;

function openServerSecretsForm(server: ServerStatus): void {
  if (!server.secretsDecl?.length || !serverSecretsForm || !serverSecretsFields) return;
  configuringSecretsServer = server;
  serverSecretsTitle.textContent = `Credentials for ${server.name}`;
  serverSecretsFields.innerHTML = '';
  for (const decl of server.secretsDecl) {
    const group = document.createElement('div');
    group.className = 'form-group';
    const label = document.createElement('label');
    label.className = 'form-label';
    label.setAttribute('for', `secret-${decl.name}`);
    label.textContent = decl.label;
    const input = document.createElement('input');
    input.type = decl.type === 'password' ? 'password' : 'text';
    input.className = 'form-input';
    input.id = `secret-${decl.name}`;
    input.dataset.secretName = decl.name;
    input.placeholder = decl.optional ? '(optional)' : '';
    group.appendChild(label);
    group.appendChild(input);
    serverSecretsFields.appendChild(group);
  }
  serverSecretsForm.style.display = 'block';
  // Load current values
  browserAPI.runtime.sendMessage({ type: 'sidebar_get_server_secrets', serverId: server.id }).then((response: { ok?: boolean; secrets?: Record<string, string> }) => {
    if (response?.ok && response.secrets) {
      for (const [name, value] of Object.entries(response.secrets)) {
        const input = serverSecretsFields.querySelector(`[data-secret-name="${name}"]`) as HTMLInputElement | null;
        if (input) input.value = value ?? '';
      }
    }
  });
}

function closeServerSecretsForm(): void {
  configuringSecretsServer = null;
  if (serverSecretsForm) serverSecretsForm.style.display = 'none';
}

async function saveServerSecrets(): Promise<void> {
  if (!configuringSecretsServer?.secretsDecl?.length || !serverSecretsFields) return;
  const secrets: Record<string, string> = {};
  for (const decl of configuringSecretsServer.secretsDecl) {
    const input = serverSecretsFields.querySelector(`[data-secret-name="${decl.name}"]`) as HTMLInputElement | null;
    if (input) secrets[decl.name] = input.value.trim();
  }
  const response = await browserAPI.runtime.sendMessage({
    type: 'sidebar_set_server_secrets',
    serverId: configuringSecretsServer.id,
    secrets,
  });
  if (response?.ok) {
    closeServerSecretsForm();
  } else {
    console.error(response?.error || 'Failed to save credentials');
  }
}

if (serverSecretsSaveBtn) serverSecretsSaveBtn.addEventListener('click', saveServerSecrets);
if (serverSecretsCancelBtn) serverSecretsCancelBtn.addEventListener('click', closeServerSecretsForm);
if (serverSecretsCancelBtn2) serverSecretsCancelBtn2.addEventListener('click', closeServerSecretsForm);


addBtn.addEventListener('click', () => {
  fileInput.click();
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) {
    return;
  }

  let manifest: Record<string, unknown>;

  if (file.name.endsWith('.json')) {
    // Handle JSON manifest file
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      
      // Validate required fields
      if (!parsed.id && !parsed.name) {
        showToast('Invalid manifest: missing id or name');
        fileInput.value = '';
        return;
      }
      
      manifest = {
        ...parsed,
        // Generate id if not provided
        id: parsed.id || `mcp-${Date.now()}`,
        // Default runtime to 'js' if scriptBase64 or scriptUrl present
        runtime: parsed.runtime || (parsed.scriptBase64 || parsed.scriptUrl ? 'js' : 'wasm'),
        permissions: parsed.permissions || [],
      };
      
      showToast(`Loading ${manifest.runtime === 'js' ? 'JS' : 'WASM'} server: ${manifest.name || manifest.id}`);
    } catch (e) {
      console.error('Failed to parse manifest:', e);
      showToast('Failed to parse JSON manifest');
      fileInput.value = '';
      return;
    }
  } else {
    // Handle WASM file (existing behavior)
    const bytes = await file.arrayBuffer();
    manifest = {
      id: `wasm-${Date.now()}`,
      name: file.name.replace(/\.wasm$/i, ''),
      version: '0.1.0',
      runtime: 'wasm',
      entrypoint: file.name,
      moduleBytesBase64: toBase64(bytes),
      permissions: [],
      tools: [],
    };
    showToast(`Loading WASM server: ${manifest.name}`);
  }

  const response = await browserAPI.runtime.sendMessage({
    type: 'sidebar_install_server',
    manifest,
  });
  if (!response?.ok) {
    console.error(response?.error || 'Failed to install server');
    showToast('Failed to install server');
  }
  fileInput.value = '';
  const validate = await browserAPI.runtime.sendMessage({
    type: 'sidebar_validate_server',
    serverId: manifest.id,
  });
  if (!validate?.ok) {
    console.error(validate?.error || 'Failed to validate server');
    showToast('Failed to start server: ' + (validate?.error || 'unknown error'));
  } else {
    showToast('Server installed and started');
  }
  await loadServers();
});

loadServers().catch((error) => {
  console.error('Failed to load servers', error);
});

// =============================================================================
// Remote Server Form Handlers
// =============================================================================

function showRemoteServerForm(): void {
  remoteServerForm.style.display = 'block';
  remoteServerUrlInput.value = '';
  remoteServerNameInput.value = '';
  remoteServerTransportSelect.value = 'sse';
  remoteServerAuthInput.value = '';
  remoteServerUrlInput.focus();
}

function hideRemoteServerForm(): void {
  remoteServerForm.style.display = 'none';
  remoteServerUrlInput.value = '';
  remoteServerNameInput.value = '';
  remoteServerAuthInput.value = '';
}

addRemoteBtn?.addEventListener('click', showRemoteServerForm);
remoteServerCancelBtn?.addEventListener('click', hideRemoteServerForm);

// Test connection to remote server
remoteServerTestBtn?.addEventListener('click', async () => {
  const url = remoteServerUrlInput.value.trim();
  if (!url) {
    showToast('Please enter a server URL', 'error');
    return;
  }

  remoteServerTestBtn.disabled = true;
  remoteServerTestBtn.textContent = 'Testing...';

  try {
    const response = await browserAPI.runtime.sendMessage({
      type: 'sidebar_test_remote_server',
      url,
      transport: remoteServerTransportSelect.value,
      authHeader: remoteServerAuthInput.value.trim() || undefined,
    });

    if (response?.ok) {
      showToast(`Connection successful! Found ${response.toolCount || 0} tools.`, 'success');
      // Auto-fill name if not set and server returned one
      if (!remoteServerNameInput.value && response.serverName) {
        remoteServerNameInput.value = response.serverName;
      }
    } else {
      showToast(`Connection failed: ${response?.error || 'Unknown error'}`, 'error');
    }
  } catch (err) {
    showToast(`Test failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }

  remoteServerTestBtn.disabled = false;
  remoteServerTestBtn.textContent = 'Test connection';
});

// Save remote server
remoteServerSaveBtn?.addEventListener('click', async () => {
  const url = remoteServerUrlInput.value.trim();
  const name = remoteServerNameInput.value.trim();
  const transport = remoteServerTransportSelect.value as 'sse' | 'websocket';
  const authHeader = remoteServerAuthInput.value.trim() || undefined;

  if (!url) {
    showToast('Please enter a server URL', 'error');
    return;
  }

  if (!name) {
    showToast('Please enter a server name', 'error');
    return;
  }

  remoteServerSaveBtn.disabled = true;
  remoteServerSaveBtn.textContent = 'Adding...';

  try {
    const response = await browserAPI.runtime.sendMessage({
      type: 'sidebar_add_remote_server',
      url,
      name,
      transport,
      authHeader,
    });

    if (response?.ok) {
      showToast(`Added remote server: ${name}`, 'success');
      hideRemoteServerForm();
      await loadServers();
    } else {
      showToast(`Failed to add server: ${response?.error || 'Unknown error'}`, 'error');
    }
  } catch (err) {
    showToast(`Failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }

  remoteServerSaveBtn.disabled = false;
  remoteServerSaveBtn.textContent = 'Add server';
});

// Auto-refresh servers when storage changes (e.g., from Directory page)
browserAPI.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.harbor_mcp_servers) {
    console.log('[Sidebar] Server storage changed, refreshing...');
    loadServers();
  }
});

// Start bridge status polling
startBridgeStatusPolling();

// =============================================================================
// Panel Toggle Logic
// =============================================================================

function setupPanelToggle(header: HTMLElement, toggle: HTMLElement, body: HTMLElement): void {
  header.addEventListener('click', () => {
    const isCollapsed = body.classList.toggle('collapsed');
    toggle.classList.toggle('collapsed', isCollapsed);
  });
}

setupPanelToggle(llmPanelHeader, llmPanelToggle, llmPanelBody);
if (setupStatusHeader && setupStatusToggle && setupStatusBody) {
  setupPanelToggle(setupStatusHeader, setupStatusToggle, setupStatusBody);
}
openDebuggingLink?.addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    await navigator.clipboard.writeText(DEBUGGING_URL);
    showToast('Copied about:debugging URL — paste in address bar');
  } catch (err) {
    console.error('[Sidebar] Failed to copy URL:', err);
    showToast('Failed to copy URL');
  }
});
setupPanelToggle(serversPanelHeader, serversPanelToggle, serversEl);

// =============================================================================
// LLM Provider Management
// =============================================================================

function updateLlmHeaderStatus(availableCount: number): void {
  if (availableCount > 0) {
    llmStatusIndicator.className = 'status-indicator connected';
    llmStatusText.className = 'status-text connected';
    llmStatusText.textContent = `${availableCount} available`;
  } else {
    llmStatusIndicator.className = 'status-indicator disconnected';
    llmStatusText.className = 'status-text disconnected';
    llmStatusText.textContent = 'None available';
  }
}


function capitalizeFirst(str: string): string {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

// Show API key configuration for a cloud provider
function showApiKeyConfig(providerType: string): void {
  configuringProviderId = providerType;
  apiKeyProviderName.textContent = `Configure ${capitalizeFirst(providerType)}`;
  apiKeyInput.value = '';
  apiKeyConfig.style.display = 'block';
  apiKeyInput.focus();
}

// Hide API key configuration
function hideApiKeyConfig(): void {
  configuringProviderId = null;
  apiKeyConfig.style.display = 'none';
  apiKeyInput.value = '';
}

// API Key save button
apiKeySaveBtn.addEventListener('click', async () => {
  if (!configuringProviderId || !apiKeyInput.value.trim()) return;

  apiKeySaveBtn.disabled = true;
  apiKeySaveBtn.textContent = 'Saving...';

  try {
    const response = await browserAPI.runtime.sendMessage({
      type: 'llm_configure_provider',
      provider: configuringProviderId,
      name: capitalizeFirst(configuringProviderId),
      api_key: apiKeyInput.value.trim(),
      enabled: true,
    }) as { ok: boolean; id?: string; error?: string };
    
    if (response.ok) {
      showToast('API key saved');
      hideApiKeyConfig();
      await loadLlmProviders();
    } else {
      showToast('Failed to save: ' + (response.error || 'Unknown error'));
    }
  } catch (err) {
    showToast('Failed to save API key');
    console.error('Failed to save:', err);
  }

  apiKeySaveBtn.disabled = false;
  apiKeySaveBtn.textContent = 'Save';
});

// API Key cancel button
apiKeyCancelBtn.addEventListener('click', () => {
  hideApiKeyConfig();
});

async function loadLlmProviders(): Promise<void> {
  console.log('[Sidebar] loadLlmProviders starting...');
  try {
    // Load configured models, available models, and providers in parallel
    const [configuredModelsRes, modelsRes, providersRes] = await Promise.all([
      browserAPI.runtime.sendMessage({ type: 'llm_list_configured_models' }) as Promise<{
        ok: boolean;
        models?: ConfiguredModel[];
        error?: string;
      }>,
      browserAPI.runtime.sendMessage({ type: 'llm_list_models' }) as Promise<{
        ok: boolean;
        models?: ModelInfo[];
        error?: string;
      }>,
      browserAPI.runtime.sendMessage({ type: 'llm_list_providers' }) as Promise<{
        ok: boolean;
        providers?: ProviderInfo[];
        error?: string;
      }>,
    ]);

    console.log('[Sidebar] configuredModelsRes:', JSON.stringify(configuredModelsRes));
    console.log('[Sidebar] modelsRes:', modelsRes.ok ? `${modelsRes.models?.length} models` : modelsRes.error);
    console.log('[Sidebar] providersRes:', providersRes.ok ? `${providersRes.providers?.length} providers` : providersRes.error);

    // Handle configured models
    const configuredModels = configuredModelsRes.ok ? (configuredModelsRes.models || []) : [];
    console.log('[Sidebar] Rendering configured models:', configuredModels.length);
    cachedConfiguredModels = configuredModels;
    renderConfiguredModels(configuredModels);
    builtinModelGroupHintEl.textContent = builtinModelGroupHint(
      configuredModels.some((m) => m.model_id === CHROME_BUILTIN_MODEL_ID),
    );
    void refreshSitesBackendHint();

    // Handle available models for dropdown
    const availableModels = modelsRes.ok ? (modelsRes.models || []) : [];
    cachedAvailableModels = availableModels;
    renderAvailableModelsDropdown(availableModels, configuredModels);

    // Handle providers
    const providers = providersRes.ok ? (providersRes.providers || []) : [];
    const availableCount = providers.filter(p => p.available || (p.is_local && p.configured)).length;
    
    providersCountEl.textContent = String(availableCount);
    renderProviders(providers);

    // Update header status based on configured models
    if (configuredModels.length > 0) {
      llmStatusIndicator.className = 'status-indicator connected';
      llmStatusText.className = 'status-text connected';
      llmStatusText.textContent = `${configuredModels.length} model${configuredModels.length > 1 ? 's' : ''}`;
    } else if (availableModels.length > 0) {
      llmStatusIndicator.className = 'status-indicator connecting';
      llmStatusText.className = 'status-text connecting';
      llmStatusText.textContent = 'No models configured';
    } else {
      llmStatusIndicator.className = 'status-indicator disconnected';
      llmStatusText.className = 'status-text disconnected';
      llmStatusText.textContent = 'No models';
    }
    
  } catch (err) {
    console.error('[Sidebar] Failed to load LLM data:', err);
    llmStatusIndicator.className = 'status-indicator disconnected';
    llmStatusText.className = 'status-text disconnected';
    llmStatusText.textContent = 'Offline';
    configuredModelsEl.innerHTML = '<div class="no-models">Bridge not connected</div>';
    cachedConfiguredModels = [];
    builtinModelGroupHintEl.textContent = builtinModelGroupHint(false);
  }
}

// Render configured models list
function renderConfiguredModels(models: ConfiguredModel[]): void {
  configuredModelsEl.innerHTML = '';
  
  if (models.length === 0) {
    configuredModelsEl.innerHTML = '<div class="no-models">No models configured. Add one below.</div>';
    return;
  }
  
  for (const model of models) {
    const el = document.createElement('div');
    el.className = `configured-model ${model.is_default ? 'is-default' : ''}`;
    
    el.innerHTML = `
      <div class="configured-model-info">
        <div class="configured-model-name">
          ${model.name}
          ${model.is_default ? '<span class="badge badge-success">Default</span>' : ''}
        </div>
        <div class="configured-model-id">${model.model_id}</div>
      </div>
      <div class="configured-model-actions">
        ${configuredModelActions(model)}
      </div>
    `;
    
    configuredModelsEl.appendChild(el);
  }
  
  // Event listeners
  configuredModelsEl.querySelectorAll('.test-model-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const modelId = (btn as HTMLElement).dataset.model;
      if (!modelId) return;
      
      const originalText = btn.textContent;
      btn.textContent = '...';
      (btn as HTMLButtonElement).disabled = true;
      
      try {
        const result = await browserAPI.runtime.sendMessage({ 
          type: 'llm_test_model', 
          model: modelId 
        }) as { ok: boolean; response?: string; error?: string };
        
        if (result.ok) {
          showToast(`Model works! Response: "${result.response?.slice(0, 50)}..."`, 'success');
        } else {
          showToast(`Test failed: ${result.error}`, 'error');
        }
      } catch (err) {
        showToast(`Test failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        btn.textContent = originalText;
        (btn as HTMLButtonElement).disabled = false;
      }
    });
  });
  
  configuredModelsEl.querySelectorAll('.set-default-model-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = (btn as HTMLElement).dataset.name;
      if (!name) return;
      await browserAPI.runtime.sendMessage({ type: 'llm_set_configured_model_default', name });
      sitesBackendChangedSinceLoad = true;
      await loadLlmProviders();
    });
  });

  // Chrome's on-device model needs a user gesture to start its download,
  // so this click handler calls LanguageModel.create({ monitor }) directly
  // here, rather than asking the background to do it (see
  // sidebar-builtin-model.ts). Progress comes from the monitor's own
  // downloadprogress events, not from re-polling the backend.
  configuredModelsEl.querySelectorAll('.download-model-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const button = btn as HTMLButtonElement;
      const original = button.textContent;
      button.disabled = true;
      try {
        await downloadBuiltInModel(
          (globalThis as unknown as { LanguageModel?: NativeLanguageModel }).LanguageModel,
          (fraction) => {
            button.textContent = `Downloading… ${Math.round(fraction * 100)}%`;
          },
        );
        showToast("Chrome's built-in model downloaded");
      } catch (err) {
        showToast(`Download failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
        button.textContent = original;
        button.disabled = false;
        return;
      }
      await loadLlmProviders();
    });
  });

  configuredModelsEl.querySelectorAll('.remove-model-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = (btn as HTMLElement).dataset.name;
      if (!name) return;
      const wasDefault = cachedConfiguredModels.some((m) => m.name === name && m.is_default);
      await browserAPI.runtime.sendMessage({ type: 'llm_remove_configured_model', name });
      // Removing the default changes what sites run on, as setting one does.
      if (wasDefault) sitesBackendChangedSinceLoad = true;
      await loadLlmProviders();
      showToast(`Removed "${name}"`);
    });
  });
}

// Render available models dropdown
function renderAvailableModelsDropdown(models: ModelInfo[], configured: ConfiguredModel[]): void {
  availableModelsSelect.innerHTML = '<option value="">Select a model to add...</option>';
  
  // Filter out already configured models
  const available = modelsAvailableToAdd(models, configured);
  
  if (available.length === 0) {
    availableModelsSelect.innerHTML = '<option value="">No more models available</option>';
    addModelBtn.disabled = true;
    return;
  }
  
  for (const model of available) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.id === 'apple:system' ? 'Apple Intelligence' : model.id;
    availableModelsSelect.appendChild(option);
  }
}

// Render providers list
function renderProviders(providers: ProviderInfo[]): void {
  detectedProvidersEl.innerHTML = '';
  
  const localProviders = providers.filter(p => p.is_local);
  const cloudProviders = providers.filter(p => !p.is_local);
  
  for (const provider of [...localProviders, ...cloudProviders]) {
    const isAvailable = provider.available || (provider.is_local && provider.configured);
    const needsConfig = !provider.is_local && !provider.has_api_key;
    
    const el = document.createElement('div');
    el.className = `detected-provider ${isAvailable ? 'available' : needsConfig ? 'needs-config' : 'unavailable'}`;
    
    let statusText = '';
    let statusClass = '';
    if (isAvailable) {
      statusText = 'Running';
      statusClass = 'available';
    } else if (provider.is_local) {
      statusText = 'Not detected';
      statusClass = 'unavailable';
    } else if (needsConfig) {
      statusText = 'Needs API key';
      statusClass = 'needs-config';
    } else {
      statusText = 'Ready';
      statusClass = 'available';
    }
    
    let actionHtml = '';
    if (needsConfig) {
      actionHtml = `<button class="btn btn-secondary btn-sm configure-provider-btn" data-provider="${provider.type}">Configure</button>`;
    }
    
    el.innerHTML = `
      <div class="detected-provider-info">
        <div class="detected-provider-name">${provider.name}</div>
        <div class="detected-provider-status ${statusClass}">${statusText}</div>
      </div>
      <div class="detected-provider-action">${actionHtml}</div>
    `;
    
    detectedProvidersEl.appendChild(el);
  }
  
  // Event listeners for configure buttons
  detectedProvidersEl.querySelectorAll('.configure-provider-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const providerType = (btn as HTMLElement).dataset.provider;
      if (providerType) showApiKeyConfig(providerType);
    });
  });
}

// Available models dropdown change handler
availableModelsSelect.addEventListener('change', () => {
  addModelBtn.disabled = !availableModelsSelect.value;
});

// Auto-refresh available models when dropdown is focused
let lastModelsRefresh = 0;
const MODELS_REFRESH_COOLDOWN = 5_000;

availableModelsSelect.addEventListener('focus', async () => {
  const now = Date.now();
  if (now - lastModelsRefresh < MODELS_REFRESH_COOLDOWN) return;
  lastModelsRefresh = now;
  await refreshAvailableModels();
});

// Refresh button for available models
refreshModelsBtn.addEventListener('click', async () => {
  refreshModelsBtn.disabled = true;
  refreshModelsBtn.textContent = '...';
  try {
    await refreshAvailableModels();
    showToast('Models refreshed', 'success');
  } finally {
    refreshModelsBtn.disabled = false;
    refreshModelsBtn.innerHTML = icon('refresh-cw');
  }
});

async function refreshAvailableModels(): Promise<void> {
  try {
    const [modelsRes, configuredModelsRes] = await Promise.all([
      browserAPI.runtime.sendMessage({ type: 'llm_list_models' }) as Promise<{
        ok: boolean;
        models?: ModelInfo[];
      }>,
      browserAPI.runtime.sendMessage({ type: 'llm_list_configured_models' }) as Promise<{
        ok: boolean;
        models?: ConfiguredModel[];
      }>,
    ]);

    const models = modelsRes.ok ? (modelsRes.models || []) : [];
    const configured = configuredModelsRes.ok ? (configuredModelsRes.models || []) : [];
    cachedAvailableModels = models;
    renderAvailableModelsDropdown(models, configured);
  } catch (err) {
    console.error('[Sidebar] Failed to refresh available models:', err);
  }
}

// Add model button
addModelBtn.addEventListener('click', async () => {
  const modelId = availableModelsSelect.value;
  if (!modelId) return;
  
  console.log('[Sidebar] Adding model:', modelId);
  addModelBtn.disabled = true;
  try {
    const response = await browserAPI.runtime.sendMessage({
      type: 'llm_add_configured_model',
      model_id: modelId,
    }) as { ok: boolean; name?: string; error?: string };
    
    console.log('[Sidebar] Add model response:', JSON.stringify(response));
    
    if (response.ok) {
      showToast(`Added "${response.name}"`, 'success');
      console.log('[Sidebar] Refreshing model list after add...');
      await loadLlmProviders();
      console.log('[Sidebar] Refresh complete');
    } else {
      const errorMsg = response.error || 'Unknown error';
      console.error('[Harbor] Failed to add model:', errorMsg);
      showToast(`Failed to add model: ${errorMsg}`, 'error');
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[Harbor] Failed to add model:', errorMsg);
    showToast(`Failed to add model: ${errorMsg}`, 'error');
  }
  addModelBtn.disabled = false;
});

// LLM providers are loaded when bridge becomes ready (see checkBridgeStatus)
// Don't call loadLlmProviders() here - it causes a race condition

// =============================================================================
// Agent Panel: Harbor (built-in) vs. the person's own ACP agent
// (docs/ACP_BACKEND_DESIGN.md sections 4 and 5)
// =============================================================================

const agentPanelHeader = document.getElementById('agent-panel-header') as HTMLDivElement;
const agentPanelToggle = document.getElementById('agent-panel-toggle') as HTMLSpanElement;
const agentPanelBody = document.getElementById('agent-panel-body') as HTMLDivElement;
const agentCheckStatus = document.getElementById('agent-check-status') as HTMLSpanElement;
const agentBackendSelect = document.getElementById('agent-backend-select') as HTMLSelectElement;
const agentCheckBtn = document.getElementById('agent-check-btn') as HTMLButtonElement;
const sitesBackendHintEl = document.getElementById('sites-backend-hint') as HTMLDivElement;
const configuredAgentsEl = document.getElementById('configured-agents') as HTMLDivElement;
const addAgentBtn = document.getElementById('add-agent-btn') as HTMLButtonElement;
const agentForm = document.getElementById('agent-form') as HTMLDivElement;
const agentFormTitle = document.getElementById('agent-form-title') as HTMLSpanElement;
const agentFormCancel = document.getElementById('agent-form-cancel') as HTMLButtonElement;
const agentFormName = document.getElementById('agent-form-name') as HTMLInputElement;
const agentFormCommand = document.getElementById('agent-form-command') as HTMLInputElement;
const agentFormArgs = document.getElementById('agent-form-args') as HTMLTextAreaElement;
const agentFormSave = document.getElementById('agent-form-save') as HTMLButtonElement;
const agentFormCheck = document.getElementById('agent-form-check') as HTMLButtonElement;
const agentFormCheckResult = document.getElementById('agent-form-check-result') as HTMLDivElement;
const agentPresetDocsHint = document.getElementById('agent-preset-docs-hint') as HTMLDivElement;

setupPanelToggle(agentPanelHeader, agentPanelToggle, agentPanelBody);

async function sendMessage<T = { ok: boolean; error?: string } & Record<string, unknown>>(
  type: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return browserAPI.runtime.sendMessage({ type, ...payload }) as Promise<T>;
}

const agentBackendIO: AgentBackendIO = {
  getAgents: () => sendMessage('acp_get_agents'),
  saveAgents: (agents) => sendMessage('acp_save_agents', { agents }),
  getBackend: () => sendMessage('agent_backend_get'),
  setBackend: (setting) => sendMessage('agent_backend_set', { setting }),
};
const agentPanel = new AgentPanelController(agentBackendIO);

// "Your agent outside the browser": the setting, the command to add Harbor to
// an agent, and sharing the current tab (docs/AGENT_REACHES_TABS.md).
const outsideAgents = initOutsideAgentsSection(
  {
    enabled: document.getElementById('outside-agents-enabled') as HTMLInputElement,
    command: document.getElementById('outside-agents-command') as HTMLElement,
    copy: document.getElementById('outside-agents-copy') as HTMLButtonElement,
    share: document.getElementById('outside-agents-share') as HTMLButtonElement,
    shareHint: document.getElementById('outside-agents-share-hint') as HTMLElement,
    list: document.getElementById('outside-agents-list') as HTMLElement,
  },
  {
    send: (message) => browserAPI.runtime.sendMessage(message),
    copy: async (text) => {
      await navigator.clipboard.writeText(text);
      showToast('Copied');
    },
  },
);
void outsideAgents.refresh();
browserAPI.tabs.onActivated?.addListener(() => { void outsideAgents.refresh(); });
browserAPI.tabs.onUpdated?.addListener((_tabId: number, changeInfo: { url?: string }) => {
  if (changeInfo.url) void outsideAgents.refresh();
});

let agentFormPreset: AgentPresetId | 'custom' | null = null;
/** Which agent (if any) the Add/Edit form is currently editing — Save/Check use this to decide whether to update that agent in place or add a new one. */
const agentFormState = new AgentFormState();
/** Agent ids currently being checked — disables that row's Check button (and the top one/form Check button, when it's the selected agent) so a person can't start a second check for the same agent from the UI either; the backend (acp-agent-check.ts) also dedupes. */
const checkingAgentIds = new Set<string>();

/**
 * Add/Save/Check all need a confirmed, current agent list first — never
 * act on one that hasn't loaded, which could make a save look like it's
 * wiping every other agent. Only the controls that aren't rebuilt by
 * `renderConfiguredAgents()`/`renderAgentBackendOptions()` on every
 * change: those two already bake `agentPanel.isLoaded` (and, for Check,
 * `checkingAgentIds`) into each button they create, so toggling them here
 * too would wrongly re-enable a Check button for an agent still being
 * checked.
 */
function setAgentControlsEnabled(enabled: boolean): void {
  addAgentBtn.disabled = !enabled;
  agentFormSave.disabled = !enabled;
  agentFormCheck.disabled = !enabled;
}

const welcomeAgentName = document.getElementById('welcome-agent-name') as HTMLElement;
const welcomeAvatarHarbor = document.getElementById('welcome-avatar-harbor') as HTMLElement;
const welcomeAvatarAgent = document.getElementById('welcome-avatar-agent') as HTMLElement;

/**
 * Names the agent sites run on in the welcome card, from the "Run sites on"
 * choice: the lighthouse for Harbor's built-in model, a sparkle for your own.
 */
function updateWelcomeAgent(): void {
  const selected = agentBackendSelect.selectedOptions[0];
  const ownAgent = Boolean(selected && selected.value);
  welcomeAgentName.textContent = ownAgent ? selected.textContent : 'Built-in model';
  welcomeAvatarHarbor.hidden = ownAgent;
  welcomeAvatarAgent.hidden = !ownAgent;
}

/**
 * Refreshes the "Run sites on" hint about Chrome's own Prompt API, shown
 * only on a page that has a native `LanguageModel` itself (Chrome; Firefox
 * never does). Named here, not in sidebar-builtin-model.ts, because it
 * reads the live backend selection and the cached default model.
 */
async function refreshSitesBackendHint(): Promise<void> {
  if (!hasNativeLanguageModel()) {
    sitesBackendHintEl.hidden = true;
    return;
  }
  try {
    const res = await sendMessage<{ ok: boolean; backend?: SitesBackend }>('llm_sites_backend');
    const backend: SitesBackend = res.ok && res.backend ? res.backend : 'none';
    const selected = agentBackendSelect.selectedOptions[0];
    const agentName = selected && selected.value ? (selected.textContent ?? undefined) : undefined;
    const defaultModel = cachedConfiguredModels.find((m) => m.is_default);
    sitesBackendHintEl.hidden = false;
    sitesBackendHintEl.textContent = sitesBackendHint(
      backend,
      { agentName, defaultModelName: defaultModel?.name },
      sitesBackendChangedSinceLoad,
    );
  } catch (err) {
    console.error('[Sidebar] Failed to load the sites backend:', err);
    sitesBackendHintEl.hidden = true;
  }
}

function renderAgentBackendOptions(): void {
  const selectedId = agentPanel.currentSelection;
  agentBackendSelect.innerHTML = '<option value="">Harbor (built-in model)</option>';
  for (const agent of agentPanel.currentAgents) {
    const option = document.createElement('option');
    option.value = agent.id;
    option.textContent = agent.name;
    agentBackendSelect.appendChild(option);
  }
  agentBackendSelect.value = selectedId ?? '';
  updateWelcomeAgent();
  agentCheckBtn.disabled = !agentPanel.isLoaded || !selectedId;
  void refreshSitesBackendHint();
}

function renderConfiguredAgents(): void {
  configuredAgentsEl.innerHTML = '';
  if (agentPanel.currentAgents.length === 0) {
    configuredAgentsEl.innerHTML = '<div class="no-models">No agents configured yet.</div>';
    return;
  }
  for (const agent of agentPanel.currentAgents) {
    const el = document.createElement('div');
    el.className = 'configured-model';
    const commandLine = document.createElement('div');
    commandLine.className = 'configured-model-id';
    commandLine.textContent = `${agent.command} ${agent.args.join(' ')}`.trim();
    const nameLine = document.createElement('div');
    nameLine.className = 'configured-model-name';
    nameLine.textContent = agent.name;
    const info = document.createElement('div');
    info.className = 'configured-model-info';
    info.append(nameLine, commandLine);

    const actions = document.createElement('div');
    actions.className = 'configured-model-actions';
    const checkBtn = document.createElement('button');
    checkBtn.className = 'btn btn-ghost btn-sm';
    checkBtn.title = 'Check';
    checkBtn.innerHTML = icon('zap');
    checkBtn.disabled = !agentPanel.isLoaded || checkingAgentIds.has(agent.id);
    checkBtn.addEventListener('click', () => runAgentCheck(agent, agentCheckStatus, checkBtn));
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-ghost btn-sm';
    editBtn.title = 'Edit';
    editBtn.innerHTML = icon('pencil');
    editBtn.disabled = !agentPanel.isLoaded;
    editBtn.addEventListener('click', () => openAgentForm(agent));
    const removeBtn = document.createElement('button');
    removeBtn.className = 'btn btn-ghost btn-sm';
    removeBtn.title = 'Remove';
    removeBtn.innerHTML = icon('x');
    removeBtn.disabled = !agentPanel.isLoaded;
    removeBtn.addEventListener('click', () => removeAgent(agent.id));
    actions.append(checkBtn, editBtn, removeBtn);

    el.append(info, actions);
    configuredAgentsEl.appendChild(el);
  }
}

async function loadAgentSettings(): Promise<void> {
  try {
    const result = await agentPanel.load();
    if (!result.ok) {
      console.error('[Sidebar] Failed to load agent settings:', result.error);
      setAgentControlsEnabled(false);
      return;
    }
    renderAgentBackendOptions();
    renderConfiguredAgents();
    setAgentControlsEnabled(true);
    updateLlmPanelForAgentSelection(result.selection);
  } catch (err) {
    console.error('[Sidebar] Failed to load agent settings:', err);
    setAgentControlsEnabled(false);
  }
}

/**
 * Hides the LLM Providers panel while the person has their own agent
 * selected: every model call then runs on the agent, so the built-in model's
 * settings don't do anything. Called on load and every time the selection
 * changes, including an agent being removed out from under it.
 */
function updateLlmPanelForAgentSelection(selectedAgentId: string | null): void {
  builtinModelGroup.hidden = selectedAgentId !== null;
  updateWelcomeAgent();
}

/**
 * Sets a status element's visible text and its `title` to the same string,
 * so a result CSS truncates with an ellipsis (#agent-check-status, the
 * header's one-line status next to "AGENT") still has the full text on
 * hover.
 */
function setStatusText(target: HTMLElement, text: string): void {
  target.textContent = text;
  target.title = text;
}

/**
 * Runs the "Check" flow for one agent and shows the result in `target`.
 * `button`, when given, is disabled for this agent's own duration — on top
 * of the backend's own per-agent dedupe (acp-agent-check.ts), so the
 * person can't start a second check for the same agent from the UI either.
 */
async function runAgentCheck(agent: ConfiguredAgent, target: HTMLElement, button?: HTMLButtonElement): Promise<void> {
  if (checkingAgentIds.has(agent.id)) return;
  checkingAgentIds.add(agent.id);
  if (button) button.disabled = true;
  setStatusText(target, 'Checking…');
  try {
    const result = await sendMessage<{ ok: boolean; message?: string; error?: string }>('acp_check_agent', {
      agentId: agent.id, name: agent.name, command: agent.command,
    });
    setStatusText(target, result.ok ? (result.message ?? 'Ready') : (result.error ?? 'Check failed'));
  } catch (err) {
    setStatusText(target, err instanceof Error ? err.message : 'Check failed');
  } finally {
    checkingAgentIds.delete(agent.id);
    if (button) button.disabled = !agentPanel.isLoaded;
  }
}

agentBackendSelect.addEventListener('change', async () => {
  const agentId = agentBackendSelect.value || null;
  const result = await agentPanel.selectBackend(agentId);
  if (!result.ok) {
    showToast(`Failed to switch agent: ${result.error}`, 'error');
    renderAgentBackendOptions(); // restore the select to the last known-good value
    return;
  }
  agentCheckBtn.disabled = !agentPanel.isLoaded || !agentId;
  updateLlmPanelForAgentSelection(agentId);
  sitesBackendChangedSinceLoad = true;
  void refreshSitesBackendHint();
  if (agentId) {
    const agent = agentPanel.currentAgents.find((a) => a.id === agentId);
    if (agent) await runAgentCheck(agent, agentCheckStatus);
  } else {
    setStatusText(agentCheckStatus, '');
  }
});

agentCheckBtn.addEventListener('click', async () => {
  const agentId = agentPanel.currentSelection;
  if (!agentId) {
    setStatusText(agentCheckStatus, 'Select an agent to check');
    return;
  }
  const agent = agentPanel.currentAgents.find((a) => a.id === agentId);
  if (agent) await runAgentCheck(agent, agentCheckStatus, agentCheckBtn);
});

/** Renders the docs-hint line for `preset` into `#agent-preset-docs-hint`, replacing whatever it held before. */
function renderAgentPresetDocsHint(preset: AgentPresetId): void {
  // textContent='' clears any previous render's children (same real-DOM
  // behavior `innerHTML=''` would give, without ever parsing a string as
  // markup) before appending the freshly built link.
  agentPresetDocsHint.textContent = '';
  agentPresetDocsHint.appendChild(buildAgentPresetDocsHint(AGENT_PRESETS[preset]));
  agentPresetDocsHint.style.display = 'block';
}

function resetAgentForm(): void {
  agentFormPreset = null;
  agentFormState.reset();
  agentFormName.value = '';
  agentFormCommand.value = '';
  agentFormArgs.value = '';
  agentFormCheckResult.textContent = '';
  agentFormCheckResult.title = '';
  agentPresetDocsHint.textContent = '';
  agentPresetDocsHint.style.display = 'none';
}

function openAgentForm(agent?: ConfiguredAgent): void {
  resetAgentForm();
  if (agent) {
    agentFormState.reset(agent);
    agentFormTitle.textContent = 'Edit agent';
    agentFormName.value = agent.name;
    agentFormCommand.value = agent.command;
    agentFormArgs.value = agent.args.join('\n');
  } else {
    agentFormTitle.textContent = 'Add agent';
  }
  agentForm.style.display = 'block';
}

agentFormCancel.addEventListener('click', () => {
  agentForm.style.display = 'none';
});

addAgentBtn.addEventListener('click', () => openAgentForm());

for (const preset of Object.keys(AGENT_PRESETS) as AgentPresetId[]) {
  document.getElementById(`agent-preset-${preset}`)?.addEventListener('click', async () => {
    agentFormPreset = preset;
    const p = AGENT_PRESETS[preset];
    agentFormName.value = p.name;
    // Resolved into the *visible* command field right away — Save later
    // reads this field as-is, so what's saved is always what's shown,
    // including any further edit the person makes to it.
    agentFormCommand.value = p.command;
    agentFormArgs.value = p.args.join('\n');
    renderAgentPresetDocsHint(preset);

    try {
      const resolveResponse = await sendMessage<{ ok: boolean; path?: string | null }>('acp_resolve_command', { name: p.command });
      // Only overwrite the field if the person hasn't already changed it
      // away from the preset's own bare command while this was in flight.
      if (resolveResponse.ok && resolveResponse.path && agentFormCommand.value === p.command) {
        agentFormCommand.value = resolveResponse.path;
      }
    } catch {
      // Keep the bare command; acp.open can still try it on PATH.
    }
  });
}
document.getElementById('agent-preset-custom')?.addEventListener('click', () => {
  agentFormPreset = 'custom';
  agentPresetDocsHint.textContent = '';
  agentPresetDocsHint.style.display = 'none';
});

/** The agent record Save/Check actually send: exactly the form's current fields, round-tripping any extra field (env) an edited agent carried. */
function agentFromCurrentForm(): ConfiguredAgent {
  const id = agentFormState.idFor(agentPanel.currentAgents, agentFormName.value || agentFormCommand.value);
  return agentFromForm(agentFormState.editingOriginal, id, agentFormName.value, agentFormCommand.value, agentFormArgs.value);
}

agentFormSave.addEventListener('click', async () => {
  agentFormSave.disabled = true;
  try {
    const agent = agentFromCurrentForm();
    const result = await agentPanel.saveAgent(agent);
    if (!result.ok) {
      showToast(`Failed to save agent: ${result.error}`, 'error');
      return;
    }
    renderAgentBackendOptions();
    renderConfiguredAgents();
    showToast(`Saved "${agent.name}"`, 'success');
    agentForm.style.display = 'none';
  } finally {
    agentFormSave.disabled = false;
  }
});

agentFormCheck.addEventListener('click', async () => {
  const agent = agentFromCurrentForm();
  if (checkingAgentIds.has(agent.id)) return;
  agentFormCheck.disabled = true;
  try {
    // acp.open only starts an already-configured agent, so Check saves the
    // form's current agent first, the same as pressing Save would.
    const result = await agentPanel.saveAgent(agent);
    if (!result.ok) {
      agentFormCheckResult.textContent = result.error;
      return;
    }
    // The form now edits the agent Check just saved — a later Save on the
    // same form must update it in place, not add a duplicate under a
    // freshly generated id (agent-form-state.ts).
    agentFormState.trackSaved(agent);
    renderAgentBackendOptions();
    renderConfiguredAgents();
    await runAgentCheck(agent, agentFormCheckResult);
  } catch (err) {
    agentFormCheckResult.textContent = err instanceof Error ? err.message : 'Check failed';
  } finally {
    agentFormCheck.disabled = false;
  }
});

async function removeAgent(id: string): Promise<void> {
  const result = await agentPanel.removeAgent(id);
  if (!result.ok) {
    showToast(`Failed to remove agent: ${result.error}`, 'error');
    return;
  }
  renderAgentBackendOptions();
  renderConfiguredAgents();
  if (result.selectionCleared) {
    setStatusText(agentCheckStatus, '');
    updateLlmPanelForAgentSelection(null);
  }
  showToast('Agent removed');
}

void loadAgentSettings();

// =============================================================================
// Permissions Panel
// =============================================================================

const permissionsPanelHeader = document.getElementById('permissions-panel-header') as HTMLDivElement;
const permissionsPanelToggle = document.getElementById('permissions-panel-toggle') as HTMLSpanElement;
const permissionsList = document.getElementById('permissions-list') as HTMLDivElement;
const refreshPermissionsBtn = document.getElementById('refresh-permissions-btn') as HTMLButtonElement;

type PermissionStatusEntry = {
  origin: string;
  scopes: Record<string, string>;
  // model:prompt/model:tools can each hold a separate allow per backend
  // (policy/backend-grant.ts) — invisible in `scopes` above once this
  // exists, since the flat field reads 'not-granted' in that case. See
  // listAllPermissions (policy/permissions.ts).
  backendAllows?: Record<string, Record<string, string>>;
  allowedTools?: string[];
  agentOrigins?: string[];
  deniedAgentOrigins?: string[];
};

/** "built-in" for the built-in model, or the bare agent id for `acp:<agentId>` — used only for this list's own badges, not the consent prompt's own (real) agent-name lookup. */
function backendTagLabel(tag: string): string {
  return tag === 'builtin' ? 'built-in' : tag.replace(/^acp:/, '');
}

async function loadPermissions(): Promise<void> {
  try {
    const response = await browserAPI.runtime.sendMessage({ type: 'list_all_permissions' }) as {
      type: string;
      permissions?: PermissionStatusEntry[];
    };

    if (response?.permissions) {
      renderPermissions(response.permissions);
    }
  } catch (err) {
    console.error('[Sidebar] Failed to load permissions:', err);
    permissionsList.innerHTML = '<div class="empty-state">Failed to load permissions.</div>';
  }
}

function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function renderPermissions(permissions: PermissionStatusEntry[]): void {
  if (permissions.length === 0) {
    permissionsList.innerHTML = '<div class="empty-state">No site permissions granted yet.</div>';
    return;
  }

  permissionsList.innerHTML = permissions.map((perm) => {
    const grantedScopes = Object.entries(perm.scopes)
      .filter(([, status]) => status === 'granted-always' || status === 'granted-once')
      .map(([scope, status]) => ({ scope, status }));

    const deniedScopes = Object.entries(perm.scopes)
      .filter(([, status]) => status === 'denied')
      .map(([scope]) => scope);

    // Per-backend allows (model:prompt/model:tools) aren't in `perm.scopes`
    // at all once they exist there — each gets its own badge, labelled by
    // backend, e.g. "Prompt (goose)" / "Prompt (built-in)".
    const backendAllowBadges = Object.entries(perm.backendAllows ?? {}).flatMap(([scope, allows]) =>
      Object.entries(allows).map(([backendTag, status]) => {
        const label = scope.split(':')[1] || scope;
        const isOnce = status === 'granted-once';
        const badgeClass = isOnce ? 'permission-scope-badge temporary' : 'permission-scope-badge';
        const suffix = isOnce ? ` <span class="permission-temp-label" title="This time only">${icon('clock', { size: 11, label: 'This time only' })}</span>` : '';
        return `<span class="${badgeClass}">${escapeHtml(label)} (${escapeHtml(backendTagLabel(backendTag))})${suffix}</span>`;
      })
    );

    const scopeBadges = [
      ...grantedScopes.map(({ scope, status }) => {
        const label = scope.split(':')[1] || scope;
        const isOnce = status === 'granted-once';
        const badgeClass = isOnce ? 'permission-scope-badge temporary' : 'permission-scope-badge';
        const suffix = isOnce ? ` <span class="permission-temp-label" title="This time only">${icon('clock', { size: 11, label: 'This time only' })}</span>` : '';
        return `<span class="${badgeClass}">${escapeHtml(label)}${suffix}</span>`;
      }),
      ...backendAllowBadges,
      ...deniedScopes.map((scope) => {
        const label = scope.split(':')[1] || scope;
        return `<span class="permission-scope-badge denied">${escapeHtml(label)} ${icon('x', { size: 11, label: 'denied' })}</span>`;
      }),
    ].join('');

    let toolsHtml = '';
    if (perm.allowedTools && perm.allowedTools.length > 0) {
      const toolBadges = perm.allowedTools.map((tool) => {
        const toolName = toolDisplayName(tool);
        return `<span class="permission-tool-badge">${escapeHtml(toolName)}</span>`;
      }).join('');

      toolsHtml = `
        <div class="permission-tools-section">
          <div class="permission-tools-title">Allowed Tools</div>
          <div class="permission-tools-list">${toolBadges}</div>
        </div>
      `;
    }

    let agentSitesHtml = '';
    if ((perm.agentOrigins?.length ?? 0) > 0 || (perm.deniedAgentOrigins?.length ?? 0) > 0) {
      const siteBadges = [
        ...(perm.agentOrigins ?? []).map((site) => `<span class="permission-tool-badge">${escapeHtml(site)}</span>`),
        ...(perm.deniedAgentOrigins ?? []).map(
          (site) => `<span class="permission-scope-badge denied">${escapeHtml(site)} ${icon('x', { size: 11, label: 'denied' })}</span>`,
        ),
      ].join('');
      agentSitesHtml = `
        <div class="permission-tools-section">
          <div class="permission-tools-title">Agents on these sites</div>
          <div class="permission-tools-list">${siteBadges}</div>
        </div>
      `;
    }

    return `
      <div class="permission-origin-item" data-origin="${escapeHtml(perm.origin)}">
        <div class="permission-origin-header">
          <span class="permission-origin-name">${escapeHtml(perm.origin)}</span>
        </div>
        <div class="permission-scopes">
          ${scopeBadges || '<span style="color: var(--color-text-muted); font-size: 11px;">No scopes</span>'}
        </div>
        ${toolsHtml}
        ${agentSitesHtml}
        <div class="permission-actions">
          <button class="btn btn-sm btn-danger revoke-permissions-btn" data-origin="${escapeHtml(perm.origin)}">Revoke All</button>
        </div>
      </div>
    `;
  }).join('');

  // Add event listeners for revoke buttons
  permissionsList.querySelectorAll('.revoke-permissions-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const origin = (btn as HTMLElement).dataset.origin!;
      if (!confirm(`Revoke all permissions for ${origin}?`)) return;

      try {
        await browserAPI.runtime.sendMessage({ type: 'revoke_origin_permissions', origin });
        await loadPermissions();
        showToast('Permissions revoked');
      } catch (err) {
        console.error('[Sidebar] Failed to revoke permissions:', err);
        showToast('Failed to revoke permissions', 'error');
      }
    });
  });
}

// Setup permissions panel toggle
setupPanelToggle(permissionsPanelHeader, permissionsPanelToggle, permissionsList);

// Refresh permissions button
refreshPermissionsBtn?.addEventListener('click', async (e) => {
  e.stopPropagation();
  refreshPermissionsBtn.disabled = true;
  await loadPermissions();
  refreshPermissionsBtn.disabled = false;
});

// Listen for permission changes from background
browserAPI.runtime.onMessage.addListener((message) => {
  if (message?.type === 'permissions_changed') {
    loadPermissions();
  }
  return false;
});

// Load permissions on startup
loadPermissions();

// =============================================================================
// Activity Panel (audit log feed)
// =============================================================================

const activityList = document.getElementById('activity-list') as HTMLDivElement | null;
const activitySummary = document.getElementById('activity-summary') as HTMLDivElement | null;
const activityBody = document.getElementById('activity-body') as HTMLDivElement | null;
const activityPanelHeader = document.getElementById('activity-panel-header') as HTMLDivElement | null;
const activityPanelToggle = document.getElementById('activity-panel-toggle') as HTMLSpanElement | null;
const refreshActivityBtn = document.getElementById('refresh-activity-btn') as HTMLButtonElement | null;
const activityFilterEffect = document.getElementById('activity-filter-effect') as HTMLSelectElement | null;

if (activityPanelHeader && activityPanelToggle && activityBody) {
  setupPanelToggle(activityPanelHeader, activityPanelToggle, activityBody);
  // Opening the panel is what clears the toolbar badge for unseen turns, so
  // reload it now rather than on the next 5-second tick.
  activityPanelHeader.addEventListener('click', () => {
    if (!activityBody.classList.contains('collapsed')) loadActivity();
  });
}

const agentTurnsListEl = document.getElementById('agent-turns-list') as HTMLDivElement | null;
const agentTurns = agentTurnsListEl && activityBody && activityPanelToggle
  ? initAgentTurnsSection({
      list: agentTurnsListEl,
      panelBody: activityBody,
      openPanel: () => {
        activityBody.classList.remove('collapsed');
        activityPanelToggle.classList.remove('collapsed');
        document.getElementById('activity-panel')?.scrollIntoView({ block: 'start' });
      },
      io: {
        list: async () => {
          const res = await browserAPI.runtime.sendMessage({ type: 'agent_turns.list' }) as {
            ok?: boolean; turns?: import('./page-api/agent-turns').AgentTurnRecord[]; unseen?: number;
          };
          return res?.ok && res.turns ? { turns: res.turns, unseen: res.unseen ?? 0 } : null;
        },
        markSeen: async () => { await browserAPI.runtime.sendMessage({ type: 'agent_turns.mark_seen' }); },
      },
    })
  : null;

type AuditTraceStep = {
  tier: number;
  source: string;
  effect?: string;
  reason?: string;
  rule?: { id: string };
};

type AuditRecordView = {
  id: string;
  timestamp: number;
  origin: string;
  action: string;
  effect: 'allow' | 'ask' | 'preview' | 'deny';
  tier: number;
  source: string;
  rule?: { id: string };
  reason: string;
  errorCode?: string;
  labelsIn: string[];
  labelsOut: string[];
  trace?: AuditTraceStep[];
  resource?: { server?: string; tool?: string; host?: string; path?: string };
  isSubagent?: boolean;
};

type AuditSummary = {
  totalDecisions: number;
  byEffect: Record<string, number>;
  byOrigin: Record<string, number>;
  labelEgressDenials: number;
  quarantines: number;
};

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString();
}

function effectBadge(effect: string): string {
  const colorMap: Record<string, string> = {
    allow: 'var(--color-success)',
    ask: 'var(--color-warning)',
    preview: 'var(--color-info)',
    deny: 'var(--color-error)',
  };
  const c = colorMap[effect] ?? 'var(--color-text-muted)';
  return `<span style="background:${c};color:var(--color-text-inverse);padding:1px 8px;border-radius:999px;font-size:10px;font-weight:600;">${escapeHtml(effect)}</span>`;
}

function renderTrace(trace: AuditTraceStep[] | undefined): string {
  if (!trace || trace.length === 0) {
    return '<em style="color:var(--color-text-muted);">No tier-by-tier trace recorded for this decision.</em>';
  }
  return `<table style="width:100%;border-collapse:collapse;font-size:11px;">
    <thead><tr style="text-align:left;color:var(--color-text-muted);">
      <th style="padding:2px 6px;">Tier</th>
      <th style="padding:2px 6px;">Source</th>
      <th style="padding:2px 6px;">Effect</th>
      <th style="padding:2px 6px;">Reason</th>
    </tr></thead>
    <tbody>
      ${trace.map((s) => `
        <tr>
          <td style="padding:2px 6px;color:var(--color-text-muted);">${s.tier}</td>
          <td style="padding:2px 6px;"><code>${escapeHtml(s.source)}</code></td>
          <td style="padding:2px 6px;">${s.effect ? effectBadge(s.effect) : '—'}</td>
          <td style="padding:2px 6px;">${escapeHtml(s.reason ?? '')}</td>
        </tr>`).join('')}
    </tbody>
  </table>`;
}

function renderActivityDetail(record: AuditRecordView): string {
  const labels = (record.labelsIn.length || record.labelsOut.length)
    ? `<div style="margin-bottom:6px;">
        ${record.labelsIn.length ? `<div><strong>Labels in:</strong> ${escapeHtml(record.labelsIn.join(', '))}</div>` : ''}
        ${record.labelsOut.length ? `<div><strong>Labels out:</strong> ${escapeHtml(record.labelsOut.join(', '))}</div>` : ''}
      </div>`
    : '';
  const resource = record.resource && Object.values(record.resource).some(Boolean)
    ? `<div style="margin-bottom:6px;"><strong>Resource:</strong> <code>${escapeHtml(JSON.stringify(record.resource))}</code></div>`
    : '';
  const errorCode = record.errorCode ? `<div style="margin-bottom:6px;"><strong>Error:</strong> <code>${escapeHtml(record.errorCode)}</code></div>` : '';
  return `
    <div>
      <div style="font-weight:600;margin-bottom:4px;">Why?</div>
      <div style="margin-bottom:4px;">${escapeHtml(record.reason)}</div>
      ${resource}
      ${labels}
      ${errorCode}
      <div style="margin-top:6px;">${renderTrace(record.trace)}</div>
    </div>
  `;
}

function toggleActivityDetail(row: HTMLElement): void {
  const detail = row.querySelector('.activity-detail') as HTMLElement | null;
  if (!detail) return;
  if (detail.style.display === 'block') {
    detail.style.display = 'none';
    detail.innerHTML = '';
    return;
  }
  const json = row.dataset.recordJson;
  if (!json) return;
  let record: AuditRecordView | null = null;
  try {
    record = JSON.parse(decodeURIComponent(json)) as AuditRecordView;
  } catch {
    return;
  }
  detail.innerHTML = renderActivityDetail(record);
  detail.style.display = 'block';
}

async function loadActivity(): Promise<void> {
  if (!activityList || !activitySummary) return;
  const filterEffect = activityFilterEffect?.value || undefined;
  void agentTurns?.refresh();
  try {
    const [recordsResp, summaryResp] = await Promise.all([
      browserAPI.runtime.sendMessage({
        type: 'audit.query',
        filters: {
          effect: filterEffect,
          // Show roughly the last 200 records — a typical session generates
          // dozens; this gives the user enough scrollback without bloating
          // the DOM.
          limit: 200,
        },
      }) as Promise<{ ok?: boolean; records?: AuditRecordView[]; error?: string }>,
      browserAPI.runtime.sendMessage({ type: 'audit.summarize' }) as Promise<{
        ok?: boolean;
        summary?: AuditSummary;
      }>,
    ]);

    if (summaryResp?.ok && summaryResp.summary) {
      const s = summaryResp.summary;
      const parts: string[] = [`${s.totalDecisions} decisions`];
      if (s.byEffect.allow) parts.push(`${s.byEffect.allow} allowed`);
      if (s.byEffect.deny) parts.push(`${s.byEffect.deny} denied`);
      if (s.byEffect.ask) parts.push(`${s.byEffect.ask} prompted`);
      if (s.labelEgressDenials) parts.push(`${s.labelEgressDenials} label-flow blocks`);
      if (s.quarantines) parts.push(`${s.quarantines} quarantines`);
      activitySummary.textContent = parts.join(' · ');
    } else {
      activitySummary.textContent = '—';
    }

    if (!recordsResp?.ok || !recordsResp.records) {
      activityList.innerHTML = '<div class="empty-state">No activity yet.</div>';
      return;
    }
    if (recordsResp.records.length === 0) {
      activityList.innerHTML = '<div class="empty-state">No activity yet.</div>';
      return;
    }
    // Render newest first.
    const rows = recordsResp.records.slice().reverse().map((r) => {
      const labels = r.labelsOut.length ? `<span style="font-size:10px;color:var(--color-text-muted);margin-left:6px;">${icon('tag', { size: 10 })} ${escapeHtml(r.labelsOut.join(','))}</span>` : '';
      const tier = `<span style="font-size:10px;color:var(--color-text-muted);">tier ${r.tier}</span>`;
      const rule = r.rule ? `<span style="font-size:10px;color:var(--color-text-muted);margin-left:6px;">rule:${escapeHtml(r.rule.id)}</span>` : '';
      const recordJson = encodeURIComponent(JSON.stringify(r));
      return `
        <div class="activity-row" data-record-id="${escapeHtml(r.id)}" data-record-json="${recordJson}" style="padding:6px 0;border-bottom:1px solid var(--color-border-subtle);cursor:pointer;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;">
              ${effectBadge(r.effect)}
              <code style="font-size:11px;font-weight:600;flex-shrink:0;">${escapeHtml(r.action)}</code>
              <span style="font-size:11px;color:var(--color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.origin)}</span>
            </div>
            <span style="font-size:10px;color:var(--color-text-muted);flex-shrink:0;">${fmtTime(r.timestamp)}</span>
          </div>
          <div style="font-size:11px;color:var(--color-text-muted);margin-top:2px;">${escapeHtml(r.reason)} · ${tier}${rule}${labels} · <a class="activity-why-link" data-record-id="${escapeHtml(r.id)}" style="color:var(--color-accent-primary);text-decoration:underline;cursor:pointer;">Why?</a></div>
          <div class="activity-detail" data-detail-for="${escapeHtml(r.id)}" style="display:none;margin-top:6px;padding:6px;background:var(--color-surface-tertiary);border-radius:4px;font-size:11px;"></div>
        </div>`;
    }).join('');
    activityList.innerHTML = rows;
    // Wire up Why? affordance and clickable rows.
    activityList.querySelectorAll('.activity-row').forEach((rowEl) => {
      rowEl.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('.activity-why-link')) return; // handled below
        toggleActivityDetail(rowEl as HTMLElement);
      });
    });
    activityList.querySelectorAll('.activity-why-link').forEach((linkEl) => {
      linkEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = (linkEl as HTMLElement).closest('.activity-row') as HTMLElement | null;
        if (row) toggleActivityDetail(row);
      });
    });
  } catch (err) {
    console.error('[Sidebar] Failed to load activity:', err);
    activityList.innerHTML = '<div class="empty-state">Failed to load activity.</div>';
  }
}

if (refreshActivityBtn) {
  refreshActivityBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    loadActivity();
  });
}
if (activityFilterEffect) {
  activityFilterEffect.addEventListener('click', (e) => e.stopPropagation());
  activityFilterEffect.addEventListener('change', (e) => {
    e.stopPropagation();
    loadActivity();
  });
}

// Refresh the feed every 5 seconds while the panel is visible. We
// pause auto-refresh whenever the user has expanded a row's "Why?"
// detail panel, so they don't lose their place mid-investigation.
setInterval(() => {
  const body = document.getElementById('activity-body');
  if (!body || body.classList.contains('collapsed')) return;
  const expanded = activityList?.querySelector('.activity-detail[style*="display: block"]');
  if (expanded) return;
  loadActivity();
}, 5_000);

loadActivity();

// =============================================================================
// OAuth App Credentials Panel
// =============================================================================

const oauthProviderConfigs: Array<{ id: string; name: string; helpUrl: string }> = [
  {
    id: 'google',
    name: 'Google',
    helpUrl: 'https://console.cloud.google.com/apis/credentials',
  },
  {
    id: 'github',
    name: 'GitHub',
    helpUrl: 'https://github.com/settings/developers',
  },
];

async function loadOAuthCredentialsStatus(): Promise<void> {
  try {
    const response = await browserAPI.runtime.sendMessage({ type: 'oauth_get_credentials_status' }) as {
      ok: boolean;
      providers?: Record<string, { configured: boolean; client_id_preview?: string }>;
      error?: string;
    };

    if (response?.ok && response.providers) {
      renderOAuthProviders(response.providers);
      
      // Update header status
      const configuredCount = Object.values(response.providers).filter(p => p.configured).length;
      if (configuredCount > 0) {
        oauthStatusIndicator.className = 'status-indicator connected';
        oauthStatusText.className = 'status-text connected';
        oauthStatusText.textContent = `${configuredCount} configured`;
      } else {
        oauthStatusIndicator.className = 'status-indicator disconnected';
        oauthStatusText.className = 'status-text disconnected';
        oauthStatusText.textContent = 'Not configured';
      }
    } else {
      // Bridge not connected or error - show a simple message, don't block
      oauthProvidersList.innerHTML = '<div class="no-providers">Waiting for bridge...</div>';
      oauthStatusIndicator.className = 'status-indicator connecting';
      oauthStatusText.className = 'status-text connecting';
      oauthStatusText.textContent = 'Loading...';
    }
  } catch (err) {
    console.error('[Sidebar] Failed to load OAuth credentials status:', err);
    oauthProvidersList.innerHTML = '<div class="no-providers">Failed to load</div>';
    oauthStatusIndicator.className = 'status-indicator disconnected';
    oauthStatusText.className = 'status-text disconnected';
    oauthStatusText.textContent = 'Error';
  }
}

function renderOAuthProviders(providers: Record<string, { configured: boolean; client_id_preview?: string }>): void {
  oauthProvidersList.innerHTML = '';
  
  for (const config of oauthProviderConfigs) {
    const status = providers[config.id];
    const isConfigured = status?.configured ?? false;
    
    const el = document.createElement('div');
    el.className = `detected-provider ${isConfigured ? 'available' : 'needs-config'}`;
    
    const statusText = isConfigured 
      ? `Configured${status?.client_id_preview ? ` (${status.client_id_preview})` : ''}`
      : 'Not configured';
    const statusClass = isConfigured ? 'available' : 'needs-config';
    
    const actionHtml = isConfigured
      ? `<button class="btn btn-ghost btn-sm oauth-remove-btn" data-provider="${config.id}" title="Remove credentials">${icon('x', { label: 'Remove credentials' })}</button>`
      : `<button class="btn btn-secondary btn-sm oauth-configure-btn" data-provider="${config.id}">Configure</button>`;
    
    el.innerHTML = `
      <div class="detected-provider-info">
        <div class="detected-provider-name">${config.name}</div>
        <div class="detected-provider-status ${statusClass}">${statusText}</div>
      </div>
      <div class="detected-provider-action">${actionHtml}</div>
    `;
    
    oauthProvidersList.appendChild(el);
  }
  
  // Event listeners for configure buttons
  oauthProvidersList.querySelectorAll('.oauth-configure-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const provider = (btn as HTMLElement).dataset.provider;
      if (provider) showOAuthConfigForm(provider);
    });
  });
  
  // Event listeners for remove buttons
  oauthProvidersList.querySelectorAll('.oauth-remove-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = (btn as HTMLElement).dataset.provider;
      if (!provider) return;
      if (!confirm(`Remove your ${provider} sign-in details?`)) return;
      
      (btn as HTMLButtonElement).disabled = true;
      try {
        const response = await browserAPI.runtime.sendMessage({
          type: 'oauth_remove_credentials',
          provider,
        }) as { ok: boolean; error?: string };
        
        if (response.ok) {
          showToast(`Removed ${provider} credentials`);
          await loadOAuthCredentialsStatus();
        } else {
          showToast(`Failed: ${response.error}`, 'error');
        }
      } catch (err) {
        showToast('Failed to remove credentials', 'error');
      }
      (btn as HTMLButtonElement).disabled = false;
    });
  });
}

function showOAuthConfigForm(provider: string): void {
  configuringOAuthProvider = provider;
  const config = oauthProviderConfigs.find(p => p.id === provider);
  const displayName = config?.name ?? provider;
  
  oauthConfigProviderName.textContent = `Configure ${displayName}`;
  oauthHelpLink.href = config?.helpUrl ?? '#';
  oauthClientIdInput.value = '';
  oauthClientSecretInput.value = '';
  oauthConfigForm.style.display = 'block';
  oauthClientIdInput.focus();
}

function hideOAuthConfigForm(): void {
  configuringOAuthProvider = null;
  oauthConfigForm.style.display = 'none';
  oauthClientIdInput.value = '';
  oauthClientSecretInput.value = '';
}

// OAuth config save button
oauthConfigSaveBtn?.addEventListener('click', async () => {
  if (!configuringOAuthProvider) return;
  
  const clientId = oauthClientIdInput.value.trim();
  const clientSecret = oauthClientSecretInput.value.trim();
  
  if (!clientId || !clientSecret) {
    showToast('Please enter both the client ID and the client secret', 'error');
    return;
  }
  
  oauthConfigSaveBtn.disabled = true;
  oauthConfigSaveBtn.textContent = 'Saving...';
  
  try {
    const response = await browserAPI.runtime.sendMessage({
      type: 'oauth_set_credentials',
      provider: configuringOAuthProvider,
      client_id: clientId,
      client_secret: clientSecret,
    }) as { ok: boolean; error?: string };
    
    if (response.ok) {
      showToast(`${configuringOAuthProvider} credentials saved!`, 'success');
      hideOAuthConfigForm();
      await loadOAuthCredentialsStatus();
    } else {
      showToast(`Failed: ${response.error}`, 'error');
    }
  } catch (err) {
    showToast('Failed to save credentials', 'error');
    console.error('Failed to save OAuth credentials:', err);
  }
  
  oauthConfigSaveBtn.disabled = false;
  oauthConfigSaveBtn.textContent = 'Save';
});

// OAuth config cancel button
oauthConfigCancelBtn?.addEventListener('click', hideOAuthConfigForm);

// Setup OAuth panel toggle
setupPanelToggle(oauthPanelHeader, oauthPanelToggle, oauthPanelBody);

// Load OAuth credentials status on startup (with retry until bridge is ready)
(async function loadOAuthWithRetry() {
  const maxRetries = 10;
  const retryDelay = 1000;
  
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await browserAPI.runtime.sendMessage({ type: 'oauth_get_credentials_status' }) as {
        ok: boolean;
        providers?: Record<string, { configured: boolean; client_id_preview?: string }>;
      };
      
      if (response?.ok && response.providers) {
        renderOAuthProviders(response.providers);
        const configuredCount = Object.values(response.providers).filter(p => p.configured).length;
        if (configuredCount > 0) {
          oauthStatusIndicator.className = 'status-indicator connected';
          oauthStatusText.className = 'status-text connected';
          oauthStatusText.textContent = `${configuredCount} configured`;
        } else {
          oauthStatusIndicator.className = 'status-indicator disconnected';
          oauthStatusText.className = 'status-text disconnected';
          oauthStatusText.textContent = 'Not configured';
        }
        return; // Success, stop retrying
      }
    } catch {
      // Will retry
    }
    
    // Wait before retrying
    await new Promise(resolve => setTimeout(resolve, retryDelay));
  }
  
  // Max retries reached
  console.warn('[Sidebar] Failed to load OAuth status after retries');
})();

// =============================================================================
// Browser Agent Capabilities (feature flag toggles)
// =============================================================================

const apiTogglesHeader = document.getElementById('api-toggles-header') as HTMLDivElement;
const apiTogglesToggle = document.getElementById('api-toggles-toggle') as HTMLSpanElement;
const apiTogglesBody = document.getElementById('api-toggles-body') as HTMLDivElement;

const flagTextGeneration = document.getElementById('flag-textGeneration') as HTMLInputElement;
const flagToolCalling = document.getElementById('flag-toolCalling') as HTMLInputElement;
const flagToolAccess = document.getElementById('flag-toolAccess') as HTMLInputElement;
const flagBrowserInteraction = document.getElementById('flag-browserInteraction') as HTMLInputElement;
const flagBrowserControl = document.getElementById('flag-browserControl') as HTMLInputElement;
const flagMultiAgent = document.getElementById('flag-multiAgent') as HTMLInputElement;
const featureFlagReloadHint = document.getElementById('feature-flag-reload-hint') as HTMLDivElement;

setupPanelToggle(apiTogglesHeader, apiTogglesToggle, apiTogglesBody);

async function initFeatureFlags(): Promise<void> {
  const flags = await getFeatureFlags();

  flagTextGeneration.checked = flags.textGeneration;
  flagToolCalling.checked = flags.toolCalling;
  flagToolAccess.checked = flags.toolAccess;
  flagBrowserInteraction.checked = flags.browserInteraction;
  flagBrowserControl.checked = flags.browserControl;
  flagMultiAgent.checked = flags.multiAgent;
}

function setupFeatureFlagListeners(): void {
  const inputs: Array<{ el: HTMLInputElement; key: keyof FeatureFlags }> = [
    { el: flagTextGeneration, key: 'textGeneration' },
    { el: flagToolCalling, key: 'toolCalling' },
    { el: flagToolAccess, key: 'toolAccess' },
    { el: flagBrowserInteraction, key: 'browserInteraction' },
    { el: flagBrowserControl, key: 'browserControl' },
    { el: flagMultiAgent, key: 'multiAgent' },
  ];

  for (const { el, key } of inputs) {
    el.addEventListener('change', async () => {
      await setFeatureFlags({ [key]: el.checked });

      // Show reload hint
      featureFlagReloadHint.classList.add('visible');

      showToast(`${key} ${el.checked ? 'enabled' : 'disabled'}`, 'success');
    });
  }
}

initFeatureFlags().catch((err) => console.error('[Sidebar] Failed to load feature flags:', err));
setupFeatureFlagListeners();

// =============================================================================
// Directory and reload
// =============================================================================

const openDirectoryBtn = document.getElementById('open-directory-btn') as HTMLButtonElement;
const reloadExtensionBtn = document.getElementById('reload-extension-btn') as HTMLButtonElement;

// Open Directory button - opens the MCP server directory
openDirectoryBtn.addEventListener('click', async () => {
  try {
    const directoryUrl = browserAPI.runtime.getURL('directory.html');
    console.log('[Sidebar] Opening directory at:', directoryUrl);
    await browserAPI.tabs.create({ url: directoryUrl });
  } catch (err) {
    console.error('[Sidebar] Failed to open directory:', err);
    showToast('Failed to open directory');
  }
});

// Reload Extension button
reloadExtensionBtn.addEventListener('click', async () => {
  try {
    await browserAPI.runtime.reload();
  } catch (err) {
    console.error('[Sidebar] Failed to reload:', err);
    showToast('Failed to reload extension');
  }
});

// =============================================================================
// Tool Tester Panel
// =============================================================================

const toolTesterHeader = document.getElementById('tool-tester-header') as HTMLDivElement;
const toolTesterToggle = document.getElementById('tool-tester-toggle') as HTMLSpanElement;
const toolTesterBody = document.getElementById('tool-tester-body') as HTMLDivElement;
const toolTesterServerSelect = document.getElementById('tool-tester-server') as HTMLSelectElement;
const toolTesterToolSelect = document.getElementById('tool-tester-tool') as HTMLSelectElement;
const toolTesterSchemaDiv = document.getElementById('tool-tester-schema') as HTMLDivElement;
const toolTesterArgsInput = document.getElementById('tool-tester-args') as HTMLTextAreaElement;
const toolTesterHint = document.getElementById('tool-tester-hint') as HTMLDivElement;
const toolTesterRunBtn = document.getElementById('tool-tester-run') as HTMLButtonElement;
const toolTesterResultDiv = document.getElementById('tool-tester-result') as HTMLDivElement;
const toolTesterOutput = document.getElementById('tool-tester-output') as HTMLElement;
const toolTesterParsed = document.getElementById('tool-tester-parsed') as HTMLDivElement;
const toolTesterCopyBtn = document.getElementById('tool-tester-copy') as HTMLButtonElement;

function renderSearchResultParsed(data: Record<string, unknown>): string {
  const query = typeof data.query === 'string' ? data.query : '';
  const articles = Array.isArray(data.articles) ? data.articles : [];
  const urls = Array.isArray(data.articleUrls) ? data.articleUrls : [];
  const parts: string[] = [];
  if (query) parts.push(`<div class="form-label" style="margin-bottom: var(--space-1);">Query: ${escapeHtml(query)}</div>`);
  if (articles.length > 0) {
    parts.push('<table style="width:100%; border-collapse: collapse; margin-bottom: var(--space-2);"><thead><tr><th style="text-align:left; padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">Title</th><th style="text-align:left; padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">Author</th><th style="text-align:left; padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">Date</th></tr></thead><tbody>');
    for (const a of articles.slice(0, 20)) {
      const row = a as Record<string, unknown>;
      const title = escapeHtml(String(row.title ?? ''));
      const author = escapeHtml(String(row.author ?? ''));
      const date = escapeHtml(String(row.date ?? row.dateISO ?? ''));
      parts.push(`<tr><td style="padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">${title}</td><td style="padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">${author}</td><td style="padding: 4px 6px; border-bottom: 1px solid var(--color-border-default);">${date}</td></tr>`);
    }
    parts.push('</tbody></table>');
    if (articles.length > 20) parts.push(`<div style="color: var(--color-text-muted);">… and ${articles.length - 20} more</div>`);
  }
  if (urls.length > 0) parts.push(`<div style="color: var(--color-text-muted);">Article URLs: ${urls.length}</div>`);
  return parts.join('');
}

type ToolInfo = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

type ServerWithTools = {
  id: string;
  name: string;
  running: boolean;
  tools?: ToolInfo[];
};

let cachedServersWithTools: ServerWithTools[] = [];

// Setup panel toggle
setupPanelToggle(toolTesterHeader, toolTesterToggle, toolTesterBody);

// Load servers into the dropdown when panel opens
async function loadToolTesterServers(): Promise<void> {
  try {
    const response = await browserAPI.runtime.sendMessage({ type: 'sidebar_get_servers' });
    console.log('[Tool Tester] Got servers response:', response);
    if (!response?.ok) return;
    
    cachedServersWithTools = response.servers as ServerWithTools[];
    console.log('[Tool Tester] Servers:', cachedServersWithTools.map(s => ({ 
      id: s.id, 
      name: s.name, 
      running: s.running, 
      toolCount: s.tools?.length 
    })));
    
    // Populate server dropdown
    const runningIds = new Set(cachedServersWithTools.filter((s) => s.running).map((s) => s.id));
    toolTesterServerSelect.innerHTML = '<option value="">Select a server...</option>';
    for (const server of cachedServersWithTools) {
      if (server.running) {
        const option = document.createElement('option');
        option.value = server.id;
        const toolCount = server.tools?.length || 0;
        option.textContent = `${server.name} (${toolCount} tools)`;
        toolTesterServerSelect.appendChild(option);
      }
    }
    // If currently selected server is no longer running/listed, clear selection and tools
    const currentId = toolTesterServerSelect.value;
    if (currentId && !runningIds.has(currentId)) {
      toolTesterServerSelect.value = '';
      toolTesterToolSelect.innerHTML = '<option value="">Select a tool...</option>';
      toolTesterSchemaDiv.style.display = 'none';
      toolTesterRunBtn.disabled = true;
      toolTesterResultDiv.style.display = 'none';
    }
  } catch (err) {
    console.error('[Sidebar] Failed to load servers for tool tester:', err);
  }
}

// When server is selected, populate tools dropdown
toolTesterServerSelect.addEventListener('change', async () => {
  const serverId = toolTesterServerSelect.value;
  toolTesterToolSelect.innerHTML = '<option value="">Loading tools...</option>';
  toolTesterToolSelect.disabled = true;
  toolTesterSchemaDiv.style.display = 'none';
  toolTesterRunBtn.disabled = true;
  toolTesterResultDiv.style.display = 'none';
  
  if (!serverId) {
    toolTesterToolSelect.innerHTML = '<option value="">Select a tool...</option>';
    return;
  }
  
  // Try to get tools from cached data first
  let server = cachedServersWithTools.find(s => s.id === serverId);
  let tools = server?.tools || [];
  
  // If no tools in cache, fetch them via tools/list
  if (tools.length === 0) {
    console.log('[Tool Tester] No cached tools, fetching via MCP...');
    try {
      const listResponse = await browserAPI.runtime.sendMessage({
        type: 'mcp_call_method',
        serverId,
        method: 'tools/list',
      });
      console.log('[Tool Tester] tools/list response:', listResponse);
      if (listResponse?.ok && listResponse.result?.tools) {
        tools = listResponse.result.tools;
        // Update cache
        if (server) {
          server.tools = tools;
        }
      }
    } catch (err) {
      console.error('[Tool Tester] Failed to fetch tools:', err);
    }
  }
  
  toolTesterToolSelect.innerHTML = '<option value="">Select a tool...</option>';
  
  if (tools.length === 0) {
    toolTesterToolSelect.innerHTML = '<option value="">No tools available</option>';
    return;
  }
  
  toolTesterToolSelect.disabled = false;
  for (const tool of tools) {
    const option = document.createElement('option');
    option.value = tool.name;
    option.textContent = tool.name;
    toolTesterToolSelect.appendChild(option);
  }
});

// When tool is selected, show schema and enable run button
toolTesterToolSelect.addEventListener('change', () => {
  const serverId = toolTesterServerSelect.value;
  const toolName = toolTesterToolSelect.value;
  
  toolTesterSchemaDiv.style.display = 'none';
  toolTesterRunBtn.disabled = true;
  toolTesterResultDiv.style.display = 'none';
  
  if (!serverId || !toolName) return;
  
  const server = cachedServersWithTools.find(s => s.id === serverId);
  const tool = server?.tools?.find(t => t.name === toolName);
  
  if (!tool) return;
  
  toolTesterSchemaDiv.style.display = 'block';
  toolTesterRunBtn.disabled = false;
  
  // Show description and schema hint
  let hint = tool.description || 'No description';
  if (tool.inputSchema) {
    const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, { type?: string; description?: string }> };
    const required = schema.required || [];
    const props = schema.properties || {};
    const propHints = Object.entries(props).map(([key, val]) => {
      const req = required.includes(key) ? ' (required)' : '';
      return `• ${key}: ${val.type || 'any'}${req}${val.description ? ' - ' + val.description : ''}`;
    });
    if (propHints.length > 0) {
      hint += '\n\nParameters:\n' + propHints.join('\n');
    }
  }
  toolTesterHint.textContent = hint;
  toolTesterHint.style.whiteSpace = 'pre-wrap';
  
  // Pre-populate args with empty object or example
  if (tool.inputSchema) {
    const schema = tool.inputSchema as { properties?: Record<string, unknown> };
    const props = schema.properties || {};
    const example: Record<string, string> = {};
    for (const key of Object.keys(props)) {
      example[key] = '';
    }
    toolTesterArgsInput.value = JSON.stringify(example, null, 2);
  } else {
    toolTesterArgsInput.value = '{}';
  }
});

// Run the tool
toolTesterRunBtn.addEventListener('click', async () => {
  const serverId = toolTesterServerSelect.value;
  const toolName = toolTesterToolSelect.value;
  
  if (!serverId || !toolName) return;
  
  let args: Record<string, unknown> = {};
  try {
    const argsText = toolTesterArgsInput.value.trim();
    if (argsText) {
      args = JSON.parse(argsText);
    }
  } catch (err) {
    showToast('Invalid JSON in arguments', 'error');
    return;
  }
  
  toolTesterRunBtn.disabled = true;
  toolTesterRunBtn.textContent = 'Running...';
  toolTesterResultDiv.style.display = 'block';
  toolTesterOutput.textContent = 'Executing...';
  toolTesterParsed.style.display = 'none';
  toolTesterParsed.innerHTML = '';

  try {
    console.log(`[Tool Tester] Calling ${serverId}/${toolName} with:`, args);
    const response = await browserAPI.runtime.sendMessage({
      type: 'sidebar_call_tool',
      serverId,
      toolName,
      args,
    });
    
    console.log('[Tool Tester] Response:', response);
    
    if (response?.ok) {
      const result = response.result as Record<string, unknown> | undefined;
      toolTesterOutput.textContent = JSON.stringify(response.result, null, 2);
      // Show parsed view when result has searchResult or when content contains JSON we can parse
      let data = result?.searchResult as Record<string, unknown> | undefined;
      if (!data && result?.content && Array.isArray(result.content)) {
        const second = result.content[1] as { type?: string; text?: string; mediaType?: string } | undefined;
        if (second?.text && second.mediaType === 'application/json') {
          try {
            data = JSON.parse(second.text) as Record<string, unknown>;
          } catch {
            data = undefined;
          }
        }
      }
      if (data && (data.articles || data.query !== undefined)) {
        toolTesterParsed.style.display = 'block';
        toolTesterParsed.innerHTML = renderSearchResultParsed(data);
      } else {
        toolTesterParsed.style.display = 'none';
        toolTesterParsed.innerHTML = '';
      }
    } else {
      toolTesterOutput.textContent = `Error: ${response?.error || 'Unknown error'}`;
      toolTesterParsed.style.display = 'none';
      toolTesterParsed.innerHTML = '';
    }
  } catch (err) {
    console.error('[Tool Tester] Error:', err);
    toolTesterOutput.textContent = `Exception: ${err instanceof Error ? err.message : String(err)}`;
  }
  
  toolTesterRunBtn.disabled = false;
  toolTesterRunBtn.textContent = 'Run tool';
});

toolTesterCopyBtn?.addEventListener('click', async () => {
  const text = toolTesterOutput?.textContent ?? '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toolTesterCopyBtn.textContent = 'Copied!';
    setTimeout(() => { toolTesterCopyBtn.textContent = 'Copy'; }, 1500);
  } catch (e) {
    console.warn('[Tool Tester] Copy failed:', e);
  }
});

// Load servers when the panel body becomes visible (on expand)
toolTesterHeader.addEventListener('click', () => {
  // Small delay to let the toggle happen first
  setTimeout(() => {
    if (!toolTesterBody.classList.contains('collapsed')) {
      loadToolTesterServers();
    }
  }, 50);
});

// =============================================================================
// Agent Sessions Panel
// =============================================================================

type SessionSummary = {
  sessionId: string;
  type: 'explicit';
  origin: string;
  status: 'active' | 'suspended' | 'terminated';
  name?: string;
  createdAt: number;
  lastActiveAt: number;
  capabilities: {
    hasLLM: boolean;
    hasBrowserAccess: boolean;
  };
  usage: {
    promptCount: number;
  };
};

/** Shown only when there are sessions to list. */
const sessionsPanel = document.getElementById('sessions-panel') as HTMLDivElement;
const sessionsPanelHeader = document.getElementById('sessions-panel-header') as HTMLDivElement;
const sessionsPanelToggle = document.getElementById('sessions-panel-toggle') as HTMLSpanElement;
const sessionsList = document.getElementById('sessions-list') as HTMLDivElement;
const sessionsStatusIndicator = document.getElementById('sessions-status-indicator') as HTMLDivElement;
const sessionsCount = document.getElementById('sessions-count') as HTMLSpanElement;
const refreshSessionsBtn = document.getElementById('refresh-sessions-btn') as HTMLButtonElement;

async function loadSessions(): Promise<void> {
  try {
    const response = await browserAPI.runtime.sendMessage({ type: 'session.list' }) as {
      ok: boolean;
      sessions?: SessionSummary[];
      error?: string;
    };

    sessionsPanel.hidden = !(response?.ok && response.sessions && response.sessions.length > 0);
    if (response?.ok && response.sessions) {
      renderSessions(response.sessions);
      
      // Update status indicator
      const activeCount = response.sessions.filter(s => s.status === 'active').length;
      if (activeCount > 0) {
        sessionsStatusIndicator.className = 'status-indicator connected';
        sessionsCount.className = 'status-text connected';
        sessionsCount.textContent = String(activeCount);
      } else {
        sessionsStatusIndicator.className = 'status-indicator disconnected';
        sessionsCount.className = 'status-text disconnected';
        sessionsCount.textContent = '0';
      }
    } else {
      sessionsList.innerHTML = '<div class="empty-state">Failed to load sessions.</div>';
    }
  } catch (err) {
    console.error('[Sidebar] Failed to load sessions:', err);
    sessionsPanel.hidden = true;
    sessionsList.innerHTML = '<div class="empty-state">Failed to load sessions.</div>';
  }
}

function formatRelativeTime(timestamp: number): string {
  const now = Date.now();
  const diff = now - timestamp;
  
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

function renderSessions(sessions: SessionSummary[]): void {
  if (sessions.length === 0) {
    sessionsList.innerHTML = '<div class="empty-state">No active sessions.</div>';
    return;
  }

  // Sort: active first, then by lastActiveAt descending
  const sorted = [...sessions].sort((a, b) => {
    if (a.status === 'active' && b.status !== 'active') return -1;
    if (a.status !== 'active' && b.status === 'active') return 1;
    return b.lastActiveAt - a.lastActiveAt;
  });

  sessionsList.innerHTML = sorted.map((session) => {
    const typeClass = 'explicit';
    const statusClass = session.status === 'terminated' ? 'terminated' : '';
    const displayName = session.name || 'Agent session';
    
    // Build capability badges
    const capBadges: string[] = [];
    if (session.capabilities.hasLLM) {
      capBadges.push('<span class="session-cap-badge llm">LLM</span>');
    }
    if (session.capabilities.hasBrowserAccess) {
      capBadges.push('<span class="session-cap-badge browser">Browser</span>');
    }
    
    // Truncate origin for display
    const originDisplay = session.origin.length > 40 
      ? session.origin.slice(0, 37) + '...' 
      : session.origin;

    return `
      <div class="session-item ${typeClass} ${statusClass}" data-session-id="${session.sessionId}">
        <div class="session-header">
          <div class="session-name">
            ${escapeHtml(displayName)}
            <span class="session-type-badge ${typeClass}">${session.type}</span>
          </div>
          <span class="session-time">${formatRelativeTime(session.lastActiveAt)}</span>
        </div>
        <div class="session-origin" title="${escapeHtml(session.origin)}">${escapeHtml(originDisplay)}</div>
        <div class="session-capabilities">
          ${capBadges.length > 0 ? capBadges.join('') : '<span style="color: var(--color-text-muted); font-size: 10px;">No capabilities</span>'}
        </div>
        <div class="session-stats">
          <span class="session-stat">${icon('message-circle', { size: 12 })} ${session.usage.promptCount} prompts</span>
        </div>
        ${session.status === 'active' ? `
          <div class="session-actions" style="display:flex;gap:6px;align-items:center;">
            <button class="btn btn-sm btn-danger terminate-session-btn" data-session-id="${session.sessionId}" data-origin="${escapeHtml(session.origin)}">Terminate</button>
          </div>
        ` : `
          <div class="session-actions">
            <span style="font-size: var(--text-xs); color: var(--color-text-muted);">Session ${session.status}</span>
          </div>
        `}
      </div>
    `;
  }).join('');

  // Add event listeners for terminate buttons
  sessionsList.querySelectorAll('.terminate-session-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sessionId = (btn as HTMLElement).dataset.sessionId!;
      const origin = (btn as HTMLElement).dataset.origin!;
      
      (btn as HTMLButtonElement).disabled = true;
      (btn as HTMLButtonElement).textContent = '...';
      
      try {
        await browserAPI.runtime.sendMessage({
          type: 'session.terminate',
          sessionId,
          origin,
        });
        await loadSessions();
        showToast('Session terminated');
      } catch (err) {
        console.error('[Sidebar] Failed to terminate session:', err);
        showToast('Failed to terminate session', 'error');
      }
    });
  });
}

// Setup sessions panel toggle
setupPanelToggle(sessionsPanelHeader, sessionsPanelToggle, sessionsList);

// Refresh sessions button
refreshSessionsBtn?.addEventListener('click', async (e) => {
  e.stopPropagation();
  refreshSessionsBtn.disabled = true;
  await loadSessions();
  refreshSessionsBtn.disabled = false;
});

// Listen for session changes from background
browserAPI.runtime.onMessage.addListener((message) => {
  if (message?.type === 'session_created' || 
      message?.type === 'session_terminated' || 
      message?.type === 'session_updated') {
    loadSessions();
  }
  return false;
});

// Load sessions on startup
loadSessions();

// Auto-refresh sessions every 30 seconds
setInterval(loadSessions, 30000);

