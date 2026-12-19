import zlib from 'zlib';
import { readSheet } from 'read-excel-file/node';
import { getSharedPgPool } from '../postgresSync';
import { dataTransferMonitor } from '../dataTransferMonitor';

export interface BlobRecordMetadata {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  scope: string;
  createdAtMs: number;
}

export interface ExtractedDocumentMatch {
  documentId?: string;
  blobId?: string;
  title: string;
  code?: string;
  docType?: string;
  filename: string;
  mimeType: string;
  score: number;
  snippet: string;
  extractedTextLength: number;
  expirationDate?: string | null;
  isExpired?: boolean;
}

const MAX_CACHE_ENTRIES = 80;
const extractedTextCache = new Map<string, { sha256: string; text: string }>();

function foldVietnamese(input: string): string {
  return (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanReadableText(raw: string, maxChars = 40000): string {
  return raw
    .replace(/\u0000/g, ' ')
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);
}

function extractXmlTextNodes(xml: string): string {
  return cleanReadableText(
    xml
      .replace(/<w:p[^>]*>/gi, '\n')
      .replace(/<w:br[^>]*\/?>/gi, '\n')
      .replace(/<w:tab[^>]*\/?>/gi, '\t')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
  );
}

/**
 * Minimal pure-Node ZIP scanner to extract `word/document.xml` from DOCX buffers
 * without adding third-party dependencies.
 */
function extractDocxTextFromBuffer(buf: Buffer): string {
  try {
    let offset = 0;
    const parts: string[] = [];
    while (offset + 30 <= buf.length) {
      // Local file header signature 0x04034b50
      if (buf.readUInt32LE(offset) !== 0x04034b50) {
        const nextSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), offset + 1);
        if (nextSig < 0) break;
        offset = nextSig;
        continue;
      }
      const flags = buf.readUInt16LE(offset + 6);
      const compression = buf.readUInt16LE(offset + 8);
      const compressedSize = buf.readUInt32LE(offset + 18);
      const fileNameLen = buf.readUInt16LE(offset + 26);
      const extraLen = buf.readUInt16LE(offset + 28);
      const nameStart = offset + 30;
      const nameEnd = nameStart + fileNameLen;
      if (nameEnd > buf.length) break;
      const entryName = buf.subarray(nameStart, nameEnd).toString('utf8');
      const dataStart = nameEnd + extraLen;

      let dataEnd = compressedSize > 0 ? dataStart + compressedSize : -1;
      if ((flags & 0x08) !== 0 || compressedSize === 0) {
        const nextHeader = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
        const centralDir = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataStart);
        const candidates = [nextHeader, centralDir].filter((n) => n > dataStart);
        dataEnd = candidates.length > 0 ? Math.min(...candidates) : buf.length;
      }
      if (dataEnd <= dataStart || dataEnd > buf.length) {
        offset = dataStart;
        continue;
      }

      if (
        entryName === 'word/document.xml' ||
        entryName.startsWith('word/header') ||
        entryName.startsWith('word/footer')
      ) {
        const payload = buf.subarray(dataStart, dataEnd);
        try {
          const xmlBuf = compression === 8 ? zlib.inflateRawSync(payload) : payload;
          parts.push(extractXmlTextNodes(xmlBuf.toString('utf8')));
        } catch {
          // ignore corrupted entry
        }
      }
      offset = dataEnd;
    }
    return cleanReadableText(parts.join('\n'));
  } catch {
    return '';
  }
}

function decodePdfLiteralStrings(chunk: string): string[] {
  const results: string[] = [];
  const literalRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
  let m: RegExpExecArray | null;
  while ((m = literalRegex.exec(chunk)) !== null) {
    const raw = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, ' ')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');
    if (raw.trim().length > 1) results.push(raw);
  }
  return results;
}

/**
 * Pure-Node lightweight PDF text extractor (handles plain & FlateDecode streams).
 */
function extractPdfTextFromBuffer(buf: Buffer): string {
  try {
    const latin = buf.toString('latin1');
    const chunks: string[] = [];
    chunks.push(...decodePdfLiteralStrings(latin));

    let searchIdx = 0;
    let streamCount = 0;
    while (streamCount < 40) {
      const startMarker = latin.indexOf('stream', searchIdx);
      if (startMarker < 0) break;
      let streamStart = startMarker + 6;
      if (latin[streamStart] === '\r' && latin[streamStart + 1] === '\n') streamStart += 2;
      else if (latin[streamStart] === '\n' || latin[streamStart] === '\r') streamStart += 1;

      const endMarker = latin.indexOf('endstream', streamStart);
      if (endMarker < 0) break;
      searchIdx = endMarker + 9;
      streamCount += 1;

      const rawStream = buf.subarray(streamStart, endMarker);
      try {
        const inflated = zlib.inflateSync(rawStream).toString('latin1');
        chunks.push(...decodePdfLiteralStrings(inflated));
      } catch {
        // non-flate stream or image stream
      }
    }

    return cleanReadableText(chunks.join(' '));
  } catch {
    return '';
  }
}

export async function extractTextFromBlobBuffer(
  buffer: Buffer,
  filename: string,
  mimeType: string
): Promise<string> {
  if (!buffer || buffer.length === 0) return '';
  const lowerName = (filename || '').toLowerCase();
  const lowerMime = (mimeType || '').toLowerCase();

  if (
    lowerMime.startsWith('text/') ||
    lowerMime.includes('json') ||
    lowerMime.includes('xml') ||
    lowerMime.includes('csv') ||
    /\.(txt|csv|tsv|md|json|xml|html|log)$/i.test(lowerName)
  ) {
    return cleanReadableText(buffer.toString('utf8'));
  }

  if (
    lowerMime.includes('spreadsheetml') ||
    lowerName.endsWith('.xlsx')
  ) {
    try {
      const rows = await readSheet(buffer);
      const text = rows
        .slice(0, 350)
        .map((r) => r.map((cell) => (cell == null ? '' : String(cell))).join(' | '))
        .filter((line) => line.replace(/\|/g, '').trim().length > 0)
        .join('\n');
      return cleanReadableText(text);
    } catch {
      return '';
    }
  }

  if (
    lowerMime.includes('wordprocessingml') ||
    lowerName.endsWith('.docx')
  ) {
    return extractDocxTextFromBuffer(buffer);
  }

  if (lowerMime.includes('pdf') || lowerName.endsWith('.pdf')) {
    return extractPdfTextFromBuffer(buffer);
  }

  return '';
}

function buildSnippetAroundQuery(text: string, query: string): { score: number; snippet: string } {
  if (!text) return { score: 0, snippet: '' };
  const foldedText = foldVietnamese(text);
  const foldedTokens = foldVietnamese(query)
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  if (foldedTokens.length === 0) {
    return { score: 1, snippet: text.slice(0, 320) };
  }

  let hits = 0;
  let firstHitPos = -1;
  for (const tok of foldedTokens) {
    const idx = foldedText.indexOf(tok);
    if (idx >= 0) {
      hits += 1;
      if (firstHitPos < 0 || idx < firstHitPos) firstHitPos = idx;
    }
  }
  if (hits === 0) return { score: 0, snippet: '' };

  const approxOffset = Math.max(0, firstHitPos - 100);
  const snippet = text.slice(approxOffset, approxOffset + 420).trim();
  return {
    score: hits * 10,
    snippet: approxOffset > 0 ? `...${snippet}...` : snippet,
  };
}

export async function searchHospitalDocumentsAndBlobs(
  query: string,
  documentsList: Array<Record<string, any>> = [],
  options?: { docType?: string; limit?: number }
): Promise<ExtractedDocumentMatch[]> {
  const limit = Math.max(1, Math.min(options?.limit || 8, 20));
  const cleanType = foldVietnamese(options?.docType || '');
  const queryTokens = foldVietnamese(query)
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const blobIdsNeeded = new Set<string>();
  const filteredDocs = documentsList.filter((d) => {
    if (cleanType && !foldVietnamese(d.docType || '').includes(cleanType)) return false;
    if (d.serverFileId) blobIdsNeeded.add(String(d.serverFileId));
    return true;
  });

  // Query PostgreSQL his_file_blobs in two phases: metadata first, BYTEA content ONLY for uncached/changed blobs
  const blobTexts = new Map<string, { meta: BlobRecordMetadata; text: string }>();
  const pool = getSharedPgPool();
  if (pool) {
    try {
      const targetIds = Array.from(blobIdsNeeded).slice(0, 40);
      const metaSql =
        targetIds.length > 0
          ? `SELECT id, filename, mime_type, size_bytes, sha256, scope, created_at_ms
             FROM his_file_blobs
             WHERE id = ANY($1::text[])
             ORDER BY created_at_ms DESC
             LIMIT 40`
          : `SELECT id, filename, mime_type, size_bytes, sha256, scope, created_at_ms
             FROM his_file_blobs
             ORDER BY created_at_ms DESC
             LIMIT 30`;
      const metaRes = await pool.query(metaSql, targetIds.length > 0 ? [targetIds] : []);
      const idsNeedingContent: string[] = [];
      const metaById = new Map<string, BlobRecordMetadata>();
      let cachedSavedBytes = 0;

      for (const row of metaRes.rows) {
        const blobId = String(row.id);
        const sha256 = String(row.sha256 || '');
        const sizeBytes = Number(row.size_bytes || 0);
        const meta: BlobRecordMetadata = {
          id: blobId,
          filename: String(row.filename || ''),
          mimeType: String(row.mime_type || ''),
          sizeBytes,
          sha256,
          scope: String(row.scope || 'general'),
          createdAtMs: Number(row.created_at_ms || 0),
        };
        metaById.set(blobId, meta);

        const cached = extractedTextCache.get(blobId);
        if (cached && cached.sha256 === sha256) {
          blobTexts.set(blobId, { meta, text: cached.text });
          cachedSavedBytes += sizeBytes;
        } else if (sizeBytes <= 8 * 1024 * 1024) {
          idsNeedingContent.push(blobId);
        } else {
          blobTexts.set(blobId, { meta, text: '' });
        }
      }

      if (cachedSavedBytes > 0) {
        dataTransferMonitor.recordDbRead({
          operation: 'his_file_blobs:content_cached',
          cacheHit: true,
          estimatedBytes: cachedSavedBytes,
        });
      }

      if (idsNeedingContent.length > 0) {
        const contentRes = await pool.query(
          `SELECT id, content FROM his_file_blobs WHERE id = ANY($1::text[])`,
          [idsNeedingContent]
        );
        let readBytes = 0;
        for (const row of contentRes.rows) {
          const blobId = String(row.id);
          const meta = metaById.get(blobId);
          if (!meta) continue;
          let extracted = '';
          if (Buffer.isBuffer(row.content)) {
            readBytes += row.content.length;
            extracted = await extractTextFromBlobBuffer(
              row.content,
              meta.filename,
              meta.mimeType
            );
            if (extractedTextCache.size >= MAX_CACHE_ENTRIES) {
              const oldestKey = extractedTextCache.keys().next().value;
              if (oldestKey) extractedTextCache.delete(oldestKey);
            }
            extractedTextCache.set(blobId, { sha256: meta.sha256, text: extracted });
          }
          blobTexts.set(blobId, { meta, text: extracted });
        }
        dataTransferMonitor.recordDbRead({
          operation: 'his_file_blobs:content_fetch',
          cacheHit: false,
          estimatedBytes: readBytes,
          rowsReturned: contentRes.rows.length,
        });
      }
    } catch {
      // Fallback to metadata-only search if DB unreachable
    }
  }

  const results: ExtractedDocumentMatch[] = [];
  const usedBlobIds = new Set<string>();

  for (const doc of filteredDocs) {
    const blobEntry = doc.serverFileId ? blobTexts.get(String(doc.serverFileId)) : undefined;
    if (blobEntry) usedBlobIds.add(blobEntry.meta.id);

    const metaText = [
      doc.code,
      doc.title,
      doc.docType,
      doc.note,
      Array.isArray(doc.tags) ? doc.tags.join(' ') : '',
      doc.owner,
    ]
      .filter(Boolean)
      .join(' ');
    const foldedMeta = foldVietnamese(metaText);
    let score = 0;
    for (const tok of queryTokens) {
      if (foldedMeta.includes(tok)) score += 15;
    }

    const contentMatch = blobEntry ? buildSnippetAroundQuery(blobEntry.text, query) : { score: 0, snippet: '' };
    score += contentMatch.score;

    if (queryTokens.length === 0 || score > 0) {
      results.push({
        documentId: doc.id,
        blobId: blobEntry?.meta.id || doc.serverFileId,
        title: String(doc.title || blobEntry?.meta.filename || 'Tài liệu không tiêu đề'),
        code: doc.code,
        docType: doc.docType,
        filename: blobEntry?.meta.filename || `${doc.title || 'file'}.${String(doc.fileExtension || 'pdf').toLowerCase()}`,
        mimeType: blobEntry?.meta.mimeType || String(doc.fileExtension || ''),
        score: score || 1,
        snippet:
          contentMatch.snippet ||
          String(doc.note || `Tài liệu ${doc.docType || ''} (${doc.code || 'Chưa có mã'})`).slice(0, 300),
        extractedTextLength: blobEntry?.text.length || 0,
        expirationDate: doc.expirationDate || null,
        isExpired: Boolean(doc.isExpired),
      });
    }
  }

  // Also include standalone blobs in his_file_blobs not linked to documents bucket
  for (const [blobId, entry] of blobTexts.entries()) {
    if (usedBlobIds.has(blobId)) continue;
    const nameHit = queryTokens.filter((t) => foldVietnamese(entry.meta.filename).includes(t)).length * 12;
    const contentMatch = buildSnippetAroundQuery(entry.text, query);
    const totalScore = nameHit + contentMatch.score;
    if (queryTokens.length === 0 || totalScore > 0) {
      results.push({
        blobId,
        title: entry.meta.filename,
        filename: entry.meta.filename,
        mimeType: entry.meta.mimeType,
        score: totalScore || 1,
        snippet: contentMatch.snippet || entry.text.slice(0, 300) || `Tệp đính kèm ${entry.meta.filename}`,
        extractedTextLength: entry.text.length,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}
