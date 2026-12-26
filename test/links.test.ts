import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LINK_CHECK_MS, LinkChecks, reconcileLinks } from '../src/links.ts';
import { Unreachable } from '../src/remote.ts';
import { World, type EnvironmentSetResource } from '../src/reconcile.ts';

const DAY = 86_400_000;

// Pods whose t3 answers the commands the operator execs, as t3 0.1.17 does.
class Cluster {
  now = new Date('2026-12-25T00:00:00Z');
  sets: EnvironmentSetResource[] = [];
  pods = new Map<string, { set: string; id: string; uid: string; ready: boolean; links: any[] }>();
  codes = new Map<string, string>();
  execs: string[][] = [];
  writes = 0;
  checks = new LinkChecks();
  failLink: string | undefined;
  // Outside the cluster: origin -> its environment.
  outside = new Map<string, { id: string; up: boolean }>();
  remotePairings: string[][] = [];
  remote = {
    environmentId: async (origin: string) => {
      const env = this.outside.get(origin);
      if (!env?.up) throw new Unreachable(`${origin} did not answer`);
      return env.id;
    },
    createPairing: async (origin: string, tokenFile: string, access: string, label: string) => {
      this.remotePairings.push([origin, tokenFile, access, label]);
      return { id: 'r1', credential: 'REMOTE' };
    },
    revokePairing: async (origin: string, tokenFile: string, id: string) => {
      this.remotePairings.push(['revoke', origin, tokenFile, id]);
    },
  };

  set(name: string, trust: string, spec: Record<string, unknown> = {}) {
    this.sets.push({
      metadata: { name, labels: { trust } },
      spec: { statefulSet: name, linkUrl: 'http://{pod}.example.ts.net:3773', ...spec } as any,
    });
    this.pods.set(`${name}-0`, { set: name, id: `id-${name}`, uid: `uid-${name}`, ready: true, links: [] });
    return this;
  }
  spec(name: string, patch: Record<string, unknown>) {
    this.sets = this.sets.map((s) => (s.metadata.name === name ? { ...s, spec: { ...s.spec, ...patch } } : s));
  }
  status(name: string) {
    return this.sets.find((s) => s.metadata.name === name)!.status?.links ?? [];
  }
  links(pod: string) {
    return this.pods.get(pod)!.links.map((l) => `${l.environmentId} ${l.access}`).sort();
  }
  count(...words: string[]) {
    return this.execs.filter((e) => words.every((w) => e.includes(w))).length;
  }
  exec = async (pod: string, container: string, command: ReadonlyArray<string>) => {
    this.execs.push([pod, container, ...command]);
    const self = this.pods.get(pod)!;
    const [, a, b, c, ...rest] = command as string[];
    if (a === 'auth' && c === 'create') {
      const credential = `CODE${this.codes.size}`;
      this.codes.set(credential, pod);
      return JSON.stringify({ id: `pairing-${credential}`, credential });
    }
    if (a === 'auth' && c === 'revoke') return '';
    if (b === 'list') {
      return JSON.stringify(
        self.links.map((l) => ({
          ...l,
          status: Date.parse(l.expiresAt) <= this.now.getTime() ? 'expired' : this.at(l.urls[0])?.id === l.environmentId ? 'reachable' : 'unreachable',
        })),
      );
    }
    if (b === 'unlink') {
      self.links = self.links.filter((l) => l.environmentId !== c);
      return 'Forgot it.';
    }
    assert.equal(b, 'link');
    const code = rest[rest.indexOf('--pairing-code') + 1]!;
    if (this.failLink) throw new Error(`${this.failLink} ${code}`);
    const peer = this.at(c!)!;
    const old = self.links.find((l) => l.environmentId === peer.id);
    if (old && Date.parse(old.expiresAt) > this.now.getTime() && !old.urls.includes(c)) throw new Error('already linked at another address');
    self.links = self.links.filter((l) => l !== old);
    self.links.push({
      environmentId: peer.id,
      urls: [c],
      access: rest[rest.indexOf('--access') + 1],
      expiresAt: new Date(this.now.getTime() + 30 * DAY).toISOString(),
    });
    return 'Linked';
  };
  at(url: string) {
    const outside = this.outside.get(url);
    if (outside) return outside.up ? outside : undefined;
    return this.pods.get(new URL(url).hostname.split('.')[0]!);
  }
  async pass() {
    const resources = this.sets;
    const world = new World(
      resources.map((s) => ({
        name: s.metadata.name,
        labels: s.metadata.labels ?? {},
        environments: [...this.pods]
          .filter(([, p]) => p.set === s.metadata.name)
          .map(([name, p]) => ({ name, uid: p.uid, ip: '10.0.0.1', ready: p.ready, contentReady: true })),
      })),
    );
    const deps: any = {
      now: () => this.now,
      remote: this.remote,
      t3: (pod: string) => ({ call: async () => ({ environment: { environmentId: this.pods.get(pod)!.id } }) }),
      kube: {
        exec: this.exec,
        patchStatus: async (_plural: string, name: string, status: any) => {
          this.writes++;
          this.sets = this.sets.map((s) => (s.metadata.name === name ? { ...s, status: { ...s.status, ...status } } : s));
        },
      },
    };
    for (const cr of resources) await reconcileLinks(deps, cr, resources, world, this.checks);
  }
  later(ms = LINK_CHECK_MS) {
    this.now = new Date(this.now.getTime() + ms);
  }
}

const toPersonal = { links: [{ environmentSetSelector: { matchLabels: { trust: 'personal' } }, access: 'full-access' }] };
const linked = async () => {
  const c = new Cluster().set('a', 'personal', toPersonal).set('b', 'personal', toPersonal).set('client', 'client');
  await c.pass();
  return c;
};

describe('links', () => {
  it('links each way between the selected sets, and no others', async () => {
    const c = await linked();
    assert.deepEqual(c.links('a-0'), ['id-b full-access']);
    assert.deepEqual(c.links('b-0'), ['id-a full-access']);
    assert.deepEqual(c.links('client-0'), []);
    assert.deepEqual(c.status('a'), [
      { from: 'a-0', to: 'b-0', environmentSet: 'b', environmentId: 'id-b', access: 'full-access', phase: 'Linked', message: null },
    ]);
    assert.equal(c.execs.filter((e) => e[0] === 'client-0').length, 0);
  });

  it('looks again only after a while, and then writes nothing', async () => {
    const c = await linked();
    const [execs, writes] = [c.execs.length, c.writes];
    await c.pass();
    assert.equal(c.execs.length, execs);
    c.later();
    await c.pass();
    assert.equal(c.execs.length, execs + 2, 'one listing each');
    assert.equal(c.writes, writes);
  });

  it('defaults to approval-required, and the first matching entry wins', async () => {
    const c = new Cluster()
      .set('a', 'personal', { links: [{ environmentSetSelector: { matchLabels: { trust: 'client' } } }, { environmentSetSelector: {}, access: 'full-access' }] })
      .set('b', 'personal')
      .set('client', 'client');
    await c.pass();
    assert.deepEqual(c.links('a-0'), ['id-b full-access', 'id-client approval-required']);
  });

  it('does not link to a set without a linkUrl', async () => {
    const c = new Cluster().set('a', 'personal', toPersonal).set('b', 'personal', { linkUrl: undefined });
    await c.pass();
    assert.deepEqual(c.links('a-0'), []);
  });

  it('changes the access, and the address', async () => {
    const c = await linked();
    c.spec('a', { links: [{ ...toPersonal.links[0], access: 'read-only' }] });
    c.spec('b', { linkUrl: 'https://{pod}.example.com' });
    await c.pass();
    assert.deepEqual(c.links('a-0'), ['id-b read-only']);
    assert.deepEqual(c.pods.get('a-0')!.links[0].urls, ['https://b-0.example.com']);
  });

  it('removes its links once they are not asked for, and leaves those made by hand', async () => {
    const c = await linked();
    c.pods.get('a-0')!.links.push({ environmentId: 'id-client', urls: ['http://client-0.example.ts.net:3773'], access: 'auto', expiresAt: '2027-01-20T00:00:00Z' });
    c.spec('a', { links: undefined });
    await c.pass();
    assert.deepEqual(c.links('a-0'), ['id-client auto']);
    assert.deepEqual(c.status('a'), []);
  });

  it('removes a link dropped from the spec while its pod was away', async () => {
    const c = await linked();
    const pod = c.pods.get('a-0')!;
    c.pods.delete('a-0');
    c.spec('a', { links: undefined });
    await c.pass();
    assert.equal(c.status('a').length, 1, 'still on record');
    c.pods.set('a-0', { ...pod, uid: 'uid-new' });
    await c.pass();
    assert.deepEqual(c.links('a-0'), []);
    assert.deepEqual(c.status('a'), []);
  });

  it('keeps the link of a pod that restarts', async () => {
    const c = await linked();
    const pod = c.pods.get('b-0')!;
    c.pods.delete('b-0');
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Waiting');
    c.pods.set('b-0', { ...pod, ready: false });
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Waiting');
    c.pods.set('b-0', { ...pod, uid: 'uid-new' });
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Linked');
    assert.equal(c.count('a-0', 'link'), 1, 'never linked again');
    assert.equal(c.count('unlink'), 0);
  });

  it('links again a pod that came back on a fresh volume', async () => {
    const c = await linked();
    Object.assign(c.pods.get('b-0')!, { id: 'id-b2', uid: 'uid-new', links: [] });
    await c.pass();
    assert.deepEqual(c.links('a-0'), ['id-b2 full-access']);
    assert.deepEqual(c.links('b-0'), ['id-a full-access']);
    assert.equal(c.status('a')[0]!.environmentId, 'id-b2');
  });

  it('renews an unused link before it expires, and makes an expired one again', async () => {
    const c = await linked();
    c.later(24 * DAY);
    await c.pass();
    assert.equal(c.count('a-0', 'link'), 2);
    c.later(31 * DAY);
    await c.pass();
    assert.equal(c.count('a-0', 'link'), 3);
    assert.equal(c.status('a')[0]!.phase, 'Linked');
  });

  it('reports a failure without the pairing code, revokes the code, and tries again later', async () => {
    const c = new Cluster().set('a', 'personal', toPersonal).set('b', 'personal');
    c.failLink = 'did not answer';
    await c.pass();
    const [status] = c.status('a');
    assert.equal(status!.phase, 'Error');
    assert.match(status!.message!, /did not answer …/);
    assert.equal(c.count('b-0', 'revoke', 'pairing-CODE0'), 1);
    await c.pass();
    assert.equal(c.count('a-0', 'link'), 1);
    c.failLink = undefined;
    c.later();
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Linked');
  });

  it('says so when the address is another environment’s', async () => {
    const c = new Cluster().set('a', 'personal', toPersonal).set('b', 'personal', { linkUrl: 'http://client-0.example.ts.net:3773' }).set('client', 'client');
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Error');
    assert.match(c.status('a')[0]!.message!, /another environment answers there/);
  });
});

describe('links to a url', () => {
  const laptop = 'https://laptop.example.ts.net';
  const entry = { url: `${laptop}/`, tokenFile: 'laptop' };
  const toLaptop = async (links: any[] = [entry]) => {
    const c = new Cluster().set('a', 'personal', { links }).set('b', 'personal');
    c.outside.set(laptop, { id: 'id-laptop', up: true });
    await c.pass();
    return c;
  };

  it('links to it with a code from its API, and to no set', async () => {
    const c = await toLaptop();
    assert.deepEqual(c.links('a-0'), ['id-laptop approval-required']);
    assert.deepEqual(c.remotePairings, [[laptop, 'laptop', 'approval-required', 'link from a-0']]);
    assert.deepEqual(c.status('a'), [
      { from: 'a-0', to: laptop, environmentSet: null, environmentId: 'id-laptop', access: 'approval-required', phase: 'Linked', message: null },
    ]);
    const writes = c.writes;
    c.later();
    await c.pass();
    assert.equal(c.remotePairings.length, 1);
    assert.equal(c.writes, writes);
  });

  it('goes with links to sets', async () => {
    const c = await toLaptop([entry, ...toPersonal.links]);
    assert.deepEqual(c.links('a-0'), ['id-b full-access', 'id-laptop approval-required']);
  });

  it('waits for a machine that is off, and keeps its link', async () => {
    const c = await toLaptop();
    c.outside.get(laptop)!.up = false;
    c.later();
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Waiting');
    assert.equal(c.status('a')[0]!.environmentId, 'id-laptop');
    assert.deepEqual(c.links('a-0'), ['id-laptop approval-required']);
    c.outside.get(laptop)!.up = true;
    c.later();
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Linked');
    assert.equal(c.remotePairings.length, 1, 'not linked again');
  });

  it('removes the link with its entry', async () => {
    const c = await toLaptop();
    c.spec('a', { links: undefined });
    await c.pass();
    assert.deepEqual(c.links('a-0'), []);
    assert.deepEqual(c.status('a'), []);
  });

  it('revokes an unused code, and reports the failure without it', async () => {
    const c = new Cluster().set('a', 'personal', { links: [entry] });
    c.outside.set(laptop, { id: 'id-laptop', up: true });
    c.failLink = 'refused';
    await c.pass();
    assert.equal(c.status('a')[0]!.phase, 'Error');
    assert.match(c.status('a')[0]!.message!, /refused …/);
    assert.deepEqual(c.remotePairings.at(-1), ['revoke', laptop, 'laptop', 'r1']);
  });

  it('does not let two entries for one environment undo each other', async () => {
    const other = 'https://other.example.ts.net';
    const c = new Cluster().set('a', 'personal', { links: [entry, { url: other, tokenFile: 'laptop' }] });
    c.outside.set(laptop, { id: 'id-laptop', up: true }).set(other, { id: 'id-laptop', up: true });
    await c.pass();
    c.later();
    await c.pass();
    assert.deepEqual(c.pods.get('a-0')!.links[0].urls, [laptop]);
    assert.equal(c.remotePairings.length, 1);
    assert.match(c.status('a').find((l) => l.to === other)!.message!, /same environment/);
  });
});
