import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeRemote, Unreachable } from '../src/remote.ts';

describe('remote', () => {
  let dir: string;
  let origin: string;
  let answer: (req: IncomingMessage, res: ServerResponse, body: string) => void;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    answer(req, res, body);
  });
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'remote-test-'));
    writeFileSync(join(dir, 'laptop'), 'SECRET\n');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => {
    server.close();
    rmSync(dir, { recursive: true });
  });
  const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

  it('reads the environment ID without the token', async () => {
    answer = (req, res) => {
      assert.equal(req.headers.authorization, undefined);
      json(res, 200, { environmentId: 'id-laptop' });
    };
    assert.equal(await makeRemote(dir).environmentId(origin), 'id-laptop');
  });

  it('asks for a peer-link pairing code with the token in the file', async () => {
    answer = (req, res, body) => {
      assert.equal(`${req.method} ${req.url}`, 'POST /api/auth/pairing-token');
      assert.equal(req.headers.authorization, 'Bearer SECRET');
      assert.deepEqual(JSON.parse(body), { purpose: 'peer-link', access: 'auto', label: 'link from a-0' });
      json(res, 200, { id: 'p1', credential: 'CODE' });
    };
    assert.deepEqual(await makeRemote(dir).createPairing(origin, 'laptop', 'auto', 'link from a-0'), { id: 'p1', credential: 'CODE' });
  });

  it('names a missing, badly named or refused token, never its content', async () => {
    const remote = makeRemote(dir);
    await assert.rejects(remote.createPairing(origin, 'other', 'auto', 'x'), /no link token other .*ENOENT/);
    await assert.rejects(remote.createPairing(origin, '../laptop', 'auto', 'x'), /not a file name/);
    answer = (_req, res) => json(res, 401, {});
    await assert.rejects(remote.createPairing(origin, 'laptop', 'auto', 'x'), (e: Error) => /refused link token laptop/.test(e.message) && !e.message.includes('SECRET'));
  });

  it('does not follow a redirect', async () => {
    let requests = 0;
    answer = (_req, res) => {
      requests++;
      res.writeHead(307, { location: '/elsewhere' }).end();
    };
    await assert.rejects(makeRemote(dir).createPairing(origin, 'laptop', 'auto', 'x'), /HTTP 307/);
    assert.equal(requests, 1);
  });

  it('tells a machine that is off from one that refuses', async () => {
    answer = (_req, res) => json(res, 502, {});
    await assert.rejects(makeRemote(dir).environmentId(origin), Unreachable);
    await assert.rejects(makeRemote(dir).environmentId('http://127.0.0.1:1'), Unreachable);
    answer = (_req, res) => json(res, 403, { message: 'scope' });
    await assert.rejects(makeRemote(dir).environmentId(origin), (e: Error) => !(e instanceof Unreachable) && /HTTP 403/.test(e.message));
  });
});
