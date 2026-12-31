import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DeployComponent, DeployTemplate, IntentActionKind, IntentFailure, IntentProgress, IntentStatus, UndeployTemplate, type Intent, type IntentAction, type VerifiedMessage } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { EnvironmentIntentExecutor } from '../environment-intent-executor.js'
import { DeployTemplateHandler } from '../handlers/deploy-template-handler.js'
import { UndeployTemplateHandler } from '../handlers/undeploy-template-handler.js'
import type { EnvironmentIntentForwarder } from '../handlers/environment-intent-forwarder.js'
import { FakeHiveHelm } from '../../kube/tests/fake-hive-helm.js'

describe('EnvironmentIntentExecutor', () =>
{
    const IntentId = 'intest'
    const Context = { PreviousImage: null, NotePrevious: async (): Promise<void> => undefined }

    function Message(action: IntentAction): VerifiedMessage<Intent>
    {
        return { Body: { IntentId, Action: action } } as VerifiedMessage<Intent>
    }

    function Kind(kind: IntentActionKind): VerifiedMessage<Intent>
    {
        return Message({ Kind: kind } as IntentAction)
    }

    function Executor(forwarder: EnvironmentIntentForwarder, helm: FakeHiveHelm = new FakeHiveHelm()): EnvironmentIntentExecutor
    {
        return new EnvironmentIntentExecutor(forwarder, new DeployTemplateHandler(helm), new UndeployTemplateHandler(helm))
    }

    const NeverForwards = { Forward: async (): Promise<IntentStatus> => { throw new Error('forward not expected') } } as unknown as EnvironmentIntentForwarder

    it('forwards a create/update/delete-environment intent to the console and returns its outcome', async () =>
    {
        for (const kind of [IntentActionKind.CreateEnvironment, IntentActionKind.UpdateEnvironment, IntentActionKind.DeleteEnvironment])
        {
            const applied = IntentStatus.Of(IntentId, IntentProgress.Applied)
            let forwarded: string | undefined
            const forwarder = { Forward: async (id: string): Promise<IntentStatus> => { forwarded = id; return applied } } as unknown as EnvironmentIntentForwarder
            const status = await Executor(forwarder).Apply(Kind(kind), Context)
            assert.equal(forwarded, IntentId, kind)
            assert.equal(status, applied, kind)
        }
    })

    it('installs a deploy-template intent itself with the bundled helm (not forwarded): the hosted-hive W2/W3 seam', async () =>
    {
        const helm = new FakeHiveHelm()
        const action = new DeployTemplate('proof-app', 'env1', [new DeployComponent('app', 'docker.io/library/nginx', null)], [])
        const status = await Executor(NeverForwards, helm).Apply(Message(action), Context)
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.equal(helm.Upserts.length, 1)
        assert.equal(helm.Upserts[0].Release, 'env1-app')
        assert.equal(helm.Upserts[0].Chart, 'docker.io/library/nginx')
        assert.equal(helm.Upserts[0].Namespace, 'env1')
    })

    it('undeploys a template instance itself with the bundled helm (not forwarded): the hosted-hive teardown seam', async () =>
    {
        const helm = new FakeHiveHelm()
        const action = new UndeployTemplate('env1', ['app'])
        const status = await Executor(NeverForwards, helm).Apply(Message(action), Context)
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.deepEqual(helm.Uninstalls, ['env1-app'])
        assert.equal(helm.Upserts.length, 0)
    })

    it('fails any other non-environment action without forwarding (a Hosted hive applies none itself)', async () =>
    {
        const helm = new FakeHiveHelm()
        const status = await Executor(NeverForwards, helm).Apply(Kind(IntentActionKind.ComponentAtVersion), Context)
        assert.equal(status.Progress, IntentProgress.Failed)
        assert.equal(status.Failure, IntentFailure.ApplyFailed)
        assert.equal(helm.Upserts.length, 0)
    })
})
