import type { IAgentChannel, IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { ILogger } from '@pragmatic-tech-ai/pragmatic-observability'
import type { ConnectedSettings } from '../enrolment/connected-settings.js'
import type { PlatformTrust } from '../enrolment/platform-trust.js'
import type { HiveSigning } from '../identity/hive-signing.js'
import { fileURLToPath } from 'node:url'
import { KubeWorkloadKind, type IHiveKube } from '../kube/hive-kube.js'
import { BundledHiveHelm } from '../kube/hive-helm.js'
import { EngineWorkload, EngineWorkloads } from './engine-workloads.js'
import { ComponentAtVersionHandler } from './handlers/component-at-version-handler.js'
import { DeployTemplateHandler } from './handlers/deploy-template-handler.js'
import { UndeployTemplateHandler } from './handlers/undeploy-template-handler.js'
import { EnvironmentIntentForwarder } from './handlers/environment-intent-forwarder.js'
import { RepairHandler } from './handlers/repair-handler.js'
import { RotateHandler } from './handlers/rotate-handler.js'
import { EnvironmentIntentExecutor } from './environment-intent-executor.js'
import { IntentAdmissionDecider } from './intent-admission-decider.js'
import { IntentExecutor } from './intent-executor.js'
import { IntentPuller, type IIntentLog } from './intent-puller.js'
import { IntentStore } from './intent-store.js'
import type { IntentLease } from './intent-lease.js'
import { RolloutWatch } from './rollout-watch.js'

/** The intent loop's log lines: events and codes only. */
class IntentLog implements IIntentLog
{
    private static readonly EventKey = 'event'
    private static readonly CodeKey = 'code'
    private static readonly BackoffKey = 'backoffMs'
    private static readonly ErrorKey = 'error'
    private static readonly EventLine = 'intents: '
    private static readonly FailedLine = 'intent tick failed'
    private static readonly FailedEvent = 'intent-tick-failed'
    private static readonly UnknownError = 'Error'

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string, code?: string): void
    {
        const L = IntentLog
        this.logger.Info(L.EventLine + event, code === undefined ? { [L.EventKey]: event } : { [L.EventKey]: event, [L.CodeKey]: code })
    }

    public Failed(error: unknown, backoffMs: number): void
    {
        const L = IntentLog
        this.logger.Error(L.FailedLine, { [L.EventKey]: L.FailedEvent, [L.ErrorKey]: error instanceof Error ? error.name : L.UnknownError, [L.BackoffKey]: backoffMs })
    }
}

export interface IntentLoopParts
{
    Settings: ConnectedSettings
    Kube: IHiveKube
    Channel: IAgentChannel
    Signing: HiveSigning
    Trust: PlatformTrust
    Clock: IProtocolClock
    Logger: ILogger
    ReportNow: () => Promise<void>
    Lease: IntentLease
}

/**
 * Composes the enrolled (Enrolled or Delegated) hive's intent loop (C3.4) from the chart's settings: the kept intents,
 * the engine's workloads by the names the chart gave them (the agent's own when the chart names it), the console's
 * internal endpoint for what the console owns, and the puller that runs them. A Hosted engine has none.
 */
export class IntentLoop
{
    /** The bundled generic chart that runs a container image, at the app root beside dist (templatized hives W3). */
    private static readonly RunImageChartPath = '../../assets/run-image'

    private constructor()
    {
    }

    /** The absolute path of the bundled run-image chart, resolved from this module (dist/intents or src/intents). */
    private static RunImageChart(): string
    {
        return fileURLToPath(new URL(IntentLoop.RunImageChartPath, import.meta.url))
    }

    public static async Compose(parts: IntentLoopParts): Promise<{ Puller: IntentPuller, Store: IntentStore }>
    {
        const s = parts.Settings
        const workloads = EngineWorkloads.From(s)
        const store = new IntentStore(parts.Kube, s.Namespace)
        await store.Load()
        const watch = new RolloutWatch({ TimeoutMs: s.RolloutTimeoutMs, PollMs: RolloutWatch.DefaultPollMs })
        const forwarder = new EnvironmentIntentForwarder(s.ConsoleIntentUrl, s.ConsoleTokenFile)
        const helm = new BundledHiveHelm(IntentLoop.RunImageChart(), undefined, s.RolloutTimeoutMs)
        const executor = new IntentExecutor(
            new ComponentAtVersionHandler(parts.Kube, workloads, watch),
            new RotateHandler(parts.Trust, parts.Signing, parts.Channel, forwarder, store),
            new RepairHandler(parts.Kube, workloads, watch, forwarder, parts.Clock),
            new DeployTemplateHandler(helm),
            new UndeployTemplateHandler(helm),
            forwarder)
        const puller = new IntentPuller({
            Channel: parts.Channel, Store: store, Decider: new IntentAdmissionDecider(parts.Trust), Executor: executor,
            Signing: parts.Signing, Trust: parts.Trust, Log: new IntentLog(parts.Logger), ReportNow: parts.ReportNow, Lease: parts.Lease,
        })
        return { Puller: puller, Store: store }
    }

    /**
     * Composes a Hosted hive's intent loop (C3.4). A Hosted hive is managed by push, but its own in-cluster console
     * still owns its environments and has no other way to be told to create one, so the platform publishes it
     * create/update/delete-environment intents and it pulls them: the EnvironmentIntentExecutor forwards each to the
     * console. It also pulls deploy-template intents (templatized hives W2/W3 — the platform's
     * IntentPublisher.AcceptsAction publishes them here too) and installs them itself with the bundled helm, so the
     * same DeployTemplateHandler is wired in. The component, rotate and repair handlers an enrolled hive needs are not
     * wired here — those reach a Hosted hive by push, not through this loop.
     */
    public static async ComposeEnvironmentOnly(parts: IntentLoopParts): Promise<{ Puller: IntentPuller, Store: IntentStore }>
    {
        const s = parts.Settings
        const store = new IntentStore(parts.Kube, s.Namespace)
        await store.Load()
        const forwarder = new EnvironmentIntentForwarder(s.ConsoleIntentUrl, s.ConsoleTokenFile)
        const helm = new BundledHiveHelm(IntentLoop.RunImageChart(), undefined, s.RolloutTimeoutMs)
        const executor = new EnvironmentIntentExecutor(forwarder, new DeployTemplateHandler(helm), new UndeployTemplateHandler(helm))
        const puller = new IntentPuller({
            Channel: parts.Channel, Store: store, Decider: new IntentAdmissionDecider(parts.Trust), Executor: executor,
            Signing: parts.Signing, Trust: parts.Trust, Log: new IntentLog(parts.Logger), ReportNow: parts.ReportNow, Lease: parts.Lease,
        })
        return { Puller: puller, Store: store }
    }
}
