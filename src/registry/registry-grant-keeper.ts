import type { IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { IEnvironmentSource } from '../enrolment/environment-sources.js'
import type { IHiveKube } from '../kube/hive-kube.js'
import { RegistryAccess } from './registry-access.js'
import type { IRegistryGrants } from './platform-registry-grants.js'
import { RepointOutcome } from './engine-repointer.js'

/** The engine's one-time move to the proxy, as the keeper drives it. */
export interface IEngineRepointer
{
    Repoint(access: RegistryAccess): Promise<RepointOutcome>
}

/** What the keeper reports: events only, never a grant. */
export interface IRegistryLog
{
    Event(event: string): void
}

export interface RegistryGrantKeeperParts
{
    Grants: IRegistryGrants
    Kube: IHiveKube
    /** The engine's namespaces (`pragmatic-system` and the sign-in service's): the Secret is written in each. */
    Namespaces: readonly string[]
    /** The hive's environments: each gets the Secret in `pragmatic-env-<name>`. */
    Environments: IEnvironmentSource
    /** Absent for a Hosted hive: the platform places its images itself. */
    Repointer?: IEngineRepointer
    Clock: IProtocolClock
    Log: IRegistryLog
}

/**
 * Keeps the hive's image pull secret current (C3.5). At start, and again 12 hours before the grant runs out (a grant
 * lasts 24), it asks the platform for a grant over the signed channel and writes the Secret `pragmatic-registry`
 * (`kubernetes.io/dockerconfigjson`, user `hive-<id>`, the grant as the password) into the engine's namespaces and every
 * environment's `pragmatic-env-<name>` namespace, created or patched and never read back. An environment that appears
 * later gets the Secret at the next tick, from the grant in hand. The first grant also starts the engine's move to the
 * proxy (EngineRepointer; again at a later tick while a workload is still pending). A platform that answers no grant (a
 * revoked hive) changes nothing in the cluster: pods keep running on their images and the old Secret stays until it
 * expires; the agent asks again an hour later and renews nothing until a grant comes.
 */
export class RegistryGrantKeeper
{
    public static readonly TickMs = 60_000
    /** A grant is renewed when this much of its 24 hours is left. */
    public static readonly RenewBeforeExpiryMs = 12 * 3_600_000
    public static readonly RetryAfterNoGrantMs = 3_600_000
    public static readonly RetryAfterPendingMs = 10 * 60_000
    public static readonly NamespacePrefix = 'pragmatic-env-'
    private static readonly ManagedByLabel = 'app.kubernetes.io/managed-by'
    private static readonly ManagedBy = 'pragmatic-hive-agent'
    private static readonly GrantedEvent = 'registry-granted'
    private static readonly NoGrantEvent = 'registry-no-grant'
    private static readonly WriteFailedEvent = 'registry-secret-failed'
    private static readonly RepointedEvent = 'registry-repointed'

    private access: RegistryAccess | undefined
    private nextRequestAt = 0
    private nextRepointAt = 0
    private repointed = false
    private written = new Set<string>()

    public constructor(private readonly parts: RegistryGrantKeeperParts)
    {
    }

    /** What the loop calls: ask when a grant is due, write the Secret where it is missing, move the engine once. */
    public async Tick(): Promise<void>
    {
        const K = RegistryGrantKeeper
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
        if (!this.repointed && this.parts.Repointer !== undefined && now >= this.nextRepointAt)
        {
            const outcome = await this.parts.Repointer.Repoint(access)
            this.repointed = outcome === RepointOutcome.Done
            this.nextRepointAt = now + K.RetryAfterPendingMs
            if (this.repointed)
            {
                this.parts.Log.Event(K.RepointedEvent)
            }
        }
    }

    public TickFailed(_error: unknown, _backoffMs: number): void
    {
        this.parts.Log.Event(RegistryGrantKeeper.WriteFailedEvent)
    }

    private RenewAt(access: RegistryAccess): number
    {
        return access.ExpiresAt.getTime() - RegistryGrantKeeper.RenewBeforeExpiryMs
    }

    private async Renew(now: number): Promise<void>
    {
        const K = RegistryGrantKeeper
        const granted = await this.parts.Grants.Request()
        if (granted === null)
        {
            this.nextRequestAt = now + K.RetryAfterNoGrantMs
            this.parts.Log.Event(K.NoGrantEvent)
            return
        }
        this.access = granted
        this.written = new Set<string>()
        this.parts.Log.Event(K.GrantedEvent)
    }

    /** Writes the Secret into every managed namespace that does not have this grant's yet; one that fails is tried again next tick. */
    private async WriteMissing(access: RegistryAccess): Promise<void>
    {
        const K = RegistryGrantKeeper
        const namespaces = [...this.parts.Namespaces, ...(await this.parts.Environments.Environments()).map(environment => K.NamespacePrefix + environment.Name)]
        const labels = { [K.ManagedByLabel]: K.ManagedBy }
        const json = access.DockerConfigJson()
        for (const namespace of namespaces)
        {
            if (this.written.has(namespace))
            {
                continue
            }
            try
            {
                await this.parts.Kube.PutDockerConfigSecret(namespace, RegistryAccess.SecretName, json, labels)
                this.written.add(namespace)
            }
            catch
            {
                this.parts.Log.Event(K.WriteFailedEvent)
            }
        }
    }
}
