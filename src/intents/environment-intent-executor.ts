import { ConsoleIntentCall, IntentFailure, IntentStatus, type Intent, type VerifiedMessage } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { EnvironmentIntentForwarder } from './handlers/environment-intent-forwarder.js'
import type { IApplyContext, IIntentExecutor } from './intent-executor-contract.js'

/**
 * A Hosted hive's intent executor (C3.4). A Hosted hive takes only the environment intents its own in-cluster console
 * owns (create/update/delete-environment, and the environment repair and ingress certificate the same console applies):
 * it forwards those to the console, which the control plane's auto-apply decision runs with no admin in the loop, and
 * applies nothing itself (its components, trust-root and hive-key rotations reach it by push, HiveReach). Any other kind
 * cannot be published to a Hosted hive (the platform's IntentPublisher.AcceptsAction gate) and, were one ever to
 * arrive, is failed rather than applied here.
 */
export class EnvironmentIntentExecutor implements IIntentExecutor
{
    public constructor(private readonly forwarder: EnvironmentIntentForwarder)
    {
    }

    public async Apply(intent: VerifiedMessage<Intent>, _context: IApplyContext): Promise<IntentStatus>
    {
        const action = intent.Body.Action
        if (ConsoleIntentCall.Forwards(action))
        {
            return this.forwarder.Forward(intent.Body.IntentId, action)
        }
        return IntentStatus.FailedWith(intent.Body.IntentId, IntentFailure.ApplyFailed)
    }

    public async Revert(): Promise<void>
    {
        // A Hosted hive applies nothing itself, so there is nothing to put back; the console owns its environments' rollback.
    }
}
