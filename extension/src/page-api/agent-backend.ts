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
 * that cover each step as it takes it: `model:prompt` and the tools the site
 * still holds before each model call after the first, `mcp:tools.call`
 * before each tool call.
 */
import { createLabelFlow, harborRequest, callPageToolForAgent, callSiteToolForAgent } from './harbor-core';
import { hasPermission, getPermissions } from './handlers';
import { toolResultText } from './tool-messages';
import { policyRefusalCode } from './policy-refusal';
import { MODEL_TOOL_NAME, toolId, uniqueToolName } from './tool-id';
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
 * The run's tools that the site still holds, for a model turn after the
 * first. The same rules handleAgentRun applied when the run started:
 * `model:tools` covers every tool, the site's own included, and Harbor's
 * installed tools also need `mcp:tools.list` and a place on the site's
 * allowlist. A tool granted mid-run isn't added; the run offers only what it
 * listed at the start.
 */
async function toolsStillHeld<T extends { serverId: string; name: string }>(
  origin: string, tabId: number | undefined, tools: T[],
): Promise<T[]> {
  if (tools.length === 0) return tools;
  if (!await hasPermission(origin, 'model:tools', tabId)) return [];
  if (tools.every(t => isSitesOwnTool(t.serverId))) return tools;
  const allowed = await hasPermission(origin, 'mcp:tools.list', tabId)
    ? new Set((await getPermissions(origin, tabId)).allowedTools)
    : new Set<string>();
  return tools.filter(t => isSitesOwnTool(t.serverId) || allowed.has(toolId(t.serverId, t.name)));
}

/**
 * The system prompt when the page sends none. Small local models call
 * whatever tool they're offered, even for a task that needs none ("what's
 * the capital of Kansas?" → the clock), so it says when a tool is worth
 * calling. Measured against "You are a helpful assistant that can use tools
 * to help users." on llama3.2, qwen2.5:3b, qwen3-coder:30b and gpt-oss:20b,
 * it called a tool exactly when the task needed one as often or more on
 * each, with no extra model call. Tool-less turns that decide before the
 * loop were tried and dropped: each added model calls, a YES/NO turn lost
 * tool tasks on the small models, and an "answer, or ask for tools" turn
 * lost them on the larger ones.
 */
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant. Answer directly from your own knowledge whenever you can. '
  + "Call a tool only when the request needs something you can't know or do yourself, such as the current date or time, "
  + "recent or live information, the person's own files or data, or an action.";

/**
 * Harbor's own model loop: Harbor's bridge-backed `llm.chat`, tool calls
 * gated per call by `mcp:tools.call`, moved here unchanged from
 * background.ts's `handleAgentRun` other than the cancellation checks.
 */
export const builtinAgentBackend: AgentBackend = {
  async run(req, emit, signal) {
    const { origin, tabId, task, systemPrompt, maxToolCalls, tools } = req;
    const labelFlow = createLabelFlow();

    // Build tool definitions for the LLM. Each gets a distinct model-safe
    // name, and calls are looked up by that name, never by the tool's own.
    const taken = new Set<string>();
    const llmTools = tools.map(t => ({
      name: uniqueToolName(`${t.serverId}_${t.name}`, taken, MODEL_TOOL_NAME),
      description: t.description || `Tool: ${toolId(t.serverId, t.name)}`,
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
          ? `Available tools: ${tools.map(t => toolId(t.serverId, t.name)).join(', ')}`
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
    messages.push({ role: 'system', content: systemPrompt || DEFAULT_SYSTEM_PROMPT });
    messages.push({ role: 'user', content: task });

    // What this turn offers the model, and answers calls from. A grant can
    // go between turns, so later turns offer only the tools the site still
    // holds, and a call to one it lost finds nothing to run.
    let offered = llmTools;
    let offeredByName = new Map(offered.map(t => [t.name, t]));

    let toolCallCount = 0;
    // handleAgentRun checked model:prompt, model:tools and the allowlist
    // just before the first model call.
    let firstTurn = true;

    while (toolCallCount < maxToolCalls) {
      if (signal.aborted) {
        emit(abortedEvent());
        return;
      }
      if (!firstTurn) {
        if (await promptRevoked(origin, tabId, emit)) return;
        const held = new Set(await toolsStillHeld(origin, tabId, tools));
        offered = llmTools.filter((_, i) => held.has(tools[i]));
        offeredByName = new Map(offered.map(t => [t.name, t]));
      }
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
          tools: offered.length > 0 ? offered.map(t => ({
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
        const callsMcpTools = toolCalls.some(tc => !isSitesOwnTool(offeredByName.get(tc.function.name)?._serverId));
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

          const toolInfo = offeredByName.get(llmToolName);
          if (!toolInfo) {
            // Not a tool this turn offered: nothing to call.
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolResultText({ error: `No tool named ${llmToolName} is available.` }),
            });
            toolCallCount++;
            continue;
          }

          const serverId = toolInfo._serverId;
          const actualToolName = toolInfo._toolName;
          const displayName = toolId(serverId, actualToolName);

          emit({ type: 'token', token: JSON.stringify({ type: 'tool_call', tool: displayName, args }) });

          let toolResult: unknown;
          try {
            if (isPageToolServer(serverId)) {
              // Runs in the page; refused by policy, or failing because the
              // page went away, it rejects like a failed tool call.
              toolResult = await callPageToolForAgent({
                origin,
                tabId,
                generation: toolInfo._generation ?? -1,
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
