import { IntentProgress, IntentStatus, type UndeployTemplate } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { type IHiveHelm } from '../../kube/hive-helm.js'
import { DeployTemplateHandler } from './deploy-template-handler.js'

/**
 * "Undeploy a template instance from environment E" (templatized hives slice 3d): the inverse of DeployTemplateHandler
 * and the per-instance teardown the console does not own, so the agent applies it itself. Each named component's Helm
 * release — `<environment>-<component>`, the same convention DeployTemplateHandler installs under (its ReleaseName is
 * reused so deploy and undeploy can never drift) — is uninstalled from the environment's namespace. Uninstall is an
 * idempotent delete (a release that is already gone, or was never there, is a no-op and waits for nothing), so the same
 * intent applied again changes nothing.
 */
export class UndeployTemplateHandler
{
    public constructor(private readonly helm: IHiveHelm)
    {
    }

    public async Apply(intentId: string, action: UndeployTemplate): Promise<IntentStatus>
    {
        for (const component of action.Components)
        {
            await this.helm.Uninstall(DeployTemplateHandler.ReleaseName(action.Environment, component), action.Environment)
        }
        return IntentStatus.Of(intentId, IntentProgress.Applied)
    }
}
