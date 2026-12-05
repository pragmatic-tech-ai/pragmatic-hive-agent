import type { KubeService } from '../kube/hive-kube.js'

/** Where the agent learns the address its hive's ingress is reached at. */
export interface IIngressAddressSource
{
    /** The current ingress address, or undefined when there is none (yet). */
    Read(): Promise<string | undefined>
}

/** The one cluster read the source needs: a Service and its load-balancer status. */
export interface IServiceKube
{
    GetService(namespace: string, name: string): Promise<KubeService | undefined>
}

/**
 * The cluster's own answer (the `ingress-nginx-controller` Service's load-balancer ip, else its host name) or, when the
 * hive sets an explicit override (a NAT or an external load balancer the API cannot see), that value without reading the
 * cluster at all.
 */
export class InClusterIngressAddressSource implements IIngressAddressSource
{
    private static readonly Namespace = 'ingress-nginx'
    private static readonly ServiceName = 'ingress-nginx-controller'

    public constructor(private readonly kube: IServiceKube, private readonly override?: string)
    {
    }

    public async Read(): Promise<string | undefined>
    {
        const S = InClusterIngressAddressSource
        if (this.override !== undefined)
        {
            return this.override
        }
        const service = await this.kube.GetService(S.Namespace, S.ServiceName)
        const first = service?.status?.loadBalancer?.ingress?.[0]
        return first?.ip || first?.hostname || undefined
    }
}
