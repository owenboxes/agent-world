import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HeaderChat } from '../backend/header-chat.js';
import { RuntimeManager } from '../backend/runtime.js';
import { SupervisorActions } from '../backend/supervisor-actions.js';
import type { ErrorLog } from '../backend/crash-log.js';

async function directory(t: TestContext) {
  const root = await mkdtemp(join(process.cwd(), 'aw-silent-catch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function headerChat(t: TestContext, errorLog?: ErrorLog, usageFile?: string) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: () => true },
    kill: () => { child.emit('exit', 0, null); return true; },
  });
  const chat = new HeaderChat({
    file: '/allowed/claude', args: [], cwd: process.cwd(), env: {}, spawn: () => child,
    desk: { id: 0, x: 0, z: 0, provider: 'claude-code', header: true },
    sessionId: 'eac29a20-a52a-4b2b-8fb3-905051c567b3', errorLog, usageFile,
  });
  t.after(() => chat.stop());
  return {
    chat,
    stdout: (data: string) => child.stdout.emit('data', data),
    settled: () => (chat as unknown as { usageWrites: Promise<void> }).usageWrites,
  };
}

function capture(enabled: boolean) {
  const records: [string, string][] = [];
  const errorLog: ErrorLog | undefined = enabled ? (kind, detail) => { records.push([kind, detail]); } : undefined;
  return { errorLog, records };
}

for (const enabled of [true, false]) {
  const mode = enabled ? 'with logging' : 'without logging';

  test(`HeaderChat continues parsing after invalid JSON ${mode}`, t => {
    const { errorLog, records } = capture(enabled);
    const { chat, stdout } = headerChat(t, errorLog);
    const valid = { type: 'assistant', message: { content: [{ type: 'text', text: 'valid reply' }] } };
    assert.doesNotThrow(() => stdout(`{private CLI output\n${JSON.stringify(valid)}\n`));
    assert.deepEqual(chat.snapshot().items, [{ role: 'assistant', text: 'valid reply' }]);
    assert.deepEqual(records, enabled ? [['header-chat.stdout-parse', 'SyntaxError']] : []);
  });

  test(`HeaderChat usage queue recovers after a write fails ${mode}`, async t => {
    const { errorLog, records } = capture(enabled);
    const file = join(await directory(t), 'usage.jsonl');
    await mkdir(file);
    const { chat, stdout, settled } = headerChat(t, errorLog, file);
    chat.send('hello', 'usage-message-key-123');
    stdout('{"type":"result"}\n');
    await settled();
    assert.equal(chat.snapshot().state, 'idle');
    await rm(file, { recursive: true });
    stdout('{"type":"result"}\n');
    await settled();
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).kind, 'turn');
    assert.deepEqual(records.map(([kind]) => kind), enabled ? ['header-chat.usage-write'] : []);
  });

  test(`SupervisorActions completes after exit log failure ${mode}`, async t => {
    const { errorLog, records } = capture(enabled);
    const root = await directory(t);
    await mkdir(join(root, 'task-one'));
    await writeFile(join(root, 'task-one', 'task.json'), '{}');
    const dispatch = join(root, 'fake.mjs');
    const file = join(root, 'actions.jsonl');
    const gate = join(root, 'exit-ready');
    await writeFile(dispatch, `
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
for (let i = 0; i < 500 && !existsSync(${JSON.stringify(gate)}); i++) await delay(10);
process.exitCode = 3;
`);
    const actions = new SupervisorActions({
      supervisorDir: root, projectRoot: root, supervisorDispatchFile: dispatch, supervisorNodePath: process.execPath,
      dashboardActionsFile: file, errorLog,
    });
    t.after(() => actions.close());
    const reply = await actions.submit({ command: 'recheck', dir: 'task-one', confirmed: true }, 'desktop-dialog');
    assert.equal(reply.status, 202);
    assert.ok('actionId' in reply.body);
    const { actionId } = reply.body;
    await rm(file);
    await mkdir(file);
    await writeFile(gate, '');
    for (let i = 0; i < 200 && actions.get(actionId)?.state !== 'exited'; i++) await delay(20);
    assert.equal(actions.get(actionId)?.state, 'exited');
    assert.equal(actions.get(actionId)?.exitCode, 3);
    assert.equal(actions.hasRunning(), false);
    assert.deepEqual(records.map(([kind]) => kind), enabled ? ['supervisor-actions.exit-log'] : []);
  });

  test(`RuntimeManager closes after a PTY kill throws ${mode}`, async t => {
    const { errorLog, records } = capture(enabled);
    let kills = 0;
    const runtime = new RuntimeManager({
      providers: [{ id: 'codex', name: 'test', file: process.execPath, args: [] }],
      usageLimits: { spawn: () => { throw new Error('fixture has no limits process'); } },
      spawn: () => ({
        write() {}, resize() {},
        kill() { kills++; throw Object.assign(new Error('private command'), { code: 'EIO' }); },
        onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
      }),
      errorLog,
    });
    t.after(async () => { runtime.close(); await runtime.cleanup(); });
    await runtime.initialize();
    await runtime.launch({ provider: 'codex', cwd: process.cwd(), deskId: 0, key: 'silent-catch-close-123' });
    assert.doesNotThrow(() => runtime.close());
    assert.equal(kills, 1);
    assert.equal(runtime.snapshot().terminals[0].state, 'exited');
    assert.deepEqual(records, enabled ? [['runtime.close-pty-kill', 'EIO']] : []);
  });
}
