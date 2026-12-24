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
 * Reads the tenant's in-hive IdP admin target from the Hosted engine's own IdP namespace: the admin bearer token
 * (Secret `pragmatic-tenant-idp-admin-token`, key `admin-token`) and the cluster CA (key `ca.crt` of the IdP's TLS
 * Secret `pragmatic-tenant-idp-tls`). Returns undefined until both are present (a fresh placement whose in-hive IdP
 * has not finished seeding), so the reporter simply waits and tries again.
 *
 * The Secret/key names are the ones the Hosted engine chart (`pragmatic-engine`) seeds into the IdP namespace —
 * `pragmatic-tenant-admin`'s engine-secret-set `IdpAdminToken` / `IdpTls` with keys `admin-token` / `ca.crt` — which
 * is the only place this reporter runs (a Hosted hive). They are fixed release names, not the per-tenant
 * `<namespace>-admin` / `<namespace>-tls` of the operator-connect seed path. The hive-agent reads them in-cluster
 * with its own namespace RBAC, so the token and CA never leave the cluster unsealed.
 */
export class InClusterIdpTargetSource implements IIdpTargetSource
{
    public static readonly AdminSecretName = 'pragmatic-tenant-idp-admin-token'
    public static readonly TlsSecretName = 'pragmatic-tenant-idp-tls'
    public static readonly AdminTokenKey = 'admin-token'
    public static readonly CaKey = 'ca.crt'

    public constructor(private readonly kube: IHiveKube, private readonly idpNamespace: string)
    {
    }

    public async Read(): Promise<IdpTargetRead | undefined>
    {
        const S = InClusterIdpTargetSource
        const admin = await this.kube.GetSecretData(this.idpNamespace, S.AdminSecretName)
        const tls = await this.kube.GetSecretData(this.idpNamespace, S.TlsSecretName)
        const adminToken = admin?.[S.AdminTokenKey] ?? ''
        const ca = tls?.[S.CaKey] ?? ''
        if (adminToken === '' || ca === '')
        {
            return undefined
        }
        return { AdminToken: adminToken, Ca: ca }
    }
}
