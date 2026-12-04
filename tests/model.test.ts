import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../shared/model.js';
import { WorldStore } from '../backend/store.js';

test('secret-bearing fields are redacted before reaching browser', () => {
  const text = redact('api_key=supersecret password:abc Authorization: Bearer tokenvalue sk-proj-123456789012345678901234');
  for (const secret of ['supersecret','abc','tokenvalue','sk-proj-123456']) assert.ok(!text.includes(secret));
});
test('world change events keep the snapshot limited to connectivity', () => {
  const store = new WorldStore();
  let observed: unknown;
  store.changes.once('change', () => { observed = store.snapshot(); });
  store.changed();
  assert.deepEqual(observed, { connection: 'connected' });
});
