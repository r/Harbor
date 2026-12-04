import { describe, expect, it } from 'vitest';
import { MCP_TOOL_NAME, MODEL_TOOL_NAME, parseToolId, serverIdError, toolDisplayName, toolId, uniqueToolName } from '../tool-id';

describe('tool identity', () => {
  it('splits at the first "/", so a tool name may contain "/"', () => {
    expect(parseToolId(toolId('fs', 'dir/list'))).toEqual({ serverId: 'fs', name: 'dir/list' });
    expect(parseToolId('site:shop.example:cart/add')).toEqual({ serverId: 'site:shop.example:cart', name: 'add' });
  });

  it('has no identity without a server part or a name', () => {
    expect(parseToolId('time')).toBeNull();
    expect(parseToolId('/time')).toBeNull();
    expect(parseToolId('clock/')).toBeNull();
  });

  it("shows the tool's whole name, not just its last segment", () => {
    expect(toolDisplayName('fs/dir/list')).toBe('dir/list');
    expect(toolDisplayName('time')).toBe('time');
  });

  it('refuses a server ID containing "/", which would move the split', () => {
    expect(serverIdError('acme/tools')).toBe('Server ID "acme/tools" can\'t contain "/"');
    expect(serverIdError('/')).not.toBeNull();
    expect(serverIdError('acme-tools')).toBeNull();
    expect(serverIdError('site:shop.example:cart')).toBeNull();
  });
});

describe('uniqueToolName', () => {
  it("replaces characters outside the target's alphabet", () => {
    expect(uniqueToolName('time-wasm_time.now', new Set(), MODEL_TOOL_NAME)).toBe('time_wasm_time_now');
    expect(uniqueToolName('time-wasm__time.now/x', new Set(), MCP_TOOL_NAME)).toBe('time-wasm__time.now_x');
  });

  it('numbers a name already taken, and records each name it gives', () => {
    const taken = new Set(['a_b_c']);
    expect(uniqueToolName('a_b_c', taken, MODEL_TOOL_NAME)).toBe('a_b_c_2');
    expect(uniqueToolName('a/b_c', taken, MODEL_TOOL_NAME)).toBe('a_b_c_3');
    expect([...taken]).toEqual(['a_b_c', 'a_b_c_2', 'a_b_c_3']);
  });

  it('stays within the length limit, suffix included', () => {
    const taken = new Set<string>();
    const first = uniqueToolName('x'.repeat(200), taken, MODEL_TOOL_NAME);
    const second = uniqueToolName('x'.repeat(200), taken, MODEL_TOOL_NAME);
    expect(first).toHaveLength(64);
    expect(second).toHaveLength(64);
    expect(second.endsWith('_2')).toBe(true);
    expect(uniqueToolName('y'.repeat(200), new Set(), MCP_TOOL_NAME)).toHaveLength(128);
  });

  it('never gives an empty name', () => {
    expect(uniqueToolName('', new Set(), MODEL_TOOL_NAME)).toBe('_');
  });
});
