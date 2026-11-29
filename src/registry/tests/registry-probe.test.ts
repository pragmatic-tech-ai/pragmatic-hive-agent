import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ConsoleAddress, HiveLevel, MessageKind, RegistryGrantRequest, SigningKeyPair, type IAgentChannel } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { EnrolmentState } from '../../enrolment/enrolment-state.js'
import { HiveEnrolment } from '../../enrolment/hive-enrolment.js'
import { PlatformTrust } from '../../enrolment/platform-trust.js'
import { HiveSigning } from '../../identity/hive-signing.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { PlatformRegistryGrants } from '../platform-registry-grants.js'
import { RegistryAccess } from '../registry-access.js'
import { ProxyRegistryProbe } from '../registry-probe.js'

class ProbeCases
{
    public static readonly Digest = 'sha256:' + 'a'.repeat(64)
    public static readonly Path = 'pragmatic-tech-ai/pragmatic-env-server'
}

describe('ProxyRegistryProbe', () =>
{
    const seen: Array<{ Method: string, Url: string, Authorization: string | undefined }> = []
    let status = 200
    let server: Server
    let base = ''

    before(async () =>
    {
        server = createServer((req, res) =>
        {
            seen.push({ Method: req.method ?? '', Url: req.url ?? '', Authorization: req.headers.authorization })
            res.writeHead(status).end()
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
    })

    after(async () =>
    {
        await new Promise<void>(resolve => server.close(() => resolve()))
    })

    it('asks HEAD of the manifest by digest with the hive\'s Basic credential; only a 200 is a yes', async () =>
    {
        const access = new RegistryAccess('hvaaaaaaaaaa', 'the-grant', new Date(0), new Date(1))
        const probe = new ProxyRegistryProbe(base)
        assert.equal(await probe.Serves(access, ProbeCases.Path, ProbeCases.Digest), true)
        assert.deepEqual(seen[0], { Method: 'HEAD', Url: '/v2/' + ProbeCases.Path + '/manifests/' + ProbeCases.Digest, Authorization: 'Basic ' + Buffer.from('hive-hvaaaaaaaaaa:the-grant').toString('base64') })
        for (const refused of [401, 403, 404, 503])
        {
            status = refused
            assert.equal(await probe.Serves(access, ProbeCases.Path, ProbeCases.Digest), false, String(refused))
        }
        status = 200
        assert.equal(await new ProxyRegistryProbe('http://127.0.0.1:1').Serves(access, ProbeCases.Path, ProbeCases.Digest), false, 'unreachable is a no')
    })
})

describe('PlatformRegistryGrants', () =>
{
    class GrantWorld
    {
        public readonly Clock = new FakeClock()
        public readonly Platform = new FakePlatform(this.Clock)
        public readonly Kube = new FakeHiveKube()
        public readonly Key = SigningKeyPair.Generate()
        public Signing!: HiveSigning
        public Trust!: PlatformTrust
        public Channel!: IAgentChannel

        public static async Enrolled(): Promise<GrantWorld>
        {
            const world = new GrantWorld()
            world.Channel = new FakeAgentChannel(world.Platform)
            const state = new EnrolmentState(world.Kube, 'pragmatic-system', world.Platform.TrustRoot)
            const enrolment = new HiveEnrolment({ Key: world.Key, Channel: world.Channel, State: state, PinnedTrustRoot: world.Platform.TrustRoot, Tenant: 'acme', EngineVersion: '0.1.0', Clock: world.Clock })
            const record = await enrolment.Enrol({ Code: world.Platform.IssueHiveCode('acme', HiveLevel.Enrolled), Level: HiveLevel.Enrolled, ConsoleAddress: ConsoleAddress.OwnDomain('console.acme.example') })
            world.Signing = new HiveSigning(world.Key, record.HiveId, world.Kube, 'pragmatic-system', world.Clock)
            world.Trust = new PlatformTrust(record, state, world.Clock)
            return world
        }
    }

    it('asks over the signed channel and answers the verified grant, or null for a revoked hive', async () =>
    {
        const world = await GrantWorld.Enrolled()
        const grants = new PlatformRegistryGrants(world.Signing, world.Channel, () => world.Trust.Verifier())
        const access = await grants.Request()
        assert.ok(access !== null)
        assert.equal(access.HiveId, world.Signing.HiveId)
        assert.equal(access.ExpiresAt.getTime() - access.IssuedAt.getTime(), 24 * 3_600_000)
        assert.equal(world.Platform.ReceivedOf<RegistryGrantRequest>(MessageKind.RegistryGrantRequest).length, 1)
        world.Platform.RevokeRegistry(world.Signing.HiveId)
        assert.equal(await grants.Request(), null)
    })
})
