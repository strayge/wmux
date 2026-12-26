"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.agentStatus = agentStatus;
exports.childStatus = childStatus;
exports.edxethResult = edxethResult;
exports.nicoResult = nicoResult;
const text = (value) => typeof value === 'string' ? value : undefined;
function agentStatus(value) {
    switch (value) {
        case 'running': return 'active';
        case 'background':
        case 'queued': return 'accepted';
        case 'completed':
        case 'steered': return 'completed';
        case 'error':
        case 'failed': return 'failed';
        case 'stopped':
        case 'aborted':
        case 'cancelled': return 'stopped';
        default: return undefined;
    }
}
/** Extra spellings from lowercase providers are not valid parent completion records. */
function childStatus(value) {
    switch (value) {
        case 'active': return 'active';
        case 'started':
        case 'pending': return 'accepted';
        case 'complete': return 'completed';
        case 'rejected': return 'failed';
        case 'killed': return 'stopped';
        default: return agentStatus(value) ?? 'unknown';
    }
}
function edxethResult(child, args) {
    return { prompt: text(child.task) ?? text(args?.task), description: text(child.title) ?? text(args?.title),
        result: text(child.summary), error: text(child.error) };
}
/** A detach receipt is not a result, and an interrupted exit code cannot settle a child. */
function nicoResult(result, progress) {
    const status = result?.stopped ? 'stopped' : result?.detached || result?.interrupted ? 'unknown'
        : progress ?? (typeof result?.exitCode !== 'number' ? 'unknown' : result.exitCode === 0 ? 'completed' : 'failed');
    return { status, result: result?.detached ? undefined : text(result?.finalOutput), error: text(result?.error) };
}
