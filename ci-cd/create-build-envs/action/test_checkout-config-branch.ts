import { assertEquals } from 'common/test_deps.ts'
import { mockCore, mockOutputs, resetMockCore } from 'common/utils/mock-core.ts'
import { setCore } from 'common/deps.ts'
import { run } from './1_checkout-config-branch.ts'

// Replace the real core with the mock
setCore(mockCore)

// Mock Deno.Command to avoid actual git commands
const mockCommandOutput = {
  success: true,
  code: 0,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
}

const mockFailedCommandOutput = {
  success: false,
  code: 1,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
}

// Mock Deno.remove to avoid actual file removal
let _removeCalled = false
const mockDenoRemove = () => {
  _removeCalled = true
}

Deno.test('checkout-config-branch - Successful clone', async () => {
  resetMockCore()
  _removeCalled = false
  const originalDenoCommand = Deno.Command
  const originalDenoRemove = Deno.remove

  // Mock Deno.Command
  Deno.Command = class {
    constructor() {}
    output = () => mockCommandOutput
  } as never

  // Mock Deno.remove
  Deno.remove = mockDenoRemove as never

  mockCore.getInput = (name: string) => {
    if (name === 'app-config-repo') return 'test/repo'
    if (name === 'pr-deploy-app-config-branch') return 'test-branch'
    return ''
  }
  Deno.env.set('GH_TOKEN', 'a-token')

  try {
    await run()
    assertEquals(mockOutputs['ref'], 'test-branch')
  } finally {
    // Restore original Deno.Command and Deno.remove
    Deno.Command = originalDenoCommand
    Deno.remove = originalDenoRemove
    Deno.env.delete('GH_TOKEN')
  }
})

Deno.test('checkout-config-branch - Failed clone', async () => {
  resetMockCore()
  _removeCalled = false
  const originalDenoCommand = Deno.Command
  const originalDenoRemove = Deno.remove

  // Mock Deno.Command to simulate a failed clone
  Deno.Command = class {
    constructor() {}
    output = () => mockFailedCommandOutput
  } as never

  // Mock Deno.remove
  Deno.remove = mockDenoRemove as never

  mockCore.getInput = (name: string) => {
    if (name === 'app-config-repo') return 'test/repo'
    if (name === 'pr-deploy-app-config-branch') return 'test-branch'
    return ''
  }
  Deno.env.set('GH_TOKEN', 'a-token')

  try {
    await run()
    assertEquals(mockOutputs['ref'], 'main')
  } finally {
    // Restore original Deno.Command and Deno.remove
    Deno.Command = originalDenoCommand
    Deno.remove = originalDenoRemove
    Deno.env.delete('GH_TOKEN')
  }
})

Deno.test('checkout-config-branch - No token: nothing is cloned, main is used', async () => {
  resetMockCore()
  const originalDenoCommand = Deno.Command
  let commandsRun = 0
  Deno.Command = class {
    constructor() {
      commandsRun++
    }
    output = () => mockCommandOutput
  } as never

  mockCore.getInput = (name: string) => {
    if (name === 'app-config-repo') return 'test/repo'
    if (name === 'pr-deploy-app-config-branch') return 'test-branch'
    return ''
  }
  for (const token of [undefined, ' ']) {
    if (token === undefined) Deno.env.delete('GH_TOKEN')
    else Deno.env.set('GH_TOKEN', token)
    try {
      await run()
      assertEquals(mockOutputs['ref'], 'main')
      assertEquals(commandsRun, 0, 'No git clone without a token')
    } finally {
      Deno.env.delete('GH_TOKEN')
    }
  }
  Deno.Command = originalDenoCommand
})
