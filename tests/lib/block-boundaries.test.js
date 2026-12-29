import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  contentHashOf,
  extractEmbeddedBlocks,
  extractLinkEdges,
} from '../../src/lib/rich-markdown.js';

describe('block boundary regressions', () => {
  it('keeps raw content slice invariant while exposing outdented render content', () => {
    const body = '- cal\n\n  ```ics\n  BEGIN:VEVENT\n    folded\n  ```';
    const [block] = extractEmbeddedBlocks(body);

    assert.equal(block.source, 'BEGIN:VEVENT\n  folded');
    assert.equal(block.hash, contentHashOf(block.source));
    assert.equal(block.content, '  BEGIN:VEVENT\n    folded');
    assert.equal(block.contentHash, contentHashOf(block.content));
    assert.equal(body.slice(block.contentSpan.start, block.contentSpan.end), block.content);
  });

  it('does not let a list-contained comment consume outdented prose', () => {
    const body = '- item\n  <!--\n  [hidden](kg://hidden)\n  -->\n[outdented](kg://visible)';
    const links = extractLinkEdges(body).map((link) => link.href);

    assert.deepEqual(links, ['kg://visible']);
  });

  it('hides ordered four-space-indented comments and Mermaid blocks', () => {
    const body = '1. item\n\n    <!--\n    [hidden](kg://hidden)\n    ```mermaid\n    graph TD\n    ```\n    -->';
    assert.deepEqual(extractLinkEdges(body).map((link) => link.href), []);
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('stops an unterminated list comment at outdented prose and fences', () => {
    const body = '- item\n  <!--\n  [hidden](kg://hidden)\n[outdented](kg://visible)\n\n```mermaid\ngraph TD\n```';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
    assert.deepEqual(extractEmbeddedBlocks(body).map((block) => block.kind), ['mermaid']);
  });

  it('treats a same-line list-marker comment as block-comment scope', () => {
    const body = '- <!-- [hidden](kg://hidden) -->\n[outdented](kg://visible)';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
  });

  it('reports raw content for a top-level indented fence', () => {
    const body = 'text\n\n   ```mermaid\n   graph TD\n    folded\n   ```';
    const [block] = extractEmbeddedBlocks(body);

    assert.equal(block.content, '   graph TD\n    folded');
    assert.equal(body.slice(block.contentSpan.start, block.contentSpan.end), block.content);
    assert.equal(block.source, 'graph TD\n folded');
  });

  it('keeps a comment opener and closing fence inside nested list boundaries', () => {
    const body = '- outer\n  - inner\n\n    <!--\n    [hidden](kg://hidden)\n    -->\n\n  [visible](kg://visible)';
    const links = extractLinkEdges(body).map((link) => link.href);

    assert.deepEqual(links, ['kg://visible']);
  });

  it('does not retain an earlier sibling list item after an outdent', () => {
    const body = '- first\n-     second\n    ```dot\n    digraph {}\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('does not treat a wider sibling marker as a nested list item', () => {
    const body = '- a\n10. b\n  ```mermaid\ngraph TD\n  ```';
    const [block] = extractEmbeddedBlocks(body);
    assert.equal(block.source, 'graph TD');
    assert.equal(block.lines.end, 5);
  });

  it('does not learn list containers from fenced code', () => {
    const body = '```text\n- code\n  ```\n  <!--\n[hidden](kg://hidden)';
    assert.deepEqual(extractLinkEdges(body), []);
  });

  it('does not learn list containers from comment content', () => {
    const body = '<!--\n- hidden list\n  -->\n  <!--\n[hidden](kg://hidden)';
    assert.deepEqual(extractLinkEdges(body), []);
  });

  it('does not extend contentSpan outside a fence at an immediate outdent', () => {
    const body = '- item\n  ```mermaid\noutdented';
    const [block] = extractEmbeddedBlocks(body);

    assert.equal(block.content, '');
    assert.equal(block.contentSpan.start, block.contentSpan.end);
    assert.ok(block.span.start <= block.contentSpan.start);
    assert.ok(block.contentSpan.end <= block.span.end);
  });

  it('keeps immediate-outdent span containment with a body offset', () => {
    const body = '- item\n  ```mermaid\noutdented';
    const [block] = extractEmbeddedBlocks(body, { bodyOffset: 100 });

    assert.equal(body.slice(block.contentSpan.start - 100, block.contentSpan.end - 100), block.content);
    assert.ok(block.span.start <= block.contentSpan.start);
    assert.ok(block.contentSpan.start <= block.contentSpan.end);
    assert.ok(block.contentSpan.end <= block.span.end);
  });

  it('does not rescan the full prefix for a large run of list fences', () => {
    const body = '- item\n' + Array.from(
      { length: 20_000 },
      () => '  ```dot\n  digraph {a->b}\n  ```',
    ).join('\n');

    const start = performance.now();
    const blocks = extractEmbeddedBlocks(body);
    assert.equal(blocks.length, 20_000);
    assert.ok(performance.now() - start < 5_000);
  });
});
