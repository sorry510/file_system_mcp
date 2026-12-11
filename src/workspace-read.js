import { extname } from 'node:path';
import { isBinaryFileSync } from 'isbinaryfile';
import { MAX_DOCUMENT_BYTES } from './workspace-document.js';
import { inspect, readBytes, revisionOf } from './workspace-fs.js';
import { readBufferPage, readFileHead, readTextPage, textLineCount } from './workspace-text.js';
import { ToolError } from './tool-protocol.js';

const officeExtensions = new Map([['.docx', 'docx'], ['.xlsx', 'excel'], ['.xlsm', 'excel'], ['.xls', 'excel']]);
export const officeKind = path => officeExtensions.get(extname(path).toLowerCase());
export const isPDF = path => extname(path).toLowerCase() === '.pdf';
export const isBinary = bytes => isBinaryFileSync(bytes, bytes.length);

export async function imageFor(path, options, mime) {
    if (!mime?.startsWith('image/') && !/\.(?:bmp|png|jpe?g|gif|svg|webp)$/i.test(path)) return null;
    const { imageKind } = await import('./workspace-image.js');
    return imageKind(path, options?.svgAsImage === true, mime);
}

export async function readRaster(name, path, options) {
    const type = await imageFor(name, options);
    if (!type) return null;
    const { previewImage } = await import('./workspace-image.js');
    return previewImage(path, readBytes(name, MAX_DOCUMENT_BYTES), type);
}

async function fromBuffer(bytes, kind, args) {
    const revision = revisionOf(bytes);
    if (args.cursor !== undefined || (args.revision && args.revision !== revision)) {
        throw new ToolError(args.cursor !== undefined ? 'INVALID_ARGUMENTS' : 'PATH_CHANGED');
    }
    if (kind === 'pdf') {
        const { readPDF } = await import('./workspace-pdf.js');
        return { ...await readPDF(bytes, args), revision };
    }
    const { readOffice } = await import('./workspace-office.js');
    return { ...await readOffice(kind, bytes, args), format: kind, revision };
}

function textResult(path, { size: _size, offset: _offset, ...page }) {
    return { path, ...page };
}

function binaryResult(path) {
    return { path, format: 'binary', content: 'Binary file. Use get_file_info to inspect its metadata.' };
}

export async function readLocalFile(name, args, stat) {
    const { path, options } = args;
    const image = await readRaster(name, path, options);
    if (image) return image;
    const kind = isPDF(name) ? 'pdf' : officeKind(name);
    if (kind) return { path, ...await fromBuffer(readBytes(name, MAX_DOCUMENT_BYTES), kind, args) };
    if (args.sheet !== undefined || args.range !== undefined) throw new ToolError('INVALID_ARGUMENTS');
    const page = readTextPage(name, args, { stat, isBinary });
    return page === null ? binaryResult(path) : textResult(path, page);
}

export async function readURLFile(args) {
    const { readURL } = await import('./workspace-url.js');
    const { bytes, pathname, mime } = await readURL(args.path);
    if (mime === 'application/pdf' || isPDF(pathname) || bytes.subarray(0, 5).toString() === '%PDF-') {
        return { path: args.path, ...await fromBuffer(bytes, 'pdf', args) };
    }
    const type = await imageFor(pathname, args.options, mime);
    if (type) {
        const { previewImage } = await import('./workspace-image.js');
        return previewImage(args.path, bytes, type);
    }
    if (isBinary(bytes.subarray(0, 4096))) return binaryResult(args.path);
    return textResult(args.path, readBufferPage(bytes, args));
}

export async function describeFile(name, path) {
    const stat = inspect(name);
    const info = {
        path,
        type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
        size: Number(stat.size),
        created_at: stat.birthtime.toISOString(),
        modified_at: stat.mtime.toISOString(),
        accessed_at: stat.atime.toISOString(),
        permissions: (stat.mode & 0o777n).toString(8).padStart(3, '0')
    };
    if (!stat.isFile() || stat.nlink !== 1n) return info;
    const kind = isPDF(name) ? 'pdf' : officeKind(name);
    const image = await imageFor(name, { svgAsImage: true });
    try {
        if (kind === 'pdf') {
            const { pdfInfo } = await import('./workspace-pdf.js');
            return { ...info, ...await pdfInfo(readBytes(name, MAX_DOCUMENT_BYTES, stat)) };
        }
        if (kind) {
            const { officeInfo } = await import('./workspace-office.js');
            return { ...info, ...await officeInfo(kind, readBytes(name, MAX_DOCUMENT_BYTES, stat)) };
        }
        if (image) {
            const { imageInfo } = await import('./workspace-image.js');
            return { ...info, format: 'image', ...await imageInfo(readBytes(name, MAX_DOCUMENT_BYTES, stat), image) };
        }
        if (isBinary(readFileHead(name))) return { ...info, format: 'binary' };
        return { ...info, format: 'text', line_count: stat.size <= MAX_DOCUMENT_BYTES ? textLineCount(name) : undefined };
    } catch (error) {
        if (!(error instanceof ToolError) || !['FILE_TOO_LARGE', 'INVALID_DOCUMENT', 'INVALID_IMAGE',
            'INVALID_UTF8', 'UNSUPPORTED_FILE_TYPE'].includes(error.message)) throw error;
        return { ...info, format: kind ?? (image ? 'image' : 'text'), format_error: error.message };
    }
}
