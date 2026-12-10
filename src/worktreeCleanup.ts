// T3EnvironmentSet spec.worktreeCleanup: the server-wide worktree cleanup
// rule (t3's `worktreeCleanup` setting) on every environment of the set. t3
// applies it to every project there that has no rule of its own (a
// T3Project's spec.settings.worktreeCleanup, or one set in the UI), and runs
// the cleanup itself, every hour.
//
// Ownership as for a T3Project's settings: with the field present the set is
// the source of truth and an edit in the UI is undone at the next pass;
// without it the setting is left alone, unless the operator set it before,
// when it is cleared (null: back to the rules under Settings → Storage).

import { canonical } from './reconcile.ts';
import type { T3 } from './t3.ts';

export type WorktreeKeepWhen = 'any-local-files' | 'uncommitted-changes' | 'tracked-changes';

export interface WorktreeCleanupSpec {
  readonly mode: 'Off' | 'Custom';
  readonly rules?: {
    readonly keepWhen?: WorktreeKeepWhen;
    readonly afterDays?: number | null;
    readonly settledAfterDays?: number | null;
    readonly onMerge?: boolean;
    readonly onDelete?: boolean;
    readonly unchanged?: boolean;
  };
}

// t3's value for the spec. Every rule is spelled out: t3 merges a custom
// patch into the rules it has, so a rule the spec leaves out would otherwise
// keep whatever the UI last set.
export function t3WorktreeCleanup(spec: WorktreeCleanupSpec): unknown {
  if (spec.mode === 'Off') return { mode: 'off' };
  const r = spec.rules ?? {};
  return {
    mode: 'custom',
    rules: {
      worktreeKeepWhen: r.keepWhen ?? 'uncommitted-changes',
      worktreeAfterDays: r.afterDays ?? null,
      worktreeSettledAfterDays: r.settledAfterDays ?? null,
      worktreeOnMerge: r.onMerge ?? false,
      worktreeOnDelete: r.onDelete ?? false,
      worktreeUnchanged: r.unchanged ?? false,
    },
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));

// Brings one ready environment's setting in line. `managed` says whether the
// operator set it before; the result, whether it manages it now.
export async function syncWorktreeCleanup(
  t3: T3,
  spec: WorktreeCleanupSpec | undefined,
  managed: boolean,
): Promise<boolean> {
  if (spec === undefined && !managed) return false;
  const desired = spec === undefined ? null : t3WorktreeCleanup(spec);
  const config: any = await t3.call('server.getConfig', {});
  if (!same(config?.settings?.worktreeCleanup, desired)) {
    await t3.call('server.updateSettings', { patch: { worktreeCleanup: desired } });
  }
  return spec !== undefined;
}
