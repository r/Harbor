const output = document.getElementById('output');
const button = document.getElementById('call');

button.addEventListener('click', async () => {
  button.disabled = true;
  output.textContent = 'Asking your agent for the current time...';
  try {
    if (!window.agent?.requestPermissions) throw new Error('Load Harbor to use this demo.');
    // The page can no longer list or call the person's installed MCP tools
    // directly; it only knows this tool's id because it's Harbor's own
    // built-in time server. The agent is the one that actually calls it.
    const tool = 'time-wasm/time.now';
    const permission = await window.agent.requestPermissions({
      scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
      tools: [tool],
      reason: 'Let your agent call the built-in time tool to show the current UTC time.',
    });
    if (!permission.granted) throw new Error('Permission denied. Allow the time tool to continue.');

    let result;
    for await (const event of window.agent.run({ task: 'What is the current time?', maxToolCalls: 1 })) {
      if (event.type === 'tool_result' && event.tool === tool) {
        result = event.result;
      } else if (event.type === 'final' && result === undefined) {
        result = event.output;
      } else if (event.type === 'error') {
        throw new Error(event.error?.message || 'Agent run failed.');
      }
    }
    output.textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    output.textContent = `Error: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    button.disabled = false;
  }
});
