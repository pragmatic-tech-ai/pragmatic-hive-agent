import { readFileSync } from 'node:fs'
import { request } from 'node:https'
import { KubeServiceAccountDefaults } from '@pragmatic-tech-ai/pragmatic-kube'

/** A cluster's service-account issuer and the public keys it signs with, as the API server publishes them. */
export class IssuerKeys
{
    public constructor(public readonly Issuer: string, public readonly Keys: readonly unknown[])
    {
    }
}

/** Where the agent learns its cluster's service-account issuer and keys. */
export interface IIssuerKeySource
{
    Read(): Promise<IssuerKeys>
}

interface IIssuerResponse
{
    status: number
    body: string
}

interface IDiscoveryBody
{
    issuer?: string
}

interface IJwksBody
{
    keys?: unknown[]
}

/**
 * The API server's own discovery (`/.well-known/openid-configuration`) and key set (`/openid/v1/jwks`), read with the
 * agent's service-account token (every service account may read them: `system:service-account-issuer-discovery`).
 *
 * These are not Kubernetes resource APIs: the API server serves the key set as `application/jwk-set+json` and answers
 * 406 to the resource transport's fixed `Accept: application/json`, so this makes its own GET and accepts anything.
 */
export class InClusterIssuerKeySource implements IIssuerKeySource
{
    private static readonly DiscoveryPath = '/.well-known/openid-configuration'
    private static readonly JwksPath = '/openid/v1/jwks'
    private static readonly Get = 'GET'
    private static readonly AcceptHeader = 'Accept'
    private static readonly AuthorizationHeader = 'Authorization'
    private static readonly AcceptAnything = '*/*'
    private static readonly BearerPrefix = 'Bearer '
    private static readonly Utf8 = 'utf8'
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly ErrorEvent = 'error'
    private static readonly CloseEvent = 'close'
    private static readonly TimeoutMs = 10_000
    private static readonly TimeoutText = 'kubernetes API request timed out'
    private static readonly CutOffText = 'kubernetes API response was cut off'
    private static readonly SuccessMin = 200
    private static readonly SuccessMax = 299
    private static readonly RefusedPrefix = 'kubernetes API request failed with status '
    private static readonly NoIssuerText = 'the API server names no service-account issuer'
    private static readonly NoKeysText = 'the API server publishes no service-account keys'

    public constructor(
        private readonly tokenPath: string = KubeServiceAccountDefaults.TokenPath,
        private readonly caPath: string = KubeServiceAccountDefaults.CaPath,
        private readonly host: string = KubeServiceAccountDefaults.Host,
        private readonly port?: number,
        private readonly timeoutMs: number = InClusterIssuerKeySource.TimeoutMs)
    {
    }

    public async Read(): Promise<IssuerKeys>
    {
        const K = InClusterIssuerKeySource
        const discovery = await this.Fetch<IDiscoveryBody>(K.DiscoveryPath)
        const jwks = await this.Fetch<IJwksBody>(K.JwksPath)
        if (typeof discovery.issuer !== 'string' || discovery.issuer === '')
        {
            throw new Error(K.NoIssuerText)
        }
        if (!Array.isArray(jwks.keys))
        {
            throw new Error(K.NoKeysText)
        }
        return new IssuerKeys(discovery.issuer, jwks.keys)
    }

    private async Fetch<T>(path: string): Promise<T>
    {
        const K = InClusterIssuerKeySource
        const response = await this.Get(path)
        if (response.status < K.SuccessMin || response.status > K.SuccessMax)
        {
            throw new Error(K.RefusedPrefix + response.status)
        }
        return JSON.parse(response.body) as T
    }

    /** One GET; the token is reread each time (the kubelet rotates it). Errors never carry the token, headers or body. */
    private Get(path: string): Promise<IIssuerResponse>
    {
        const K = InClusterIssuerKeySource
        const token = readFileSync(this.tokenPath, K.Utf8).trim()
        const ca = readFileSync(this.caPath)
        const headers = { [K.AuthorizationHeader]: K.BearerPrefix + token, [K.AcceptHeader]: K.AcceptAnything }
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: this.host, port: this.port, path, method: K.Get, headers, ca }, res =>
            {
                const chunks: Buffer[] = []
                res.on(K.DataEvent, (chunk: Buffer) => chunks.push(chunk))
                res.on(K.ErrorEvent, reject)
                res.on(K.CloseEvent, () =>
                {
                    if (!res.complete)
                    {
                        reject(new Error(K.CutOffText))
                    }
                })
                res.on(K.EndEvent, () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(K.Utf8) }))
            })
            req.setTimeout(this.timeoutMs, () => req.destroy(new Error(K.TimeoutText)))
            req.on(K.ErrorEvent, reject)
            req.end()
        })
    }
}
