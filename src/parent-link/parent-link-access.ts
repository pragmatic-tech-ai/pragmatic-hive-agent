import type { ParentLinkGrant } from '@pragmatic-tech-ai/pragmatic-hive-protocol'

/**
 * A parent link the hive holds (T-B5): the material from a verified `ParentLinkGrant`, and the data map of the
 * `pragmatic-parent-link` Secret the enrolment seeder reads. The key names match the files `ParentLinkSeeder` reads
 * (issuer / client_id / client_secret / groups / groups_claim / ca.crt); every key is always present, with an empty
 * `groups_claim` when the parent uses the default claim and an empty `ca.crt` when the parent chains to a public root
 * (the CA of a throwaway parent is delivered for that parent only), so a merge-patch never leaves a stale value behind. The
 * `groups` key carries the operator groups the tenant realm maps to `admin` (two-tier: the org-admin group and this
 * tenant's own per-tenant admin group), one per line — a group path never contains a newline.
 */
export class ParentLinkAccess
{
    public static readonly SecretName = 'pragmatic-parent-link'
    public static readonly IssuerKey = 'issuer'
    public static readonly ClientIdKey = 'client_id'
    public static readonly ClientSecretKey = 'client_secret'
    public static readonly GroupsKey = 'groups'
    public static readonly GroupsClaimKey = 'groups_claim'
    /** The parent's private CA (PEM), empty when the parent chains to a public root (the tenant-admin then sets no CA bundle). */
    public static readonly CaKey = 'ca.crt'
    private static readonly GroupSeparator = '\n'

    public constructor(
        public readonly HiveId: string,
        public readonly Issuer: string,
        public readonly ClientId: string,
        public readonly ClientSecret: string,
        public readonly Groups: readonly string[],
        public readonly GroupsClaim: string | null,
        public readonly IssuedAt: Date,
        public readonly ExpiresAt: Date,
        public readonly Ca: string | null = null)
    {
    }

    public static Of(grant: ParentLinkGrant): ParentLinkAccess
    {
        return new ParentLinkAccess(grant.HiveId, grant.Issuer, grant.ClientId, grant.ClientSecret, grant.Groups, grant.GroupsClaim, grant.IssuedAt, grant.ExpiresAt, grant.Ca)
    }

    public SecretData(): Record<string, string>
    {
        const A = ParentLinkAccess
        return {
            [A.IssuerKey]: this.Issuer,
            [A.ClientIdKey]: this.ClientId,
            [A.ClientSecretKey]: this.ClientSecret,
            [A.GroupsKey]: this.Groups.join(A.GroupSeparator),
            [A.GroupsClaimKey]: this.GroupsClaim ?? '',
            [A.CaKey]: this.Ca ?? ''
        }
    }
}
