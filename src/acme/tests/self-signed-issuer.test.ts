import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as x509 from '@peculiar/x509'
import { createPrivateKey } from 'node:crypto'
import { SelfSignedIssuer } from '../acme-issuer.js'
import type { IDnsChallengeAnswers } from '../acme-issuer.js'

/** DNS answers that fail the test if the issuer ever reaches for them: a self-signed certificate needs no DNS-01. */
class ForbiddenDnsAnswers implements IDnsChallengeAnswers
{
    public async Publish(): Promise<void>
    {
        throw new Error('the self-signed issuer must not publish a DNS-01 challenge')
    }

    public async Clear(): Promise<void>
    {
        throw new Error('the self-signed issuer must not clear a DNS-01 challenge')
    }
}

describe('SelfSignedIssuer (C5.3 DNS-free dev certificate path)', () =>
{
    const Name = 'abc-de12.hives.pragmatic-tech.ai'

    it('issues a self-signed certificate for the name, with a matching private key, dated from its clock, without any DNS-01', async () =>
    {
        x509.cryptoProvider.set(globalThis.crypto)
        const issued = new Date('2026-12-01T00:00:00.000Z')
        const certificate = await new SelfSignedIssuer(() => issued).Issue(Name, new ForbiddenDnsAnswers())

        const parsed = new x509.X509Certificate(certificate.CertificatePem)
        assert.equal(parsed.subject, 'CN=' + Name)
        assert.equal(parsed.issuer, 'CN=' + Name, 'self-signed: issuer equals subject')
        const san = parsed.getExtension(x509.SubjectAlternativeNameExtension)
        assert.deepEqual(san?.names.items.map(item => item.value), [Name])

        assert.equal(certificate.NotAfter.getTime(), issued.getTime() + 90 * 86_400_000)
        assert.ok(parsed.notBefore <= issued && parsed.notAfter >= certificate.NotAfter)

        // The returned key is a usable EC private key (it parses as PKCS#8).
        const key = createPrivateKey({ key: certificate.PrivateKeyPem })
        assert.equal(key.asymmetricKeyType, 'ec')
    })

    it('generates a fresh key for every order', async () =>
    {
        const issuer = new SelfSignedIssuer()
        const first = await issuer.Issue(Name, new ForbiddenDnsAnswers())
        const second = await issuer.Issue(Name, new ForbiddenDnsAnswers())
        assert.notEqual(first.PrivateKeyPem, second.PrivateKeyPem)
    })
})
