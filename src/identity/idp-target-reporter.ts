import { createHash } from 'node:crypto'
import { IdpTargetSecret, MessageKind, TenantIdpTargetHandover, type IAgentChannel, type IProtocolClock, type Participant, type SealingPublicKey } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { IReportLog } from '../enrolment/hive-reporter.js'
import type { ITickTarget } from '../tick-loop.js'
import type { HiveSigning } from './hive-signing.js'
import type { IIdpTargetSource } from './idp-target-source.js'

/** What the reporter logs besides a failed tick. */
export interface IIdpTargetLog extends IReportLog
{
    /**
     * The tenant's IdP admin token or CA is not seeded yet: nothing is sent. `attempts` is the count of consecutive
     * misses — logged on a backoff (the first miss, then every so often) so a stuck handover stays visible instead of
     * going silent after one line.
     */
    NoTarget(attempts: number): void
}

export interface IdpTargetReporterOptions
{
    /** The hive's signing identity: the handover is signed as the enrolled hive. */
    Signing: HiveSigning
    Channel: IAgentChannel
    /** The tenant's in-hive IdP admin token + CA. */
    Source: IIdpTargetSource
    /** The platform's X25519 sealing key, from the enrolment answer: what the handover seals to. */
    SealingKey: SealingPublicKey
    /** This hive's participant: the handover's authenticated issuer context. */
    Hive: Participant
    /** The tenant the handover is keyed by. */
    Tenant: string
    Clock: IProtocolClock
    Log: IIdpTargetLog
}

/**
 * Hands the platform this tenant's in-hive IdP admin target, sealed to the platform key
 * (`MessageKind.TenantIdpTargetHandover`), at the first tick after enrolment, whenever the admin token or CA changes,
 * and once a day otherwise — so a governed action reads the target back from the platform's sealed store without the
 * frontdoor holding cluster-admin over the hive mesh. The rotation number is the send's epoch seconds (monotonic
 * across sends and restarts, no persisted counter; the platform keeps the newest). A target not seeded yet sends
 * nothing (logged on the first miss and then periodically, so a stuck handover stays visible) and is tried again at
 * the next tick. A report is counted sent only once the platform took it,
 * so a failed one is retried at the next tick. Only wired for a Hosted hive whose enrolment carried the platform
 * sealing key.
 */
export class IdpTargetReporter implements ITickTarget
{
    public static readonly DailyMs = 24 * 60 * 60 * 1000
    /** How long a handed-over target stays valid without a refresh; the daily resend keeps it fresh. */
    public static readonly ValidityMs = 7 * 24 * 60 * 60 * 1000
    private static readonly Hash = 'sha256'
    private static readonly Hex = 'hex'
    private static readonly Separator = '\0'
    private static readonly MsPerSecond = 1000
    /** Re-log a still-unseeded target every this-many consecutive misses, so a stuck handover stays visible without a line every tick. */
    public static readonly NoTargetReLogEvery = 12

    private lastSentAt: number | undefined
    private lastSentFingerprint: string | undefined
    private noTargetAttempts = 0

    public constructor(private readonly options: IdpTargetReporterOptions)
    {
    }

    public async Tick(): Promise<void>
    {
        const o = this.options
        const read = await o.Source.Read()
        if (read === undefined)
        {
            this.noTargetAttempts += 1
            if (this.noTargetAttempts === 1 || this.noTargetAttempts % IdpTargetReporter.NoTargetReLogEvery === 0)
            {
                o.Log.NoTarget(this.noTargetAttempts)
            }
            return
        }
        this.noTargetAttempts = 0
        const fingerprint = IdpTargetReporter.Fingerprint(read.AdminToken, read.Ca)
        const now = o.Clock.Now().getTime()
        const unchanged = fingerprint === this.lastSentFingerprint
        if (unchanged && this.lastSentAt !== undefined && now - this.lastSentAt < IdpTargetReporter.DailyMs)
        {
            return
        }
        const handover = TenantIdpTargetHandover.Create({
            Hive: o.Hive,
            Tenant: o.Tenant,
            Rotation: Math.floor(now / IdpTargetReporter.MsPerSecond),
            ExpiresAt: new Date(now + IdpTargetReporter.ValidityMs),
            Secret: new IdpTargetSecret(read.AdminToken, read.Ca),
            SealingKey: o.SealingKey,
        })
        await o.Channel.Exchange(o.Signing.Sign(MessageKind.TenantIdpTargetHandover, handover))
        this.lastSentFingerprint = fingerprint
        this.lastSentAt = now
    }

    public TickFailed(error: unknown, backoffMs: number): void
    {
        this.options.Log.Failed(error, backoffMs)
    }

    /** The target's identity, so an unchanged token and CA are not re-sent before the daily refresh. */
    private static Fingerprint(adminToken: string, ca: string): string
    {
        return createHash(IdpTargetReporter.Hash).update(adminToken).update(IdpTargetReporter.Separator).update(ca).digest(IdpTargetReporter.Hex)
    }
}
