// The operator's CustomResourceDefinitions, in deploy/install.yaml.
// Their schemas follow what src/reconcile.ts reads; change both together.
local group = 't3code.derfred.com';

local string(description=null) = { type: 'string' } + (if description == null then {} else { description: description });
local enum(values, default=null, description=null) =
  string(description) { enum: values } + (if default == null then {} else { default: default });
// An object t3 defines: passed through to it as it is.
local opaque(description) = { type: 'object', description: description, 'x-kubernetes-preserve-unknown-fields': true };

// metav1.LabelSelector, as src/selector.ts implements it.
local labelSelector(description) = {
  type: 'object',
  description: description,
  properties: {
    matchLabels: { type: 'object', additionalProperties: { type: 'string' } },
    matchExpressions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'operator'],
        properties: {
          key: string(),
          operator: enum(['In', 'NotIn', 'Exists', 'DoesNotExist']),
          values: { type: 'array', items: string() },
        },
      },
    },
  },
};

// A namespaced kind at v1alpha1 with a status subresource. `spec` is the
// spec's schema; status is the operator's own and not validated.
local crd(kind, spec, columns) = {
  local plural = std.asciiLower(kind) + 's',
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: { name: plural + '.' + group },
  spec: {
    group: group,
    names: {
      kind: kind,
      listKind: kind + 'List',
      plural: plural,
      singular: std.asciiLower(kind),
    },
    scope: 'Namespaced',
    versions: [{
      name: 'v1alpha1',
      served: true,
      storage: true,
      subresources: { status: {} },
      additionalPrinterColumns: columns + [
        { name: 'Phase', type: 'string', jsonPath: '.status.phase' },
        { name: 'Age', type: 'date', jsonPath: '.metadata.creationTimestamp' },
      ],
      schema: {
        openAPIV3Schema: {
          type: 'object',
          required: ['spec'],
          properties: {
            spec: spec { type: 'object' },
            status: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
          },
        },
      },
    }],
  },
};

local task = {
  type: 'object',
  required: ['prompt', 'schedule', 'modelSelection', 'runtimeMode'],
  properties: {
    prompt: string(),
    title: string('Default "<project>: <task>".'),
    enabled: { type: 'boolean', default: true },
    schedule: opaque("t3's schedule: {type: interval, everyMs} | {type: fixed_time, timeOfDay, weekdays?} | {type: once, runAt} | {type: webhook, ...}."),
    modelSelection: opaque('{instanceId, model, options?}, e.g. {instanceId: claudeAgent, model: claude-haiku-5-5}: the instance as t3 names it (its built-in ones are claudeAgent and codex).'),
    runtimeMode: enum(['approval-required', 'auto-accept-edits', 'auto', 'full-access']),
    interactionMode: enum(['default', 'plan'], default='default'),
    threadMode: enum(['new_thread', 'continue', 'fresh_session']),
    workspaceStrategy: opaque('Default {type: root}. Or {type: worktree, baseRef, branch?, startFromOrigin?, repositories?: [{path}]}.'),
    placement: enum(
      ['One', 'EachEnvironment'],
      default='One',
      description='One: a single environment holds the task, and keeps it across pod restarts. EachEnvironment: every one does, so it runs once per environment.',
    ),
    environmentSetSelector: labelSelector("Narrows the project's environmentSetSelector. Default {}: no narrowing."),
  },
};

{
  environmentSets: crd(
    'T3EnvironmentSet',
    {
      required: ['statefulSet'],
      properties: {
        statefulSet: string('The StatefulSet whose pods are this set’s environments.'),
        auth: {
          type: 'object',
          description: 'How the operator authenticates to t3 on these pods. See README.md, Auth.',
          default: {},
          properties: {
            mode: enum(
              ['File', 'Session'],
              default='File',
              description='File: the token in the operator’s token file for this StatefulSet, which the pods accept through `t3 serve --auth-token-file` (the derfred/t3code fork). Session: each pod issues the operator a token with `t3 auth session issue`, run in it through pods/exec (any t3; the operator needs the pods/exec Role).',
            ),
            container: string('For Session, and for links: the container t3 runs in. Default t3.'),
            ttl: string('Session only: how long a token lives, such as 7d (s, m, h or d). Renewed halfway. Default 7d.') { pattern: '^[1-9][0-9]*[smhd]$' },
          },
        },
        worktreeCleanup: {
          type: 'object',
          description: "t3's server-wide worktree cleanup rule on every environment of the set, for each project there without a rule of its own. Absent: left alone, or cleared if the operator set it before. See README.md, Worktree cleanup.",
          required: ['mode'],
          'x-kubernetes-validations': [{
            rule: "self.mode == 'Custom' || !has(self.rules)",
            message: 'rules apply only to mode Custom',
          }],
          properties: {
            mode: enum(['Off', 'Custom'], description='Off: no worktree is removed. Custom: removed by rules.'),
            rules: {
              type: 'object',
              description: 'Custom only. A worktree goes when any rule applies; keepWhen says which local changes keep it anyway. Each rule left out is off.',
              properties: {
                keepWhen: enum(
                  ['any-local-files', 'uncommitted-changes', 'tracked-changes'],
                  default='uncommitted-changes',
                  description='Which local changes keep a worktree that a rule would remove: any local files, uncommitted changes, or edited tracked files.',
                ),
                afterDays: { type: 'integer', minimum: 1, maximum: 3650, description: 'Remove a worktree once its thread has been inactive this many days.' },
                settledAfterDays: { type: 'integer', minimum: 0, maximum: 3650, description: 'Remove a worktree this many days after its thread settles. 0: at the next cleanup.' },
                onMerge: { type: 'boolean', description: 'Remove a worktree whose pull request is merged and whose commits are in the default branch.' },
                onDelete: { type: 'boolean', description: 'Remove a worktree when its thread is deleted.' },
                unchanged: { type: 'boolean', description: 'Remove a worktree with no commits beyond the default branch.' },
              },
            },
          },
        },
        linkUrl: string('Where other environments reach this set’s, for links to them: {pod} becomes the pod’s name, as in https://{pod}.example.ts.net. t3 takes plain http only for *.ts.net names and loopback. Absent: no set can link to this one. See README.md, Links.') { pattern: '^https?://[^/?#@]+/?$' },
        links: {
          type: 'array',
          maxItems: 64,
          description: 'Links from every environment of this set to those of others, so agents here can work there (t3’s linked environments). One way. Needs the pods/exec Role. Removing an entry removes its links. See README.md, Links.',
          items: {
            type: 'object',
            'x-kubernetes-validations': [
              {
                rule: 'has(self.environmentSetSelector) != has(self.url)',
                message: 'give exactly one of environmentSetSelector and url',
              },
              {
                rule: 'has(self.url) == has(self.tokenFile)',
                message: 'url needs tokenFile, and only url has one',
              },
            ],
            properties: {
              url: string('Instead of environmentSetSelector: one environment outside the cluster, by its https address, as the operator and these pods reach it. Needs tokenFile.') { pattern: '^https://[^/?#@]+/?$' },
              tokenFile: string('For url: the name (not the content) of the file in the operator’s link token directory that holds a session token of that environment, with access:write and the scopes the access takes. See README.md, Links.') { pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' },
              environmentSetSelector: labelSelector('T3EnvironmentSets to link to, among those with a linkUrl. {}: all of them, and this set’s own other pods if it has one. The first entry that selects a set decides its access.'),
              access: enum(
                ['read-only', 'approval-required', 'auto-accept-edits', 'auto', 'full-access'],
                default='approval-required',
                description='What agents here may do there: read-only, or the broadest runtime mode.',
              ),
            },
          },
        },
      },
    },
    [
      { name: 'StatefulSet', type: 'string', jsonPath: '.spec.statefulSet' },
      { name: 'Auth', type: 'string', jsonPath: '.spec.auth.mode' },
      { name: 'Worktree Cleanup', type: 'string', jsonPath: '.spec.worktreeCleanup.mode', priority: 1 },
    ],
  ),

  projects: crd(
    'T3Project',
    {
      'x-kubernetes-validations': [{
        rule: 'has(self.repository) != has(self.repositories)',
        message: 'give exactly one of repository and repositories',
      }],
      properties: {
        repository: string('Clone URL. The project folder is its checkout. Or repositories, for a project of several.'),
        repositories: {
          type: 'object',
          description: "A project of several repositories, by name, instead of repository: the project folder is a plain folder, and t3 finds the repositories in it on its own. Each is cloned once and then left as it is: a changed url isn't cloned again, and a removed one stays on disk.",
          minProperties: 1,
          additionalProperties: {
            type: 'object',
            required: ['url'],
            properties: {
              url: string('Clone URL.'),
              path: string("Where to clone it. Relative: inside the project folder, at most two levels down (t3 looks no deeper). Absolute, outside the project folder: tracked in the project as a folder of its own. Default: the repository's name."),
            },
          },
        },
        path: string('The project folder in the pod. Default /workspace/<name>.') { pattern: '^/' },
        title: string('Project title in t3. Default <name>.'),
        environmentSetSelector: labelSelector('T3EnvironmentSets to place the project on, on every one of their environments. Default {}: all of them.') { default: {} },
        project: opaque('Fields of t3 project.update: defaultModelSelection, defaultThreadEnvMode, autoPull, scripts, projectIcon, pinned, archived.'),
        settings: opaque("The project's whole set of t3 setting overrides (projectSettingsOverrides). Absent: left alone, or cleared if the operator set it before."),
        deletionPolicy: enum(
          ['Archive', 'Delete', 'Retain'],
          default='Archive',
          description='When the project is deleted, or leaves an environment: Archive keeps threads and files; Delete removes the project and all its threads; Retain leaves it as it is. Its tasks are removed in every case, and the checkout stays on disk.',
        ),
        tasks: {
          type: 'object',
          description: 't3 scheduled tasks of this project, by name. t3 runs them; the operator only places their definitions.',
          additionalProperties: task,
        },
      },
    },
    [{ name: 'Repository', type: 'string', jsonPath: '.spec.repository' }],
  ),

  workflows: crd(
    'T3Workflow',
    {
      description: 'A t3 workflow file, k8s-<name>.ts in the workflows folder of the T3 home, placed on the environments of the T3EnvironmentSets it selects. t3 runs it; the operator turns t3’s workflows on where it places one. See README.md, Workflows.',
      'x-kubernetes-validations': [
        { rule: 'has(self.source) != has(self.sourceFrom)', message: 'set exactly one of source and sourceFrom' },
      ],
      properties: {
        source: string('The workflow file’s contents: TypeScript, as t3’s workflows folder takes it.'),
        sourceFrom: {
          type: 'object',
          description: 'Where to read the file’s contents instead: a key of a ConfigMap in this namespace. A change to the ConfigMap reaches the environments without one to the T3Workflow.',
          required: ['configMapKeyRef'],
          properties: {
            configMapKeyRef: {
              type: 'object',
              required: ['name', 'key'],
              properties: { name: string(), key: string() },
            },
          },
        },
        environmentSetSelector: labelSelector('T3EnvironmentSets whose environments may hold the workflow. Default {}: all of them.') { default: {} },
        placement: enum(
          ['One', 'EachEnvironment'],
          default='One',
          description='One: a single environment holds the workflow, and keeps it across pod restarts: its runs, schedules and hook URLs live there. EachEnvironment: every one does, and its triggers fire on each.',
        ),
        projects: {
          type: 'array',
          description: 'T3Projects that must be Ready on an environment before the workflow is placed there: those its agent steps work in.',
          items: string(),
        },
        deletionPolicy: enum(
          ['Delete', 'Retain'],
          default='Delete',
          description='When the T3Workflow is deleted: Delete removes the file from its environments, once runs of the versions it defines have ended (t3 refuses before); Retain leaves it.',
        ),
      },
    },
    [
      { name: 'Placement', type: 'string', jsonPath: '.spec.placement' },
      { name: 'Ready', type: 'string', jsonPath: '.status.conditions[?(@.type=="Ready")].status' },
    ],
  ),
}
