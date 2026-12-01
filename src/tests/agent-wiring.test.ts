import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AgentWiring } from '../agent-wiring.js'

const MissingKey = 'PRAGMATIC_AGENT_TEST_MISSING_KEY'
const MissingMessage = 'missing required environment variable PRAGMATIC_AGENT_TEST_MISSING_KEY'

test('label selector is hive equality AND environment-label presence', () =>
{
    assert.equal(AgentWiring.LabelSelector('h-1'), 'pragmatic/hive=h-1,pragmatic/environment')
})

test('environment name strips the pragmatic-env- prefix', () =>
{
    assert.equal(AgentWiring.EnvironmentName('pragmatic-env-prod'), 'prod')
    assert.equal(AgentWiring.EnvironmentName('other-ns'), 'other-ns')
})

test('Required throws the fixed message for a missing env var', () =>
{
    delete process.env[MissingKey]
    assert.throws(() => AgentWiring.Required(MissingKey), new Error(MissingMessage))
})

test('environment name edge cases: bare prefix yields empty, unprefixed is unchanged', () =>
{
    assert.equal(AgentWiring.EnvironmentName('pragmatic-env-'), '')
    assert.equal(AgentWiring.EnvironmentName('kube-system'), 'kube-system')
})
