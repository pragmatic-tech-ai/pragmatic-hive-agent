/** Pure, cluster-free helpers for the per-hive agent wiring (kept apart from agent-main so they are importable without starting the loop). */
export class AgentWiring
{
    private static readonly HiveLabel = 'pragmatic/hive'
    private static readonly EnvironmentLabel = 'pragmatic/environment'
    private static readonly SelectorSeparator = ','
    private static readonly SelectorOperator = '='
    private static readonly NamespacePrefix = 'pragmatic-env-'
    private static readonly MissingEnvPrefix = 'missing required environment variable '
    private static readonly Empty = ''

    private constructor()
    {
    }

    public static LabelSelector(hiveId: string): string
    {
        return AgentWiring.HiveLabel + AgentWiring.SelectorOperator + hiveId + AgentWiring.SelectorSeparator + AgentWiring.EnvironmentLabel
    }

    public static EnvironmentName(namespace: string): string
    {
        return namespace.startsWith(AgentWiring.NamespacePrefix) ? namespace.slice(AgentWiring.NamespacePrefix.length) : namespace
    }

    public static Required(key: string): string
    {
        const value = process.env[key]
        if (value === undefined || value === AgentWiring.Empty)
        {
            throw new Error(AgentWiring.MissingEnvPrefix + key)
        }
        return value
    }
}
