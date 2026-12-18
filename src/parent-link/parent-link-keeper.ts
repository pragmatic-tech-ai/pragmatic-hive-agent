import type { IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { IHiveKube } from '../kube/hive-kube.js'
import { ParentLinkAccess } from './parent-link-access.js'
import type { IParentLinkGrants } from './platform-parent-link-grants.js'

/** What the keeper reports: events only, never the link's secret. */
export interface IParentLinkLog
{
    Event(event: string): void
}

export interface ParentLinkKeeperParts
{
    Grants: IParentLinkGrants
    Kube: IHiveKube
    /** The engine namespace(s) the tenant-admin reads the `pragmatic-parent-link` Secret from (the engine's own namespace). */
    Namespaces: readonly string[]
    Clock: IProtocolClock
    Log: IParentLinkLog
}

/**
 * Keeps the hive's `pragmatic-parent-link` Secret current (T-B5, federated-parent IdP). At start, and again 12 hours
 * before the grant runs out (a grant lasts 24), it asks the platform for its tenant realm's parent link over the signed
 * channel and writes the `Opaque` Secret (issuer / client_id / client_secret / group / groups_claim) into the engine
 * namespace, created or patched and never read back — the enrolment seeder reads it and wires the realm to its org
 * parent. A platform that answers no link (a local-only tenant) changes nothing in the cluster: the seeder leaves the
 * realm on its local accounts, and the agent asks again an hour later, so a link provisioned later is picked up.
 */
export class ParentLinkGrantKeeper
{
    public static readonly TickMs = 60_000
    /** A grant is renewed when this much of its 24 hours is left, so a rotated secret is picked up. */
    public static readonly RenewBeforeExpiryMs = 12 * 3_600_000
    public static readonly RetryAfterNoLinkMs = 3_600_000
    private static readonly ManagedByLabel = 'app.kubernetes.io/managed-by'
    private static readonly ManagedBy = 'pragmatic-hive-agent'
    private static readonly GrantedEvent = 'parent-link-granted'
    private static readonly NoLinkEvent = 'parent-link-none'
    private static readonly WriteFailedEvent = 'parent-link-secret-failed'

    private access: ParentLinkAccess | undefined
    private nextRequestAt = 0
    private written = new Set<string>()

    public constructor(private readonly parts: ParentLinkKeeperParts)
    {
    }

    /** What the loop calls: ask when a link is due, write the Secret where it is missing. */
    public async Tick(): Promise<void>
    {
        const now = this.parts.Clock.Now().getTime()
        if (now >= this.nextRequestAt && (this.access === undefined || now >= this.RenewAt(this.access)))
        {
            await this.Renew(now)
        }
        const access = this.access
        if (access === undefined || access.ExpiresAt.getTime() <= now)
        {
            return
        }
        await this.WriteMissing(access)
    }

    public TickFailed(_error: unknown, _backoffMs: number): void
    {
        this.parts.Log.Event(ParentLinkGrantKeeper.WriteFailedEvent)
    }

    private RenewAt(access: ParentLinkAccess): number
    {
        return access.ExpiresAt.getTime() - ParentLinkGrantKeeper.RenewBeforeExpiryMs
    }

    private async Renew(now: number): Promise<void>
    {
        const K = ParentLinkGrantKeeper
        const granted = await this.parts.Grants.Request()
        if (granted === null)
        {
            this.nextRequestAt = now + K.RetryAfterNoLinkMs
            this.parts.Log.Event(K.NoLinkEvent)
            return
        }
        this.access = granted
        this.written = new Set<string>()
        this.parts.Log.Event(K.GrantedEvent)
    }

    /** Writes the Secret into every namespace that does not have this grant's yet; one that fails is tried again next tick. */
    private async WriteMissing(access: ParentLinkAccess): Promise<void>
    {
        const K = ParentLinkGrantKeeper
        const labels = { [K.ManagedByLabel]: K.ManagedBy }
        const data = access.SecretData()
        for (const namespace of this.parts.Namespaces)
        {
            if (this.written.has(namespace))
            {
                continue
            }
            try
            {
                await this.parts.Kube.PutOpaqueSecret(namespace, ParentLinkAccess.SecretName, data, labels)
                this.written.add(namespace)
            }
            catch
            {
                this.parts.Log.Event(K.WriteFailedEvent)
            }
        }
    }
}
