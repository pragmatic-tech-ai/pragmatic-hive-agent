/**
 * What the agent holds to pull through the platform's image proxy: the hive's user name (`hive-<hive id>`), its pull
 * grant as the password, and when the grant runs out. Kept in memory only; the cluster holds it as the imagePullSecret.
 */
export class RegistryAccess
{
    public static readonly Host = 'registry.pragmatic-tech.ai'
    public static readonly SecretName = 'pragmatic-registry'
    private static readonly UserPrefix = 'hive-'
    private static readonly Utf8 = 'utf8'
    private static readonly Base64 = 'base64'
    private static readonly UserSeparator = ':'

    public constructor(public readonly HiveId: string, public readonly Token: string, public readonly IssuedAt: Date, public readonly ExpiresAt: Date)
    {
    }

    public get Username(): string
    {
        return RegistryAccess.UserPrefix + this.HiveId
    }

    /** The Basic credential the proxy checks. */
    public get Basic(): string
    {
        return Buffer.from(this.Username + RegistryAccess.UserSeparator + this.Token, RegistryAccess.Utf8).toString(RegistryAccess.Base64)
    }

    /** The `kubernetes.io/dockerconfigjson` content of the imagePullSecret. */
    public DockerConfigJson(): string
    {
        const A = RegistryAccess
        return JSON.stringify({ auths: { [A.Host]: { username: this.Username, password: this.Token, auth: this.Basic } } })
    }
}
