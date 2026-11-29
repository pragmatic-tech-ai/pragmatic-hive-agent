import { EnvelopeSigner, EnvironmentReadiness, EnvironmentStatus, MessageKind, Participant, RegistryGrant, RegistryGrantToken } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import type { IEnvironmentSource } from '../../enrolment/environment-sources.js'
import { EngineWorkload, EngineWorkloads } from '../../intents/engine-workloads.js'
import { RolloutWatch } from '../../intents/rollout-watch.js'
import { KubeContainer, KubeWorkloadKind } from '../../kube/hive-kube.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { EngineRepointer, RepointOutcome, type IRepointLog } from '../engine-repointer.js'
import type { IRegistryGrants } from '../platform-registry-grants.js'
import { RegistryAccess } from '../registry-access.js'
import { RegistryGrantKeeper, type IRegistryLog } from '../registry-grant-keeper.js'
import type { IRegistryProbe } from '../registry-probe.js'

/** The grants the platform would give, signed by a fake trust root; none while `Revoked`. */
export class FakeGrants implements IRegistryGrants
{
    public Revoked = false
    public Requests = 0
    private readonly signer: EnvelopeSigner

    public constructor(private readonly platform: FakePlatform, private readonly clock: FakeClock, private readonly hiveId: string)
    {
        this.signer = new EnvelopeSigner(platform.SigningKey, Participant.Platform, clock)
    }

    public async Request(): Promise<RegistryAccess | null>
    {
        this.Requests += 1
        if (this.Revoked)
        {
            return null
        }
        const grant = RegistryGrant.Issue(this.hiveId, this.clock.Now())
        const envelope = this.signer.Sign(MessageKind.RegistryGrant, Participant.Hive(this.hiveId), grant, RegistryGrant.LifetimeMs)
        return new RegistryAccess(this.hiveId, RegistryGrantToken.Of(envelope).Text, grant.IssuedAt, grant.ExpiresAt)
    }
}

/** The environments the console lists. */
export class FakeEnvironments implements IEnvironmentSource
{
    public Names: string[] = []

    public async Environments(): Promise<EnvironmentStatus[]>
    {
        return this.Names.map(name => new EnvironmentStatus(name, EnvironmentReadiness.Ready, null))
    }
}

/** The proxy as the probe sees it: the digests it serves. */
export class FakeProbe implements IRegistryProbe
{
    public readonly Asked: string[] = []
    public Refuses = new Set<string>()

    public async Serves(_access: RegistryAccess, repositoryPath: string, digest: string): Promise<boolean>
    {
        this.Asked.push(repositoryPath + '@' + digest)
        return !this.Refuses.has(digest)
    }
}

export class RecordedEvents implements IRegistryLog, IRepointLog
{
    public readonly Events: string[] = []

    public Event(event: string, workload?: string): void
    {
        this.Events.push(workload === undefined ? event : event + ' ' + workload)
    }
}

/** A hive's engine in the fake cluster: the four workloads on ghcr.io images, the keeper and re-pointer over them. */
export class KeeperWorld
{
    public static readonly HiveId = 'hvaaaaaaaaaa'
    public static readonly Namespace = 'pragmatic-system'
    public static readonly IdpNamespace = 'pragmatic-idp-acme'
    public static readonly ConsoleName = 'pragmatic-tenant-admin-acme'
    public static readonly IdpName = 'pragmatic-idp-acme'
    public static readonly AgentName = 'pragmatic-hive-acme-hive-agent'
    public static readonly PostgresName = 'pragmatic-postgres'
    public readonly Clock = new FakeClock()
    public readonly Platform = new FakePlatform(this.Clock)
    public readonly Kube = new FakeHiveKube()
    public readonly Grants = new FakeGrants(this.Platform, this.Clock, KeeperWorld.HiveId)
    public readonly Environments = new FakeEnvironments()
    public readonly Probe = new FakeProbe()
    public readonly Events = new RecordedEvents()
    public readonly Workloads: EngineWorkloads

    public constructor()
    {
        const W = EngineWorkloads
        this.Workloads = new EngineWorkloads([
            new EngineWorkload(W.ConsoleComponent, KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.ConsoleName, undefined),
            new EngineWorkload(W.IdpComponent, KeeperWorld.IdpNamespace, KubeWorkloadKind.Deployment, KeeperWorld.IdpName, undefined),
            new EngineWorkload(W.PostgresComponent, KeeperWorld.Namespace, KubeWorkloadKind.StatefulSet, KeeperWorld.PostgresName, undefined),
            new EngineWorkload(W.AgentComponent, KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.AgentName, undefined),
        ])
        this.Kube.AddWorkload(KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.ConsoleName, KeeperWorld.Ghcr('pragmatic-tenant-admin', 'a'), 'console', [new KubeContainer('seed', KeeperWorld.Ghcr('pragmatic-ui-unpack', 'b'))])
        this.Kube.AddWorkload(KeeperWorld.IdpNamespace, KubeWorkloadKind.Deployment, KeeperWorld.IdpName, KeeperWorld.Ghcr('pragmatic-tenant-idp', 'c'), 'idp')
        this.Kube.AddWorkload(KeeperWorld.Namespace, KubeWorkloadKind.StatefulSet, KeeperWorld.PostgresName, KeeperWorld.Ghcr('pragmatic-postgres', 'd'), 'postgres')
        this.Kube.AddWorkload(KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.AgentName, KeeperWorld.Ghcr('pragmatic-hive-agent', 'e'), 'agent')
    }

    public static Digest(seed: string): string
    {
        return 'sha256:' + seed.repeat(64).slice(0, 64)
    }

    public static Ghcr(app: string, seed: string): string
    {
        return 'ghcr.io/pragmatic-tech-ai/' + app + '@' + KeeperWorld.Digest(seed)
    }

    public Repointer(): EngineRepointer
    {
        return new EngineRepointer(this.Kube, this.Workloads, this.Probe, new RolloutWatch({ TimeoutMs: 1000, PollMs: 10, Sleep: ms => { this.Clock.Advance(ms); return Promise.resolve() }, Now: () => this.Clock.Now().getTime() }), this.Events)
    }

    public Keeper(withRepointer: boolean = true): RegistryGrantKeeper
    {
        return new RegistryGrantKeeper({
            Grants: this.Grants, Kube: this.Kube, Namespaces: [KeeperWorld.Namespace, KeeperWorld.IdpNamespace], Environments: this.Environments, Clock: this.Clock, Log: this.Events,
            ...(withRepointer ? { Repointer: this.Repointer() } : {}),
        })
    }

    /** Every image of every engine container and init container, by workload name. */
    public Images(): Record<string, string[]>
    {
        const images: Record<string, string[]> = {}
        for (const workload of this.Workloads.All())
        {
            const object = this.Kube.Workload(workload.Namespace, workload.Kind, workload.Name)
            images[workload.Name] = [...(object?.Containers ?? []), ...(object?.InitContainers ?? [])].map(container => container.Image)
        }
        return images
    }
}

export type { RepointOutcome }
