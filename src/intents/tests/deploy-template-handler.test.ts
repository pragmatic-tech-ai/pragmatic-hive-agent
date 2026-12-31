import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DeployComponent, DeployParameter, DeployTemplate, IntentFailure, IntentProgress, UndeployTemplate, type Intent, type VerifiedMessage } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { HelmOutcome } from '../../kube/hive-helm.js'
import { FakeHiveHelm } from '../../kube/tests/fake-hive-helm.js'
import { DeployTemplateHandler } from '../handlers/deploy-template-handler.js'
import { UndeployTemplateHandler } from '../handlers/undeploy-template-handler.js'
import { EnvironmentIntentForwarder } from '../handlers/environment-intent-forwarder.js'
import { IntentExecutor } from '../intent-executor.js'
import type { ComponentAtVersionHandler } from '../handlers/component-at-version-handler.js'
import type { RepairHandler } from '../handlers/repair-handler.js'
import type { RotateHandler } from '../handlers/rotate-handler.js'
import type { IApplyContext } from '../intent-executor-contract.js'

/** The world for a deploy-template apply: the environment, its two proof components and the fake helm behind the handler. */
class DeployWorld
{
    public static readonly Environment = 'tenant-env'
    public static readonly TemplateName = 'proof'
    public static readonly Console = 'console'
    public static readonly Worker = 'worker'
    public static readonly ConsoleRelease = DeployWorld.Environment + '-' + DeployWorld.Console
    public static readonly WorkerRelease = DeployWorld.Environment + '-' + DeployWorld.Worker
    public static readonly OciChart = 'oci://registry.pragmatic-tech.ai/charts/proof-console'
    public static readonly ImageChart = 'docker.io/library/nginx:1.27'
    public static readonly Digest = 'sha256:' + 'c'.repeat(64)

    public readonly Helm = new FakeHiveHelm()
    public readonly Handler = new DeployTemplateHandler(this.Helm)

    public static Component(name: string, chart: string, digest: string | null): DeployComponent
    {
        return new DeployComponent(name, chart, digest)
    }

    public static Template(components: readonly DeployComponent[], parameters: readonly DeployParameter[] = []): DeployTemplate
    {
        return new DeployTemplate(DeployWorld.TemplateName, DeployWorld.Environment, components, parameters)
    }

    public static TwoComponents(): DeployTemplate
    {
        return DeployWorld.Template([
            DeployWorld.Component(DeployWorld.Console, DeployWorld.OciChart, DeployWorld.Digest),
            DeployWorld.Component(DeployWorld.Worker, DeployWorld.ImageChart, null),
        ])
    }
}

/** A forwarder that records whether it was asked to forward, so a dispatch test can prove a deploy-template did not go there. */
class SpyingForwarder extends EnvironmentIntentForwarder
{
    public Forwarded = false

    public constructor()
    {
        super(undefined)
    }

    public override async Forward(intentId: string): ReturnType<EnvironmentIntentForwarder['Forward']>
    {
        this.Forwarded = true
        return super.Forward(intentId, null as never)
    }
}

class MemoryContext implements IApplyContext
{
    public PreviousImage: string | null = null

    public async NotePrevious(image: string): Promise<void>
    {
        this.PreviousImage = image
    }
}

describe('DeployTemplateHandler', () =>
{
    it('installs one release per component into the environment namespace, parameters as values, digest pinned', async () =>
    {
        const world = new DeployWorld()
        const action = DeployWorld.Template(
            [DeployWorld.Component(DeployWorld.Console, DeployWorld.OciChart, DeployWorld.Digest)],
            [new DeployParameter('console.host', 'proof.example'), new DeployParameter('replicas', '2')])
        const status = await world.Handler.Apply('in1', action)
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.equal(world.Helm.Upserts.length, 1)
        const upsert = world.Helm.Upserts[0]!
        assert.equal(upsert.Release, DeployWorld.ConsoleRelease)
        assert.equal(upsert.Chart, DeployWorld.OciChart)
        assert.equal(upsert.Namespace, DeployWorld.Environment)
        assert.equal(upsert.Digest, DeployWorld.Digest)
        assert.deepEqual(upsert.Values, { 'console.host': 'proof.example', replicas: '2' })
        assert.deepEqual([...world.Helm.Installed], [DeployWorld.ConsoleRelease])
    })

    it('installs every component in order, each release named <environment>-<component>', async () =>
    {
        const world = new DeployWorld()
        const status = await world.Handler.Apply('in1', DeployWorld.TwoComponents())
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.deepEqual(world.Helm.Upserts.map(upsert => upsert.Release), [DeployWorld.ConsoleRelease, DeployWorld.WorkerRelease])
        assert.equal(world.Helm.Upserts[1]!.Chart, DeployWorld.ImageChart)
        assert.equal(world.Helm.Upserts[1]!.Digest, null)
        assert.equal(world.Helm.Uninstalls.length, 0)
    })

    it('a component that never rolls out fails not-ready and uninstalls what the intent had installed', async () =>
    {
        const world = new DeployWorld()
        world.Helm.Next(HelmOutcome.Ready).Next(HelmOutcome.NotReady)
        const status = await world.Handler.Apply('in1', DeployWorld.TwoComponents())
        assert.equal(status.Progress, IntentProgress.Failed)
        assert.equal(status.Failure, IntentFailure.NotReady)
        assert.deepEqual(world.Helm.Uninstalls, [DeployWorld.ConsoleRelease])
        assert.equal(world.Helm.Installed.size, 0)
    })

    it('a helm error fails apply-failed and uninstalls what the intent had installed', async () =>
    {
        const world = new DeployWorld()
        world.Helm.Next(HelmOutcome.Ready).Next(HelmOutcome.FailedWith('boom'))
        const status = await world.Handler.Apply('in1', DeployWorld.TwoComponents())
        assert.equal(status.Progress, IntentProgress.Failed)
        assert.equal(status.Failure, IntentFailure.ApplyFailed)
        assert.deepEqual(world.Helm.Uninstalls, [DeployWorld.ConsoleRelease])
    })

    it('a release mid-operation keeps the intent applying and uninstalls nothing', async () =>
    {
        const world = new DeployWorld()
        world.Helm.Next(HelmOutcome.InProgress)
        const status = await world.Handler.Apply('in1', DeployWorld.TwoComponents())
        assert.equal(status.Progress, IntentProgress.Applying)
        assert.equal(world.Helm.Upserts.length, 1)
        assert.equal(world.Helm.Uninstalls.length, 0)
    })

    it('a revert uninstalls every component release of the environment', async () =>
    {
        const world = new DeployWorld()
        await world.Handler.Revert(DeployWorld.TwoComponents())
        assert.deepEqual(world.Helm.Uninstalls, [DeployWorld.ConsoleRelease, DeployWorld.WorkerRelease])
    })
})

describe('UndeployTemplateHandler', () =>
{
    it('uninstalls one release per named component under the same <environment>-<component> convention, then applied', async () =>
    {
        const helm = new FakeHiveHelm()
        const handler = new UndeployTemplateHandler(helm)
        const status = await handler.Apply('in1', new UndeployTemplate(DeployWorld.Environment, [DeployWorld.Console, DeployWorld.Worker]))
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.deepEqual(helm.Uninstalls, [DeployWorld.ConsoleRelease, DeployWorld.WorkerRelease])
        assert.equal(helm.Upserts.length, 0)
    })
})

describe('IntentExecutor dispatch', () =>
{
    it('routes a deploy-template to the handler, not the console forwarder', async () =>
    {
        const helm = new FakeHiveHelm()
        const forwarder = new SpyingForwarder()
        const executor = new IntentExecutor(
            undefined as unknown as ComponentAtVersionHandler,
            undefined as unknown as RotateHandler,
            undefined as unknown as RepairHandler,
            new DeployTemplateHandler(helm),
            new UndeployTemplateHandler(helm),
            forwarder)
        const action = DeployWorld.Template([DeployWorld.Component(DeployWorld.Console, DeployWorld.OciChart, DeployWorld.Digest)])
        const intent = { Body: { IntentId: 'in1', Action: action } } as unknown as VerifiedMessage<Intent>
        const status = await executor.Apply(intent, new MemoryContext())
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.equal(forwarder.Forwarded, false)
        assert.deepEqual(helm.Upserts.map(upsert => upsert.Release), [DeployWorld.ConsoleRelease])
    })

    it('routes an undeploy-template to the undeploy handler, not the console forwarder', async () =>
    {
        const helm = new FakeHiveHelm()
        const forwarder = new SpyingForwarder()
        const executor = new IntentExecutor(
            undefined as unknown as ComponentAtVersionHandler,
            undefined as unknown as RotateHandler,
            undefined as unknown as RepairHandler,
            new DeployTemplateHandler(helm),
            new UndeployTemplateHandler(helm),
            forwarder)
        const action = new UndeployTemplate(DeployWorld.Environment, [DeployWorld.Console])
        const intent = { Body: { IntentId: 'in1', Action: action } } as unknown as VerifiedMessage<Intent>
        const status = await executor.Apply(intent, new MemoryContext())
        assert.equal(status.Progress, IntentProgress.Applied)
        assert.equal(forwarder.Forwarded, false)
        assert.deepEqual(helm.Uninstalls, [DeployWorld.ConsoleRelease])
    })
})
