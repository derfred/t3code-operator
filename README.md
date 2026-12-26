# t3code-operator

A Kubernetes operator for [T3 Code](https://github.com/pingdotgg/t3code) environments:

- **Projects**: it creates/updates the projects on every pod. You only connect to the pod once and the operator ensures it contains current clones. Using an `environmentSetSelector` you can control the placement.
- **Readiness**: pods (optionally) declare the readiness gate `t3code.derfred.com/content-ready` and become Ready only once all projects placed on them are present.
- **Tasks**: manage scheduled tasks via the kubernetes manifest.
- **Workflows**: put t3 workflow files on the pods from a `T3Workflow`, inline or from a ConfigMap (so from git), and turn t3's workflows on where they go.
- **Links**: link the environments of one set to another's, so agents on one can work on the other.
- **Failed clones**: broken git urls show up as `Error` in the environment's entry.

The pods are managed by a StatefulSet, not the operator. Design and trade-offs: [docs/design.md](docs/design.md).

## Try it locally

With Docker, [kind](https://kind.sigs.k8s.io), kubectl and helm:

```sh
examples/quickstart/quickstart.sh
```

One command: a kind cluster, the t3 image built from source
([`examples/t3-image`](examples/t3-image/Dockerfile): t3 from the fork, Claude Code, uv), the
operator, one t3 pod ([`t3.yaml`](examples/quickstart/t3.yaml)), and a project
it clones there ([`project.yaml`](examples/quickstart/project.yaml)). The API
token comes from the [External Secrets Operator](https://external-secrets.io),
which rotates it every 5 minutes ([`tokens.yaml`](examples/quickstart/tokens.yaml)). It ends
with a link to open t3 on localhost; `--delete` removes it all. `examples/t3-image/Dockerfile` is also the place to start your own image.

## Install

```sh
kubectl apply -f https://raw.githubusercontent.com/derfred/t3code-operator/v0.3.1/deploy/install.yaml
```

The manifest [`deploy/install.yaml`](deploy/install.yaml) sets up the
namespace `t3code`, the three CustomResourceDefinitions, and the operator
(ServiceAccount, Role, RoleBinding, Deployment). How the operator authenticates to the t3 pods is chosen per set (see [Auth](#auth)): with `File`, the default, it needs a token for each StatefulSet in Secret `t3code-operator-tokens`; with `Session`, it needs `session-auth.yaml` applied as well, as do [Links](#links).

For more customizability use the jsonnet library.  Vendor it at a release tag with jsonnet-bundler (`jb install github.com/derfred/t3code-operator/deploy/jsonnet@v0.3.1`), then:

```jsonnet
local operator = import 't3code-operator/main.libsonnet';
local cfg = operator.config {
  namespace: 'agents',
  // Optional: a Secret per StatefulSet instead of t3code-operator-tokens.
  // tokens: [{ statefulSet: 't3code-team', secret: 't3code-api-token-team' }],
};
operator.crds + operator.objects(cfg)
```

`crds` are cluster-scoped and must exist before anything using their kinds is
applied. `objects(cfg)` is the ServiceAccount, Role, RoleBinding and
Deployment in `cfg.namespace`; `rules` is the Role's rules on their own.
`config` documents every field; the default image is the release's own.

### Example

An environment set with two pods with their own home & workspace volumes. Also a project at the specified repository is automatically created on the pods, even if they are scaled or recreated later.

```yaml
apiVersion: t3code.derfred.com/v1alpha1
kind: T3EnvironmentSet
metadata:
  name: team
  namespace: t3code
  labels: { tier: team }
spec:
  statefulSet: t3code-team          # its pods are this set's environments, see below
  # auth:                           # see Auth
  #   mode: File                    # File (default) | Session
  # worktreeCleanup:                # see Worktree cleanup
  #   mode: Custom                  # Off | Custom
  #   rules: { afterDays: 14, onMerge: true }
  # linkUrl: https://{pod}.example.ts.net   # see Links
  # links:
  #   - environmentSetSelector: { matchLabels: { tier: team } }
---
apiVersion: t3code.derfred.com/v1alpha1
kind: T3Project
metadata:
  name: my-app
  namespace: t3code
spec:
  repository: https://github.com/example/my-app.git
  environmentSetSelector:           # a LabelSelector; {} (the default) = every set
    matchLabels: { tier: team }
  # path: /workspace/my-app         # default /workspace/<name>
  project:                          # t3 project.update fields
    defaultThreadEnvMode: worktree
    autoPull: true
  settings:                         # the project's t3 setting overrides, as a whole
    branchNamePrefix: agent/
  # deletionPolicy: Archive         # Archive | Delete | Retain
  tasks:
    dependencies:                   # a t3 scheduled task; t3 runs it
      prompt: Check for outdated dependencies and open a PR for any that are behind.
      schedule: { type: fixed_time, timeOfDay: "03:00", weekdays: [1, 2, 3, 4, 5] }
      modelSelection: { instanceId: claudeAgent, model: claude-haiku-5-5 }  # t3's instance id, not the driver's name
      runtimeMode: full-access
      # placement: One              # One | EachEnvironment
```

This requires a stateful set definition like this one:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: t3code-team
  namespace: t3code
spec:
  clusterIP: None                   # the StatefulSet's headless Service
  publishNotReadyAddresses: true    # reach pods while the operator holds their readiness
  selector: { app: t3code-team }
  ports: [{ name: http, port: 3773 }]
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: t3code-team
  namespace: t3code
spec:
  serviceName: t3code-team
  replicas: 2
  podManagementPolicy: Parallel
  selector:
    matchLabels: { app: t3code-team }
  template:
    metadata:
      labels: { app: t3code-team }
    spec:
      readinessGates:               # Optional: Ready once the operator has put the projects in place
        - conditionType: t3code.derfred.com/content-ready
      securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, runAsNonRoot: true }
      containers:
        - name: t3
          image: ghcr.io/derfred/t3code:2026.11.13-2 # Use your own image here, see examples/t3-image/Dockerfile
          # On all addresses, so the operator reaches it on the pod's IP.
          command: [t3, serve, --host, 0.0.0.0, --port, "3773"]
          env:
            - name: T3CODE_AUTH_TOKEN_FILE
              value: /etc/t3code/api/token
          ports: [{ name: http, containerPort: 3773 }]
          readinessProbe: { tcpSocket: { port: 3773 } }   # / needs auth: probe the port
          volumeMounts:
            - { name: api-token, mountPath: /etc/t3code/api, readOnly: true }
            - { name: home, mountPath: /home/node }      # t3's data: threads, settings
            - { name: workspace, mountPath: /workspace }  # the checkouts
      volumes:
        - name: api-token
          secret: { secretName: t3code-team-api-token }
  volumeClaimTemplates:
    - metadata: { name: home }
      spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 5Gi } } }
    - metadata: { name: workspace }
      spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 20Gi } } }
```

`kubectl -n t3code get t3projects,t3workflows,t3environmentsets` shows where everything
stands; each resource's status lists every environment with its phase
(`Waiting`, `Cloning`, `Ready`, `Error`) and message.

### Several repositories in one project

Since t3 0.1.12, a project can cover several repositories: t3 finds every
repository inside the project folder on its own (one level down, or two
through a plain folder such as `apps/`), and a thread can work in all of
them. Give `repositories` instead of `repository`, and the project folder is
a plain folder with each repository cloned into it:

```yaml
apiVersion: t3code.derfred.com/v1alpha1
kind: T3Project
metadata:
  name: shop
  namespace: t3code
spec:
  repositories:                     # instead of repository; by name
    api:
      url: https://github.com/example/shop-api.git     # cloned to /workspace/shop/api
    web:
      url: https://github.com/example/shop-web.git
      path: apps/web                # relative: inside the project folder, at most two levels down
    design-system:
      url: https://github.com/example/design-system.git
      path: /workspace/design-system  # absolute, outside it: tracked in the project
```

- **Cloning:** each repository is cloned once, by t3 (`sourceControl.cloneRepository`,
  with t3's own credentials, as for `repository`). The environment is
  `Cloning`, and holds its readiness gate, until all of them are there. Files
  already in a repository's folder are kept as they are.
- **Status:** each environment's entry lists its `repositories`, each with a
  `phase` and `message`. A failed clone is an `Error`, retried every 5
  minutes, or at once after its `url` changes.
- **Folders outside the project folder** are added to the project as tracked
  folders (Settings → Projects → Repositories in t3). The operator adds and
  removes only its own, so folders added in t3 stay.
- **Changing or removing a repository** leaves its files alone: a changed
  `url` isn't cloned again, and a removed repository stays on disk (and in the
  project, if it is inside the project folder: delete it, or list it under
  `ignoreRepositories` in the project's `t3.json`). A removed one outside the
  project folder is untracked.
- **Worktree threads** get a worktree of every repository (of none, above
  eight, until you choose); a task names the ones it wants in
  `workspaceStrategy`: `{type: worktree, baseRef: main, repositories: [{path: /workspace/shop/api}]}`.

## Worktree cleanup

t3 removes worktrees by rules it checks every hour: Settings → Storage →
Cleanup in the app. A T3EnvironmentSet's `worktreeCleanup` sets that rule on
each of its pods, for every project there without a rule of its own:

```yaml
apiVersion: t3code.derfred.com/v1alpha1
kind: T3EnvironmentSet
metadata:
  name: team
  namespace: t3code
spec:
  statefulSet: t3code-team
  worktreeCleanup:
    mode: Custom                    # Off: no worktree is removed | Custom: by rules
    rules:                          # each rule left out is off
      afterDays: 14                 # its thread inactive this many days
      settledAfterDays: 2           # this many days after its thread settles (0: at the next cleanup)
      onMerge: true                 # its pull request merged, its commits in the default branch
      onDelete: true                # its thread deleted
      unchanged: false              # no commits beyond the default branch
      keepWhen: uncommitted-changes # kept anyway with: any-local-files | uncommitted-changes (default) | tracked-changes
```

- **Ownership.** With `worktreeCleanup` present the set owns the rule, and an
  edit in the app is undone on the next pass. Without it the rule is left
  alone. If the operator set it before, it clears it, and the pods fall back
  to the rules under Settings → Storage.
- **Per project.** A project's own rule wins: a T3Project sets one in
  `spec.settings.worktreeCleanup`, in t3's spelling (`{mode: custom, rules:
  {worktreeAfterDays: 3, worktreeOnMerge: true}}`). That one goes to every
  environment the project is on.
- **Status.** Each environment where the operator set the rule has
  `managesWorktreeCleanup: true`. A rule t3 refuses turns the set `Degraded`,
  with t3's reason in the environment's `message`.

## Links

A [linked environment](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#link-another-environment)
is another t3 that agents can start, message and hand over threads on. A
T3EnvironmentSet's `links` link each of its pods to the pods of the sets it
selects. Tested with t3 0.1.17.

```yaml
apiVersion: t3code.derfred.com/v1alpha1
kind: T3EnvironmentSet
metadata:
  name: team
  namespace: t3code
  labels: { tier: team }
spec:
  statefulSet: t3code-team
  linkUrl: https://{pod}.example.ts.net   # where the others reach these pods; {pod} is the pod's name
  links:
    - environmentSetSelector:             # the sets to link to; {} = every set with a linkUrl
        matchLabels: { tier: team }       # this one's own other pods too, if it matches
      access: full-access                 # read-only | approval-required (default) | auto-accept-edits | auto | full-access
```

To link to an environment **outside the cluster**, such as the t3 on your
laptop, give its address and a token instead of a selector:

```yaml
  links:
    - url: https://laptop.example.ts.net
      tokenFile: laptop                   # a key of Secret t3code-operator-link-tokens
      access: approval-required
```

The operator can't exec there, so it asks t3 for each pairing code over HTTP,
with a session token you issue on that machine:

```sh
t3 auth session issue --token-only --ttl 365d --label t3code-operator \
  --scope access:write --scope orchestration:read --scope orchestration:operate > token
kubectl -n t3code create secret generic t3code-operator-link-tokens --from-file=laptop=token
rm token
```

`read-only` doesn't need `orchestration:operate`; `full-access` also needs
`settings:write` and `source-control:write`.

- **Guard the token.** Whatever the link's `access`, its holder can start
  agents on that machine in any mode. Only the operator mounts it, not the
  linking pods. Revoke it there under Settings → Sharing & access.
- **Both must reach the `url`:** the operator to make the link, the linking
  pods to use it. https only.
- **A machine that is off** leaves its links `Waiting`, not `Error`.
- **An expired token** breaks no link that is in use, only making and renewing
  them. A replaced Secret needs no restart. In jsonnet, `linkTokens` takes a
  Secret per token instead.

For links of both kinds:

- **One way.** `links` is what agents *here* may do *there*. For both ways,
  both sets need it. The first entry that selects a set decides its access.
- **Only sets with a `linkUrl` can be linked to.** t3 takes plain http only
  for `*.ts.net` names and loopback. The pods must be able to reach each
  other there: the operator opens no network policy and adds no DNS name.
- **`full-access` is no boundary:** agents there and here can then do the same
  things. Leave out sets that must stay apart.
- **Needs pods/exec**, whatever the set's auth mode: apply `session-auth.yaml`
  ([Auth](#session-each-pod-issues-the-operator-a-token)). The operator has the
  target make a pairing code (`t3 auth pairing create`, one use, 5 minutes)
  and the source link with it (`t3 environment link`). The code is an argument
  of the exec, so it shows up in the API server's audit log if you keep one.
- **Upkeep.** The operator looks at the links every few minutes, and makes
  again what is missing, expired, or has another access or address, as well as
  a link to a pod that came back on a fresh volume. t3's links last 30 days and
  are extended by use; an unused one is renewed a week before its end.
- **Removing** an entry, a `linkUrl` or a target set unlinks, and ends the
  session on the other side if it answers. Deleting the *linking* set leaves
  its links: remove its `links` first. Links made by hand are left alone,
  unless `links` asks for the same one.
- **Revoking** a link in the target's Settings → Sharing & access doesn't
  stick or show: the operator sees that the target answers, not that it
  refuses the link. Remove it from `links` instead. To repair one revoked by
  accident, run `t3 environment unlink` on the linking pod; the operator links
  again.
- **Status.** `status.links` has each link's `phase` (`Linked`, `Waiting` for
  a pod or machine that is away, `Error`) and `message`. An `Error` turns the set
  `Degraded`; it doesn't hold readiness.

## Workflows

A [t3 workflow](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md)
is a TypeScript file that t3 runs durably: agents, schedules, webhooks, issue
and pull request triggers, and questions to you. A `T3Workflow` puts one file,
`k8s-<name>.ts`, into the workflows folder of the pods it selects, and turns
t3's workflows (a Labs setting, off by default) on there. Needs t3 0.1.12 or
later.

```yaml
apiVersion: t3code.derfred.com/v1alpha1
kind: T3Workflow
metadata:
  name: bug-triage
  namespace: t3code
spec:
  sourceFrom:                       # or `source: |` with the file inline
    configMapKeyRef: { name: workflow-bug-triage, key: bug-triage.ts }
  environmentSetSelector:           # default {}: every set
    matchLabels: { tier: team }
  placement: One                    # One (default) | EachEnvironment
  projects: [my-app]                # placed only where these T3Projects are Ready
  # deletionPolicy: Delete          # Delete (default) | Retain
```

Refer to projects by their folder (`project: "/workspace/my-app"`): it is the
same on every pod, where the project ID is not.

- **`placement: One`** keeps the file on one pod, across restarts. A
  workflow's runs, schedules and webhook URLs live in that pod's database, so
  a workflow with triggers belongs on one pod. `EachEnvironment` puts it on
  every pod, and its triggers fire on each.
- **Updates.** The operator saves the file wherever it is missing or differs,
  so an edit in the t3 app is undone on the next pass. t3 checks the file
  first: a file that doesn't load, or that drops a version while runs of it
  are open, is refused, and the pod keeps the file it had. The T3Workflow is
  then `Degraded`, with t3's reason, until the file is fixed or the runs end.
  So to change a live workflow, add `version: 2` beside `version: 1` in the
  file, and drop `version: 1` once `activeRuns` is 0.
- **Deletion** removes the file (unless `deletionPolicy: Retain`), once the
  workflow's runs have ended: until then t3 refuses, and the T3Workflow waits
  as `Deleting`. Where the operator turned workflows on and no file is left,
  it turns them off again.
- **Status** has a `Ready` condition, for `kubectl wait --for=condition=Ready`
  and Flux's health checks, and per pod what t3 loaded (`name@version`), its
  problems, `activeRuns`, and `needsYou` (open questions and paused runs).
- **Runs** are started, answered, resumed and cancelled in t3: the app's
  Workflows page, `kubectl exec <pod> -c t3 -- t3 workflow …`, or the
  workflow's own triggers.

### From git, with Flux

Keep the script next to the manifests and have kustomize make the ConfigMap.
The operator watches ConfigMaps, so a merged change reaches the pod within a
second of Flux applying it:

```yaml
# kustomization.yaml, beside bug-triage.ts and bug-triage.yaml (the T3Workflow)
namespace: t3code
resources: [bug-triage.yaml]
configMapGenerator:
  - name: workflow-bug-triage
    files: [bug-triage.ts]
generatorOptions:
  disableNameSuffixHash: true   # the T3Workflow names the ConfigMap as it is
```

The same works from a repository of its own: a Flux `GitRepository` for it,
and a `Kustomization` pointing at its path, with `wait: true` so a file t3
refuses fails the Kustomization.

## Auth

The operator calls t3's API with a bearer token. Each `T3EnvironmentSet`
chooses where that token comes from, with `spec.auth`:

```yaml
spec:
  statefulSet: t3code-team
  auth:
    mode: File          # File (the default) | Session
    # Session only:
    container: t3       # the container t3 runs in (default t3); also for Links
    ttl: 7d             # each token's life: s, m, h or d (default 7d)
```

`kubectl -n t3code get t3environmentsets` shows each set's mode. Switching a
set from one mode to the other takes effect on the next pass.

### `File`: a token you choose, with a t3 that reads it from a file

The fork
[derfred/t3code](https://github.com/derfred/t3code/tree/feat/server-auth-token-file)
adds `t3 serve --auth-token-file FILE` (or `T3CODE_AUTH_TOKEN_FILE`): t3
accepts the token in that file, any string of at least 32 characters, and
re-reads it when it changes. The image `ghcr.io/derfred/t3code`, used in the
[Example](#example), has it. The operator reads its copy from a file named
after the StatefulSet, which `install.yaml` mounts from the keys of Secret
`t3code-operator-tokens`. Generate a token and give it to both sides, the pods
and the operator:

```sh
openssl rand -hex 32 > token
kubectl -n t3code create secret generic t3code-team-api-token --from-file=token=token
kubectl -n t3code create secret generic t3code-operator-tokens --from-file=t3code-team=token
rm token
```

Every pod of the set accepts the same token, so any number of replicas works,
and rotating is replacing both Secrets: neither t3 nor the operator needs a
restart. A Secret per set keeps a pod that reads its own token from reaching
any other set.

To have tokens generated and rotated for you, use the
[External Secrets Operator](https://external-secrets.io): a `Password`
generator and an `ExternalSecret` with a `refreshInterval` write a fresh token
into `t3code-operator-tokens`, and the pods mount their key of that same
Secret, so both sides always read the same token.
[`examples/quickstart/tokens.yaml`](examples/quickstart/tokens.yaml) rotates
every 5 minutes. The kubelet updates each pod's mounted copy on its own
schedule, from seconds to a few minutes. When t3 refuses a token, the operator
reads the file again and retries once; if the pod hasn't caught up yet, it
tries again on its next pass. Rotate less often where that matters.

With several StatefulSets, `t3code-operator-tokens` holds one key per
StatefulSet (`--from-file` once for each). A set whose token is missing shows
up as an `Error` in its projects' status, and the rest go on.

### `Session`: each pod issues the operator a token

Works with any T3 Code, such as `t3` from npm (as in
[`e2e/t3.Dockerfile`](e2e/t3.Dockerfile)): no fork and no Secret. The operator
execs into each pod's t3 container and runs `t3 auth session issue`, which
needs no running server. It keeps the token in memory:

- **One token per pod.** t3 signs it with a key in the pod's data directory
  (`~/.t3`), so only that pod accepts it. Any number of replicas works.
- **Scopes follow the environment set.** Each pass combines the permissions
  required by the resources selecting that set and by pending cleanup on its
  pods. The same scopes apply to every pod in the set, even for a workflow
  placed on just one. An idle set needs no token.
- **Renewed when scopes change**, halfway through its `ttl`, for a recreated
  pod, or when t3 refuses it (a replaced data directory). The operator revokes
  superseded sessions under its subject `t3code-operator` and retires its last
  session when no work remains. Revocation waits for running multi-repository
  clones on that pod to finish. Switching a set back to `File` leaves its last
  tokens until they expire, or until `t3 auth session revoke`.

| Managed resource | Scopes used |
|---|---|
| Project and its scheduled tasks | `orchestration:read`, `orchestration:operate`, `source-control:write` |
| Single-repository project (`spec.repository`) | Also `filesystem:read` to check the checkout |
| Project settings or scripts | Also `settings:write` |
| Environment set worktree cleanup | `orchestration:read`, `settings:write` |
| Links from another set to this one | `orchestration:read` |
| Workflow | `orchestration:read`, `settings:write`, `filesystem:read`, `terminal:operate` |

Only saving and deleting workflow files requires `terminal:operate`. Those
files are executable code. Anyone who can create a matching `T3Workflow`
can cause the operator to request that permission on the set.

The StatefulSet needs neither `T3CODE_AUTH_TOKEN_FILE` nor the `api-token`
volume. The operator needs the right to exec into pods, which `install.yaml`
leaves out. Apply it from the same release as `install.yaml`:

```sh
kubectl apply -f https://raw.githubusercontent.com/derfred/t3code-operator/v0.3.1/deploy/session-auth.yaml
```

([`deploy/session-auth.yaml`](deploy/session-auth.yaml); with the jsonnet
library, add `operator.sessionAuth(cfg)`.) Exec can't be granted per pod, so
this reaches **every pod in the namespace**, the operator's own included.
That's less than it sounds for the t3 pods, whose API with a `File` token
already includes running terminals in them. For anything else that runs in
the namespace, it is new. Keep the t3 pods and the operator in a namespace of
their own. Without the Role, every environment of a `Session` set is `Error`
with the API server's `forbidden` message.

## Configuration

By environment variable, which the Deployment sets: `NAMESPACE` (required),
`T3CODE_API_TOKEN_DIR` (required; one token file per StatefulSet, named after
it), `T3CODE_PORT` (3773), `RESYNC_INTERVAL_SECONDS` (300),
`CLONING_POLL_SECONDS` (5).

## Development

No dependencies: Node 24 runs the TypeScript in `src/` directly.

```sh
npm test       # unit tests
npm run e2e    # end-to-end; needs Docker and openssl
npm run render # deploy/install.yaml from deploy/jsonnet; needs jsonnet (or $JSONNET)
```

`deploy/install.yaml` is generated: change
`deploy/jsonnet` (the CRDs' schemas in `crds.libsonnet` follow what
`src/reconcile.ts` reads), then `npm run render`. `npm run render -- --check`
fails on a stale render, and on `deploy/jsonnet/version.json` disagreeing with
`package.json`.

CI (`.github/workflows/test.yaml`) runs all three checks on every push and
pull request.

The end-to-end test (`e2e/run.ts`) runs the **production image**, built from
the checkout, against a fake Kubernetes API server (`e2e/fake-apiserver.ts`:
HTTPS, watches, merge and strategic-merge patches, the status subresource,
finalizers) and a t3 server in Docker. The operator container gets exactly
what a cluster would give it: `KUBERNETES_SERVICE_HOST`/`PORT`, a
service-account token and CA at `/var/run/secrets/kubernetes.io/serviceaccount`,
and the t3 token file; nothing in the operator knows it's a test. The fake
API server answers exec over WebSocket with `docker exec` in the t3
container. The scenario creates a set, its StatefulSet and pod, and a project
with a task through the API, then checks t3 itself: the clone, project fields,
overrides, the task, the readiness gate, a spec change arriving through the
watch within seconds, and no writes once settled. It then switches the set to
`Session` auth and breaks the token file. A spec change still arrives, through
a token the pod issued, and a recreated pod gets a new token with the old one
revoked. Adding and removing a workflow grants and then drops `terminal:operate`.
The test also covers a failed clone, archive and cleanup on deletion, and
revocation of the final session.

```sh
npm run e2e -- --operator-image ghcr.io/derfred/t3code-operator:0.3.1   # a released image
npm run e2e -- --t3-image ghcr.io/derfred/t3code:2026.11.13              # another t3 build
```

Without Docker, `--operator process --t3-url URL --t3-token TOKEN --remote
REPO --workspace DIR` runs `src/main.ts` as a process against a t3 you already
have. The operator reads its service-account token from the standard path, so
that mode needs one there, as inside a pod. Exec runs `t3` on the PATH there:
set `T3CODE_HOME` to that t3's data directory.
