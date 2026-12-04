import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { extractImages, getDocumentProxy } from 'unpdf';
import sharp from 'sharp';
import MarkdownIt from 'markdown-it';
import matter from 'gray-matter';
import sanitize from 'sanitize-html';
import puppeteer from 'puppeteer-core';
import { documentPage, jsonContent } from './workspace-document.js';
import { ToolError } from './tool-protocol.js';

const maxAttachments = 8;
const maxAttachmentBytes = 80 * 1024;
const maxPdfPageBatch = 10;

async function openPDF(data) {
    try {
        return await getDocumentProxy(new Uint8Array(data), {
            isEvalSupported: false, useSystemFonts: false, disableFontFace: true, stopAtErrors: true
        });
    } catch {
        throw new ToolError('INVALID_DOCUMENT');
    }
}

async function metadata(pdf) {
    const { info } = await pdf.getMetadata();
    return {
        format: 'pdf', total_pages: pdf.numPages,
        title: cleanMetadata(info.Title), author: cleanMetadata(info.Author)
    };
}

function cleanMetadata(value) {
    return typeof value === 'string' ? value.replace(/\0/g, '').slice(0, 256).toWellFormed() : undefined;
}

export async function pdfInfo(bytes) {
    const pdf = await openPDF(bytes);
    try {
        return await metadata(pdf);
    } finally {
        await pdf.loadingTask.destroy();
    }
}

async function pageText(page) {
    const { items } = await page.getTextContent();
    const lines = [];
    let line = '';
    let baseline;
    for (const item of items) {
        if (!('str' in item)) continue;
        const y = item.transform[5];
        if (line && Math.abs(y - baseline) > Math.max(2, item.height / 2)) {
            lines.push(line.trimEnd());
            line = '';
        }
        line += item.str;
        baseline = y;
        if (item.hasEOL) {
            lines.push(line.trimEnd());
            line = '';
        }
    }
    if (line) lines.push(line.trimEnd());
    const links = new Set((await page.getAnnotations()).map(annotation => annotation.url)
        .filter(link => typeof link === 'string' && /^https?:\/\//i.test(link) && !/[\s<>\x00]/.test(link)));
    if (links.size) lines.push('', ...[...links].map(link => '<' + link + '>'));
    return lines.join('\n').replace(/\0/g, '');
}

async function compressPageImage(image, budget) {
    const input = Buffer.from(image.data);
    for (const side of [700, 480, 280]) {
        const data = await sharp(input, {
            raw: { width: image.width, height: image.height, channels: image.channels },
            limitInputPixels: 16_000_000
        }).resize(side, side, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 74 }).toBuffer()
            .catch(() => null);
        if (data && data.length <= budget) return data;
    }
    return null;
}

export async function readPDF(bytes, args) {
    const pdf = await openPDF(bytes);
    // Scan no more than a small block of pages per request. Offsets still count
    // from the start, or from the end for a negative offset.
    const offset = args.offset < 0 ? Math.max(0, pdf.numPages + args.offset) : args.offset;
    const imageOffset = args.options?.imageOffset;
    if (imageOffset !== undefined && (!Number.isSafeInteger(imageOffset) || imageOffset < 0)) {
        await pdf.loadingTask.destroy();
        throw new ToolError('INVALID_ARGUMENTS');
    }
    const length = imageOffset === undefined ?
        Math.min(maxPdfPageBatch, args.offset < 0 ? -args.offset : args.length ?? maxPdfPageBatch) : 1;
    const pagesRead = [];
    try {
        const page = await documentPage(pdf.numPages, { offset, length }, 'pages', async index => {
            const number = index + 1;
            const text = await pageText(await pdf.getPage(number));
            return '## Page ' + number + '\n\n' + text + '\n';
        }, rows => {
            pagesRead.push(...rows.map(row => Number(/^## Page (\d+)/.exec(row)[1])));
            return rows.join('\n');
        });
        const images = [];
        let budget = maxAttachmentBytes;
        let imagesOmitted = false;
        let continuation;
        if (args.options?.includeImages !== false) {
            pages: for (const number of pagesRead) {
                let extracted;
                try {
                    extracted = await extractImages(pdf, number);
                } catch {
                    imagesOmitted = true;
                    continue;
                }
                for (let index = imageOffset ?? 0; index < extracted.length; index++) {
                    if (images.length >= maxAttachments || budget < 1024) {
                        continuation = { next_image_page: number, next_image_offset: index };
                        break pages;
                    }
                    const data = await compressPageImage(extracted[index], budget);
                    if (!data && images.length) {
                        continuation = { next_image_page: number, next_image_offset: index };
                        break pages;
                    }
                    if (!data) {
                        imagesOmitted = true;
                        continue;
                    }
                    images.push({ page: number, mime_type: 'image/webp', image: data.toString('base64') });
                    budget -= data.length;
                }
            }
        }
        return { ...page, images, ...continuation, images_omitted: imagesOmitted || undefined, ...await metadata(pdf) };
    } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError('INVALID_DOCUMENT');
    } finally {
        await pdf.loadingTask.destroy();
    }
}

function markdownSource(text, options) {
    // Gray-matter supports executable engines. Only the default YAML engine
    // is available to MCP callers.
    let front = {};
    if (/^---[ \t]*\r?\n/.test(text)) {
        const parsed = matter(text, { language: 'yaml' });
        text = parsed.content;
        front = parsed.data;
    }
    return { text, options: { ...options, ...front, pdf_options: { ...options?.pdf_options, ...front.pdf_options } } };
}

const paperFormats = new Set(['letter', 'legal', 'tabloid', 'ledger', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
const dimensions = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ||
    typeof value === 'string' && /^(?:\d{1,5}(?:\.\d{1,6})?|\.\d{1,6})(?:px|in|cm|mm)?$/.test(value);
const svgTags = ['svg', 'g', 'path', 'circle', 'rect', 'ellipse', 'line', 'polygon', 'polyline', 'defs', 'marker', 'text', 'tspan', 'use'];

function printOptions(options) {
    const pdf = options.pdf_options;
    const result = {};
    for (const key of ['landscape', 'printBackground', 'preferCSSPageSize', 'displayHeaderFooter', 'omitBackground', 'tagged', 'outline']) {
        if (typeof pdf?.[key] === 'boolean') result[key] = pdf[key];
    }
    if (typeof pdf?.format === 'string' && paperFormats.has(pdf.format.toLowerCase())) result.format = pdf.format;
    for (const key of ['width', 'height']) if (dimensions(pdf?.[key])) result[key] = pdf[key];
    if (typeof pdf?.scale === 'number' && pdf.scale >= 0.1 && pdf.scale <= 2) result.scale = pdf.scale;
    if (typeof pdf?.pageRanges === 'string' && /^[\d, -]{1,128}$/.test(pdf.pageRanges)) result.pageRanges = pdf.pageRanges;
    const margin = pdf?.margin;
    result.margin = {};
    for (const key of ['top', 'right', 'bottom', 'left']) {
        result.margin[key] = dimensions(margin?.[key]) ? margin[key] : '0.6in';
    }
    if (result.displayHeaderFooter) {
        for (const key of ['headerTemplate', 'footerTemplate']) {
            if (typeof pdf[key] === 'string') result[key] = safeHTML(pdf[key], () => undefined);
        }
    }
    return { printBackground: true, ...result };
}

const inlineImages = new Map([
    ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
    ['gif', 'image/gif'], ['svg', 'image/svg+xml']
]);

function inlineImage(source, readAsset) {
    if (typeof source !== 'string') return undefined;
    if (/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=]+$/i.test(source)) return source;
    if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(source)) return undefined;
    const mime = inlineImages.get(source.split('.').at(-1).toLowerCase());
    if (!mime) return undefined;
    const asset = readAsset(decodeURIComponent(source));
    return asset && 'data:' + mime + ';base64,' + asset.toString('base64');
}

function safeHTML(html, readAsset) {
    return sanitize(html, {
        allowedTags: [...sanitize.defaults.allowedTags, 'img', ...svgTags],
        allowedAttributes: {
            '*': ['class', 'style', 'id', 'title', 'fill', 'stroke', 'stroke-width', 'transform'],
            a: ['href'], img: ['src', 'alt', 'width', 'height'],
            svg: ['width', 'height', 'viewbox', 'xmlns'],
            path: ['d', 'marker-end', 'marker-start'], use: ['href'],
            text: ['x', 'y', 'font-size', 'text-anchor'], tspan: ['x', 'y', 'dx', 'dy'],
            rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
            circle: ['cx', 'cy', 'r'], ellipse: ['cx', 'cy', 'rx', 'ry'],
            line: ['x1', 'x2', 'y1', 'y2'], polygon: ['points'], polyline: ['points'],
            marker: ['markerwidth', 'markerheight', 'refx', 'refy', 'orient']
        },
        allowedSchemes: ['http', 'https', 'mailto'],
        allowedSchemesByTag: { img: ['data'] },
        allowProtocolRelative: false,
        transformTags: {
            img: (_tag, attributes) => {
                const src = inlineImage(attributes.src, readAsset);
                return { tagName: 'img', attribs: { ...attributes, src: src ?? '' } };
            },
            use: (_tag, attributes) => ({
                tagName: 'use', attribs: { href: /^#[\w.-]+$/.test(attributes.href ?? '') ? attributes.href : '' }
            })
        }
    });
}

function profile() {
    const options = process.platform === 'darwin' ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ] : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
    const executablePath = options.find(existsSync);
    if (!executablePath) throw new ToolError('PDF_RENDERER_UNAVAILABLE');
    return executablePath;
}

async function renderer() {
    const executablePath = profile();
    const userDataDir = mkdtempSync(join(tmpdir(), 'mac-mcp-pdf-'));
    try {
        const browser = await puppeteer.launch({
            executablePath, userDataDir, pipe: true, headless: true, timeout: 7000,
            env: { HOME: userDataDir, PATH: '/usr/bin:/bin' },
            args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND']
        });
        return {
            browser,
            async close() {
                try {
                    await browser.close();
                } finally {
                    rmSync(userDataDir, { recursive: true, force: true });
                }
            }
        };
    } catch {
        rmSync(userDataDir, { recursive: true, force: true });
        throw new ToolError('PDF_RENDERER_UNAVAILABLE');
    }
}

async function renderMarkdown(browser, markdown, rawOptions, readAsset) {
    let page;
    try {
        const { text, options } = markdownSource(markdown, rawOptions);
        const parser = new MarkdownIt({ html: true, linkify: true, breaks: !!options.marked_options?.breaks });
        const html = safeHTML(parser.render(text), readAsset);
        const stylesheet = typeof options.stylesheet === 'string' ? [options.stylesheet] : options.stylesheet;
        const css = (Array.isArray(stylesheet) ? stylesheet.slice(0, 8).map(name =>
            typeof name === 'string' ? readAsset(name)?.toString('utf8') ?? '' : '').join('\n') : '') +
            '\n' + (typeof options.css === 'string' ? options.css : '');
        const contentPolicy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
        page = await browser.newPage();
        await page.setJavaScriptEnabled(false);
        await page.setOfflineMode(true);
        await page.emulateMediaType(options.page_media_type === 'screen' ? 'screen' : 'print');
        await page.setContent('<!doctype html><meta charset="utf-8">' +
            '<meta http-equiv="Content-Security-Policy" content="' + contentPolicy + '">' +
            '<style>body{font: 15px system-ui,sans-serif;line-height:1.5} img,svg{max-width:100%}' +
            'pre{white-space:pre-wrap;background:#f4f5f6;padding:0.8em} table{border-collapse:collapse}' +
            'td,th{border:1px solid #aaa;padding:0.25em 0.5em} ' + css.replaceAll(/<\//gi, '<\\/') + '</style>' +
            '<title>' + sanitize(String(options.document_title ?? ''), { allowedTags: [], allowedAttributes: {} }) +
            '</title><body class="' + String(options.body_class ?? '').replace(/[^\w -]/g, '') + '">' + html + '</body>',
            { timeout: 5000 });
        return Buffer.from(await page.pdf({ ...printOptions(options), timeout: 10000 }));
    } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError('PDF_RENDER_FAILED');
    } finally {
        await page?.close();
    }
}

function loadPdfLib(data) {
    return PDFDocument.load(data).catch(() => { throw new ToolError('INVALID_DOCUMENT'); });
}

function pageIndex(index, count, insert = false) {
    if (!Number.isSafeInteger(index)) throw new ToolError('INVALID_ARGUMENTS');
    const normalized = index < 0 ? count + index : index;
    if (normalized < 0 || normalized >= count + (insert ? 1 : 0)) throw new ToolError('INVALID_ARGUMENTS');
    return normalized;
}

function operations(content) {
    if (typeof content === 'string' && content.trimStart().startsWith('[')) {
        try {
            const array = jsonContent(content);
            if (Array.isArray(array)) return array;
        } catch {
            // Markdown can also begin with a bracket.
        }
    }
    return content;
}

export async function writePDF(original, { content: input, options }, readSource, readAsset, editing) {
    const content = operations(input);
    let instance;
    async function render(markdown, renderOptions) {
        instance ??= await renderer();
        return renderMarkdown(instance.browser, markdown, renderOptions, readAsset);
    }
    try {
        if (typeof content === 'string' && !editing) return await render(content, options);
        if (!Array.isArray(content) || !content.length || content.length > 64) throw new ToolError('INVALID_ARGUMENTS');
        const result = await loadPdfLib(original());
        const firstPage = result.getPages()[0];
        const layout = firstPage ? { width: firstPage.getWidth() / 72 + 'in', height: firstPage.getHeight() / 72 + 'in' } : {};
        for (const operation of content) {
            const count = result.getPageCount();
            if (operation?.type === 'delete' && Array.isArray(operation.pageIndexes) && operation.pageIndexes.length) {
                const indexes = new Set(operation.pageIndexes.map(index => pageIndex(index, count)));
                for (const index of [...indexes].sort((a, b) => b - a)) result.removePage(index);
            } else if (operation?.type === 'insert') {
                const index = pageIndex(operation.pageIndex, count, true);
                let source;
                if (typeof operation.markdown === 'string') {
                    source = await render(operation.markdown, {
                        ...options, pdf_options: { ...layout, ...options?.pdf_options, ...operation.pdfOptions }
                    });
                } else if (typeof operation.sourcePdfPath === 'string') {
                    source = readSource(operation.sourcePdfPath);
                } else {
                    throw new ToolError('INVALID_ARGUMENTS');
                }
                const pdf = await loadPdfLib(source);
                const pages = await result.copyPages(pdf, pdf.getPageIndices());
                pages.forEach((page, offset) => result.insertPage(index + offset, page));
            } else {
                throw new ToolError('INVALID_ARGUMENTS');
            }
        }
        return Buffer.from(await result.save());
    } finally {
        await instance?.close();
    }
}
