import { ConsoleIntentCall, IntentActionKind, IntentFailure, IntentStatus, type Intent, type VerifiedMessage } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { DeployTemplateHandler } from './handlers/deploy-template-handler.js'
import type { UndeployTemplateHandler } from './handlers/undeploy-template-handler.js'
import type { EnvironmentIntentForwarder } from './handlers/environment-intent-forwarder.js'
import type { IApplyContext, IIntentExecutor } from './intent-executor-contract.js'

/**
 * A Hosted hive's intent executor (C3.4). A Hosted hive takes the environment intents its own in-cluster console owns
 * (create/update/delete-environment, and the environment repair and ingress certificate the same console applies): it
 * forwards those to the console, which the control plane's auto-apply decision runs with no admin in the loop. It also
 * takes deploy-template intents — the generalised workload deploy the console does not own (templatized hives W2/W3):
 * the platform's IntentPublisher.AcceptsAction publishes them to a Hosted hive, and the agent installs them itself with
 * the bundled helm, exactly as an enrolled hive does (a Hosted agent is cluster-admin, so it may create the workloads),
 * and the matching undeploy-template intents that tear an instance's releases back down (templatized hives slice 3d).
 * Its components, trust-root and hive-key rotations still reach it by push (HiveReach), never here. Any other kind that
 * is neither console-forwarded nor a (un)deploy-template is failed rather than applied.
 */
export class EnvironmentIntentExecutor implements IIntentExecutor
{
    public constructor(
        private readonly forwarder: EnvironmentIntentForwarder,
        private readonly deployTemplates: DeployTemplateHandler,
        private readonly undeployTemplates: UndeployTemplateHandler)
    {
    }

    public async Apply(intent: VerifiedMessage<Intent>, _context: IApplyContext): Promise<IntentStatus>
    {
        const action = intent.Body.Action
        if (ConsoleIntentCall.Forwards(action))
        {
            return this.forwarder.Forward(intent.Body.IntentId, action)
        }
        if (action.Kind === IntentActionKind.DeployTemplate)
        {
            return this.deployTemplates.Apply(intent.Body.IntentId, action)
        }
        if (action.Kind === IntentActionKind.UndeployTemplate)
        {
            return this.undeployTemplates.Apply(intent.Body.IntentId, action)
        }
        return IntentStatus.FailedWith(intent.Body.IntentId, IntentFailure.ApplyFailed)
    }

    public async Revert(): Promise<void>
    {
        // A Hosted hive's environments roll back through its own console; a deploy-template's partial install is cleaned
        // up inside its own apply (the releases it had installed are uninstalled on failure), as on an enrolled hive.
    }
}
