import { BoundedFetch } from '../bounded-fetch.js'
import { RegistryAccess } from './registry-access.js'

/** Whether the image proxy serves a manifest by digest to this hive, asked before any workload is pointed at it. */
export interface IRegistryProbe
{
    Serves(access: RegistryAccess, repositoryPath: string, digest: string): Promise<boolean>
}

/**
 * The probe over HTTPS: a HEAD of the manifest by digest at the proxy with the hive's own grant. Only a 200 is a yes;
 * a refusal, an outage or a timeout is a no (the agent leaves the workload where it is and asks again later).
 */
export class ProxyRegistryProbe implements IRegistryProbe
{
    public static readonly TimeoutMs = 15_000
    private static readonly Accept = 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'
    private static readonly Head = 'HEAD'
    private static readonly AcceptHeader = 'accept'
    private static readonly AuthorizationHeader = 'authorization'
    private static readonly BasicPrefix = 'Basic '
    private static readonly StatusOk = 200

    public constructor(private readonly baseUrl: string = 'https://' + RegistryAccess.Host, private readonly fetcher: typeof fetch = fetch)
    {
    }

    public async Serves(access: RegistryAccess, repositoryPath: string, digest: string): Promise<boolean>
    {
        const P = ProxyRegistryProbe
        const url = this.baseUrl.replace(/\/+$/, '') + '/v2/' + repositoryPath + '/manifests/' + digest
        try
        {
            return await BoundedFetch.Run(url, { method: P.Head, headers: { [P.AcceptHeader]: P.Accept, [P.AuthorizationHeader]: P.BasicPrefix + access.Basic } }, P.TimeoutMs, async response =>
            {
                await response.body?.cancel()
                return response.status === P.StatusOk
            }, this.fetcher)
        }
        catch
        {
            return false
        }
    }
}
