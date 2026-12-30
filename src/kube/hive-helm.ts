import { execFile } from 'node:child_process'

/** How a Helm release's rollout stands after an upsert. */
export enum HelmRollout
{
    /** The release is deployed and every workload rolled out. */
    Ready = 'ready',
    /** The upgrade ran but a workload never became ready in time; the atomic upgrade put the release back. */
    NotReady = 'not-ready',
    /** Another operation on the release is in progress and nothing was changed; it is tried again. */
    InProgress = 'in-progress',
    /** The upgrade failed for another reason. */
    Failed = 'failed',
}

/** What one helm invocation answered: its exit code and the two streams (the streams only feed the log, never a report). */
export class HelmInvocation
{
    public constructor(public readonly Code: number, public readonly Stdout: string, public readonly Stderr: string)
    {
    }
}

/** How a helm command is run (the real child process; a test's fake). */
export type HelmRun = (args: readonly string[]) => Promise<HelmInvocation>

/** The outcome of an upsert: its rollout state and, when it failed, a short cause for the log only. */
export class HelmOutcome
{
    public static readonly Ready = new HelmOutcome(HelmRollout.Ready, null)
    public static readonly NotReady = new HelmOutcome(HelmRollout.NotReady, null)
    public static readonly InProgress = new HelmOutcome(HelmRollout.InProgress, null)

    public constructor(public readonly Rollout: HelmRollout, public readonly Cause: string | null)
    {
    }

    public static FailedWith(cause: string): HelmOutcome
    {
        return new HelmOutcome(HelmRollout.Failed, cause)
    }
}

/**
 * Installs a composed template's workloads on the hive by Helm (C3.4, templatized hives W3): the kube client is
 * patch-only, so a template deploy that creates whole workloads goes through a bundled, pinned helm. One release per
 * component, upserted idempotently with `helm upgrade --install --wait --atomic`, and a revert uninstalls the releases
 * the intent created. An `oci://` reference is itself a chart (its digest pinned on the reference); any other reference
 * is a container image run by a small generic chart that takes the image, pinned to the digest, as a value.
 */
export interface IHiveHelm
{
    /**
     * Upserts the release from `chart` in `namespace` with `values` (a dotted value name nests into the chart's values),
     * pinned to `digest` when one is given. Answers how the rollout stands.
     */
    UpgradeInstall(release: string, chart: string, namespace: string, values: ReadonlyMap<string, string>, digest: string | null): Promise<HelmOutcome>
    /** Uninstalls the release if it is there; done when it is gone, also when it was never there. */
    Uninstall(release: string, namespace: string): Promise<void>
}

/**
 * IHiveHelm over a bundled, pinned `helm` binary and a small generic chart for the image-reference path. The binary is
 * run from `helm` on PATH by default (the agent image carries it, as the host agent's image does); the generic chart is
 * the one the agent ships (its path is handed in). Nothing is run until a deploy-template intent arrives, so an image
 * without helm still starts and serves every other intent.
 */
export class BundledHiveHelm implements IHiveHelm
{
    public static readonly DefaultHelm = 'helm'
    public static readonly DefaultTimeoutMs = 600_000
    public static readonly ImageValue = 'image'
    private static readonly OciPrefix = 'oci://'
    private static readonly DigestSeparator = '@'
    private static readonly Upgrade = 'upgrade'
    private static readonly Install = '--install'
    private static readonly Uninstall = 'uninstall'
    private static readonly NamespaceFlag = '--namespace'
    private static readonly CreateNamespace = '--create-namespace'
    private static readonly Wait = '--wait'
    private static readonly Atomic = '--atomic'
    private static readonly TimeoutFlag = '--timeout'
    private static readonly IgnoreNotFound = '--ignore-not-found'
    private static readonly SetFlag = '--set'
    private static readonly SecondSuffix = 's'
    private static readonly KeyValueSeparator = '='
    private static readonly MillisPerSecond = 1000
    private static readonly Utf8 = 'utf8'
    private static readonly MaxBuffer = 1024 * 1024
    private static readonly EscapeTargets = /([\\,])/g
    private static readonly EscapeWith = '\\$1'
    private static readonly InProgressStderr = /another operation.*in progress|pending-(install|upgrade|rollback)/i
    private static readonly NotReadyStderr = /timed out waiting|context deadline exceeded/i
    private static readonly HelmFailed = 'helm-failed'

    private readonly run: HelmRun

    public constructor(
        /** The bundled generic chart that runs a container image (the image-reference path). */
        private readonly runImageChart: string,
        run?: HelmRun,
        private readonly timeoutMs: number = BundledHiveHelm.DefaultTimeoutMs,
        helmPath: string = BundledHiveHelm.DefaultHelm)
    {
        this.run = run ?? BundledHiveHelm.Spawn(helmPath)
    }

    public async UpgradeInstall(release: string, chart: string, namespace: string, values: ReadonlyMap<string, string>, digest: string | null): Promise<HelmOutcome>
    {
        const H = BundledHiveHelm
        const oci = chart.startsWith(H.OciPrefix)
        const chartArg = oci ? H.Pinned(chart, digest) : this.runImageChart
        const sets = [...values.entries()]
        if (!oci)
        {
            sets.push([H.ImageValue, H.Pinned(chart, digest)])
        }
        const args = [
            H.Upgrade, H.Install, release, chartArg,
            H.NamespaceFlag, namespace, H.CreateNamespace,
            H.Wait, H.Atomic, H.TimeoutFlag, Math.ceil(this.timeoutMs / H.MillisPerSecond) + H.SecondSuffix,
            ...sets.flatMap(([name, value]) => [H.SetFlag, H.Escape(name) + H.KeyValueSeparator + H.Escape(value)]),
        ]
        const result = await this.run(args)
        if (result.Code === 0)
        {
            return HelmOutcome.Ready
        }
        if (H.InProgressStderr.test(result.Stderr))
        {
            return HelmOutcome.InProgress
        }
        if (H.NotReadyStderr.test(result.Stderr))
        {
            return HelmOutcome.NotReady
        }
        return HelmOutcome.FailedWith(H.HelmFailed)
    }

    public async Uninstall(release: string, namespace: string): Promise<void>
    {
        const H = BundledHiveHelm
        await this.run([H.Uninstall, release, H.NamespaceFlag, namespace, H.IgnoreNotFound, H.Wait])
    }

    /** `reference@sha256:...` when a digest pins it, else the reference as it is. */
    private static Pinned(reference: string, digest: string | null): string
    {
        return digest === null ? reference : reference + BundledHiveHelm.DigestSeparator + digest
    }

    /** A `--set` key or value with backslashes and commas escaped; a dot in a key is left to nest into the values. */
    private static Escape(text: string): string
    {
        return text.replace(BundledHiveHelm.EscapeTargets, BundledHiveHelm.EscapeWith)
    }

    private static Spawn(helmPath: string): HelmRun
    {
        const H = BundledHiveHelm
        return args => new Promise<HelmInvocation>(resolve =>
        {
            execFile(helmPath, [...args], { encoding: H.Utf8, maxBuffer: H.MaxBuffer }, (error, stdout, stderr) =>
            {
                const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
                resolve(new HelmInvocation(code, stdout, stderr))
            })
        })
    }
}
