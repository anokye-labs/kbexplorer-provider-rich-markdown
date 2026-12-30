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

  it('keeps unordered list context across a lazy paragraph continuation', () => {
    const body = '- item\nlazy continuation\n  <!--\n  [hidden](kg://hidden)\n[outdented](kg://visible)';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
  });

  it('keeps ordered list context across a lazy paragraph continuation', () => {
    const body = '1. item\nlazy continuation\n    <!--\n    [hidden](kg://hidden)\n[outdented](kg://visible)';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
  });

  it('retains nested list context across lazy continuation until a genuine outdent', () => {
    const body = '- outer\n  - inner\n  lazy continuation\n    <!--\n    [hidden](kg://hidden)\n  [outer prose](kg://visible)';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
  });

  it('does not treat a thematic break as a list marker', () => {
    const body = '- item\n- - -\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('does not recognize a four-space Mermaid fence after a thematic break as list content', () => {
    const body = '- - -\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('does not turn a nested thematic break into a list container', () => {
    const body = '1. item\n    - - -\n        ```mermaid\n        graph TD\n        ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('recognizes an ordered-list fence after a lazy paragraph continuation', () => {
    const body = '1. item\nlazy continuation\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body).map((block) => block.kind), ['mermaid']);
  });

  it('recognizes an ordered-list fence after a lazy continuation and a blank line', () => {
    const body = '1. step\ncontinuation\n\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body).map((block) => block.kind), ['mermaid']);
  });

  it('does not treat prose after a list heading as lazy continuation', () => {
    const body = '1. # Title\ncontinuation\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  for (const block of ['# Title', '> quote']) {
    it(`ends lazy context after an ordered list item starting with ${block}`, () => {
      const body = `10. ${block}\ncontinuation\n    \`\`\`mermaid\n    graph TD\n    \`\`\``;
      assert.deepEqual(extractEmbeddedBlocks(body), []);
    });
  }

  it('ends lazy list context at an outdented block-level HTML tag', () => {
    const body = '- item\nlazy\n<div>\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  for (const html of ['</div>', '<!DOCTYPE html>', '<?xml version="1.0"?>', '<![CDATA[']) {
    it(`ends lazy list context at ${html}`, () => {
      const body = `- item\nlazy\n${html}\n    \`\`\`mermaid\n    graph TD\n    \`\`\``;
      assert.deepEqual(extractEmbeddedBlocks(body), []);
    });
  }

  it('keeps an outdented HTML block boundary through the following blank line', () => {
    const body = '- item\nlazy\n<div>\n\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('does not treat an inline HTML tag as a block boundary', () => {
    const body = '- item\nlazy\n<span>\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body).map((block) => block.kind), ['mermaid']);
  });

  for (const [name, blockLine] of [
    ['heading', '    # heading'],
    ['quote', '    > quoted block'],
  ]) {
    it(`ends nested lazy continuation at a ${name} block`, () => {
      const body = `- outer\n  - inner\n${blockLine}\nlazy-looking prose\n      \`\`\`mermaid\n      graph TD\n      \`\`\``;
      assert.deepEqual(extractEmbeddedBlocks(body), []);
    });
  }

  it('does not carry lazy list context across a fenced block', () => {
    const body = '- item\n  ```text\n  ```\nlazy-looking prose\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('does not carry lazy list context across a comment block', () => {
    const body = '- item\n  <!--\n  -->\nlazy-looking prose\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(extractEmbeddedBlocks(body), []);
  });

  it('ends lazy list context at a blank line before distinct outdented prose', () => {
    const body = '- item\n\n[outdented](kg://visible)\n    ```mermaid\n    graph TD\n    ```';
    assert.deepEqual(
      extractLinkEdges(body).map((link) => link.href),
      ['kg://visible'],
    );
    assert.deepEqual(extractEmbeddedBlocks(body), []);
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
