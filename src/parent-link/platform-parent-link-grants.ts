import { MessageKind, ParentLinkGrant, ParentLinkRequest, type EnvelopeVerifier, type IAgentChannel } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { HiveSigning } from '../identity/hive-signing.js'
import { ParentLinkAccess } from './parent-link-access.js'

/** Where the keeper gets the hive's tenant-realm parent link. */
export interface IParentLinkGrants
{
    /** A fresh link, or null when the platform gave none (a local-only tenant is turned away without an answer). */
    Request(): Promise<ParentLinkAccess | null>
}

/**
 * The parent link over the signed channel (T-B5): a `ParentLinkRequest` signed by the hive, answered by a
 * `ParentLinkGrant` the platform signed under the trust root as the hive holds it now. The reply must verify (kind,
 * issuer, audience, freshness, nonce) and name this hive; confidentiality of the carried secret in flight is the
 * enrolled TLS channel's, exactly as the registry grant's is.
 */
export class PlatformParentLinkGrants implements IParentLinkGrants
{
    /** `verifier`: the verifier for platform messages to this hive, under the trust root as it is now (PlatformTrust.Verifier). */
    public constructor(private readonly signing: HiveSigning, private readonly channel: IAgentChannel, private readonly verifier: () => EnvelopeVerifier)
    {
    }

    public async Request(): Promise<ParentLinkAccess | null>
    {
        const reply = await this.channel.Exchange(this.signing.Sign(MessageKind.ParentLinkRequest, ParentLinkRequest.Create()))
        if (reply === null)
        {
            return null
        }
        const grant = (await this.verifier().Verify(reply, MessageKind.ParentLinkGrant, ParentLinkGrant)).Body
        if (grant.HiveId !== this.signing.HiveId)
        {
            return null
        }
        return ParentLinkAccess.Of(grant)
    }
}
