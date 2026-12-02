/**
 * Shared Web Agent API utilities for demos.
 * 
 * Usage:
 *   <script src="../shared/agent.js"></script>
 *   <script>
 *     const agent = getWebAgent(); // Lazy lookup
 *     await waitForWebAgent();     // Same lookup, rejects if Harbor isn't installed
 *   </script>
 */

/**
 * Get the Web Agent API (lazy lookup).
 * Uses window.agent provided by Harbor.
 * @returns {object|undefined} The agent API or undefined if not available.
 */
function getWebAgent() {
  return window.agent;
}

/**
 * The Web Agent API is there before this script runs; a visitor without
 * Harbor (or an equivalent) installed just never gets window.agent.
 * @returns {Promise<object>} The agent API
 */
function waitForWebAgent() {
  const agent = getWebAgent();
  return agent
    ? Promise.resolve(agent)
    : Promise.reject(new Error('Web Agent API not detected. Make sure Harbor is installed and enabled.'));
}
