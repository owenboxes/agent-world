import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const project = process.env.SUPERVISOR_FIXTURE_PROJECT;
const agent = process.argv[2];
const schemaAt = process.argv.indexOf('--json-schema');
const required = schemaAt < 0 ? [] : JSON.parse(process.argv[schemaAt + 1]).required;
const phase = agent === 'codex' ? 'codex' : required.includes('done') ? 'agy' : required.includes('ready') ? 'prep' : 'judge';
if (process.env.SUPERVISOR_FIXTURE_QA_TURNS && ['prep', 'judge'].includes(phase)) {
  const convAt = process.argv.indexOf('--conversation');
  fs.appendFileSync(process.env.SUPERVISOR_FIXTURE_QA_TURNS, JSON.stringify({phase,
    prompt: process.argv[process.argv.indexOf('-p') + 1],
    conv: convAt < 0 ? null : process.argv[convAt + 1]}) + '\n');
}
const gate = process.env.SUPERVISOR_FIXTURE_QA_GATE;
if (phase === 'prep' && gate) {
  fs.writeFileSync(gate + '.started', String(process.pid));
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(gate + '.release')) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for QA release');
    await delay(25);
  }
}
if (process.env.SUPERVISOR_FIXTURE_QA_REPORT && ['prep', 'judge'].includes(phase)) {
  const qa = JSON.parse(process.env.SUPERVISOR_FIXTURE_QA_REPORT);
  const prompt = process.argv[process.argv.indexOf('-p') + 1];
  const convAt = process.argv.indexOf('--conversation');
  const artifacts = path.join(project, 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.appendFileSync(path.join(artifacts, 'qa-fixture-turns.jsonl'), JSON.stringify({prompt,
    conv: convAt < 0 ? null : process.argv[convAt + 1]}) + '\n');
  if (phase === 'prep' || (prompt.includes('Supervisor 검사') && qa.repairReport)) {
    const report = phase === 'prep' ? qa.report : qa.repairReport;
    const file = path.join(project, 'scripts/verify-fixture.mjs');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `import fs from 'node:fs';
      const report = ${JSON.stringify(report)};
      fs.mkdirSync('artifacts', {recursive: true});
      if (report) {
        for (const item of report.items || []) for (const file of item.evidence || []) {
          fs.mkdirSync(file.slice(0, file.lastIndexOf('/')), {recursive: true});
          fs.writeFileSync(file, 'fixture evidence');
        }
        fs.writeFileSync('artifacts/qa-991232-fixture.json', JSON.stringify(report));
      }
      process.exitCode = ${qa.exitCode ?? 0};
    `);
  }
}
for (const edit of JSON.parse(process.env.SUPERVISOR_FIXTURE_EDITS || '[]')) {
  if (edit.phase !== phase) continue;
  const file = path.join(project, edit.file);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  if (edit.remove) fs.rmSync(file);
  else fs.writeFileSync(file, edit.content || 'fixture changed contents\n');
}
if (agent === 'codex') {
  console.log(JSON.stringify({type: 'thread.started', thread_id: 'fixture-thread'}));
  console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 0, output_tokens: 0}}));
} else {
  console.log(JSON.stringify({status: 'SUCCESS', conversation_id: 'fixture-agy', structured_output:
    phase === 'agy' ? {done: true, summary: 'fixture done'} :
    phase === 'prep' ? {ready: true, note: 'fixture ready'} :
    {verdict: process.env.SUPERVISOR_FIXTURE_QA_VERDICT || 'PASS', reason: 'fixture passed', evidence: []}}));
}
