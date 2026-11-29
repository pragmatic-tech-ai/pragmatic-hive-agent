import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as x509 from '@peculiar/x509'
import { ComponentState, ConsoleAddress, HiveLevel, MessageKind, type IAgentChannel, type SignedEnvelope } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakeHiveAgent, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { HiveSigning } from '../../identity/hive-signing.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { AcmeClientIssuer } from '../acme-issuer.js'
import { CertificateKeeper, CertificateTarget, type ICertificateLog } from '../certificate-keeper.js'
import { HiveNamesState } from '../hive-names-state.js'
import { PlatformDnsAnswers } from '../platform-dns-answers.js'
import { DnsBoard, FakeAcmeServer } from './fake-acme-server.js'

/** The platform channel with the zone in the middle: what the platform would publish lands on the board the CA reads. */
class BoardChannel implements IAgentChannel
{
    public Down = false
    public Requests = 0

    public constructor(private readonly inner: IAgentChannel, private readonly board: DnsBoard)
    {
    }

    public async Exchange(request: SignedEnvelope): Promise<SignedEnvelope | null>
    {
        const body = request.Body as { Name: string, Value: string }
        if (request.Kind === MessageKind.DnsChallengeRequest)
        {
            this.Requests += 1
            if (this.Down)
            {
                throw new Error('the platform is down')
            }
            this.board.Publish('_acme-challenge.' + body.Name, body.Value)
        }
        else if (request.Kind === MessageKind.DnsChallengeClear)
        {
            this.board.Clear('_acme-challenge.' + body.Name)
        }
        return this.inner.Exchange(request)
    }
}

class RecordingLog implements ICertificateLog
{
    public readonly Lines: string[] = []

    public Event(event: string, name: string): void
    {
        this.Lines.push(event + ' ' + name)
    }

    public Failed(error: unknown, name: string): void
    {
        this.Lines.push('failed ' + name + ' ' + (error instanceof Error ? error.name : 'Error'))
    }
}

class KeeperWorld
{
    public static readonly Console = 'acme-prod.hives.pragmatic-tech.ai'
    public static readonly Idp = 'acme-prod-idp.hives.pragmatic-tech.ai'
    public static readonly Day = 86_400_000
    public readonly Board = new DnsBoard()
    public readonly Acme = new FakeAcmeServer(this.Board)
    public readonly Kube = new FakeHiveKube()
    public readonly Log = new RecordingLog()
    public Now = new Date()
    public Channel!: BoardChannel
    public State!: HiveNamesState
    public Keeper!: CertificateKeeper

    public async Start(): Promise<void>
    {
        await this.Acme.Start()
        this.Acme.Clock = () => this.Now
        const clock = new FakeClock()
        const platform = new FakePlatform(clock)
        const agent = new FakeHiveAgent(new FakeAgentChannel(platform), clock)
        await agent.Enrol(platform.IssueHiveCode('acme', HiveLevel.Enrolled), 'acme', HiveLevel.Enrolled, ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        this.Channel = new BoardChannel(new FakeAgentChannel(platform), this.Board)
        const signing = new HiveSigning(agent.Key, agent.Self.Id, this.Kube, 'pragmatic-system', clock)
        this.State = new HiveNamesState(this.Kube, 'pragmatic-system')
        await this.State.Write(ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        this.Keeper = new CertificateKeeper({
            Targets: [new CertificateTarget(KeeperWorld.Console, 'pragmatic-system'), new CertificateTarget(KeeperWorld.Idp, 'pragmatic-idp-acme')],
            Kube: this.Kube, State: this.State, Issuer: new AcmeClientIssuer(this.Acme.DirectoryUrl),
            Answers: new PlatformDnsAnswers(signing, this.Channel, () => agent.Verifier(), 0), Log: this.Log, Now: () => this.Now,
        })
    }

    public AdvanceDays(days: number): void
    {
        this.Now = new Date(this.Now.getTime() + days * KeeperWorld.Day)
    }

    public async Stop(): Promise<void>
    {
        await this.Acme.Stop()
    }

    public static NotAfterOf(pem: string): Date
    {
        return new x509.X509Certificate(pem).notAfter
    }
}

describe('CertificateKeeper', () =>
{
    const worlds: KeeperWorld[] = []

    async function started(): Promise<KeeperWorld>
    {
        const world = new KeeperWorld()
        worlds.push(world)
        await world.Start()
        return world
    }

    before(() => x509.cryptoProvider.set(globalThis.crypto))
    after(async () =>
    {
        for (const world of worlds)
        {
            await world.Stop()
        }
    })

    it('orders, answers the challenge through the platform, writes the secret and never reads it back', async () =>
    {
        const world = await started()
        assert.equal(world.Keeper.Report().State, ComponentState.Installing)
        await world.Keeper.Tick()
        assert.deepEqual(world.Acme.Orders.sort(), [KeeperWorld.Idp, KeeperWorld.Console].sort())
        assert.deepEqual(world.Kube.TlsWrites.sort(), ['pragmatic-idp-acme/' + KeeperWorld.Idp + '-tls', 'pragmatic-system/' + KeeperWorld.Console + '-tls'].sort())
        const secret = world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls')
        assert.ok(secret !== undefined)
        assert.deepEqual(new x509.X509Certificate(secret.Certificate).subject, 'CN=' + KeeperWorld.Console)
        assert.ok(secret.PrivateKey.includes('PRIVATE KEY'))
        assert.equal(world.Kube.SecretReads, 0, 'a Secret is never read back')
        assert.equal(world.Board.Records.size, 0, 'the challenge records are cleared afterwards')
        assert.deepEqual(world.Board.Log.filter(line => line.startsWith('publish')).length, 2)
        assert.equal(world.Keeper.Report().State, ComponentState.Ready)
        const record = await world.State.Read()
        assert.equal(Object.keys(record?.Certificates ?? {}).length, 2)
        assert.ok(world.Log.Lines.every(line => !line.includes('PRIVATE') && !line.includes('BEGIN')))
    })

    it('a second pass with certificates in date orders nothing', async () =>
    {
        const world = await started()
        await world.Keeper.Tick()
        const orders = world.Acme.Orders.length
        world.AdvanceDays(10)
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, orders)
    })

    it('renews 30 days before expiry with a new key', async () =>
    {
        const world = await started()
        await world.Keeper.Tick()
        const first = world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls')
        assert.ok(first !== undefined)
        const orders = world.Acme.Orders.length
        world.AdvanceDays(59)
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, orders, '31 days left: not yet')
        world.AdvanceDays(2)
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, orders + 2, '29 days left: both renewed')
        const second = world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls')
        assert.ok(second !== undefined && second.PrivateKey !== first.PrivateKey && second.Certificate !== first.Certificate)
        assert.equal(new Set(world.Acme.Keys).size, world.Acme.Keys.length, 'every order carries a new key')
    })

    it('a failing DNS answer keeps the old certificate and reports degraded at 14 days', async () =>
    {
        const world = await started()
        await world.Keeper.Tick()
        const kept = world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls')
        const writes = world.Kube.TlsWrites.length
        world.Channel.Down = true
        world.AdvanceDays(61)
        await world.Keeper.Tick()
        assert.equal(world.Kube.TlsWrites.length, writes, 'nothing is written when the order failed')
        assert.equal(world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls'), kept, 'the certificate in the cluster is the old one')
        assert.equal(world.Keeper.Report().State, ComponentState.Ready, '29 days left: still ready')
        const attempts = world.Channel.Requests
        world.AdvanceDays(0.04)
        await world.Keeper.Tick()
        assert.equal(world.Channel.Requests, attempts, 'not retried within the hour')
        world.AdvanceDays(0.05)
        await world.Keeper.Tick()
        assert.ok(world.Channel.Requests > attempts, 'retried after the hour')
        world.AdvanceDays(16)
        await world.Keeper.Tick()
        assert.equal(world.Keeper.Report().State, ComponentState.Degraded, 'under 14 days left')
        assert.ok(world.Log.Lines.some(line => line.startsWith('failed ' + KeeperWorld.Console)))
        world.Channel.Down = false
        world.AdvanceDays(0.05)
        await world.Keeper.Tick()
        assert.equal(world.Keeper.Report().State, ComponentState.Ready, 'a renewal that works clears it')
    })

    it('a name with no certificate yet that fails is degraded and retried after a minute; the other name is not held up', async () =>
    {
        const world = await started()
        world.Channel.Down = true
        await world.Keeper.Tick()
        assert.equal(world.Keeper.Report().State, ComponentState.Degraded)
        assert.equal(world.Kube.TlsWrites.length, 0)
        const attempts = world.Channel.Requests
        assert.equal(attempts, 2, 'both names were tried')
        world.Channel.Down = false
        await world.Keeper.Tick()
        assert.equal(world.Channel.Requests, attempts, 'not before the minute')
        world.Now = new Date(world.Now.getTime() + 61_000)
        await world.Keeper.Tick()
        assert.equal(world.Kube.TlsWrites.length, 2)
        assert.equal(world.Keeper.Report().State, ComponentState.Ready)
    })

    it('a failing secret write keeps the old one and is retried', async () =>
    {
        const world = await started()
        world.Kube.FailTlsWrite = true
        await world.Keeper.Tick()
        assert.equal(world.Kube.TlsWrites.length, 0)
        assert.deepEqual(Object.keys((await world.State.Read())?.Certificates ?? {}), [], 'no expiry is recorded for a certificate that was not written')
        assert.equal(world.Keeper.Report().State, ComponentState.Degraded)
    })

    it('one CA account serves every order of the process, and a certificate whose write failed is written again, never ordered again', async () =>
    {
        const world = await started()
        world.Kube.FailTlsWrite = true
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, 2)
        world.Kube.FailTlsWrite = false
        world.Now = new Date(world.Now.getTime() + 61_000)
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, 2, 'the issued certificates were kept in memory and written, not ordered a second time')
        assert.equal(world.Kube.TlsWrites.length, 2)
        world.AdvanceDays(61)
        await world.Keeper.Tick()
        assert.equal(world.Acme.Orders.length, 4, 'a renewal is a new order')
        assert.equal(world.Acme.AccountKeys.size, 1, 'one account for all four orders')
    })

    it('a name with no certificate backs off from a minute to an hour', async () =>
    {
        const world = await started()
        world.Channel.Down = true
        const attemptsAt = async (afterMs: number): Promise<number> =>
        {
            world.Now = new Date(world.Now.getTime() + afterMs)
            await world.Keeper.Tick()
            return world.Channel.Requests
        }
        const first = await attemptsAt(0)
        assert.equal(first, 2, 'both names tried')
        assert.equal(await attemptsAt(30_000), 2, 'inside the first minute')
        const second = await attemptsAt(31_000)
        assert.equal(second, 4, 'after a minute: tried again')
        assert.equal(await attemptsAt(90_000), 4, 'the second wait is two minutes')
        assert.equal(await attemptsAt(31_000), 6, 'two minutes passed')
        for (let step = 0; step < 8; step += 1)
        {
            await attemptsAt(61 * 60_000)
        }
        const before = world.Channel.Requests
        assert.equal(await attemptsAt(30 * 60_000), before, 'never more often than hourly')
    })

    it('an order the CA never finishes is given up, and the pass ends', async () =>
    {
        const world = await started()
        const hung = { Issue: (): Promise<never> => new Promise<never>(() => undefined) }
        const keeper = new CertificateKeeper({
            Targets: [new CertificateTarget(KeeperWorld.Console, 'pragmatic-system')], Kube: world.Kube, State: world.State, Issuer: hung,
            Answers: { Publish: () => Promise.resolve(), Clear: () => Promise.resolve() }, Log: world.Log, Now: () => world.Now, OrderTimeoutMs: 150,
        })
        const started_ = Date.now()
        await keeper.Tick()
        assert.ok(Date.now() - started_ < 3000)
        assert.equal(keeper.Report().State, ComponentState.Degraded)
        assert.ok(world.Log.Lines.some(line => line.includes('CertificateOrderTimeoutError')))
    })

    it('the certificate expiry in the secret is the one the CA gave', async () =>
    {
        const world = await started()
        world.Acme.LifetimeDays = 45
        await world.Keeper.Tick()
        const secret = world.Kube.TlsSecrets.get('pragmatic-system/' + KeeperWorld.Console + '-tls')
        const notAfter = KeeperWorld.NotAfterOf((secret as { Certificate: string }).Certificate)
        const recorded = (await world.State.Read())?.Certificates[KeeperWorld.Console]
        assert.equal(new Date(recorded as string).getTime(), notAfter.getTime())
    })
})
