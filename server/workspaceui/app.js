const byID = id => document.getElementById(id);
const workspace = byID('workspace');
const panes = byID('panes');
const status = byID('status');
const editor = byID('editor');
const preview = byID('preview');
const actions = Object.fromEntries(['expand', 'back', 'source', 'edit', 'copy', 'restore', 'save', 'more-file']
    .map(id => [id, byID(id)]));
const encoder = new TextEncoder();
const editLimit = 8 * 1024;
const markdownPath = path => /\.(md|markdown|mdown)$/i.test(path);
const htmlPath = path => /\.html?$/i.test(path);
const normalizeLines = text => text.replace(/\r\n?/g, '\n');
const markdown = window.markdownit({ html: false, linkify: false });
markdown.renderer.rules.link_open = () => '<span class="link-label">';
markdown.renderer.rules.link_close = () => '</span>';
markdown.renderer.rules.image = (tokens, index) =>
    '[' + markdown.utils.escapeHtml(tokens[index].content || '图片') + ']';

const htmlElements = new Set(('address article aside b blockquote br caption code dd del details div dl dt em figcaption ' +
    'figure footer h1 h2 h3 h4 h5 h6 header hr i li main mark nav ol p pre s section small span strong sub summary sup ' +
    'table tbody td tfoot th thead tr u ul').split(' '));
const ignoredHTML = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'noscript']);
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

const messages = {
    CALL_EXPIRED: '本次请求已过期。',
    DEVICE_OFFLINE: 'Mac 未连接。请检查 Mac 客户端是否在运行。',
    DEVICE_BUSY: 'Mac 正在处理另一项操作，请稍后再试。',
    DEVICE_TIMEOUT: 'Mac 响应超时。',
    AGENT_UPGRADE_REQUIRED: '请更新 Mac 客户端后重新连接。',
    WORKSPACE_DISABLED: 'Mac 尚未配置文件工作区。',
    WORKSPACE_WRITE_DISABLED: '当前工作区只读。',
    WRITE_PATH_DENIED: '此路径受写入保护。',
    PATH_NOT_FOUND: '文件或目录已移动或删除。',
    PATH_CHANGED: 'Mac 上的文件或目录已变化，请重新加载。',
    PATH_SYMLINK: '此路径包含符号链接。',
    PATH_HARDLINK: '此文件是硬链接。',
    FILE_TOO_LARGE: '此文件超出预览或编辑大小上限。',
    DIRECTORY_TOO_LARGE: '此目录超过 10,000 个条目，请指定其中一个子目录。',
    INVALID_UTF8: '此文件无法作为 UTF-8 文本预览。',
    EDIT_CONFLICT: 'Mac 上的文件已修改。草稿仍在，可先复制，再还原草稿并重新读取。',
    OUTCOME_UNKNOWN: '保存结果未确认。草稿仍在，请核对 Mac 上的文件再决定是否重试。',
    UNSUPPORTED_TOOL: '请更新 Mac 客户端后再打开此面板。',
    HOST_TIMEOUT: 'ChatGPT 未在规定时间内返回结果。'
};

let current;
let treeRoot;
let initialized = false;
let busy = false;
let fullscreen = false;

function element(tag, label, className) {
    const node = document.createElement(tag);
    if (label) node.textContent = label;
    if (className) node.className = className;
    return node;
}

function renderHTML(source) {
    const template = document.createElement('template');
    template.innerHTML = source;
    const output = document.createDocumentFragment();
    function append(parent, node) {
        if (node.nodeType === Node.TEXT_NODE) {
            parent.append(document.createTextNode(node.data));
        } else if (node.nodeType === Node.ELEMENT_NODE && !ignoredHTML.has(node.localName)) {
            if (node.localName === 'img') {
                parent.append(document.createTextNode('[' + (node.getAttribute('alt') || '图片') + ']'));
                return;
            }
            // Copy only permitted tags and text. The parsed nodes stay in the inert template.
            const copy = htmlElements.has(node.localName) ? element(node.localName) : null;
            const target = copy ?? parent;
            for (const child of node.childNodes) append(target, child);
            if (copy) parent.append(copy);
        }
    }
    for (const node of template.content.childNodes) append(output, node);
    return output;
}

function showStatus(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
    status.hidden = !text;
}

function errorCode(error) {
    return error?.message?.match(/\b[A-Z]+(?:_[A-Z]+)+\b/)?.[0];
}

async function perform(prompt, work, saving = false) {
    if (busy) return;
    busy = true;
    panes.setAttribute('aria-busy', 'true');
    updateActions();
    showStatus(prompt);
    try {
        showStatus(await work());
    } catch (error) {
        const code = errorCode(error);
        showStatus(saving && (!messages[code] || code === 'HOST_TIMEOUT') ? messages.OUTCOME_UNKNOWN :
            messages[code] ?? '操作失败，请查看 Mac 客户端日志后重试。', true);
    } finally {
        busy = false;
        panes.removeAttribute('aria-busy');
        updateActions();
    }
}

async function callTool(name, args) {
    const result = await host.call(name, args);
    if (result?.isError) throw new Error(result.content?.[0]?.text);
    if (!result?._meta?.workspace) throw new Error('INVALID_RESULT');
    return result._meta.workspace;
}

function fileToolResult(result, request) {
    if (result?.isError) throw new Error(result.content?.[0]?.text);
    const data = result?.structuredContent;
    if (typeof data?.path !== 'string') throw new Error('INVALID_RESULT');
    const images = result.content?.filter(item => item.type === 'image') ?? [];
    const readArgs = result._meta?.workspace_read_args ?? request;
    return { ...data, readArgs, image: data.mime_type ? images[0]?.data : undefined,
        pdfImages: data.format === 'pdf' ? images : [],
        partial: !readArgs && !data.format && result._meta?.workspace_partial };
}

function dirty() {
    return current?.editing && editor.value !== normalizeLines(current.content);
}

function canLeaveFile() {
    if (!dirty()) return true;
    showStatus('请先保存或还原草稿。', true);
    return false;
}

function folderPane(container, path, initial) {
    const list = element('ul', '', 'tree-list');
    const note = element('p', '', 'tree-note');
    const more = element('button', '加载目录', 'tree-more');
    more.type = 'button';
    container.append(list, note, more);
    let page;

    function render(result, append) {
        page = result;
        if (!append) list.replaceChildren();
        for (const entry of result.entries) list.append(treeRow(entry));
        note.textContent = list.childElementCount === 0 ? '空目录' : '';
        note.hidden = list.childElementCount !== 0;
        more.textContent = '加载更多';
        more.hidden = !result.truncated;
    }

    function load() {
        const append = Number.isInteger(page?.next_offset);
        return perform('正在读取目录…', async () => {
            try {
                const args = append ? { path, offset: page.next_offset, revision: page.revision } : { path };
                render(await callTool('workspace_directory_page', args), append);
                markSelected();
                return '';
            } catch (error) {
                if (errorCode(error) === 'PATH_CHANGED') {
                    page = undefined;
                    more.textContent = '重新加载目录';
                }
                throw error;
            }
        });
    }

    note.hidden = true;
    more.addEventListener('click', load);
    if (initial) render(initial, false);
    return () => {
        if (!page) void load();
    };
}

function treeRow(entry) {
    const row = element('li');
    const name = entry.path.split('/').at(-1);
    if (entry.type === 'directory') {
        const folder = element('details');
        const contents = element('div');
        folder.append(element('summary', name), contents);
        const load = folderPane(contents, entry.path);
        folder.addEventListener('toggle', () => { if (folder.open) load(); });
        row.append(folder);
    } else if (entry.type === 'file') {
        const button = element('button', name, 'tree-item');
        button.type = 'button';
        button.dataset.path = entry.path;
        button.addEventListener('click', () => {
            if (current?.path === entry.path || !canLeaveFile()) return;
            loadFile(entry.path);
        });
        row.append(button);
    } else {
        const label = entry.type === 'symlink' ? '（符号链接）' : '';
        row.append(element('span', name + label, 'tree-note'));
    }
    return row;
}

function markSelected() {
    for (const button of byID('tree').querySelectorAll('[data-path]')) {
        button.setAttribute('aria-current', String(button.dataset.path === current?.path));
    }
}

function openTree(result) {
    treeRoot = result.path;
    byID('directory').hidden = false;
    byID('directory-path').textContent = treeRoot === '.' ? '工作区目录' : treeRoot;
    const tree = byID('tree');
    tree.replaceChildren();
    const prefix = treeRoot === '.' ? '' : treeRoot + '/';
    const entries = result.entries.filter(entry => !entry.path.slice(prefix.length).includes('/'));
    folderPane(tree, treeRoot, { entries, truncated: result.truncated });
    panes.hidden = false;
    panes.classList.add('has-tree');
    showStatus('');
}

function loadFile(path, enterEditor = false) {
    return perform('正在读取文件…', async () => {
        const args = { path, origin: 'ui' };
        let result;
        if (/\.(?:docx|pdf|xlsx?|xlsm)$/i.test(path)) {
            result = fileToolResult(await host.call('read_file', args), args);
        } else {
            try {
                result = await callTool('workspace_file_preview', { path });
            } catch (error) {
                if (errorCode(error) !== 'INVALID_UTF8') throw error;
                result = fileToolResult(await host.call('read_file', args), args);
            }
        }
        openFile(result);
        if (enterEditor) {
            if (current.editable) startEditing();
            else return '此 Markdown 文件当前只读。';
        }
        return '';
    });
}

function openFile(result) {
    current = { ...result, source: false };
    editor.value = typeof current.content === 'string' ? normalizeLines(current.content) : '';
    byID('file-path').textContent = current.path;
    panes.hidden = false;
    panes.classList.add('file-open');
    byID('file').hidden = false;
    byID('empty-preview').hidden = true;
    markSelected();
    renderFile();
}

function hasMore() {
    if (current?.readArgs) return Number.isInteger(current.next_cursor) || Number.isInteger(current.next_offset);
    return current?.size !== undefined && typeof current.content === 'string' &&
        encoder.encode(current.content).length < current.size;
}

function updateActions() {
    if (!current) return;
    const text = typeof current.content === 'string';
    const md = text && markdownPath(current.path);
    const html = text && htmlPath(current.path);
    const complete = !current.partial && !hasMore();
    actions.back.hidden = treeRoot === undefined;
    actions.source.hidden = !md && !html;
    actions.source.textContent = current.editing ? (current.source ? '预览草稿' : '继续编辑') :
        (current.source ? (md ? '预览 Markdown' : '预览 HTML') : '查看源码');
    actions.edit.hidden = !md || current.readArgs?.isUrl === true ||
        (!current.editing && (current.size !== undefined || current.readArgs) && !current.editable);
    actions.edit.textContent = current.editing ? '退出编辑' : '编辑 Markdown';
    actions.copy.hidden = !text;
    actions.copy.textContent = current.editing ? '复制草稿' : '复制源码';
    actions.restore.hidden = !current.editing;
    actions.save.hidden = !current.editing;
    actions.restore.disabled = busy || !dirty();
    actions.save.disabled = busy || !dirty() || encoder.encode(draftContent()).length > editLimit;
    actions['more-file'].hidden = current.editing || complete;
    actions['more-file'].textContent = current.partial ? '从头加载' : '加载更多';
    for (const name of ['back', 'edit', 'source', 'copy', 'more-file']) actions[name].disabled = busy;
    editor.readOnly = busy;
    byID('file-detail').textContent = current.editing ?
        (encoder.encode(draftContent()).length + ' / ' + editLimit + ' 字节' + (dirty() ? ' · 未保存' : '')) :
        (current.partial ? '当前显示部分内容' : current.readArgs && hasMore() ? '可以继续读取下一页' :
            hasMore() ? '已读取 ' + encoder.encode(current.content).length + ' / ' + current.size + ' 字节' :
            md && current.revision && !current.editable ? '只读预览' : '');
}

function renderFile() {
    preview.hidden = current.editing && current.source;
    editor.hidden = !preview.hidden;
    if (!preview.hidden) {
        if (imageTypes.has(current.mime_type) && typeof current.image === 'string') {
            const image = element('img');
            image.alt = current.path.split('/').at(-1);
            image.src = 'data:' + current.mime_type + ';base64,' + current.image;
            preview.replaceChildren(image);
        } else if (markdownPath(current.path) && !current.source) {
            preview.innerHTML = markdown.render(current.editing ? editor.value : current.content ?? '');
        } else if (htmlPath(current.path) && !current.source) {
            preview.replaceChildren(renderHTML(current.content ?? ''));
        } else {
            preview.replaceChildren(element('pre', current.content ?? '此文件没有可显示的预览。'));
            for (const item of current.pdfImages ?? []) {
                if (!imageTypes.has(item.mimeType) || typeof item.data !== 'string') continue;
                const image = element('img');
                image.alt = 'PDF 内嵌图片';
                image.src = 'data:' + item.mimeType + ';base64,' + item.data;
                preview.append(image);
            }
        }
    }
    updateActions();
}

function startEditing() {
    current.editing = true;
    current.source = true;
    renderFile();
    editor.focus();
}

function draftContent() {
    if (!current?.editing) return '';
    const original = current.content;
    if (original.includes('\r\n') && !/[\r\n]/.test(original.replaceAll('\r\n', ''))) {
        return editor.value.replaceAll('\n', '\r\n');
    }
    if (original.includes('\r') && !original.includes('\n')) return editor.value.replaceAll('\n', '\r');
    return editor.value;
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const field = element('textarea');
        field.value = text;
        field.readOnly = true;
        field.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
        document.body.append(field);
        field.select();
        try {
            return document.execCommand('copy');
        } catch {
            return false;
        } finally {
            field.remove();
            actions.copy.focus();
        }
    }
}

function errorFromResult(result) {
    return errorCode(new Error(result?.content?.[0]?.text));
}

function receiveInitial(result) {
    if (initialized) return;
    initialized = true;
    if (result?.isError) {
        showStatus(messages[errorFromResult(result)] ?? '未能打开 Mac 工作区。', true);
        return;
    }
    const data = result?.structuredContent;
    if (Array.isArray(data?.entries)) {
        openTree(data);
    } else if (typeof data?.path === 'string') {
        openFile(fileToolResult(result));
        showStatus('');
    } else {
        showStatus('请调用 list_directory 或 read_file 打开文件面板。');
    }
}

const host = connectWorkspaceHost({
    onResult: receiveInitial,
    onContext(context) {
        document.documentElement.dataset.theme = context.theme ?? '';
        fullscreen = context.displayMode === 'fullscreen';
        workspace.classList.toggle('fullscreen', fullscreen);
        actions.expand.hidden = !context.availableDisplayModes?.includes('fullscreen');
        actions.expand.textContent = fullscreen ? '收起' : '展开';
    },
    onCancel: () => { if (!initialized) showStatus('读取已取消。', true); },
    onError: () => showStatus('无法连接 ChatGPT 文件面板。', true)
});

actions.expand.addEventListener('click', async () => {
    try {
        await host.show(fullscreen ? 'inline' : 'fullscreen');
    } catch {
        showStatus('无法切换显示模式。', true);
    }
});
actions.back.addEventListener('click', () => {
    if (!canLeaveFile()) return;
    current = undefined;
    editor.value = '';
    preview.replaceChildren();
    panes.classList.remove('file-open');
    byID('file').hidden = true;
    byID('empty-preview').hidden = false;
    markSelected();
    showStatus('');
});
actions.source.addEventListener('click', () => {
    current.source = !current.source;
    renderFile();
});
actions.edit.addEventListener('click', () => {
    if (current.editing) {
        if (!canLeaveFile()) return;
        current.editing = current.source = false;
        renderFile();
    } else if (current.editable) {
        startEditing();
    } else {
        loadFile(current.path, true);
    }
});
actions.copy.addEventListener('click', async () => {
    const text = current.editing ? draftContent() : current.content;
    const copied = await copyText(text);
    showStatus(copied ? '已复制。' : '剪贴板不可用。请在源码视图中手动复制。', !copied);
});
actions.restore.addEventListener('click', () => {
    editor.value = normalizeLines(current.content);
    if (!current.source) renderFile();
    else updateActions();
    showStatus('');
});
editor.addEventListener('input', updateActions);
editor.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!actions.save.disabled) actions.save.click();
    }
});
actions.save.addEventListener('click', () => {
    const { path, revision } = current;
    const content = draftContent();
    return perform('正在保存…', async () => {
        const result = await callTool('workspace_save_markdown', { path, revision, content });
        Object.assign(current, { content, revision: result.revision, size: result.size });
        return '已保存到 Mac。';
    }, true);
});
actions['more-file'].addEventListener('click', () => {
    if (current.readArgs) {
        return perform('正在读取下一页…', async () => {
            const { next_cursor, next_offset, revision, docx_raw_xml } = current;
            const { offset: _offset, cursor: _cursor, ...args } = current.readArgs;
            if (Number.isInteger(next_cursor)) args.cursor = next_cursor;
            else args.offset = next_offset;
            if (typeof docx_raw_xml === 'boolean') args.options = { ...args.options, rawXml: docx_raw_xml };
            openFile(fileToolResult(await host.call('read_file', { ...args, revision, origin: 'ui' })));
            return '';
        });
    }
    if (current.partial) {
        loadFile(current.path);
        return;
    }
    return perform('正在读取下一页…', async () => {
        const offset = encoder.encode(current.content).length;
        const result = await callTool('workspace_file_preview', { path: current.path, offset, revision: current.revision });
        current.content += result.content;
        renderFile();
        return '';
    });
});
