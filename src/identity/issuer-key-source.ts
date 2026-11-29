import { InClusterK8sApi } from '../k8s-api.js'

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
 */
export class InClusterIssuerKeySource extends InClusterK8sApi implements IIssuerKeySource
{
    private static readonly DiscoveryPath = '/.well-known/openid-configuration'
    private static readonly JwksPath = '/openid/v1/jwks'
    private static readonly Get = 'GET'
    private static readonly Json = 'application/json'
    private static readonly SuccessMin = 200
    private static readonly SuccessMax = 299
    private static readonly RefusedPrefix = 'kubernetes API request failed with status '
    private static readonly NoIssuerText = 'the API server names no service-account issuer'
    private static readonly NoKeysText = 'the API server publishes no service-account keys'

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
        const response = await this.Send(K.Get, path, undefined, K.Json)
        if (response.status < K.SuccessMin || response.status > K.SuccessMax)
        {
            throw new Error(K.RefusedPrefix + response.status)
        }
        return JSON.parse(response.body) as T
    }
}
