import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { approveLocally } from './approval.js';
import { isSensitivePath } from './workspace-privacy.js';
import { MAX_BATCH_FILES, MAX_SEARCH_PAGE, MAX_SEARCH_WORK_MS, ToolError, pathParts } from './tool-protocol.js';

const maxSessions = 4;
const sessionLifetime = 5 * 60_000;
const maxPageBytes = 64 * 1024;
export const searchTools = new Set(['start_search', 'get_more_search_results', 'stop_search', 'list_searches']);

function searchState(session) {
    return {
        sessionId: session.id,
        path: session.path,
        isComplete: session.outcome !== undefined,
        outcome: session.outcome,
        error: session.error,
        totalMatches: session.matches,
        totalResults: session.hits.length
    };
}

function searchPage(session, { offset = 0, length = MAX_SEARCH_PAGE }) {
    const total = session.hits.length;
    const start = offset < 0 ? Math.max(0, total - Math.min(-offset, MAX_SEARCH_PAGE)) : offset;
    const end = offset < 0 ? total : Math.min(start + length, total);
    const results = [];
    const files = new Set();
    let bytes = 0;
    for (let index = start; index < end; index++) {
        const hit = session.hits[index];
        bytes += Buffer.byteLength(JSON.stringify(hit)) + 1;
        if (bytes > maxPageBytes || (!files.has(hit.file) && files.size === MAX_BATCH_FILES)) break;
        files.add(hit.file);
        results.push(hit);
    }
    const nextOffset = start + results.length;
    return {
        ...searchState(session), results, nextOffset,
        returnedCount: results.length, hasMoreResults: nextOffset < total || session.outcome === undefined
    };
}

export function createSearchSessions(workspace, runWorker) {
    const sessions = new Map();

    function forget(session) {
        clearTimeout(session.expiry);
        session.controller.abort();
        sessions.delete(session.id);
    }

    async function start(args, deadline, signal) {
        const path = join(workspace.root, ...pathParts(args.path, true));
        const { origin: _origin, ...parameters } = args;
        await approveLocally({
            tool: 'start_search', ...parameters, path, sensitive: isSensitivePath(path),
            scope: 'Search this exact file or scan eligible entries in this directory.'
        }, deadline, signal);
        if (sessions.size >= maxSessions) throw new ToolError('SEARCH_SESSION_LIMIT');

        const controller = new AbortController();
        const session = { id: randomUUID(), path: args.path, hits: [], matches: 0, controller };
        session.expiry = setTimeout(() => forget(session), sessionLifetime).unref();
        sessions.set(session.id, session);

        const duration = args.timeout_ms || MAX_SEARCH_WORK_MS;
        const started = Promise.withResolvers();
        void runWorker(workspace, 'start_search', { ...args, duration }, duration + 500,
            AbortSignal.any([controller.signal, signal]), message => {
                if (message.ready) started.resolve();
                if (!message.hit || controller.signal.aborted || signal.aborted) return;
                session.hits.push(message.hit);
                if (!message.hit.context) session.matches++;
            }).then(result => {
            session.outcome ??= result.outcome;
            started.resolve();
        }, error => {
            if (!session.outcome) {
                session.outcome = error.message === 'CALL_EXPIRED' ? 'timed_out' : 'failed';
                if (session.outcome === 'failed') session.error = error.message;
            }
            started.reject(error);
        });
        try {
            await started.promise;
        } catch (error) {
            forget(session);
            throw error;
        }
        return searchState(session);
    }

    return {
        async call(tool, args, deadline, signal) {
            if (tool === 'start_search') return start(args, deadline, signal);
            if (tool === 'list_searches') {
                const searches = [...sessions.values()].map(searchState);
                await approveLocally({ tool, paths: searches.map(item => join(workspace.root, item.path)) }, deadline, signal);
                return { searches };
            }
            const session = sessions.get(args.sessionId);
            if (!session) throw new ToolError('SEARCH_NOT_FOUND');
            const path = join(workspace.root, session.path);
            if (tool === 'stop_search') {
                await approveLocally({ tool, path, sessionId: session.id }, deadline, signal);
                if (sessions.get(session.id) !== session) throw new ToolError('SEARCH_NOT_FOUND');
                if (!session.outcome) {
                    session.outcome = 'stopped';
                    session.controller.abort();
                }
                return searchState(session);
            }
            const page = searchPage(session, args);
            const files = [...new Set(page.results.map(hit => join(workspace.root, hit.file)))];
            await approveLocally({
                tool, path, sessionId: session.id, files, sensitive: files.filter(isSensitivePath),
                offset: args.offset ?? 0, returned: page.returnedCount
            }, deadline, signal);
            if (sessions.get(session.id) !== session) throw new ToolError('SEARCH_NOT_FOUND');
            return page;
        },
        close() { for (const session of sessions.values()) forget(session); }
    };
}
