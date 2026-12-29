import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractLinkEdges, ingestRichMarkdown } from '../../src/lib/rich-markdown.js';

describe('link boundaries', () => {
  for (const [name, body, expected] of [
    ['nested links in image alt text', '![alt [inner](kg://hidden)](image.svg)', []],
    ['an image inside a real link', '[![alt [inner](kg://hidden)](image.svg)](kg://outer)', ['kg://outer']],
    ['nested links in reference image alt text', '![alt [inner](kg://hidden)][img]\n\n[img]: image.svg', []],
    ['a reference image inside a reference link', '[![alt [inner](kg://hidden)][img]][outer]\n\n[img]: image.svg\n[outer]: kg://outer', ['kg://outer']],
    ['consecutive images before a link', '![a](kg://a) ![b](kg://b) [c](kg://c)', ['kg://c']],
    ['an unmatched image opener', '![alt [inner](kg://visible)', ['kg://visible']],
    ['a matched inner image in an unmatched outer image', '![alt ![logo](kg://hidden) [link](kg://visible)', ['kg://visible']],
    ['even backslashes before an image', '\\\\![logo](kg://img)', []],
    ['odd backslashes before an exclamation mark', '\\\\\\![logo](kg://img)', ['kg://img']],
    ['a multiline code span in link text', '[a `one\ncode\nlast` b](kg://c)', ['kg://c']],
    ['a genuine paragraph boundary next to code', '[a `one\ncode\nlast`\n\nb](kg://c)', []],
    ['a definition cannot interrupt prose', 'Intro\n[r]: kg://hidden\n\n[r]', []],
    ['a definition cannot interrupt inline code prose', '`Intro`\n[r]: kg://hidden\n\n[r]', []],
    ['a definition after a blank line', 'Intro\n\n[r]: kg://visible\n\n[r]', ['kg://visible']],
    ['consecutive definitions at paragraph start', '[r]: kg://r\n[s]: kg://s\n\n[r] [s]', ['kg://r', 'kg://s']],
    ['a definition after a heading', '# Intro\n[r]: kg://visible\n\n[r]', ['kg://visible']],
    ['a definition after a fenced block', '```text\nIntro\n```\n[r]: kg://visible\n\n[r]', ['kg://visible']],
    ['a definition after a thematic break', '---\n[r]: kg://visible\n\n[r]', ['kg://visible']],
    ['a definition after a setext heading', 'Intro\n===\n[r]: kg://visible\n\n[r]', ['kg://visible']],
    ['literal backticks in a bare destination', '[a](kg://a`b`)', ['kg://a`b`']],
    ['literal backticks in an angle destination', '[a](<kg://a`b`>)', ['kg://a`b`']],
    ['literal backticks in a reference destination', '[a][r]\n\n[r]: kg://a`b`', ['kg://a`b`']],
    ['literal backticks in an angle reference destination', '[a][r]\n\n[r]: <kg://a`b`>', ['kg://a`b`']],
    ['a destination backtick cannot mask later links', '[a](kg://a`b) [c](kg://c) `code` [d](kg://d)', ['kg://a`b', 'kg://c', 'kg://d']],
    ['a reference destination backtick cannot mask later links', '[r]: kg://a`b\n\n[r] [c](kg://c) `code`', ['kg://a`b', 'kg://c']],
    ['code before literal backticks in a destination', '[`label`](kg://a`b`) [c](kg://c)', ['kg://a`b`', 'kg://c']],
    ['destinations inside code remain masked', '``[a](kg://a`b`)`` [c](kg://c)', ['kg://c']],
  ]) {
    it(name, () => {
      assert.deepEqual(extractLinkEdges(body).map((link) => link.href), expected);
      assert.deepEqual(ingestRichMarkdown({ content: body }).edges.map((edge) => edge.to), expected);
    });
  }

  it('keeps the original multiline link text and source span', () => {
    const body = 'Before [a `one\ncode\nlast` b](kg://c) after';
    const [link] = extractLinkEdges(body, { bodyOffset: 10 });
    assert.equal(link.text, 'a `one\ncode\nlast` b');
    assert.equal(body.slice(link.span.start - 10, link.span.end - 10), '[a `one\ncode\nlast` b](kg://c)');
  });
});
