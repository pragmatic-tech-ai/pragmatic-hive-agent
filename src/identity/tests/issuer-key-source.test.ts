import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { createServer, request, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { InClusterIssuerKeySource } from '../issuer-key-source.js'

enum ServerMode
{
    Negotiate,
    CutOff,
    Hang,
}

/** A fake in-cluster API server that negotiates content the way kube-apiserver does for the OIDC endpoints. */
class FakeApiServer
{
    public static readonly Issuer = 'https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa'
    public static readonly Loopback = '127.0.0.1'
    public static readonly DiscoveryPath = '/.well-known/openid-configuration'
    public static readonly JwksPath = '/openid/v1/jwks'
    public static readonly JsonType = 'application/json'
    public static readonly JwksType = 'application/jwk-set+json'
    public static readonly Any = '*/*'
    public static readonly Key = { kty: 'RSA', kid: 'k1' }
    public static readonly TokenOne = 'token-one'
    public static readonly TokenTwo = 'token-two'
    public static readonly BearerOne = 'Bearer token-one'
    public static readonly BearerTwo = 'Bearer token-two'
    public static readonly TokenFile = 'token'
    public static readonly TempPrefix = 'issuer-source-'
    public static readonly Newline = '\n'
    private static readonly FixturesDir = './fixtures/'
    private static readonly CertFile = 'fake-apiserver.crt'
    private static readonly KeyFile = 'fake-apiserver.key'
    private static readonly AcceptHeader = 'Accept'
    private static readonly ContentTypeHeader = 'Content-Type'
    private static readonly ContentLengthHeader = 'Content-Length'
    private static readonly ErrorEvent = 'error'
    private static readonly PartialBody = '{"issuer":'
    private static readonly CutOffAfterMs = 20
    private static readonly NotAcceptable = 406
    private static readonly Ok = 200
    private static readonly PartialLength = 1000

    public readonly Seen: Array<{ path: string, accept: string | undefined, authorization: string | undefined }> = []
    public DiscoveryBody: unknown = { issuer: FakeApiServer.Issuer }
    public JwksBody: unknown = { keys: [FakeApiServer.Key] }
    public ForcedStatus: number | undefined
    public Mode = ServerMode.Negotiate
    public Port = 0
    private server: Server | undefined

    public static CertPath(): string
    {
        return fileURLToPath(new URL(FakeApiServer.FixturesDir + FakeApiServer.CertFile, import.meta.url))
    }

    public async Start(): Promise<void>
    {
        const dir = new URL(FakeApiServer.FixturesDir, import.meta.url)
        this.server = createServer(
            { key: readFileSync(new URL(FakeApiServer.KeyFile, dir)), cert: readFileSync(new URL(FakeApiServer.CertFile, dir)) },
            (req, res) => this.Answer(req.url ?? '', req.headers.accept, req.headers.authorization, res))
        await new Promise<void>(resolve => this.server!.listen(0, FakeApiServer.Loopback, resolve))
        this.Port = (this.server.address() as AddressInfo).port
    }

    public async Stop(): Promise<void>
    {
        this.server!.closeAllConnections()
        await new Promise<void>(resolve => this.server!.close(() => resolve()))
    }

    public SourceFor(tokenPath: string, timeoutMs?: number): InClusterIssuerKeySource
    {
        return new InClusterIssuerKeySource(tokenPath, FakeApiServer.CertPath(), FakeApiServer.Loopback, this.Port, timeoutMs)
    }

    /** The status the API server itself gives this Accept, straight from the wire. */
    public StatusFor(path: string, accept: string): Promise<number>
    {
        return new Promise((resolve, reject) =>
        {
            const req = request(
                { host: FakeApiServer.Loopback, port: this.Port, path, headers: { [FakeApiServer.AcceptHeader]: accept }, ca: readFileSync(FakeApiServer.CertPath()) },
                res =>
                {
                    res.resume()
                    resolve(res.statusCode ?? 0)
                })
            req.on(FakeApiServer.ErrorEvent, reject)
            req.end()
        })
    }

    private Answer(path: string, accept: string | undefined, authorization: string | undefined, res: ServerResponse): void
    {
        this.Seen.push({ path, accept, authorization })
        if (this.Mode === ServerMode.Hang)
        {
            return
        }
        if (this.Mode === ServerMode.CutOff)
        {
            res.writeHead(FakeApiServer.Ok, { [FakeApiServer.ContentLengthHeader]: FakeApiServer.PartialLength })
            res.write(FakeApiServer.PartialBody)
            setTimeout(() => res.destroy(), FakeApiServer.CutOffAfterMs)
            return
        }
        const isJwks = path === FakeApiServer.JwksPath
        const acceptable = isJwks
            ? accept === FakeApiServer.JwksType || accept === FakeApiServer.Any
            : accept === FakeApiServer.JsonType || accept === FakeApiServer.Any
        const status = this.ForcedStatus ?? (acceptable ? FakeApiServer.Ok : FakeApiServer.NotAcceptable)
        res.statusCode = status
        res.setHeader(FakeApiServer.ContentTypeHeader, isJwks ? FakeApiServer.JwksType : FakeApiServer.JsonType)
        res.end(status === FakeApiServer.Ok ? JSON.stringify(path === FakeApiServer.DiscoveryPath ? this.DiscoveryBody : this.JwksBody) : '')
    }
}

describe('InClusterIssuerKeySource against an API server that negotiates content', () =>
{
    let api: FakeApiServer
    let dir: string
    let tokenPath: string

    beforeEach(async () =>
    {
        api = new FakeApiServer()
        await api.Start()
        dir = mkdtempSync(join(tmpdir(), FakeApiServer.TempPrefix))
        tokenPath = join(dir, FakeApiServer.TokenFile)
        writeFileSync(tokenPath, FakeApiServer.TokenOne + FakeApiServer.Newline)
    })

    afterEach(async () =>
    {
        await api.Stop()
        rmSync(dir, { recursive: true, force: true })
    })

    it('the fake API server refuses the resource Accept on the key set (the live 406), so the next test proves the fix', async () =>
    {
        assert.equal(await api.StatusFor(FakeApiServer.JwksPath, FakeApiServer.JsonType), 406)
        assert.equal(await api.StatusFor(FakeApiServer.JwksPath, FakeApiServer.Any), 200)
    })

    it('reads the issuer and keys although the API server answers 406 to Accept: application/json', async () =>
    {
        const read = await api.SourceFor(tokenPath).Read()
        assert.equal(read.Issuer, FakeApiServer.Issuer)
        assert.deepEqual(read.Keys, [FakeApiServer.Key])
        assert.deepEqual(api.Seen.map(s => s.accept), [FakeApiServer.Any, FakeApiServer.Any])
    })

    it('rereads the service-account token on every request', async () =>
    {
        const source = api.SourceFor(tokenPath)
        await source.Read()
        writeFileSync(tokenPath, FakeApiServer.TokenTwo + FakeApiServer.Newline)
        await source.Read()
        assert.deepEqual(api.Seen.map(s => s.authorization), [FakeApiServer.BearerOne, FakeApiServer.BearerOne, FakeApiServer.BearerTwo, FakeApiServer.BearerTwo])
    })

    it('a non-2xx answer is an error, not an empty key set', async () =>
    {
        api.ForcedStatus = 406
        await assert.rejects(api.SourceFor(tokenPath).Read(), /kubernetes API request failed with status 406/)
    })

    it('an empty issuer is an error', async () =>
    {
        api.DiscoveryBody = { issuer: '' }
        await assert.rejects(api.SourceFor(tokenPath).Read(), /the API server names no service-account issuer/)
    })

    it('a key set without a keys array is an error', async () =>
    {
        api.JwksBody = {}
        await assert.rejects(api.SourceFor(tokenPath).Read(), /the API server publishes no service-account keys/)
    })

    it('a response cut off mid-body is an error, not a read that never settles', async () =>
    {
        api.Mode = ServerMode.CutOff
        await assert.rejects(api.SourceFor(tokenPath, 2000).Read(), /kubernetes API response was cut off|aborted|ECONNRESET|socket hang up/)
    })

    it('an API server that never answers times out', async () =>
    {
        api.Mode = ServerMode.Hang
        await assert.rejects(api.SourceFor(tokenPath, 100).Read(), /kubernetes API request timed out/)
    })
})
