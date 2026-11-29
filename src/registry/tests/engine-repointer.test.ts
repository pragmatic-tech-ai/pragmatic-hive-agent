import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { KubeContainer, KubeWorkloadKind } from '../../kube/hive-kube.js'
import { RepointOutcome } from '../engine-repointer.js'
import { RegistryAccess } from '../registry-access.js'
import { KeeperWorld } from './registry-world.js'

class RepointCases
{
    public static Access(world: KeeperWorld): RegistryAccess
    {
        const now = world.Clock.Now()
        return new RegistryAccess(KeeperWorld.HiveId, 'grant-text', now, new Date(now.getTime() + 24 * 3_600_000))
    }

    public static Proxy(app: string, seed: string): string
    {
        return 'registry.pragmatic-tech.ai/pragmatic-tech-ai/' + app + '@' + KeeperWorld.Digest(seed)
    }
}

describe('EngineRepointer', () =>
{
    it('re-pointing keeps the digest and rolls each deployment once', async () =>
    {
        const world = new KeeperWorld()
        const before = world.Images()
        const repointer = world.Repointer()
        assert.equal(await repointer.Repoint(RepointCases.Access(world)), RepointOutcome.Done)
        const after = world.Images()
        assert.deepEqual(after[KeeperWorld.ConsoleName], [RepointCases.Proxy('pragmatic-tenant-admin', 'a'), RepointCases.Proxy('pragmatic-ui-unpack', 'b')], 'the console and its seed init container')
        assert.deepEqual(after[KeeperWorld.IdpName], [RepointCases.Proxy('pragmatic-tenant-idp', 'c')])
        assert.deepEqual(after[KeeperWorld.PostgresName], [RepointCases.Proxy('pragmatic-postgres', 'd')])
        assert.deepEqual(after[KeeperWorld.AgentName], [RepointCases.Proxy('pragmatic-hive-agent', 'e')])
        for (const [name, images] of Object.entries(before))
        {
            assert.deepEqual(images.map(image => image.split('@')[1]), (after[name] ?? []).map(image => image.split('@')[1]), name + ' keeps its digests')
        }
        for (const workload of world.Workloads.All())
        {
            assert.equal(world.Kube.Workload(workload.Namespace, workload.Kind, workload.Name)?.Patches.length, 1, workload.Name + ' rolled once')
        }
        assert.equal(world.Kube.PatchLog.at(-1), KubeWorkloadKind.Deployment + '/' + KeeperWorld.AgentName, 'the agent\'s own roll is the last')
        assert.equal(await repointer.Repoint(RepointCases.Access(world)), RepointOutcome.Done)
        assert.equal(world.Kube.PatchLog.length, 4, 'a second pass changes nothing')
    })

    it('patches only images: no env, no pull secret, no other field', async () =>
    {
        const world = new KeeperWorld()
        await world.Repointer().Repoint(RepointCases.Access(world))
        for (const workload of world.Workloads.All())
        {
            const patch = world.Kube.Workload(workload.Namespace, workload.Kind, workload.Name)?.Patches[0] as { spec: { template: { spec: Record<string, { name: string, image: string }[]> } } }
            assert.deepEqual(Object.keys(patch), ['spec'])
            assert.deepEqual(Object.keys(patch.spec), ['template'])
            assert.deepEqual(Object.keys(patch.spec.template), ['spec'])
            for (const [field, list] of Object.entries(patch.spec.template.spec))
            {
                assert.ok(field === 'containers' || field === 'initContainers')
                assert.ok(list.every(entry => Object.keys(entry).sort().join() === 'image,name'))
            }
        }
    })

    it('an image the proxy does not serve leaves its workload alone and the rest move', async () =>
    {
        const world = new KeeperWorld()
        world.Probe.Refuses.add(KeeperWorld.Digest('b'))
        const outcome = await world.Repointer().Repoint(RepointCases.Access(world))
        assert.equal(outcome, RepointOutcome.Pending)
        assert.equal(world.Images()[KeeperWorld.ConsoleName]?.[0], KeeperWorld.Ghcr('pragmatic-tenant-admin', 'a'), 'one image of the console is not served: the console is not touched')
        assert.equal(world.Images()[KeeperWorld.IdpName]?.[0], RepointCases.Proxy('pragmatic-tenant-idp', 'c'))
        assert.ok(!world.Kube.PatchLog.includes(KubeWorkloadKind.Deployment + '/' + KeeperWorld.ConsoleName))
    })

    it('only digest-pinned release images at ghcr.io move; tags, other registries and other owners stay', async () =>
    {
        const world = new KeeperWorld()
        const console = world.Kube.Workload(KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.ConsoleName)
        console?.Containers.push(new KubeContainer('tagged', 'ghcr.io/pragmatic-tech-ai/pragmatic-tenant-admin:0.1.0'), new KubeContainer('other', 'docker.io/library/nginx@' + KeeperWorld.Digest('f')), new KubeContainer('foreign', 'ghcr.io/someone/else@' + KeeperWorld.Digest('f')))
        await world.Repointer().Repoint(RepointCases.Access(world))
        const images = world.Images()[KeeperWorld.ConsoleName] ?? []
        assert.deepEqual(images, [RepointCases.Proxy('pragmatic-tenant-admin', 'a'), 'ghcr.io/pragmatic-tech-ai/pragmatic-tenant-admin:0.1.0', 'docker.io/library/nginx@' + KeeperWorld.Digest('f'), 'ghcr.io/someone/else@' + KeeperWorld.Digest('f'), RepointCases.Proxy('pragmatic-ui-unpack', 'b')])
    })

    it('a roll that never completes is put back and ends the pass', async () =>
    {
        const world = new KeeperWorld()
        const console = world.Kube.Workload(KeeperWorld.Namespace, KubeWorkloadKind.Deployment, KeeperWorld.ConsoleName)
        if (console !== undefined)
        {
            console.NeverReadies = true
        }
        const outcome = await world.Repointer().Repoint(RepointCases.Access(world))
        assert.equal(outcome, RepointOutcome.Pending)
        assert.equal(world.Images()[KeeperWorld.ConsoleName]?.[0], KeeperWorld.Ghcr('pragmatic-tenant-admin', 'a'), 'back on its old image')
        assert.equal(world.Images()[KeeperWorld.IdpName]?.[0], KeeperWorld.Ghcr('pragmatic-tenant-idp', 'c'), 'nothing after it was started')
        assert.ok(world.Events.Events.includes('repoint-reverted ' + KeeperWorld.ConsoleName))
    })
})
