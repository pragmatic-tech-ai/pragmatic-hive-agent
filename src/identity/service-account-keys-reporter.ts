import { MessageKind, ServiceAccountKeys, type IAgentChannel, type IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { IReportLog } from '../enrolment/hive-reporter.js'
import type { ITickTarget } from '../tick-loop.js'
import type { HiveSigning } from './hive-signing.js'
import type { IIssuerKeySource } from './issuer-key-source.js'

export interface ServiceAccountKeysReporterOptions
{
    /** The hive's signing identity: the key set is signed as the enrolled hive. */
    Signing: HiveSigning
    Channel: IAgentChannel
    /** The cluster's issuer and keys (the API server's). */
    Source: IIssuerKeySource
    Clock: IProtocolClock
    Log: IReportLog
}

/**
 * Tells the platform the public keys of this cluster's service-account issuer (workload identity): the signed
 * `hive.service-account-keys` message, sent at the first tick after enrolment, whenever the API server's key set
 * changes (a rotation), and once a day otherwise so the platform's copy never ages out. Only the hive's own signature
 * vouches for it; a report is counted sent only once the platform took it, so a failed one is retried at the next tick.
 */
export class ServiceAccountKeysReporter implements ITickTarget
{
    public static readonly DailyMs = 24 * 60 * 60 * 1000

    private lastSentAt: number | undefined
    private lastSentFingerprint: string | undefined

    public constructor(private readonly options: ServiceAccountKeysReporterOptions)
    {
    }

    public async Tick(): Promise<void>
    {
        const o = this.options
        const read = await o.Source.Read()
        const keys = ServiceAccountKeys.Create({ Issuer: read.Issuer, Keys: read.Keys })
        const fingerprint = ServiceAccountKeysReporter.Fingerprint(keys)
        const now = o.Clock.Now().getTime()
        const unchanged = fingerprint === this.lastSentFingerprint
        if (unchanged && this.lastSentAt !== undefined && now - this.lastSentAt < ServiceAccountKeysReporter.DailyMs)
        {
            return
        }
        await o.Channel.Exchange(o.Signing.Sign(MessageKind.ServiceAccountKeys, keys))
        this.lastSentFingerprint = fingerprint
        this.lastSentAt = now
    }

    public TickFailed(error: unknown, backoffMs: number): void
    {
        this.options.Log.Failed(error, backoffMs)
    }

    /** The key set's identity, independent of the order the API server lists the keys in. */
    private static Fingerprint(keys: ServiceAccountKeys): string
    {
        const sorted = keys.ToJson().Keys.map(key => JSON.stringify(Object.entries(key).sort(([a], [b]) => (a < b ? -1 : 1)))).sort()
        return JSON.stringify([keys.Issuer, sorted])
    }
}
