import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const project = process.env.SUPERVISOR_FIXTURE_PROJECT;
const agent = process.argv[2];
const usage = process.env.SUPERVISOR_FIXTURE_USAGE && JSON.parse(process.env.SUPERVISOR_FIXTURE_USAGE);
if (agent !== 'codex' && agent !== 'agy') throw new Error('Expected codex or agy fixture');
if (agent === 'codex' && process.argv.includes('resume') && process.env.SUPERVISOR_FIXTURE_EXPECT_FEEDBACK
  && !process.argv.at(-1).includes(process.env.SUPERVISOR_FIXTURE_EXPECT_FEEDBACK)) throw new Error('Expected retry feedback');
const markers = path.join(project, 'supervisor-poc', 'next', 't6-fixtures');
const release = path.join(markers, process.env.SUPERVISOR_FIXTURE_RELEASE || 'release');
const busy = process.env.SUPERVISOR_FIXTURE_BUSY && path.join(markers, process.env.SUPERVISOR_FIXTURE_BUSY);
const skipEdits = process.env.SUPERVISOR_FIXTURE_EDITS_ONCE === '1' && fs.existsSync(path.join(markers, agent + '.started'));
if (busy) fs.writeFileSync(busy, '');
fs.writeFileSync(path.join(markers, agent + '.started'), '');

const deadline = Date.now() + 15000;
while (!fs.existsSync(release)) {
  if (Date.now() >= deadline) throw new Error('Timed out waiting for release');
  await delay(25);
}

for (const edit of JSON.parse(skipEdits ? '[]' : process.env.SUPERVISOR_FIXTURE_EDITS || '[]')) {
  const file = path.join(project, edit.file);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  if (edit.remove) fs.rmSync(file);
  else fs.writeFileSync(file, edit.content ?? 'parallel fixture edit');
}

if (busy) fs.rmSync(busy);
if (agent === 'codex') {
  console.log(JSON.stringify({type: 'thread.started', thread_id: 'fixture-thread'}));
  console.log(JSON.stringify({type: 'turn.completed', usage: usage || {input_tokens: 0, output_tokens: 0}}));
} else {
  console.log(JSON.stringify({status: 'SUCCESS', conversation_id: 'fixture-agy', ...(usage ? {usage} : {}),
    structured_output: {done: true, summary: 'fixture done'}}));
}
