import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { RegistryGrantKeeper } from '../registry-grant-keeper.js'
import { KeeperWorld } from './registry-world.js'

class KeeperCases
{
    public static readonly Hour = 3_600_000
    public static readonly System = FakeHiveKube.Key('pragmatic-system', 'pragmatic-registry')
    public static readonly Idp = FakeHiveKube.Key('pragmatic-idp-acme', 'pragmatic-registry')

    public static Env(name: string): string
    {
        return FakeHiveKube.Key('pragmatic-env-' + name, 'pragmatic-registry')
    }

    public static Config(world: KeeperWorld, key: string): { auths: Record<string, { username: string, password: string, auth: string }> }
    {
        return JSON.parse(world.Kube.PullSecrets.get(key) as string) as { auths: Record<string, { username: string, password: string, auth: string }> }
    }
}

describe('RegistryGrantKeeper', () =>
{
    const K = KeeperCases

    it('writes the pull secret in every managed namespace without reading any secret', async () =>
    {
        const world = new KeeperWorld()
        world.Environments.Names = ['prod', 'dev']
        await world.Keeper(false).Tick()
        assert.deepEqual([...world.Kube.PullSecretWrites].sort(), [K.System, K.Idp, K.Env('dev'), K.Env('prod')].sort(), 'the engine, the sign-in service and each environment')
        assert.equal(world.Kube.SecretReads, 0)
        const config = K.Config(world, K.System)
        const entry = config.auths['registry.pragmatic-tech.ai']
        assert.deepEqual(Object.keys(config.auths), ['registry.pragmatic-tech.ai'])
        assert.equal(entry?.username, 'hive-' + KeeperWorld.HiveId)
        assert.equal(entry?.auth, Buffer.from('hive-' + KeeperWorld.HiveId + ':' + entry?.password).toString('base64'))
        assert.ok((entry?.password ?? '').length > 100 && (entry?.password ?? '').length <= 1024)
        assert.equal(K.Config(world, K.Env('prod')).auths['registry.pragmatic-tech.ai']?.password, entry?.password)
    })

    it('renews 12 h before expiry', async () =>
    {
        const world = new KeeperWorld()
        world.Environments.Names = ['prod']
        const keeper = world.Keeper(false)
        await keeper.Tick()
        const first = K.Config(world, K.System).auths['registry.pragmatic-tech.ai']?.password
        assert.equal(world.Grants.Requests, 1, 'asked at start')
        world.Clock.Advance(RegistryGrantKeeper.RenewBeforeExpiryMs - 60_000)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 1, 'a minute before the renewal point nothing is asked')
        world.Clock.Advance(60_000)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 2, 'twelve hours in, with twelve left: renewed')
        const second = K.Config(world, K.System).auths['registry.pragmatic-tech.ai']?.password
        assert.notEqual(second, first)
        assert.equal(K.Config(world, K.Env('prod')).auths['registry.pragmatic-tech.ai']?.password, second, 'every namespace got the new grant')
        assert.equal(world.Kube.PullSecretWrites.length, 6)
    })

    it('a revoked hive keeps running its pods and stops renewing', async () =>
    {
        const world = new KeeperWorld()
        world.Environments.Names = ['prod']
        const keeper = world.Keeper()
        await keeper.Tick()
        const before = world.Images()
        const patched = world.Kube.PatchLog.length
        const written = world.Kube.PullSecretWrites.length
        const held = world.Kube.PullSecrets.get(K.System)
        world.Grants.Revoked = true
        world.Clock.Advance(RegistryGrantKeeper.RenewBeforeExpiryMs)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 2, 'it asked, and was given nothing')
        world.Clock.Advance(RegistryGrantKeeper.TickMs)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 2, 'it does not ask again for an hour')
        assert.equal(world.Kube.PullSecretWrites.length, written, 'nothing new is written')
        assert.equal(world.Kube.PullSecrets.get(K.System), held, 'the old pull secret is left as it is')
        assert.deepEqual(world.Images(), before, 'the pods keep their images')
        assert.equal(world.Kube.PatchLog.length, patched, 'nothing is patched, reverted or restarted')
        world.Clock.Advance(KeeperCases.Hour)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 3, 'an hour later it asks once more')
        world.Grants.Revoked = false
        world.Clock.Advance(KeeperCases.Hour)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 4)
        assert.notEqual(world.Kube.PullSecrets.get(K.System), held, 'restored: renewed')
    })

    it('a pull secret that expired is not written again, and the engine is never moved on a grant that ran out', async () =>
    {
        const world = new KeeperWorld()
        const keeper = world.Keeper(false)
        world.Grants.Revoked = true
        await keeper.Tick()
        world.Clock.Advance(RegistryGrantKeeper.TickMs)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 1, 'a hive with no grant asks once an hour, not every minute')
        assert.equal(world.Kube.PullSecretWrites.length, 0)
    })

    it('new environments pull through the proxy', async () =>
    {
        const world = new KeeperWorld()
        world.Environments.Names = ['prod']
        const keeper = world.Keeper(false)
        await keeper.Tick()
        assert.equal(world.Kube.PullSecrets.has(K.Env('staging')), false)
        world.Environments.Names = ['prod', 'staging']
        world.Clock.Advance(RegistryGrantKeeper.TickMs)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 1, 'the grant in hand serves the new environment')
        assert.equal(K.Config(world, K.Env('staging')).auths['registry.pragmatic-tech.ai']?.password, K.Config(world, K.System).auths['registry.pragmatic-tech.ai']?.password)
        assert.equal(world.Kube.PullSecretWrites.filter(key => key === K.Env('prod')).length, 1, 'a namespace that has the Secret is not written again')
    })

    it('a namespace whose write fails is tried again at the next tick, and the others are not held back', async () =>
    {
        const world = new KeeperWorld()
        world.Environments.Names = ['prod', 'dev']
        world.Kube.FailPullWriteIn = 'pragmatic-env-prod'
        const keeper = world.Keeper(false)
        await keeper.Tick()
        assert.ok(world.Kube.PullSecrets.has(K.Env('dev')))
        assert.ok(!world.Kube.PullSecrets.has(K.Env('prod')))
        world.Kube.FailPullWriteIn = undefined
        await keeper.Tick()
        assert.ok(world.Kube.PullSecrets.has(K.Env('prod')))
    })

    it('the first grant moves the engine to the proxy once; a pending workload is retried, not rolled twice', async () =>
    {
        const world = new KeeperWorld()
        const keeper = world.Keeper()
        const refused = KeeperWorld.Digest('c')
        world.Probe.Refuses.add(refused)
        await keeper.Tick()
        assert.equal(world.Images()[KeeperWorld.IdpName]?.[0], KeeperWorld.Ghcr('pragmatic-tenant-idp', 'c'), 'the proxy did not serve it yet: left on ghcr.io')
        assert.equal(world.Images()[KeeperWorld.ConsoleName]?.[0], 'registry.pragmatic-tech.ai/pragmatic-tech-ai/pragmatic-tenant-admin@' + KeeperWorld.Digest('a'))
        world.Probe.Refuses.clear()
        await keeper.Tick()
        assert.equal(world.Images()[KeeperWorld.IdpName]?.[0], KeeperWorld.Ghcr('pragmatic-tenant-idp', 'c'), 'the retry waits ten minutes')
        world.Clock.Advance(KeeperCases.Hour / 6)
        await keeper.Tick()
        assert.equal(world.Images()[KeeperWorld.IdpName]?.[0], 'registry.pragmatic-tech.ai/pragmatic-tech-ai/pragmatic-tenant-idp@' + KeeperWorld.Digest('c'))
        for (const workload of world.Workloads.All())
        {
            assert.equal(world.Kube.Workload(workload.Namespace, workload.Kind, workload.Name)?.Patches.length, 1, workload.Name + ' rolled once')
        }
        world.Clock.Advance(RegistryGrantKeeper.RenewBeforeExpiryMs)
        await keeper.Tick()
        for (const workload of world.Workloads.All())
        {
            assert.equal(world.Kube.Workload(workload.Namespace, workload.Kind, workload.Name)?.Patches.length, 1, workload.Name + ' not rolled again at the renewal')
        }
    })
})
