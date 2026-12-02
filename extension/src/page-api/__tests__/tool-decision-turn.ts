// When a built-in agent.run has tools, its first llm.chat is the deciding
// turn (agent-backend.ts's toolDecisionMessages): no tools offered, and the
// model asked whether the task needs one. Tests about the loop itself skip
// past it with these.

type ChatPayload = { messages?: Array<{ role: string; content: string }>; tools?: unknown };

/** This llm.chat payload is the deciding turn, not a turn of the loop. */
export function isToolDecisionTurn(payload: unknown): boolean {
  const p = payload as ChatPayload | undefined;
  return !p?.tools && (p?.messages?.[0]?.content ?? '').includes('Reply with only YES if you need a tool');
}

/** The model's answer to the deciding turn: it needs the tools. */
export const NEEDS_TOOLS = { content: 'YES' };
