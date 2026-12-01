import { randomBytes } from 'node:crypto'
import * as acme from 'acme-client'
import * as x509 from '@peculiar/x509'
import type { IHiveKube } from '../kube/hive-kube.js'

/** A certificate the CA issued for one name and the key generated in the agent's memory for it. */
export class IssuedCertificate
{
    public constructor(public readonly CertificatePem: string, public readonly PrivateKeyPem: string, public readonly NotAfter: Date)
    {
    }
}

/** How a DNS-01 challenge is answered: the platform publishes the TXT record, then removes it. */
export interface IDnsChallengeAnswers
{
    /** Publishes `_acme-challenge.<name>` with `value` and resolves once the platform says it is visible. */
    Publish(name: string, value: string): Promise<void>
    Clear(name: string): Promise<void>
}

/** A CA the keeper orders certificates from (an ACME client, or a fake in tests). */
export interface IAcmeIssuer
{
    /** Orders a certificate for `name`, answering its DNS-01 challenge through `answers`; the key is new for every order. */
    Issue(name: string, answers: IDnsChallengeAnswers): Promise<IssuedCertificate>
}

/**
 * ACME (RFC 8555) over `acme-client` against one directory (Let's Encrypt production by default): one account key for the
 * process and a fresh ECDSA P-256 certificate key for every order, both only in memory; DNS-01 only, answered through the
 * platform. The certificate key is returned to the caller, which writes it once into the cluster and keeps nothing.
 */
export class AcmeClientIssuer implements IAcmeIssuer
{
    private static readonly Curve = 'P-256'
    private static readonly Dns01 = 'dns-01'

    private client: acme.Client | undefined

    public constructor(private readonly directoryUrl: string, private readonly email: string | undefined = undefined)
    {
    }

    public async Issue(name: string, answers: IDnsChallengeAnswers): Promise<IssuedCertificate>
    {
        const C = AcmeClientIssuer
        // One account for the life of the process: an account per order would spend the CA limit of new accounts per address.
        this.client ??= new acme.Client({ directoryUrl: this.directoryUrl, accountKey: await acme.crypto.createPrivateEcdsaKey(C.Curve) })
        const client = this.client
        const certificateKey = await acme.crypto.createPrivateEcdsaKey(C.Curve)
        const [, csr] = await acme.crypto.createCsr({ commonName: name, altNames: [name] }, certificateKey)
        const chain = await client.auto({
            csr,
            termsOfServiceAgreed: true,
            // The platform has already shown the record to its own DNS API; the CA checks it from its own vantage points.
            skipChallengeVerification: true,
            challengePriority: [C.Dns01],
            ...(this.email === undefined ? {} : { email: this.email }),
            challengeCreateFn: (authz, _challenge, keyAuthorization) => answers.Publish(authz.identifier.value, keyAuthorization),
            challengeRemoveFn: (authz) => answers.Clear(authz.identifier.value),
        })
        const info = acme.crypto.readCertificateInfo(chain)
        return new IssuedCertificate(chain, certificateKey.toString(), info.notAfter)
    }
}

/**
 * The issuer for the hermetic dev stack's DNS-free certificate path (C5.3): instead of ordering from an ACME CA (no public
 * DNS to answer a DNS-01 challenge), the keeper's `<name>-tls` leaf is minted here, in the agent's memory, under the
 * in-cluster development CA a self-signed install already holds (chart `tls.mode=self-signed`: Secrets `pragmatic-tls-dev-ca`
 * and `pragmatic-tls-dev-ca-key`, the same CA the console renews its own certificate under). The leaf therefore chains to
 * what the stack reads back as its development CA, so the console and sign-in subdomains the dev loop reaches over TLS are
 * trusted. A hosted agent is cluster-admin, so it may read the two CA Secrets. Never used in production: the chart turns
 * this on only beside a development channel CA; its default is the real ACME issuer against Let's Encrypt.
 */
export class DevCaIssuer implements IAcmeIssuer
{
    private static readonly CaSecret = 'pragmatic-tls-dev-ca'
    private static readonly CaCertKey = 'ca.crt'
    private static readonly CaKeySecret = 'pragmatic-tls-dev-ca-key'
    private static readonly CaKeyKey = 'ca.key'
    private static readonly RsaName = 'RSASSA-PKCS1-v1_5'
    private static readonly Hash = 'SHA-256'
    private static readonly LeafBits = 2048
    private static readonly PublicExponent = new Uint8Array([1, 0, 1])
    private static readonly LeafAlgorithm: RsaHashedKeyGenParams = { name: DevCaIssuer.RsaName, modulusLength: DevCaIssuer.LeafBits, publicExponent: DevCaIssuer.PublicExponent, hash: DevCaIssuer.Hash }
    private static readonly SigningAlgorithm = { name: DevCaIssuer.RsaName, hash: DevCaIssuer.Hash }
    private static readonly ImportAlgorithm: RsaHashedImportParams = { name: DevCaIssuer.RsaName, hash: DevCaIssuer.Hash }
    private static readonly SignOnly: readonly KeyUsage[] = ['sign']
    private static readonly SignVerify: readonly KeyUsage[] = ['sign', 'verify']
    private static readonly BackdateMs = 60_000
    private static readonly SerialBytes = 8
    private static readonly CommonNamePrefix = 'CN='
    private static readonly DnsType = 'dns'
    private static readonly ServerAuthOid = '1.3.6.1.5.5.7.3.1'
    private static readonly Pkcs8 = 'pkcs8'
    private static readonly PrivateKeyTag = 'PRIVATE KEY'
    private static readonly Pem = 'pem'
    private static readonly Newline = '\n'
    private static readonly NoCaPrefix = 'the hermetic dev stack has no development CA (Secrets pragmatic-tls-dev-ca, pragmatic-tls-dev-ca-key) in namespace '

    public constructor(private readonly kube: IHiveKube, private readonly namespace: string, private readonly now: () => Date = () => new Date())
    {
    }

    public async Issue(name: string, _answers: IDnsChallengeAnswers): Promise<IssuedCertificate>
    {
        const C = DevCaIssuer
        x509.cryptoProvider.set(globalThis.crypto)
        const caCertPem = (await this.kube.GetSecretData(this.namespace, C.CaSecret))?.[C.CaCertKey]
        const caKeyPem = (await this.kube.GetSecretData(this.namespace, C.CaKeySecret))?.[C.CaKeyKey]
        if (caCertPem === undefined || caKeyPem === undefined)
        {
            throw new Error(C.NoCaPrefix + this.namespace)
        }
        const caCert = new x509.X509Certificate(caCertPem)
        const caKey = await globalThis.crypto.subtle.importKey(C.Pkcs8, x509.PemConverter.decodeFirst(caKeyPem), C.ImportAlgorithm, false, C.SignOnly as KeyUsage[])
        const leaf = await globalThis.crypto.subtle.generateKey(C.LeafAlgorithm, true, C.SignVerify as KeyUsage[]) as CryptoKeyPair
        const certificate = await x509.X509CertificateGenerator.create({
            serialNumber: randomBytes(C.SerialBytes).toString('hex'),
            subject: C.CommonNamePrefix + name,
            issuer: caCert.subject,
            notBefore: new Date(this.now().getTime() - C.BackdateMs),
            // The leaf lives as long as the CA: the keeper renews none in a dev run (a 30-day margin against a 10-year CA).
            notAfter: caCert.notAfter,
            signingKey: caKey,
            publicKey: leaf.publicKey,
            signingAlgorithm: C.SigningAlgorithm,
            extensions: [
                new x509.BasicConstraintsExtension(false, undefined, true),
                new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
                new x509.ExtendedKeyUsageExtension([C.ServerAuthOid], false),
                new x509.SubjectAlternativeNameExtension([{ type: C.DnsType, value: name }]),
            ],
        })
        const pkcs8 = await globalThis.crypto.subtle.exportKey(C.Pkcs8, leaf.privateKey)
        return new IssuedCertificate(certificate.toString(C.Pem) + C.Newline, x509.PemConverter.encode(pkcs8, C.PrivateKeyTag), caCert.notAfter)
    }
}
