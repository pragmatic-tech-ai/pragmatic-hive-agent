import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { IntentActionKind, IntentFailure, IntentProgress, IntentStatus, type Intent, type IntentAction, type VerifiedMessage } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { EnvironmentIntentExecutor } from '../environment-intent-executor.js'
import type { EnvironmentIntentForwarder } from '../handlers/environment-intent-forwarder.js'

describe('EnvironmentIntentExecutor', () =>
{
    const IntentId = 'intest'
    const Context = { PreviousImage: null, NotePrevious: async (): Promise<void> => undefined }

    function Message(kind: IntentActionKind): VerifiedMessage<Intent>
    {
        return { Body: { IntentId, Action: { Kind: kind } as IntentAction } } as VerifiedMessage<Intent>
    }

    it('forwards a create/update/delete-environment intent to the console and returns its outcome', async () =>
    {
        for (const kind of [IntentActionKind.CreateEnvironment, IntentActionKind.UpdateEnvironment, IntentActionKind.DeleteEnvironment])
        {
            const applied = IntentStatus.Of(IntentId, IntentProgress.Applied)
            let forwarded: string | undefined
            const forwarder = { Forward: async (id: string): Promise<IntentStatus> => { forwarded = id; return applied } } as unknown as EnvironmentIntentForwarder
            const status = await new EnvironmentIntentExecutor(forwarder).Apply(Message(kind), Context)
            assert.equal(forwarded, IntentId, kind)
            assert.equal(status, applied, kind)
        }
    })

    it('fails any non-environment action without forwarding (a Hosted hive applies none itself)', async () =>
    {
        let called = false
        const forwarder = { Forward: async (): Promise<IntentStatus> => { called = true; return IntentStatus.Of(IntentId, IntentProgress.Applied) } } as unknown as EnvironmentIntentForwarder
        const status = await new EnvironmentIntentExecutor(forwarder).Apply(Message(IntentActionKind.ComponentAtVersion), Context)
        assert.equal(called, false)
        assert.equal(status.Progress, IntentProgress.Failed)
        assert.equal(status.Failure, IntentFailure.ApplyFailed)
    })
})
