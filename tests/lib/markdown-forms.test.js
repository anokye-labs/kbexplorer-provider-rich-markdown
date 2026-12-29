import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  contentHashOf,
  extractEmbeddedBlocks,
  extractLinkEdges,
  ingestRichMarkdown,
} from '../../src/lib/rich-markdown.js';

const hrefs = (body) => extractLinkEdges(body).map((l) => l.href);
const kinds = (body) => extractEmbeddedBlocks(body).map((b) => b.kind);
const ingest = (content, input) => ingestRichMarkdown({ content, ...input }).nodes[0];
const MERMAID = '```mermaid\ngraph TD\n```';

describe('Markdown forms: links (#36)', () => {
  for (const [name, body, expected] of [
    ['after a line that starts with a triple-backtick span', '```js``` is inline\n\n[a](kg://c)', ['kg://c']],
    ['between stray backticks in two paragraphs', 'one ` here\n\n[a](kg://c)\n\nand ` there', ['kg://c']],
    ['after an escaped backtick', 'a \\` b [a](kg://c) `x`', ['kg://c']],
    ['in a block comment', '<!-- [a](kg://c) -->\n\n[b](kg://d)', ['kg://d']],
    ['in a comment over several lines', '<!--\n\n[a](kg://c)\n\n-->\n[b](kg://d)', ['kg://d']],
    ['in a comment that never closes', 'x\n\n<!-- [a](kg://c)\n\n[b](kg://d)', []],
    ['in an inline comment', 'x <!-- [a](kg://c) --> [b](kg://d)', ['kg://d']],
    ['next to a comment opener in prose', 'x <!-- [b](kg://d)', ['kg://d']],
    ['as an image', '![logo](kg://img)', []],
    ['after an escaped exclamation mark', '\\![logo](kg://img)', ['kg://img']],
    ['around an image', '[![badge](https://x/y.svg)](kg://c)', ['kg://c']],
    ['with brackets in the text', '[see [x]](kg://c)', ['kg://c']],
    ['inside link text', '[a [b](kg://in) c](kg://out)', ['kg://in']],
    ['with escaped brackets', '\\[a](kg://c)', []],
    ['with text across paragraphs', '[a\n\nb](kg://c)', []],
    ['as a full reference', '[a][r]\n\n[r]: kg://c', ['kg://c']],
    ['as a collapsed reference', '[My  Ref][]\n\n[my ref]: <kg://c d> "title"', ['kg://c d']],
    ['as a shortcut reference', '[r]\n\n[r]: kg://c\n[r]: kg://second', ['kg://c']],
    ['with a reference nobody defined', '[a][r] and [ ] todo', []],
    ['as a footnote', 'x[^1]\n\n[^1]: kg://c', []],
    ['with balanced parentheses', '[a](kg://x(v2)) [b](kg://y\\(z)', ['kg://x(v2)', 'kg://y(z']],
    ['with a title', '[a](kg://c "t") [b](kg://d (t))', ['kg://c', 'kg://d']],
  ]) {
    it(name, () => assert.deepEqual(hrefs(body), expected));
  }

  it('reads attributes after a reference link, and keeps code and alt text in the text', () => {
    const [ref, code, badge] = extractLinkEdges(
      '[a][r]{rel=leads} [the `x` tool](kg://t) [![Build](b.svg)](kg://ci)\n\n[r]: kg://c',
    );
    assert.deepEqual([ref.relation, ref.emitEdge], ['leads', true]);
    assert.equal(code.text, 'the `x` tool');
    assert.equal(badge.text, 'Build');
  });

  it('reports spans that cover the link as written', () => {
    const body = '<!-- x -->\n\n`c` [see [x]](kg://c){rel=leads} end';
    const [link] = extractLinkEdges(body);
    assert.equal(body.slice(link.span.start, link.span.end), '[see [x]](kg://c){rel=leads}');
  });

  it('scans large documents quickly', () => {
    const start = performance.now();
    assert.equal(hrefs('[a](kg://c) `code` ` [\n\n'.repeat(20_000)).length, 20_000);
    hrefs('x <!-- '.repeat(20_000));
    assert.ok(performance.now() - start < 5_000);
  });
});

describe('Markdown forms: blocks (#36)', () => {
  const indent = (text, by) => text.replace(/^/gm, ' '.repeat(by));
  for (const [name, body, expected] of [
    ['after a triple-backtick span', `\`\`\`js\`\`\` is inline\n\n${MERMAID}`, ['mermaid']],
    ['in a list item', `- step\n\n${indent(MERMAID, 2)}\n- next`, ['mermaid']],
    ['in an ordered list item, indented four spaces', `1. step\n\n${indent(MERMAID, 4)}`, ['mermaid']],
    ['in a nested list item', `- a\n  - b\n\n    text\n${indent(MERMAID, 4)}`, ['mermaid']],
    ['beside a list marker', '- ```mermaid\n  graph TD\n  ```\n\n```dot\ndigraph {}\n```', ['mermaid', 'dot']],
    ['as indented code', `text\n\n${indent(MERMAID, 4)}`, []],
    ['in a comment', `<!--\n${MERMAID}\n-->`, []],
    ['without a closing fence', '```mermaid\ngraph TD', ['mermaid']],
    ['with nothing after the fence', '```mermaid', ['mermaid']],
    ['with a tilde fence', '~~~mermaid `x`\ngraph TD\n~~~', ['mermaid']],
  ]) {
    it(name, () => assert.deepEqual(kinds(body), expected));
  }

  it('drops the indentation of a list item from the content', () => {
    const [block] = extractEmbeddedBlocks('- cal\n\n  ```ics\n  BEGIN:VEVENT\n    folded\n  ```');
    assert.equal(block.source, 'BEGIN:VEVENT\n  folded');
    assert.equal(block.content, '  BEGIN:VEVENT\n    folded');
  });

  it('ends an unclosed fence with its list item', () => {
    const body = '- a\n  ```mermaid\n  graph TD\n\n[b](kg://d)';
    assert.deepEqual(hrefs(body), ['kg://d']);
    assert.equal(extractEmbeddedBlocks(body)[0].lines.end, 4);
  });
});

describe('Markdown forms: title (#36)', () => {
  for (const [name, body, title] of [
    ['skips a comment in a code block', '```sh\n# install it\n```\n\n# Real `title`', 'Real `title`'],
    ['skips a heading in an HTML comment', '<!--\n# Old\n-->\n# New', 'New'],
    ['falls back to the first line of prose', '```sh\nls\n```\nHello there', 'Hello there'],
    ['falls back to the file name', MERMAID, 'design'],
  ]) {
    it(name, () => assert.equal(ingest(body, { path: 'docs/design.md' }).title, title));
  }
});

describe('access label (#32)', () => {
  for (const [yaml, expected] of [
    ['access: confidential', { classification: 'confidential' }],
    ['access: { classification: restricted }', { classification: 'restricted' }],
    ['access:\n  classification: confidential', { classification: 'confidential' }],
    ['access: top-secret', { classification: 'top-secret' }],
    ['access: [restricted]', { classification: 'unknown' }],
    ['access: true', { classification: 'unknown' }],
    ['access: { classification: [restricted], visibility: public }', { classification: 'unknown', visibility: 'public' }],
    ['access:\n  classification: [restricted]\n  visibility: public', { classification: 'unknown', visibility: 'public' }],
    ['access:', undefined],
    ['access: ""', undefined],
    ['access: { classification: "" }', undefined],
    ['title: x', undefined],
  ]) {
    it(JSON.stringify(yaml), () => {
      const node = ingest(`---\n${yaml}\n---\nbody`);
      assert.deepEqual(node.access, expected);
      assert.equal('access' in node, expected !== undefined);
    });
  }
});

describe('render contract (#34)', () => {
  it('describes blocks the way renderers read them', () => {
    const content = `---\nid: d\nowner: me\n---\n${MERMAID}`;
    const { blocks, frontmatter } = ingest(content).data.richMarkdown;
    const { kind, source, hash, range } = blocks[0];
    assert.deepEqual([kind, source, hash], ['mermaid', 'graph TD', contentHashOf('graph TD')]);
    assert.equal(content.slice(range.start, range.end), MERMAID);
    assert.deepEqual(frontmatter, { id: 'd', owner: 'me' });
  });

  it('uses the configured cluster, then the frontmatter cluster, then default', () => {
    const content = '---\ncluster: own\n---\n';
    assert.equal(ingest(content, { cluster: 'set' }).cluster, 'set');
    assert.equal(ingest(content).cluster, 'own');
    assert.equal(ingest('---\ncluster: ""\n---\n').cluster, 'default');
    assert.equal(ingest('x').cluster, 'default');
  });
});

describe('edges from links (#35)', () => {
  it('leaves web and file URLs out unless the author gives a relation', () => {
    const content =
      '[a](kg://t) [b](org-kb://t) [c](https://x.dev) [d](HTTP://x.dev) [e](ftp://x) [f](file:///x) [g](https://y.dev){rel=supports}';
    const { nodes, edges } = ingestRichMarkdown({ content });
    assert.deepEqual(edges.map((e) => e.to), ['kg://t', 'org-kb://t', 'https://y.dev']);
    assert.equal(nodes[0].connections.length, 3);
    assert.equal(nodes[0].data.richMarkdown.links.length, 7);
  });

  it('keeps them when the knowledge base itself uses that scheme', () => {
    const { edges } = ingestRichMarkdown({ content: '[a](https://kb/t)', identity: { scheme: 'https' } });
    assert.equal(edges.length, 1);
  });
});

describe('fallback ids (#37)', () => {
  const idOf = (path) => ingest('x', { path }).id;

  it('builds a readable id from the whole path', () => {
    assert.equal(idOf('a/README.md'), 'a-readme');
    assert.equal(idOf('README.md'), 'readme');
    for (const same of ['./a/b.md', 'a\\b.md', 'a//b.md']) assert.equal(idOf(same), 'a-b');
  });

  it('keeps names apart that a slug alone would merge', () => {
    const long = 'x'.repeat(90);
    const paths = [
      'a/README.md', 'b/README.md', '日本.md', '中国.md', 'docs/日本.md', 'docs/中国.md',
      'café.md', 'caf.md', '../a.md', 'a.md', `${long}1.md`, `${long}2.md`,
    ];
    assert.equal(new Set(paths.map(idOf)).size, paths.length);
    assert.match(idOf('日本.md'), /^document-[0-9a-f]{8}$/);
    assert.match(idOf('docs/日本.md'), /^docs-[0-9a-f]{8}$/);
  });

  it('gives composed and decomposed accents one id', () => {
    assert.equal(idOf('caf\u00e9.md'), idOf('cafe\u0301.md'));
  });

  it('leaves an explicit id alone, and uses the title when there is no path', () => {
    assert.equal(ingest('---\nid: 日本\n---\n', { path: 'a.md' }).id, '日本');
    assert.equal(ingest('# My Title').id, 'my-title');
  });
});
