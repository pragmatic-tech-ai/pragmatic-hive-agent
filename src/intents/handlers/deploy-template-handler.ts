import { IntentFailure, IntentProgress, IntentStatus, type DeployParameter, type DeployTemplate } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { HelmRollout, type IHiveHelm } from '../../kube/hive-helm.js'

/**
 * "Deploy template T as environment E" (C3.4, templatized hives W3): the generalised workload deploy the console does
 * not own, so the agent applies it itself. Each of the template's components is installed as one Helm release named
 * `<environment>-<component>` in the environment's namespace, pinned to the component's digest; the template's
 * parameters are the chart's values (a dotted parameter name nests). The install is an idempotent upsert, so the same
 * intent applied again changes nothing. A component that does not roll out in time fails the intent `not-ready`, and a
 * helm error fails it `apply-failed`; either way the releases this intent had already installed are uninstalled, so a
 * partial deploy never lingers. A component whose release is mid-operation keeps the intent `applying` and it is tried
 * again on the next tick.
 */
export class DeployTemplateHandler
{
    private static readonly ReleaseSeparator = '-'

    public constructor(private readonly helm: IHiveHelm)
    {
    }

    public async Apply(intentId: string, action: DeployTemplate): Promise<IntentStatus>
    {
        const values = DeployTemplateHandler.ValuesOf(action.Parameters)
        const installed: string[] = []
        for (const component of action.Components)
        {
            const release = DeployTemplateHandler.ReleaseName(action.Environment, component.Name)
            const outcome = await this.helm.UpgradeInstall(release, component.Chart, action.Environment, values, component.Digest)
            if (outcome.Rollout === HelmRollout.Ready)
            {
                installed.push(release)
                continue
            }
            if (outcome.Rollout === HelmRollout.InProgress)
            {
                return IntentStatus.Of(intentId, IntentProgress.Applying)
            }
            await this.UninstallAll(action.Environment, installed)
            return IntentStatus.FailedWith(intentId, outcome.Rollout === HelmRollout.NotReady ? IntentFailure.NotReady : IntentFailure.ApplyFailed)
        }
        return IntentStatus.Of(intentId, IntentProgress.Applied)
    }

    /** Uninstalls every release the intent created in its environment (a revert, or cleanup of a partial deploy). */
    public async Revert(action: DeployTemplate): Promise<void>
    {
        await this.UninstallAll(action.Environment, action.Components.map(component => DeployTemplateHandler.ReleaseName(action.Environment, component.Name)))
    }

    /** The Helm release name of one component of an environment. */
    public static ReleaseName(environment: string, component: string): string
    {
        return environment + DeployTemplateHandler.ReleaseSeparator + component
    }

    private async UninstallAll(environment: string, releases: readonly string[]): Promise<void>
    {
        for (const release of releases)
        {
            await this.helm.Uninstall(release, environment)
        }
    }

    private static ValuesOf(parameters: readonly DeployParameter[]): ReadonlyMap<string, string>
    {
        return new Map(parameters.map(parameter => [parameter.Name, parameter.Value]))
    }
}
