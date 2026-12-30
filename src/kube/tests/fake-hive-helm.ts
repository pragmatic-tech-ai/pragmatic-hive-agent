import { HelmOutcome, type IHiveHelm } from '../hive-helm.js'

/** One recorded upsert: what the handler asked helm to install, with the values as a plain record for easy asserting. */
export class HelmUpsert
{
    public constructor(
        public readonly Release: string,
        public readonly Chart: string,
        public readonly Namespace: string,
        public readonly Values: Readonly<Record<string, string>>,
        public readonly Digest: string | null)
    {
    }
}

/**
 * IHiveHelm in memory: records every upsert and uninstall in order, and answers each upsert with a programmed outcome
 * (ready by default; a per-release outcome, or a queue of outcomes, overrides it) so a test can drive ready, not-ready
 * and mid-rollout. An uninstall drops the release from the installed set.
 */
export class FakeHiveHelm implements IHiveHelm
{
    public readonly Upserts: HelmUpsert[] = []
    public readonly Uninstalls: string[] = []
    public readonly Installed = new Set<string>()
    private readonly byRelease = new Map<string, HelmOutcome>()
    private readonly queue: HelmOutcome[] = []

    /** Answers the next upsert (whatever its release) with `outcome`, before any per-release answer. */
    public Next(outcome: HelmOutcome): this
    {
        this.queue.push(outcome)
        return this
    }

    /** Answers every upsert of `release` with `outcome`. */
    public For(release: string, outcome: HelmOutcome): this
    {
        this.byRelease.set(release, outcome)
        return this
    }

    public async UpgradeInstall(release: string, chart: string, namespace: string, values: ReadonlyMap<string, string>, digest: string | null): Promise<HelmOutcome>
    {
        this.Upserts.push(new HelmUpsert(release, chart, namespace, Object.fromEntries(values), digest))
        const outcome = this.queue.shift() ?? this.byRelease.get(release) ?? HelmOutcome.Ready
        if (outcome === HelmOutcome.Ready)
        {
            this.Installed.add(release)
        }
        return outcome
    }

    public async Uninstall(release: string, namespace: string): Promise<void>
    {
        this.Uninstalls.push(release)
        this.Installed.delete(release)
    }
}
