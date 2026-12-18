import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AgentMain } from '../agent-main.js'

class SignedChannelFixture
{
    // Must stay in step with container-ci's start smoke: it accepts a no-configuration start only when the image
    // exits non-zero AND its log matches the refusal pattern. hive-agent uses the default pattern from
    // pragmatic-release-toolkit's ContainerProfiles, so the refusal below must match it or the smoke fails.
    public static readonly SmokeRefusalPattern = /is required|required environment|must be set/i
    public static readonly TrustRootFile = 'PRAGMATIC_AGENT_TRUST_ROOT_FILE'
    public static readonly LegacyRetired = /legacy bearer agent channel is retired/
}

describe('the agent refuses to start without a signed channel (C5.3)', () =>
{
    const F = SignedChannelFixture

    it('refuses when the pinned trust root file is unset, matching the start-smoke refusal pattern', () =>
    {
        assert.throws(() => AgentMain.RequireSignedChannel({}), error => error instanceof Error && F.SmokeRefusalPattern.test(error.message))
    })

    it('names the trust root variable and the retired legacy channel in the refusal', () =>
    {
        assert.throws(() => AgentMain.RequireSignedChannel({ [F.TrustRootFile]: '  ' }), error => error instanceof Error && error.message.includes(F.TrustRootFile) && F.LegacyRetired.test(error.message))
    })

    it('does not refuse when the trust root file is set', () =>
    {
        AgentMain.RequireSignedChannel({ [F.TrustRootFile]: '/run/secrets/trust-root' })
    })
})
