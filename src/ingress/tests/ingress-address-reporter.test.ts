import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    AgentChannelFailure, AgentChannelUnavailableError, ConsoleAddress, HiveLevel, MessageKind, SigningKeyPair,
    type HiveIngressAddress, type IAgentChannel, type SignedEnvelope,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { EnrolmentState } from '../../enrolment/enrolment-state.js'
import { HiveEnrolment } from '../../enrolment/hive-enrolment.js'
import { HiveSigning } from '../../identity/hive-signing.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import type { IIngressAddressSource } from '../ingress-address-source.js'
import { IngressAddressReporter } from '../ingress-address-reporter.js'

/** A source whose address the test changes between ticks, as a load balancer re-provisioning does. */
class StubSource implements IIngressAddressSource
{
    public constructor(public Address: string | undefined)
    {
    }

    public async Read(): Promise<string | undefined>
    {
        return this.Address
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

class ReporterWorld
{
    public readonly Clock = new FakeClock()
    public readonly Platform = new FakePlatform(this.Clock)
    public readonly Channel = new FlakyChannel(new FakeAgentChannel(this.Platform))
    public readonly Kube = new FakeHiveKube()
    public readonly Key = SigningKeyPair.Generate()
    public readonly Failures: unknown[] = []
    public NoAddressLogs = 0
    public Signing!: HiveSigning

    public static async Enrolled(): Promise<ReporterWorld>
    {
        const world = new ReporterWorld()
        const state = new EnrolmentState(world.Kube, 'pragmatic-system', world.Platform.TrustRoot)
        const enrolment = new HiveEnrolment({ Key: world.Key, Channel: world.Channel, State: state, PinnedTrustRoot: world.Platform.TrustRoot, Tenant: 'acme', EngineVersion: '0.1.0', Clock: world.Clock })
        const record = await enrolment.Enrol({ Code: world.Platform.IssueHiveCode('acme', HiveLevel.Enrolled), Level: HiveLevel.Enrolled, ConsoleAddress: ConsoleAddress.OwnDomain('console.acme.example') })
        world.Signing = new HiveSigning(world.Key, record.HiveId, world.Kube, 'pragmatic-system', world.Clock)
        return world
    }

    public Reporter(source: IIngressAddressSource): IngressAddressReporter
    {
        return new IngressAddressReporter({ Signing: this.Signing, Channel: this.Channel, Source: source, Clock: this.Clock, Log: { Failed: error => this.Failures.push(error), NoAddress: () => this.NoAddressLogs++ } })
    }

    public Reported(): HiveIngressAddress[]
    {
        return this.Platform.ReceivedOf<HiveIngressAddress>(MessageKind.HiveIngressAddress)
    }
}

describe('IngressAddressReporter', () =>
{
    it('sends the address on the first tick and not again until it changes', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new StubSource('198.51.100.9')
        const reporter = world.Reporter(source)
        await reporter.Tick()
        assert.deepEqual(world.Reported().map(sent => sent.Address), ['198.51.100.9'])
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
        source.Address = '203.0.113.7'
        await reporter.Tick()
        assert.deepEqual(world.Reported().map(sent => sent.Address), ['198.51.100.9', '203.0.113.7'])
    })

    it('does not resend an unchanged address before the daily interval', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter(new StubSource('198.51.100.9'))
        await reporter.Tick()
        world.Clock.Advance(60_000)
        await reporter.Tick()
        world.Clock.Advance(IngressAddressReporter.DailyMs - 61_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
        world.Clock.Advance(1_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 2)
    })

    it('sends nothing and does not throw when the source has no address, saying so once', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter(new StubSource(undefined))
        await reporter.Tick()
        await reporter.Tick()
        assert.equal(world.Reported().length, 0)
        assert.equal(world.NoAddressLogs, 1)
    })

    it('sends once the address appears after a tick with none', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new StubSource(undefined)
        const reporter = world.Reporter(source)
        await reporter.Tick()
        source.Address = '198.51.100.9'
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
    })

    it('retries after a failed send (counts sent only once the platform took it)', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter(new StubSource('198.51.100.9'))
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
        world.Reporter(new StubSource('198.51.100.9')).TickFailed(new Error('boom'), 60_000)
        assert.equal(world.Failures.length, 1)
    })
})
