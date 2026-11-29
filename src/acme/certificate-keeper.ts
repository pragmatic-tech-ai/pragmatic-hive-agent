import { ComponentReport, ComponentState } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { HiveIdentity } from '../identity/hive-identity.js'
import type { IHiveKube } from '../kube/hive-kube.js'
import type { ITickTarget } from '../tick-loop.js'
import type { IAcmeIssuer, IDnsChallengeAnswers, IssuedCertificate } from './acme-issuer.js'
import { HiveNamesState } from './hive-names-state.js'

/** One certificate the keeper looks after: the name, and the namespace its `<name>-tls` Secret is written in. */
export class CertificateTarget
{
    public constructor(public readonly Name: string, public readonly Namespace: string)
    {
    }

    /** The Secret the ingress controller reads the certificate from. */
    public get SecretName(): string
    {
        return this.Name + CertificateTarget.SecretSuffix
    }

    private static readonly SecretSuffix = '-tls'
}

/** The CA took longer than the keeper waits for one order. */
export class CertificateOrderTimeoutError extends Error
{
    private static readonly ErrorName = 'CertificateOrderTimeoutError'
    private static readonly Text = 'the certificate order did not finish in time'

    public constructor()
    {
        super(CertificateOrderTimeoutError.Text)
        this.name = CertificateOrderTimeoutError.ErrorName
    }
}

/** What the keeper logs: events and error names only, never a certificate, a key or a DNS value. */
export interface ICertificateLog
{
    Event(event: string, name: string): void
    Failed(error: unknown, name: string): void
}

export interface CertificateKeeperOptions
{
    Targets: readonly CertificateTarget[]
    Kube: IHiveKube
    State: HiveNamesState
    Issuer: IAcmeIssuer
    Answers: IDnsChallengeAnswers
    Log: ICertificateLog
    Now?: () => Date
    /** An order that takes longer than this is given up (default 10 minutes), so a hung CA cannot hold the pass. */
    OrderTimeoutMs?: number
}

/**
 * The hive's certificates for its console and sign-in names (C5.2): every name has a publicly trusted certificate whose key
 * is generated here, in memory, written once into the Secret `<name>-tls` (created, or patched; never read back: the
 * date it expires is kept in the ConfigMap `pragmatic-hive-names`) and kept nowhere else. A certificate is ordered
 * (ACME DNS-01 through the platform) when a name has none and renewed, with a new key, 30 days before it expires. A failing
 * order (the DNS API down, the CA unreachable) keeps whatever certificate is serving and is tried again an hour later (a minute
 * later for a name with no certificate yet); the component reports `degraded` once a certificate has 14 days left (or no certificate
 * could be had after an attempt). One name's failure never holds up the other.
 */
export class CertificateKeeper implements ITickTarget
{
    public static readonly Component = 'pragmatic-certificates'
    public static readonly RenewBeforeMs = 30 * 86_400_000
    public static readonly DegradedBeforeMs = 14 * 86_400_000
    public static readonly RenewRetryMs = 3_600_000
    public static readonly FirstRetryMs = 60_000
    public static readonly DefaultOrderTimeoutMs = 10 * 60_000
    /** How often the keeper looks (a failed order is not retried before its own delay). */
    public static readonly TickMs = 60_000
    private static readonly IssuedEvent = 'issued'

    private readonly now: () => Date
    private readonly nextAttempt = new Map<string, number>()
    private readonly failed = new Set<string>()
    private readonly failures = new Map<string, number>()
    /** A certificate the CA issued whose write into the cluster failed: written again, never ordered again (duplicate-certificate limits). */
    private readonly unwritten = new Map<string, IssuedCertificate>()
    private expiries: Readonly<Record<string, string>> = {}

    public constructor(private readonly options: CertificateKeeperOptions)
    {
        this.now = options.Now ?? (() => new Date())
    }

    /** One pass: orders what has no certificate or is within 30 days of expiry; never throws for one name's failure. */
    public async Tick(): Promise<void>
    {
        const C = CertificateKeeper
        const record = await this.options.State.Read()
        this.expiries = record?.Certificates ?? {}
        for (const target of this.options.Targets)
        {
            const left = this.LeftMs(target.Name)
            if (left !== undefined && left > C.RenewBeforeMs)
            {
                this.failed.delete(target.Name)
                continue
            }
            if ((this.nextAttempt.get(target.Name) ?? 0) > this.now().getTime())
            {
                continue
            }
            await this.Order(target, left !== undefined)
        }
    }

    public TickFailed(error: unknown, _backoffMs: number): void
    {
        this.options.Log.Failed(error, CertificateKeeper.Component)
    }

    /** The component the report states: ready, installing (first certificates not yet ordered), or degraded. */
    public Report(): ComponentReport
    {
        const C = CertificateKeeper
        let state = ComponentState.Ready
        for (const target of this.options.Targets)
        {
            const left = this.LeftMs(target.Name)
            const next = left === undefined
                ? (this.failed.has(target.Name) ? ComponentState.Degraded : ComponentState.Installing)
                : (left <= C.DegradedBeforeMs ? ComponentState.Degraded : ComponentState.Ready)
            state = CertificateKeeper.Worse(state, next)
        }
        return new ComponentReport(C.Component, state, null)
    }

    private async Order(target: CertificateTarget, renewing: boolean): Promise<void>
    {
        const C = CertificateKeeper
        const o = this.options
        try
        {
            const issued = this.unwritten.get(target.Name) ?? await this.Issue(target.Name)
            this.unwritten.set(target.Name, issued)
            await o.Kube.PutTlsSecret(target.Namespace, target.SecretName, issued.CertificatePem, issued.PrivateKeyPem, HiveIdentity.Labels)
            await o.State.RecordCertificate(target.Name, issued.NotAfter)
            this.expiries = { ...this.expiries, [target.Name]: issued.NotAfter.toISOString() }
            this.unwritten.delete(target.Name)
            this.nextAttempt.delete(target.Name)
            this.failures.delete(target.Name)
            this.failed.delete(target.Name)
            o.Log.Event(C.IssuedEvent, target.Name)
        }
        catch (error)
        {
            this.failed.add(target.Name)
            const failures = (this.failures.get(target.Name) ?? 0) + 1
            this.failures.set(target.Name, failures)
            // A name with no certificate yet backs off from a minute to an hour (a CA limits orders per hour and per week).
            const wait = renewing ? C.RenewRetryMs : Math.min(C.RenewRetryMs, C.FirstRetryMs * 2 ** (failures - 1))
            this.nextAttempt.set(target.Name, this.now().getTime() + wait)
            o.Log.Failed(error, target.Name)
        }
    }

    /** The CA order for `name`, given up after the deadline. */
    private async Issue(name: string): Promise<IssuedCertificate>
    {
        let timer: NodeJS.Timeout | undefined
        const deadline = new Promise<never>((_resolve, reject) =>
        {
            timer = setTimeout(() => reject(new CertificateOrderTimeoutError()), this.options.OrderTimeoutMs ?? CertificateKeeper.DefaultOrderTimeoutMs)
        })
        try
        {
            return await Promise.race([this.options.Issuer.Issue(name, this.options.Answers), deadline])
        }
        finally
        {
            clearTimeout(timer)
        }
    }

    /** Milliseconds until the name's certificate expires; undefined when none has been issued. */
    private LeftMs(name: string): number | undefined
    {
        const notAfter = this.expiries[name]
        return notAfter === undefined ? undefined : Date.parse(notAfter) - this.now().getTime()
    }

    private static Worse(a: ComponentState, b: ComponentState): ComponentState
    {
        const rank: Record<string, number> = { [ComponentState.Ready]: 0, [ComponentState.Installing]: 1, [ComponentState.Degraded]: 2 }
        return (rank[b] ?? 0) > (rank[a] ?? 0) ? b : a
    }
}
