import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BundledHiveHelm, HelmInvocation, HelmRollout, type HelmRun } from '../hive-helm.js'

/** Captures the helm argv of the last run and answers with a programmed invocation. */
class HelmRecorder
{
    public Args: readonly string[] = []
    private readonly answer: HelmInvocation

    public constructor(code = 0, stderr = '')
    {
        this.answer = new HelmInvocation(code, '', stderr)
    }

    public get Run(): HelmRun
    {
        return async args =>
        {
            this.Args = args
            return this.answer
        }
    }

    /** The value of the first `--set key=value` whose key is `key`, or undefined. */
    public Set(key: string): string | undefined
    {
        for (let i = 0; i < this.Args.length - 1; i += 1)
        {
            if (this.Args[i] === '--set' && this.Args[i + 1]!.startsWith(key + '='))
            {
                return this.Args[i + 1]!.slice(key.length + 1)
            }
        }
        return undefined
    }

    public Has(flag: string): boolean
    {
        return this.Args.includes(flag)
    }

    /** The positional chart reference: the argument right after the release name (which follows `--install`). */
    public ChartArg(): string
    {
        return this.Args[this.Args.indexOf('--install') + 2]!
    }
}

class HelmWorld
{
    public static readonly Chart = 'run-image-chart'
    public static readonly Oci = 'oci://registry.pragmatic-tech.ai/charts/proof'
    public static readonly Image = 'docker.io/library/nginx:1.27'
    public static readonly Digest = 'sha256:' + 'd'.repeat(64)
    public static readonly Release = 'tenant-env-console'
    public static readonly Namespace = 'tenant-env'

    public static Helm(recorder: HelmRecorder): BundledHiveHelm
    {
        return new BundledHiveHelm(HelmWorld.Chart, recorder.Run)
    }
}

describe('BundledHiveHelm', () =>
{
    it('installs an oci chart by its own reference, the digest pinned on it, with no image value', async () =>
    {
        const recorder = new HelmRecorder()
        await HelmWorld.Helm(recorder).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, new Map(), HelmWorld.Digest)
        assert.equal(recorder.ChartArg(), HelmWorld.Oci + '@' + HelmWorld.Digest)
        assert.equal(recorder.Set(BundledHiveHelm.ImageValue), undefined)
        assert.ok(recorder.Has('--install') && recorder.Has('--wait') && recorder.Has('--atomic') && recorder.Has('--create-namespace'))
        assert.deepEqual([recorder.Args[recorder.Args.indexOf('--namespace') + 1]], [HelmWorld.Namespace])
    })

    it('runs a container-image reference through the bundled run-image chart, the image pinned to the digest', async () =>
    {
        const recorder = new HelmRecorder()
        await HelmWorld.Helm(recorder).UpgradeInstall(HelmWorld.Release, HelmWorld.Image, HelmWorld.Namespace, new Map(), HelmWorld.Digest)
        assert.equal(recorder.ChartArg(), HelmWorld.Chart)
        assert.equal(recorder.Set(BundledHiveHelm.ImageValue), HelmWorld.Image + '@' + HelmWorld.Digest)
    })

    it('an image reference with no digest is set as it is', async () =>
    {
        const recorder = new HelmRecorder()
        await HelmWorld.Helm(recorder).UpgradeInstall(HelmWorld.Release, HelmWorld.Image, HelmWorld.Namespace, new Map(), null)
        assert.equal(recorder.Set(BundledHiveHelm.ImageValue), HelmWorld.Image)
    })

    it('passes a dotted value name through to nest, and escapes commas and backslashes in the value', async () =>
    {
        const recorder = new HelmRecorder()
        const values = new Map([['console.host', 'a,b\\c'], ['plain', 'x']])
        await HelmWorld.Helm(recorder).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, values, null)
        assert.equal(recorder.Set('console.host'), 'a\\,b\\\\c')
        assert.equal(recorder.Set('plain'), 'x')
    })

    it('reads the rollout state from helm\'s exit and streams', async () =>
    {
        const ready = new HelmRecorder(0)
        assert.equal((await HelmWorld.Helm(ready).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, new Map(), null)).Rollout, HelmRollout.Ready)
        const busy = new HelmRecorder(1, 'Error: another operation (install/upgrade/rollback) is in progress')
        assert.equal((await HelmWorld.Helm(busy).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, new Map(), null)).Rollout, HelmRollout.InProgress)
        const slow = new HelmRecorder(1, 'Error: timed out waiting for the condition')
        assert.equal((await HelmWorld.Helm(slow).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, new Map(), null)).Rollout, HelmRollout.NotReady)
        const broken = new HelmRecorder(1, 'Error: chart not found')
        assert.equal((await HelmWorld.Helm(broken).UpgradeInstall(HelmWorld.Release, HelmWorld.Oci, HelmWorld.Namespace, new Map(), null)).Rollout, HelmRollout.Failed)
    })

    it('uninstalls a release, ignoring one that is not there', async () =>
    {
        const recorder = new HelmRecorder()
        await HelmWorld.Helm(recorder).Uninstall(HelmWorld.Release, HelmWorld.Namespace)
        assert.equal(recorder.Args[0], 'uninstall')
        assert.ok(recorder.Args.includes(HelmWorld.Release) && recorder.Has('--ignore-not-found'))
    })
})
