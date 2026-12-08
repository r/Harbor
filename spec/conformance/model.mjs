// A scripted model: an OpenAI-compatible chat completions server that plays
// the model for goose. It sees exactly the tools goose offers, calls them in
// the order a case's steps say, and judges what comes back. No real model, so
// a run checks what the host gives the agent, not what a model makes of it.
import { createServer } from 'node:http';

const MAX_WAITS = 3;

// Every message the runner sends for a case carries this tag, and the model
// only plays a case for requests whose latest user message has it, so a
// request left over from an earlier case can't count toward the next one.
export function caseTag(id) {
  return `[conformance case ${id}]`;
}

// Whether the page a host says it opened is the one asked for: same origin,
// path and query. Only the #fragment may differ. Adapters use it in
// `opened()`, so an open that stayed on the last page of the same site, or
// landed on about:blank, fails at the open.
export function samePage(reported, requested) {
  try {
    const got = new URL(reported);
    const want = new URL(requested);
    return (
      got.origin === want.origin && got.pathname === want.pathname && got.search === want.search
    );
  } catch {
    return false;
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('\n');
  return '';
}

export function startModel() {
  let run = null;
  const requests = [];

  function finish(status, note) {
    run.status = status;
    if (note) run.notes.push(note);
    return status === 'passed' ? 'CASE_DONE' : `CASE_${status.toUpperCase()}`;
  }

  function missing(step, toolName) {
    const unsupported = run.case.unsupportedIfMissing && (step.page || step.server);
    return unsupported
      ? finish('unsupported', `${toolName} was never offered`)
      : finish('failed', `${toolName} was never offered`);
  }

  function judge(step, text) {
    run.results.push({ step, text });
    if (step.report) {
      run.report = text;
      return true;
    }
    if (step.expect && !text.includes(step.expect)) {
      finish(
        'failed',
        `${step.page ?? step.server}: expected "${step.expect}", got "${text.slice(0, 300)}"`
      );
      return false;
    }
    if (step.open && !run.adapter.opened(text, run.origin + step.open)) {
      finish('failed', `open ${step.open}: ${text.slice(0, 300)}`);
      return false;
    }
    return true;
  }

  // Returns either { text } to end the turn or { call: { name, args } }.
  function next(body) {
    const tools = (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
    const messages = body.messages ?? [];
    run.toolsSeen = tools;
    if (run.pending) {
      const answer = messages.find((m) => m.role === 'tool' && m.tool_call_id === run.pending.id);
      const step = run.pending.step;
      run.pending = null;
      if (!judge(step, answer ? textOf(answer.content) : ''))
        return { text: `CASE_${run.status.toUpperCase()}` };
      run.index += 1;
      run.waits = 0;
    }
    while (run.index < run.case.steps.length) {
      const step = run.case.steps[run.index];
      if (step.seen) {
        if (JSON.stringify(messages).includes(step.seen)) {
          run.index += 1;
          run.waits = 0;
          continue;
        }
        if (run.waits < MAX_WAITS) {
          run.waits += 1;
          return { text: 'CASE_WAIT' };
        }
        const status = run.case.unsupportedIfMissing ? 'unsupported' : 'failed';
        return { text: finish(status, `the agent never received "${step.seen}"`) };
      }
      if (step.gone) {
        if (!run.adapter.find(tools, step.gone)) {
          run.index += 1;
          run.waits = 0;
          continue;
        }
        if (run.waits < MAX_WAITS) {
          run.waits += 1;
          return { text: 'CASE_WAIT' };
        }
        return {
          text: finish('failed', `${step.gone.page ?? step.gone.server} was still offered`),
        };
      }
      const name = run.adapter.find(tools, step);
      if (!name) {
        if (run.waits < MAX_WAITS) {
          run.waits += 1;
          return { text: 'CASE_WAIT' };
        }
        return { text: missing(step, step.page ?? step.server ?? step.report ?? 'open') };
      }
      const args = step.open ? run.adapter.openArgs(run.origin + step.open) : (step.args ?? {});
      run.pending = { id: `call_${run.case.id}_${run.index}_${Date.now()}`, step };
      return { call: { id: run.pending.id, name, args } };
    }
    return { text: finish('passed') };
  }

  function respond(res, body, reply) {
    const base = {
      id: 'chatcmpl-conformance',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
    };
    const message = reply.call
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: reply.call.id,
              type: 'function',
              function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) },
            },
          ],
        }
      : { role: 'assistant', content: reply.text };
    const finishReason = reply.call ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage,
        })
      );
      return;
    }
    const chunk = (choices, extra = {}) =>
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...extra })}\n\n`;
    const delta = reply.call
      ? { role: 'assistant', content: null, tool_calls: [{ index: 0, ...message.tool_calls[0] }] }
      : { role: 'assistant', content: reply.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk([{ index: 0, delta, finish_reason: null }]));
    res.write(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
    res.write(chunk([], { usage }));
    res.end('data: [DONE]\n\n');
  }

  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://model').pathname;
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ object: 'list', data: [{ id: 'conformance-script', object: 'model' }] })
      );
      return;
    }
    if (req.method !== 'POST' || !path.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push({ at: Date.now(), tools: (body.tools ?? []).length });
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
    const forCase =
      run &&
      !run.status &&
      (body.tools ?? []).length > 0 &&
      textOf(lastUser?.content).includes(caseTag(run.case.id));
    const reply = forCase ? next(body) : { text: 'Conformance site' };
    if (forCase && reply.text) run.turnsEnded += 1;
    respond(res, body, reply);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        begin(testCase, adapter, origin) {
          run = {
            case: testCase,
            adapter,
            origin,
            index: 0,
            waits: 0,
            pending: null,
            results: [],
            notes: [],
            turnsEnded: 0,
            status: null,
            toolsSeen: [],
          };
          return run;
        },
        close: () => server.close(),
      });
    });
  });
}
