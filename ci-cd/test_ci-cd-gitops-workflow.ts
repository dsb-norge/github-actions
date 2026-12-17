import { parseYaml } from 'common/deps.ts'
import { join } from 'common/deps.ts'
import { assert, assertEquals, assertStringIncludes } from 'common/test_deps.ts'

interface WorkflowStep {
  id?: string
  run?: string
  uses?: string
  with?: Record<string, unknown>
}

interface WorkflowJob {
  steps?: WorkflowStep[]
  needs?: string | string[]
  if?: string
  uses?: string
  secrets?: unknown
  permissions?: Record<string, string>
  with?: Record<string, unknown>
  outputs?: Record<string, string>
}

interface Workflow {
  env?: Record<string, string>
  on: { workflow_call: { inputs: Record<string, { required?: boolean; default?: unknown }> } }
  jobs: Record<string, WorkflowJob>
}

interface ActionDefinition {
  inputs: Record<string, { default?: unknown }>
}

interface CommandResult {
  success: boolean
  output: string
  stdout: string
  stderr: string
  ghCalls: string[]
}

const gitopsWorkflowPath = '../.github/workflows/ci-cd-gitops.yml'
const createBuildEnvsActionPath = './create-build-envs/action.yml'

async function readWorkflow(path: string): Promise<Workflow> {
  return parseYaml(await Deno.readTextFile(path)) as Workflow
}

function getStep(workflow: Workflow, jobName: string, stepId: string): WorkflowStep {
  const step = workflow.jobs[jobName]?.steps?.find((candidate) => candidate.id === stepId)
  assert(step, `Expected step '${stepId}' in job '${jobName}'`)
  return step
}

// The fake gh answers a request for repos/<repo>/git/ref/heads/<branch> from gitRefs, keyed by <branch> as it
// stands in the path: the value is what 'gh api --jq .ref' prints, or, when it starts with 'HTTP ', the status of a
// failed request. A branch not in it is not found. A request for a run's artifacts prints the names in the env's
// FAKE_ARTIFACTS, one per line, as 'gh api --jq .artifacts[].name' does; with FAKE_ARTIFACTS_FAIL, an answer such as
// 'HTTP 502', it fails, the first FAKE_ARTIFACTS_FAIL_TIMES times if set, else every time. Any
// other request is a directory of the GitOps repo, but for test of the apps in missingTestApps and for dev of
// those in missingDevApps.
async function runStepRaw(
  run: string,
  environment: Record<string, string>,
  missingTestApps: string[] = [],
  gitRefs: Record<string, string> = {},
  missingDevApps: string[] = [],
): Promise<CommandResult> {
  const tempDir = await Deno.makeTempDir({ prefix: 'github-actions-workflow-test-' })
  const binDir = join(tempDir, 'bin')
  const outputFile = join(tempDir, 'github-output')
  const ghLog = join(tempDir, 'gh-calls')
  const ghPath = join(binDir, 'gh')
  await Deno.mkdir(binDir)
  await Deno.writeTextFile(outputFile, '')
  await Deno.writeTextFile(ghLog, '')
  const refCases = Object.entries(gitRefs).map(([branch, answer]) => answer.startsWith('HTTP ') ? `  ${JSON.stringify(branch)}) echo "gh: failed (${answer})" >&2; exit 1 ;;` : `  ${JSON.stringify(branch)}) echo ${JSON.stringify(answer)}; exit 0 ;;`).join('\n')
  await Deno.writeTextFile(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> ${JSON.stringify(ghLog)}
if [[ "$1 $2" == "api --paginate" ]]; then request="$3"; else request="$2"; fi
if [[ "$request" == repos/*/*/actions/runs/*/artifacts* ]]; then
  if [[ -n "\${FAKE_ARTIFACTS_FAIL:-}" ]]; then
    failures="$(cat "\${RUNNER_TEMP}/fake-artifacts-failures" 2> /dev/null || echo 0)"
    if [[ -z "\${FAKE_ARTIFACTS_FAIL_TIMES:-}" || "$failures" -lt "\${FAKE_ARTIFACTS_FAIL_TIMES}" ]]; then
      echo "$((failures + 1))" > "\${RUNNER_TEMP}/fake-artifacts-failures"
      echo "gh: failed (\${FAKE_ARTIFACTS_FAIL})" >&2
      exit 1
    fi
  fi
  if [[ -n "\${FAKE_ARTIFACTS:-}" ]]; then printf '%s\n' "\${FAKE_ARTIFACTS}"; fi
  exit 0
fi
if [[ "$request" == repos/*/*/git/ref/heads/* ]]; then
  case "\${request#repos/*/*/git/ref/heads/}" in
${refCases}
  *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  esac
fi
app="$(cut -d/ -f6 <<< "$request")"
for missing_app in ${missingTestApps.map((app) => `"${app}"`).join(' ')}; do
  if [[ "$app" == "$missing_app" && "$request" == */test ]]; then
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
  fi
done
for missing_app in ${missingDevApps.map((app) => `"${app}"`).join(' ')}; do
  if [[ "$app" == "$missing_app" && "$request" == */dev ]]; then
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
  fi
done
echo array
`,
  )
  await Deno.chmod(ghPath, 0o755)

  try {
    const result = await new Deno.Command('bash', {
      args: ['-euo', 'pipefail', '-c', run],
      env: {
        PATH: `${binDir}:${Deno.env.get('PATH') ?? ''}`,
        RUNNER_TEMP: tempDir,
        GITHUB_OUTPUT: outputFile,
        ...environment,
      },
      stdout: 'piped',
      stderr: 'piped',
    }).output()
    return {
      success: result.success,
      output: await Deno.readTextFile(outputFile),
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      ghCalls: (await Deno.readTextFile(ghLog)).split('\n').filter((line) => line !== ''),
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true })
  }
}

async function runStep(
  run: string,
  environment: Record<string, string>,
  missingTestApps: string[] = [],
  gitRefs: Record<string, string> = {},
  missingDevApps: string[] = [],
): Promise<CommandResult> {
  const result = await runStepRaw(run, environment, missingTestApps, gitRefs, missingDevApps)
  assert(result.success, `Workflow step failed.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  return result
}

// An expression with its whitespace collapsed, and none just inside parentheses, to compare it whole.
function normalize(expression: string | undefined): string {
  return (expression ?? '').trim().replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')
}

function getOutput(output: string, name: string): string {
  const prefix = `${name}=`
  const line = output.split('\n').find((candidate) => candidate.startsWith(prefix))
  assert(line, `Expected '${name}' in workflow output:\n${output}`)
  return line.slice(prefix.length)
}

// The gitops-envs step's env from the event, as the workflow sets it: a push to another branch than the default
// branch, a push to the default branch, and a pull request opened from a branch of the calling repo, given an action.
const PUSH_EVENT = { EVENT_NAME: 'push', EVENT_ACTION: '', HEAD_REPOSITORY: '', REPOSITORY: 'dsb-norge/some-app', REF: 'refs/heads/feature/x', DEFAULT_BRANCH: 'main' }
const MAIN_PUSH_EVENT = { ...PUSH_EVENT, REF: 'refs/heads/main' }
const prEvent = (action = 'synchronize') => ({
  EVENT_NAME: 'pull_request',
  EVENT_ACTION: action,
  HEAD_REPOSITORY: 'dsb-norge/some-app',
  REPOSITORY: 'dsb-norge/some-app',
  REF: 'refs/pull/7/merge',
  DEFAULT_BRANCH: 'main',
})

const GITOPS_REPOSITORY = 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config'

async function gitopsEnvsStepRun(): Promise<string> {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const run = getStep(workflow, 'create-matrix', 'gitops-envs').run
  assert(run)
  return run
}

Deno.test('ci-cd-gitops workflow sets its own static environments default', async () => {
  const gitopsWorkflow = await readWorkflow(gitopsWorkflowPath)
  assertEquals(gitopsWorkflow.env?.['STATIC_DEPLOY_ENVIRONMENTS_DEFAULT'], 'dev, test')
  for (const jobName of ['build-deploy', 'codeql']) {
    const step = getStep(gitopsWorkflow, jobName, 'build-env')
    assertEquals(step.with?.['static-deploy-environments'], '${{ env.STATIC_DEPLOY_ENVIRONMENTS_DEFAULT }}')
    // Only the old GitOps repo's deploy and PR environment read these
    for (const input of ['app-config-repo-token', 'pr-deploy-aks-creds-tenant-id', 'pr-deploy-aks-creds-subscription-id', 'pr-deploy-aks-creds-service-principal-id']) {
      assertEquals(step.with?.[input], undefined, `${jobName} still passes '${input}' to create-build-envs`)
    }
  }

  const action = parseYaml(await Deno.readTextFile(createBuildEnvsActionPath)) as ActionDefinition
  assertEquals(action.inputs['static-deploy-environments'].default, 'dev')
})

Deno.test('ci-cd-gitops marks every missing directory, and skips only defaulted test', async () => {
  const result = await runStep(
    await gitopsEnvsStepRun(),
    {
      PR_ENVIRONMENTS: '',
      ...PUSH_EVENT,
      HEAD_REF: '',
      GITOPS_REPOSITORY: 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config',
      APP_VARS_MATRIX: JSON.stringify({
        include: [
          { 'app-vars': { 'application-name': 'unset-app' } },
          { 'app-vars': { 'application-name': 'whitespace-app', 'static-deploy-environments': '   ' } },
          { 'app-vars': { 'application-name': 'explicit-app', 'static-deploy-environments': 'test' } },
          { 'app-vars': { 'application-name': 'skipped-app', 'static-deploy-skip': 'True' } },
          { 'app-vars': { 'application-name': 'list-app', 'static-deploy-environments': ['test'] } },
        ],
      }),
    },
    ['unset-app', 'whitespace-app', 'explicit-app', 'skipped-app', 'list-app'],
  )

  const gitopsEnvs = JSON.parse(getOutput(result.output, 'gitops-envs'))
  assertEquals(gitopsEnvs['unset-app'], { dev: 'present', test: 'skip', prod: 'present' })
  assertEquals(gitopsEnvs['whitespace-app'].test, 'skip')
  assertEquals(gitopsEnvs['explicit-app'].test, 'missing')
  assertEquals(gitopsEnvs['skipped-app'].test, 'missing')
  assertEquals(gitopsEnvs['list-app'].test, 'missing')
  assertStringIncludes(result.stdout, 'explicit-app: dev present, test missing, prod present\n')
  assertStringIncludes(result.stdout, 'unset-app: dev present, test skipped, prod present\n')
  assertStringIncludes(result.stdout, "::warning::unset-app: default static environment 'test'")
  assertStringIncludes(result.stdout, "::warning::whitespace-app: default static environment 'test'")
  assertStringIncludes(result.stdout, 'Test will deploy after that directory exists')
  assertStringIncludes(result.stdout, "set 'static-deploy-environments: dev' to silence this warning")
  assert(!result.stdout.includes('::warning::explicit-app:'))
  assert(!result.stdout.includes('::warning::skipped-app:'))
  assert(!result.stdout.includes('::warning::list-app:'))
})

Deno.test('ci-cd-gitops does not warn about defaulted test for pull requests', async () => {
  const result = await runStep(
    await gitopsEnvsStepRun(),
    {
      PR_ENVIRONMENTS: '',
      ...prEvent(),
      HEAD_REF: 'feature/pr-app',
      GITOPS_REPOSITORY: 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config',
      APP_VARS_MATRIX: JSON.stringify({
        include: [{ 'app-vars': { 'application-name': 'pr-app' } }],
      }),
    },
    ['pr-app'],
  )

  assertEquals(JSON.parse(getOutput(result.output, 'gitops-envs'))['pr-app'].test, 'skip')
  assert(!result.stdout.includes('::warning::'))
})

Deno.test('ci-cd-gitops bumps defaulted test when its directory exists', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps')
  assert(staticDeployStep.run)

  const envsResult = await runStep(await gitopsEnvsStepRun(), {
    PR_ENVIRONMENTS: '',
    ...PUSH_EVENT,
    HEAD_REF: '',
    GITOPS_REPOSITORY: 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config',
    APP_VARS_MATRIX: JSON.stringify({
      include: [{ 'app-vars': { 'application-name': 'new-test-app' } }],
    }),
  })
  const gitopsEnvs = getOutput(envsResult.output, 'gitops-envs')
  assertEquals(JSON.parse(gitopsEnvs)['new-test-app'].test, 'present')
  assert(!envsResult.stdout.includes('::warning::'))

  const deployResult = await runStep(staticDeployStep.run, {
    JSON_ARRAY: JSON.stringify([
      {
        'application-name': 'new-test-app',
        'application-version': '1.2.3',
        'static-deploy-environments': 'dev, test',
        'static-deploy-skip': false,
      },
    ]),
    GITOPS_ENVS: gitopsEnvs,
    GITOPS_REPOSITORY,
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })
  assertEquals(JSON.parse(getOutput(deployResult.output, 'bumps')), [
    { app: 'new-test-app', env: 'dev', tag: '1.2.3' },
    { app: 'new-test-app', env: 'test', tag: '1.2.3' },
  ])
})

Deno.test('ci-cd-gitops bumps every static environment with its directory, skips defaulted test, and lets skip win', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps') as WorkflowStep & { if?: string }
  assert(staticDeployStep.run)
  // Only when deploying is allowed from the calling branch, so a run that deploys nothing fails on no directory.
  assertEquals(staticDeployStep.if, "steps.deploy-static-check.outputs.result == 'true'")

  const result = await runStep(staticDeployStep.run, {
    JSON_ARRAY: JSON.stringify([
      {
        'application-name': 'default-app',
        'application-version': '1.0.0',
        'static-deploy-environments': 'dev, test',
        'static-deploy-skip': false,
      },
      {
        'application-name': 'explicit-app',
        'application-version': '1.0.1',
        'static-deploy-environments': 'test, prod, test',
        'static-deploy-skip': false,
      },
      {
        'application-name': 'whitespace-app',
        'application-version': '1.0.2',
        'static-deploy-environments': '   ',
        'static-deploy-skip': false,
      },
      {
        'application-name': 'skipped-app',
        'application-version': '1.0.3',
        'static-deploy-environments': 'dev, test, nowhere',
        'static-deploy-skip': true,
      },
    ]),
    GITOPS_ENVS: JSON.stringify({
      'default-app': { dev: 'present', test: 'skip', prod: 'missing' },
      'explicit-app': { dev: 'missing', test: 'present', prod: 'present' },
      'whitespace-app': { dev: 'present', test: 'present', prod: 'missing' },
      'skipped-app': { dev: 'missing', test: 'missing', prod: 'missing' },
    }),
    GITOPS_REPOSITORY,
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })

  assertEquals(JSON.parse(getOutput(result.output, 'bumps')), [
    { app: 'default-app', env: 'dev', tag: '1.0.0' },
    { app: 'explicit-app', env: 'prod', tag: '1.0.1' },
    { app: 'explicit-app', env: 'test', tag: '1.0.1' },
    { app: 'whitespace-app', env: 'dev', tag: '1.0.2' },
    { app: 'whitespace-app', env: 'test', tag: '1.0.2' },
  ])
  assert(!result.output.includes('json-array='), 'Nothing is left for a commit to another repo')
  assert(!result.stdout.includes('::error::'))
  assertStringIncludes(result.stdout, "Left out of the deploy to static environments, 'static-deploy-skip' is set: skipped-app")
})

Deno.test('ci-cd-gitops fails the run on a static environment without its directory, naming the app, the env and the directory', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps')
  assert(staticDeployStep.run)

  const result = await runStepRaw(staticDeployStep.run, {
    JSON_ARRAY: JSON.stringify([
      // An explicit env, and the default dev: neither is skipped when its directory is missing
      { 'application-name': 'explicit-app', 'application-version': '1.0.1', 'static-deploy-environments': 'dev, prod', 'static-deploy-skip': false },
      { 'application-name': 'new-app', 'application-version': '1.0.2', 'static-deploy-environments': 'dev, test', 'static-deploy-skip': false },
      // Names that are no env of the GitOps repo
      { 'application-name': 'unknown-env-app', 'application-version': '1.0.4', 'static-deploy-environments': 'dev test', 'static-deploy-skip': false },
      { 'application-name': 'case-unknown-env-app', 'application-version': '1.0.5', 'static-deploy-environments': 'Dev', 'static-deploy-skip': false },
      // Fine on its own, but nothing is bumped while another app fails
      { 'application-name': 'good-app', 'application-version': '1.0.6', 'static-deploy-environments': 'dev', 'static-deploy-skip': false },
    ]),
    GITOPS_ENVS: JSON.stringify({
      'explicit-app': { dev: 'present', test: 'present', prod: 'missing' },
      'new-app': { dev: 'missing', test: 'skip', prod: 'missing' },
      'unknown-env-app': { dev: 'present', test: 'present', prod: 'present' },
      'case-unknown-env-app': { dev: 'present', test: 'present', prod: 'present' },
      'good-app': { dev: 'present', test: 'present', prod: 'present' },
    }),
    GITOPS_REPOSITORY,
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })

  assert(!result.success, 'A missing directory fails the step')
  assert(!result.output.includes('bumps='), 'Nothing is bumped when any directory is missing')
  const errors = result.stdout.split('\n').filter((line) => line.startsWith('::error::'))
  assertEquals(errors, [
    `::error::explicit-app: static environment 'prod' has no directory apps/explicit-app/prod/ in ${GITOPS_REPOSITORY}. Have it created there, or leave 'prod' out of the app's 'static-deploy-environments'.`,
    `::error::new-app: static environment 'dev' has no directory apps/new-app/dev/ in ${GITOPS_REPOSITORY}. Have it created there, or leave 'dev' out of the app's 'static-deploy-environments'.`,
    `::error::unknown-env-app: 'dev test' in 'static-deploy-environments' is not an environment of ${GITOPS_REPOSITORY}; use dev, test or prod, separated by commas.`,
    `::error::case-unknown-env-app: 'Dev' in 'static-deploy-environments' is not an environment of ${GITOPS_REPOSITORY}; use dev, test or prod, separated by commas.`,
  ])
})

Deno.test('ci-cd-gitops fails a push or manual run of the default branch on a missing directory before the build, with the same errors', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps')
  assert(staticDeployStep.run)
  // The apps as the caller writes them, for create-matrix, and as create-build-envs hands them to deploy-to-static:
  // an unset list becomes the workflow's default, and 'static-deploy-skip' a boolean.
  const apps = [
    { 'application-name': 'explicit-app', 'static-deploy-environments': 'dev, test' },
    { 'application-name': 'new-app' },
    { 'application-name': 'unknown-env-app', 'static-deploy-environments': 'Dev' },
    { 'application-name': 'list-app', 'static-deploy-environments': ['test'] },
    { 'application-name': 'skipped-app', 'static-deploy-skip': 'True' },
    { 'application-name': 'good-app' },
  ]
  const missingTest = ['explicit-app', 'new-app', 'skipped-app']
  const missingDev = ['new-app', 'skipped-app']
  const expected = [
    `::error::explicit-app: static environment 'test' has no directory apps/explicit-app/test/ in ${GITOPS_REPOSITORY}. Have it created there, or leave 'test' out of the app's 'static-deploy-environments'.`,
    `::error::new-app: static environment 'dev' has no directory apps/new-app/dev/ in ${GITOPS_REPOSITORY}. Have it created there, or leave 'dev' out of the app's 'static-deploy-environments'.`,
    `::error::unknown-env-app: 'Dev' in 'static-deploy-environments' is not an environment of ${GITOPS_REPOSITORY}; use dev, test or prod, separated by commas.`,
    `::error::list-app: '["test"]' in 'static-deploy-environments' is not an environment of ${GITOPS_REPOSITORY}; use dev, test or prod, separated by commas.`,
  ]
  const errorsOf = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::error::'))
  const environment = {
    PR_ENVIRONMENTS: '',
    HEAD_REF: '',
    GITOPS_REPOSITORY,
    APP_VARS_MATRIX: JSON.stringify({ include: apps.map((app) => ({ 'app-vars': app })) }),
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  }

  let gitopsEnvs = ''
  for (const event of [MAIN_PUSH_EVENT, { ...MAIN_PUSH_EVENT, EVENT_NAME: 'workflow_dispatch' }]) {
    const early = await runStepRaw(await gitopsEnvsStepRun(), { ...environment, ...event }, missingTest, {}, missingDev)
    assert(!early.success, `A missing directory fails create-matrix on ${event.EVENT_NAME} of the default branch`)
    assertEquals(errorsOf(early.stdout), expected)
    gitopsEnvs = getOutput(early.output, 'gitops-envs')
  }
  // new-app's test comes from the default list: skipped with a warning, as before, and no error
  assertEquals(JSON.parse(gitopsEnvs)['new-app'].test, 'skip')

  // Not on a push to another branch, nor on a pull request: deploy-to-static stays the guard there
  for (const event of [PUSH_EVENT, prEvent()]) {
    const result = await runStep(await gitopsEnvsStepRun(), { ...environment, ...event }, missingTest, {}, missingDev)
    assertEquals(errorsOf(result.stdout), [])
  }

  // deploy-to-static, given the same apps as create-build-envs hands them on, fails with the very same errors
  const late = await runStepRaw(staticDeployStep.run, {
    JSON_ARRAY: JSON.stringify(apps.map((app) => ({
      'static-deploy-environments': 'dev, test',
      ...app,
      'static-deploy-skip': String(app['static-deploy-skip'] ?? 'false').toLowerCase() === 'true',
      'application-version': '1.0.0',
    }))),
    GITOPS_ENVS: gitopsEnvs,
    GITOPS_REPOSITORY,
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })
  assert(!late.success)
  assertEquals(errorsOf(late.stdout), expected)

  // Nothing to fail on: the default branch's push goes on
  const fine = await runStep(await gitopsEnvsStepRun(), {
    ...environment,
    ...MAIN_PUSH_EVENT,
    APP_VARS_MATRIX: JSON.stringify({ include: [{ 'app-vars': { 'application-name': 'good-app' } }, { 'app-vars': { 'application-name': 'new-test-app' } }] }),
  }, ['new-test-app'])
  assertEquals(errorsOf(fine.stdout), [])
  assertEquals(JSON.parse(getOutput(fine.output, 'gitops-envs'))['new-test-app'].test, 'skip')
})

Deno.test('ci-cd-gitops tells cloud-monitor the deploy started before any step of it can fail', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const steps = (workflow.jobs['deploy-to-static'].steps ?? []) as (WorkflowStep & { if?: string; name?: string })[]
  const index = (predicate: (step: WorkflowStep & { if?: string; name?: string }) => boolean) => steps.findIndex(predicate)
  const started = index((step) => step.with?.['step-name'] === 'app-deploy-started')
  const finished = index((step) => step.with?.['step-name'] === 'app-deploy-finished')
  assert(started >= 0 && finished >= 0)
  assert(started < index((step) => step.id === 'static-deploy-apps'), "'app-deploy-started' comes before the check of the directories")
  assert(started < index((step) => step.id === 'version-tag'))
  assertEquals(steps[finished].if, 'always()')
  assertEquals(finished, steps.length - 1)
})

Deno.test('ci-cd-gitops takes every CI/CD App token by the client ID', async () => {
  const text = await Deno.readTextFile(gitopsWorkflowPath)
  const workflow = parseYaml(text) as Workflow
  const tokenSteps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []).filter((step) => step.uses?.startsWith('dsb-norge/github-actions/get-github-app-installation-token@'))
  // create-matrix reads the GitOps repo and bump-new-gitops-repo writes it: no other job takes the App's token.
  assertEquals(tokenSteps.length, 2)
  assertEquals(tokenSteps.map((step) => step.id), ['gitops-auth', 'auth'])
  assertEquals(workflow.jobs['bump-new-gitops-repo'].steps?.[0].id, 'auth')
  for (const step of tokenSteps) {
    assertEquals(step.with?.['github-app-client-id'], '${{ vars.ORG_CICD_APP_CLIENT_ID }}')
    assertEquals(step.with?.['github-app-id'], undefined)
    assertEquals(step.with?.['github-app-installation-id'], '${{ vars.ORG_CICD_APP_INSTALLATION_ID }}')
  }
  assert(!text.includes('ORG_CICD_APP_ID'), 'ci-cd-gitops.yml still names ORG_CICD_APP_ID')
  assertStringIncludes(text, '#   - vars.ORG_CICD_APP_CLIENT_ID ')
})

// dev-app and helm-app: dev in the new repo; skip-app: too, but with 'pr-deploy-skip: true'.
const DEV_PR_MATRIX = JSON.stringify({
  include: [
    { 'app-vars': { 'application-name': 'dev-app' } },
    { 'app-vars': { 'application-name': 'skip-app', 'pr-deploy-skip': true } },
    { 'app-vars': { 'application-name': 'helm-app', 'pr-deploy-additional-helm-values': 'a: b' } },
  ],
})

Deno.test('ci-cd-gitops lists the apps whose PR environments run in dev, and their config branch', async () => {
  const result = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...prEvent(), HEAD_REF: 'feature/a#1%', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
    [],
    { 'feature%2Fa%231%25': 'refs/heads/feature/a#1%' },
  )

  assertEquals(JSON.parse(getOutput(result.output, 'pr-environment-dev-apps')), [{ app: 'dev-app' }, { app: 'helm-app' }])
  assertEquals(getOutput(result.output, 'pr-environment-dev-config-ref'), 'feature/a#1%')
  assertEquals(result.ghCalls.filter((call) => call.includes('/git/ref/')), [
    `api repos/${GITOPS_REPOSITORY}/git/ref/heads/feature%2Fa%231%25 --jq .ref`,
  ])
  assertStringIncludes(result.stdout, 'PR environments in dev, through pr-environment.yml: dev-app, helm-app')
  assertStringIncludes(result.stdout, "read their config from the branch 'feature/a#1%'")
})

Deno.test('ci-cd-gitops leaves the config ref empty when the new repo has no branch of the pull request', async () => {
  const result = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...prEvent(), HEAD_REF: 'feature/none', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
  )

  assertEquals(JSON.parse(getOutput(result.output, 'pr-environment-dev-apps')), [{ app: 'dev-app' }, { app: 'helm-app' }])
  assertEquals(getOutput(result.output, 'pr-environment-dev-config-ref'), '')
  assertStringIncludes(result.stdout, "has no branch 'feature/none'")
})

Deno.test('ci-cd-gitops fails the run on any other answer about the config branch', async () => {
  for (const answer of ['HTTP 500', 'refs/heads/feature/other']) {
    const result = await runStepRaw(
      await gitopsEnvsStepRun(),
      { PR_ENVIRONMENTS: '', ...prEvent(), HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
      [],
      { 'feature%2Fx': answer },
    )
    assert(!result.success, `Expected the step to fail on '${answer}'`)
    assert(!result.output.includes('pr-environment-dev-apps='), 'No PR environment apps are output when the step fails')
    assertStringIncludes(result.stdout, '::error::')
  }
})

Deno.test('ci-cd-gitops lists no PR environment in dev, and asks for no branch, outside pull requests or without apps', async () => {
  const push = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...PUSH_EVENT, HEAD_REF: '', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
  )
  assertEquals(getOutput(push.output, 'pr-environment-dev-apps'), '[]')
  assertEquals(getOutput(push.output, 'pr-environment-dev-config-ref'), '')
  assertEquals(push.ghCalls.filter((call) => call.includes('/git/ref/')), [])

  const onlySkipped = await runStep(
    await gitopsEnvsStepRun(),
    {
      PR_ENVIRONMENTS: '',
      ...prEvent(),
      HEAD_REF: 'feature/x',
      GITOPS_REPOSITORY,
      APP_VARS_MATRIX: JSON.stringify({ include: [{ 'app-vars': { 'application-name': 'skip-app', 'pr-deploy-skip': true } }] }),
    },
  )
  assertEquals(getOutput(onlySkipped.output, 'pr-environment-dev-apps'), '[]')
  assertEquals(onlySkipped.ghCalls.filter((call) => call.includes('/git/ref/')), [])
})

Deno.test('ci-cd-gitops lists the PR environments in dev on close, and looks up no config branch', async () => {
  const result = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...prEvent('closed'), HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
    [],
    // An answer that would fail the run, were the branch asked for
    { 'feature%2Fx': 'HTTP 500' },
  )
  assertEquals(JSON.parse(getOutput(result.output, 'pr-environment-dev-apps')), [{ app: 'dev-app' }, { app: 'helm-app' }])
  assertEquals(getOutput(result.output, 'pr-environment-dev-config-ref'), '')
  assertEquals(result.ghCalls.filter((call) => call.includes('/git/ref/')), [])
  assertStringIncludes(result.stdout, 'The pull request is closed')
})

Deno.test("ci-cd-gitops reads a fork's PR environments' config from the default branch, looking up no branch", async () => {
  for (const headRepository of ['someone/some-app', '']) {
    const result = await runStep(
      await gitopsEnvsStepRun(),
      {
        PR_ENVIRONMENTS: '',
        ...prEvent(),
        HEAD_REPOSITORY: headRepository,
        HEAD_REF: 'feature/x',
        GITOPS_REPOSITORY,
        APP_VARS_MATRIX: DEV_PR_MATRIX,
      },
      [],
      { 'feature%2Fx': 'refs/heads/feature/x' },
    )
    assertEquals(JSON.parse(getOutput(result.output, 'pr-environment-dev-apps')), [{ app: 'dev-app' }, { app: 'helm-app' }])
    assertEquals(getOutput(result.output, 'pr-environment-dev-config-ref'), '')
    assertEquals(result.ghCalls.filter((call) => call.includes('/git/ref/')), [])
    assertStringIncludes(result.stdout, "The pull request's branch is in another repository")
  }
})

Deno.test("ci-cd-gitops notes the apps' fields that nothing reads any more in one notice, on a push to the default branch alone", async () => {
  const matrix = JSON.stringify({
    include: [
      { 'app-vars': { 'application-name': 'branch-app', 'pr-deploy-app-config-branch': 'my-config' } },
      { 'app-vars': { 'application-name': 'comment-app', 'pr-deploy-comment-additional-text': 'Hello', 'pr-deploy-skip': true } },
      { 'app-vars': { 'application-name': 'repo-app', 'app-config-repo': 'dsb-norge/some-config', 'pr-deploy-k8s-namespace': 'ns' } },
      { 'app-vars': { 'application-name': 'helm-app', 'pr-deploy-additional-helm-values': 'a: b', 'pr-deploy-aks-cluster-name': 'aks' } },
      { 'app-vars': { 'application-name': 'more-helm-app', 'pr-deploy-additional-helm-values': 'c: d' } },
      { 'app-vars': { 'application-name': 'plain-app' } },
    ],
  })
  const result = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...MAIN_PUSH_EVENT, HEAD_REF: '', GITOPS_REPOSITORY, APP_VARS_MATRIX: matrix, STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test' },
  )
  const notices = result.stdout.split('\n').filter((line) => line.startsWith('::notice::'))
  assertEquals(notices, [
    `::notice::Ignored, static and PR environments take their config from ${GITOPS_REPOSITORY} alone: ` + [
      "'app-config-repo' of repo-app",
      "'pr-deploy-additional-helm-values' of helm-app, more-helm-app",
      "'pr-deploy-aks-cluster-name' of helm-app",
      "'pr-deploy-app-config-branch' of branch-app",
      "'pr-deploy-comment-additional-text' of comment-app",
      "'pr-deploy-k8s-namespace' of repo-app",
    ].join('; '),
  ])

  // No notice on a pull request, on close, on a manual run, or on a push to another branch
  for (
    const event of [
      prEvent(),
      prEvent('closed'),
      { ...MAIN_PUSH_EVENT, EVENT_NAME: 'workflow_dispatch' },
      PUSH_EVENT,
      { ...PUSH_EVENT, REF: 'refs/heads/', DEFAULT_BRANCH: '' },
    ]
  ) {
    const quiet = await runStep(
      await gitopsEnvsStepRun(),
      { PR_ENVIRONMENTS: '', ...event, HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: matrix, STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test' },
    )
    assert(!quiet.stdout.includes('::notice::'), `No notice for ${JSON.stringify(event)}`)
  }
})

Deno.test('ci-cd-gitops lists no PR environment in dev for an app without apps/<app>/dev/, and warns', async () => {
  const matrix = JSON.stringify({
    include: [
      { 'app-vars': { 'application-name': 'no-dev-app' } },
      { 'app-vars': { 'application-name': 'quiet-app', 'pr-deploy-skip': true } },
    ],
  })
  const result = await runStep(
    await gitopsEnvsStepRun(),
    { PR_ENVIRONMENTS: '', ...prEvent(), HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: matrix },
    [],
    {},
    ['no-dev-app', 'quiet-app'],
  )
  assertEquals(JSON.parse(getOutput(result.output, 'gitops-envs'))['no-dev-app'], { dev: 'missing', test: 'present', prod: 'present' })
  assertEquals(getOutput(result.output, 'pr-environment-dev-apps'), '[]')
  assertEquals(result.ghCalls.filter((call) => call.includes('/git/ref/')), [])
  const warnings = result.stdout.split('\n').filter((line) => line.startsWith('::warning::'))
  // Not for an app with 'pr-deploy-skip: true', which asked for none
  assertEquals(warnings, [
    `::warning::no-dev-app: no PR environment in dev, as ${GITOPS_REPOSITORY} has no apps/no-dev-app/dev/. It gets one once that directory exists, or set 'pr-deploy-skip: true' to silence this warning.`,
  ])

  // On close, and outside pull requests, nothing is deployed, so nothing is warned about
  for (const event of [prEvent('closed'), PUSH_EVENT]) {
    const quiet = await runStep(
      await gitopsEnvsStepRun(),
      { PR_ENVIRONMENTS: '', ...event, HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: matrix },
      [],
      {},
      ['no-dev-app', 'quiet-app'],
    )
    assertEquals(getOutput(quiet.output, 'pr-environment-dev-apps'), '[]')
    assert(!quiet.stdout.includes('::warning::'))
  }
})

Deno.test('ci-cd-gitops fails the run on any other answer about an app directory', async () => {
  const run = await gitopsEnvsStepRun()
  const result = await runStepRaw(
    // A fake gh that answers every directory request with a server error
    `gh() { echo "gh: Server Error (HTTP 502)" >&2; return 1; }\n${run}`,
    { PR_ENVIRONMENTS: '', ...PUSH_EVENT, HEAD_REF: '', GITOPS_REPOSITORY, APP_VARS_MATRIX: JSON.stringify({ include: [{ 'app-vars': { 'application-name': 'some-app' } }] }) },
  )
  assert(!result.success)
  assertStringIncludes(result.stdout, `::error::Could not read apps/some-app/dev/ in ${GITOPS_REPOSITORY}`)
  assert(!result.output.includes('gitops-envs='))
})

Deno.test('ci-cd-gitops fails a run that still passes pr-environments', async () => {
  for (const value of ['test', 'dev']) {
    const result = await runStepRaw(
      await gitopsEnvsStepRun(),
      { PR_ENVIRONMENTS: value, ...prEvent(), HEAD_REF: 'feature/x', GITOPS_REPOSITORY, APP_VARS_MATRIX: DEV_PR_MATRIX },
    )
    assert(!result.success)
    assertStringIncludes(result.stdout, 'test has no PR environments any more')
    assertEquals(result.ghCalls, [])
  }
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const input = workflow.on.workflow_call.inputs['pr-environments']
  assert(input, "The input 'pr-environments' stays declared, so a caller passing it isn't refused when its run starts")
  assertEquals(input.required, false)
})

const DEV_APPS_EXPRESSION = 'fromJSON(needs.create-matrix.outputs.pr-environment-dev-apps)'

function prImage(app: string, hasChanges = true) {
  return {
    'application-name': app,
    'has-changes': hasChanges,
    'application-type': 'spring-boot',
    'application-image-id': `acr.example/repo/${app}-pr-7`,
    'application-version': 'pr-7-1',
  }
}

Deno.test('ci-cd-gitops lists the PR images as before for a pull request with no PR environment in dev', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const run = getStep(workflow, 'pr-images', 'pr-images').run
  assert(run)
  // The listing of the markers is skipped then, so BUILT_APPS is empty
  const result = await runStep(run, {
    JSON_ARRAY: JSON.stringify([prImage('a-app'), prImage('b-app'), prImage('c-app', false)]),
    BUILD_RESULT: 'success',
    BUILT_APPS: '',
    PR_ENVIRONMENT_APPS: '[]',
  })
  assertEquals(JSON.parse(getOutput(result.output, 'json')), {
    'a-app': { image: 'acr.example/repo/a-app-pr-7', tag: 'pr-7-1' },
    'b-app': { image: 'acr.example/repo/b-app-pr-7', tag: 'pr-7-1' },
  })
  assertEquals(getOutput(result.output, 'pr-environment-apps'), '[]')
  assertEquals(getOutput(result.output, 'pr-environment-json'), '{}')
  assert(!result.stdout.includes('Left out'))
})

Deno.test('ci-cd-gitops cuts the PR environments in dev to the apps whose build succeeded', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const run = getStep(workflow, 'pr-images', 'pr-images').run
  assert(run)
  const allBuilt = await runStep(run, {
    JSON_ARRAY: JSON.stringify([prImage('dev-app'), prImage('other-app')]),
    BUILD_RESULT: 'success',
    BUILT_APPS: JSON.stringify(['dev-app']),
    PR_ENVIRONMENT_APPS: JSON.stringify([{ app: 'dev-app' }]),
  })
  assertEquals(Object.keys(JSON.parse(getOutput(allBuilt.output, 'json'))), ['dev-app', 'other-app'])
  assertEquals(JSON.parse(getOutput(allBuilt.output, 'pr-environment-apps')), [{ app: 'dev-app' }])
  assertEquals(JSON.parse(getOutput(allBuilt.output, 'pr-environment-json')), {
    'dev-app': { image: 'acr.example/repo/dev-app-pr-7', tag: 'pr-7-1' },
  })
  assert(!allBuilt.stdout.includes('Left out'))

  // failed-app's build failed: it is left out of the PR environments in dev, and the others go on. An app without
  // changes that built (unchanged-app) is deployed with the image its config names, so it has no image here. The
  // output pr-images stays empty, as when the job didn't run.
  const oneFailed = await runStep(run, {
    JSON_ARRAY: JSON.stringify([prImage('dev-app'), prImage('failed-app'), prImage('other-app'), prImage('unchanged-app', false)]),
    BUILD_RESULT: 'failure',
    BUILT_APPS: JSON.stringify(['dev-app', 'unchanged-app']),
    PR_ENVIRONMENT_APPS: JSON.stringify([{ app: 'dev-app' }, { app: 'failed-app' }, { app: 'unchanged-app' }]),
  })
  assert(!oneFailed.output.split('\n').some((line) => line.startsWith('json=')), 'The output pr-images is left empty when a build failed')
  assertEquals(JSON.parse(getOutput(oneFailed.output, 'pr-environment-apps')), [{ app: 'dev-app' }, { app: 'unchanged-app' }])
  assertEquals(JSON.parse(getOutput(oneFailed.output, 'pr-environment-json')), {
    'dev-app': { image: 'acr.example/repo/dev-app-pr-7', tag: 'pr-7-1' },
  })
  assertStringIncludes(oneFailed.stdout, 'their build did not succeed: failed-app\n')

  const noneBuilt = await runStep(run, {
    JSON_ARRAY: JSON.stringify([prImage('dev-app')]),
    BUILD_RESULT: 'failure',
    BUILT_APPS: '[]',
    PR_ENVIRONMENT_APPS: JSON.stringify([{ app: 'dev-app' }]),
  })
  assertEquals(getOutput(noneBuilt.output, 'pr-environment-apps'), '[]')
  assertEquals(getOutput(noneBuilt.output, 'pr-environment-json'), '{}')
})

Deno.test('ci-cd-gitops lists the apps whose build succeeded by the markers of this version', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const step = getStep(workflow, 'pr-images', 'built') as WorkflowStep & { env?: Record<string, string>; if?: string }
  assert(step.run)
  assertEquals(step.if, "needs.create-matrix.outputs.pr-environment-dev-apps != '[]'")
  assertEquals(step.env?.['PREFIX'], 'pr-built-${{ needs.create-matrix.outputs.applications-version }}-')
  assertEquals(step.env?.['RETRY_DELAY_SECONDS'], '10')
  const environment = { REPOSITORY: 'dsb-norge/some-app', RUN_ID: '42', PREFIX: 'pr-built-pr-7-1-', RETRY_DELAY_SECONDS: '0' }
  const call = 'api --paginate repos/dsb-norge/some-app/actions/runs/42/artifacts?per_page=100 --jq .artifacts[].name'
  const artifacts = [
    'build-envs-pr-7-1-a-app',
    'pr-built-pr-7-1-a-app',
    'pr-built-pr-7-1-b-app',
    'pr-built-pr-7-1-b-app',
    'pr-built-pr-6-1-c-app',
    'sbom-a-app',
  ].join('\n')
  const result = await runStep(step.run, { ...environment, FAKE_ARTIFACTS: artifacts })
  assertEquals(JSON.parse(getOutput(result.output, 'apps')), ['a-app', 'b-app'])
  assertEquals(result.ghCalls, [call])

  const none = await runStep(step.run, environment)
  assertEquals(getOutput(none.output, 'apps'), '[]')

  // A transient failure is tried again, up to three times in all
  const retried = await runStep(step.run, { ...environment, FAKE_ARTIFACTS: artifacts, FAKE_ARTIFACTS_FAIL: 'HTTP 502', FAKE_ARTIFACTS_FAIL_TIMES: '2' })
  assertEquals(JSON.parse(getOutput(retried.output, 'apps')), ['a-app', 'b-app'])
  assertEquals(retried.ghCalls, [call, call, call])
  assertStringIncludes(retried.stdout, 'trying again in 0 seconds')

  const failed = await runStepRaw(step.run, { ...environment, FAKE_ARTIFACTS_FAIL: 'HTTP 502' })
  assert(!failed.success, 'A failed read of the markers fails the step, rather than leaving every app out')
  assertEquals(failed.ghCalls.length, 3)
  assert(!failed.output.includes('apps='))

  const refused = await runStepRaw(step.run, { ...environment, FAKE_ARTIFACTS_FAIL: 'HTTP 403' })
  assert(!refused.success)
  assertEquals(refused.ghCalls.length, 1, 'A 4xx answer is not tried again')
})

Deno.test('ci-cd-gitops records the successful build of an app with a PR environment in dev at the end of its job', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const steps = (workflow.jobs['build-deploy'].steps ?? []) as (WorkflowStep & { if?: string; name?: string })[]
  const write = steps.findIndex((step) => step.id === 'built-marker')
  const upload = write + 1
  assert(write > 0)
  assertEquals(
    normalize(steps[write].if),
    "success() && github.event_name == 'pull_request' && github.event.action != 'closed' && " +
      `contains(${DEV_APPS_EXPRESSION}.*.app, matrix.app-vars.application-name)`,
  )
  assertEquals(steps[upload].if, "steps.built-marker.outcome == 'success'")
  assertEquals(steps[upload].uses, 'actions/upload-artifact@v7')
  assertEquals(steps[upload].with?.['name'], 'pr-built-${{ needs.create-matrix.outputs.applications-version }}-${{ matrix.app-vars.application-name }}')
  assertEquals(steps[upload].with?.['path'], '${{ steps.built-marker.outputs.path }}')
  // After every step of the build, so that any of them failing leaves the app out: only the status notification,
  // which runs always, comes after.
  assertEquals(steps.slice(upload + 1).map((step) => step.if), ['always()'])

  assert(steps[write].run)
  const result = await runStep(steps[write].run, { APP: 'a-app' })
  const path = getOutput(result.output, 'path')
  assert(path.endsWith('/pr-built/a-app'))
})

Deno.test('ci-cd-gitops runs pr-images after failed builds only for PR environments in dev, and deploys the apps that built', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const prImages = workflow.jobs['pr-images']
  assertEquals(prImages.needs, ['create-matrix', 'build-deploy'])
  // Without PR environments in dev, as v4: every build succeeded (and nothing cancelled, which success() implied)
  assertEquals(
    normalize(prImages.if),
    "! cancelled() && github.event_name == 'pull_request' && github.event.action != 'closed' && needs.create-matrix.result == 'success' && " +
      "(needs.build-deploy.result == 'success' || needs.create-matrix.outputs.pr-environment-dev-apps != '[]')",
  )
  const job = workflow.jobs['pr-environment-dev']
  // On close, every app create-matrix lists, whatever the builds (pr-images doesn't run then); else those that built.
  assertEquals(
    normalize(String(job.with?.['apps'])),
    "${{ github.event.action == 'closed' && needs.create-matrix.outputs.pr-environment-dev-apps || needs.pr-images.outputs.pr-environment-apps }}",
  )
})

Deno.test('ci-cd-gitops calls pr-environment.yml for dev, and for test no more', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  assertEquals(workflow.jobs['pr-environment-test'], undefined)
  const job = workflow.jobs['pr-environment-dev']
  assert(job, "Expected the job 'pr-environment-dev'")
  assertEquals(job.uses, 'dsb-infra/entra-id-terraform-ikt-app-platform-app-registrations/.github/workflows/pr-environment.yml@release')
  assertEquals(job.needs, ['create-matrix', 'pr-images'])
  assertEquals(job.secrets, 'inherit')
  assertEquals(job.permissions, { 'id-token': 'write', contents: 'read', 'pull-requests': 'write' })
  assertEquals({ ...job.with, apps: normalize(String(job.with?.['apps'])) }, {
    apps: "${{ github.event.action == 'closed' && needs.create-matrix.outputs.pr-environment-dev-apps || needs.pr-images.outputs.pr-environment-apps }}",
    images: '${{ needs.pr-images.outputs.pr-environment-json }}',
    'pr-number': '${{ github.event.pull_request.number }}',
    'config-ref': '${{ needs.create-matrix.outputs.pr-environment-dev-config-ref }}',
  })
  // The whole condition, term by term: any term added, dropped or changed fails here. The bots are the pull request's
  // author, not the actor, so a person closing or pushing to a bot's pull request starts no PR environment either.
  assertEquals(
    normalize(job.if),
    [
      '! cancelled()',
      "github.event_name == 'pull_request'",
      `contains(fromJSON('["opened", "synchronize", "reopened", "closed"]'), github.event.action)`,
      "github.event.pull_request.user.login != 'dependabot[bot]'",
      "github.event.pull_request.user.login != 'renovate[bot]'",
      "needs.create-matrix.result == 'success'",
      "needs.create-matrix.outputs.pr-environment-dev-apps != '[]'",
      // On close it tears down whatever the builds; else it deploys only when some app built
      "(github.event.action == 'closed' || (needs.pr-images.result == 'success' && needs.pr-images.outputs.pr-environment-apps != '[]'))",
    ].join(' && '),
  )

  const conclusion = workflow.jobs['ci-cd-conclusion'].needs
  assert(Array.isArray(conclusion))
  assert(conclusion.includes('pr-environment-dev'))
  assert(!conclusion.includes('pr-environment-test'))
})

Deno.test('ci-cd-gitops knows only the GitOps repo: no old-repo deploy, PR environment or fallback', async () => {
  const text = await Deno.readTextFile(gitopsWorkflowPath)
  const workflow = parseYaml(text) as Workflow
  const uses = Object.values(workflow.jobs).flatMap((job) => (job.steps ?? []).map((step) => step.uses ?? ''))
  for (const action of ['deploy-to-ephemeral', 'teardown-pr-environment', 'deploy-multiple-to-static@', 'deploy-to-static@']) {
    assert(!uses.some((use) => use.includes(`/ci-cd/${action}`)), `ci-cd-gitops.yml still uses ${action}`)
  }
  for (const stepId of ['ephemeral-deploy', 'ephemeral-teardown']) {
    assert(!(workflow.jobs['build-deploy'].steps ?? []).some((step) => step.id === stepId), `build-deploy still has '${stepId}'`)
  }
  assertEquals((workflow.jobs['deploy-to-static'].steps ?? []).find((step) => step.id === 'static-deploy'), undefined)
  assert(!text.includes('azure-kubernetes-config'), 'ci-cd-gitops.yml still names the old GitOps repo')
  // The routing to it: no 'old' answer, no 'route' step or output, and no token for create-build-envs to reach it
  for (const leftover of ['WHERE=old', "== 'old'", 'id: route', 'outputs.route', 'app-config-repo-token']) {
    assert(!text.includes(leftover), `ci-cd-gitops.yml still holds '${leftover}'`)
  }
  assertEquals(workflow.jobs['create-matrix'].outputs?.['route'], undefined)
})

Deno.test('ci-cd-gitops needs only jobs, job outputs and steps that exist', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    const needs = typeof job.needs === 'string' ? [job.needs] : job.needs ?? []
    for (const need of needs) {
      assert(workflow.jobs[need], `${jobName} needs '${need}', which is no job`)
    }
    const text = JSON.stringify(job)
    for (const [, need, rest] of text.matchAll(/needs\.([a-z0-9-]+)\.([a-z]+(?:\.[a-z0-9-]+)?)/g)) {
      assert(needs.includes(need), `${jobName} reads needs.${need}, which it does not need`)
      if (rest.startsWith('outputs.')) {
        const output = rest.slice('outputs.'.length)
        assert(workflow.jobs[need].outputs?.[output] !== undefined, `${jobName} reads needs.${need}.outputs.${output}, which ${need} does not output`)
      }
    }
    const stepIds = (job.steps ?? []).map((step) => step.id)
    for (const [, stepId] of text.matchAll(/steps\.([a-z0-9-]+)\.(?:outputs|outcome|conclusion)/g)) {
      assert(stepIds.includes(stepId), `${jobName} reads steps.${stepId}, which is no step of it`)
    }
  }
  // Every job but the gate counts in ci-cd-conclusion, but codeql, which never blocks a build
  const conclusion = workflow.jobs['ci-cd-conclusion'].needs
  assert(Array.isArray(conclusion))
  assertEquals(
    [...conclusion].sort(),
    Object.keys(workflow.jobs).filter((name) => name !== 'ci-cd-conclusion' && name !== 'codeql').sort(),
  )
  assertEquals(workflow.jobs['bump-new-gitops-repo'].needs, ['deploy-to-static'])
})
