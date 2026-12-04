import ExcelJS from 'exceljs';
import PizZip from 'pizzip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { extname } from 'node:path';
import yauzl from 'yauzl';
import { documentPage, exactReplace, jsonContent } from './workspace-document.js';
import { ToolError } from './tool-protocol.js';

const wordNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const mainPart = 'word/document.xml';
const auxiliaryPart = /^word\/(?:header|footer)\d*\.xml$/;
const maxRows = 1048576;
const maxColumns = 16384;

async function checkPackage(data) {
    // Check expansion before passing the bounded ZIP to a format parser.
    let archive;
    try {
        archive = await yauzl.fromBufferPromise(data, { lazyEntries: true, strictFileNames: true });
        if (archive.entryCount > 4096) throw new ToolError('FILE_TOO_LARGE');
        let expanded = 0;
        const names = new Set();
        for await (const entry of archive.eachEntry()) {
            if (names.has(entry.fileName) || (entry.generalPurposeBitFlag & 1)) throw new ToolError('INVALID_DOCUMENT');
            names.add(entry.fileName);
            expanded += entry.uncompressedSize;
            if (expanded > 64 * 1024 * 1024 || entry.uncompressedSize > 32 * 1024 * 1024) {
                throw new ToolError('FILE_TOO_LARGE');
            }
            if (entry.fileName.endsWith('/') && !entry.uncompressedSize && !entry.compressedSize) continue;
            const stream = await archive.openReadStreamPromise(entry);
            // The stream verifies the size against the actual inflation.
            for await (const _chunk of stream) { /* discard before opening the workbook */ }
        }
    } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError('INVALID_DOCUMENT');
    } finally {
        archive?.close();
    }
}

async function openWorkbook(data) {
    const book = new ExcelJS.Workbook();
    if (data) {
        if (data[0] === 0xd0 && data[1] === 0xcf) throw new ToolError('UNSUPPORTED_FILE_TYPE');
        await checkPackage(data);
        try {
            await book.xlsx.load(data);
        } catch {
            throw new ToolError('INVALID_DOCUMENT');
        }
    }
    return book;
}

function excelRange(value, sheet) {
    let cell = value;
    if (cell?.includes('!')) {
        const end = cell.lastIndexOf('!');
        sheet = cell.slice(0, end).replace(/^'(.*)'$/, '$1').replaceAll("''", "'");
        cell = cell.slice(end + 1);
    }
    if (!cell) return { sheet, row: 1, col: 1 };
    const match = /^([a-z]{1,3})([1-9]\d{0,6})(?::([a-z]{1,3})([1-9]\d{0,6}))?$/i.exec(cell);
    if (!match) throw new ToolError('INVALID_ARGUMENTS');
    const column = letters => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
    const row = Number(match[2]);
    const col = column(match[1]);
    const lastRow = match[4] && Number(match[4]);
    const lastCol = match[3] && column(match[3]);
    if (row > maxRows || col > maxColumns ||
        (lastRow && (lastRow < row || lastRow > maxRows || lastCol < col || lastCol > maxColumns))) {
        throw new ToolError('INVALID_ARGUMENTS');
    }
    return { sheet, row, col, lastRow, lastCol };
}

function jsonCell(cell) {
    if (cell == null) return null;
    if (cell.formula !== undefined || cell.sharedFormula !== undefined) return cell.result ?? null;
    if (cell.richText) return cell.richText.map(run => run.text).join('');
    if (cell.hyperlink) return cell.text ?? cell.hyperlink;
    return cell.error ?? cell;
}

function sheetExtent(sheet) {
    let rows = 0;
    let columns = 0;
    sheet.eachRow((row, number) => row.eachCell((_cell, col) => {
        rows = number;
        columns = Math.max(columns, col);
    }));
    return { rows, columns };
}

function sheetInfo(book) {
    return book.worksheets.map(sheet => ({ name: sheet.name, ...sheetExtent(sheet) }));
}

async function readExcel(data, args) {
    const book = await openWorkbook(data);
    const range = excelRange(args.range, args.sheet);
    const sheet = range.sheet === undefined ? book.worksheets[0] :
        book.getWorksheet(range.sheet) ?? (/^\d+$/.test(range.sheet) ? book.worksheets[Number(range.sheet)] : undefined);
    if (!sheet) throw new ToolError('SHEET_NOT_FOUND');
    const extent = sheetExtent(sheet);
    const lastColumn = range.lastCol ?? extent.columns;
    const total = range.col > lastColumn ? 0 : Math.max(0, (range.lastRow ?? extent.rows) - range.row + 1);
    return documentPage(total, args, 'rows', offset => {
        const row = sheet.findRow(range.row + offset);
        return Array.from({ length: lastColumn - range.col + 1 }, (_, col) => jsonCell(row?.findCell(range.col + col)?.value));
    }, rows => '[Sheet: ' + JSON.stringify(sheet.name) + ']\n' + JSON.stringify(rows));
}

function setRows(sheet, row, col, values, lastRow = maxRows, lastCol = maxColumns) {
    if (!Array.isArray(values) || row + values.length - 1 > lastRow ||
        values.some(line => !Array.isArray(line) || col + line.length - 1 > lastCol)) {
        throw new ToolError('INVALID_ARGUMENTS');
    }
    values.forEach((line, index) => line.forEach((value, column) => {
        if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
            throw new ToolError('INVALID_ARGUMENTS');
        }
        sheet.getCell(row + index, col + column).value = typeof value === 'string' && value.startsWith('=')
            ? { formula: value.slice(1) } : value;
    }));
}

async function writeExcel(data, args, editing) {
    const book = await openWorkbook(editing || args.mode === 'append' ? data : undefined);
    const value = jsonContent(args.content);
    if (editing) {
        if (!args.range) throw new ToolError('INVALID_ARGUMENTS');
        const qualified = args.range.includes('!');
        const range = excelRange(qualified ? args.range : undefined, qualified ? undefined : args.range);
        const sheet = book.getWorksheet(range.sheet) ?? book.addWorksheet(range.sheet);
        if (!qualified) sheet.eachRow(row => row.eachCell(cell => { cell.value = null; }));
        setRows(sheet, range.row, range.col, value, range.lastRow, range.lastCol);
    } else {
        if (!value || typeof value !== 'object' || (!Object.keys(value).length && !Array.isArray(value))) {
            throw new ToolError('INVALID_ARGUMENTS');
        }
        const sheet = book.getWorksheet('Sheet1') ?? book.worksheets[0];
        const sheets = Array.isArray(value) ? [[sheet?.name ?? 'Sheet1', value]] : Object.entries(value);
        for (const [name, rows] of sheets) {
            const target = book.getWorksheet(name) ?? book.addWorksheet(name);
            setRows(target, sheetExtent(target).rows + 1, 1, rows);
        }
    }
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    return extname(args.path ?? args.file_path).toLowerCase() === '.xlsm' ? macroWorkbook(bytes, data) : bytes;
}

function macroWorkbook(bytes, original) {
    const zip = new PizZip(bytes);
    const workbookTypes = '[Content_Types].xml';
    const relationship = 'xl/_rels/workbook.xml.rels';
    const projectPart = 'xl/vbaProject.bin';
    let contentTypes = zip.file(workbookTypes).asText().replace(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
        'application/vnd.ms-excel.sheet.macroEnabled.main+xml'
    );
    const input = original && new PizZip(original);
    if (input?.file(projectPart)) {
        zip.file(projectPart, input.file(projectPart).asNodeBuffer());
        contentTypes = contentTypes.replace('</Types>',
            '<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>');
        zip.file(relationship, zip.file(relationship).asText().replace('</Relationships>',
            '<Relationship Id="rIdVbaProject" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" ' +
            'Target="vbaProject.bin"/></Relationships>'));
    }
    zip.file(workbookTypes, contentTypes);
    return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function wordXML(xml) {
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new ToolError('INVALID_DOCUMENT');
    let doc;
    try {
        doc = new DOMParser({ onError: () => { throw new Error(); } }).parseFromString(xml, 'application/xml');
    } catch {
        throw new ToolError('INVALID_DOCUMENT');
    }
    if (doc.documentElement?.namespaceURI !== wordNS) throw new ToolError('INVALID_DOCUMENT');
    return doc;
}

const tags = (node, name) => Array.from(node.getElementsByTagNameNS(wordNS, name));
const escapeXML = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function outline(doc) {
    function paragraphText(paragraph) {
        const text = tags(paragraph, '*').map(node => {
            if (node.localName === 't') return node.textContent;
            if (node.localName === 'tab') return '\t';
            if (node.localName === 'br') return ' ';
            return '';
        }).join('');
        const style = tags(paragraph, 'pStyle')[0]?.getAttributeNS(wordNS, 'val');
        const heading = /^Heading([1-6])$/i.exec(style ?? '');
        return heading ? '#'.repeat(Number(heading[1])) + ' ' + text : text;
    }
    const rows = [];
    const children = node => Array.from(node.childNodes).filter(child => child.namespaceURI === wordNS);
    function visit(node) {
        if (node.localName === 'p') {
            rows.push(paragraphText(node));
        } else if (node.localName === 'tbl') {
            rows.push('[Table]');
            for (const row of children(node).filter(child => child.localName === 'tr')) {
                const cells = children(row).filter(child => child.localName === 'tc').map(cell =>
                    tags(cell, 'p').map(paragraphText).join(' ').replaceAll('|', '\\|'));
                rows.push('| ' + cells.join(' | ') + ' |');
            }
        } else {
            children(node).forEach(visit);
        }
    }
    visit(doc.documentElement);
    return rows;
}

function xmlLines(doc) {
    const serializer = new XMLSerializer();
    const lines = [];
    function visit(node, depth) {
        const indent = '  '.repeat(depth);
        const children = Array.from(node.childNodes).filter(child => child.nodeType !== 3 || /\S/.test(child.data));
        if (node.nodeType !== 1 || !children.some(child => child.nodeType === 1)) {
            lines.push(indent + serializer.serializeToString(node));
            return;
        }
        const opening = serializer.serializeToString(node.cloneNode(false)).replace(/\/>$/, '>');
        lines.push(indent + opening);
        for (const child of children) visit(child, depth + 1);
        lines.push(indent + '</' + node.nodeName + '>');
    }
    visit(doc.documentElement, 0);
    return lines;
}

async function openWord(data) {
    await checkPackage(data);
    try {
        const zip = new PizZip(data);
        const parts = [mainPart, ...Object.keys(zip.files).filter(name => auxiliaryPart.test(name)).sort()];
        return { zip, parts: parts.map(name => [name, wordXML(zip.file(name).asText())]) };
    } catch {
        throw new ToolError('INVALID_DOCUMENT');
    }
}

async function readWord(data, args) {
    const { parts } = await openWord(data);
    const raw = args.options?.rawXml ?? (args.offset !== undefined && args.offset !== 0);
    const lines = raw ? xmlLines(parts[0][1]) : parts.flatMap(([name, doc]) =>
        name === mainPart ? outline(doc) : ['[' + name + ']', ...outline(doc)]);
    const page = await documentPage(lines.length, args, 'lines', index => lines[index], rows =>
        raw ? rows.join('\n') : rows.join('\n') + '\n\nUse options.rawXml=true to read the document XML.');
    return { ...page, docx_raw_xml: raw };
}

function makeWord(text) {
    const zip = new PizZip();
    const paragraphs = text.split(/\r\n|\r|\n/).map(line => {
        const heading = /^(#{1,6})\s+(.+)$/.exec(line);
        const style = heading ? '<w:pPr><w:pStyle w:val="Heading' + heading[1].length + '"/></w:pPr>' : '';
        return '<w:p>' + style + '<w:r><w:t xml:space="preserve">' + escapeXML(heading?.[2] ?? line) + '</w:t></w:r></w:p>';
    });
    zip.file(mainPart, '<w:document xmlns:w="' + wordNS + '"><w:body>' + paragraphs.join('') + '</w:body></w:document>');
    const headingStyles = Array.from({ length: 6 }, (_, index) => {
        const id = index + 1;
        return '<w:style w:type="paragraph" w:styleId="Heading' + id + '"><w:name w:val="heading ' + id +
            '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:outlineLvl w:val="' + index +
            '"/></w:pPr><w:rPr><w:b/><w:sz w:val="' + (36 - index * 3) + '"/></w:rPr></w:style>';
    }).join('');
    zip.file('word/styles.xml', '<w:styles xmlns:w="' + wordNS +
        '"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
        headingStyles + '</w:styles>');
    zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
    zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ' +
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>');
    return zip;
}

async function editWord(data, args) {
    const { zip, parts } = await openWord(data);
    const values = args.range ? jsonContent(args.content) : args;
    const wanted = values?.old_string ?? values?.oldStr ?? values?.search;
    const replacement = values?.new_string ?? values?.newStr ?? values?.replace;
    const expected = values?.expected_replacements ?? values?.expectedReplacements ?? 1;
    if (typeof wanted !== 'string' || !wanted || typeof replacement !== 'string' ||
        !Number.isInteger(expected) || expected < 1 || expected > 100) throw new ToolError('INVALID_ARGUMENTS');
    const raw = wanted.includes('<');
    const serializer = new XMLSerializer();
    for (const [name, doc] of parts) {
        if (raw) {
            const xml = xmlLines(doc).join('\n');
            if (!xml.includes(wanted)) continue;
            const { text } = exactReplace(xml, wanted, replacement, expected);
            zip.file(name, serializer.serializeToString(wordXML(text)));
        } else {
            const runs = tags(doc, 't');
            let count = 0;
            for (const run of runs) {
                const fragments = run.textContent.split(wanted);
                if (fragments.length === 1) continue;
                count += fragments.length - 1;
                run.textContent = fragments.join(replacement);
            }
            if (!count) continue;
            if (count !== expected) throw new ToolError('EDIT_CONFLICT');
            zip.file(name, serializer.serializeToString(doc));
        }
        return { zip, replacements: expected };
    }
    throw new ToolError('EDIT_CONFLICT');
}

export function readOffice(kind, data, args) {
    return kind === 'excel' ? readExcel(data, args) : readWord(data, args);
}

export async function officeInfo(kind, data) {
    if (kind === 'excel') return { format: kind, sheets: sheetInfo(await openWorkbook(data)) };
    const { parts } = await openWord(data);
    return { format: kind, line_count: xmlLines(parts[0][1]).length };
}

export async function writeOffice(kind, data, args, editing) {
    if (extname(args.path ?? args.file_path).toLowerCase() === '.xls') throw new ToolError('UNSUPPORTED_FILE_TYPE');
    if (kind === 'excel') return { buffer: await writeExcel(data, args, editing), replacements: 1 };
    if (args.mode === 'append') throw new ToolError('UNSUPPORTED_FILE_TYPE');
    const { zip, replacements } = editing ? await editWord(data, args) : { zip: makeWord(args.content) };
    return { buffer: zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }), replacements };
}

export async function officeSearchText(kind, data) {
    if (kind === 'docx') {
        const { parts } = await openWord(data);
        return parts.flatMap(([, doc]) => outline(doc)).join('\n');
    }
    const rows = [];
    for (const sheet of (await openWorkbook(data)).worksheets) {
        rows.push(sheet.name);
        sheet.eachRow(row => {
            const cells = [];
            row.eachCell(cell => cells.push(jsonCell(cell.value)));
            rows.push(cells.join('\t'));
        });
    }
    return rows.join('\n');
}
