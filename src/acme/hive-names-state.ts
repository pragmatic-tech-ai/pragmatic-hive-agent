import { ConsoleAddress, ConsoleAddressOption, ProtocolNames } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { HiveIdentity } from '../identity/hive-identity.js'
import { KubeConflictError, type IHiveKube } from '../kube/hive-kube.js'

/** What the agent keeps of the hive's names: the option, the two names and when each certificate expires. */
export class HiveNamesRecord
{
    public constructor(
        public readonly Option: ConsoleAddressOption,
        /** The console's name, `<label>.hives.pragmatic-tech.ai` (the sign-in service's is `IdpName`). */
        public readonly ConsoleName: string,
        public readonly Certificates: Readonly<Record<string, string>>)
    {
    }

    /** Whether the hive answers at names of ours (so it needs certificates for them). */
    public get OnOurDomain(): boolean
    {
        return this.Option !== ConsoleAddressOption.OwnDomain
    }

    /** Whether the hive is reached through the platform's relay (an outbound tunnel carries its connections). */
    public get Relayed(): boolean
    {
        return this.Option === ConsoleAddressOption.RelayedHiveSubdomain
    }

    /** Whether this agent runs the tunnel for the hive: only a relayed hive of its own (a Hosted hive's is its host agent's). */
    public NeedsTunnel(hosted: boolean): boolean
    {
        return this.Relayed && !hosted
    }

    /** The sign-in service's name: the console's label with `-idp` appended. */
    public get IdpName(): string
    {
        return HiveNamesRecord.IdpOf(this.ConsoleName)
    }

    /** Both names, console first. */
    public get Names(): readonly string[]
    {
        return this.OnOurDomain ? [this.ConsoleName, this.IdpName] : []
    }

    public static IdpOf(consoleName: string): string
    {
        const at = consoleName.indexOf(HiveNamesRecord.LabelSeparator)
        return consoleName.slice(0, at) + HiveNamesRecord.IdpSuffix + consoleName.slice(at)
    }

    private static readonly LabelSeparator = '.'
    private static readonly IdpSuffix = '-idp'
}

/**
 * The hive's names (C5.2), in the ConfigMap `pragmatic-hive-names` of the agent's namespace: the console address option
 * and host name the hive enrolled with, and, for each name, when its certificate expires (a date, nothing secret: the
 * agent never reads a certificate Secret back). Written when the hive enrols and every time a certificate is issued.
 */
export class HiveNamesState
{
    public static readonly ConfigMapName = 'pragmatic-hive-names'
    private static readonly Key = { Option: 'option', Console: 'console', Certificates: 'certificates' } as const
    private static readonly Retries = 5

    public constructor(private readonly kube: IHiveKube, private readonly namespace: string)
    {
    }

    public async Read(): Promise<HiveNamesRecord | undefined>
    {
        const K = HiveNamesState.Key
        const map = await this.kube.GetConfigMap(this.namespace, HiveNamesState.ConfigMapName)
        if (map === undefined)
        {
            return undefined
        }
        const option = map.Data[K.Option] as ConsoleAddressOption | undefined
        const name = map.Data[K.Console] ?? ''
        if (option === undefined || !ConsoleAddress.Options.includes(option) || !ProtocolNames.HostName.test(name))
        {
            return undefined
        }
        return new HiveNamesRecord(option, name, HiveNamesState.CertificatesOf(map.Data[K.Certificates]))
    }

    /** Records the console address the hive enrolled with; the certificate dates of a name that stays are kept. */
    public async Write(address: ConsoleAddress): Promise<void>
    {
        const K = HiveNamesState.Key
        await this.Update(existing =>
        {
            const same = existing?.ConsoleName === address.HostName
            return { [K.Option]: address.Option, [K.Console]: address.HostName, [K.Certificates]: JSON.stringify(same ? existing?.Certificates ?? {} : {}) }
        })
    }

    /** Records when the certificate of `name` expires. */
    public async RecordCertificate(name: string, notAfter: Date): Promise<void>
    {
        const K = HiveNamesState.Key
        await this.Update(existing =>
        {
            if (existing === undefined)
            {
                return undefined
            }
            return { [K.Option]: existing.Option, [K.Console]: existing.ConsoleName, [K.Certificates]: JSON.stringify({ ...existing.Certificates, [name]: notAfter.toISOString() }) }
        })
    }

    private async Update(change: (existing: HiveNamesRecord | undefined) => Record<string, string> | undefined): Promise<void>
    {
        for (let attempt = 0; attempt < HiveNamesState.Retries; attempt++)
        {
            const map = await this.kube.GetConfigMap(this.namespace, HiveNamesState.ConfigMapName)
            const data = change(await this.Read())
            if (data === undefined)
            {
                return
            }
            try
            {
                await this.kube.PutConfigMap(this.namespace, HiveNamesState.ConfigMapName, data, HiveIdentity.Labels, map?.ResourceVersion)
                return
            }
            catch (error)
            {
                if (!(error instanceof KubeConflictError))
                {
                    throw error
                }
            }
        }
        throw new KubeConflictError()
    }

    private static CertificatesOf(raw: string | undefined): Record<string, string>
    {
        try
        {
            const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>
            return Object.fromEntries(Object.entries(parsed).filter(([name, value]) => ProtocolNames.HostName.test(name) && typeof value === 'string' && !Number.isNaN(Date.parse(value)))) as Record<string, string>
        }
        catch
        {
            return {}
        }
    }
}
