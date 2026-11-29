import * as acme from 'acme-client'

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
