/**
 * Router message types no page handler sends are refused as unknown.
 *
 * (This file used to also cover `window.ai.providers.*`'s `model:list`
 * grant and its `model.list` policy action. That surface was removed with
 * no alias when `window.ai` was replaced by `LanguageModel` (the Prompt
 * API), so this file kept only the unrelated "unknown message type"
 * coverage it carried alongside it.)
 *
 * Drives harbor-core's dispatch directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

vi.mock('../../llm/chat', () => ({ bridgeChat: vi.fn() }));
vi.mock('../../llm/bridge-client', () => ({
  bridgeRequest: vi.fn(async () => ({})),
  bridgeStreamRequest: vi.fn(),
  getBridgeConnectionState: vi.fn(() => ({ connected: false, bridgeReady: false, error: undefined })),
  checkBridgeHealth: vi.fn(async () => false),
}));
vi.mock('../../mcp/host', () => ({
  listServersWithStatus: vi.fn(async () => []),
  callTool: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  listTools: vi.fn(async () => []),
}));
vi.mock('../../llm/native-bridge', () => ({ isNativeBridgeReady: vi.fn(() => false), rpcRequest: vi.fn() }));
vi.mock('../../llm/provider-registry', () => ({
  listAllProviders: vi.fn(async () => []),
  getRuntimeCapabilities: vi.fn(async () => ({})),
}));

const ORIGIN = 'https://a.example';

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  resetMockBrowser();
});

afterEach(async () => {
  const { Policy } = await import('../../policy/store');
  Policy.__reset();
  vi.resetModules();
});

describe('router message types no page handler sends', () => {
  it.each([
    'llm.configureProvider',
    'llm.listModels',
    'mcp.listServers',
    'mcp.startServer',
    'mcp.stopServer',
    'session.createImplicit',
    'system.health',
    'system.getVersion',
  ])('%s is refused as an unknown message type', async (type) => {
    const { harborRequest } = await import('../harbor-core');
    await expect(harborRequest(type, { origin: ORIGIN })).rejects.toThrow(/Unknown message type/);
  });
});
