/** The ACME directory setting is not usable: names the setting. */
export class AcmeDirectoryError extends Error
{
    private static readonly ErrorName = 'AcmeDirectoryError'

    public constructor(setting: string)
    {
        super(setting + ' must be the https URL of an ACME directory (http only on a loopback address)')
        this.name = AcmeDirectoryError.ErrorName
    }
}

/**
 * The ACME directory the agent orders certificates from (C5.2): `PRAGMATIC_AGENT_ACME_DIRECTORY`, Let's Encrypt
 * production when unset. The platform's first live run and the tests use a staging or a local directory; the chart sets it.
 */
export class AcmeDirectory
{
    public static readonly EnvVar = 'PRAGMATIC_AGENT_ACME_DIRECTORY'
    public static readonly Production = 'https://acme-v02.api.letsencrypt.org/directory'
    private static readonly Loopback: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]'])

    public static Of(env: NodeJS.ProcessEnv): string
    {
        const value = env[AcmeDirectory.EnvVar]?.trim() ?? ''
        if (value === '')
        {
            return AcmeDirectory.Production
        }
        let url: URL
        try
        {
            url = new URL(value)
        }
        catch
        {
            throw new AcmeDirectoryError(AcmeDirectory.EnvVar)
        }
        const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && AcmeDirectory.Loopback.has(url.hostname))
        if (!allowed)
        {
            throw new AcmeDirectoryError(AcmeDirectory.EnvVar)
        }
        return value
    }
}
