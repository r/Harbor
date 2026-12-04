// Runs test-acp-demo.mjs once per first-order agent (goose, Claude Code,
// Codex), one after another since they share the bridge registration, and
// reports passed, skipped and failed agents separately. A skipped agent is
// never counted as a pass. Exits 1 if any agent failed, and 0 otherwise,
// including when some were skipped; the summary says which. Each agent gets
// 450 s, then SIGKILL: the Firefox runner traps SIGTERM (docs/agent-workflow.md).
// A killed run can leave its test Firefox behind; stop only that process.
//
// Usage:
//   node run-acp-demos.mjs [--record <dir>]
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT_SKIP } from './acp-demo-exit.mjs';

const AGENTS = ['goose', 'claude-code', 'codex'];
const script = fileURLToPath(new URL('./test-acp-demo.mjs', import.meta.url));
const passthrough = process.argv.slice(2);

const results = { passed: [], skipped: [], failed: [] };
for (const agent of AGENTS) {
  console.log(`\n=== ${agent} ===`);
  const { status, signal } = spawnSync(process.execPath, [script, '--agent', agent, ...passthrough], { stdio: 'inherit', timeout: 450_000, killSignal: 'SIGKILL' });
  if (status === 0) results.passed.push(agent);
  else if (status === EXIT_SKIP) results.skipped.push(agent);
  else results.failed.push(`${agent} (${signal ? `signal ${signal}` : `exit ${status}`})`);
}

console.log('\nACP demos:');
for (const [outcome, agents] of Object.entries(results)) {
  console.log(`  ${outcome}: ${agents.length ? agents.join(', ') : 'none'}`);
}
process.exit(results.failed.length ? 1 : 0);
