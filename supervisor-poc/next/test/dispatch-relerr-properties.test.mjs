import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {validate} from '../dispatch.mjs';

const forbidden = ['supervisor-poc', 'research', 'data', 'node_modules', 'release', 'dist', '.git'];
const options = {seed: 301, numRuns: 100};
const separators = fc.constantFrom('/', '\\');
const segment = fc.string({
  unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789한글 .-'),
  minLength: 1,
  maxLength: 12,
}).filter(value => value !== '.' && value !== '..');
const firstSegment = segment.filter(value =>
  !value.startsWith('..') && !forbidden.includes(value.toLowerCase().replace(/[. ]+$/, '')));
const subpath = fc.array(segment, {minLength: 1, maxLength: 4});

function ownsErrors(file, extra = {}) {
  return validate({
    name: 'relerr-properties-fixture', id: 991232, title: 'relErr properties', agent: 'agy',
    prompt: 'RISK: low — path validation fixture', owns: [file], checks: [], ...extra,
  }).filter(error => error.startsWith('owns:'));
}

test('(a) relative paths under allowed first segments have no owns errors', () => {
  fc.assert(fc.property(firstSegment, subpath, separators, (first, rest, separator) => {
    assert.deepEqual(ownsErrors([first, ...rest].join(separator)), []);
  }), options);
});

test('(b) forbidden first segments ignore case and trailing dots or spaces', () => {
  const names = fc.constantFrom(...forbidden).chain(name => fc.tuple(fc.constant(name), fc.mixedCase(fc.constant(name))));
  const ordinarySubpath = subpath.filter(rest => rest[0] !== 'next');
  const tail = fc.string({unit: fc.constantFrom('.', ' '), minLength: 1, maxLength: 3});
  fc.assert(fc.property(names, ordinarySubpath, separators, tail, ([name, variant], rest, separator, suffix) => {
    for (const first of new Set([variant, name, variant + suffix])) {
      const nested = [first, ...rest].join(separator);
      for (const file of [nested, first, `./${nested}`, `./${first}`]) {
        for (const extra of [{}, {allowSupervisorEdit: false}, {allowSupervisorEdit: true}]) {
          assert.deepEqual(ownsErrors(file, extra), [`owns: 수정 금지 영역 (${file})`]);
        }
      }
    }
  }), {...options, examples: [
    [['supervisor-poc', 'Supervisor-Poc'], ['dispatch.mjs'], '/', '.'],
    [['data', 'DATA'], ['x'], '/', '. .'],
  ]});
});

test('(b) the next exception requires exact lowercase folder names', () => {
  const nextPath = fc.mixedCase(fc.constant('supervisor-poc/next'));
  fc.assert(fc.property(nextPath, subpath, separators, (variant, rest, separator) => {
    for (const base of new Set(['supervisor-poc/next', variant])) {
      for (const suffix of ['', '/', `/${rest.join(separator)}`]) {
        const file = `${base}${suffix}`;
        const forbiddenError = [`owns: 수정 금지 영역 (${file})`];
        assert.deepEqual(ownsErrors(file), forbiddenError);
        assert.deepEqual(ownsErrors(file, {allowSupervisorEdit: false}), forbiddenError);
        assert.deepEqual(ownsErrors(file, {allowSupervisorEdit: true}),
          base === 'supervisor-poc/next' ? [] : forbiddenError);
      }
    }
  }), {...options, examples: [
    ['Supervisor-Poc/next', ['x'], '/'], ['supervisor-poc/NEXT', ['x'], '/'],
    ['supervisor-poc./next', ['x'], '/'], ['supervisor-poc/next.', ['x'], '/'],
    ['supervisor-poc/next ', ['x'], '/'],
  ]});
});

test('(c) relative paths that normalize outside the project are rejected', () => {
  fc.assert(fc.property(subpath, segment, separators, (parents, leaf, separator) => {
    const file = [...parents, ...Array(parents.length + 1).fill('..'), leaf].join(separator);
    assert.deepEqual(ownsErrors(file), [`owns: 프로젝트 밖 경로 (${file})`]);
  }), options);
});

test('(d) absolute, drive-prefixed and UNC paths are rejected', () => {
  const drive = fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
  fc.assert(fc.property(drive, segment, (letter, leaf) => {
    for (const file of [`/${leaf}`, `\\${leaf}`, `${letter}:${leaf}`, `${letter}:\\${leaf}`, `\\\\srv\\share\\${leaf}`]) {
      assert.deepEqual(ownsErrors(file), [`owns: 절대 경로 금지 (${file})`]);
    }
  }), options);
});

test('(e) empty strings and non-string values are rejected', () => {
  assert.deepEqual(ownsErrors(''), ['owns: 빈 경로']);
  fc.assert(fc.property(fc.anything().filter(value => typeof value !== 'string'), value => {
    assert.deepEqual(ownsErrors(value), ['owns: 빈 경로']);
  }), options);
});

test('(f) opting in does not allow paths that normalize back to the live supervisor folder', () => {
  fc.assert(fc.property(segment, separators, (leaf, separator) => {
    const file = ['supervisor-poc', 'next', '..', leaf].join(separator);
    assert.deepEqual(ownsErrors(file, {allowSupervisorEdit: true}), [`owns: 수정 금지 영역 (${file})`]);
  }), {...options, examples: [['dispatch.mjs', '/']]});
});
