import { lookup } from 'node:dns/promises';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { MAX_DOCUMENT_BYTES } from './workspace-document.js';
import { ToolError } from './tool-protocol.js';

const globalIPv6 = ipaddr.parseCIDR('2000::/3');
const proxyFakeIPv4 = ipaddr.parseCIDR('198.18.0.0/15');
const redirects = new Set([301, 302, 303, 307, 308]);

function publicAddress(address) {
    const parsed = ipaddr.parse(address);
    if (parsed.range() !== 'unicast') return false;
    return parsed.kind() === 'ipv4' || parsed.match(globalIPv6);
}

function checkedURL(value, base) {
    let url;
    try {
        url = new URL(value, base);
    } catch {
        throw new ToolError('URL_NOT_ALLOWED');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
        (base?.protocol === 'https:' && url.protocol !== 'https:') || url.href.length > 4096) {
        throw new ToolError('URL_NOT_ALLOWED');
    }
    return url;
}

async function publicDNS(host, signal) {
    for (const [type, family] of [['A', 4], ['AAAA', 6]]) {
        const url = new URL('https://cloudflare-dns.com/dns-query');
        url.searchParams.set('name', host);
        url.searchParams.set('type', type);
        const result = await download(url, { address: '1.1.1.1', family: 4 }, signal,
            { accept: 'application/dns-json', limit: 64 * 1024 });
        try {
            const answers = JSON.parse(result.bytes).Answer ?? [];
            const addresses = answers.map(answer => answer.data).filter(address => isIP(address) === family);
            if (addresses.length) return addresses.map(address => ({ address, family }));
        } catch {
            throw new ToolError('URL_FETCH_FAILED');
        }
    }
    return [];
}

async function endpoint(url, signal) {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const family = isIP(host);
    if (!family && (!host.includes('.') || /(?:^|\.)(?:local|localhost|internal|home\.arpa)$/i.test(host))) {
        throw new ToolError('URL_NOT_ALLOWED');
    }
    let addresses;
    try {
        addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
    } catch {
        throw new ToolError('URL_FETCH_FAILED');
    }
    // DNS interception on the local Mac can supply proxy-only fake IPs.
    // Resolve the public hostname independently rather than dialing those IPs.
    if (!family && addresses.length && addresses.every(entry =>
        entry.family === 4 && ipaddr.parse(entry.address).match(proxyFakeIPv4))) {
        addresses = await publicDNS(host, signal);
    }
    if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) {
        throw new ToolError('URL_NOT_ALLOWED');
    }
    return addresses.find(entry => entry.family === 4) ?? addresses[0];
}

function download(url, target, signal, { accept = '*/*', limit = MAX_DOCUMENT_BYTES } = {}) {
    return new Promise((resolve, reject) => {
        const get = url.protocol === 'https:' ? httpsGet : httpGet;
        const request = get(url, {
            agent: false,
            family: target.family,
            lookup: (_host, options, done) => {
                if (options.all) done(null, [target]);
                else done(null, target.address, target.family);
            },
            signal,
            headers: { Accept: accept, 'Accept-Encoding': 'identity' }
        }, async response => {
            try {
                if (redirects.has(response.statusCode) && typeof response.headers.location === 'string') {
                    resolve({ redirect: response.headers.location });
                    return;
                }
                if (response.statusCode < 200 || response.statusCode >= 300) throw new ToolError('URL_FETCH_FAILED');
                if (Number(response.headers['content-length']) > limit) throw new ToolError('FILE_TOO_LARGE');
                const chunks = [];
                let size = 0;
                for await (const chunk of response) {
                    size += chunk.length;
                    if (size > limit) throw new ToolError('FILE_TOO_LARGE');
                    chunks.push(chunk);
                }
                const mime = (response.headers['content-type'] ?? '').split(';')[0].toLowerCase().trim();
                resolve({ bytes: Buffer.concat(chunks, size), mime, pathname: url.pathname });
            } catch (error) {
                reject(error instanceof ToolError ? error : new ToolError('URL_FETCH_FAILED'));
            } finally {
                response.destroy();
            }
        });
        request.on('error', () => reject(new ToolError('URL_FETCH_FAILED')));
    });
}

export async function readURL(value) {
    let url = checkedURL(value);
    const signal = AbortSignal.timeout(10_000);
    for (let hop = 0; hop <= 5; hop++) {
        const target = await endpoint(url, signal);
        const result = await download(url, target, signal);
        if (!result.redirect) return result;
        url = checkedURL(result.redirect, url);
    }
    throw new ToolError('URL_FETCH_FAILED');
}
