import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import {
    AgentChannelFailure, AgentChannelUnavailableError, AgentExchangeRefusal, AgentInternalLink, ConsoleAdvertAccepted, ConsoleDomainVerified, DomainVerificationState, EnvelopeSigner,
    EnvelopeVerifier, InMemoryNonceLedger, KeyDirectory, MessageKind, Participant, SigningKeyPair, type IAgentChannel, type IMessageBody, type SignedEnvelope,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { HiveSigning } from '../../identity/hive-signing.js'
import { FakeHiveKube, FakeToken } from '../../kube/tests/fake-hive-kube.js'
import { ConsoleAdvertRelay } from '../console-advert-relay.js'
import { ConsoleCallerCheck } from '../console-caller-check.js'

class RelayReply
{
    public constructor(public readonly Status: number, public readonly Text: string)
    {
    }

    public get Json(): Record<string, unknown>
    {
        return JSON.parse(this.Text) as Record<string, unknown>
    }
}

/** A channel double: records what the relay signed and answers with a prepared platform-signed reply. */
class RecordingChannel implements IAgentChannel
{
    public readonly Sent: SignedEnvelope[] = []
    public Reply: (() => SignedEnvelope | null) | undefined

    public async Exchange(request: SignedEnvelope): Promise<SignedEnvelope | null>
    {
        this.Sent.push(request)
        return this.Reply === undefined ? null : this.Reply()
    }
}

class RelayWorld
{
    public static readonly Console = 'system:serviceaccount:pragmatic-system:pragmatic-tenant-admin-acme'
    public static readonly ConsoleToken = 'console-projected-token'
    public static readonly OtherToken = 'other-pod-token'
    public static readonly HiveId = 'hive-1'
    public static readonly Fingerprint = 'a'.repeat(64)

    public readonly Clock = new FakeClock()
    public readonly Kube = new FakeHiveKube()
    public readonly Channel = new RecordingChannel()
    public readonly PlatformKey = SigningKeyPair.Generate()
    public readonly PlatformSigner = new EnvelopeSigner(this.PlatformKey, Participant.Platform, this.Clock)
    public readonly Logs: string[] = []
    public readonly Relay: ConsoleAdvertRelay

    public constructor()
    {
        this.Kube.Tokens.set(RelayWorld.ConsoleToken, new FakeToken(RelayWorld.Console, [AgentInternalLink.Audience]))
        this.Kube.Tokens.set(RelayWorld.OtherToken, new FakeToken('system:serviceaccount:pragmatic-env-dev:default', [AgentInternalLink.Audience]))
        const verifier = new EnvelopeVerifier({
            Self: Participant.Hive(RelayWorld.HiveId), Keys: new KeyDirectory().Add(Participant.Platform, this.PlatformKey.PublicKey), Nonces: new InMemoryNonceLedger(this.Clock), Clock: this.Clock,
        })
        this.Relay = new ConsoleAdvertRelay(
            new HiveSigning(SigningKeyPair.Generate(), RelayWorld.HiveId, this.Kube, 'pragmatic-system', this.Clock), this.Channel, () => verifier,
            new ConsoleCallerCheck(this.Kube, RelayWorld.Console), { Event: (event, code) => this.Logs.push(event + ' ' + (code ?? '')) })
    }

    /** The platform's signed answer to the hive. */
    public Answer(kind: MessageKind, body: IMessageBody): SignedEnvelope
    {
        return this.PlatformSigner.Sign(kind, Participant.Hive(RelayWorld.HiveId), body)
    }

    public Post(path: string, token: string | undefined, body: unknown): Promise<RelayReply>
    {
        const address = this.Relay.Address()
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (token !== undefined)
        {
            headers.authorization = 'Bearer ' + token
        }
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: address.address, port: address.port, method: 'POST', path, headers }, res =>
            {
                const chunks: Buffer[] = []
                res.on('data', chunk => chunks.push(chunk as Buffer))
                res.on('end', () => resolve(new RelayReply(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8'))))
            })
            req.on('error', reject)
            req.end(JSON.stringify(body))
        })
    }
}

describe('ConsoleAdvertRelay', () =>
{
    let world: RelayWorld

    afterEach(async () =>
    {
        await world.Relay.Close()
    })

    const Start = async (): Promise<RelayWorld> =>
    {
        world = new RelayWorld()
        await world.Relay.Listen(0, '127.0.0.1')
        return world
    }

    const Verification = { Domain: 'acme.example', Token: 'token-0123456789abcdef', Verified: true, State: DomainVerificationState.Verified, LastCheckedAt: '2026-12-01T00:00:00.000Z' }

    it('relays an advert as a signed ConsoleAdvert and answers in the console wire shape', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => w.Answer(MessageKind.ConsoleAdvertAccepted, ConsoleAdvertAccepted.Parse({
            RefusedEmailDomains: ['bad.example'], OwnerResetAt: '2026-11-30T00:00:00.000Z',
            DomainVerifications: [Verification, { ...Verification, Domain: 'other.example', Verified: false, State: DomainVerificationState.Pending, LastCheckedAt: null }],
        }))
        const res = await w.Post('/agent/hives/ignored/console', RelayWorld.ConsoleToken, { consoleUrl: 'https://console.acme.example', fingerprints: [RelayWorld.Fingerprint], emailDomains: ['acme.example', 'bad.example'] })
        assert.equal(res.Status, 200, res.Text)
        assert.deepEqual(res.Json, {
            refusedEmailDomains: ['bad.example'],
            ownerResetAt: '2026-11-30T00:00:00.000Z',
            domainVerifications: [
                { domain: 'acme.example', token: 'token-0123456789abcdef', verified: true, state: 'verified', lastCheckedAt: '2026-12-01T00:00:00.000Z' },
                { domain: 'other.example', token: 'token-0123456789abcdef', verified: false, state: 'pending' },
            ],
        })
        assert.equal(w.Channel.Sent.length, 1)
        assert.equal(w.Channel.Sent[0]?.Kind, MessageKind.ConsoleAdvert)
        assert.deepEqual(w.Channel.Sent[0]?.Body, { ConsoleUrl: 'https://console.acme.example', Fingerprints: [RelayWorld.Fingerprint], EmailDomains: ['acme.example', 'bad.example'] })
    })

    it('refuses a caller that is not the console service account, and exchanges nothing', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => w.Answer(MessageKind.ConsoleAdvertAccepted, ConsoleAdvertAccepted.Parse({ RefusedEmailDomains: [], OwnerResetAt: null, DomainVerifications: null }))
        for (const token of [RelayWorld.OtherToken, 'unknown', undefined])
        {
            const res = await w.Post('/agent/hives/ignored/console', token, { consoleUrl: 'https://c.example', fingerprints: [], emailDomains: [] })
            assert.equal(res.Status, 403)
            const verify = await w.Post('/agent/hives/ignored/console/verify-domain', token, { domain: 'acme.example' })
            assert.equal(verify.Status, 403)
        }
        assert.equal(w.Channel.Sent.length, 0)
    })

    it('relays verify-domain as a signed ConsoleDomainVerify and answers { verification }', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => w.Answer(MessageKind.ConsoleDomainVerified, ConsoleDomainVerified.Parse({ Verification }))
        const res = await w.Post('/agent/hives/ignored/console/verify-domain', RelayWorld.ConsoleToken, { domain: 'acme.example' })
        assert.equal(res.Status, 200, res.Text)
        assert.deepEqual(res.Json, { verification: { domain: 'acme.example', token: 'token-0123456789abcdef', verified: true, state: 'verified', lastCheckedAt: '2026-12-01T00:00:00.000Z' } })
        assert.equal(w.Channel.Sent[0]?.Kind, MessageKind.ConsoleDomainVerify)
        assert.deepEqual(w.Channel.Sent[0]?.Body, { Domain: 'acme.example' })
    })

    it('answers 502 when the platform gives no answer', async () =>
    {
        const w = await Start()
        const res = await w.Post('/agent/hives/ignored/console/verify-domain', RelayWorld.ConsoleToken, { domain: 'acme.example' })
        assert.equal(res.Status, 502)
    })

    it('surfaces the platform refusal status to an advert (a deregistered hive token is 401, not 502)', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => { throw new AgentChannelUnavailableError(AgentChannelFailure.Refused, 401, AgentExchangeRefusal.NotVerified) }
        const res = await w.Post('/agent/hives/ignored/console', RelayWorld.ConsoleToken, { consoleUrl: 'https://console.acme.example', fingerprints: [], emailDomains: [] })
        assert.equal(res.Status, 401, res.Text)
    })

    it('surfaces the platform refusal status to a verify-domain', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => { throw new AgentChannelUnavailableError(AgentChannelFailure.Refused, 409, AgentExchangeRefusal.Replayed) }
        const res = await w.Post('/agent/hives/ignored/console/verify-domain', RelayWorld.ConsoleToken, { domain: 'acme.example' })
        assert.equal(res.Status, 409, res.Text)
    })

    it('answers 502 when the platform is unreachable (the refusal carries no status)', async () =>
    {
        const w = await Start()
        w.Channel.Reply = () => { throw new AgentChannelUnavailableError(AgentChannelFailure.Unreachable) }
        const res = await w.Post('/agent/hives/ignored/console', RelayWorld.ConsoleToken, { consoleUrl: 'https://console.acme.example', fingerprints: [], emailDomains: [] })
        assert.equal(res.Status, 502, res.Text)
    })
})
