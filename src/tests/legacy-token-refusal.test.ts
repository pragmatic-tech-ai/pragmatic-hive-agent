import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AgentSettings } from '../agent-settings.js'

class LegacyTokenFixture
{
    public static readonly Token = 'PRAGMATIC_AGENT_TOKEN'
    public static readonly TokenFile = 'PRAGMATIC_AGENT_TOKEN_FILE'
    public static readonly Retired = /legacy bearer agent channel is retired/
}

describe('the legacy bearer agent channel is retired (C5.3)', () =>
{
    const F = LegacyTokenFixture

    it('the agent refuses PRAGMATIC_AGENT_TOKEN', () =>
    {
        assert.throws(() => AgentSettings.RefuseLegacyToken({ [F.Token]: 'a-token' }), error => error instanceof Error && error.message.includes(F.Token) && F.Retired.test(error.message))
    })

    it('the agent refuses PRAGMATIC_AGENT_TOKEN_FILE', () =>
    {
        assert.throws(() => AgentSettings.RefuseLegacyToken({ [F.TokenFile]: '/var/run/secrets/token' }), error => error instanceof Error && error.message.includes(F.TokenFile) && F.Retired.test(error.message))
    })

    it('the refusal never carries the token value', () =>
    {
        assert.throws(() => AgentSettings.RefuseLegacyToken({ [F.Token]: 'super-secret-value' }), error => error instanceof Error && !error.message.includes('super-secret-value'))
    })

    it('unset or empty variables start as before', () =>
    {
        AgentSettings.RefuseLegacyToken({})
        AgentSettings.RefuseLegacyToken({ [F.Token]: '', [F.TokenFile]: '' })
    })

    it('the started settings refuse a set token and carry no token', () =>
    {
        const env = { PRAGMATIC_AGENT_REGISTRY_URL: 'https://c.example', PRAGMATIC_AGENT_HIVE_ID: 'h1' }
        assert.equal('Token' in AgentSettings.From(env), false)
        assert.throws(() => AgentSettings.From({ ...env, [F.Token]: 'x' }), /PRAGMATIC_AGENT_TOKEN/)
    })
})
