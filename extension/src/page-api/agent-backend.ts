/**
 * Harbor Page API - Agent backend interface
 *
 * What runs a page's `window.agent.run` loop, behind one small interface so
 * a future backend (for example the proposed ACP backend, see
 * docs/ACP_BACKEND_DESIGN.md section 6) can run the same requests without
 * background.ts changing.
 *
 * Everything that applies to every backend stays in background.ts's
 * handleAgentRun: the `toolCalling` feature flag, the `model:prompt` /
 * `model:tools` grant checks before the run starts, and delivering events to
 * the page. For the built-in backend only, it also lists Harbor's tools
 * and filters them to the site's `allowedTools`. A backend runs the task
 * against the model and the tools it's
 * handed, stops promptly once its signal aborts, and re-checks the grants
 * that cover each step as it takes it: `model:prompt` before each model
 * call after the first, `mcp:tools.call` before each tool call.
 *
 * The built-in backend first asks the model, with no tools offered, whether
 * the task needs one, and offers none when it says no: small local models
 * otherwise call whatever tool they're given.
 */
import { createLabelFlow, harborRequest, callPageToolForAgent, callSiteToolForAgent } from './harbor-core';
import { hasPermission } from './handlers';
import { toolResultText } from './tool-messages';
import { policyRefusalCode } from './policy-refusal';
import { ErrorCodes, type StreamToken } from './types';

/** A tool the run may offer the model, already filtered to the site's `allowedTools`. */
export interface AgentBackendTool {
  serverId: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
  /**
   * Set for the page's own tools (`serverId` `page:<host>`): the page
   * generation they were listed under, so a call made after the page reloads
   * fails instead of reaching the new page.
   */
  generation?: number;
}

/** The page's own tools (document.modelContext) appear under `page:<host>`. */
function isPageToolServer(serverId: string | undefined): boolean {
  return typeof serverId === 'string' && serverId.startsWith('page:');
}

/** A site's own registered MCP servers appear under `site:<host>:<name>`. */
function isSiteToolServer(serverId: string | undefined): boolean {
  return typeof serverId === 'string' && serverId.startsWith('site:');
}

/** The site's own tools, page or server: no MCP grant needed, policy-checked per call. */
function isSitesOwnTool(serverId: string | undefined): boolean {
  return isPageToolServer(serverId) || isSiteToolServer(serverId);
}

export interface AgentRunRequest {
  origin: string;
  tabId?: number;
  task: string;
  systemPrompt?: string;
  maxToolCalls: number;
  tools: AgentBackendTool[];
}

export interface AgentBackend {
  /**
   * Run one `agent.run` request. `emit` delivers one `StreamToken` at a
   * time to the page; background.ts derives the transport's `done` flag
   * from the token's type (`done` and `error` end the stream, `token`
   * doesn't), so a backend never sends more than one terminal token.
   * `signal` aborts when the page cancels the run or its port disconnects;
   * a backend checks it between turns and before each tool call, and ends
   * the stream with one terminal event when it's already aborted.
   */
  run(req: AgentRunRequest, emit: (event: StreamToken) => void, signal: AbortSignal): Promise<void>;
}

function abortedEvent(): StreamToken {
  return { type: 'error', error: { code: ErrorCodes.ABORTED, message: 'Run aborted' } };
}

/**
 * A run spans several model calls, so a grant checked when it started can
 * be gone by a later one: the user revoked the site, or a one-time grant
 * expired. Ends the run with a permission error when `model:prompt` is gone.
 */
async function promptRevoked(origin: string, tabId: number | undefined, emit: (event: StreamToken) => void): Promise<boolean> {
  if (await hasPermission(origin, 'model:prompt', tabId)) return false;
  emit({ type: 'error', error: { code: ErrorCodes.PERMISSION_DENIED, message: 'Permission model:prompt required' } });
  return true;
}

/**
 * The model's answer to "does this task need a tool?" is a clear no: it
 * starts with the word "no". Anything else, including an empty or rambling
 * answer, offers the tools, as every run did before this check existed.
 */
function saysNoToolsNeeded(answer: string | undefined): boolean {
  return /^\s*no\b/i.test(answer ?? '');
}

/**
 * The deciding turn: the task and a description of each tool, with no
 * tools offered, so a small model that calls whatever it's given can't
 * reach for one here. The page's own system prompt comes first, since it
 * may say when tools should be used.
 */
function toolDecisionMessages(
  task: string,
  systemPrompt: string | undefined,
  tools: AgentBackendTool[],
): Array<{ role: string; content: string }> {
  const toolList = tools
    .map(t => `- ${t.serverId}/${t.name}${t.description ? `: ${t.description}` : ''}`)
    .join('\n');
  const decide = 'Before answering, decide whether you need one of these tools to answer the task well:\n'
    + `${toolList}\n\n`
    + 'Reply with only YES if you need a tool, or only NO if you can answer without one.';
  return [
    { role: 'system', content: systemPrompt ? `${systemPrompt}\n\n${decide}` : decide },
    { role: 'user', content: task },
  ];
}

/**
 * Harbor's own model loop: Harbor's bridge-backed `llm.chat`, tool calls
 * gated per call by `mcp:tools.call`, moved here from background.ts's
 * `handleAgentRun`, with the cancellation checks and the deciding turn
 * added.
 */
export const builtinAgentBackend: AgentBackend = {
  async run(req, emit, signal) {
    const { origin, tabId, task, systemPrompt, maxToolCalls, tools } = req;
    const labelFlow = createLabelFlow();

    // Build tool definitions for the LLM
    let llmTools = tools.map(t => ({
      name: `${t.serverId}_${t.name}`.replace(/[^a-zA-Z0-9_]/g, '_'),
      description: t.description || `Tool: ${t.serverId}/${t.name}`,
      input_schema: t.inputSchema || { type: 'object', properties: {} },
      _serverId: t.serverId,
      _toolName: t.name,
      _generation: t.generation,
    }));

    // Send thinking event
    emit({
      type: 'token',
      token: JSON.stringify({
        type: 'thinking',
        content: llmTools.length > 0
          ? `Available tools: ${tools.map(t => `${t.serverId}/${t.name}`).join(', ')}`
          : 'No tools available (check mcp:tools.list permission)',
      }),
    });

    // Agentic loop
    type LLMToolCall = { id: string; type?: string; function: { name: string; arguments: string } };
    const messages: Array<{
      role: string;
      content: string;
      tool_calls?: LLMToolCall[];
      tool_call_id?: string;
    }> = [];
    messages.push({ role: 'system', content: systemPrompt || 'You are a helpful assistant that can use tools to help users.' });
    messages.push({ role: 'user', content: task });

    let toolCallCount = 0;
    // handleAgentRun checked model:prompt just before the first model call.
    let firstTurn = true;

    // Small local models call whatever tool they're offered, even for a task
    // that needs none. So the model first decides, with no tools offered,
    // whether this task needs one, and the loop offers none on a clear no.
    if (llmTools.length > 0) {
      let decision: { content: string };
      try {
        decision = await harborRequest<{ content: string }>('llm.chat', {
          origin,
          tabId,
          messages: toolDecisionMessages(task, systemPrompt, tools),
        }, { signal, labelFlow });
      } catch (e) {
        emit({
          type: 'error',
          error: {
            code: policyRefusalCode(e) ?? ErrorCodes.MODEL_FAILED,
            message: `LLM request failed: ${e instanceof Error ? e.message : String(e)}`,
          },
        });
        return;
      }
      firstTurn = false;
      if (saysNoToolsNeeded(decision.content)) {
        llmTools = [];
        emit({ type: 'token', token: JSON.stringify({ type: 'thinking', content: 'Answering without tools' }) });
      }
    }

    while (toolCallCount < maxToolCalls) {
      if (signal.aborted) {
        emit(abortedEvent());
        return;
      }
      if (!firstTurn && await promptRevoked(origin, tabId, emit)) return;
      firstTurn = false;

      type LLMResponse = {
        content: string;
        choices?: Array<{
          message: {
            role: string;
            content: string;
            tool_calls?: LLMToolCall[];
          };
          finish_reason?: string;
        }>;
      };

      let result: LLMResponse;
      try {
        result = await harborRequest<LLMResponse>('llm.chat', {
          origin,
          tabId,
          messages,
          tools: llmTools.length > 0 ? llmTools.map(t => ({
            name: t.name,
            description: t.description,
            input_schema: t.input_schema,
          })) : undefined,
        }, { signal, labelFlow });
      } catch (e) {
        emit({
          type: 'error',
          error: {
            code: policyRefusalCode(e) ?? ErrorCodes.MODEL_FAILED,
            message: `LLM request failed: ${e instanceof Error ? e.message : String(e)}`,
          },
        });
        return;
      }

      // The page may have aborted while the model was answering.
      if (signal.aborted) {
        emit(abortedEvent());
        return;
      }

      const choice = result.choices?.[0];
      const responseContent = result.content;
      const toolCalls = choice?.message?.tool_calls;

      if (toolCalls && toolCalls.length > 0) {
        // The page's own tools need no MCP grant: the grant that started the
        // run covers them, and each call is policy-checked below. Harbor's
        // installed tools still need mcp:tools.call.
        // A name the run didn't offer counts as an installed tool here, so it
        // still needs the grant (failing closed).
        const callsMcpTools = toolCalls.some(tc => !isSitesOwnTool(llmTools.find(t => t.name === tc.function.name)?._serverId));
        if (callsMcpTools && !await hasPermission(origin, 'mcp:tools.call', tabId)) {
          messages.push({ role: 'assistant', content: responseContent || 'I need to use tools but permission was denied.' });
          messages.push({ role: 'user', content: 'Tool calling is not permitted. Please provide an answer without using tools.' });
          // A denied turn uses one unit of the budget, so a model that keeps
          // asking for tools still reaches the final answer below.
          toolCallCount++;
          continue;
        }

        // Record the model's tool calls as a real assistant turn, then answer each
        // with a `tool` message. Sending results back as plain user text ("Tool X
        // returned: …") makes local models call the same tool again until they
        // hit maxToolCalls.
        messages.push({
          role: 'assistant',
          content: responseContent || '',
          tool_calls: toolCalls.map(tc => ({ ...tc, type: tc.type || 'function' })),
        });

        for (const tc of toolCalls) {
          if (signal.aborted) {
            emit(abortedEvent());
            return;
          }

          // The budget holds within a turn too: a call past it isn't run, but
          // still gets a `tool` answer so the model knows why.
          if (toolCallCount >= maxToolCalls) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolResultText({ error: 'Tool call budget exceeded; this call was not run.' }),
            });
            continue;
          }

          const llmToolName = tc.function.name;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments || '{}');
          } catch {
            args = {};
          }

          const toolInfo = llmTools.find(t => t.name === llmToolName);

          const serverId = toolInfo?._serverId || '';
          const actualToolName = toolInfo?._toolName || llmToolName;
          const displayName = `${serverId}/${actualToolName}`;

          emit({ type: 'token', token: JSON.stringify({ type: 'tool_call', tool: displayName, args }) });

          let toolResult: unknown;
          try {
            if (isPageToolServer(serverId)) {
              // Runs in the page; refused by policy, or failing because the
              // page went away, it rejects like a failed tool call.
              toolResult = await callPageToolForAgent({
                origin,
                tabId,
                generation: toolInfo?._generation ?? -1,
                name: actualToolName,
                input: args,
                signal,
                labelFlow,
              });
            } else if (isSiteToolServer(serverId)) {
              toolResult = await callSiteToolForAgent({
                origin,
                tabId,
                serverId,
                name: actualToolName,
                input: args,
                signal,
                labelFlow,
              });
            } else {
              const callResult = await harborRequest<{ result: unknown }>('mcp.callTool', {
                origin,
                tabId,
                serverId,
                toolName: actualToolName,
                args,
              }, { signal, labelFlow });
              toolResult = callResult.result;
            }
          } catch (e) {
            toolResult = { error: e instanceof Error ? e.message : 'Tool call failed' };
          }

          emit({ type: 'token', token: JSON.stringify({ type: 'tool_result', tool: displayName, result: toolResult }) });

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: toolResultText(toolResult),
          });

          toolCallCount++;
        }
      } else {
        emit({ type: 'token', token: JSON.stringify({ type: 'final', output: responseContent }) });
        emit({ type: 'done' });
        return;
      }
    }

    if (signal.aborted) {
      emit(abortedEvent());
      return;
    }
    if (await promptRevoked(origin, tabId, emit)) return;

    // Max tool calls reached
    messages.push({ role: 'user', content: 'Please provide your final answer based on the information gathered.' });
    const finalResult = await harborRequest<{ content: string }>('llm.chat', {
      origin,
      tabId,
      messages,
    }, { signal, labelFlow });
    const finalContent = finalResult.content;

    if (signal.aborted) {
      emit(abortedEvent());
      return;
    }

    emit({ type: 'token', token: JSON.stringify({ type: 'final', output: finalContent }) });
    emit({ type: 'done' });
  },
};
