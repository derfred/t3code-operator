// T3EnvironmentSet spec.links: links from each environment of the set to the
// environments of other sets, so agents here can work there (t3's linked
// environments). t3 keeps a link on the side that uses it, in its own
// database, and signs in to the other side with a one-time pairing code. The
// operator runs t3's own commands for both, through pods/exec: they work on
// t3's data directory, and need no scope the operator's API token lacks.
//
// Ownership: status.links records the links the operator keeps, with the
// environment ID t3 knows each by. A link it didn't record, made by hand, is
// left alone, unless spec.links asks for the same one: then it is adopted.

import { DEFAULT_CONTAINER } from './auth.ts';
import type { Environment } from './kube.ts';
import { errorMessage, hash, type Deps, type EnvironmentSetResource, type World } from './reconcile.ts';
import { matches, type LabelSelector } from './selector.ts';

export type LinkAccess = 'read-only' | 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access';

export interface LinkSpec {
  // The sets to link to. {} matches every set, this one included (its other
  // pods). Only sets with a linkUrl can be linked to.
  readonly environmentSetSelector?: LabelSelector;
  readonly access?: LinkAccess;
}

// As the CRD has it, and t3 itself.
export const DEFAULT_ACCESS: LinkAccess = 'approval-required';

export interface LinkStatus {
  readonly from: string;
  readonly to: string;
  readonly environmentSet: string;
  // t3's ID of the environment linked to; null until it is linked.
  readonly environmentId: string | null;
  readonly access: LinkAccess;
  readonly phase: 'Linked' | 'Waiting' | 'Error';
  readonly message: string | null;
}

// A link is a few execs to look at, and passes can come every second: look
// again only this long after the last time, unless something changed. Below
// the default resync interval, so every resync looks.
export const LINK_CHECK_MS = 4 * 60 * 1000;
// t3's links last 30 days, extended as they are used. One nobody uses is
// made afresh this long before its end.
export const LINK_RENEW_MS = 7 * 24 * 60 * 60 * 1000;
const PAIRING_TTL = '5m';

// What `t3 environment list --json` says of a link, as far as it is read here.
interface T3Link {
  readonly environmentId: string;
  readonly urls: ReadonlyArray<string>;
  readonly access: string;
  readonly expiresAt: string;
  readonly status: 'reachable' | 'unreachable' | 'expired';
}

interface Target {
  readonly env: Environment;
  readonly environmentSet: string;
  readonly url: string;
  readonly access: LinkAccess;
}

type Log = (message: string, fields: Record<string, unknown>) => void;

// Kept from pass to pass: when each environment's links were last looked at,
// and what they were to be then.
export class LinkChecks {
  readonly #checks = new Map<string, { readonly key: string; readonly at: number }>();
  due(environment: string, key: string, now: Date): boolean {
    const last = this.#checks.get(environment);
    return last === undefined || last.key !== key || now.getTime() - last.at >= LINK_CHECK_MS;
  }
  done(environment: string, key: string, now: Date): void {
    this.#checks.set(environment, { key, at: now.getTime() });
  }
}

// The address of one environment: {pod} in the set's linkUrl is its name.
// t3 keeps a link's addresses as origins, so this is one too.
export const linkOrigin = (linkUrl: string, pod: string) => new URL(linkUrl.replaceAll('{pod}', pod)).origin;

// The entry of `from` that links it to `to`, if one does: the first that
// selects it decides the access.
export const linkRule = (from: EnvironmentSetResource, to: EnvironmentSetResource): LinkSpec | undefined =>
  to.spec.linkUrl ? from.spec.links?.find((l) => matches(l.environmentSetSelector, to.metadata.labels)) : undefined;

export async function reconcileLinks(
  deps: Deps,
  cr: EnvironmentSetResource,
  resources: ReadonlyArray<EnvironmentSetResource>,
  world: World,
  checks: LinkChecks,
  log: Log = () => {},
): Promise<void> {
  const environments = world.sets.find((s) => s.name === cr.metadata.name)?.environments ?? null;
  const previous = cr.status?.links ?? [];
  if (environments === null || (!cr.spec.links?.length && previous.length === 0)) return;

  const containers = new Map<string, string>();
  for (const set of world.sets) {
    const container = resources.find((r) => r.metadata.name === set.name)?.spec.auth?.container ?? DEFAULT_CONTAINER;
    for (const env of set.environments ?? []) containers.set(env.name, container);
  }
  const t3 = (pod: string, ...args: string[]) => deps.kube.exec(pod, containers.get(pod) ?? DEFAULT_CONTAINER, ['t3', ...args]);

  const access = new Map<string, LinkAccess>();
  for (const r of resources) {
    const rule = linkRule(cr, r);
    if (rule) access.set(r.metadata.name, rule.access ?? DEFAULT_ACCESS);
  }
  const targets: Target[] = resources.flatMap((r) => {
    const granted = access.get(r.metadata.name);
    if (granted === undefined) return [];
    return (world.sets.find((s) => s.name === r.metadata.name)?.environments ?? []).map((env) => ({
      env,
      environmentSet: r.metadata.name,
      url: r.spec.linkUrl!,
      access: granted,
    }));
  });

  const now = deps.now();
  // Those of a pod that is away stay on record: its links are on its volume,
  // and one no longer wanted has to be found again when it is back.
  const next: LinkStatus[] = previous.filter((l) => !environments.some((e) => e.name === l.from));
  const checked: Array<readonly [string, string]> = [];
  for (const env of environments) {
    const before = previous.filter((l) => l.from === env.name);
    const wanted = targets.filter((t) => t.env.name !== env.name);
    const key = hash([
      env.uid,
      wanted.map((t) => [t.env.name, t.env.uid, t.env.ready, t.environmentSet, t.url, t.access]),
      [...access],
    ]);
    if (!env.ready || (wanted.length === 0 && before.length === 0) || !checks.due(env.name, key, now)) {
      next.push(...before);
      continue;
    }
    next.push(...(await syncEnvironment(deps, t3, env.name, wanted, before, access, now, log)));
    checked.push([env.name, key]);
  }

  if (JSON.stringify(next) !== JSON.stringify(previous.map(inOrder))) {
    await deps.kube.patchStatus('t3environmentsets', cr.metadata.name, { links: next.length > 0 ? next : null });
  }
  // Only now: had the write failed, the next pass would have to look again.
  for (const [name, key] of checked) checks.done(name, key, now);
}

// The API server may return an object's keys in another order.
const inOrder = (l: LinkStatus): LinkStatus => ({
  from: l.from,
  to: l.to,
  environmentSet: l.environmentSet,
  environmentId: l.environmentId ?? null,
  access: l.access,
  phase: l.phase,
  message: l.message ?? null,
});

// Brings the links of one ready environment in line; what to record of them.
async function syncEnvironment(
  deps: Deps,
  t3: (pod: string, ...args: string[]) => Promise<string>,
  from: string,
  wanted: ReadonlyArray<Target>,
  before: ReadonlyArray<LinkStatus>,
  access: ReadonlyMap<string, LinkAccess>,
  now: Date,
  log: Log,
): Promise<LinkStatus[]> {
  const list = async () => JSON.parse(await t3(from, 'environment', 'list', '--json')) as ReadonlyArray<T3Link>;
  const unlink = async (environmentId: string, to: string) => {
    const output = await t3(from, 'environment', 'unlink', environmentId);
    // Says whether the other side ended the link's session too.
    log('unlinked an environment', { from, to, environmentId, output: output.trim() });
  };
  const record = (t: Target, environmentId: string | null, phase: LinkStatus['phase'], message: string | null = null): LinkStatus => ({
    from,
    to: t.env.name,
    environmentSet: t.environmentSet,
    environmentId,
    access: t.access,
    phase,
    message,
  });

  let links: ReadonlyArray<T3Link>;
  try {
    links = await list();
  } catch (error) {
    // Nothing is known of any link: what was recorded has to stay so.
    const message = errorMessage(error);
    return [
      ...before.filter((l) => !wanted.some((t) => t.env.name === l.to)).map((l) => ({ ...inOrder(l), phase: 'Error' as const, message })),
      ...wanted.map((t) => record(t, before.find((l) => l.to === t.env.name)?.environmentId ?? null, 'Error', message)),
    ];
  }
  const linked = (environmentId: string | null) => links.find((l) => l.environmentId === environmentId);

  const result: LinkStatus[] = [];
  // Linked in this pass: confirmed with a second listing, below.
  const fresh: Array<{ readonly target: Target; readonly environmentId: string }> = [];
  const kept = new Set<string>();
  for (const target of wanted) {
    const to = target.env.name;
    const known = before.find((l) => l.to === to)?.environmentId ?? null;
    if (known) kept.add(known);
    if (!target.env.ready) {
      result.push(record(target, known, 'Waiting', `${to} is not ready`));
      continue;
    }
    // The ID on record for as long as its link may be there.
    let recorded = known;
    try {
      const origin = linkOrigin(target.url, to);
      const config: any = await deps.t3(to).call('server.getConfig', {});
      const environmentId = config?.environment?.environmentId;
      if (typeof environmentId !== 'string') throw new Error(`${to} did not say its environment ID`);
      kept.add(environmentId);
      // Another ID than on record: the pod came back on a fresh volume.
      if (known && known !== environmentId) {
        if (linked(known)) await unlink(known, to);
        recorded = null;
      }
      const link = linked(environmentId);
      if (link) recorded = environmentId;
      const current = link !== undefined && link.status !== 'expired';
      const moved = current && !link.urls.includes(origin);
      if (current && !moved && link.access === target.access && Date.parse(link.expiresAt) - now.getTime() > LINK_RENEW_MS) {
        result.push(
          link.status === 'reachable'
            ? record(target, environmentId, 'Linked')
            : record(target, environmentId, 'Error', `${from} gets no answer from ${to} at ${origin}`),
        );
        continue;
      }
      // t3 won't move a link that still works to another address.
      if (moved) {
        await unlink(environmentId, to);
        recorded = null;
      }
      await pair(t3, from, to, origin, target.access);
      log('linked an environment', { from, to, environmentId, access: target.access });
      fresh.push({ target, environmentId });
    } catch (error) {
      result.push(record(target, recorded, 'Error', errorMessage(error)));
    }
  }

  // No longer wanted: the set isn't selected any more, or is gone. A pod
  // that is merely away keeps its link, until that has expired.
  for (const old of before) {
    if (wanted.some((t) => t.env.name === old.to)) continue;
    const link = linked(old.environmentId);
    if (access.has(old.environmentSet) && old.to !== from && link && link.status !== 'expired') {
      result.push({ ...inOrder(old), phase: 'Waiting', message: `${old.to} is not running` });
      continue;
    }
    if (!link || kept.has(link.environmentId)) continue;
    try {
      await unlink(link.environmentId, old.to);
    } catch (error) {
      result.push({ ...inOrder(old), phase: 'Error', message: `unlinking: ${errorMessage(error)}` });
    }
  }

  if (fresh.length > 0) {
    let after: ReadonlyArray<T3Link> | undefined;
    let failure = '';
    try {
      after = await list();
    } catch (error) {
      failure = errorMessage(error);
    }
    for (const { target, environmentId } of fresh) {
      const ok = after?.some((l) => l.environmentId === environmentId);
      result.push(
        ok
          ? record(target, environmentId, 'Linked')
          : after
            ? record(target, null, 'Error', `${linkOrigin(target.url, target.env.name)} is not ${target.env.name}: another environment answers there`)
            : record(target, environmentId, 'Error', failure),
      );
    }
  }
  return result.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
}

// Links `from` to `to` with a pairing code `to` makes for it: good for one
// use, and for five minutes. It is an argument of the exec, so an API server
// that audits requests logs it; by then it is used, or revoked here.
async function pair(
  t3: (pod: string, ...args: string[]) => Promise<string>,
  from: string,
  to: string,
  origin: string,
  access: LinkAccess,
): Promise<void> {
  const issued = JSON.parse(await t3(to, 'auth', 'pairing', 'create', '--json', '--ttl', PAIRING_TTL, '--label', `link from ${from}`));
  if (typeof issued?.credential !== 'string') throw new Error(`${to}: unexpected answer from t3 auth pairing create`);
  try {
    await t3(from, 'environment', 'link', origin, '--access', access, '--pairing-code', issued.credential);
  } catch (error) {
    // Best effort: it may be used already, and expires either way.
    if (typeof issued.id === 'string') await t3(to, 'auth', 'pairing', 'revoke', issued.id).catch(() => undefined);
    throw new Error(errorMessage(error).replaceAll(issued.credential, '…'));
  }
}
