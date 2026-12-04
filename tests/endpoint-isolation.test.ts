import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorld } from '../backend/lifecycle.js';

test('QA endpoints preserve the operating project across restart and concurrent servers', async t => {
  const roots: string[] = [];
  const worlds: Awaited<ReturnType<typeof startWorld>>[] = [];
  t.after(async () => {
    try {
      for (const world of [...worlds].reverse()) await world.close();
    } finally {
      await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
    }
  });

  const operatingRoot = await mkdtemp(join(tmpdir(), 'agent-world-operating-'));
  roots.push(operatingRoot);
  const sentinelFile = join(operatingRoot, 'data', 'app-endpoint.json');
  const sentinel = Buffer.from([0x00, 0xff, 0x31, 0x0a, 0x80]);
  await mkdir(join(operatingRoot, 'data'));
  await writeFile(sentinelFile, sentinel);

  const qaA = await mkdtemp(join(tmpdir(), 'agent-world-qa-endpoint-a-'));
  roots.push(qaA);
  const qaB = await mkdtemp(join(tmpdir(), 'agent-world-qa-endpoint-b-'));
  roots.push(qaB);
  const endpoint = (root: string) => join(root, 'endpoint', 'app-endpoint.json');
  const unchanged = async () => assert.deepEqual(await readFile(sentinelFile), sentinel);
  const absent = async (file: string) => assert.rejects(readFile(file), { code: 'ENOENT' });
  const start = async (root: string) => {
    const supervisorDir = join(root, 'supervisor');
    await mkdir(supervisorDir, { recursive: true });
    const world = await startWorld({
      port: 0,
      providers: [],
      supervisorDir,
      projectRoot: root,
      approvalDataRoot: join(root, 'data'),
      approvalEndpointRoot: join(root, 'endpoint'),
      supervisorRequestsFile: join(root, 'data', 'supervisor-requests.json'),
      layoutFile: join(root, 'workplace.json'),
    });
    worlds.push(world);
    assert.deepEqual(JSON.parse(await readFile(endpoint(root), 'utf8')), {
      port: Number(new URL(world.url).port),
      launch: world.userApproval.launch,
    });
    await absent(join(root, 'data', 'app-endpoint.json'));
    await unchanged();
    return world;
  };
  const close = async (world: Awaited<ReturnType<typeof startWorld>>, root: string) => {
    await world.close();
    await absent(endpoint(root));
    await unchanged();
  };

  await unchanged();
  await absent(endpoint(qaA));
  await absent(endpoint(qaB));
  await close(await start(qaA), qaA);
  await close(await start(qaA), qaA);

  const first = await start(qaA);
  const firstEndpoint = await readFile(endpoint(qaA));
  const second = await start(qaB);
  assert.notEqual(first.url, second.url);
  assert.deepEqual(await readFile(endpoint(qaA)), firstEndpoint);
  await close(second, qaB);
  assert.deepEqual(await readFile(endpoint(qaA)), firstEndpoint);
  await close(first, qaA);
  await absent(endpoint(qaB));
});
