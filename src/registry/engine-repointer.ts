import type { IHiveKube, KubeContainer, KubeWorkload } from '../kube/hive-kube.js'
import { EngineWorkloads, type EngineWorkload } from '../intents/engine-workloads.js'
import type { RolloutWatch } from '../intents/rollout-watch.js'
import { RegistryAccess } from './registry-access.js'
import type { IRegistryProbe } from './registry-probe.js'

/** How a re-pointing pass ended: every engine workload is on the proxy (or has no release image to move), or something is left for a later pass. */
export enum RepointOutcome
{
    Done = 'done',
    Pending = 'pending',
}

/** What the re-pointer reports: events and workload names only. */
export interface IRepointLog
{
    Event(event: string, workload: string): void
}

/**
 * After the hive's first pull grant the engine moves its own images to the platform's proxy (C3.5): every container and
 * init container of an engine workload that runs `ghcr.io/pragmatic-tech-ai/<app>@sha256:<d>` is patched to
 * `registry.pragmatic-tech.ai/pragmatic-tech-ai/<app>@sha256:<d>`, the digest untouched, so nothing a release signed
 * changes. One patch per workload, so each rolls once; a workload already on the proxy gets none (a second pass, or a
 * restarted agent, changes nothing). Nothing but the images is patched: the chart already lists the optional pull Secret
 * on every workload, and the agent's admission policy admits no other change. Before a workload is touched the proxy is
 * asked for each of its images with the hive's own grant; one it does not serve leaves the workload as it is (`Pending`).
 * The workloads roll one at a time, each to a completed rollout, the agent's own last; a roll that does not complete is
 * put back and ends the pass. The console's Recreate roll takes it down while its new pod starts, as any release does.
 */
export class EngineRepointer
{
    public static readonly SourceHost = 'ghcr.io'
    public static readonly ProxyHost = RegistryAccess.Host
    private static readonly SourceImage = /^ghcr\.io\/(pragmatic-tech-ai\/[a-z0-9][a-z0-9._/-]*)@(sha256:[a-f0-9]{64})$/
    private static readonly Separator = '/'
    private static readonly DigestSeparator = '@'
    private static readonly PatchedEvent = 'repointed'
    private static readonly WaitingEvent = 'repoint-waiting'
    private static readonly RevertedEvent = 'repoint-reverted'

    public constructor(
        private readonly kube: IHiveKube,
        private readonly workloads: EngineWorkloads,
        private readonly probe: IRegistryProbe,
        private readonly watch: RolloutWatch,
        private readonly log: IRepointLog)
    {
    }

    public async Repoint(access: RegistryAccess): Promise<RepointOutcome>
    {
        const E = EngineRepointer
        const ordered = [...this.workloads.All()].sort((a, b) => Number(E.IsAgent(a)) - Number(E.IsAgent(b)))
        let outcome = RepointOutcome.Done
        for (const workload of ordered)
        {
            const current = await this.kube.GetWorkload(workload.Namespace, workload.Kind, workload.Name)
            if (current === undefined)
            {
                continue
            }
            const moves = E.MovesOf(current)
            if (moves.length === 0)
            {
                continue
            }
            if (!await this.ServedAll(access, moves))
            {
                this.log.Event(E.WaitingEvent, workload.Name)
                outcome = RepointOutcome.Pending
                continue
            }
            const rolled = await this.Roll(workload, moves)
            if (!rolled)
            {
                return RepointOutcome.Pending
            }
        }
        return outcome
    }

    /** The workload's containers (and init containers) on a release image at ghcr.io, with the image they move to. */
    private static MovesOf(workload: KubeWorkload): ImageMove[]
    {
        const E = EngineRepointer
        const moves: ImageMove[] = []
        for (const [list, init] of [[workload.Containers, false], [workload.InitContainers, true]] as const)
        {
            for (const container of list)
            {
                const match = E.SourceImage.exec(container.Image)
                if (match !== null)
                {
                    const path = match[1] as string
                    const digest = match[2] as string
                    moves.push(new ImageMove(container, init, path, digest, E.ProxyHost + E.Separator + path + E.DigestSeparator + digest))
                }
            }
        }
        return moves
    }

    private async ServedAll(access: RegistryAccess, moves: readonly ImageMove[]): Promise<boolean>
    {
        for (const move of moves)
        {
            if (!await this.probe.Serves(access, move.Path, move.Digest))
            {
                return false
            }
        }
        return true
    }

    /** One patch for the workload's images, then until it has rolled out; a roll that fails is put back. */
    private async Roll(workload: EngineWorkload, moves: readonly ImageMove[]): Promise<boolean>
    {
        const E = EngineRepointer
        await this.kube.PatchWorkload(workload.Namespace, workload.Kind, workload.Name, E.Patch(moves, move => move.Target))
        this.log.Event(E.PatchedEvent, workload.Name)
        if (await this.watch.Until(async () => (await this.kube.GetWorkload(workload.Namespace, workload.Kind, workload.Name))?.RolledOut === true))
        {
            return true
        }
        await this.kube.PatchWorkload(workload.Namespace, workload.Kind, workload.Name, E.Patch(moves, move => move.Container.Image))
        this.log.Event(E.RevertedEvent, workload.Name)
        return false
    }

    private static Patch(moves: readonly ImageMove[], image: (move: ImageMove) => string): object
    {
        const of = (init: boolean): { name: string, image: string }[] => moves.filter(move => move.Init === init).map(move => ({ name: move.Container.Name, image: image(move) }))
        const initContainers = of(true)
        const containers = of(false)
        const spec: { containers?: unknown, initContainers?: unknown } = {}
        if (containers.length > 0)
        {
            spec.containers = containers
        }
        if (initContainers.length > 0)
        {
            spec.initContainers = initContainers
        }
        return { spec: { template: { spec } } }
    }

    private static IsAgent(workload: EngineWorkload): boolean
    {
        return EngineWorkloads.IsAgent(workload.Component)
    }
}

/** One container's image and where it moves to. */
class ImageMove
{
    public constructor(public readonly Container: KubeContainer, public readonly Init: boolean, public readonly Path: string, public readonly Digest: string, public readonly Target: string)
    {
    }
}
