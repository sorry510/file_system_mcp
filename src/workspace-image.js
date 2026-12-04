import { extname } from 'node:path';
import bmp from 'bmp-js';
import sharp from 'sharp';
import { DOMParser } from '@xmldom/xmldom';
import { MAX_IMAGE_BYTES, ToolError } from './tool-protocol.js';

const maxPixels = 16_000_000;
const maxPreviewSide = 2048;
const previewImages = new Map([
    ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.png', 'png'], ['.gif', 'gif'],
    ['.webp', 'webp'], ['.bmp', 'bmp'], ['.svg', 'svg']
]);
const formats = new Set(previewImages.values());

export function imageKind(path, svg = false, mime) {
    const byMime = typeof mime === 'string' && mime.startsWith('image/') ?
        mime.slice(6).replace(/^(x-)?bmp$/, 'bmp').replace('svg+xml', 'svg') : undefined;
    const type = byMime || previewImages.get(extname(path).toLowerCase());
    return formats.has(type) && (type !== 'svg' || svg) ? type : undefined;
}

function checkSVG(data) {
    const xml = data.toString('utf8');
    // Rendering is limited to self-contained drawings. Preserve the original
    // XML in the normal text read path.
    if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml)) throw new Error();
    const doc = new DOMParser({ onError: () => { throw new Error(); } }).parseFromString(xml, 'image/svg+xml');
    if (doc.documentElement?.localName !== 'svg') throw new Error();
    for (const node of Array.from(doc.getElementsByTagName('*'))) {
        if (['foreignObject', 'script', 'style'].includes(node.localName)) throw new Error();
        for (const { localName, value } of Array.from(node.attributes)) {
            if (/^on/i.test(localName) || (localName === 'href' && !value.startsWith('#')) || /url\((?!\s*#)/i.test(value)) {
                throw new Error();
            }
        }
    }
}

function openImage(bytes, type) {
    if (type === 'svg') checkSVG(bytes);
    if (type !== 'bmp') return sharp(bytes, { limitInputPixels: maxPixels, failOn: 'error' });
    if (bytes.length < 54 || bytes.toString('ascii', 0, 2) !== 'BM') throw new Error();
    const width = bytes.readInt32LE(18);
    const height = Math.abs(bytes.readInt32LE(22));
    if (width < 1 || height < 1 || width * height > maxPixels) throw new Error();
    const { data } = bmp.decode(bytes);
    // bmp-js uses ABGR byte order.
    const rgb = Buffer.alloc(width * height * 3);
    for (let offset = 0, target = 0; offset < data.length; offset += 4, target += 3) {
        rgb[target] = data[offset + 3];
        rgb[target + 1] = data[offset + 2];
        rgb[target + 2] = data[offset + 1];
    }
    return sharp(rgb, { raw: { width, height, channels: 3 }, limitInputPixels: maxPixels });
}

export async function imageInfo(bytes, type) {
    try {
        const info = await openImage(bytes, type).metadata();
        if (!['bmp', 'svg'].includes(type) && info.format !== type) throw new Error();
        if (info.width * info.height > maxPixels) throw new Error();
        return { width: info.width, height: info.pageHeight ?? info.height };
    } catch {
        throw new ToolError('INVALID_IMAGE');
    }
}

export async function previewImage(path, bytes, type) {
    const { width, height } = await imageInfo(bytes, type);
    if (!['bmp', 'svg'].includes(type) && bytes.length <= MAX_IMAGE_BYTES && Math.max(width, height) <= maxPreviewSide) {
        return { path, mime_type: 'image/' + type, image: bytes.toString('base64') };
    }
    let image;
    for (const side of [maxPreviewSide, 1280, 768, 400]) {
        image = await openImage(bytes, type).resize(side, side, {
            fit: 'inside', withoutEnlargement: true
        }).webp({ quality: 82 }).toBuffer().catch(() => null);
        if (image && image.length <= MAX_IMAGE_BYTES) {
            return { path, mime_type: 'image/webp', image: image.toString('base64') };
        }
    }
    throw new ToolError('INVALID_IMAGE');
}

export async function writtenImage(base64, type) {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
        throw new ToolError('INVALID_ARGUMENTS');
    }
    const bytes = Buffer.from(base64, 'base64');
    await imageInfo(bytes, type);
    try {
        await openImage(bytes, type).resize(1, 1).toBuffer();
    } catch {
        throw new ToolError('INVALID_IMAGE');
    }
    return bytes;
}
