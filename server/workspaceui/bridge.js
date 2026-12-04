function connectWorkspaceHost({ onResult, onContext, onCancel, onError }) {
    let origin;
    let requestId = 0;
    let observer;
    let context = {};
    const pending = new Map();

    const send = message => window.parent.postMessage(
        { jsonrpc: '2.0', ...message }, !origin || origin === 'null' ? '*' : origin
    );

    function request(method, params, timeout = 30_000) {
        return new Promise((resolve, reject) => {
            const id = ++requestId;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error('HOST_TIMEOUT'));
            }, timeout);
            pending.set(id, { resolve, reject, timer });
            send({ id, method, params });
        });
    }

    function updateContext(next) {
        context = { ...context, ...next };
        onContext(context);
    }

    function receive(event) {
        if (event.source !== window.parent || (origin !== undefined && origin !== event.origin)) return;
        const message = event.data;
        if (message?.jsonrpc !== '2.0') return;
        if (!message.method) {
            const reply = pending.get(message.id);
            if (!reply) return;
            origin ??= event.origin;
            clearTimeout(reply.timer);
            pending.delete(message.id);
            if (message.error) reply.reject(new Error(message.error.message || 'HOST_ERROR'));
            else reply.resolve(message.result);
            return;
        }
        if (origin === undefined) return;
        if (message.id !== undefined) {
            if (message.method === 'ui/resource-teardown') observer?.disconnect();
            if (message.method === 'ui/resource-teardown' || message.method === 'ping') {
                send({ id: message.id, result: {} });
            } else {
                send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
            }
            return;
        }
        if (message.method === 'ui/notifications/tool-result') onResult(message.params);
        if (message.method === 'ui/notifications/host-context-changed') updateContext(message.params);
        if (message.method === 'ui/notifications/tool-cancelled') onCancel();
    }

    window.addEventListener('message', receive);
    request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'Personal Mac Workspace', version: '1.0.0' },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }
    }, 10_000).then(result => {
        updateContext(result.hostContext);
        send({ method: 'ui/notifications/initialized' });
        observer = new ResizeObserver(([entry]) => {
            const { width, height } = entry.contentRect;
            send({ method: 'ui/notifications/size-changed', params: { width: Math.ceil(width), height: Math.ceil(height) } });
        });
        observer.observe(document.body);
    }).catch(onError);

    return {
        call: (name, args) => request('tools/call', { name, arguments: args }),
        async show(mode) {
            const result = await request('ui/request-display-mode', { mode }, 10_000);
            updateContext({ displayMode: result.mode });
        }
    };
}
