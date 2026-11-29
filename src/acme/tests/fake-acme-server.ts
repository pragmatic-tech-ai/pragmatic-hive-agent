import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import * as x509 from '@peculiar/x509'

/** The TXT records of the fake zone: what the platform published, by challenge name. */
export class DnsBoard
{
    public readonly Records = new Map<string, string>()
    public readonly Log: string[] = []

    public Publish(name: string, value: string): void
    {
        this.Records.set(name, value)
        this.Log.push('publish ' + name)
    }

    public Clear(name: string): void
    {
        this.Records.delete(name)
        this.Log.push('clear ' + name)
    }
}

class FakeOrder
{
    public Status = 'pending'
    public Certificate: string | undefined

    public constructor(public readonly Id: string, public readonly Name: string, public readonly Token: string, public readonly Account: string)
    {
    }

    public AuthzValid = false
}

/**
 * An ACME server (RFC 8555) in memory, for the keeper's tests: directory, nonces, accounts, orders, one dns-01
 * authorisation per order, finalize and the certificate. JWS signatures are not checked (the keeper's own client signs
 * them); the dns-01 challenge validates only when the platform published the right TXT value for the name (the digest of the
 * key authorisation, which the account key of the order fixes). Issued certificates are real X.509 certificates signed by a
 * throwaway CA, valid for `LifetimeDays` from the moment of issue.
 */
export class FakeAcmeServer
{
    public LifetimeDays = 90
    /** The time certificates are issued at (a test moves it with its own clock). */
    public Clock: () => Date = () => new Date()
    public readonly Orders: string[] = []
    public readonly Keys: string[] = []
    /** The account keys (by thumbprint) that registered: how many accounts the CA saw. */
    public readonly AccountKeys = new Set<string>()
    public Requests = 0
    private server: Server | undefined
    private base = ''
    private readonly orders = new Map<string, FakeOrder>()
    private readonly accounts = new Map<string, string>()
    private caKey: CryptoKeyPair | undefined

    public constructor(private readonly board: DnsBoard)
    {
    }

    public get DirectoryUrl(): string
    {
        return this.base + '/directory'
    }

    public async Start(): Promise<void>
    {
        x509.cryptoProvider.set(globalThis.crypto)
        this.caKey = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
        this.server = createServer((req, res) => void this.Handle(req, res))
        await new Promise<void>(resolve => this.server?.listen(0, '127.0.0.1', resolve))
        this.base = 'http://127.0.0.1:' + String((this.server.address() as { port: number }).port)
    }

    public async Stop(): Promise<void>
    {
        this.server?.closeAllConnections()
        await new Promise<void>(resolve => this.server?.close(() => resolve()))
    }

    private async Handle(req: IncomingMessage, res: ServerResponse): Promise<void>
    {
        this.Requests += 1
        const path = (req.url ?? '').split('?')[0] as string
        res.setHeader('Replay-Nonce', randomBytes(12).toString('base64url'))
        if (path === '/directory')
        {
            this.Json(res, 200, { newNonce: this.base + '/nonce', newAccount: this.base + '/account', newOrder: this.base + '/order', revokeCert: this.base + '/revoke', keyChange: this.base + '/keychange' })
            return
        }
        if (path === '/nonce')
        {
            res.writeHead(200).end()
            return
        }
        const body = await this.Body(req)
        const jws = JSON.parse(body) as { protected: string, payload: string }
        const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString()) as { jwk?: Record<string, string>, kid?: string }
        const payload = jws.payload === '' ? undefined : JSON.parse(Buffer.from(jws.payload, 'base64url').toString()) as Record<string, unknown>
        if (path === '/account')
        {
            const id = randomBytes(6).toString('hex')
            this.accounts.set(this.base + '/acct/' + id, FakeAcmeServer.Thumbprint(header.jwk as Record<string, string>))
            this.AccountKeys.add(FakeAcmeServer.Thumbprint(header.jwk as Record<string, string>))
            res.setHeader('Location', this.base + '/acct/' + id)
            this.Json(res, 201, { status: 'valid', orders: this.base + '/orders/' + id })
            return
        }
        if (path === '/order')
        {
            const name = ((payload?.identifiers as Array<{ value: string }>)[0] as { value: string }).value
            const id = randomBytes(6).toString('hex')
            this.orders.set(id, new FakeOrder(id, name, randomBytes(16).toString('base64url'), header.kid as string))
            this.Orders.push(name)
            res.setHeader('Location', this.base + '/order/' + id)
            this.Json(res, 201, this.OrderBody(this.orders.get(id) as FakeOrder))
            return
        }
        await this.HandleKnown(path, payload, res)
    }

    private async HandleKnown(path: string, payload: Record<string, unknown> | undefined, res: ServerResponse): Promise<void>
    {
        const [, kind, id] = path.split('/')
        const order = this.orders.get(id ?? '')
        if (order === undefined)
        {
            this.Json(res, 404, { type: 'urn:ietf:params:acme:error:malformed', detail: 'unknown' })
            return
        }
        if (kind === 'order')
        {
            this.Json(res, 200, this.OrderBody(order))
        }
        else if (kind === 'authz')
        {
            this.Json(res, 200, this.AuthzBody(order))
        }
        else if (kind === 'challenge')
        {
            const expected = FakeAcmeServer.TxtValue(order.Token, this.accounts.get(order.Account) as string)
            order.AuthzValid = this.board.Records.get('_acme-challenge.' + order.Name) === expected
            if (order.AuthzValid)
            {
                order.Status = 'ready'
            }
            this.Json(res, 200, { type: 'dns-01', url: this.base + '/challenge/' + order.Id, status: order.AuthzValid ? 'valid' : 'invalid', token: order.Token })
        }
        else if (kind === 'finalize')
        {
            const csr = new x509.Pkcs10CertificateRequest(Buffer.from(payload?.csr as string, 'base64url'))
            order.Certificate = await this.Issue(order.Name, csr)
            order.Status = 'valid'
            this.Json(res, 200, this.OrderBody(order))
        }
        else if (kind === 'cert')
        {
            res.writeHead(200, { 'Content-Type': 'application/pem-certificate-chain' }).end(order.Certificate)
        }
    }

    private OrderBody(order: FakeOrder): Record<string, unknown>
    {
        return {
            status: order.Status, expires: new Date(Date.now() + 86_400_000).toISOString(), identifiers: [{ type: 'dns', value: order.Name }],
            authorizations: [this.base + '/authz/' + order.Id], finalize: this.base + '/finalize/' + order.Id,
            ...(order.Certificate === undefined ? {} : { certificate: this.base + '/cert/' + order.Id }),
        }
    }

    private AuthzBody(order: FakeOrder): Record<string, unknown>
    {
        return {
            status: order.AuthzValid ? 'valid' : 'pending', expires: new Date(Date.now() + 86_400_000).toISOString(), identifier: { type: 'dns', value: order.Name },
            challenges: [{ type: 'dns-01', url: this.base + '/challenge/' + order.Id, status: order.AuthzValid ? 'valid' : 'pending', token: order.Token }],
        }
    }

    private async Issue(name: string, csr: x509.Pkcs10CertificateRequest): Promise<string>
    {
        const caKey = this.caKey as CryptoKeyPair
        this.Keys.push(Buffer.from(csr.publicKey.rawData).toString('base64'))
        const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
        const now = this.Clock()
        const certificate = await x509.X509CertificateGenerator.create({
            serialNumber: randomBytes(8).toString('hex'), subject: 'CN=' + name, issuer: 'CN=Fake ACME CA', notBefore: new Date(now.getTime() - 60_000),
            notAfter: new Date(now.getTime() + this.LifetimeDays * 86_400_000), signingAlgorithm: alg, publicKey: csr.publicKey, signingKey: caKey.privateKey,
            extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: name }])],
        })
        return certificate.toString('pem') + '\n'
    }

    private Json(res: ServerResponse, status: number, body: unknown): void
    {
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    }

    private Body(req: IncomingMessage): Promise<string>
    {
        return new Promise(resolve =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () => resolve(Buffer.concat(chunks).toString()))
        })
    }

    private static Thumbprint(jwk: Record<string, string>): string
    {
        const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
        return createHash('sha256').update(canonical).digest('base64url')
    }

    /** The dns-01 TXT value: the digest of the key authorisation (token and account key thumbprint). */
    private static TxtValue(token: string, thumbprint: string): string
    {
        return createHash('sha256').update(token + '.' + thumbprint).digest('base64url')
    }
}
