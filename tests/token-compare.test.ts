import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenEquals } from '../backend/token-compare.js';

test('tokenEquals accepts the matching token', () => {
  assert.equal(tokenEquals('abcd', 'abcd'), true);
});

test('tokenEquals rejects mismatched tokens and non-string inputs without throwing', () => {
  const cases = [
    ['one character differs', 'abce'],
    ['first character removed', 'bcd'],
    ['last character removed', 'abc'],
    ['one character added', 'abcde'],
    ['empty string', ''],
    ['undefined', undefined],
    ['array header', ['abcd']],
    ['number', 1234],
    ['same character count with a different byte length', 'abcé'],
  ] as const;

  for (const [label, supplied] of cases) {
    assert.doesNotThrow(() => assert.equal(tokenEquals(supplied, 'abcd'), false, label), label);
  }
});
