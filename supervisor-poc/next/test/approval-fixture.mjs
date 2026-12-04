import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';

export const launch = 'a'.repeat(32);
export const nonce = 'b'.repeat(32);
export function runCli(here, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(here, 'dispatch.mjs'), ...args], {windowsHide: true});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({status, stdout, stderr}));
  });
}
export async function appServer(t, project, respond = (_req, res) => res.end(JSON.stringify({ok: true, nonce}))) {
  const server = http.createServer(respond);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = {port: server.address().port, launch};
  fs.mkdirSync(path.join(project, 'data'), {recursive: true});
  fs.writeFileSync(path.join(project, 'data/app-endpoint.json'), JSON.stringify(endpoint));
  return {server, endpoint};
}
