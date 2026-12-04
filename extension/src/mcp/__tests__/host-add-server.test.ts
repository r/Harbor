import { beforeEach, describe, expect, it, vi } from 'vitest';

const registerMcpServer = vi.fn();
const addInstalledServer = vi.fn(async () => {});

vi.mock('../../wasm/runtime', () => ({
  callMcpMethod: vi.fn(),
  callMcpTool: vi.fn(),
  getMcpServer: vi.fn(),
  initializeMcpRuntime: vi.fn(),
  listMcpServers: vi.fn(() => []),
  listRunningServerIds: vi.fn(() => []),
  registerMcpServer,
  startMcpServer: vi.fn(),
  stopMcpServer: vi.fn(),
  unregisterMcpServer: vi.fn(),
}));

vi.mock('../../storage/servers', () => ({
  addInstalledServer,
  ensureBuiltinServers: vi.fn(async () => []),
  removeInstalledServer: vi.fn(),
  updateInstalledServer: vi.fn(),
}));

const { addServer } = await import('../host');

function manifest(id: string) {
  return { id, name: 'Acme', version: '1.0.0', runtime: 'js' } as Parameters<typeof addServer>[0];
}

describe('addServer', () => {
  beforeEach(() => {
    registerMcpServer.mockClear();
    addInstalledServer.mockClear();
  });

  // A tool's identity is `serverId/name`, split at the first "/", so a server
  // ID containing "/" would make its tools parse as another server's.
  it('refuses a server ID that contains "/", before registering or storing it', async () => {
    await expect(addServer(manifest('acme/tools'))).rejects.toThrow(/can't contain "\/"/);
    expect(registerMcpServer).not.toHaveBeenCalled();
    expect(addInstalledServer).not.toHaveBeenCalled();
  });

  it('installs a server whose ID has no "/"', async () => {
    await addServer(manifest('acme-tools'));
    expect(registerMcpServer).toHaveBeenCalledTimes(1);
    expect(addInstalledServer).toHaveBeenCalledTimes(1);
  });
});
