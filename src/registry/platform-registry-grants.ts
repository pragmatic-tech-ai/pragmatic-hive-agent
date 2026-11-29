import { MessageKind, RegistryGrant, RegistryGrantRequest, RegistryGrantToken, type EnvelopeVerifier, type IAgentChannel } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { HiveSigning } from '../identity/hive-signing.js'
import { RegistryAccess } from './registry-access.js'

/** Where the keeper gets the hive's pull grant. */
export interface IRegistryGrants
{
    /** A fresh grant, or null when the platform gave none (it turns a revoked hive away without an answer). */
    Request(): Promise<RegistryAccess | null>
}

/**
 * The pull grant over the signed channel (C3.5): a `RegistryGrantRequest` signed by the hive, answered by a
 * `RegistryGrant` the platform signed under the trust root as the hive holds it now. The reply must verify (kind,
 * issuer, audience, freshness, nonce) and name this hive; the agent keeps the grant's compact text as the password.
 */
export class PlatformRegistryGrants implements IRegistryGrants
{
    /** `verifier`: the verifier for platform messages to this hive, under the trust root as it is now (PlatformTrust.Verifier). */
    public constructor(private readonly signing: HiveSigning, private readonly channel: IAgentChannel, private readonly verifier: () => EnvelopeVerifier)
    {
    }

    public async Request(): Promise<RegistryAccess | null>
    {
        const reply = await this.channel.Exchange(this.signing.Sign(MessageKind.RegistryGrantRequest, RegistryGrantRequest.Create()))
        if (reply === null)
        {
            return null
        }
        const grant = (await this.verifier().Verify(reply, MessageKind.RegistryGrant, RegistryGrant)).Body
        if (grant.HiveId !== this.signing.HiveId)
        {
            return null
        }
        return new RegistryAccess(grant.HiveId, RegistryGrantToken.Of(reply).Text, grant.IssuedAt, grant.ExpiresAt)
    }
}
