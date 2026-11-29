import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    AgentChannelFailure, AgentChannelUnavailableError, ConsoleAddress, HiveLevel, MessageKind, SigningKeyPair,
    type IAgentChannel, type ServiceAccountKeys, type SignedEnvelope,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { EnrolmentState } from '../../enrolment/enrolment-state.js'
import { HiveEnrolment } from '../../enrolment/hive-enrolment.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { HiveSigning } from '../hive-signing.js'
import { InClusterIssuerKeySource, IssuerKeys, type IIssuerKeySource } from '../issuer-key-source.js'
import { ServiceAccountKeysReporter } from '../service-account-keys-reporter.js'

class KeyFixture
{
    public static readonly Issuer = 'https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa'
    public static readonly Modulus = 'sXchDaQebHnPiGvyDOAT4saGEUetSyo9MKLOoWFsueri23bOdgWp4Dy1WlUzewbgBHod5pcM9H95GQRV3JDXboIRROSBigeC5yjU1hGzHHyXss8UDprecbAYxknTcQkhslANGRUZmdTOQ5qTRsLAt6BTYuyvVRdhS8exSZEy_c4gs_7svlJJQ4H9_NxsiIoLwAEk7-Q3UXERGYw_75IDrGA84-lA_-Ct4eTlXHBIY2EaV7t7LjJaynVJCpkv4LKjTTAumiGUIuQhrNhZLuF_CRWrTRsIPq8tQhOFxfdbp5ZzXRYPEO3fWg56tzVhEuSwjTpTrVJdEBqBFg8JbwFo2Q'

    public static Rsa(kid: string): Record<string, string>
    {
        return { kty: 'RSA', kid, use: 'sig', alg: 'RS256', n: KeyFixture.Modulus, e: 'AQAB' }
    }
}

/** An issuer whose key set the test changes between ticks, as a rotation does. */
class ChangingSource implements IIssuerKeySource
{
    public Poison: Record<string, string> | undefined
    public Issuer = KeyFixture.Issuer

    public constructor(public Kids: string[])
    {
    }

    public async Read(): Promise<IssuerKeys>
    {
        const keys: unknown[] = this.Kids.map(kid => KeyFixture.Rsa(kid))
        if (this.Poison !== undefined)
        {
            keys.push(this.Poison)
        }
        return new IssuerKeys(this.Issuer, keys)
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
    public ForeignIssuerLogs = 0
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

    public Reporter(source: IIssuerKeySource): ServiceAccountKeysReporter
    {
        return new ServiceAccountKeysReporter({ Signing: this.Signing, Channel: this.Channel, Source: source, Clock: this.Clock, Log: { Failed: error => this.Failures.push(error), NotPlatformIssuer: () => this.ForeignIssuerLogs++ } })
    }

    public Reported(): ServiceAccountKeys[]
    {
        return this.Platform.ReceivedOf<ServiceAccountKeys>(MessageKind.ServiceAccountKeys)
    }
}

describe('ServiceAccountKeysReporter', () =>
{
    it('reports the issuer and its keys, signed by the hive, at the first tick after enrolment', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        await world.Reporter(new ChangingSource(['k1'])).Tick()
        const sent = world.Reported()
        assert.equal(sent.length, 1)
        assert.equal(sent[0]!.Issuer, KeyFixture.Issuer)
        assert.deepEqual(sent[0]!.Keys.map(key => key.KeyId), ['k1'])
    })

    it('an unchanged key set is not re-sent before a day has passed, and is re-sent daily', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter(new ChangingSource(['k1']))
        await reporter.Tick()
        world.Clock.Advance(60_000)
        await reporter.Tick()
        world.Clock.Advance(ServiceAccountKeysReporter.DailyMs - 61_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
        world.Clock.Advance(1_000)
        await reporter.Tick()
        assert.equal(world.Reported().length, 2)
    })

    it('keys are re-reported after rotation', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new ChangingSource(['k1'])
        const reporter = world.Reporter(source)
        await reporter.Tick()
        source.Kids = ['k1', 'k2']
        world.Clock.Advance(30_000)
        await reporter.Tick()
        source.Kids = ['k2']
        world.Clock.Advance(30_000)
        await reporter.Tick()
        assert.deepEqual(world.Reported().map(sent => sent.Keys.map(key => key.KeyId)), [['k1'], ['k1', 'k2'], ['k2']])
    })

    it('the order the API server lists the keys in is not a change', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new ChangingSource(['k1', 'k2'])
        const reporter = world.Reporter(source)
        await reporter.Tick()
        source.Kids = ['k2', 'k1']
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
    })

    it('a report the platform did not take is sent again at the next tick', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const reporter = world.Reporter(new ChangingSource(['k1']))
        world.Channel.Down = true
        await assert.rejects(reporter.Tick())
        assert.equal(world.Reported().length, 0)
        world.Channel.Down = false
        await reporter.Tick()
        assert.equal(world.Reported().length, 1)
    })

    it('a key set carrying private key material is never sent', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new ChangingSource(['k1'])
        source.Poison = { ...KeyFixture.Rsa('k2'), d: 'AQAB' }
        await assert.rejects(world.Reporter(source).Tick())
        assert.equal(world.Reported().length, 0)
    })

    it('a cluster whose issuer is not the platform\'s reports nothing and says so once', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        const source = new ChangingSource(['k1'])
        source.Issuer = 'https://kubernetes.default.svc.cluster.local'
        const reporter = world.Reporter(source)
        await reporter.Tick()
        await reporter.Tick()
        assert.equal(world.Reported().length, 0)
        assert.equal(world.ForeignIssuerLogs, 1)
    })

    it('a failed tick is logged', async () =>
    {
        const world = await ReporterWorld.Enrolled()
        world.Reporter(new ChangingSource(['k1'])).TickFailed(new Error('boom'), 60_000)
        assert.equal(world.Failures.length, 1)
    })
})

describe('InClusterIssuerKeySource', () =>
{
    it('reads the issuer from the discovery document and the keys from /openid/v1/jwks with the agent\'s own token', async () =>
    {
        const paths: string[] = []
        class Canned extends InClusterIssuerKeySource
        {
            protected override async Send(method: string, path: string): Promise<{ status: number, body: string }>
            {
                paths.push(method + ' ' + path)
                return path === '/openid/v1/jwks'
                    ? { status: 200, body: JSON.stringify({ keys: [KeyFixture.Rsa('k1')] }) }
                    : { status: 200, body: JSON.stringify({ issuer: KeyFixture.Issuer, jwks_uri: KeyFixture.Issuer + '/keys' }) }
            }
        }
        const read = await new Canned().Read()
        assert.equal(read.Issuer, KeyFixture.Issuer)
        assert.deepEqual(read.Keys, [KeyFixture.Rsa('k1')])
        assert.deepEqual(paths.sort(), ['GET /.well-known/openid-configuration', 'GET /openid/v1/jwks'])
    })

    it('an API server that refuses the read is an error, not an empty key set', async () =>
    {
        class Refusing extends InClusterIssuerKeySource
        {
            protected override async Send(): Promise<{ status: number, body: string }>
            {
                return { status: 403, body: '' }
            }
        }
        await assert.rejects(new Refusing().Read(), /403/)
    })
})
