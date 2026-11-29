/** The tunnel target setting is not usable: names the setting. */
export class TunnelTargetError extends Error
{
    private static readonly ErrorName = 'TunnelTargetError'

    public constructor(setting: string)
    {
        super(setting + ' must be <host>:<port>')
        this.name = TunnelTargetError.ErrorName
    }
}

/**
 * Where the agent forwards the streams of its tunnel: the ingress controller's HTTPS port inside the cluster
 * (`ingress-nginx-controller.ingress-nginx.svc:443`), or `PRAGMATIC_AGENT_TUNNEL_TARGET` (`<host>:<port>`) for another
 * ingress. The stream is the client's TLS, passed on untouched: the ingress terminates it with the hive's own certificate.
 */
export class TunnelTarget
{
    public static readonly EnvVar = 'PRAGMATIC_AGENT_TUNNEL_TARGET'
    public static readonly Default = 'ingress-nginx-controller.ingress-nginx.svc:443'
    private static readonly Pattern = /^([A-Za-z0-9][A-Za-z0-9.-]*):(\d{1,5})$/
    private static readonly MaxPort = 65535

    public constructor(public readonly Host: string, public readonly Port: number)
    {
    }

    public static Of(env: NodeJS.ProcessEnv): TunnelTarget
    {
        const T = TunnelTarget
        const value = env[T.EnvVar]?.trim() || T.Default
        const match = T.Pattern.exec(value)
        const port = Number(match?.[2])
        if (match === null || port < 1 || port > T.MaxPort)
        {
            throw new TunnelTargetError(T.EnvVar)
        }
        return new TunnelTarget(match[1] as string, port)
    }
}
