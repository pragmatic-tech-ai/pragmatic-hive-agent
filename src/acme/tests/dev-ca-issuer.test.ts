import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import * as x509 from '@peculiar/x509'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { DevCaIssuer } from '../acme-issuer.js'
import type { IDnsChallengeAnswers } from '../acme-issuer.js'

/** DNS answers that fail the test if the issuer ever reaches for them: a dev-CA certificate needs no DNS-01. */
class ForbiddenDnsAnswers implements IDnsChallengeAnswers
{
    public async Publish(): Promise<void>
    {
        throw new Error('the dev-CA issuer must not publish a DNS-01 challenge')
    }

    public async Clear(): Promise<void>
    {
        throw new Error('the dev-CA issuer must not clear a DNS-01 challenge')
    }
}

/** A throwaway RSA CA standing in for the chart's `tls.mode=self-signed` development CA. */
class DevCaFixture
{
    public static readonly Namespace = 'pragmatic-system'
    public static readonly CaSecret = 'pragmatic-tls-dev-ca'
    public static readonly CaKeySecret = 'pragmatic-tls-dev-ca-key'
    public static readonly CaSubject = 'CN=Pragmatic engine CA'
    private static readonly RsaName = 'RSASSA-PKCS1-v1_5'
    private static readonly CaBits = 2048
    private static readonly Exponent = new Uint8Array([1, 0, 1])
    private static readonly Pkcs8 = 'pkcs8'
    private static readonly PrivateKeyTag = 'PRIVATE KEY'
    private static readonly TenYearsMs = 3650 * 86_400_000

    public static CaCertPem = ''
    public static CaKeyPem = ''
    public static CaNotAfter = new Date()

    /** Mints the RSA CA and returns a kube seeded with its two Secrets, as the bootstrap writes them. */
    public static async Kube(): Promise<FakeHiveKube>
    {
        const F = DevCaFixture
        x509.cryptoProvider.set(globalThis.crypto)
        const keys = await globalThis.crypto.subtle.generateKey(
            { name: F.RsaName, modulusLength: F.CaBits, publicExponent: F.Exponent, hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair
        F.CaNotAfter = new Date(Date.now() + F.TenYearsMs)
        const ca = await x509.X509CertificateGenerator.createSelfSigned({
            serialNumber: '01', name: F.CaSubject, notBefore: new Date(Date.now() - 60_000), notAfter: F.CaNotAfter,
            keys, signingAlgorithm: { name: F.RsaName, hash: 'SHA-256' },
            extensions: [new x509.BasicConstraintsExtension(true, undefined, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true)],
        })
        F.CaCertPem = ca.toString('pem') + '\n'
        F.CaKeyPem = x509.PemConverter.encode(await globalThis.crypto.subtle.exportKey(F.Pkcs8, keys.privateKey), F.PrivateKeyTag)
        const kube = new FakeHiveKube()
        kube.Secrets.set(FakeHiveKube.Key(F.Namespace, F.CaSecret), { 'ca.crt': F.CaCertPem })
        kube.Secrets.set(FakeHiveKube.Key(F.Namespace, F.CaKeySecret), { 'ca.key': F.CaKeyPem })
        return kube
    }
}

describe('DevCaIssuer (C5.3 DNS-free dev certificate path)', () =>
{
    const Name = 'abc-de12.hives.pragmatic-tech.ai'
    let kube: FakeHiveKube

    before(async () => { kube = await DevCaFixture.Kube() })

    it('mints a leaf for the name, signed by the in-cluster dev CA (chains to it), with a usable key, and no DNS-01', async () =>
    {
        const issued = await new DevCaIssuer(kube, DevCaFixture.Namespace).Issue(Name, new ForbiddenDnsAnswers())

        const leaf = new X509Certificate(issued.CertificatePem)
        assert.ok(leaf.subject.includes('CN=' + Name))
        // Issued BY the dev CA, not self-signed.
        assert.ok(leaf.issuer.includes('CN=Pragmatic engine CA'))
        assert.notEqual(leaf.subject, leaf.issuer)
        // The signature verifies against the dev CA's public key: the leaf chains to pragmatic-tls-dev-ca.
        assert.equal(leaf.verify(new X509Certificate(DevCaFixture.CaCertPem).publicKey), true)
        assert.ok(leaf.subjectAltName?.includes('DNS:' + Name))
        assert.equal(createPrivateKey({ key: issued.PrivateKeyPem }).asymmetricKeyType, 'rsa')
        // Dated to the CA (about ten years) so the keeper renews none in a dev run.
        assert.ok(issued.NotAfter.getTime() > Date.now() + 9 * 365 * 86_400_000)
    })

    it('fails loudly when the dev CA Secret is absent (a non-self-signed install)', async () =>
    {
        await assert.rejects(() => new DevCaIssuer(new FakeHiveKube(), DevCaFixture.Namespace).Issue(Name, new ForbiddenDnsAnswers()), /no development CA/)
    })
})
