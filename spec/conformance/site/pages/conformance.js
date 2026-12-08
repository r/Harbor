// Registers a WebMCP tool with whichever API the host gives the page. Uses the
// WebMCP draft's document.modelContext.registerTool, with an AbortSignal for
// removal; falls back to the older navigator.modelContext forms.
window.conformanceRegister = function (tool, signal) {
  var context = document.modelContext || navigator.modelContext;
  if (!context) return Promise.reject(new Error('no modelContext'));
  if (typeof context.registerTool === 'function') {
    return Promise.resolve(context.registerTool(tool, signal ? { signal: signal } : undefined));
  }
  if (typeof context.addTool === 'function') {
    context.addTool(tool);
    if (signal) {
      signal.addEventListener('abort', function () {
        (context.removeTool || context.unregisterTool).call(context, tool.name);
      });
    }
    return Promise.resolve();
  }
  return Promise.reject(new Error('modelContext has no registerTool or addTool'));
};
window.conformanceStatus = function (text) {
  document.getElementById('status').textContent = text;
};
