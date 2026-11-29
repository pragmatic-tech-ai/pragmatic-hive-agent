import { DnsChallengeClear, DnsChallengeReady, DnsChallengeRequest, MessageKind, type EnvelopeVerifier, type IAgentChannel } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { HiveSigning } from '../identity/hive-signing.js'
import type { IDnsChallengeAnswers } from './acme-issuer.js'

/** The platform answered a DNS-01 request with anything but `ready` for that name. */
export class DnsChallengeNotReadyError extends Error
{
    private static readonly ErrorName = 'DnsChallengeNotReadyError'
    private static readonly Text = 'the platform did not publish the DNS-01 challenge'

    public constructor()
    {
        super(DnsChallengeNotReadyError.Text)
        this.name = DnsChallengeNotReadyError.ErrorName
    }
}

/**
 * DNS-01 answers through the platform (C5.2): a signed `DnsChallengeRequest` for one of the hive own names, answered
 * `DnsChallengeReady` once the platform has published the TXT record; a signed `DnsChallengeClear` afterwards. The hive
 * has no DNS access of its own: the platform alone writes the zone, and only for the names it recorded for this hive.
 */
export class PlatformDnsAnswers implements IDnsChallengeAnswers
{
    /** What the zone gets to spread before the CA looks (the platform answered once its API showed the record). */
    public static readonly DefaultSettleMs = 5000

    /** `verifier`: the verifier for platform messages to this hive, under the trust root as it is now (PlatformTrust.Verifier). */
    public constructor(
        private readonly signing: HiveSigning,
        private readonly channel: IAgentChannel,
        private readonly verifier: () => EnvelopeVerifier,
        private readonly settleMs: number = PlatformDnsAnswers.DefaultSettleMs)
    {
    }

    public async Publish(name: string, value: string): Promise<void>
    {
        const reply = await this.channel.Exchange(this.signing.Sign(MessageKind.DnsChallengeRequest, DnsChallengeRequest.Create(name, value)))
        if (reply === null || (await this.verifier().Verify(reply, MessageKind.DnsChallengeReady, DnsChallengeReady)).Body.Name !== name)
        {
            throw new DnsChallengeNotReadyError()
        }
        await new Promise(resolve => setTimeout(resolve, this.settleMs))
    }

    public async Clear(name: string): Promise<void>
    {
        await this.channel.Exchange(this.signing.Sign(MessageKind.DnsChallengeClear, DnsChallengeClear.Create(name)))
    }
}
