# DSBs github CI/CD actions
Collection of DSB custom github actions for CI/CD.

## File index
```
ci-cd/
├───build-docker-image              --> Build, tag and push docker image
├───build-maven-project             --> Configure Java and build maven project
├───build-nodejs-project            --> Configure Node.js and build node project
├───build-python-project            --> Configure Python and build python project
├───build-spring-boot-image         --> Build spring boot OCI image with labels and tags
├───collect-build-envs              --> Collect build output from previous steps stored as workflow artifacts
├───comment-on-pr                   --> Add/update PR comment
├───configure-maven-settings        --> Create maven user settings (settings.xml)
├───create-app-vars-matrix          --> Create build/deploy vars for one or more DSB apps
├───create-build-envs               --> Create common DSB CI/CD variables
├───delete-pr-images-from-acr       --> Delete ephemeral PR image repository from ACR
├───deploy-to-ephemeral             --> Deploy DSB app to ephemeral environment
├───deploy-to-static                --> Deploy DSB app to static environment
├───notify-internal-status          --> Send status update to internal API
├───prune-images-from-acr           --> Prune images from ACR
├───prune-maven-artifacts-in-repo   --> Prune maven artifacts from GitHub packages
├───require-build-envs              --> Test DSB build environment variables for non-zero values
└───teardown-pr-environment         --> Tear down ephemeral PR environment in AKS
```

## Usage and doc

These actions are used by the CI/CD workflow(s) in [./workflows](../workflows). For example usage see their usage in those workflows.

For documentation refer to the `description` section of each specific actions as well as comments within their definition.

### Permissions

The calling workflow must grant the following permissions:

```yaml
permissions:
  contents: read        # required for actions/checkout
  pull-requests: write  # required for commenting on PRs
  actions: write        # required to be able to delete GitHub caches in the calling repo
  checks: write         # required for publish-unit-test-result-action
  packages: write       # required for maven deploy to GitHub Packages
  id-token: write       # required for GitHub artifact attestation (OIDC token)
  attestations: write   # required for writing build provenance attestations
  security-events: write # required for uploading CodeQL and detekt SARIF results
  code-quality: write   # required for uploading code coverage
```

Alternatively, `permissions: write-all` can be used as a shorthand which covers all of the above.

### Artifact attestation

Build provenance and SBOM attestations are automatically created using [`actions/attest`](https://github.com/actions/attest):

- **Docker images** (via `build-docker-image` and `build-spring-boot-image`) — build provenance attestation is pushed to the container registry as an OCI referrer. If an SBOM is provided by the upstream build step, a CycloneDX SBOM attestation is also pushed to the registry.
- **Maven artifacts** (via `build-maven-project`) — build provenance and CycloneDX SBOM attestations are stored on GitHub's attestation API, linked to the artifact's SHA-256 digest. The SBOM is also passed to the downstream Docker image build for image-level attestation.
- **npm projects** (via `build-nodejs-project`) — a CycloneDX SBOM is generated and passed to the downstream Docker image build, where it is attested against the image digest.

Attestations are created for both PR/snapshot and release builds.

#### Verification

```bash
# Docker images — build provenance
gh attestation verify oci://<registry>/<repo>/<image>:<tag> --owner dsb-norge

# Docker images — SBOM
gh attestation verify oci://<registry>/<repo>/<image>:<tag> --owner dsb-norge --predicate-type "https://cyclonedx.org/bom"

# Maven artifacts (downloaded from GitHub Packages)
gh attestation verify <artifact.jar> --owner dsb-norge
```

#### Self-hosted runner network requirements

Artifact attestation requires outbound HTTPS (443) access to Sigstore endpoints from the runner. These are not documented by GitHub but are defined in the [`@actions/attest` source code](https://github.com/actions/toolkit/blob/main/packages/attest/src/endpoints.ts):

| Endpoint | Purpose |
|----------|---------|
| `fulcio.githubapp.com` | Signing certificate issuance (private repos) |
| `timestamp.githubapp.com` | Timestamp authority (private repos) |
| `fulcio.sigstore.dev` | Signing certificate issuance (public repos) |
| `rekor.sigstore.dev` | Transparency log (public repos) |

### npm package firewall

All npm packages, in `build-nodejs-project` and in the Playwright image build, are fetched through [GitHub package firewall](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/protecting-endpoints-with-package-firewall) for enterprise `dsb-no`, authenticated with `github.token`. The firewall enforces the enterprise policies (malware, vulnerabilities, cooldown for new versions, etc.).

- Runners need outbound HTTPS (443) to `package-firewall.githubapp.com`.
- npm dependencies are not cached: a restored `~/.npm` would serve packages without asking the firewall.
- There are no private npm packages, so no npm token is used. Keep it that way: npmjs is for public packages only.
- A blocked package fails the build with `403 ... blocked by security policy`. The npm log links to a bypass request; usually the fix is to update the dependency instead.
- `package-lock.json` may only resolve packages from `registry.npmjs.org` (fetched through the firewall) or from `file:` paths in the repo. Any other host, such as a CDN tarball or a git dependency, fails `build-nodejs-project` before `npm ci`. A package published outside npm (e.g. SheetJS `xlsx` on `cdn.sheetjs.com`) is vendored: commit the tarball and depend on `file:vendor/<name>.tgz`.

### Code scanning (CodeQL)

CodeQL runs as part of the build for `spring-boot` (java-kotlin), `vue` (javascript-typescript), `python` and `maven-library` apps, with the `code-quality` query suite on top of the security queries. Maven-based apps with Kotlin sources additionally get [detekt](https://detekt.dev/) findings uploaded to code scanning, see [detekt](#detekt).

In `ci-cd-gitops.yml` the Java/Kotlin analysis of `spring-boot` apps runs in its own `codeql` job, in parallel with `build-deploy`, rather than tracing the regular build. That job calls `build-maven-project` with `build-only: true`, which runs `clean package -DskipTests` (keeping `maven-build-project-arguments`) and skips test reporting, artifact deploy, attestation and SBOM. The regular build and its tests thus run without the tracer, and the analysis is off the critical path. The `codeql` job is not part of `ci-cd-conclusion`, so it never blocks a build.

#### Kotlin version guard

Java/Kotlin analysis uses `build-mode: manual`, which means CodeQL's tracer injects itself into `kotlinc` during the Maven build it follows. When the project's Kotlin version is newer than the installed CodeQL bundle supports, the extractor throws before compilation:

```
com.semmle.extractor.java.interceptors.KotlinInterceptor$KotlinVersionTooRecentError:
  Kotlin version 2.4.20 is too recent. CodeQL currently supports versions below 2.4.20
```

That failure lands in the Maven build step, so `continue-on-error` on the CodeQL steps does not contain it — the whole build and deploy fails. `build-maven-project` therefore compares the project's Kotlin version against the extractors the installed bundle ships (`2_codeql-kotlin-guard.ts`) and sets `CODEQL_EXTRACTOR_JAVA_AGENT_DISABLE_KOTLIN=true` when CodeQL cannot handle it. The build then proceeds, Java code is still analyzed, and Kotlin analysis resumes by itself once a CodeQL bundle with support for that Kotlin version is released. The guard logs a warning when it kicks in, and never fails the build itself.

#### detekt

detekt runs for every `spring-boot` and `maven-library` app that contains Kotlin sources (`*.kt` outside `target`/`build`), in `ci-cd/run-detekt`:

- When the app has a `detekt.yml` in its `application-source-path`, that config is used.
- Otherwise the DSB default config [`run-detekt/detekt-default.yml`](run-detekt/detekt-default.yml) is used. It is tuned for Spring Boot services (constructor injection, controllers with many endpoints, guard clauses), turns off pure formatting rules (line length, wildcard imports, trailing newline) and only lists deviations from detekt's defaults.

Either config is applied on top of detekt's own default config (`--build-upon-default-config`). To start from the DSB defaults and adjust them, copy `detekt-default.yml` into the app as `detekt.yml`. Findings are uploaded to code scanning and never fail the build.

### Code coverage

`spring-boot` and `maven-library` apps upload their test coverage to [GitHub code coverage](https://docs.github.com/en/code-security/how-tos/maintain-quality-code/set-up-code-coverage), which shows coverage of changed lines on pull requests. `ci-cd/upload-code-coverage` picks up every JaCoCo XML report the Maven build left below `application-source-path` (`**/target/**/jacoco*.xml`), merges them (a line is covered when any report covers it, so separate unit and integration test reports are fine) and converts the result to Cobertura XML, the only format GitHub accepts.

Requirements for coverage to show up:

- The pom runs `jacoco-maven-plugin` with the `prepare-agent` and `report` goals, so the build writes `target/site/jacoco/jacoco.xml`. Without a report the step is skipped.
- The calling workflow grants `code-quality: write` (included in `permissions: write-all`).
- Code coverage is enabled for the repository in its Code Quality settings.
- The runner has the GitHub CLI (`gh`) and `python3`, which `actions/upload-code-coverage` uses.

Uploads are best effort: a missing permission or a disabled setting produces an error annotation, not a failed build.

Note that on pull requests the build runs on the merge commit, while GitHub maps coverage onto the PR head commit. Line numbers only differ for files the base branch changed after the PR branched off, where coverage of a few lines may be shown off by some lines.

#### Opting out per application

Set any of these on an app in `apps` to skip the corresponding analysis for it. Both the YAML boolean and the quoted string `"false"` are accepted:

| Flag | Skips |
|------|-------|
| `codeql-enabled: false` | CodeQL init and analysis, and with it detekt, whose findings are uploaded to code scanning through `codeql-action/upload-sarif` |
| `detekt-enabled: false` | detekt only |
| `coverage-enabled: false` | Code coverage upload |

```yaml
apps: |
  - application-name: my-app
    codeql-enabled: false
```

The values are normalized to real booleans by `create-build-envs` and default to `true`, so the workflows can test them directly in an `if:` expression. That matters: an app var that is not set reads as `null`, and GitHub casts both `null` and boolean `false` to `0` when comparing, which makes `!= false` impossible to express correctly.

### Static environments

On a push to the default branch, `ci-cd-gitops.yml` deploys every app to the environments in its `static-deploy-environments`, which it defaults to `dev, test`, by a pull request in the GitOps repo for each, see [ci-cd-gitops.yml](#ci-cd-gitopsyml-the-cicd-workflow-for-app-repos).

#### Keeping an app out of them

Set `static-deploy-skip: true` on an app in `apps` to leave it out. The app is still built, its image pushed and the commit tagged with its version, but no static environment is bumped to it, so each keeps the version it runs. Both the YAML boolean and the quoted string `"true"` are accepted; `create-build-envs` normalizes the value to a boolean that defaults to `false`. When every app in the run is left out, nothing is bumped.

```yaml
apps: |
  - application-name: my-app
    static-deploy-skip: true
    pr-deploy-skip: true
```

- A missing value or a string containing only whitespace and commas in `static-deploy-environments` falls back to `dev, test`.
- A non-empty list is used without adding the default environments, but `static-deploy-skip: true` always wins and leaves the app out of every static environment.
- To stop PR environments too, also set `pr-deploy-skip: true`, as above. It must be the YAML boolean, and no image is built for the app on pull requests then, unless `pr-image-build` is set (below).

### PR images for a PR environment elsewhere

An app with `pr-deploy-skip: true` gets no PR environment in dev and, by default, no image on pull requests. Set `pr-image-build: true` as well to build and push its PR image anyway, for a caller that deploys the pull request somewhere else. Both the YAML boolean and the quoted string `"true"` are accepted; it defaults to `false`, and changes nothing for an app without `pr-deploy-skip`, whose image is built anyway.

```yaml
apps: |
  - application-name: my-app
    static-deploy-skip: true
    pr-deploy-skip: true
    pr-image-build: true
```

On a pull request that is not closed, the `pr-images` job lists what was pushed, and `ci-cd-gitops.yml` gives it to the caller as outputs:

| Output | Value |
| --- | --- |
| `applications-version` | The version every app in the run is built as, which is also the tag of its images: `pr-<number>-<date>.<seconds>` on a pull request |
| `pr-images` | JSON object `{"<application-name>": {"image": "<registry>/<repo>/<app>-pr-<number>", "tag": "<version>"}}`, one entry per app with changes whose PR image was built; `{}` when there is none, empty when the job did not run |

An app without changes gets no new image and is left out; the caller deploys the version it already runs. The PR images are deleted from the registry when the pull request closes, as before.

```yaml
jobs:
  ci-cd:
    uses: dsb-norge/github-actions/.github/workflows/ci-cd-gitops.yml@v4
    # ...
  pr-environment:
    needs: ci-cd
    if: github.event_name == 'pull_request' && github.event.action != 'closed'
    # ... reads ${{ needs.ci-cd.outputs.pr-images }}
```

### ci-cd-gitops.yml: the CI/CD workflow for app repos

`.github/workflows/ci-cd-gitops.yml` is the CI/CD workflow for app repos. It deploys through the GitOps repo `dsb-norge/azure-kubernetes-ikt-app-platform-apps-config`, laid out `apps/<app>/<env>/`, for the envs `dev`, `test` and `prod`.

```yaml
jobs:
  ci-cd:
    uses: dsb-norge/github-actions/.github/workflows/ci-cd-gitops.yml@v4
    secrets: inherit
    permissions: write-all
    with:
      apps: |
        - application-name: my-app
```

- **Each app's directories are checked on every run.** `create-matrix` asks the GitOps repo whether it has `apps/<application-name>/<env>/` on its default branch, for `dev`, `test` and `prod`, and logs the answer per app. It reads the repo with a token from the org's CI/CD App, scoped to that repo.
  - Any answer from GitHub other than the directory or "not found" fails the run.
  - An app name that can't be a directory there fails the run too.
- **Static environments.** On a push or a manual run, an app with no `static-deploy-environments` (including a value empty after trimming) gets `dev, test`; a non-empty explicit list is used as written. `static-deploy-skip: true` wins and excludes the app from every static environment. Each env is bumped by pull request in the GitOps repo, in the job `bump-new-gitops-repo`, one matrix entry per app and env.
  - **A missing directory fails the run.** When an env the app deploys to has no `apps/<app>/<env>/` in the GitOps repo, the run fails with an error per app and env: `<app>: static environment '<env>' has no directory apps/<app>/<env>/ in dsb-norge/azure-kubernetes-ikt-app-platform-apps-config. Have it created there, or leave '<env>' out of the app's 'static-deploy-environments'.` This holds for every env of an explicit list, and for `dev` of the default list. A name that is not `dev`, `test` or `prod` (such as `Dev`, or `dev test` without a comma) fails the same way. The check runs only when deploying is allowed from the calling branch, so a run that deploys nothing never fails on it.
    - On a push or manual run of the default branch, it fails `create-matrix`, before anything is built or pushed.
    - On a run from another branch that may deploy (`static-deploy-from-default-branch-only: false`), it fails `deploy-to-static`, after the build but before anything is bumped or the commit tagged. That check also guards the default branch, with the same errors.
    - Pull requests are not checked; they deploy to no static environment.
  - **The one exception: a defaulted `test`.** When `test` comes from the default list and `apps/<app>/test/` does not exist, a push or manual run warns, names the app, and skips test. Test will deploy once that directory exists; set `static-deploy-environments: dev` to silence the warning.
  - The branch `bump/<app>/<env>` is reset to the GitOps repo's `main`, with one commit that changes only `apps/<app>/<env>/tag.yaml`, the tag on the line marked `# replaced-by-auto-bumper` set to the build's version. It is force-pushed, a pull request is opened if none is open, and auto-merge (rebase) is enabled, so it merges itself once the repo's checks pass. A newer build's bump replaces an older one's on the same branch.
  - When the GitOps repo's `main` holds that version already, nothing is pushed and no pull request is opened. A bump pull request already open for that app and env is left as it is: a build never closes one.
  - A build never bumps back. A version older than the one the GitOps repo's `main` holds, or than the one an open bump pull request for that app and env holds, changes nothing, and the job succeeds with a warning naming both versions. Versions are compared as `<yyyy>.<mm>.<dd>.<n>`, part by part as numbers; one of another form is compared with nothing and bumped. The versions come from the build runner's clock, so a change of the runner's clock or time zone can make a newer build look older: the warning is how that shows.
  - One bump of an app's env runs at a time in a repo (`concurrency`, never cancelled in progress); a newer run's bump waits for the running one and replaces an older one still waiting. The replaced job ends cancelled, so `ci-cd-conclusion` fails and the older run shows red, although nothing went wrong: the newer run bumps in its place. **The caller's builds of its default branch must run one at a time**: give the calling workflow a `concurrency` group for pushes to that branch.
  - Which envs a build bumps is decided from the workflow's `dev, test` default or an explicit `static-deploy-environments`, then `static-deploy-skip`, the check of the app's directories, and deploying only from the default branch unless `static-deploy-from-default-branch-only: false`.
  - It runs as the org's CI/CD App (`ORG_CICD_APP_*`), with a token scoped to the GitOps repo, `contents: write` and `pull_requests: write`; not as `GITHUB_TOKEN`, since the GitOps repo's required checks don't run on events made with it. The App's commit and pull request are its bot user's.
  - The bump is the action `bump` that the job uses, which also makes the GitOps repo's "Bump version" pull requests, so every bump pull request there has one shape. Test's bumps use the action at the reconciler's `main` and every other env's at its `release` (the reconciler's two channels), so a change to the bump reaches test first and dev and prod only once released. It needs the runner's `python3`, 3.12 or later, and nothing installed.
  - The job's result counts in `ci-cd-conclusion`.
  - The job runs with `permissions: {}`: it takes none of the caller's `GITHUB_TOKEN` permissions, using only the App's token.
  - **A green run doesn't mean the env is deployed.** The job succeeds once the pull request is open and set to merge itself. It merges only when the GitOps repo's checks pass, and it may wait on them, or stay open when auto-merge is refused (the job then warns). Argo CD deploys the version once the pull request has merged.
  - **A failure in `deploy-to-static` skips every bump of that run.** The job needs `deploy-to-static`, so when that job fails, for a missing directory or anything else, no env is bumped by that run.
- **PR environments.** Each app without `pr-deploy-skip: true` and with `apps/<app>/dev/` in the GitOps repo gets its PR environment in dev, through the reusable workflow `pr-environment.yml` in `dsb-infra/entra-id-terraform-ikt-app-platform-app-registrations`, at its `release` branch, the reconciler's released code, in the job `pr-environment-dev`.
  - An app without `pr-deploy-skip: true` whose `apps/<app>/dev/` is missing gets none, and the pull request's run warns: `<app>: no PR environment in dev, as dsb-norge/azure-kubernetes-ikt-app-platform-apps-config has no apps/<app>/dev/. It gets one once that directory exists, or set 'pr-deploy-skip: true' to silence this warning.` The run does not fail for it.
  - The app's PR image is built as before.
  - The PR environment is derived from the app's config in the GitOps repo.
  - When the GitOps repo has a branch named as the pull request's head branch, the PR environment reads its config from that branch, else from the GitOps repo's default branch; the run logs which. Any answer from GitHub other than the branch or "not found" fails the run. The branch is not looked up for a pull request from a fork, which always reads the default branch, nor on close, since a teardown reads no config.
  - The job runs after `pr-images`, on `opened`, `synchronize`, `reopened` and `closed`. It passes `apps` (those apps, by name), `images` (`pr-images`, cut down to them), `pr-number` and `config-ref` (the config branch, or empty), and on `closed` it tears the PR environment down.
  - **One app's failed build leaves out that app alone.** The build job of each such app records its success at its end, as an artifact `pr-built-<version>-<app>`; when the pull request has PR environments in dev, `pr-images` runs when some builds failed too, reads those markers through the API (the caller's `actions` permission covers it; a failed read is tried three times), and lists for this job only the apps that built. The job deploys those, with their images; an app whose build failed keeps the PR environment it has, if any. When no app built, the job doesn't run. On `closed` it tears down every listed app, whatever the builds. `ci-cd-conclusion` still fails the run for the failed build, and the output `pr-images` is set only when every build succeeded, as before.
  - A repo with no app in a PR environment in dev uploads no marker and reads none, and `pr-images` runs only when every build succeeded, as before.
  - Pull requests opened by `dependabot[bot]` or `renovate[bot]` get none, whoever pushes to or closes them. The job's result counts in `ci-cd-conclusion`.
  - On close, the job tears down only the apps it lists then. An app that left the list while the pull request was open, by gaining `pr-deploy-skip: true` or leaving `apps`, keeps its PR environment until the GitOps repo's nightly sweep, which removes the PR environments of closed pull requests by what each one records.
- **Fields of `apps` that nothing reads any more** are accepted, so no caller breaks. A push to the default branch writes one notice that names each such field with the apps that set it; pull requests, manual runs and other branches get none, since most callers still set some of them. The fields: `app-config-repo`, `pr-deploy-additional-helm-values`, `pr-deploy-aks-cluster-name`, `pr-deploy-aks-resource-group`, `pr-deploy-aks-creds-tenant-id`, `pr-deploy-aks-creds-subscription-id`, `pr-deploy-aks-creds-service-principal-id`, `pr-deploy-app-config-branch`, `pr-deploy-argo-applications-url`, `pr-deploy-comment-additional-text`, `pr-deploy-comment-prefix`, `pr-deploy-k8s-application-name` and `pr-deploy-k8s-namespace`. They configured deploys through another config repo and PR environments this workflow deployed itself.
- **`pr-environments` is retired.** It took `test`, for PR environments in test, which has none any more. Any non-empty value fails the run with "test has no PR environments any more": leave the input out. It stays declared, so a caller still passing it gets that message rather than a run GitHub refuses when it starts.
- **The workflow's inputs and outputs only grow.** Callers pin `@v4`, and GitHub checks a called workflow's inputs when every run starts, so an input is never removed or renamed: one that falls out of use stays declared, documented as ignored or retired. The same holds for the fields of `apps`: those nothing reads any more stay accepted, and a push to the default branch notes them, as above.
- **The caller** must be a private repository of the enterprise, grant `id-token: write`, `contents: read` and `pull-requests: write` (`write-all` covers them), and pass `secrets: inherit`.
  - GitHub reads every called workflow, and checks its access and permissions, when a run starts and before any job's `if`. So this holds for every caller of `ci-cd-gitops.yml`, whether or not any of its apps has a PR environment through `pr-environment.yml`.
  - The same private repo's action `bump` is fetched only when a job uses it, with the same access.
- **The org's CI/CD App** signs in by its client ID: every token in this workflow comes from `vars.ORG_CICD_APP_CLIENT_ID`, with `vars.ORG_CICD_APP_INSTALLATION_ID` and `secrets.ORG_CICD_APP_PRIVATE_KEY`, through `get-github-app-installation-token`'s `github-app-client-id`. Only two jobs take a token: `create-matrix`, to read the GitOps repo, and `bump-new-gitops-repo`, to write it.
- **The Azure identities this workflow signs in as** (ACR push and delete) must trust this workflow file.

#### The `apps` input

Specification of the applications to build and deploy: a YAML list, passed as a string, since GitHub requires workflow inputs to be strings.

**Required field:**

- **`application-name`** - string. It must be a name the GitOps repo can have a directory for: lowercase letters, digits and `-`, starting and ending with a letter or digit.

**Semi-optional fields:**

- **`application-type`** - string. Optional when the type can be detected from a file in `application-source-path`, checked in this order:
  - `pom.xml` → `spring-boot`
  - `package.json` → `vue`
  - `pyproject.toml` → `python`
  - `deno.json` or `deno.jsonc` → `deno`

  `maven-library` is never detected; it is set explicitly, for `ci-cd-build-deploy-maven-lib.yml`.
- **`application-description`** - string. Optional when the detected source file has a description: `<project><description>` in `pom.xml`, `"description"` in `package.json`, `deno.json` or `deno.jsonc`, or `[project] description` in `pyproject.toml`.

**Other optional fields** have defaults that work out of the box. For the fields and their defaults, see `inputs` of the [create-build-envs](create-build-envs/action.yml) action. The fields that shaped deploys through another config repo and the PR environments this workflow deployed itself (`app-config-repo` and most `pr-deploy-*` fields) are ignored, as described above; `pr-deploy-skip` and `pr-image-build` still apply.

The secrets and variables the caller must have available are listed at the top of [ci-cd-gitops.yml](../.github/workflows/ci-cd-gitops.yml).

A repo with one spring-boot backend under `./backend` and one Vue frontend under `./frontend` would save this as `.github/workflows/ci-cd.yml`:

```yaml
name: "CI/CD"

on:
  push:
    branches:
      - main
  pull_request:
    branches:
      - main
    types: [opened, synchronize, reopened, closed]
  workflow_dispatch:

# One run at a time per branch or tag: the deploy of the default branch needs it.
concurrency: ${{ github.workflow }}-${{ github.ref }}

jobs:
  ci-cd:
    uses: dsb-norge/github-actions/.github/workflows/ci-cd-gitops.yml@v4
    secrets: inherit
    permissions: write-all
    with:
      apps: |
        - application-name: my-backend-app
          application-source-path: ./backend
        - application-name: my-frontend
          application-source-path: ./frontend
```

Most of the defaults of `create-build-envs` can be overridden per app. To build the backend above with a specific Java version:

```yaml
jobs:
  ci-cd:
    # ...
    with:
      apps: |
        - application-name: my-backend-app
          application-source-path: ./backend
          java-version: '21'
```

### Browser tests

`.github/workflows/browser-tests.yml` is a reusable workflow of its own that runs a repo's own browser tests, e.g. Playwright. It is no part of the CI/CD workflows: a repo that wants it calls it from a workflow of its own, and that workflow's events decide when the tests run, on a pull request, on a schedule or by hand.

```yaml
name: "Browser tests"

on:
  schedule:
    - cron: "0 2 * * *"
  workflow_dispatch:

permissions:
  contents: read
  id-token: write
  packages: read

jobs:
  browser-tests:
    uses: dsb-norge/github-actions/.github/workflows/browser-tests.yml@v4
    secrets: inherit
    with:
      script: e2e/run-in-ci.sh
      java-version: "25"
      nodejs-version: "24"
      artifacts: |
        e2e/playwright-report
        backend/target/browser-tests-backend.log
```

- **The script does the work.** `script` is the path, in the calling repo, of a Bash script. It installs, builds and starts what the tests need, and runs them. The job runs it with `bash`, from the root of the repo, and fails when it exits with anything but 0. A path that is not a file in the repo fails the job before anything else.
- **What the job gives the script:**
  - A login to the image registry with pull rights, so that what the script starts can pull DSB's images, e.g. the database image.
  - With `java-version`: that Java (Temurin), and Maven settings that read the org's packages, as a build gets them in the CI/CD workflows.
  - With `nodejs-version`: that Node.js, with npm pointed at the package firewall, as a build gets it. `build-nodejs-project`'s check of where `package-lock.json` resolves from is not made.
  - Nothing else is installed. The script installs the browser itself, e.g. `npx playwright install --with-deps chromium`.
- **What is kept.** `artifacts` lists files and directories, one path or glob per line, from the root of the repo. They are uploaded as the artifact `browser-tests`, kept for 7 days, also when the job fails. A path with nothing in it is skipped.
- **The runner** is `runs-on`, by default `builder-app-platform-ghr-ubuntu-large`, which is fresh for every job: the script cleans up nothing.
- **The job has 45 minutes,** then it is cancelled.
- **The caller** grants `contents: read`, `id-token: write` and `packages: read`, and passes `secrets: inherit`, for the org's packages reader.
- **The Azure identity this workflow signs in as** (ACR pull, `ORG_ACR_PULL_SERVICE_PRINCIPAL_ID`) must trust this workflow file by name: without a federated credential for it, the step "Login to Azure" fails.
- **The script is the calling repo's own code.** It runs logged in to the registry as an identity of its own with pull rights, not as the one a build pushes images as, in a job with `id-token: write`. Called on a pull request, it is the pull request's code; called on a schedule, the default branch's. Of the caller's secrets it is given the packages reader alone, beside the job's own token.
- **Tests that reach nothing outside the job** are the ones this is made for: the job has no access to any env, and gives the script no secret of the app's.

## Maintenance

### Development

How you test changes before merging depends on what you've touched. In both cases the caller repo's workflow points at your **branch name** (not a tag) so each new commit you push is automatically picked up on the next CI run.

#### Scenario A: workflow-only changes (`.github/workflows/*.yml`)

If your change only touches the reusable workflows themselves and not the underlying `ci-cd/*` actions, no rewriting is needed inside this repo.

1. Push your changes to a feature branch (e.g. `my-feature-branch`).
2. In the calling repo, change the `uses:` ref of the reusable workflow from `@v4` to your branch name:

   ```yaml
   jobs:
     ci-cd:
       # TODO revert to '@v4'
       uses: dsb-norge/github-actions/.github/workflows/ci-cd-gitops.yml@my-feature-branch
   ```
3. Push the change in the calling repo and let CI run. Iterate by pushing new commits on your feature branch — the next CI run in the calling repo picks them up automatically.
4. Before merging your PR here, the calling repo reverts `@my-feature-branch` back to `@v4`.

#### Scenario B: changes that also touch `ci-cd/*` actions or `get-github-app-installation-token`

The reusable workflows' internal `uses: dsb-norge/github-actions/ci-cd/*@v4` references will still resolve to the **stable `@v4`** tag — so your action changes won't be picked up by callers unless you also rewrite those internal refs in your branch.

1. In your branch, rewrite every internal `@v4` ref to point at your branch name. Replace regex pattern for VSCode:
   - Find: `(^\s*)((- ){0,1}uses: dsb-norge/github-actions/.*@)v4`
   - Replace: `$1# TODO revert to @v4\n$1$2my-feature-branch`
2. Commit and push.
3. Point the calling repo at your branch name (as in Scenario A) and iterate.
4. **Before merging**, revert all internal `@my-feature-branch` refs back to `@v4`. Replace regex pattern for VSCode:
   - Find: `(^\s*# TODO revert to @v4\n)(^\s*)((- )?uses: dsb-norge/github-actions/.*@)my-feature-branch`
   - Replace: `$2$3v4`

#### Optional: pin to a movable tag instead of a branch

For scenarios where you want snapshot semantics — multiple people testing the same commit simultaneously, or freezing your test target while you iterate on something else — create a movable tag and reference `@my-feature` in place of the branch name:

```bash
git tag -f -a 'my-feature'
git push -f origin 'refs/tags/my-feature'
```

Move the tag with the same commands after each new commit. Delete when done:

```bash
git tag --delete 'my-feature'
git push --delete origin 'my-feature'
```

For solo iterative testing, branch-pinning is enough.

### Release

After merge to main use tags to release.

#### Minor release

Ex. for smaller backwards compatible changes. Add a new minor version tag (e.g. `v4.5`) with a description of the changes and amend the description to the major version tag.

Example for release `v4.5`:
```bash
git checkout origin/main
git pull origin main
# review latest release tag to determine which is the next one
git tag --sort=-creatordate | head -n 5
# output changes since last release
git log v4..HEAD --pretty=format:"%s"
git tag -a 'v4.5'
# you are prompted for the tag annotation (change description)
git tag -f -a 'v4'
# you are prompted for the tag annotation, amend the change description
git push -f origin 'refs/tags/v4.5'
git push -f origin 'refs/tags/v4'
```

**Note:** If you are having problems pulling main after a release, try to force fetch the tags: `git fetch --tags -f`.

#### Major release

Same as minor release except that the major version tag is a new one. I.e. we do not need to force tag/push.

Example for release `v5`:
```bash
git checkout origin/main
git pull origin main
# review latest release tag to determine which is the next one
git tag --sort=-creatordate | head -n 5
# output changes since last release
git log v4..HEAD --pretty=format:"%s"
git tag -a 'v5.0'
# you are prompted for the tag annotation (change description)
git tag -a 'v5'
# you are prompted for the tag annotation
git push -f origin 'refs/tags/v5.0'
git push -f origin 'refs/tags/v5'
```

**Note:** If you are having problems pulling main after a release, try to force fetch the tags: `git fetch --tags -f`.


#### Un-release (move major tag back)

In case of trouble where a fix takes long time to develop, this is how to rollback the major tag to the previous minor release.

Example un-release `v4.5` and revert to `v4.4`:
```bash
git checkout origin/main
git pull origin main

moveTag='v4'
moveToTag='v4.4'
moveToHash=$(git rev-parse --verify ${moveToTag})

git push origin "refs/tags/${moveTag}"      # delete the old tag remotely
git tag -fa ${moveTag} ${moveToHash}        # move tag locally
git push -f origin "refs/tags/${moveTag}"   # push the updated tag remotely

```

**Note:** If you are having problems pulling main after a release, try to force fetch the tags: `git fetch --tags -f`.

## CI/CD Workflow Diagram

The following flowchart shows the jobs of `ci-cd-gitops.yml`, their main steps and their dependencies (`needs`). `gitops-envs` is the per app and env answer of `create-matrix` whether the GitOps repo has `apps/<app>/<env>/`, see [ci-cd-gitops.yml](#ci-cd-gitopsyml-the-cicd-workflow-for-app-repos).

```mermaid
flowchart TD
    start([Start Workflow])

    subgraph createMatrixJob["create-matrix"]
        createMatrix["create-app-vars-matrix"]
        gitopsEnvs["Check: each app's directories in the GitOps repo"]
        codeqlMatrix["CodeQL build matrix"]
        missingEarly(["Fail: an env without its directory (push or manual run of the default branch)"])
        createMatrix --> gitopsEnvs --> codeqlMatrix
        gitopsEnvs -- "a directory missing" --> missingEarly
    end

    subgraph buildDeployJob["build-deploy (matrix)"]
        createEnvs["create-build-envs"]
        cacheRestore["dependencies-cache-restore"]
        appTypeCheck{App Type?}
        mavenBuild["build-maven-project, upload-code-coverage, run-detekt"]
        mavenDockerBuild["build-spring-boot-image"]
        npmBuild["build-nodejs-project"]
        pythonBuild["build-python-project"]
        dockerBuild["build-docker-image"]
        cacheSave["Prune own artifacts, save dependencies cache"]
        eventTypeCheck{Event Type?}
        builtMarker["Record: the build succeeded (PR environment in dev)"]
        deletePR["delete-pr-images-from-acr, delete-pr-github-caches"]
        pruneImages["prune-images-from-acr"]

        createEnvs --> cacheRestore --> appTypeCheck
        appTypeCheck -- "spring-boot" --> mavenBuild --> mavenDockerBuild
        appTypeCheck -- "vue" --> npmBuild --> dockerBuild
        appTypeCheck -- "python" --> pythonBuild --> dockerBuild
        appTypeCheck -- "deno" --> dockerBuild
        mavenDockerBuild --> cacheSave
        dockerBuild --> cacheSave
        cacheSave --> eventTypeCheck
        eventTypeCheck -- "PR" --> builtMarker
        eventTypeCheck -- "PR closed" --> deletePR
        eventTypeCheck -- "push/manual" --> pruneImages
    end

    subgraph codeqlJob["codeql (matrix, spring-boot apps)"]
        codeqlInit["codeql-action/init"]
        codeqlBuild["build-maven-project (build-only)"]
        codeqlAnalyze["codeql-action/analyze"]
        codeqlInit --> codeqlBuild --> codeqlAnalyze
    end

    subgraph deployStaticJob["deploy-to-static (push/manual)"]
        collectEnvs["collect-build-envs"]
        deployCheck["deploy-multiple-to-static-is-allowed"]
        skipFilter["List the bumps, leaving out apps with static-deploy-skip"]
        missingDir(["Fail: an env without its directory (guard, for other branches)"])
        versionTag["Add Git Version Tag"]
        collectEnvs --> deployCheck -- "allowed" --> skipFilter
        skipFilter -- "every directory present" --> versionTag
        skipFilter -- "a directory missing" --> missingDir
    end

    subgraph bumpJob["bump-new-gitops-repo (matrix, one per app and env)"]
        bump["bump: tag.yaml by pull request, auto-merge"]
    end

    subgraph prImagesJob["pr-images (PR, not closed)"]
        prCollectEnvs["collect-build-envs"]
        prBuilt["List the apps whose build succeeded"]
        prImagesList["List the images pushed for the pull request"]
        prCollectEnvs --> prBuilt --> prImagesList
    end

    subgraph prEnvJob["pr-environment-dev (PR, apps with a dev directory)"]
        prEnv["pr-environment.yml (called workflow): deploy, or tear down on close"]
    end

    subgraph pruneMavenJob["prune-maven-artifacts (push/manual, or PR closed)"]
        pruneArtifacts["prune-maven-artifacts-in-repo"]
    end

    conclusion([ci-cd-conclusion])

    start --> createMatrixJob
    createMatrixJob --> buildDeployJob
    createMatrixJob -- "codeql-has-apps" --> codeqlJob
    buildDeployJob --> deployStaticJob
    deployStaticJob -- "bumps" --> bumpJob
    buildDeployJob --> prImagesJob
    prImagesJob --> prEnvJob
    buildDeployJob --> pruneMavenJob
    createMatrixJob --> conclusion
    buildDeployJob --> conclusion
    deployStaticJob --> conclusion
    bumpJob --> conclusion
    prImagesJob --> conclusion
    prEnvJob --> conclusion
    pruneMavenJob --> conclusion
```

`deploy-to-static`, `pr-images`, `pr-environment-dev` and `prune-maven-artifacts` also need `create-matrix`; those arrows are left out to keep the chart readable. `codeql` is not part of `ci-cd-conclusion`, so it never blocks a build. On a closed pull request, `pr-environment-dev` runs without `pr-images`, to tear down.
