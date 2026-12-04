import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {win32} from 'node:path';
import {test, type TestContext} from 'node:test';
import * as fc from 'fast-check';
import {insideProject, parseAutoApprove} from '../backend/auto-approve.js';
import {ApprovalBroker} from '../backend/approval.js';

const options = {seed: 0x5ec3, numRuns: 100};
const root = 'C:\\Work\\AgentWorld';
const pathPart = fc.string({
  unit: fc.constantFrom(...'abcXYZ가나다한글 .'),
  minLength: 1,
  maxLength: 18,
}).filter(part => part !== '.' && part !== '..');
const pathParts = fc.array(pathPart, {minLength: 1, maxLength: 6});

test('insideProject accepts joined Windows descendants', () => {
  fc.assert(fc.property(pathParts, parts => {
    assert.equal(insideProject(root, win32.join(root, ...parts)), true);
  }), options);
});

test('insideProject rejects paths normalized outside the Windows root', () => {
  fc.assert(fc.property(pathParts, pathPart, (parts, sibling) => {
    const ancestors = Array<string>(parts.length + 1).fill('..');
    const prefixSibling = 'AgentWorld-' + sibling;
    const outside = win32.join(root, ...parts, ...ancestors, prefixSibling);
    assert.equal(outside, win32.join(win32.dirname(root), prefixSibling));
    assert.equal(insideProject(root, outside), false);
  }), options);
});

test('insideProject rejects other Windows drives', () => {
  const otherDrive = fc.constantFrom(...'ABDEFGHIJKLMNOPQRSTUVWXYZ');
  fc.assert(fc.property(otherDrive, pathParts, (drive, parts) => {
    assert.equal(insideProject(root, win32.join(drive + ':\\', ...parts)), false);
  }), options);
});

test('insideProject rejects UNC paths', () => {
  fc.assert(fc.property(pathParts, parts => {
    assert.equal(insideProject(root, win32.join('\\\\server\\share\\', ...parts)), false);
  }), options);
});

test('insideProject accepts Windows descendants with different drive or path casing', () => {
  fc.assert(fc.property(pathParts, parts => {
    const descendant = win32.join(root, ...parts);
    assert.equal(insideProject(root, 'c' + descendant.slice(1)), true);
    assert.equal(insideProject(root, 'C' + descendant.slice(1).toLowerCase()), true);
    assert.equal(insideProject(root, descendant.toLowerCase()), true);
  }), options);
});

test('insideProject accepts descendant names starting with two dots', () => {
  fc.assert(fc.property(pathParts, pathPart, (parts, suffix) => {
    assert.equal(insideProject(root, win32.join(root, ...parts, '..' + suffix)), true);
  }), options);
});

test('parseAutoApprove rejects inputs over 4096 bytes, including valid enabled JSON', () => {
  const enabledJson = '{"enabled":true}';
  assert.equal(parseAutoApprove(Buffer.from(enabledJson.padEnd(4096))), true);
  const oversized = fc.uint8Array({minLength: 4097, maxLength: 8192});
  fc.assert(fc.property(oversized, bytes => {
    assert.equal(parseAutoApprove(Buffer.from(bytes)), false);
    assert.equal(parseAutoApprove(Buffer.from(enabledJson.padEnd(bytes.length))), false);
  }), {...options, examples: [[new Uint8Array(4097)]]});
});

test('parseAutoApprove does not throw on arbitrary bytes', () => {
  fc.assert(fc.property(fc.uint8Array({maxLength: 4096}), bytes => {
    assert.doesNotThrow(() => parseAutoApprove(Buffer.from(bytes)));
  }), options);
});

test('parseAutoApprove accepts only JSON objects with a top-level boolean true enabled', () => {
  const json = fc.oneof(
    fc.jsonValue(),
    fc.record({enabled: fc.oneof(fc.jsonValue(), fc.constant(true)), extra: fc.jsonValue()}),
  );
  fc.assert(fc.property(json, value => {
    const bytes = Buffer.from(JSON.stringify(value));
    const enabled = bytes.length <= 4096 && value !== null && typeof value === 'object' &&
      !Array.isArray(value) && 'enabled' in value && value.enabled === true;
    assert.equal(parseAutoApprove(bytes), enabled);
  }), {
    ...options,
    examples: [[true], ['true'], [{enabled: 'true'}], [{enabled: 1}],
      [[{enabled: true}]], [{settings: {enabled: true}}], [{enabled: true}]],
  });
});

const terminalId = 'owned';
const plan = {hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: {}};

function registeredBroker(t: TestContext) {
  const broker = new ApprovalBroker(() => {});
  const secret = broker.register(terminalId);
  t.after(() => broker.close());

  function sign(id: string, issuedAt?: number | string | boolean | null) {
    const proof = issuedAt === undefined ? id : id + ':' + issuedAt;
    return createHmac('sha256', secret).update(proof).digest('hex');
  }

  return {broker, sign};
}

test('ApprovalBroker.receive rejects changed, different-length and non-string MACs', t => {
  const {broker, sign} = registeredBroker(t);
  const index = fc.integer({min: 0, max: 63});
  const lengthChange = fc.integer({min: 1, max: 64});
  const nonString = fc.anything().filter(value => typeof value !== 'string');

  fc.assert(fc.property(fc.uuid(), index, lengthChange, nonString, (id, at, count, value) => {
    const mac = sign(id);
    const changed = mac.slice(0, at) + (mac[at] === '0' ? '1' : '0') + mac.slice(at + 1);
    assert.throws(() => broker.receive(terminalId, id, changed, plan));
    assert.throws(() => broker.receive(terminalId, id, mac.slice(0, -count), plan));
    assert.throws(() => broker.receive(terminalId, id, mac + '0'.repeat(count), plan));
    assert.throws(() => broker.receive(terminalId, id, value as string, plan));
  }), options);
});

test('ApprovalBroker.receive rejects signed IDs outside the 36-character format', t => {
  const {broker, sign} = registeredBroker(t);
  const invalidId = fc.oneof(fc.string(), fc.string({minLength: 36, maxLength: 36}))
    .filter(id => id.length !== 36 || /[^-a-f0-9]/.test(id));

  fc.assert(fc.property(invalidId, id => {
    assert.throws(() => broker.receive(terminalId, id, sign(id), plan));
  }), options);
});

test('ApprovalBroker.receive rejects signed invalid or out-of-window timestamps', t => {
  const {broker, sign} = registeredBroker(t);
  const now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const invalidTimestamp = fc.oneof(
    fc.constantFrom(NaN, Infinity, -Infinity),
    fc.string(), fc.boolean(), fc.constant(null),
  );

  fc.assert(fc.property(fc.uuid(), fc.integer({min: 300001, max: 86400000}), invalidTimestamp,
    (id, offset, value) => {
      for (const issuedAt of [now - offset, now + offset, value]) {
        assert.throws(() => broker.receive(terminalId, id, sign(id, issuedAt), plan, issuedAt as number));
      }
    }), {...options, examples: [
      ['00000000-0000-4000-8000-000000000000', 300001, NaN],
      ['00000000-0000-4000-8000-000000000000', 300001, Infinity],
      ['00000000-0000-4000-8000-000000000000', 300001, -Infinity],
    ]});
});

test('ApprovalBroker.receive rejects malformed signed payloads without adding pending items', t => {
  const {broker, sign} = registeredBroker(t);
  const pendingId = '00000000-0000-4000-8000-000000000000';
  void broker.receive(terminalId, pendingId, sign(pendingId), plan);
  const pendingCount = broker.snapshot().length;
  assert.equal(pendingCount, 1);

  const arbitraryValue = fc.anything();
  const invalidEnvelope = arbitraryValue.filter(value =>
    value === null || typeof value !== 'object' || !('hook_event_name' in value));
  const invalidName = arbitraryValue.filter(value =>
    value !== 'PreToolUse' && value !== 'AskUserQuestion' && value !== 'ExitPlanMode');
  const invalidInput = arbitraryValue.filter(value =>
    value === null || typeof value !== 'object' || Array.isArray(value));

  fc.assert(fc.property(fc.uuid().filter(id => id !== pendingId), invalidEnvelope, invalidName, invalidInput,
    (id, envelope, name, input) => {
      const mac = sign(id);
      for (const payload of [
        envelope,
        {...plan, hook_event_name: name},
        {...plan, tool_name: name},
        {...plan, tool_input: input},
      ]) {
        assert.throws(() => broker.receive(terminalId, id, mac, payload));
        assert.equal(broker.snapshot().length, pendingCount);
      }
    }), options);
});
