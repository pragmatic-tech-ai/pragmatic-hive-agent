import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { FakeClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { ParentLinkAccess } from '../parent-link-access.js'
import { ParentLinkGrantKeeper } from '../parent-link-keeper.js'
import type { IParentLinkGrants } from '../platform-parent-link-grants.js'

class FakeParentLinkGrants implements IParentLinkGrants
{
    public Requests = 0
    public Link: ParentLinkAccess | null = null

    public async Request(): Promise<ParentLinkAccess | null>
    {
        this.Requests += 1
        return this.Link
    }
}

class RecordedEvents
{
    public readonly Events: string[] = []
    public Event(event: string): void { this.Events.push(event) }
}

const HiveId = 'acme-hive'
const Namespace = 'pragmatic-system'
const SecretKey = Namespace + '/' + ParentLinkAccess.SecretName

class KeeperWorld
{
    public readonly Clock = new FakeClock()
    public readonly Kube = new FakeHiveKube()
    public readonly Grants = new FakeParentLinkGrants()
    public readonly Events = new RecordedEvents()

    public Keeper(): ParentLinkGrantKeeper
    {
        return new ParentLinkGrantKeeper({ Grants: this.Grants, Kube: this.Kube, Namespaces: [Namespace], Clock: this.Clock, Log: this.Events })
    }

    public Link(secret: string, groupsClaim: string | null = null): ParentLinkAccess
    {
        const issuedAt = this.Clock.Now()
        return new ParentLinkAccess(HiveId, 'https://parent.test/realms/org-acme', 'broker-acme', secret, ['/operators'], groupsClaim, issuedAt, new Date(issuedAt.getTime() + ParentLinkGrant_Lifetime))
    }
}

const ParentLinkGrant_Lifetime = 24 * 3_600_000

describe('ParentLinkGrantKeeper', () =>
{
    it('writes the parent-link Secret into the engine namespace from a granted link, and never reads one back', async () =>
    {
        const world = new KeeperWorld()
        world.Grants.Link = world.Link('secret-1', 'groups')
        await world.Keeper().Tick()
        assert.deepEqual(world.Kube.OpaqueSecretWrites, [SecretKey])
        assert.deepEqual(world.Kube.Secrets.get(SecretKey), {
            issuer: 'https://parent.test/realms/org-acme', client_id: 'broker-acme', client_secret: 'secret-1', groups: '/operators', groups_claim: 'groups', 'ca.crt': ''
        })
        assert.ok(world.Events.Events.includes('parent-link-granted'))
        assert.equal(world.Kube.SecretReads, 0)
    })

    it('writes nothing for a local-only tenant and asks again an hour later, not before', async () =>
    {
        const world = new KeeperWorld()
        world.Grants.Link = null
        const keeper = world.Keeper()
        await keeper.Tick()
        assert.equal(world.Kube.OpaqueSecretWrites.length, 0)
        assert.ok(world.Events.Events.includes('parent-link-none'))
        assert.equal(world.Grants.Requests, 1)
        world.Clock.Advance(59 * 60_000)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 1, 'no new request before the hour is up')
        world.Clock.Advance(2 * 60_000)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 2, 'asks again after an hour')
    })

    it('renews before expiry and overwrites the Secret with a rotated secret', async () =>
    {
        const world = new KeeperWorld()
        world.Grants.Link = world.Link('secret-1')
        const keeper = world.Keeper()
        await keeper.Tick()
        assert.equal(world.Kube.Secrets.get(SecretKey)?.client_secret, 'secret-1')
        // 13h in, inside the 12h-before-expiry renew window: a rotated grant is fetched and written.
        world.Grants.Link = world.Link('secret-2')
        world.Clock.Advance(13 * 3_600_000)
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 2)
        assert.equal(world.Kube.Secrets.get(SecretKey)?.client_secret, 'secret-2')
    })

    it('does not re-ask or rewrite while the grant is still fresh', async () =>
    {
        const world = new KeeperWorld()
        world.Grants.Link = world.Link('secret-1')
        const keeper = world.Keeper()
        await keeper.Tick()
        await keeper.Tick()
        assert.equal(world.Grants.Requests, 1)
        assert.deepEqual(world.Kube.OpaqueSecretWrites, [SecretKey], 'one write; the namespace is already current')
    })

    it('retries a failed write on the next tick', async () =>
    {
        const world = new KeeperWorld()
        world.Grants.Link = world.Link('secret-1')
        world.Kube.FailOpaqueWriteIn = Namespace
        const keeper = world.Keeper()
        await keeper.Tick()
        assert.equal(world.Kube.OpaqueSecretWrites.length, 0)
        assert.ok(world.Events.Events.includes('parent-link-secret-failed'))
        world.Kube.FailOpaqueWriteIn = undefined
        await keeper.Tick()
        assert.deepEqual(world.Kube.OpaqueSecretWrites, [SecretKey])
    })
})
