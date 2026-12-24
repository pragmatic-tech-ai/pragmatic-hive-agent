import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { InClusterIdpTargetSource } from '../idp-target-source.js'

describe('InClusterIdpTargetSource', () =>
{
    const Namespace = 'pragmatic-idp-acme'

    const sourceWith = (secrets: ReadonlyArray<readonly [string, Record<string, string>]>): InClusterIdpTargetSource =>
    {
        const kube = new FakeHiveKube()
        for (const [name, data] of secrets)
        {
            kube.Secrets.set(FakeHiveKube.Key(Namespace, name), data)
        }
        return new InClusterIdpTargetSource(kube, Namespace)
    }

    it('reads the admin token and CA from the Hosted chart\'s fixed secret names', async () =>
    {
        const source = sourceWith([
            [InClusterIdpTargetSource.AdminSecretName, { [InClusterIdpTargetSource.AdminTokenKey]: 'tok' }],
            [InClusterIdpTargetSource.TlsSecretName, { [InClusterIdpTargetSource.CaKey]: 'ca-pem', 'tls.crt': 'server' }],
        ])
        assert.deepEqual(await source.Read(), { AdminToken: 'tok', Ca: 'ca-pem' })
    })

    it('returns undefined until both secrets are present', async () =>
    {
        assert.equal(await sourceWith([]).Read(), undefined)
        assert.equal(await sourceWith([[InClusterIdpTargetSource.AdminSecretName, { [InClusterIdpTargetSource.AdminTokenKey]: 'tok' }]]).Read(), undefined)
        assert.equal(await sourceWith([[InClusterIdpTargetSource.TlsSecretName, { [InClusterIdpTargetSource.CaKey]: 'ca-pem' }]]).Read(), undefined)
    })

    it('does not read the old per-namespace suffix names the operator-connect seed path uses', async () =>
    {
        const source = sourceWith([
            [Namespace + '-admin', { [InClusterIdpTargetSource.AdminTokenKey]: 'tok' }],
            [Namespace + '-tls', { [InClusterIdpTargetSource.CaKey]: 'ca-pem' }],
        ])
        assert.equal(await source.Read(), undefined)
    })
})
