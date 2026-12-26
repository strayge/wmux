/* global setTimeout, clearTimeout, queueMicrotask */
/** Lowercase `subagent` providers. Tool names alone are not a capability or a run identity. */
import { randomUUID } from 'node:crypto';
import { childStatus, edxethResult, nicoResult } from './pi-child-results.js';

export function observeChildren(options) {
  const { provider, pi, ctx, current, signal, text, count, publish, attempts } = options;
  const on = (name, handler) => {
    const off = pi.events.on(name, handler);
    signal.addEventListener('abort', off, { once: true });
  };
  function update(key, fields, file, agent) {
    if (!current() || !key || typeof key !== 'string' || key.length > 256) return;
    let attempt = attempts.get(key);
    if (!attempt) {
      attempt = { key, row: { token: randomUUID(), provider, agentId: key.slice(0, 128) } };
      attempts.set(key, attempt);
    }
    if (file && typeof file === 'string' && !attempt.file) {
      attempt.file = file; attempt.agent = agent; attempt.sessionFile = ctx.sessionManager.getSessionFile();
    }
    if (provider === 'nicobailon' && ['completed', 'stopped', 'failed'].includes(attempt.row.status) && ['active', 'accepted'].includes(fields.status)) return attempt;
    const row = { ...attempt.row, status: fields.status, actions: fields.actions ?? [],
      inspect: fields.api === true || !!attempt.sessionFile && !attempt.invalid && attempt.file === file };
    for (const field of ['name', 'description', 'prompt', 'activity', 'result', 'error', 'toolCallId']) {
      const limit = field === 'result' ? 16384 : field === 'toolCallId' ? 256 : 2048;
      if (typeof fields[field] === 'string') row[field] = text(fields[field], limit);
    }
    if (fields.result) row.truncated = fields.result.length > 16384;
    for (const field of ['durationMs', 'toolUses']) if (count(fields[field]) !== undefined) row[field] = fields[field];
    if (JSON.stringify(row) !== JSON.stringify(attempt.row)) { attempt.row = row; publish(row); }
    return attempt;
  }
  function retire(key) {
    const old = attempts.get(key);
    if (!old) return;
    attempts.delete(key);
    const status = ['active', 'accepted'].includes(old.row.status) ? 'unknown' : old.row.status;
    publish({ ...old.row, status, inspect: false, actions: [] });
  }
  const shared = { ...options, update, retire, on };
  return provider === 'gotgenes' ? gotgenes(shared) : provider === 'nicobailon' ? nicobailon(shared) : edxeth(shared);
}

/** A service snapshot is by value. Only the captured parent's actual run object fences a mutation. */
function gotgenes({ ctx, service, session, current, signal, attempts, update, retire, on }) {
  const manager = service?.manager;
  const owns = () => current() && service?.runtime?.getSessionInfo?.().parentSessionId === session
    && service.runtime.getSessionInfo().parentSessionFile === (ctx.sessionManager.getSessionFile() ?? '');
  const valid = attempt => {
    const record = attempt.record?.deref();
    return owns() && record && manager.getRecord(record.id) === record && record.latestRun === attempt.run
      && record.execution?.parentSession?.parentSessionId === session && (!attempt.file || record.outputFile === attempt.file);
  };
  let timer;
  function refresh() {
    if (!current() || typeof service?.listAgents !== 'function') return;
    const found = new Set();
    let active = false, resumable = false;
    for (const info of service.listAgents()) {
      const id = info.id, record = manager?.getRecord?.(id), run = record?.latestRun;
      found.add(id);
      let old = attempts.get(id);
      if (old && (old.run !== run || old.record?.deref() !== record)) { retire(id); old = undefined; }
      const verified = !!run && typeof run === 'object' && owns() && record.execution?.parentSession?.parentSessionId === session
        && info.status === record.status && info.id === record.id;
      const actions = [];
      if (verified && info.status === 'running') {
        if (typeof service.abort === 'function') actions.push('stop');
        if (typeof service.steer === 'function' && record.canBeSteered?.()) actions.push('steer');
      } else if (verified && old?.settled && !info.resumeRefusal && !record.resumeRefusal && typeof service.resume === 'function'
        && ['completed', 'error', 'stopped', 'aborted', 'steered'].includes(info.status)) actions.push('resume');
      const status = childStatus(info.status);
      if (status === 'active' || status === 'accepted') active = true;
      if (actions.includes('resume')) resumable = true;
      const attempt = update(id, { status, name: info.type, description: info.description, actions,
        prompt: run?.kind === 'initial' ? record.execution?.prompt : undefined,
        toolCallId: run?.kind === 'initial' ? record?.toolCallId : undefined, result: info.result, error: info.error,
        toolUses: info.toolUses, durationMs: info.completedAt - info.startedAt }, verified ? info.outputFile : undefined);
      if (!attempt) continue;
      attempt.record = record && new WeakRef(record); attempt.run = run;
      // Stop changes status before the provider has unwound its session. Resume must wait.
      if (verified && typeof record.promise?.then === 'function' && !attempt.watched) {
        attempt.watched = true;
        const settled = () => { if (current() && attempts.get(id) === attempt) { attempt.settled = true; refresh(); } };
        void record.promise.then(settled, settled);
      }
    }
    for (const id of attempts.keys()) if (!found.has(id)) retire(id);
    // Retention can silently revoke Resume, but doesn't need a full-speed activity poll.
    clearTimeout(timer);
    if (active || resumable) timer = setTimeout(refresh, active ? 1200 : 60000);
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  for (const name of ['created', 'started', 'resuming', 'completed', 'failed', 'resumed']) on(`subagents:${name}`, () => {
    // The full completion entry is appended in the same tick, after the terminal event.
    if (name === 'completed' || name === 'failed') refresh(); else queueMicrotask(refresh);
  });
  queueMicrotask(refresh);
  return {
    valid, observe: () => queueMicrotask(refresh),
    async act(attempt, { op, message }) {
      if (!valid(attempt)) { refresh(); return false; }
      const record = attempt.record.deref(), id = record.id;
      if (op !== 'stop' && (typeof message !== 'string' || !message.trim() || message.length > 16384)) return false;
      // All three provider methods claim their target synchronously, before their first await.
      if (op === 'resume') {
        if (!attempt.settled || record.resumeRefusal || service.getRecord(id)?.resumeRefusal) { refresh(); return false; }
        const completion = service.resume(id, message);
        void completion.then(refresh, refresh);
        if (record.latestRun === attempt.run) return false;
        refresh();
        update(id, { ...attempts.get(id)?.row, prompt: message }, record.outputFile);
        return true;
      }
      if (record.status !== 'running') return false;
      if (op === 'stop') { const accepted = service.abort(id); refresh(); return accepted === true; }
      return op === 'steer' && record.canBeSteered() && await service.steer(id, message) === true;
    },
  };
}

/** RPC forces blocking launch. A batch has one tool ID but several independent child sessions. */
function edxeth({ attempts, update, retire, identifier }) {
  return { observe(event) {
    const message = event.message;
    if (message) {
      const d = message.details, old = attempts.get(d?.id);
      if (!old || old.row.name !== d.name || old.file !== d.sessionFile || !['active', 'accepted'].includes(old.row.status)) return;
      update(d.id, { status: message.customType === 'subagent_ping' ? 'active' : childStatus(d.status), activity: d.message, result: d.summary }, old.file);
      return;
    }
    if (event.type !== 'tool_execution_end' || !['subagent', 'subagent_resume'].includes(event.toolName)) return;
    const details = event.result?.details;
    for (const child of Array.isArray(details?.children) ? details.children : [details]) {
      if (!identifier(child?.id) || typeof child.name !== 'string' || typeof child.agent !== 'string') continue;
      if (attempts.has(child.id) && attempts.get(child.id).row.toolCallId !== event.toolCallId) retire(child.id);
      update(child.id, { toolCallId: event.toolCallId, name: child.name, ...edxethResult(child, event.args), durationMs: child.elapsed * 1000,
        status: childStatus(child.status) }, child.sessionFile, child.agent);
    }
  } };
}

/** Read-only v1 API. Never address a workflow as though it were one of its child runs. */
function nicobailon({ pi, current, signal, on, update, count, text, identifier }) {
  function status(params) {
    const requestId = randomUUID();
    return new Promise(resolve => {
      let response, timer;
      const finish = () => { clearTimeout(timer); off(); signal.removeEventListener('abort', finish); resolve(response); };
      const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, reply => {
        if (response || reply?.version !== 1 || reply.requestId !== requestId || !reply.success) { response = undefined; finish(); return; }
        response = reply.data;
        clearTimeout(timer); timer = setTimeout(finish, 50);
      });
      signal.addEventListener('abort', finish, { once: true });
      timer = setTimeout(finish, 3000);
      pi.events.emit('subagents:rpc:v1:request', { version: 1, method: 'status', requestId, params });
    });
  }
  function child(id, index, fields) {
    if (!identifier(id) || count(index) === undefined) return;
    const attempt = update(`${id}:${index}`, { ...fields, api: true });
    if (attempt) { attempt.runId = id; attempt.index = index; }
  }
  let timer, pending = false, retries = 2;
  async function refresh() {
    timer = undefined;
    if (!current() || pending) return;
    pending = true;
    const snapshot = (await status({}))?.asyncSnapshot;
    pending = false;
    if (!current()) return;
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.runs)) {
      if (!timer && retries-- > 0) timer = setTimeout(refresh, 2500);
      return;
    }
    retries = 2;
    let active = false;
    for (const run of snapshot.runs) {
      if (['queued', 'running'].includes(run.state)) active = true;
      const steps = run.children?.filter(s => s.kind === 'step') ?? [];
      for (const step of steps) {
        const index = step.runId ? 0 : /^step:\d+$/.test(step.id) ? Number(step.id.slice(5)) : undefined;
        child(step.runId ?? run.id, index, { name: step.agent ?? step.label, status: childStatus(step.state), activity: step.progressText ?? step.activity?.currentTool, toolUses: step.activity?.toolCount });
      }
      if (!steps.length && run.kind === 'subagent' && !snapshot.omitted?.children) child(run.id, 0, { name: run.label, status: childStatus(run.state), activity: run.progressText });
    }
    if (active && !timer) timer = setTimeout(refresh, 2500);
  }
  const schedule = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };
  on('subagent:jobs-changed', schedule);
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  schedule();
  return {
    observe(event) {
      if (!['subagent', 'subagent_resume'].includes(event.toolName)) return;
      const d = (event.result ?? event.partialResult)?.details;
      if (!d?.runId || d.mode === 'management') return;
      if (d.asyncId) { schedule(); return; }
      const results = Array.isArray(d.results) ? d.results : [];
      const workflow = d.workflowChildren?.children;
      for (const item of Array.isArray(workflow) ? workflow : results) {
        const result = workflow ? results.find(r => r.runId === item.runId) : item;
        const final = event.type === 'tool_execution_end';
        const progress = workflow ? childStatus(item.state) : final ? undefined : 'active';
        if (result?.detached) schedule();
        child(workflow ? item.runId : item.runId ?? d.runId, workflow ? 0 : item.index, {
          name: item.agent, description: item.sessionName, toolCallId: event.toolCallId,
          ...nicoResult(result, progress), prompt: !workflow ? event.args?.task : undefined, activity: item.progressSummary?.currentTool,
          toolUses: result?.progressSummary?.toolCount, durationMs: result?.progressSummary?.durationMs,
        });
      }
    },
    async transcript({ runId: id, index }) {
      const response = await status({ id, index, view: 'transcript', lines: 120 });
      const body = response?.text;
      if (typeof body !== 'string' || !body.startsWith(`Transcript target: run ${id} · child ${index}\n`) || !body.includes(`\nRun: ${id}\n`)) throw new Error();
      const marker = /\n(?:(?:Live |Result |Session )?[Tt]ranscript tail(?: from [^\n]+| \(tail truncated\))?|Recent output from status\.json):\n/.exec(body);
      const tail = marker && body.slice(marker.index + marker[0].length);
      if (!tail) throw new Error();
      return text(tail.slice(-32768), 32768);
    },
  };
}
