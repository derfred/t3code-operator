// Plan once per T3EnvironmentSet, from the same snapshot used for reconciliation.
// A selector can change before the old placement has been cleaned up. Match
// status by pod name, as the removal paths do, even if the set was renamed.
import type { Environment } from './kube.ts';
import { linkRule } from './links.ts';
import { FINALIZER, type EnvironmentSetResource, type ProjectResource } from './reconcile.ts';
import { matches } from './selector.ts';
import type { WorkflowResource } from './workflows.ts';

export type Scope =
  | 'orchestration:read'
  | 'orchestration:operate'
  | 'settings:write'
  | 'source-control:write'
  | 'filesystem:read'
  | 'terminal:operate';

export function sessionScopes(
  set: EnvironmentSetResource,
  environments: ReadonlyArray<Environment>,
  projects: ReadonlyArray<ProjectResource>,
  workflows: ReadonlyArray<WorkflowResource>,
  sets: ReadonlyArray<EnvironmentSetResource> = [],
): Scope[] {
  const pods = new Set(environments.map((env) => env.name));
  const scopes = new Set<Scope>();
  const manageSettings = () => {
    scopes.add('orchestration:read');
    scopes.add('settings:write');
  };
  if (set.spec.worktreeCleanup !== undefined) manageSettings();
  for (const env of set.status?.environments ?? []) {
    if (!pods.has(env.name)) continue;
    if (env.managesWorktreeCleanup) manageSettings();
    if (env.managesWorkflows) {
      // Releasing the last workflow checks for files before turning workflows off.
      manageSettings();
      scopes.add('filesystem:read');
    }
  }

  // Linking to a pod reads its environment ID. The linking side needs no API
  // call, and a set links to itself only where it has another pod.
  const linkedFrom = (from: EnvironmentSetResource) => from.metadata.name !== set.metadata.name || environments.length > 1;
  if (sets.some((from) => linkedFrom(from) && linkRule(from, set))) scopes.add('orchestration:read');

  for (const { metadata, spec, status } of projects) {
    if (metadata.deletionTimestamp && !metadata.finalizers?.includes(FINALIZER)) continue;
    const targeted = !metadata.deletionTimestamp && matches(spec.environmentSetSelector, set.metadata.labels);
    if (targeted) {
      scopes.add('orchestration:read');
      scopes.add('orchestration:operate');
      scopes.add('source-control:write');
      // Only a single-repository project checks the checkout with projects.listEntries.
      if (spec.repositories === undefined) scopes.add('filesystem:read');
      if (spec.settings !== undefined || spec.project?.scripts !== undefined) scopes.add('settings:write');
    }
    for (const env of status?.environments ?? []) {
      if (!pods.has(env.name)) continue;
      if (!targeted) {
        if (env.tasks?.length) scopes.add('orchestration:operate');
        if (spec.deletionPolicy === 'Retain' || env.projectId === null) continue;
        scopes.add('orchestration:read');
        scopes.add('orchestration:operate');
      }
      // Clearing overrides still needs write access after spec.settings disappears.
      if (env.managesSettings) scopes.add('settings:write');
    }
  }

  for (const { metadata, spec, status } of workflows) {
    if (metadata.deletionTimestamp && (!metadata.finalizers?.includes(FINALIZER) || spec.deletionPolicy === 'Retain')) continue;
    const targeted = !metadata.deletionTimestamp && matches(spec.environmentSetSelector, set.metadata.labels);
    if (!targeted && !status?.environments?.some((env) => pods.has(env.name))) continue;
    manageSettings();
    scopes.add('filesystem:read');
    scopes.add('terminal:operate');
    break;
  }
  return [...scopes].sort();
}
