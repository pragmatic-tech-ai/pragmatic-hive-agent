import type { ParentLinkGrant } from '@pragmatic-tech-ai/pragmatic-hive-protocol'

/**
 * A parent link the hive holds (T-B5): the material from a verified `ParentLinkGrant`, and the data map of the
 * `pragmatic-parent-link` Secret the enrolment seeder reads. The key names match the files `ParentLinkSeeder` reads
 * (issuer / client_id / client_secret / group / groups_claim); every key is always present, with an empty
 * `groups_claim` when the parent uses the default claim, so a merge-patch never leaves a stale value behind.
 */
export class ParentLinkAccess
{
    public static readonly SecretName = 'pragmatic-parent-link'
    public static readonly IssuerKey = 'issuer'
    public static readonly ClientIdKey = 'client_id'
    public static readonly ClientSecretKey = 'client_secret'
    public static readonly GroupKey = 'group'
    public static readonly GroupsClaimKey = 'groups_claim'

    public constructor(
        public readonly HiveId: string,
        public readonly Issuer: string,
        public readonly ClientId: string,
        public readonly ClientSecret: string,
        public readonly Group: string,
        public readonly GroupsClaim: string | null,
        public readonly IssuedAt: Date,
        public readonly ExpiresAt: Date)
    {
    }

    public static Of(grant: ParentLinkGrant): ParentLinkAccess
    {
        return new ParentLinkAccess(grant.HiveId, grant.Issuer, grant.ClientId, grant.ClientSecret, grant.Group, grant.GroupsClaim, grant.IssuedAt, grant.ExpiresAt)
    }

    public SecretData(): Record<string, string>
    {
        const A = ParentLinkAccess
        return {
            [A.IssuerKey]: this.Issuer,
            [A.ClientIdKey]: this.ClientId,
            [A.ClientSecretKey]: this.ClientSecret,
            [A.GroupKey]: this.Group,
            [A.GroupsClaimKey]: this.GroupsClaim ?? ''
        }
    }
}
