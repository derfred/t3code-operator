import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { environmentStatus, FINALIZER, type EnvironmentSetResource, type ProjectResource } from '../src/reconcile.ts';
import { sessionScopes } from '../src/scopes.ts';
import type { WorkflowResource } from '../src/workflows.ts';

const set: EnvironmentSetResource = {
  metadata: { name: 'team', labels: { team: 'blue' } },
  spec: { statefulSet: 't3' },
};
const pods = ['t3-0', 't3-1'].map((name) => ({ name, uid: name, ip: null, ready: false, contentReady: undefined }));
const other = { matchLabels: { team: 'red' } };
const project: ProjectResource = { metadata: { name: 'project' }, spec: { repository: 'repo' } };
const workflow: WorkflowResource = { metadata: { name: 'workflow' }, spec: { source: 'source' } };
const deleting = { name: 'old', deletionTimestamp: '2026-01-01', finalizers: [FINALIZER] };
const read = 'orchestration:read';
const operate = 'orchestration:operate';
const settings = 'settings:write';
const clone = 'source-control:write';
const files = 'filesystem:read';
const terminal = 'terminal:operate';

describe('sessionScopes', () => {
  it('unions matching resources for the whole set, independently of placement or list order', () => {
    const red = { ...set, metadata: { name: 'red', labels: other.matchLabels } };
    const selected = { ...workflow, spec: { ...workflow.spec, environmentSetSelector: other } };
    const projects = [project, { ...project, spec: { ...project.spec, environmentSetSelector: other, settings: {} } }];
    assert.deepEqual(sessionScopes(set, pods, [], [selected]), []);
    assert.deepEqual(sessionScopes(set, pods, projects, [selected]), [files, operate, read, clone]);
    assert.deepEqual(sessionScopes(red, pods, projects, [selected]), [files, operate, read, settings, clone, terminal]);
    assert.deepEqual(sessionScopes(red, pods, projects.reverse(), [selected]), [files, operate, read, settings, clone, terminal]);
    assert.deepEqual(sessionScopes(red, pods, [], [selected]), [files, read, settings, terminal]);
  });

  it('only single-repository projects need to list files, and scripts and overrides need settings access', () => {
    const multi = { ...project, spec: { repositories: { app: { url: 'repo' } } } };
    assert.deepEqual(sessionScopes(set, pods, [multi], []), [operate, read, clone]);
    for (const extra of [{ settings: {} }, { project: { scripts: [] } }]) {
      assert.deepEqual(sessionScopes(set, pods, [{ ...multi, spec: { ...multi.spec, ...extra } }], []), [operate, read, settings, clone]);
    }
  });

  it('retains only the permissions needed to clear project settings, tasks and former placements', () => {
    const env = environmentStatus({ name: 't3-1', environmentSet: 'team', phase: 'Ready', projectId: 'id', managesSettings: true });
    const managed = { ...project, status: { environments: [env] } };
    assert.deepEqual(sessionScopes(set, pods, [managed], []), [files, operate, read, settings, clone]);
    const moved = { ...managed, spec: { ...project.spec, environmentSetSelector: other } };
    assert.deepEqual(sessionScopes(set, pods, [moved], []), [operate, read, settings]);
    assert.deepEqual(sessionScopes(set, pods.slice(0, 1), [moved], []), []);
    assert.deepEqual(sessionScopes(set, pods, [{ ...managed, metadata: deleting }], []), [operate, read, settings]);
    const retained = { ...moved, spec: { ...moved.spec, deletionPolicy: 'Retain' as const } };
    assert.deepEqual(sessionScopes(set, pods, [retained], []), []);
    const withTasks = { ...env, tasks: [{ name: 'task', appliedAt: 'then', appliedHash: 'hash' }] };
    assert.deepEqual(sessionScopes(set, pods, [{ ...retained, status: { environments: [withTasks] } }], []), [operate]);
  });

  it('keeps workflow permissions through moves and finalization, except when retaining the file on deletion', () => {
    const status: WorkflowResource['status'] = { environments: [{
      name: 't3-0', environmentSet: 'team', phase: 'Removing', message: null, podUID: null, sourceHash: null,
      workflows: [], problems: [], activeRuns: 1, needsYou: 0,
    }] };
    const moved = { ...workflow, status, spec: { ...workflow.spec, environmentSetSelector: other } };
    assert.deepEqual(sessionScopes(set, pods, [], [moved]), [files, read, settings, terminal]);
    const removed = { ...workflow, status, metadata: deleting };
    assert.deepEqual(sessionScopes(set, pods, [], [removed]), [files, read, settings, terminal]);
    assert.deepEqual(sessionScopes(set, pods, [], [{ ...removed, spec: { deletionPolicy: 'Retain' } }]), []);
    assert.deepEqual(sessionScopes(set, pods, [], [{ ...removed, metadata: { ...deleting, finalizers: [] } }]), []);
  });

  it('reads the environment ID of a set that others link to, and needs nothing for linking', () => {
    const target = { ...set, spec: { ...set.spec, linkUrl: 'https://{pod}.example.com' } };
    const from = (selector: object): EnvironmentSetResource => ({
      metadata: { name: 'from', labels: other.matchLabels },
      spec: { statefulSet: 'from', links: [{ environmentSetSelector: selector }] },
    });
    const linking = from({ matchLabels: { team: 'blue' } });
    assert.deepEqual(sessionScopes(target, pods, [], [], [target, linking]), [read]);
    assert.deepEqual(sessionScopes(linking, pods, [], [], [target, linking]), []);
    assert.deepEqual(sessionScopes(target, pods, [], [], [target, from(other)]), []);
    assert.deepEqual(sessionScopes(set, pods, [], [], [set, linking]), [], 'no linkUrl');
    const own = { ...target, spec: { ...target.spec, links: [{ environmentSetSelector: {} }] } };
    assert.deepEqual(sessionScopes(own, pods, [], [], [own]), [read]);
    assert.deepEqual(sessionScopes(own, pods.slice(0, 1), [], [], [own]), []);
  });

  it('plans set settings and releases without granting workflow file writes', () => {
    const cleanup = { ...set, spec: { ...set.spec, worktreeCleanup: { mode: 'Off' as const } } };
    assert.deepEqual(sessionScopes(cleanup, pods, [], []), [read, settings]);
    const managed = { ...set, status: { environments: [{ name: 't3-0', managesWorktreeCleanup: true }] } };
    assert.deepEqual(sessionScopes(managed, pods, [], []), [read, settings]);
    const release = { ...set, status: { environments: [{ name: 't3-1', managesWorkflows: true }] } };
    assert.deepEqual(sessionScopes(release, pods, [], []), [files, read, settings]);
    assert.deepEqual(sessionScopes(set, pods, [], []), []);
  });
});
