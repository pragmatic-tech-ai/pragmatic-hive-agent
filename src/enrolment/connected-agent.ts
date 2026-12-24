import { ConsoleAddressOption, HttpAgentChannel, Participant, SystemProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { ComponentReadyFile } from '@pragmatic-tech-ai/pragmatic-configuration-runtime'
import type { ILogger } from '@pragmatic-tech-ai/pragmatic-observability'
import { InClusterK8sApi } from '../k8s-api.js'
import { HiveIdentity } from '../identity/hive-identity.js'
import { AgentInternalApi, type IInternalApiLog } from '../internal-api/agent-internal-api.js'
import { ConsoleAdvertRelay } from '../internal-api/console-advert-relay.js'
import { ConsoleCallerCheck } from '../internal-api/console-caller-check.js'
import { InClusterHiveKube, KubeWorkloadKind } from '../kube/hive-kube.js'
import { TickLoop } from '../tick-loop.js'
import { ConnectedSettings } from './connected-settings.js'
import { EnrolmentState } from './enrolment-state.js'
import { HiveEnrolment } from './hive-enrolment.js'
import { HiveReporter, ReportedWorkload, type IReportLog } from './hive-reporter.js'
import { AutoEnrolment, type IAutoEnrolmentLog } from './auto-enrolment.js'
import { TimerTickDelay } from '../tick-loop.js'
import { HiveSigning } from '../identity/hive-signing.js'
import { HiveKeyRecovery } from '../identity/hive-key-recovery.js'
import { InClusterIssuerKeySource } from '../identity/issuer-key-source.js'
import { ServiceAccountKeysReporter, type IServiceAccountKeysLog } from '../identity/service-account-keys-reporter.js'
import { IdpTargetReporter, type IIdpTargetLog } from '../identity/idp-target-reporter.js'
import { InClusterIdpTargetSource } from '../identity/idp-target-source.js'
import { IngressAddressReporter, type IIngressAddressLog } from '../ingress/ingress-address-reporter.js'
import { InClusterIngressAddressSource } from '../ingress/ingress-address-source.js'
import { IntentLoop } from '../intents/intent-loop.js'
import type { IntentPuller } from '../intents/intent-puller.js'
import type { IntentStore } from '../intents/intent-store.js'
import { PlatformTrust } from './platform-trust.js'
import { ConsoleEnvironmentSource, DeploymentEnvironmentSource } from './environment-sources.js'
import { IntentLease } from '../intents/intent-lease.js'
import { AcmeClientIssuer, DevCaIssuer } from '../acme/acme-issuer.js'
import { AcmeDirectory } from '../acme/acme-directory.js'
import { CertificateKeeper, CertificateTarget, type ICertificateLog } from '../acme/certificate-keeper.js'
import { HiveNamesState } from '../acme/hive-names-state.js'
import { PlatformDnsAnswers } from '../acme/platform-dns-answers.js'
import { HiveTunnelClient, type ITunnelLog } from '../tunnel/hive-tunnel-client.js'
import { TunnelTarget } from '../tunnel/tunnel-target.js'
import { TunnelUrl } from '../tunnel/tunnel-url.js'
import { EngineWorkloads } from '../intents/engine-workloads.js'
import { RolloutWatch } from '../intents/rollout-watch.js'
import { EngineRepointer, type IRepointLog } from '../registry/engine-repointer.js'
import { PlatformRegistryGrants } from '../registry/platform-registry-grants.js'
import { ProxyRegistryProbe } from '../registry/registry-probe.js'
import { RegistryGrantKeeper, type IRegistryLog } from '../registry/registry-grant-keeper.js'
import { ParentLinkGrantKeeper, type IParentLinkLog } from '../parent-link/parent-link-keeper.js'
import { PlatformParentLinkGrants } from '../parent-link/platform-parent-link-grants.js'

/** The connected agent's log lines: events and codes only. */
class ConnectedLog implements IInternalApiLog, IReportLog, IServiceAccountKeysLog, IIngressAddressLog, IIdpTargetLog
{
    private static readonly EventKey = 'event'
    private static readonly CodeKey = 'code'
    private static readonly BackoffKey = 'backoffMs'
    private static readonly ErrorKey = 'error'
    private static readonly ApiLine = 'internal API: '
    private static readonly ReportFailedLine = 'report failed'
    private static readonly ReportFailedEvent = 'report-failed'
    private static readonly UnknownError = 'Error'
    private static readonly ForeignIssuerLine = 'the cluster issuer is not the platform\'s: service-account keys are not reported'
    private static readonly ForeignIssuerEvent = 'issuer-not-platform'
    private static readonly NoIngressAddressLine = 'the cluster has no ingress address yet: it is not reported'
    private static readonly NoIngressAddressEvent = 'ingress-address-unknown'
    private static readonly NoIdpTargetLine = 'the tenant IdP admin target is not seeded yet: it is not reported'
    private static readonly NoIdpTargetEvent = 'idp-target-unknown'
    private static readonly AttemptsKey = 'attempts'

    public constructor(private readonly logger: ILogger)
    {
    }

    public NotPlatformIssuer(): void
    {
        const C = ConnectedLog
        this.logger.Warn(C.ForeignIssuerLine, { [C.EventKey]: C.ForeignIssuerEvent })
    }

    public NoAddress(): void
    {
        const C = ConnectedLog
        this.logger.Warn(C.NoIngressAddressLine, { [C.EventKey]: C.NoIngressAddressEvent })
    }

    public NoTarget(attempts: number): void
    {
        const C = ConnectedLog
        this.logger.Warn(C.NoIdpTargetLine, { [C.EventKey]: C.NoIdpTargetEvent, [C.AttemptsKey]: attempts })
    }

    public Event(event: string, code?: string): void
    {
        const C = ConnectedLog
        this.logger.Info(C.ApiLine + event, code === undefined ? { [C.EventKey]: event } : { [C.EventKey]: event, [C.CodeKey]: code })
    }

    public Failed(error: unknown, backoffMs: number): void
    {
        const C = ConnectedLog
        this.logger.Error(C.ReportFailedLine, { [C.EventKey]: C.ReportFailedEvent, [C.ErrorKey]: error instanceof Error ? error.name : C.UnknownError, [C.BackoffKey]: backoffMs })
    }
}

/** A Hosted agent's self-enrolment log lines: events and codes only, never the code. */
class AutoEnrolmentLog implements IAutoEnrolmentLog
{
    private static readonly EventKey = 'event'
    private static readonly CodeKey = 'code'
    private static readonly BackoffKey = 'backoffMs'
    private static readonly ErrorKey = 'error'
    private static readonly EventLine = 'auto-enrolment: '
    private static readonly FailedLine = 'auto-enrolment attempt failed'
    private static readonly FailedEvent = 'auto-enrolment-failed'
    private static readonly UnknownError = 'Error'

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string, code?: string): void
    {
        const A = AutoEnrolmentLog
        this.logger.Info(A.EventLine + event, code === undefined ? { [A.EventKey]: event } : { [A.EventKey]: event, [A.CodeKey]: code })
    }

    public Failed(error: unknown, backoffMs: number): void
    {
        const A = AutoEnrolmentLog
        this.logger.Error(A.FailedLine, { [A.EventKey]: A.FailedEvent, [A.ErrorKey]: error instanceof Error ? error.name : A.UnknownError, [A.BackoffKey]: backoffMs })
    }
}

/** The certificate keeper's log lines: the name and an event or an error name, never a certificate, key or DNS value. */
class CertificateLog implements ICertificateLog
{
    private static readonly EventKey = 'event'
    private static readonly NameKey = 'name'
    private static readonly ErrorKey = 'error'
    private static readonly CertificateLine = 'certificate: '
    private static readonly FailedLine = 'certificate order failed'
    private static readonly FailedEvent = 'certificate-failed'
    private static readonly UnknownError = 'Error'

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string, name: string): void
    {
        const C = CertificateLog
        this.logger.Info(C.CertificateLine + event, { [C.EventKey]: event, [C.NameKey]: name })
    }

    public Failed(error: unknown, name: string): void
    {
        const C = CertificateLog
        this.logger.Error(C.FailedLine, { [C.EventKey]: C.FailedEvent, [C.NameKey]: name, [C.ErrorKey]: error instanceof Error ? error.name : C.UnknownError })
    }
}

/** The pull-secret keeper's and the re-pointer's log lines: events and workload names only, never a grant. */
class RegistryLog implements IRegistryLog, IRepointLog
{
    private static readonly EventKey = 'event'
    private static readonly WorkloadKey = 'workload'
    private static readonly RegistryLine = 'registry: '

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string, workload?: string): void
    {
        const R = RegistryLog
        this.logger.Info(R.RegistryLine + event, workload === undefined ? { [R.EventKey]: event } : { [R.EventKey]: event, [R.WorkloadKey]: workload })
    }
}

/** The parent-link keeper's log lines: events only, never the link's secret (T-B5). */
class ParentLinkLog implements IParentLinkLog
{
    private static readonly EventKey = 'event'
    private static readonly ParentLinkLine = 'parent-link: '

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string): void
    {
        this.logger.Info(ParentLinkLog.ParentLinkLine + event, { [ParentLinkLog.EventKey]: event })
    }
}

/** The tunnel client's log lines: events and error names only. */
class TunnelLog implements ITunnelLog
{
    private static readonly EventKey = 'event'
    private static readonly ErrorKey = 'error'
    private static readonly TunnelLine = 'tunnel: '
    private static readonly FailedLine = 'tunnel failed'
    private static readonly FailedEvent = 'tunnel-failed'
    private static readonly UnknownError = 'Error'

    public constructor(private readonly logger: ILogger)
    {
    }

    public Event(event: string): void
    {
        const T = TunnelLog
        this.logger.Info(T.TunnelLine + event, { [T.EventKey]: event })
    }

    public Failed(error: unknown): void
    {
        const T = TunnelLog
        this.logger.Error(T.FailedLine, { [T.EventKey]: T.FailedEvent, [T.ErrorKey]: error instanceof Error ? error.name : T.UnknownError })
    }
}

/**
 * The agent of a chart install (level connected, C3.3): its key loaded or created in the cluster, its enrolment read;
 * the internal API serves the console from the start (enrol while not enrolled, the status always); once enrolled it
 * sends a signed HiveReport every poll interval over the channel the platform named at enrolment. A Hosted engine
 * (C5.1) serves no internal API: it enrols itself with the host agent's code (AutoEnrolment), then reports the same way.
 */
export class ConnectedAgent
{
    private static readonly StartedLine = 'pragmatic-agentd connected: internal API listening'
    private static readonly NotEnrolledLine = 'pragmatic-agentd is not enrolled: idle until the console connects this hive'
    private static readonly EnrolledLine = 'pragmatic-agentd is enrolled: reporting'
    private static readonly EventKey = 'event'
    private static readonly HiveKey = 'hiveId'
    private static readonly StartedEvent = 'connected-start'
    private static readonly NotEnrolledEvent = 'not-enrolled'
    private static readonly HostedLine = 'pragmatic-agentd hosted: enrolling with the host agent code'
    private static readonly HostedEvent = 'hosted-start'
    private static readonly EnrolledEvent = 'enrolled'
    private static readonly ConsoleComponent = 'pragmatic-tenant-admin'
    private static readonly IdpComponent = 'pragmatic-tenant-idp'
    private static readonly PostgresComponent = 'pragmatic-postgres'
    /** The pod's name (Kubernetes sets the hostname to it): the intent lease's holder. */
    private static readonly PodNameEnv = 'HOSTNAME'
    private static readonly Sigterm = 'SIGTERM'
    /** The hermetic dev stack's DNS-free certificate path (C5.3): the keeper mints its certificates under the in-cluster dev CA instead of ordering from ACME. Set only for a dev channel; empty in production. */
    private static readonly DevCaCertsEnv = 'PRAGMATIC_AGENT_DEV_CA_CERTS'
    private static readonly Enabled = '1'

    private constructor()
    {
    }

    public static async Run(env: NodeJS.ProcessEnv, logger: ILogger, installHive: string, ready: ComponentReadyFile = new ComponentReadyFile()): Promise<void>
    {
        const C = ConnectedAgent
        const settings = ConnectedSettings.From(env)
        const kube = new InClusterHiveKube()
        const key = await HiveIdentity.LoadOrCreate(kube, settings.Namespace)
        const state = new EnrolmentState(kube, settings.Namespace, settings.TrustRoot)
        const names = new HiveNamesState(kube, settings.Namespace)
        const enrolment = new HiveEnrolment({
            Key: key, Channel: new HttpAgentChannel(settings.ChannelUrl), State: state, PinnedTrustRoot: settings.TrustRoot,
            Tenant: settings.Tenant, EngineVersion: settings.EngineVersion, Names: names,
        }, await state.Read())
        const log = new ConnectedLog(logger)
        const hosted = settings.HostedConsole
        if (hosted !== undefined)
        {
            ready.Mark()
            logger.Info(C.HostedLine, { [C.EventKey]: C.HostedEvent })
            const auto = new AutoEnrolment(kube, settings.Namespace, enrolment, hosted, new AutoEnrolmentLog(logger))
            await auto.UntilEnrolled(settings, new TimerTickDelay())
        }
        let api: AgentInternalApi | undefined
        if (hosted === undefined)
        {
            api = new AgentInternalApi(enrolment, new ConsoleCallerCheck(kube, settings.ConsoleUsername), log)
            await api.Listen(settings.InternalPort)
            ready.Mark()
            logger.Info(C.StartedLine, { [C.EventKey]: C.StartedEvent })
            if (enrolment.Enrolled === undefined)
            {
                logger.Info(C.NotEnrolledLine, { [C.EventKey]: C.NotEnrolledEvent })
            }
        }
        const record = await enrolment.WhenEnrolled()
        logger.Info(C.EnrolledLine, { [C.EventKey]: C.EnrolledEvent, [C.HiveKey]: record.HiveId })
        const clock = new SystemProtocolClock()
        const channel = new HttpAgentChannel(record.ChannelUrl)
        const signing = new HiveSigning(key, record.HiveId, kube, settings.Namespace, clock)
        // Enrolled and Delegated hives are managed by pulled intents (C3.4); a Hosted one by push, so it runs only an
        // environment-only intent loop: its console still owns its environments and is told to create them by the
        // create/update/delete-environment intents the platform publishes it and it pulls (its components come by push).
        const trust = new PlatformTrust(record, state, clock)
        if (hosted !== undefined)
        {
            // A Hosted hive's console advertises through the agent, which signs for it (the internal port, console-only).
            await new ConsoleAdvertRelay(signing, channel, () => trust.Verifier(), new ConsoleCallerCheck(kube, settings.ConsoleUsername), log).Listen(settings.InternalPort)
        }
        const lease = new IntentLease(kube, settings.Namespace, env[C.PodNameEnv]?.trim() || record.HiveId, clock)
        const loop: { Puller: IntentPuller, Store: IntentStore } | undefined = hosted === undefined
            ? await IntentLoop.Compose({ Settings: settings, Kube: kube, Channel: channel, Signing: signing, Trust: trust, Clock: clock, Logger: logger, ReportNow: (): Promise<void> => reporter.Tick(), Lease: lease })
            : await IntentLoop.ComposeEnvironmentOnly({ Settings: settings, Kube: kube, Channel: channel, Signing: signing, Trust: trust, Clock: clock, Logger: logger, ReportNow: (): Promise<void> => reporter.Tick(), Lease: lease })
        if (loop !== undefined)
        {
            // A stopping pod (the end of its own upgrade's overlap) lets the next one apply at once.
            process.once(C.Sigterm, () =>
            {
                void lease.Release().catch(() => undefined).finally(() => process.exit(0))
            })
        }
        // The hive's names (C5.2): a hive on our subdomains gets publicly trusted certificates for them; a relayed one is reached
        // through its own outbound tunnel (a Hosted hive's is its host agent's).
        if (hosted !== undefined && await names.Read() === undefined)
        {
            await names.Write(hosted)
        }
        const hiveNames = await names.Read()
        const devCaCerts = env[C.DevCaCertsEnv]?.trim() === C.Enabled
        const keeper = hiveNames?.OnOurDomain === true
            ? new CertificateKeeper({
                Targets: [new CertificateTarget(hiveNames.ConsoleName, settings.Namespace), new CertificateTarget(hiveNames.IdpName, settings.IdpNamespace)],
                Kube: kube, State: names, Issuer: devCaCerts ? new DevCaIssuer(kube, settings.Namespace) : new AcmeClientIssuer(AcmeDirectory.Of(env)), Answers: new PlatformDnsAnswers(signing, channel, () => trust.Verifier()), Log: new CertificateLog(logger),
            })
            : undefined
        const environments = hosted !== undefined ? new DeploymentEnvironmentSource(new InClusterK8sApi(), installHive) : new ConsoleEnvironmentSource(settings.ConsoleIntentUrl, settings.ConsoleTokenFile)
        const reporter: HiveReporter = new HiveReporter({
            Signing: signing, Intents: loop?.Store, Enrolment: record, Channel: channel, Kube: kube,
            Environments: environments,
            EngineVersion: settings.EngineVersion, Log: log, Own: keeper === undefined ? [] : [{ Report: () => keeper.Report() }],
            Workloads: [
                new ReportedWorkload(C.ConsoleComponent, settings.Namespace, KubeWorkloadKind.Deployment, settings.ConsoleDeployment),
                new ReportedWorkload(C.IdpComponent, settings.IdpNamespace, KubeWorkloadKind.Deployment, settings.IdpDeployment),
                new ReportedWorkload(C.PostgresComponent, settings.Namespace, KubeWorkloadKind.StatefulSet, settings.PostgresStatefulSet),
            ],
        })
        try
        {
            await new HiveKeyRecovery(signing, kube, settings.Namespace).Settle(channel, await reporter.Report(), loop?.Store.Cursor ?? 0)
        }
        catch (error)
        {
            // An unreachable platform: the pending key stays and the next start settles it.
            log.Failed(error, 0)
        }
        void TickLoop.For(settings, reporter).Run()
        if (hosted !== undefined)
        {
            // A Hosted hive's cluster issues its tokens under the platform's issuer (workload identity): the platform serves the keys this hive signed.
            void TickLoop.For(settings, new ServiceAccountKeysReporter({ Signing: signing, Channel: channel, Source: new InClusterIssuerKeySource(), Clock: clock, Log: log })).Run()
            // The tenant's in-hive IdP admin target, sealed to the platform key, so a governed action reads it back from the
            // platform's sealed store instead of a cluster-admin kube call over the hive mesh. Only once the enrolment answer
            // carried the platform sealing key (a pre-seal enrolment reports nothing).
            if (record.SealingKey !== undefined)
            {
                void TickLoop.For(settings, new IdpTargetReporter({ Signing: signing, Channel: channel, Source: new InClusterIdpTargetSource(kube, settings.IdpNamespace), SealingKey: record.SealingKey, Hive: Participant.Hive(record.HiveId), Tenant: record.Tenant, Clock: clock, Log: log })).Run()
            }
        }
        if (hiveNames?.Option === ConsoleAddressOption.HiveSubdomain)
        {
            // A direct hive-subdomain hive's DNS record points at its own ingress: it tells the platform where that is now.
            void TickLoop.For(settings, new IngressAddressReporter({ Signing: signing, Channel: channel, Source: new InClusterIngressAddressSource(kube, settings.IngressAddress), Clock: clock, Log: log })).Run()
        }
        if (keeper !== undefined)
        {
            void TickLoop.For({ PollMs: CertificateKeeper.TickMs, MaxBackoffMs: CertificateKeeper.TickMs }, keeper).Run()
        }
        // The image proxy (C3.5): the pull secret in every managed namespace, kept current, and the engine's one move to the proxy
        // (an Enrolled or Delegated engine only: a Hosted one is placed by the platform's push).
        const registryLog = new RegistryLog(logger)
        const registry = new RegistryGrantKeeper({
            Grants: new PlatformRegistryGrants(signing, channel, () => trust.Verifier()), Kube: kube, Namespaces: [settings.Namespace, settings.IdpNamespace], Environments: environments, Clock: clock, Log: registryLog,
            ...(hosted !== undefined ? {} : { Repointer: new EngineRepointer(kube, EngineWorkloads.From(settings), new ProxyRegistryProbe(), new RolloutWatch({ TimeoutMs: settings.RolloutTimeoutMs, PollMs: RolloutWatch.DefaultPollMs }), registryLog) }),
        })
        void TickLoop.For({ PollMs: RegistryGrantKeeper.TickMs, MaxBackoffMs: RegistryGrantKeeper.TickMs }, registry).Run()
        // The federated-parent link (T-B5): the pragmatic-parent-link Secret in the engine namespace, kept current, so the
        // enrolment seeder wires the tenant realm to its org parent. A local-only tenant gets no link and nothing is written.
        const parentLink = new ParentLinkGrantKeeper({
            Grants: new PlatformParentLinkGrants(signing, channel, () => trust.Verifier()), Kube: kube, Namespaces: [settings.Namespace], Clock: clock, Log: new ParentLinkLog(logger),
        })
        void TickLoop.For({ PollMs: ParentLinkGrantKeeper.TickMs, MaxBackoffMs: ParentLinkGrantKeeper.TickMs }, parentLink).Run()
        if (hiveNames?.NeedsTunnel(hosted !== undefined) === true)
        {
            void new HiveTunnelClient({
                Url: TunnelUrl.Of(record.ChannelUrl), Signing: signing, Names: hiveNames.Names, Target: TunnelTarget.Of(env), AgentVersion: settings.EngineVersion, Log: new TunnelLog(logger),
            }).Run()
        }
        if (loop !== undefined)
        {
            // The internal API (an Enrolled or Delegated hive only) lets the console poke the puller; a Hosted hive has none.
            if (api !== undefined)
            {
                api.AttachIntents(loop.Puller)
            }
            void TickLoop.For(settings, loop.Puller).Run()
        }
    }
}
