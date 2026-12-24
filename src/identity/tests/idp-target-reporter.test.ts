import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    AgentChannelFailure, AgentChannelUnavailableError, ConsoleAddress, HiveLevel, MessageKind, Participant, SigningKeyPair,
    TenantIdpTargetHandover, type IAgentChannel, type SignedEnvelope,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { EnrolmentState, type EnrolmentRecord } from '../../enrolment/enrolment-state.js'
import { HiveEnrolment } from '../../enrolment/hive-enrolment.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { HiveSigning } from '../hive-signing.js'
import { IdpTargetReporter } from '../idp-target-reporter.js'
import { InClusterIdpTargetSource } from '../idp-target-source.js'

class ReporterWorld
{
    public static readonly IdpNamespace = 'pragmatic-idp-acme'
    public readonly Clock = new FakeClock()
    public readonly Platform = new FakePlatform(this.Clock)
    public readonly Channel = new FlakyChannel(new FakeAgentChannel(this.Platform))
    public readonly Kube = new FakeHiveKube()
    public readonly Key = SigningKeyPair.Generate()
    public readonly Failures: unknown[] = []
    public NoTargetLogs = 0
    public Signing!: HiveSigning
    public Record!: EnrolmentRecord

    public static async Enrolled(): Promise<ReporterWorld>
    {
        const world = new ReporterWorld()
        const state = new EnrolmentState(world.Kube, 'pragmatic-system', world.Platform.TrustRoot)
        const enrolment = new HiveEnrolment({ Key: world.Key, Channel: world.Channel, State: state, PinnedTrustRoot: world.Platform.TrustRoot, Tenant: 'acme', EngineVersion: '0.1.0', Clock: world.Clock })
        world.Record = await enrolment.Enrol({ Code: world.Platform.IssueHiveCode('acme', HiveLevel.Hosted), Level: HiveLevel.Hosted, ConsoleAddress: ConsoleAddress.OwnDomain('console.acme.example') })
        world.Signing = new HiveSigning(world.Key, world.Record.HiveId, world.Kube, 'pragmatic-system', world.Clock)
        return world
    }

    public Seed(adminToken: string, ca: string): void
    {
        const I = ReporterWorld.IdpNamespace
        this.Kube.Secrets.set(FakeHiveKube.Key(I, InClusterIdpTargetSource.AdminSecretName), { [InClusterIdpTargetSource.AdminTokenKey]: adminToken })
        this.Kube.Secrets.set(FakeHiveKube.Key(I, InClusterIdpTargetSource.TlsSecretName), { [InClusterIdpTargetSource.CaKey]: ca })
    }

    public Reporter(): IdpTargetReporter
    {
        return new IdpTargetReporter({
            Signing: this.Signing, Channel: this.Channel, Source: new InClusterIdpTargetSource(this.Kube, ReporterWorld.IdpNamespace),
            SealingKey: this.Record.SealingKey!, Hive: Participant.Hive(this.Record.HiveId), Tenant: this.Record.Tenant, Clock: this.Clock,
            Log: { Failed: error => this.Failures.push(error), NoTarget: () => this.NoTargetLogs++ },
        })
    }

    public Reported(): TenantIdpTargetHandover[]
    {
        return this.Platform.ReceivedOf<TenantIdpTargetHandover>(MessageKind.TenantIdpTargetHandover)
    }

    public Opened(handover: TenantIdpTargetHandover): { AdminToken: string, Ca: string }
    {
        const secret = handover.Open(this.Platform.SealingKey, Participant.Hive(this.Record.HiveId))
        return { AdminToken: secret.AdminToken, Ca: secret.Ca }
    }
}

/** A channel that fails while told to, else forwards to the platform. */
class FlakyChannel implements IAgentChannel
{
    public Down = false

    public constructor(private readonly inner: IAgentChannel)
    {
    }

    public Exchange(request: SignedEnvelope): Promise<SignedEnvelope | null>
    {
        return this.Down ? Promise.reject(new AgentChannelUnavailableError(AgentChannelFailure.Refused, 503, null)) : this.inner.Exchange(request)
    }
}

describe('IdpTargetReporter', () =>
{
    it('seals the tenant IdP admin token and CA to the platform key at the first tick after enrolment', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Seed('admin-token-1', 'ca-pem-1')
        await world.Reporter().Tick()
        const sent = world.Reported()
        assert.equal(sent.length, 1)
        assert.equal(sent[0]!.Tenant, 'acme')
        assert.deepEqual(world.Opened(sent[0]!), { AdminToken: 'admin-token-1', Ca: 'ca-pem-1' })
    })

    it('the target not seeded yet sends nothing and says so on the first miss', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter()
        await reporter.Tick()
        await reporter.Tick()
        assert.equal(world.Reported().length, 0)
        assert.equal(world.NoTargetLogs, 1)
    })

    it('keeps surfacing a stuck handover on a backoff, not just once', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter()
        for (let i = 0; i < IdpTargetReporter.NoTargetReLogEvery; i++)
        {
            await reporter.Tick()
        }
        assert.equal(world.Reported().length, 0)
        // Logged on the first miss and again at NoTargetReLogEvery consecutive misses.
        assert.equal(world.NoTargetLogs, 2)
    })

    it('an unchanged target is not re-sent before a day has passed, and is re-sent daily', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Seed('admin-token-1', 'ca-pem-1')
        const reporter = world.Reporter()
        await reporter.Tick()
        world.Clock.Advance(60_000)
        await reporter.Tick()
        world.Clock.Advance(IdpTargetReporter.DailyMs - 61_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
        world.Clock.Advance(1_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 2)
    })

    it('a changed token or CA is re-reported with a higher rotation', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Seed('admin-token-1', 'ca-pem-1')
        const reporter = world.Reporter()
        await reporter.Tick()
        world.Clock.Advance(30_000)
        world.Seed('admin-token-2', 'ca-pem-1')
        await reporter.Tick()
        const sent = world.Reported()
        assert.equal(sent.length, 2)
        assert.ok(sent[1]!.Rotation > sent[0]!.Rotation)
        assert.deepEqual(world.Opened(sent[1]!), { AdminToken: 'admin-token-2', Ca: 'ca-pem-1' })
    })

    it('a report the platform did not take is sent again at the next tick', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Seed('admin-token-1', 'ca-pem-1')
        const reporter = world.Reporter()
        world.Channel.Down = true
        await assert.rejects(reporter.Tick())
        assert.equal(world.Reported().length, 0)
        world.Channel.Down = false
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
    })

    it('a failed tick is logged', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Reporter().TickFailed(new Error('boom'), 60_000)
        assert.equal(world.Failures.length, 1)
    })
})
