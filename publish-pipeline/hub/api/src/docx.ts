import { inflateRawSync } from 'node:zlib';
import { HubHttpError } from './http-error.js';

export const MAX_DOCX_BYTES = 8 * 1024 * 1024;
export const DOCX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_XML_BYTES = 32 * 1024 * 1024;

function invalidDocx(message: string): HubHttpError {
  return new HubHttpError('INVALID_DOCX', message, 400);
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= min; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || code === 0xfffe || code === 0xffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_match, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 把 word/document.xml 的段落与文本 run 提取为纯文本；不执行任何外部命令。 */
export function docxXmlToText(xml: string): string {
  const lines: string[] = [];
  for (const paragraph of xml.split(/<\/w:p>/g)) {
    const prepared = paragraph
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<w:cr\b[^>]*\/>/g, '\n');
    let text = '';
    const pattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(prepared)) !== null) text += decodeXmlEntities(match[1]!);
    if (text.trim()) lines.push(text);
  }
  return lines.join('\n').trim();
}

/**
 * 只读解析 DOCX（ZIP + word/document.xml），返回提取正文。
 * 支持 stored 与 deflate 两种压缩；拒绝加密、损坏、超大或缺少正文部件的文件。
 */
export function extractDocxText(bytes: Buffer): string {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) {
    throw invalidDocx('文件不是有效的 DOCX（ZIP）文档');
  }
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) throw invalidDocx('DOCX 的 ZIP 中央目录缺失或损坏');
  const entryCount = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  let localOffset = -1;
  let method = -1;
  let compressedSize = 0;
  let uncompressedSize = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw invalidDocx('DOCX 的 ZIP 中央目录损坏');
    }
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === 'word/document.xml') {
      method = bytes.readUInt16LE(offset + 10);
      compressedSize = bytes.readUInt32LE(offset + 20);
      uncompressedSize = bytes.readUInt32LE(offset + 24);
      localOffset = bytes.readUInt32LE(offset + 42);
      break;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (localOffset < 0) throw invalidDocx('DOCX 缺少 word/document.xml，无法提取正文');
  if (uncompressedSize > MAX_XML_BYTES) {
    throw new HubHttpError('DOCX_TOO_LARGE', 'DOCX 正文部件过大，已拒绝解析', 413);
  }
  if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) {
    throw invalidDocx('DOCX 的正文部件定位损坏');
  }
  const nameLength = bytes.readUInt16LE(localOffset + 26);
  const extraLength = bytes.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLength + extraLength;
  if (dataStart + compressedSize > bytes.length) throw invalidDocx('DOCX 的正文数据不完整');
  const raw = bytes.subarray(dataStart, dataStart + compressedSize);
  let xml: Buffer;
  if (method === 0) {
    xml = raw;
  } else if (method === 8) {
    try {
      xml = inflateRawSync(raw, { maxOutputLength: MAX_XML_BYTES });
    } catch {
      throw invalidDocx('DOCX 压缩数据损坏或超出解析上限');
    }
  } else {
    throw invalidDocx('DOCX 使用了不支持的压缩方式');
  }
  const text = docxXmlToText(xml.toString('utf8'));
  if (!text.trim()) throw new HubHttpError('EMPTY_CONTENT', 'DOCX 没有可提取的正文', 400);
  return text;
}