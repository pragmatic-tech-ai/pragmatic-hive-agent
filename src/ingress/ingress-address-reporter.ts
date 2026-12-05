import { HiveIngressAddress, MessageKind, type IAgentChannel, type IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { IReportLog } from '../enrolment/hive-reporter.js'
import type { HiveSigning } from '../identity/hive-signing.js'
import type { ITickTarget } from '../tick-loop.js'
import type { IIngressAddressSource } from './ingress-address-source.js'

/** What the reporter logs besides a failed tick. */
export interface IIngressAddressLog extends IReportLog
{
    /** The source has no address to report (yet): nothing is sent (logged once, not at every tick). */
    NoAddress(): void
}

export interface IngressAddressReporterOptions
{
    /** The hive's signing identity: the address is signed as the enrolled hive. */
    Signing: HiveSigning
    Channel: IAgentChannel
    /** The cluster's observed ingress address, or the configured override. */
    Source: IIngressAddressSource
    Clock: IProtocolClock
    Log: IIngressAddressLog
}

/**
 * Tells the platform the address this hive's ingress is reached at: the signed `hive.ingress-address` message, sent at the
 * first tick after enrolment, whenever the address changes, and once a day otherwise, so the platform keeps the hive's DNS
 * record pointing at it. A report is counted sent only once the platform took it, so a failed one is retried at the next
 * tick; a source with no address yet sends nothing (logged once) and is asked again at the next tick. Whether the hive
 * reports at all (a direct hive-subdomain hive only) is decided where the reporter is wired.
 */
export class IngressAddressReporter implements ITickTarget
{
    public static readonly DailyMs = 24 * 60 * 60 * 1000

    private lastSentAt: number | undefined
    private lastSentAddress: string | undefined
    private noAddressLogged = false

    public constructor(private readonly options: IngressAddressReporterOptions)
    {
    }

    public async Tick(): Promise<void>
    {
        const o = this.options
        const address = await o.Source.Read()
        if (address === undefined)
        {
            if (!this.noAddressLogged)
            {
                this.noAddressLogged = true
                o.Log.NoAddress()
            }
            return
        }
        const now = o.Clock.Now().getTime()
        const unchanged = address === this.lastSentAddress
        if (unchanged && this.lastSentAt !== undefined && now - this.lastSentAt < IngressAddressReporter.DailyMs)
        {
            return
        }
        await o.Channel.Exchange(o.Signing.Sign(MessageKind.HiveIngressAddress, HiveIngressAddress.Create(address)))
        this.lastSentAddress = address
        this.lastSentAt = now
    }

    public TickFailed(error: unknown, backoffMs: number): void
    {
        this.options.Log.Failed(error, backoffMs)
    }
}
