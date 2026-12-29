/**
 * Rich-Markdown ingestion (Wave 0b / kbexplorer-cli#133).
 *
 * Turns a SINGLE Markdown document into a pure {@link KBGraph} fragment — one
 * node plus its typed edges — consuming the released `@anokye-labs/kbexplorer-core`
 * v0.1.0 identity seam. Everything in this module is PURE: no filesystem, no
 * network, no LLM. Identical input → byte-identical output, which is what makes
 * the deterministic fixture stable across runs. The filesystem boundary lives in
 * the provider wrapper (`src/providers/rich-markdown.js`).
 *
 * What it captures:
 *   • full frontmatter → `node.data` — ARBITRARY keys are preserved (not just a
 *     known subset), with typed scalars, inline/flow + block collections, nested
 *     maps and block scalars.
 *   • fenced embedded blocks (`dot` / `mermaid` / `ics` / `canvas`) → descriptors
 *     under `node.data.richMarkdown.blocks`, each with a content hash and the
 *     block's source offsets (byte + line span) into the document.
 *   • typed edges from Markdown links and the annotated `[..](urn){rel=..}` form,
 *     mapped onto the core relation taxonomy via `mapRelation`.
 *
 * Identity is minted with {@link buildAddress}: the body is OPAQUE (it never
 * encodes the entity's type) and the scheme/authority are configurable.
 *
 * Line endings are normalized to LF up front, so every content hash and source
 * offset is reported against the LF-normalized document and is byte-identical on
 * LF and CRLF checkouts (autocrlf-proof).
 *
 * ── Provenance seam (interim — see core#23) ─────────────────────────────────
 * The released core (v0.1.0) shipped only E1.P1 (identity + the `markdown`
 * source format). The formal **SourceRef** provenance contract is core#23, a
 * later E1 child that is NOT yet released. Until it ships, every fact (the node,
 * each block, each link) carries an INTERIM provenance pointer — the information
 * we already have: `{ source, span, contentHash }` — under `node.data`. When
 * core#23 lands, swap {@link makeSourceRef} for the formal `SourceRef` type and
 * re-point these fields; the call sites are centralized here for exactly that.
 *
 * ── Public API ──
 *   RICH_MARKDOWN_BLOCK_LANGS                     frozen set of captured langs.
 *   parseRichFrontmatter(raw)  -> { ok, frontmatter, body, raw, bodyOffset }
 *   extractEmbeddedBlocks(body, opts?) -> Block[]
 *   extractLinkEdges(body, opts?)      -> Link[]
 *   ingestRichMarkdown(input)  -> { nodes: [KBNode], edges: KBEdge[] }
 *   makeSourceRef(parts)       -> interim provenance pointer (see core#23).
 */

import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import {
  buildAddress,
  coerceAccessLabel,
  isAddress,
  mapRelation,
  slugify,
  formatContentHash,
} from '@anokye-labs/kbexplorer-core';

/** Fenced code languages captured as embedded blocks (lowercased). */
export const RICH_MARKDOWN_BLOCK_LANGS = Object.freeze(['dot', 'mermaid', 'ics', 'canvas']);

const BLOCK_LANG_SET = new Set(RICH_MARKDOWN_BLOCK_LANGS);

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Hex SHA-256 of a string (UTF-8). */
function sha256Hex(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex');
}

/**
 * Canonical content hash for a piece of text, formatted with the core helper as
 * `sha256:hex:<digest>` so block hashes line up with the rest of the system.
 */
export function contentHashOf(text) {
  return formatContentHash({ algorithm: 'sha256', encoding: 'hex', digest: sha256Hex(text) });
}

/**
 * Build an INTERIM provenance pointer for a single fact.
 *
 * TODO(core#23): replace this shape with the formal `SourceRef` contract once it
 * ships. The fields are deliberately chosen to map cleanly onto it:
 *   source     → SourceRef source/document locator (repo-relative path here)
 *   span       → byte offsets `{ start, end }` into the source document
 *   contentHash→ canonical content digest (`sha256:hex:…`)
 *
 * @param {{ source: string, span?: {start:number,end:number}, contentHash?: string }} parts
 * @returns {{ kind: 'interim-source-ref', source: string, span?: object, contentHash?: string }}
 */
export function makeSourceRef({ source, span, contentHash } = {}) {
  const ref = { kind: 'interim-source-ref', source: String(source ?? '') };
  if (span && Number.isFinite(span.start) && Number.isFinite(span.end)) {
    ref.span = { start: span.start, end: span.end };
  }
  if (contentHash) ref.contentHash = contentHash;
  return ref;
}

// ──────────────────────────────────────────────────────────────────────────
// Frontmatter — a deterministic YAML-subset parser that preserves arbitrary keys
//
// Supports: typed scalars (string / number / boolean / null), double- and
// single-quoted strings, inline flow sequences `[a, b]` and maps `{a: b}`, block
// sequences (including sequences of maps), nested maps via indentation, and
// block scalars (`|` / `>`). NOT a general YAML parser (no anchors, tags, or
// multi-document streams) — but every key it sees is preserved, which is the
// contract this provider needs.
// ──────────────────────────────────────────────────────────────────────────

function indentOf(line) {
  const m = line.match(/^( *)/);
  return m ? m[1].length : 0;
}

/** Split a line into `{ key, rest }` at the first top-level `:` followed by space/EOL. */
function splitKey(content) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inS) {
      if (ch === "'") inS = false;
      continue;
    }
    if (inD) {
      if (ch === '"') inD = false;
      continue;
    }
    if (ch === "'") inS = true;
    else if (ch === '"') inD = true;
    else if (ch === ':' && (i + 1 >= content.length || content[i + 1] === ' ')) {
      const key = unquote(content.slice(0, i).trim());
      const rest = content.slice(i + 1).trim();
      return { key, rest };
    }
  }
  return { key: null, rest: content };
}

function unquote(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

/** Strip a trailing ` # comment` from a bare (unquoted) scalar; quotes are left intact. */
function stripInlineComment(value) {
  const s = String(value);
  if (s.trimStart().startsWith('"') || s.trimStart().startsWith("'")) return s;
  const m = s.match(/\s+#/);
  return m ? s.slice(0, m.index) : s;
}

/** Coerce a bare scalar string into a typed JS value. */
function coerceScalar(raw) {
  const t = String(raw).trim();
  if (t === '' || t === '~' || t.toLowerCase() === 'null') return null;
  if (t === 'true' || t === 'True') return true;
  if (t === 'false' || t === 'False') return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d*\.\d+$/.test(t)) return Number(t);
  return t;
}

/** Parse a scalar OR an inline flow collection (`[...]` / `{...}`). */
function parseScalarOrFlow(input) {
  const t = String(input).trim();
  if (t.startsWith('[') || t.startsWith('{')) {
    const parsed = parseFlow(t);
    if (parsed !== undefined) return parsed.value;
  }
  return coerceScalar(unquote(stripInlineComment(t)));
}

/** Parse a flow collection from the start of `t`; returns `{ value, end }` or undefined. */
function parseFlow(t) {
  const open = t[0];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inS = false;
  let inD = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inS) {
      if (ch === "'") inS = false;
      continue;
    }
    if (inD) {
      if (ch === '"') inD = false;
      continue;
    }
    if (ch === "'") inS = true;
    else if (ch === '"') inD = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        const inner = t.slice(1, i);
        const value = open === '[' ? parseFlowSeq(inner) : parseFlowMap(inner);
        return { value, end: i };
      }
    }
  }
  return undefined;
}

/** Split `inner` on top-level commas, honoring quotes and nested brackets. */
function splitTopLevel(inner) {
  const parts = [];
  let depth = 0;
  let inS = false;
  let inD = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inS) {
      if (ch === "'") inS = false;
      continue;
    }
    if (inD) {
      if (ch === '"') inD = false;
      continue;
    }
    if (ch === "'") inS = true;
    else if (ch === '"') inD = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

function parseFlowSeq(inner) {
  if (inner.trim() === '') return [];
  return splitTopLevel(inner).map((p) => parseScalarOrFlow(p));
}

function parseFlowMap(inner) {
  const out = {};
  if (inner.trim() === '') return out;
  for (const part of splitTopLevel(inner)) {
    const { key, rest } = splitKey(part.trim());
    if (key == null) continue;
    out[key] = parseScalarOrFlow(rest);
  }
  return out;
}

/**
 * Parse a YAML-subset frontmatter block into a plain object, preserving every
 * key it encounters.
 */
export function parseFrontmatterBlock(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((raw) => ({ raw, indent: indentOf(raw), content: raw.slice(indentOf(raw)) }));
  let i = 0;

  const skip = () => {
    while (i < lines.length) {
      const t = lines[i].content.trim();
      if (t === '' || t.startsWith('#')) i++;
      else break;
    }
  };
  const isSeqItem = (content) => content === '-' || content.startsWith('- ');

  function parseBlock(minIndent) {
    skip();
    if (i >= lines.length || lines[i].indent < minIndent) return null;
    return isSeqItem(lines[i].content) ? parseSeq(lines[i].indent) : parseMap(lines[i].indent);
  }

  function parseBlockScalar(parentIndent, marker) {
    const literal = marker.startsWith('|');
    const collected = []; // { raw, indent, blank }
    while (i < lines.length) {
      if (lines[i].raw.trim() === '') {
        collected.push({ raw: '', indent: 0, blank: true });
        i++;
        continue;
      }
      if (lines[i].indent <= parentIndent) break;
      collected.push({ raw: lines[i].raw, indent: lines[i].indent, blank: false });
      i++;
    }
    // Trailing blank lines don't belong to the scalar value.
    while (collected.length && collected[collected.length - 1].blank) collected.pop();
    const nonBlank = collected.filter((c) => !c.blank);
    if (nonBlank.length === 0) return '';
    // Content indentation is the least-indented non-blank line; strip exactly
    // that common indent so deeper indentation inside the scalar is preserved.
    const blockIndent = Math.min(...nonBlank.map((c) => c.indent));
    const text = collected.map((c) => (c.blank ? '' : c.raw.slice(blockIndent)));
    if (literal) return text.join('\n');
    // Folded (`>`): fold runs of non-blank lines with single spaces; blank lines
    // are preserved as paragraph breaks.
    const parts = [];
    let buf = [];
    for (const line of text) {
      if (line === '') {
        if (buf.length) {
          parts.push(buf.join(' '));
          buf = [];
        }
        parts.push('');
      } else {
        buf.push(line);
      }
    }
    if (buf.length) parts.push(buf.join(' '));
    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function parseMap(indent) {
    const map = {};
    while (true) {
      skip();
      if (i >= lines.length || lines[i].indent !== indent) break;
      if (isSeqItem(lines[i].content)) break;
      const { key, rest } = splitKey(lines[i].content);
      if (key == null) break;
      i++;
      if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
        map[key] = parseBlockScalar(indent, rest);
      } else if (rest === '') {
        skip();
        if (i < lines.length && lines[i].indent > indent) {
          map[key] = parseBlock(indent + 1);
        } else {
          map[key] = null;
        }
      } else {
        map[key] = parseScalarOrFlow(rest);
      }
    }
    return map;
  }

  function parseSeq(indent) {
    const arr = [];
    while (true) {
      skip();
      if (i >= lines.length || lines[i].indent !== indent) break;
      if (!isSeqItem(lines[i].content)) break;
      const content = lines[i].content;
      // Width of the `-` + following spaces; the item content begins at `col`.
      let k = 1;
      while (k < content.length && content[k] === ' ') k++;
      const after = content.slice(k);
      const col = indent + k;
      if (after.trim() === '') {
        i++;
        arr.push(parseBlock(indent + 1));
        continue;
      }
      const { key } = splitKey(after);
      if (key != null) {
        // Sequence of maps: rewrite this line so its first entry sits at the
        // absolute column where the post-dash content begins (continuation
        // entries align there too), then parse a map at that indent.
        lines[i] = { raw: lines[i].raw, indent: col, content: after };
        arr.push(parseMap(col));
      } else {
        arr.push(parseScalarOrFlow(after));
        i++;
      }
    }
    return arr;
  }

  skip();
  if (i >= lines.length) return {};
  return isSeqItem(lines[i].content) ? parseSeq(lines[i].indent) : parseMap(lines[i].indent);
}

/**
 * Split a Markdown document into its frontmatter object + body, recording the
 * character offset where the body begins (so block/link spans are document
 * relative). A document without a frontmatter block is valid: `frontmatter` is
 * `{}` and `body` is the whole document.
 *
 * @param {string} raw
 * @returns {{ ok: boolean, frontmatter: object, body: string, raw: string, bodyOffset: number }}
 */
export function parseRichFrontmatter(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const match = text.match(FRONTMATTER_RE);
  if (!match) {
    return { ok: true, frontmatter: {}, body: text, raw: text, bodyOffset: 0 };
  }
  const body = match[2] ?? '';
  const bodyOffset = text.length - body.length;
  let frontmatter;
  let ok = true;
  try {
    const parsed = parseFrontmatterBlock(match[1]);
    frontmatter = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    frontmatter = {};
    ok = false;
  }
  return { ok, frontmatter, body, raw: text, bodyOffset };
}

// ──────────────────────────────────────────────────────────────────────────
// Embedded fenced blocks
// ──────────────────────────────────────────────────────────────────────────

/** Build per-line metadata: text + character offset of each line within `body`. */
function lineIndex(body) {
  const out = [];
  let offset = 0;
  for (const text of body.split('\n')) {
    out.push({ text, start: offset });
    offset += text.length + 1; // + the '\n' that split removed
  }
  return out;
}

// An info string after a backtick fence can't contain backticks: such a line is
// an inline code span, not an opening fence.
const FENCE_OPEN_RE = /^( *)(`{3,}(?!.*`)|~{3,})\s*(\S[^\r]*)?$/;
const FENCE_CLOSE_RE = /^( *)(`{3,}|~{3,})\s*$/;
const LIST_MARKER_RE = /^( *(?:[-*+]|\d{1,9}[.)]) +)(?=\S)/;
const COMMENT_OPEN_RE = /^ {0,3}<!--/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HTML_BLOCK_TAG_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|source|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[\t />]|$)/i;
const HTML_SPECIAL_BLOCK_RE = /^ {0,3}<(?:\?|![A-Z]|!\[CDATA\[)/;

function isThematicBreak(text, containerIndent) {
  if (THEMATIC_BREAK_RE.test(text)) return true;
  return containerIndent > 0 &&
    indentOf(text) >= containerIndent &&
    THEMATIC_BREAK_RE.test(text.slice(containerIndent));
}

function isListBlockBoundary(text, marker, containerIndent, hasListContext) {
  if (isThematicBreak(text, containerIndent)) return true;
  const markerText = marker?.[1] ?? '';
  const content = text.slice(markerText.length);
  const structuralText = `${' '.repeat(markerText.length)}${content}`;
  const relativeText = !markerText && hasListContext && indentOf(text) >= containerIndent
    ? text.slice(containerIndent)
    : text;
  return FENCE_OPEN_RE.test(structuralText) ||
    FENCE_OPEN_RE.test(relativeText) ||
    COMMENT_OPEN_RE.test(relativeText) ||
    HTML_BLOCK_TAG_RE.test(markerText ? content : relativeText) ||
    HTML_SPECIAL_BLOCK_RE.test(markerText ? content : relativeText) ||
    (markerText && content.startsWith('<!--')) ||
    (hasListContext && /^ *<!--/.test(relativeText)) ||
    /^ {0,3}#{1,6}(?:[ \t]|$)/.test(structuralText) ||
    /^ {0,3}#{1,6}(?:[ \t]|$)/.test(relativeText) ||
    (markerText && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content)) ||
    /^ {0,3}>/.test(structuralText) ||
    /^ {0,3}>/.test(relativeText) ||
    (markerText && /^ {0,3}>/.test(content));
}

/** Advance list context without losing lazy paragraph continuations. */
function listContentIndent(text, state) {
  const { containers } = state;
  if (!text.trim()) {
    state.lazyParagraph = false;
    return containers.at(-1) ?? 0;
  }
  const indent = indentOf(text);
  const containerIndent = containers.at(-1) ?? 0;
  const candidate = text.match(LIST_MARKER_RE);
  const marker = isThematicBreak(text, containerIndent) ? null : candidate;
  if (marker) {
    while (containers.length && containers.at(-1) > indent) containers.pop();
    containers.push(marker[1].length);
  } else {
    const blockBoundary = isListBlockBoundary(
      text,
      marker,
      containerIndent,
      containers.length > 0,
    );
    if (
      containers.length &&
      indent < containers.at(-1) &&
      (!state.lazyParagraph || blockBoundary)
    ) {
      while (containers.length && indent < containers.at(-1)) containers.pop();
    }
    state.lazyParagraph = containers.length > 0 && !blockBoundary;
    return containers.at(-1) ?? 0;
  }
  const blockBoundary = isListBlockBoundary(
    text,
    marker,
    containerIndent,
    containers.length > 0,
  );
  state.lazyParagraph = containers.length > 0 && !blockBoundary;
  return containers.at(-1) ?? 0;
}

function matchCommentOpen(lines, at, container) {
  const { text } = lines[at];
  const marker = text.match(LIST_MARKER_RE)?.[1];
  if (marker) {
    if (text.slice(marker.length).startsWith('<!--')) return marker.length;
  } else if (COMMENT_OPEN_RE.test(text)) {
    return container;
  }

  if (container > 0 && /^ {0,3}<!--/.test(text.slice(container))) return container;
  return null;
}

/**
 * Match an opening fence at `lines[at]`: at the top level, inside a list item,
 * or on the same line as a list marker.
 */
function matchFenceOpen(lines, at, listIndent) {
  const { text } = lines[at];
  const marker = text.match(LIST_MARKER_RE)?.[1] ?? '';
  const open = (' '.repeat(marker.length) + text.slice(marker.length)).match(FENCE_OPEN_RE);
  if (!open) return null;
  let container = marker.length;
  const indent = open[1].length || container;
  if (!container && indent > 0) container = listIndent;
  if (indent - container > 3) return null; // an indented code block
  return { indent, container, marker: open[2], info: (open[3] ?? '').trim() };
}

/**
 * Find every fenced code block and block-level HTML comment in `body`. Returns
 * raw fence descriptors (all languages), each with the inner content and
 * document-relative spans, plus the comment spans. Used both to extract embedded
 * blocks and to mask regions that aren't prose before link scanning.
 *
 * @param {string} body
 * @param {number} bodyOffset  offset of `body` within the full document
 */
function scanBlocks(body, bodyOffset = 0) {
  const lines = lineIndex(body);
  const listState = { containers: [], lazyParagraph: false };
  const fences = [];
  const comments = [];
  let i = 0;
  while (i < lines.length) {
    const container = listContentIndent(lines[i].text, listState);
    const commentContainer = matchCommentOpen(lines, i, container);
    if (commentContainer !== null) {
      // The comment block runs to the end of the line that closes it, without
      // crossing out of the list item that contained its opener.
      let last = i;
      while (last < lines.length - 1 && !lines[last].text.includes('-->')) {
        const next = last + 1;
        if (
          commentContainer > 0 &&
          lines[next].text.trim() &&
          indentOf(lines[next].text) < commentContainer
        ) {
          break;
        }
        last = next;
      }
      comments.push({
        start: bodyOffset + lines[i].start,
        end: bodyOffset + lines[last].start + lines[last].text.length,
      });
      i = last + 1;
      continue;
    }
    const open = matchFenceOpen(lines, i, container);
    if (!open) {
      i++;
      continue;
    }
    // The block ends at its closing fence, at the end of the list item that
    // holds it, or at the end of the document.
    let end = i + 1;
    let closed = false;
    for (; end < lines.length; end++) {
      const { text } = lines[end];
      if (text.trim() && indentOf(text) < open.container) break;
      const cm = text.match(FENCE_CLOSE_RE);
      if (
        cm && cm[1].length - open.container <= 3 &&
        cm[2][0] === open.marker[0] && cm[2].length >= open.marker.length
      ) {
        closed = true;
        break;
      }
    }
    const lastLine = closed ? end : end - 1;
    const blockEnd = lines[lastLine].start + lines[lastLine].text.length;
    const innerStart = i + 1 < end ? lines[i + 1].start : blockEnd;
    const innerEnd = closed ? lines[end].start - 1 : blockEnd;
    const outdent = new RegExp(`^ {0,${open.indent}}`);
    const rawContent = lines.slice(i + 1, end).map((l) => l.text).join('\n');
    const renderedContent = lines.slice(i + 1, end).map((l) => l.text.replace(outdent, '')).join('\n');
    fences.push({
      lang: open.info.split(/\s+/)[0].toLowerCase(),
      info: open.info,
      // Preserve the raw slice; rendering removes the opening fence indentation.
      content: rawContent,
      source: renderedContent,
      span: { start: bodyOffset + lines[i].start, end: bodyOffset + blockEnd },
      contentSpan: { start: bodyOffset + innerStart, end: bodyOffset + Math.max(innerStart, innerEnd) },
      lines: { start: i + 1, end: lastLine + 1 },
    });
    i = lastLine + 1;
  }
  return { fences, comments };
}

/**
 * Extract the embedded `dot` / `mermaid` / `ics` / `canvas` blocks from a body.
 *
 * @param {string} body
 * @param {{ bodyOffset?: number, lineOffset?: number, source?: string }} [opts]
 * Each block carries the shared render contract (`kind`, `source`, `hash`,
 * `range`; see `RichMarkdownBlock` in `@anokye-labs/kbexplorer-view-kit`) next to
 * this package's own field names.
 *
 * @returns {Array<object>} block descriptors with `contentHash`, spans + `sourceRef`.
 */
export function extractEmbeddedBlocks(body, opts = {}) {
  const bodyOffset = opts.bodyOffset ?? 0;
  const lineOffset = opts.lineOffset ?? 0;
  const source = opts.source;
  const blocks = [];
  let index = 0;
  for (const fence of scanBlocks(String(body ?? '').replace(/\r\n/g, '\n'), bodyOffset).fences) {
    if (!BLOCK_LANG_SET.has(fence.lang)) continue;
    const contentHash = contentHashOf(fence.content);
    const renderedHash = contentHashOf(fence.source);
    blocks.push({
      index: index++,
      kind: fence.lang,
      source: fence.source,
      hash: renderedHash,
      range: fence.span,
      lang: fence.lang,
      info: fence.info,
      content: fence.content,
      contentHash,
      span: fence.span,
      contentSpan: fence.contentSpan,
      lines: { start: lineOffset + fence.lines.start, end: lineOffset + fence.lines.end },
      // Interim provenance (see makeSourceRef / core#23).
      sourceRef: makeSourceRef({ source, span: fence.span, contentHash }),
    });
  }
  return blocks;
}

// ──────────────────────────────────────────────────────────────────────────
// Typed link edges
// ──────────────────────────────────────────────────────────────────────────

/**
 * Blank out ordered, non-overlapping spans, keeping newlines so that offsets,
 * lines and paragraphs stay put.
 */
function blankOut(s, spans) {
  let out = '';
  let at = 0;
  for (const { start, end } of spans) {
    out += s.slice(at, start) + s.slice(start, end).replace(/[^\n]/g, ' ');
    at = end;
  }
  return out + s.slice(at);
}

/** Mask fenced code and HTML comment blocks with same-length blanks. */
function maskBlocks(body) {
  const { fences, comments } = scanBlocks(body);
  const spans = [...fences.map((f) => f.span), ...comments];
  return blankOut(body, spans.sort((a, b) => a.start - b.start));
}

const BLANK_LINE_RE = /\n[ \t]*\n/g;
const BACKTICKS_RE = /`+/y;

/**
 * Mask inline code spans and inline HTML comments, preserving length. Per
 * CommonMark, an opening run of N backticks is closed by the next run of EXACTLY
 * N backticks in the same paragraph; an unmatched run is literal text and left
 * intact.
 */
function maskInline(s, paragraphBreaks) {
  const spans = [];
  let paragraphEnd = 0;
  let commentEnd = 0;
  let brackets = 0;
  let k = 0;
  while (k < s.length) {
    if (s[k] === '\\') {
      k += 2; // an escaped backtick or bracket opens nothing
      continue;
    }
    if (paragraphBreaks.has(k)) brackets = 0;
    if (s[k] === '[') {
      brackets++;
    } else if (s[k] === ']' && brackets > 0) {
      brackets--;
      // Destinations and titles are literal: their backticks aren't code.
      const target = matchAt(INLINE_TARGET_RE, s, k + 1);
      if (target) {
        k = INLINE_TARGET_RE.lastIndex;
        continue;
      }
    }
    if (s[k] !== '`' && !s.startsWith('<!--', k)) {
      k++;
      continue;
    }
    if (k >= paragraphEnd) {
      BLANK_LINE_RE.lastIndex = k;
      paragraphEnd = BLANK_LINE_RE.exec(s)?.index ?? s.length;
    }
    const opener = matchAt(BACKTICKS_RE, s, k)?.[0] ?? '<!--';
    let closed = -1;
    if (opener === '<!--') {
      if (commentEnd < k) commentEnd = (s.indexOf('-->', k) + 1 || s.length + 1) - 1;
      if (commentEnd < paragraphEnd) closed = commentEnd + 3;
    } else {
      const paragraph = s.slice(k + opener.length, paragraphEnd);
      for (const run of paragraph.matchAll(/`+/g)) {
        if (run[0].length !== opener.length) continue;
        closed = k + opener.length + run.index + run[0].length;
        break;
      }
    }
    if (closed === -1) {
      k += opener.length;
      continue;
    }
    spans.push({ start: k, end: closed });
    k = closed;
  }
  return blankOut(s, spans);
}

/** Parse a `{rel=foo key="bar baz" flag}` attribute string into an object. */
function parseAttrs(attrText) {
  const attrs = {};
  if (!attrText) return attrs;
  const inner = attrText.replace(/^\{/, '').replace(/\}$/, '');
  const re = /(\w[\w-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s}]+)|(\w[\w-]*)/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    if (m[1]) attrs[m[1]] = unquote(m[2]);
    else if (m[3]) attrs[m[3]] = true;
  }
  return attrs;
}

// The parts of a link after its text. A bare destination may contain escaped or
// one level of balanced parentheses; anything else needs `<...>`.
const DEST = String.raw`(<[^<>\n]+>|(?:[^\s()\\<]|\\.|\((?:[^\s()\\]|\\.)*\))(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*)`;
const TITLE = String.raw`(?:"[^"]*"|'[^']*'|\([^()]*\))`;
const INLINE_TARGET_RE = new RegExp(String.raw`\(\s*${DEST}(?:\s+${TITLE})?\s*\)`, 'y');
const REFERENCE_LABEL_RE = /\[([^[\]]*)\]/y;
const DEFINITION_RE = new RegExp(String.raw`^ {0,3}\[(?!\^)([^[\]\n]+)\]:[ \t]*${DEST}(?:[ \t]+${TITLE})?[ \t]*$`);
const ATTRS_RE = /\{[^}]*\}/y;

/** Run a sticky pattern at one position. */
function matchAt(re, s, at) {
  re.lastIndex = at;
  return re.exec(s);
}

/** Reference labels match regardless of case and runs of whitespace. */
const labelKey = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** Unwrap `<...>` and backslash escapes of a link destination. */
function cleanTarget(dest) {
  const bare = dest.startsWith('<') ? dest.slice(1, -1) : dest;
  return bare.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/** An exclamation mark is escaped only after an odd run of backslashes. */
function imageOpener(s, at) {
  if (s[at - 1] !== '!') return false;
  let backslashes = 0;
  for (let k = at - 2; k >= 0 && s[k] === '\\'; k--) backslashes++;
  return backslashes % 2 === 0;
}

/**
 * Find inline (`[text](dest)`) and reference (`[text][ref]`, `[ref][]`, `[ref]`)
 * links. Brackets are paired, so link text may hold images and brackets of its
 * own; images aren't links.
 *
 * @param {string} text  the original text, used for what authors wrote
 * @returns {Array<{ start: number, end: number, text: string, href: string, attrs?: string }>}
 */
function scanLinks(text) {
  const blockMasked = maskBlocks(text);
  const paragraphBreaks = new Set([...blockMasked.matchAll(/\n[ \t]*\n/g)].map((m) => m.index));
  const definitions = new Map();
  const definitionSpans = [];
  let paragraph = false;
  for (const { text: line, start } of lineIndex(blockMasked)) {
    const m = line.match(DEFINITION_RE);
    if (!paragraph && m) {
      const key = labelKey(text.slice(start, start + line.length).match(/\[([^\]]*)\]/)[1]);
      if (!definitions.has(key)) definitions.set(key, m[2]);
      definitionSpans.push({ start, end: start + line.length });
      continue;
    }
    // Blank lines and completed headings/thematic breaks end a paragraph;
    // inline masking must not turn a line of code into a block boundary.
    paragraph = Boolean(line.trim()) &&
      !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) &&
      !/^ {0,3}(?:([-*_])(?:[ \t]*\1){2,}[ \t]*|=+[ \t]*)$/.test(line);
  }
  let masked = maskInline(blankOut(blockMasked, definitionSpans), paragraphBreaks);

  const targetAt = (start, close) => {
    const inline = matchAt(INLINE_TARGET_RE, blockMasked, close + 1);
    if (inline) return { dest: inline[1], end: INLINE_TARGET_RE.lastIndex };
    const own = text.slice(start + 1, close);
    const reference = matchAt(REFERENCE_LABEL_RE, masked, close + 1);
    const label = reference?.[1].trim() ? text.slice(close + 2, REFERENCE_LABEL_RE.lastIndex - 1) : own;
    const dest = definitions.get(labelKey(label));
    if (dest === undefined) return null;
    return { dest, end: reference ? REFERENCE_LABEL_RE.lastIndex : close + 1 };
  };

  // Resolve images before links: a link-looking alt-text fragment must neither
  // emit an edge nor invalidate the opener of a link surrounding the image.
  const images = [];
  let imageOpeners = [];
  for (let at = 0; at < masked.length; at++) {
    if (masked[at] === '\\') {
      at++;
    } else if (paragraphBreaks.has(at)) {
      imageOpeners = [];
    } else if (masked[at] === '[') {
      imageOpeners.push({ start: at, image: imageOpener(masked, at) });
    } else if (masked[at] === ']' && imageOpeners.length > 0) {
      const { start, image } = imageOpeners.pop();
      const target = targetAt(start, at);
      if (!target) continue;
      if (image) {
        while (images.length && images[images.length - 1].start >= start - 1) images.pop();
        images.push({ start: start - 1, end: target.end });
      }
      at = target.end - 1;
    }
  }
  masked = blankOut(masked, images);

  const links = [];
  let openers = [];
  let i = 0;
  while (i < masked.length) {
    const c = masked[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (paragraphBreaks.has(i)) {
      openers = []; // link text can't cross a paragraph
    } else if (c === '[') {
      openers.push({ start: i, image: imageOpener(masked, i) });
    } else if (c === ']' && openers.length > 0) {
      const { start, image } = openers.pop();
      const target = targetAt(start, i);
      if (target) {
        const close = i;
        i = target.end;
        if (image) continue;
        const attrs = matchAt(ATTRS_RE, masked, i)?.[0];
        if (attrs) i += attrs.length;
        links.push({
          start,
          end: i,
          // An image in the link text contributes its alt text.
          text: text.slice(start + 1, close).replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'),
          href: cleanTarget(target.dest),
          attrs,
        });
        openers = openers.filter((o) => o.image); // links don't nest
        continue;
      }
    }
    i++;
  }
  return links;
}

// Web and file URLs name something outside the graph.
const EXTERNAL_SCHEMES = new Set(['http', 'https', 'ftp', 'file']);

/** True for a `<scheme>://` address that may name a node. */
function isGraphAddress(href, scheme) {
  if (!isAddress(href)) return false;
  const own = href.slice(0, href.indexOf('://')).toLowerCase();
  return own === scheme?.toLowerCase() || !EXTERNAL_SCHEMES.has(own);
}

/**
 * Extract typed link facts from a Markdown body. Recognizes inline and
 * reference links and the annotated `[text](urn){rel=..}` form. Relations are mapped onto the core
 * taxonomy; `emitEdge` flags which facts become graph edges (annotated links, or
 * links whose target is a `<scheme>://` address that isn't a web or file URL)
 * versus links recorded for provenance only (e.g. external URLs / relative
 * paths). The address is passed on as written: the host, which sees every node,
 * resolves it.
 *
 * @param {string} body
 * @param {{ bodyOffset?: number, source?: string, defaultRelation?: string, scheme?: string }} [opts]
 * @returns {Array<object>}
 */
export function extractLinkEdges(body, opts = {}) {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const bodyOffset = opts.bodyOffset ?? 0;
  const source = opts.source;
  const defaultRelation = opts.defaultRelation ?? 'structural';
  const links = [];
  let index = 0;
  for (const link of scanLinks(text)) {
    const { href } = link;
    const attrs = parseAttrs(link.attrs);
    const hasRel = typeof attrs.rel === 'string' && attrs.rel.trim() !== '';
    const mapped = mapRelation(hasRel ? attrs.rel : defaultRelation);
    const span = { start: bodyOffset + link.start, end: bodyOffset + link.end };
    links.push({
      index: index++,
      text: link.text,
      href,
      attrs,
      relation: mapped.relation,
      rawRelation: mapped.raw,
      isAddress: isAddress(href),
      emitEdge: hasRel || isGraphAddress(href, opts.scheme),
      span,
      // Interim provenance (see makeSourceRef / core#23).
      sourceRef: makeSourceRef({
        source,
        span,
        contentHash: contentHashOf(text.slice(link.start, link.end)),
      }),
    });
  }
  return links;
}

// ──────────────────────────────────────────────────────────────────────────
// Orchestration → KBGraph fragment
// ──────────────────────────────────────────────────────────────────────────

/** Best-effort title: first ATX heading, else first non-blank line, else fallback. */
function deriveTitle(body, fallback) {
  // Code blocks and comments aren't headings, whatever they contain.
  const prose = maskBlocks(body);
  const heading = prose.match(/^ {0,3}#{1,6}[ \t]+(.*\S)[ \t]*$/m);
  if (heading) return heading[1].trim();
  const firstLine = prose.split('\n').find((l) => l.trim());
  if (firstLine) return firstLine.trim().slice(0, 200);
  return fallback;
}

/** Resolve the opaque identity body for a document. Frontmatter `id` wins (verbatim). */
function identityBody(frontmatter, path, title) {
  const fmId = frontmatter?.id;
  if (fmId != null && String(fmId).trim() !== '') return String(fmId).trim();
  return path ? stableSlug(pathKey(path)) : stableSlug(title);
}

/** The whole source path without its extension, spelled the same on every platform. */
function pathKey(path) {
  const parts = path.normalize('NFC').split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
  const key = parts.join('/');
  return key.slice(0, key.length - extname(key).length);
}

const MAX_SLUG_LENGTH = 80;

/**
 * Slug that stays distinct when a slug alone would drop part of the name: letters
 * outside a-z, `..` segments and very long names add a short hash.
 */
function stableSlug(name) {
  const ascii = name.replace(/[^\x20-\x7E]+/g, ' ');
  const readable = /[a-z0-9]/i.test(ascii);
  if (readable && ascii === name && name.length <= MAX_SLUG_LENGTH && !/(^|\/)\.\.(\/|$)/.test(name)) {
    return slugify(name);
  }
  const hash = sha256Hex(name).slice(0, 8);
  return readable ? `${slugify(ascii.slice(0, 60))}-${hash}` : `document-${hash}`;
}

/**
 * Read an authored `access` value, failing closed: `undefined` only when nothing
 * was written, and `unknown` (withheld by default) when any part that sets the
 * policy can't be read. Core 0.6.0 drops the unreadable parts and keeps the rest.
 */
function accessLabel(value) {
  const unreadable = [value?.classification, value?.visibility].some(
    (field) => field != null && typeof field !== 'string',
  );
  if (!unreadable && isBlank(value)) return undefined;
  const label = coerceAccessLabel(value) ?? { classification: 'unknown' };
  return unreadable ? { ...label, classification: 'unknown' } : label;
}

/** Nothing was written: absent, blank, or a list or map with only blank values. */
function isBlank(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  return typeof value === 'object' && Object.values(value).every(isBlank);
}

/** Pull a declared entity type from frontmatter without ever deriving it from a path. */
function declaredEntityType(frontmatter) {
  const t = frontmatter?.entityType ?? frontmatter?.['@type'];
  return typeof t === 'string' && t.trim() !== '' ? t.trim() : undefined;
}

/** Normalize frontmatter `connections` (if authored) into Connection objects. */
function frontmatterConnections(frontmatter) {
  const raw = frontmatter?.connections;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.to == null) continue;
    const mapped = mapRelation(entry.relation ?? entry.type ?? 'structural');
    out.push({
      to: String(entry.to),
      type: entry.type ? String(entry.type) : 'references',
      description: entry.description != null ? String(entry.description) : '',
      relation: mapped.relation,
      source: 'frontmatter',
      weight: Number.isFinite(entry.weight) ? entry.weight : 1,
    });
  }
  return out;
}

/**
 * Ingest a single Markdown document into a one-node graph fragment.
 *
 * @param {object} input
 * @param {string}  input.content                The raw Markdown document text.
 * @param {string}  [input.path]                 Repo-relative source path (provenance + id fallback).
 * @param {{ scheme?: string, authority?: string }} [input.identity]  Address config.
 * @param {string}  [input.cluster]    Cluster id; else frontmatter `cluster`, else `default`.
 * @param {string}  [input.providerId]           Provider id recorded on the node.
 * @param {string}  [input.entityType]           Override entity type (else read from frontmatter).
 * @returns {{ nodes: object[], edges: object[] }}
 */
export function ingestRichMarkdown(input = {}) {
  const content = String(input.content ?? '').replace(/\r\n/g, '\n');
  const path = input.path != null ? String(input.path) : undefined;
  const identityOpts = input.identity ?? {};
  const providerId = input.providerId;

  const { frontmatter, body, bodyOffset } = parseRichFrontmatter(content);
  const cluster = input.cluster ?? (String(frontmatter.cluster ?? '').trim() || 'default');
  const title =
    frontmatter.title != null && String(frontmatter.title).trim() !== ''
      ? String(frontmatter.title)
      : deriveTitle(body, path ? basename(path, extname(path)) : 'Untitled');

  // Two DISTINCT identifiers (kbexplorer-template#445 / provider #4):
  //  - `id`      — the stable, provider-local slug (the identity-address body,
  //                derived deterministically from frontmatter id / path / title);
  //  - `identity`— the canonical cross-provider address minted by core's
  //                buildAddress from that same body.
  // They answer different questions (local graph key vs merge key) and were
  // collapsed (`id === identity`) in v0.1.0, which defeated identity's purpose
  // downstream. Edges reference the node by its local `id`, which also matches
  // how in-document links address other docs (plain slugs).
  const idBody = identityBody(frontmatter, path, title);
  const id = idBody;
  const identity = buildAddress(idBody, {
    scheme: identityOpts.scheme,
    authority: identityOpts.authority,
  });

  const source = path ?? title;
  // Document-relative line offset so block `lines` align with `span` (which is
  // document-relative). `bodyOffset` chars precede the body; count their lines.
  const lineOffset = content.slice(0, bodyOffset).split('\n').length - 1;
  const blocks = extractEmbeddedBlocks(body, { bodyOffset, lineOffset, source });
  const links = extractLinkEdges(body, { bodyOffset, source, scheme: identityOpts.scheme });
  const fmConnections = frontmatterConnections(frontmatter);

  const entityType = input.entityType ?? declaredEntityType(frontmatter);

  // Per-document provenance (interim — see makeSourceRef / core#23).
  const docSourceRef = makeSourceRef({
    source,
    span: { start: 0, end: content.length },
    contentHash: contentHashOf(content),
  });

  // Inline (link-derived) connections — provenance for each link-fact lives on
  // the `links` entries below, keeping KBEdge contract-pure (it has no `data`).
  const linkConnections = links
    .filter((l) => l.emitEdge)
    .map((l) => ({
      to: l.href,
      type: 'references',
      description: l.text || '',
      relation: l.relation,
      source: 'inline',
      weight: 1,
    }));

  const node = {
    id,
    title,
    cluster: String(cluster),
    content: '',
    rawContent: body,
    connections: [...linkConnections, ...fmConnections],
    identity,
    source: path ? { type: 'authored', file: path } : { type: 'readme' },
    // The contract's exact rich-Markdown affordance: a writable markdown source.
    sourceFile: path ? { path, raw: content, format: 'markdown' } : undefined,
    display: typeof frontmatter.display === 'string' ? frontmatter.display : 'prose',
    data: {
      // Full frontmatter — ARBITRARY keys preserved, not just a known subset.
      ...frontmatter,
      richMarkdown: {
        source: docSourceRef,
        frontmatter,
        blocks,
        links,
      },
    },
  };
  // Hosts withhold restricted documents by this field, not by `data.access`.
  const access = accessLabel(frontmatter.access);
  if (access) node.access = access;
  if (frontmatter.emoji != null) node.emoji = String(frontmatter.emoji);
  if (frontmatter.parent != null) node.parent = String(frontmatter.parent);
  if (providerId) node.provider = providerId;
  if (entityType) {
    node.entityType = entityType;
    node.jsonld = {
      '@context': 'https://schema.org',
      '@id': identity,
      '@type': entityType,
    };
  }

  // Typed edges. Identical (to, relation) facts are de-duplicated for a clean,
  // deterministic fragment; the first occurrence's description wins.
  const edges = [];
  const seen = new Set();
  const pushEdge = (to, relation, description, edgeSource) => {
    const key = `${to}\u0000${relation}\u0000${edgeSource}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({
      // Edges reference the node by its local graph id (hosts match edge
      // endpoints against node ids, not identities).
      from: id,
      to: String(to),
      type: 'references',
      description: description || '',
      source: edgeSource,
      weight: 1,
      relation,
    });
  };
  for (const l of links) {
    if (l.emitEdge) pushEdge(l.href, l.relation, l.text, 'inline');
  }
  for (const c of fmConnections) {
    pushEdge(c.to, c.relation, c.description, 'frontmatter');
  }

  return { nodes: [node], edges };
}
