import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ingestRichMarkdown } from '../../src/lib/rich-markdown.js';

describe('access policy field types', () => {
  for (const [yaml, expected] of [
    ['access: { classification: [], visibility: public }', { classification: 'unknown', visibility: 'public' }],
    ['access: { classification: {}, visibility: public }', { classification: 'unknown', visibility: 'public' }],
    ['access: { classification: restricted, visibility: [] }', { classification: 'unknown' }],
    ['access: { classification: restricted, visibility: {} }', { classification: 'unknown' }],
    ['access: { classification: [] }', { classification: 'unknown' }],
    ['access: { visibility: {} }', { classification: 'unknown' }],
    ['access:\n  classification: []\n  visibility: public', { classification: 'unknown', visibility: 'public' }],
    ['access: { classification: null, visibility: public }', { visibility: 'public' }],
    ['access: { classification: "", visibility: public }', { visibility: 'public' }],
    ['access: {}', undefined],
    ['access: []', undefined],
  ]) {
    it(yaml, () => {
      const { access } = ingestRichMarkdown({ content: `---\n${yaml}\n---\nbody` }).nodes[0];
      assert.deepEqual(access, expected);
    });
  }
});
