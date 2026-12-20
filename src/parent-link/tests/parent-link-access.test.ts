import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ParentLinkGrant, type ParentLinkMaterial } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { ParentLinkAccess } from '../parent-link-access.js'

const Material: ParentLinkMaterial = {
    Issuer: 'https://parent.test/realms/org-acme',
    ClientId: 'broker-acme',
    ClientSecret: 'VGhpcy1pcy1hLXRlc3Qtc2VjcmV0LTMyLWJ5dGVz',
    Groups: ['/operators', '/tenant-admins/acme'],
    GroupsClaim: undefined
}

describe('ParentLinkAccess', () =>
{
    it('maps a grant to the secret file keys the enrolment seeder reads, joining the two-tier groups one per line', () =>
    {
        const grant = ParentLinkGrant.Issue('acme-hive', { ...Material, GroupsClaim: 'groups' }, new Date('2026-12-18T00:00:00.000Z'))
        const data = ParentLinkAccess.Of(grant).SecretData()
        assert.deepEqual(data, {
            issuer: Material.Issuer,
            client_id: Material.ClientId,
            client_secret: Material.ClientSecret,
            groups: '/operators\n/tenant-admins/acme',
            groups_claim: 'groups',
            'ca.crt': ''
        })
    })

    it('carries a throwaway parent\'s private CA into the ca.crt key', () =>
    {
        const ca = '-----BEGIN CERTIFICATE-----\nMIIBTESTONLY\n-----END CERTIFICATE-----\n'
        const grant = ParentLinkGrant.Issue('acme-hive', { ...Material, Ca: ca }, new Date('2026-12-18T00:00:00.000Z'))
        assert.equal(ParentLinkAccess.Of(grant).SecretData()[ParentLinkAccess.CaKey], ca)
    })

    it('always includes every key, with an empty groups_claim when the parent uses the default', () =>
    {
        const grant = ParentLinkGrant.Issue('acme-hive', Material, new Date('2026-12-18T00:00:00.000Z'))
        const data = ParentLinkAccess.Of(grant).SecretData()
        assert.deepEqual(Object.keys(data).sort(), ['ca.crt', 'client_id', 'client_secret', 'groups', 'groups_claim', 'issuer'])
        assert.equal(data.groups_claim, '')
    })
})
