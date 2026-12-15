import { parseYaml } from 'common/deps.ts'
import { join } from 'common/deps.ts'
import { assert, assertEquals, assertStringIncludes } from 'common/test_deps.ts'

interface WorkflowStep {
  id?: string
  if?: string
  run?: string
  uses?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}

interface WorkflowJob {
  if?: string
  needs?: string | string[]
  permissions?: Record<string, string>
  steps?: WorkflowStep[]
}

interface Workflow {
  on: { workflow_call: { inputs: Record<string, { required?: boolean; default?: unknown }> } }
  jobs: Record<string, WorkflowJob>
}

interface CommandResult {
  success: boolean
  stdout: string
  stderr: string
}

const browserTestsWorkflowPath = '../.github/workflows/browser-tests.yml'
const gitopsWorkflowPath = '../.github/workflows/ci-cd-gitops.yml'

async function readWorkflow(path: string): Promise<Workflow> {
  return parseYaml(await Deno.readTextFile(path)) as Workflow
}

// A step's script, run as the runner runs it, with the given env.
async function runStep(run: string, environment: Record<string, string>): Promise<CommandResult> {
  const result = await new Deno.Command('bash', {
    args: ['-euo', 'pipefail', '-c', run],
    env: { PATH: Deno.env.get('PATH') ?? '', ...environment },
    stdout: 'piped',
    stderr: 'piped',
  }).output()
  return {
    success: result.success,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  }
}

Deno.test('browser-tests takes the script, and leaves when it runs to its caller', async () => {
  const workflow = await readWorkflow(browserTestsWorkflowPath)
  const inputs = workflow.on.workflow_call.inputs
  assertEquals(Object.keys(inputs), ['script', 'runs-on', 'java-version', 'nodejs-version', 'artifacts'])
  assertEquals(inputs['script'].required, true)
  assertEquals(inputs['runs-on'].default, 'builder-app-platform-ghr-ubuntu-large')
  for (const name of ['java-version', 'nodejs-version', 'artifacts']) {
    assertEquals(inputs[name].required, false, name)
    assertEquals(inputs[name].default, '', name)
  }
  assertEquals(Object.keys(workflow.jobs), ['browser-tests'])
  const job = workflow.jobs['browser-tests']
  // The calling workflow's events decide when the tests run: a pull request, a schedule or a run by hand.
  assertEquals(job.if, undefined)
  assertEquals(job.permissions, { contents: 'read', 'id-token': 'write', packages: 'read' })
})

Deno.test('browser-tests is a workflow of its own, and no part of ci-cd-gitops', async () => {
  const gitops = await readWorkflow(gitopsWorkflowPath)
  assertEquals(gitops.jobs['browser-tests'], undefined)
  assertEquals(Object.keys(gitops.on.workflow_call.inputs).filter((name) => name.startsWith('browser-tests')), [])
})

Deno.test('browser-tests gives the script the registry login, and Java and Node.js when asked for', async () => {
  const workflow = await readWorkflow(browserTestsWorkflowPath)
  const steps = workflow.jobs['browser-tests'].steps ?? []
  const index = (id: string) => steps.findIndex((step) => step.id === id)
  const run = index('run-script')
  assert(run > 0)
  // The script is found before anything is logged in to, and run once everything it is given is in place.
  assert(index('find-script') < steps.findIndex((step) => step.uses === 'azure/login@v3'))
  assert(index('acr-login') < run)
  // The identity that pulls images, never the one a build pushes them as.
  assertEquals(steps.find((step) => step.uses === 'azure/login@v3')?.with?.['client-id'], '${{ vars.ORG_ACR_PULL_SERVICE_PRINCIPAL_ID }}')
  const before = steps.slice(0, run)
  const java = before.filter((step) => step.if === "inputs.java-version != ''")
  assertEquals(java.map((step) => step.uses), ['dsb-norge/github-actions/ci-cd/configure-maven-settings@v4', 'actions/setup-java@v5'])
  assertEquals(java[1].with?.['java-version'], '${{ inputs.java-version }}')
  assertEquals(java[1].with?.['overwrite-settings'], false)
  const node = before.filter((step) => step.if === "inputs.nodejs-version != ''")
  assertEquals(node.length, 2)
  assertEquals(node[0].uses, 'actions/setup-node@v6')
  assertEquals(node[0].with?.['node-version'], '${{ inputs.nodejs-version }}')
  assertStringIncludes(node[1].run ?? '', 'package-firewall.githubapp.com')
  // The caller's path reaches the shell through the env alone, never written into the script of a step.
  for (const id of ['find-script', 'run-script']) {
    assertEquals(steps[index(id)].env, { SCRIPT: '${{ inputs.script }}' })
    assert(!(steps[index(id)].run ?? '').includes('${{'))
  }
  // What the caller lists is kept when the script fails too, and only the upload comes after the script.
  const keep = steps[index('keep')]
  assertEquals(index('keep'), steps.length - 1)
  assertEquals(run, steps.length - 2)
  assertEquals((keep.if ?? '').trim(), "${{ !cancelled() && inputs.artifacts != '' }}")
  assertEquals(keep.with?.['path'], '${{ inputs.artifacts }}')
  assertEquals(keep.with?.['if-no-files-found'], 'ignore')
})

Deno.test('browser-tests runs the script, and fails on one that is not a file or that fails', async () => {
  const workflow = await readWorkflow(browserTestsWorkflowPath)
  const steps = workflow.jobs['browser-tests'].steps ?? []
  const find = steps.find((step) => step.id === 'find-script')?.run
  const run = steps.find((step) => step.id === 'run-script')?.run
  assert(find && run)
  const dir = await Deno.makeTempDir({ prefix: 'github-actions-browser-tests-' })
  try {
    const passing = join(dir, 'passing.sh')
    const failing = join(dir, 'failing.sh')
    await Deno.writeTextFile(passing, 'echo "the tests ran"\n')
    await Deno.writeTextFile(failing, 'echo "a test failed"\nexit 3\n')

    assert((await runStep(find, { SCRIPT: passing })).success)
    const passed = await runStep(run, { SCRIPT: passing })
    assert(passed.success)
    assertStringIncludes(passed.stdout, 'the tests ran')

    // A directory, a missing file and no path at all are not a script.
    for (const script of [dir, join(dir, 'missing.sh'), '']) {
      const result = await runStep(find, { SCRIPT: script })
      assert(!result.success, `'${script}' was taken for a script`)
      assertStringIncludes(result.stdout, `::error::script: '${script}' is not a file in this repo`)
    }
    // A path can't write a workflow command of its own into the log.
    const withNewline = await runStep(find, { SCRIPT: 'a\n::warning::b' })
    assert(!withNewline.success)
    assertStringIncludes(withNewline.stdout, "::error::script: 'a ::warning::b' is not a file in this repo")

    const failed = await runStep(run, { SCRIPT: failing })
    assert(!failed.success)
    assertStringIncludes(failed.stdout, 'a test failed')
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})
