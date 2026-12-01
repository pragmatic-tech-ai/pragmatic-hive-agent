import { randomBytes } from 'node:crypto'
import * as acme from 'acme-client'
import * as x509 from '@peculiar/x509'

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
 * A self-signing issuer for the hermetic dev stack's DNS-free certificate path (C5.3): the certificate and its key are
 * generated and self-signed in the agent's memory, never ordered from a CA, so a placed Hosted hive on one of our
 * subdomains fills its `<name>-tls` Secret and reports its certificates component ready with no DNS-01 and no ACME. The
 * dev stack reaches the console through its own TLS front (a development certificate the loop trusts), so this certificate
 * secures nothing the loop relies on; it only satisfies the keeper. Never used in production: the chart turns this on only
 * for a dev channel, and its default is the real ACME issuer against Let's Encrypt.
 */
export class SelfSignedIssuer implements IAcmeIssuer
{
    private static readonly Curve = 'P-256'
    private static readonly KeyAlgorithm: EcKeyGenParams = { name: 'ECDSA', namedCurve: SelfSignedIssuer.Curve }
    private static readonly SigningAlgorithm: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' }
    private static readonly KeyUsages: readonly KeyUsage[] = ['sign', 'verify']
    private static readonly LifetimeMs = 90 * 86_400_000
    private static readonly BackdateMs = 60_000
    private static readonly SerialBytes = 8
    private static readonly CommonNamePrefix = 'CN='
    private static readonly DnsType = 'dns'
    private static readonly Pkcs8 = 'pkcs8'
    private static readonly PrivateKeyTag = 'PRIVATE KEY'
    private static readonly Newline = '\n'

    public constructor(private readonly now: () => Date = () => new Date())
    {
    }

    public async Issue(name: string, _answers: IDnsChallengeAnswers): Promise<IssuedCertificate>
    {
        const C = SelfSignedIssuer
        x509.cryptoProvider.set(globalThis.crypto)
        const keys = await globalThis.crypto.subtle.generateKey(C.KeyAlgorithm, true, C.KeyUsages as KeyUsage[]) as CryptoKeyPair
        const issued = this.now()
        const notAfter = new Date(issued.getTime() + C.LifetimeMs)
        const certificate = await x509.X509CertificateGenerator.createSelfSigned({
            serialNumber: randomBytes(C.SerialBytes).toString('hex'),
            name: C.CommonNamePrefix + name,
            notBefore: new Date(issued.getTime() - C.BackdateMs),
            notAfter,
            keys,
            signingAlgorithm: C.SigningAlgorithm,
            extensions: [new x509.SubjectAlternativeNameExtension([{ type: C.DnsType, value: name }])],
        })
        const pkcs8 = await globalThis.crypto.subtle.exportKey(C.Pkcs8, keys.privateKey)
        return new IssuedCertificate(certificate.toString(C.Pem) + C.Newline, x509.PemConverter.encode(pkcs8, C.PrivateKeyTag), notAfter)
    }

    private static readonly Pem = 'pem'
}
