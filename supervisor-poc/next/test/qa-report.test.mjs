import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const next = fileURLToPath(new URL('../', import.meta.url));
const valid = () => ({id: 'contrast', expected: 4.5, measured: 7, pass: true, evidence: ['artifacts/qa-42-proof.txt']});

test('QA report checks fields, verdicts and fresh evidence, reading only the report', async t => {
  const {checkQaReport} = await import('../qa-report.mjs');
  const projectRoot = fs.mkdtempSync(path.join(next, 't6-fixtures/tmp-report-'));
  t.after(() => fs.rmSync(projectRoot, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  fs.mkdirSync(path.join(projectRoot, 'artifacts'));
  const proof = path.join(projectRoot, valid().evidence[0]);
  fs.writeFileSync(proof, 'PRIVATE_EVIDENCE');
  const startedMs = Date.now() - 1000;
  const reportPath = path.join(projectRoot, 'report.json');
  const run = () => checkQaReport(reportPath, {projectRoot, taskId: 42, startedMs});
  const check = items => { fs.writeFileSync(reportPath, JSON.stringify({items})); return run(); };
  assert.deepEqual(run(), {ok: false, items: 0, failed: [], errors: ['QA 리포트 없음']});
  fs.writeFileSync(reportPath, '{');
  assert.deepEqual(run().errors, ['QA 리포트 JSON 오류']);
  for (const items of [undefined, null, {}, []]) assert.deepEqual(check(items).errors, ['QA 리포트 items 없음']);
  assert.deepEqual(check([valid()]), {ok: true, items: 1, failed: [], errors: []});
  for (const field of ['id', 'expected', 'measured', 'pass', 'evidence']) {
    const item = valid(); delete item[field];
    assert.ok(check([item]).errors.includes(`${field === 'id' ? 0 : item.id}: ${field} 없음`));
  }
  for (const field of ['expected', 'measured']) for (const value of [null, '']) {
    assert.ok(check([{...valid(), [field]: value}]).errors.includes(`contrast: ${field} 없음`));
  }
  assert.equal(check([{...valid(), expected: false, measured: 0}]).ok, true);
  for (const value of ['', ' ', 7, null]) assert.ok(check([{...valid(), id: value}]).errors.includes('0: id 없음'));
  for (const value of [null, 'true', 1]) assert.ok(check([{...valid(), pass: value}]).errors.includes('contrast: pass 없음'));
  for (const value of [[], [''], [7], 'artifacts/x']) assert.ok(check([{...valid(), evidence: value}]).errors.includes('contrast: evidence 없음'));
  assert.ok(check([valid(), valid()]).errors.some(e => e.startsWith('contrast: id')));
  assert.deepEqual(check([{...valid(), pass: false}]), {ok: false, items: 1, failed: ['contrast'], errors: []});
  for (const evidence of [proof, 'C:/proof.txt', '//server/proof', '../proof', 'artifacts/../proof', 'proof.txt', 'artifacts/missing', 'artifacts\\proof', 'artifacts/./proof', 'artifacts//proof', 'artifacts/']) {
    assert.deepEqual(check([{...valid(), evidence: [evidence]}]).errors, [`contrast: 증거 파일 문제 ${evidence}`]);
  }
  fs.utimesSync(proof, new Date(startedMs - 1000), new Date(startedMs - 1000));
  assert.ok(check([valid()]).errors.includes(`contrast: 증거 파일 문제 ${valid().evidence[0]}`));
  fs.utimesSync(proof, new Date(startedMs), new Date(startedMs));
  assert.equal(check([valid()]).ok, true);
  fs.symlinkSync(next, path.join(projectRoot, 'artifacts/escape'), 'junction');
  assert.deepEqual(check([{...valid(), evidence: ['artifacts/escape/qa-report.mjs']}]).errors,
    ['contrast: 증거 파일 문제 artifacts/escape/qa-report.mjs']);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.equal(path.resolve(file), reportPath, 'only the report can be read');
    return read(file, ...args);
  });
  assert.equal(check([valid()]).ok, true);
  assert.equal(check([null]).ok, false);
});
