import type { IHiveKube } from '../kube/hive-kube.js'

/** The tenant's in-hive IdP admin target: the admin bearer token and the cluster CA (PEM), read from the IdP namespace. */
export interface IdpTargetRead
{
    AdminToken: string
    Ca: string
}

export interface IIdpTargetSource
{
    Read(): Promise<IdpTargetRead | undefined>
}

/**
 * Reads the tenant's IdP admin token (Secret `<idp namespace>-admin`, key `admin-token`) and cluster CA (Secret
 * `<idp namespace>-tls`, key `ca.crt`) from the hive's own IdP namespace. Returns undefined until both are present
 * (a fresh placement whose in-hive IdP has not finished seeding), so the reporter simply waits and tries again.
 *
 * The Secret/key names match the platform's `InClusterIdpSeedSource` (suffixes `-admin` / `-tls`, keys `admin-token`
 * / `ca.crt`), which seeds them, and the IdP namespace is itself the resource base (`pragmatic-idp-<tenant>`): a
 * cross-repo contract. The hive-agent reads them in-cluster with its own namespace RBAC, so the token and CA never
 * leave the cluster unsealed.
 */
export class InClusterIdpTargetSource implements IIdpTargetSource
{
    public static readonly AdminSecretSuffix = '-admin'
    public static readonly TlsSecretSuffix = '-tls'
    public static readonly AdminTokenKey = 'admin-token'
    public static readonly CaKey = 'ca.crt'

    public constructor(private readonly kube: IHiveKube, private readonly idpNamespace: string)
    {
    }

    public async Read(): Promise<IdpTargetRead | undefined>
    {
        const S = InClusterIdpTargetSource
        const admin = await this.kube.GetSecretData(this.idpNamespace, this.idpNamespace + S.AdminSecretSuffix)
        const tls = await this.kube.GetSecretData(this.idpNamespace, this.idpNamespace + S.TlsSecretSuffix)
        const adminToken = admin?.[S.AdminTokenKey] ?? ''
        const ca = tls?.[S.CaKey] ?? ''
        if (adminToken === '' || ca === '')
        {
            return undefined
        }
        return { AdminToken: adminToken, Ca: ca }
    }
}
