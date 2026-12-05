import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { KubeService } from '../../kube/hive-kube.js'
import { InClusterIngressAddressSource, type IServiceKube } from '../ingress-address-source.js'

/** A kube that serves one Service body (or refuses a read when told to). */
class FakeServiceKube implements IServiceKube
{
    public Reads = 0
    public Asked: { Namespace: string, Name: string } | undefined

    public constructor(private readonly service: KubeService | undefined, private readonly throwIfRead: boolean = false)
    {
    }

    public async GetService(namespace: string, name: string): Promise<KubeService | undefined>
    {
        this.Reads++
        this.Asked = { Namespace: namespace, Name: name }
        if (this.throwIfRead)
        {
            throw new Error('the cluster must not be read')
        }
        return this.service
    }
}

describe('InClusterIngressAddressSource', () =>
{
    it('returns the load-balancer ip of the ingress-nginx controller service', async () =>
    {
        const kube = new FakeServiceKube({ status: { loadBalancer: { ingress: [{ ip: '198.51.100.9' }] } } })
        assert.equal(await new InClusterIngressAddressSource(kube).Read(), '198.51.100.9')
        assert.deepEqual(kube.Asked, { Namespace: 'ingress-nginx', Name: 'ingress-nginx-controller' })
    })

    it('falls back to the load-balancer hostname when there is no ip', async () =>
    {
        const kube = new FakeServiceKube({ status: { loadBalancer: { ingress: [{ hostname: 'lb.example.com' }] } } })
        assert.equal(await new InClusterIngressAddressSource(kube).Read(), 'lb.example.com')
    })

    it('returns undefined when no load-balancer address is present', async () =>
    {
        assert.equal(await new InClusterIngressAddressSource(new FakeServiceKube({ status: { loadBalancer: {} } })).Read(), undefined)
        assert.equal(await new InClusterIngressAddressSource(new FakeServiceKube(undefined)).Read(), undefined)
    })

    it('returns the override without reading the cluster when one is set', async () =>
    {
        const kube = new FakeServiceKube(undefined, true)
        assert.equal(await new InClusterIngressAddressSource(kube, '203.0.113.7').Read(), '203.0.113.7')
        assert.equal(kube.Reads, 0)
    })
})
