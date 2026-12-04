import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startWorld } from '../backend/lifecycle.js';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';

async function assertForbidden(response: Response, error: string, label: string) {
  assert.equal(response.status, 403, label);
  assert.equal((await response.json()).error, error, label);
}

test('HTTP guards and removed Reason command endpoint', async (t) => {
  const store = new WorldStore();
  const server = createWorldServer({ store });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); });
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const badHost = await new Promise<number>(resolve => { request(base + '/api/snapshot', { headers: { Host: 'evil.test' } }, res => { res.resume(); resolve(res.statusCode!); }).end(); });
  assert.equal(badHost, 403);
  const malformedTarget = await new Promise<number>(resolve => { const req = request({ hostname: '127.0.0.1', port: addr.port, path: 'http://[', headers: { Host: `127.0.0.1:${addr.port}` } }, res => { res.resume(); resolve(res.statusCode!); }); req.on('error',()=>resolve(0)); req.setTimeout(2000,()=>{req.destroy();resolve(0);}); req.end(); });
  assert.equal(malformedTarget, 400);
  assert.equal((await fetch(base + '/api/snapshot', { headers: { Origin: 'https://evil.test' } })).status, 403);
  const { token } = await (await fetch(base + '/api/bootstrap')).json();
  const removed = await fetch(base + '/api/commands', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-World-Token': token }, body: '{}' });
  assert.equal(removed.status, 404);
  assert.ok(!Object.hasOwn(store.snapshot(), 'commands'));

  await t.test('snapshot allows localhost with the listening port and reports invalid Host', async () => {
    for (const host of [`localhost:${addr.port}`, 'evil.test']) {
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        request(base + '/api/snapshot', { headers: { Host: host } }, resolve)
          .on('error', reject).end();
      });
      if (host === 'evil.test') {
        let body = '';
        for await (const chunk of response.setEncoding('utf8')) body += chunk;
        assert.equal(response.statusCode, 403);
        assert.equal(JSON.parse(body).error, '허용되지 않은 Host');
      } else {
        response.resume();
        assert.equal(response.statusCode, 200);
      }
    }
  });

  await t.test('snapshot reports a disallowed Origin', async () => {
    const response = await fetch(base + '/api/snapshot', { headers: { Origin: 'https://evil.test' } });
    await assertForbidden(response, '허용되지 않은 Origin', 'cross-origin snapshot');
  });

  await t.test('Supervisor reads report missing and mismatched tokens', async () => {
    const wrongToken = (token[0] === '0' ? '1' : '0') + token.slice(1);
    for (const endpoint of ['approvals', 'choices', 'actions/fixture', 'requests', 'tasks']) {
      const url = base + '/api/supervisor/' + endpoint;
      await assertForbidden(await fetch(url), '잘못된 요청 토큰', `${endpoint}: missing token`);
      await assertForbidden(await fetch(url, { headers: { 'X-Agent-World-Token': wrongToken } }),
        '잘못된 요청 토큰', `${endpoint}: mismatched token`);
    }
  });
});
test('startWorld exposes app connectivity without legacy network data', async t => {
  const world = await startWorld({ port: 0, providers: [] });
  t.after(() => world.close());
  const bootstrap = await (await fetch(world.url + '/api/bootstrap')).json();
  const {token} = bootstrap;
  assert.equal(bootstrap.workplace, true);
  assert.ok(!Object.hasOwn(bootstrap, 'reasonPolicy'));
  assert.ok(!Object.hasOwn(bootstrap, 'sendPolicy'));
  const snapshot = world.store.snapshot();
  assert.equal(snapshot.connection, 'connected');
  assert.ok(!Object.hasOwn(snapshot, 'reason'));
  assert.ok(!Object.hasOwn(snapshot, 'reasonPolicy'));
  assert.ok(!Object.hasOwn(snapshot, 'sessions'));
  const headers = { 'X-Agent-World-Token': token, Origin: world.url, 'Content-Type': 'application/json' };
  assert.equal((await fetch(world.url + '/api/settings/reason', { headers })).status, 404);
  assert.equal((await fetch(world.url + '/api/settings/reason', { method: 'POST', headers, body: '{"mode":"on"}' })).status, 404);

  for (const [hook, error, sizeLimit] of [
    ['activity', '허용되지 않은 상태 요청', 2048],
    ['claude', '허용되지 않은 hook 요청', 65536],
  ] as const) {
    await t.test(`${hook} hook checks method, Origin and JSON Content-Type`, async () => {
      const url = world.url + '/api/hooks/' + hook;
      const json = { 'Content-Type': 'application/json' };
      const denied: [string, RequestInit][] = [
        ['GET', { method: 'GET', headers: json }],
        ['same-origin POST', { method: 'POST', headers: { ...json, Origin: world.url } }],
        ['missing Content-Type', { method: 'POST' }],
        ['plain text', { method: 'POST', headers: { 'Content-Type': 'text/plain' } }],
        ['JSON suffix only', { method: 'POST', headers: { 'Content-Type': 'text/plain; x=application/json' } }],
      ];
      for (const [label, init] of denied) {
        await assertForbidden(await fetch(url, init), error, label);
      }

      // The body size check runs after the Content-Type guard and before terminal authentication.
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: '{}'.padEnd(sizeLimit + 1),
      });
      assert.equal(response.status, 413);
      await response.text();
    });
  }
});

test('app event stream starts with a connectivity-only snapshot', async t => {
  const world = await startWorld({ port: 0, providers: [] });
  t.after(() => world.close());
  const response = await fetch(world.url + '/api/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  assert.ok(response.body);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let frame = '';
    while (!frame.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'Stream closed before the initial snapshot');
      frame += value;
    }
    assert.equal(frame.split('\n\n', 1)[0], 'data: {"connection":"connected"}');
  } finally {
    await reader.cancel();
  }
});
