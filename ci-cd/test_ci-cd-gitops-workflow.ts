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
}

interface Workflow {
  env?: Record<string, string>
  jobs: Record<string, WorkflowJob>
}

interface ActionDefinition {
  inputs: Record<string, { default?: unknown }>
}

interface CommandResult {
  output: string
  stdout: string
  stderr: string
}

const gitopsWorkflowPath = '../.github/workflows/ci-cd-gitops.yml'
const defaultWorkflowPath = '../.github/workflows/ci-cd-default.yml'
const createBuildEnvsActionPath = './create-build-envs/action.yml'

async function readWorkflow(path: string): Promise<Workflow> {
  return parseYaml(await Deno.readTextFile(path)) as Workflow
}

function getStep(workflow: Workflow, jobName: string, stepId: string): WorkflowStep {
  const step = workflow.jobs[jobName]?.steps?.find((candidate) => candidate.id === stepId)
  assert(step, `Expected step '${stepId}' in job '${jobName}'`)
  return step
}

async function runStep(run: string, environment: Record<string, string>, missingTestApps: string[] = []): Promise<CommandResult> {
  const tempDir = await Deno.makeTempDir({ prefix: 'github-actions-workflow-test-' })
  const binDir = join(tempDir, 'bin')
  const outputFile = join(tempDir, 'github-output')
  const ghPath = join(binDir, 'gh')
  await Deno.mkdir(binDir)
  await Deno.writeTextFile(outputFile, '')
  await Deno.writeTextFile(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
request="$2"
app="$(cut -d/ -f6 <<< "$request")"
for missing_app in ${missingTestApps.map((app) => `"${app}"`).join(' ')}; do
  if [[ "$app" == "$missing_app" && "$request" == */test ]]; then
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
    const stdout = new TextDecoder().decode(result.stdout)
    const stderr = new TextDecoder().decode(result.stderr)
    assert(result.success, `Workflow step failed.\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    return {
      output: await Deno.readTextFile(outputFile),
      stdout,
      stderr,
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true })
  }
}

function getOutput(output: string, name: string): string {
  const prefix = `${name}=`
  const line = output.split('\n').find((candidate) => candidate.startsWith(prefix))
  assert(line, `Expected '${name}' in workflow output:\n${output}`)
  return line.slice(prefix.length)
}

Deno.test('ci-cd-gitops workflow sets its own static environments default', async () => {
  const gitopsWorkflow = await readWorkflow(gitopsWorkflowPath)
  assertEquals(gitopsWorkflow.env?.['STATIC_DEPLOY_ENVIRONMENTS_DEFAULT'], 'dev, test')
  for (const jobName of ['build-deploy', 'codeql']) {
    const step = getStep(gitopsWorkflow, jobName, 'build-env')
    assertEquals(step.with?.['static-deploy-environments'], '${{ env.STATIC_DEPLOY_ENVIRONMENTS_DEFAULT }}')
  }

  const defaultWorkflow = await readWorkflow(defaultWorkflowPath)
  for (const jobName of ['build-deploy', 'codeql']) {
    const step = getStep(defaultWorkflow, jobName, 'build-env')
    assertEquals(step.with?.['static-deploy-environments'], undefined)
  }

  const action = parseYaml(await Deno.readTextFile(createBuildEnvsActionPath)) as ActionDefinition
  assertEquals(action.inputs['static-deploy-environments'].default, 'dev')
})

Deno.test('ci-cd-gitops routing skips only defaulted test without a new-repo directory', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const routeStep = getStep(workflow, 'create-matrix', 'route')
  assert(routeStep.run)

  const result = await runStep(
    routeStep.run,
    {
      PR_ENVIRONMENTS: '',
      EVENT_NAME: 'push',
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

  const route = JSON.parse(getOutput(result.output, 'route'))
  assertEquals(route['unset-app'].test, 'skip')
  assertEquals(route['whitespace-app'].test, 'skip')
  assertEquals(route['explicit-app'].test, 'old')
  assertEquals(route['skipped-app'].test, 'old')
  assertEquals(route['list-app'].test, 'old')
  assertStringIncludes(result.stdout, "::warning::unset-app: default static environment 'test'")
  assertStringIncludes(result.stdout, "::warning::whitespace-app: default static environment 'test'")
  assertStringIncludes(result.stdout, 'Test will deploy after that directory exists')
  assertStringIncludes(result.stdout, "set 'static-deploy-environments: dev' to silence this warning")
  assert(!result.stdout.includes('::warning::explicit-app:'))
  assert(!result.stdout.includes('::warning::skipped-app:'))
  assert(!result.stdout.includes('::warning::list-app:'))
})

Deno.test('ci-cd-gitops routing does not warn for pull requests', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const routeStep = getStep(workflow, 'create-matrix', 'route')
  assert(routeStep.run)

  const result = await runStep(
    routeStep.run,
    {
      PR_ENVIRONMENTS: '',
      EVENT_NAME: 'pull_request',
      GITOPS_REPOSITORY: 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config',
      APP_VARS_MATRIX: JSON.stringify({
        include: [{ 'app-vars': { 'application-name': 'pr-app' } }],
      }),
    },
    ['pr-app'],
  )

  assertEquals(JSON.parse(getOutput(result.output, 'route'))['pr-app'].test, 'skip')
  assert(!result.stdout.includes('::warning::'))
})

Deno.test('ci-cd-gitops bumps defaulted test when its new-repo directory exists', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const routeStep = getStep(workflow, 'create-matrix', 'route')
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps')
  assert(routeStep.run)
  assert(staticDeployStep.run)

  const routeResult = await runStep(routeStep.run, {
    PR_ENVIRONMENTS: '',
    EVENT_NAME: 'push',
    GITOPS_REPOSITORY: 'dsb-norge/azure-kubernetes-ikt-app-platform-apps-config',
    APP_VARS_MATRIX: JSON.stringify({
      include: [{ 'app-vars': { 'application-name': 'new-test-app' } }],
    }),
  })
  const route = getOutput(routeResult.output, 'route')
  assertEquals(JSON.parse(route)['new-test-app'].test, 'new')
  assert(!routeResult.stdout.includes('::warning::'))

  const deployResult = await runStep(staticDeployStep.run, {
    JSON_ARRAY: JSON.stringify([
      {
        'application-name': 'new-test-app',
        'application-version': '1.2.3',
        'static-deploy-environments': 'dev, test',
        'static-deploy-skip': false,
      },
    ]),
    ROUTE: route,
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })
  assertEquals(JSON.parse(getOutput(deployResult.output, 'bumps')), [
    { app: 'new-test-app', env: 'dev', tag: '1.2.3' },
    { app: 'new-test-app', env: 'test', tag: '1.2.3' },
  ])
})

Deno.test('ci-cd-gitops static routing keeps explicit test and lets skip win', async () => {
  const workflow = await readWorkflow(gitopsWorkflowPath)
  const staticDeployStep = getStep(workflow, 'deploy-to-static', 'static-deploy-apps')
  assert(staticDeployStep.run)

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
        'static-deploy-environments': 'test',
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
        'static-deploy-environments': 'dev, test',
        'static-deploy-skip': true,
      },
      {
        'application-name': 'unknown-env-app',
        'application-version': '1.0.4',
        'static-deploy-environments': 'dev test',
        'static-deploy-skip': false,
      },
      {
        'application-name': 'case-unknown-env-app',
        'application-version': '1.0.5',
        'static-deploy-environments': 'Dev',
        'static-deploy-skip': false,
      },
    ]),
    ROUTE: JSON.stringify({
      'default-app': { dev: 'new', test: 'skip', prod: 'old' },
      'explicit-app': { dev: 'new', test: 'old', prod: 'old' },
      'whitespace-app': { dev: 'old', test: 'skip', prod: 'old' },
      'skipped-app': { dev: 'new', test: 'new', prod: 'new' },
      'unknown-env-app': { dev: 'old', test: 'old', prod: 'old' },
      'case-unknown-env-app': { dev: 'old', test: 'old', prod: 'old' },
    }),
    STATIC_DEPLOY_ENVIRONMENTS_DEFAULT: 'dev, test',
  })

  assertEquals(JSON.parse(getOutput(result.output, 'bumps')), [
    { app: 'default-app', env: 'dev', tag: '1.0.0' },
  ])
  assertEquals(JSON.parse(getOutput(result.output, 'json-array')), [
    {
      'application-name': 'explicit-app',
      'application-version': '1.0.1',
      'static-deploy-environments': 'test',
      'static-deploy-skip': false,
    },
    {
      'application-name': 'whitespace-app',
      'application-version': '1.0.2',
      'static-deploy-environments': 'dev',
      'static-deploy-skip': false,
    },
    {
      'application-name': 'unknown-env-app',
      'application-version': '1.0.4',
      'static-deploy-environments': 'dev test',
      'static-deploy-skip': false,
    },
    {
      'application-name': 'case-unknown-env-app',
      'application-version': '1.0.5',
      'static-deploy-environments': 'Dev',
      'static-deploy-skip': false,
    },
  ])
  assert(!getOutput(result.output, 'json-array').includes('skipped-app'))
  assertStringIncludes(result.stdout, "Left out of the deploy to static environments, 'static-deploy-skip' is set: skipped-app")
})

Deno.test('ci-cd-gitops takes every CI/CD App token by the client ID', async () => {
  const text = await Deno.readTextFile(gitopsWorkflowPath)
  const workflow = parseYaml(text) as Workflow
  const tokenSteps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []).filter((step) => step.uses?.startsWith('dsb-norge/github-actions/get-github-app-installation-token@'))
  assertEquals(tokenSteps.length, 5)
  for (const step of tokenSteps) {
    assertEquals(step.with?.['github-app-client-id'], '${{ vars.ORG_CICD_APP_CLIENT_ID }}')
    assertEquals(step.with?.['github-app-id'], undefined)
    assertEquals(step.with?.['github-app-installation-id'], '${{ vars.ORG_CICD_APP_INSTALLATION_ID }}')
  }
  assert(!text.includes('ORG_CICD_APP_ID'), 'ci-cd-gitops.yml still names ORG_CICD_APP_ID')
  assertStringIncludes(text, '#   - vars.ORG_CICD_APP_CLIENT_ID ')
})
