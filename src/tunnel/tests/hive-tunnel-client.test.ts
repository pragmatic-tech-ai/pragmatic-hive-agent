import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type Socket } from 'node:net'
import { once } from 'node:events'
import { WebSocketServer, type WebSocket } from 'ws'
import {
    CloseStream, ConsoleAddress, HiveLevel, MessageKind, OpenStream, SignedEnvelope, StreamCloseReason, StreamOpened, TunnelFrames, TunnelHello, TunnelReady, type TunnelFrame,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakeHiveAgent, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { HiveSigning } from '../../identity/hive-signing.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import type { ITickDelay } from '../../tick-loop.js'
import { HiveNamesRecord } from '../../acme/hive-names-state.js'
import { HiveTunnelClient, type ITunnelLog } from '../hive-tunnel-client.js'
import { TunnelTarget, TunnelTargetError } from '../tunnel-target.js'
import { TunnelUrl } from '../tunnel-url.js'

/** The edge's end of the tunnel in memory: a WebSocket server that records each session and drives it. */
class FakeEdge
{
    public readonly Sessions: WebSocket[] = []
    public readonly Hellos: SignedEnvelope[] = []
    public Names: string[] = []
    public Url = ''
    private readonly server = new WebSocketServer({ host: '127.0.0.1', port: 0 })

    public async Start(): Promise<void>
    {
        await once(this.server, 'listening')
        this.Url = 'ws://127.0.0.1:' + String((this.server.address() as { port: number }).port) + '/agent/v2/tunnel'
        this.server.on('connection', ws =>
        {
            this.Sessions.push(ws)
            ws.once('message', (data: Buffer) =>
            {
                this.Hellos.push(SignedEnvelope.Decode(data.toString()))
                ws.send(TunnelFrames.Encode(new TunnelReady(this.Names)))
            })
        })
    }

    public async Stop(): Promise<void>
    {
        for (const client of this.server.clients)
        {
            client.terminate()
        }
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }

    public Next(ws: WebSocket): Promise<{ Text?: string, Binary?: Buffer }>
    {
        return new Promise(resolve => ws.once('message', (data: Buffer, isBinary: boolean) => resolve(isBinary ? { Binary: data } : { Text: data.toString() })))
    }

    public static Frame(id: number, payload: Buffer): Buffer
    {
        const header = Buffer.alloc(4)
        header.writeUInt32BE(id, 0)
        return Buffer.concat([header, payload])
    }
}

/** An ingress in memory: a TCP server that echoes with a prefix and records what each connection sent. */
class FakeIngress
{
    public readonly Received: Buffer[] = []
    public readonly Sockets: Socket[] = []
    public Port = 0
    /** The first connection never reads what it is sent (a stuck ingress). */
    public StallFirst = false
    private readonly server: Server = createServer(socket =>
    {
        this.Sockets.push(socket)
        if (this.StallFirst && this.Sockets.length === 1)
        {
            socket.pause()
            socket.on('error', () => undefined)
            return
        }
        socket.on('data', (chunk: Buffer) =>
        {
            this.Received.push(chunk)
            socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
        })
        socket.on('error', () => undefined)
    })

    public async Start(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
        this.Port = (this.server.address() as { port: number }).port
    }

    public async Stop(): Promise<void>
    {
        for (const socket of this.Sockets)
        {
            socket.destroy()
        }
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }
}

class RecordingDelay implements ITickDelay
{
    public readonly Waits: number[] = []
    public Release: (() => void) | undefined

    public Wait(ms: number): Promise<void>
    {
        this.Waits.push(ms)
        return new Promise(resolve => setTimeout(resolve, 5))
    }
}

class TunnelLog implements ITunnelLog
{
    public readonly Events: string[] = []

    public Event(event: string): void
    {
        this.Events.push(event)
    }

    public Failed(error: unknown): void
    {
        this.Events.push('failed ' + (error instanceof Error ? error.name : 'Error'))
    }
}

class TunnelWorld
{
    public static readonly Console = 'acme-prod.hives.pragmatic-tech.ai'
    public static readonly Idp = 'acme-prod-idp.hives.pragmatic-tech.ai'
    public readonly Edge = new FakeEdge()
    public readonly Ingress = new FakeIngress()
    public readonly Delay = new RecordingDelay()
    public readonly Log = new TunnelLog()
    public Client!: HiveTunnelClient
    public Signer!: FakeHiveAgent

    public Options: { WatchdogMs?: number, StreamBufferBytes?: number } = {}

    public async Start(random: () => number = () => 0.5): Promise<void>
    {
        await this.Edge.Start()
        await this.Ingress.Start()
        this.Edge.Names = [TunnelWorld.Console, TunnelWorld.Idp]
        const clock = new FakeClock()
        const platform = new FakePlatform(clock)
        this.Signer = new FakeHiveAgent(new FakeAgentChannel(platform), clock)
        await this.Signer.Enrol(platform.IssueHiveCode('acme', HiveLevel.Enrolled), 'acme', HiveLevel.Enrolled, ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        const signing = new HiveSigning(this.Signer.Key, this.Signer.Self.Id, new FakeHiveKube(), 'pragmatic-system', clock)
        this.Client = new HiveTunnelClient({
            Url: this.Edge.Url, Signing: signing, Names: [TunnelWorld.Console, TunnelWorld.Idp], Target: new TunnelTarget('127.0.0.1', this.Ingress.Port), AgentVersion: '0.1.14',
            Log: this.Log, Delay: this.Delay, Random: random, ...this.Options,
        })
    }

    public async Stop(): Promise<void>
    {
        this.Client.Stop()
        await this.Edge.Stop()
        await this.Ingress.Stop()
    }

    public static async Until(condition: () => boolean, ms = 3000): Promise<void>
    {
        const end = Date.now() + ms
        while (!condition() && Date.now() < end)
        {
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.ok(condition(), 'timed out waiting')
    }
}

describe('HiveTunnelClient', () =>
{
    const worlds: TunnelWorld[] = []
    after(async () =>
    {
        for (const world of worlds)
        {
            await world.Stop()
        }
    })

    async function started(random?: () => number, setup?: (world: TunnelWorld) => void): Promise<TunnelWorld>
    {
        const world = new TunnelWorld()
        worlds.push(world)
        setup?.(world)
        await world.Start(random)
        void world.Client.Run()
        await TunnelWorld.Until(() => world.Edge.Sessions.length === 1 && world.Log.Events.includes('tunnel-connected'))
        return world
    }

    it('opens with a signed hello naming the hive two names', async () =>
    {
        const world = await started()
        const hello = world.Edge.Hellos[0] as SignedEnvelope
        assert.equal(hello.Kind, MessageKind.TunnelHello)
        assert.equal(hello.Issuer.Id, world.Signer.Self.Id)
        assert.deepEqual([...TunnelHello.Parse(hello.Body).Names], [TunnelWorld.Console, TunnelWorld.Idp])
    })

    it('the tunnel forwards a stream to the ingress and closes both ends together', async () =>
    {
        const world = await started()
        const ws = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(7, TunnelWorld.Console)))
        assert.deepEqual(TunnelFrames.Decode((await opened).Text as string).ToJson(), new StreamOpened(7).ToJson())
        const reply = world.Edge.Next(ws)
        ws.send(FakeEdge.Frame(7, Buffer.from('hello ingress')), { binary: true })
        const echo = await reply
        assert.equal((echo.Binary as Buffer).readUInt32BE(0), 7)
        assert.equal((echo.Binary as Buffer).subarray(4).toString(), 'echo:hello ingress')
        assert.equal(Buffer.concat(world.Ingress.Received).toString(), 'hello ingress')
        // The edge closes the stream: the connection to the ingress ends.
        const ingressSocket = world.Ingress.Sockets[0] as Socket
        ws.send(TunnelFrames.Encode(new CloseStream(7, StreamCloseReason.Done)))
        await TunnelWorld.Until(() => ingressSocket.destroyed || ingressSocket.readableEnded)
        // And the other way: the ingress closing tells the edge.
        const second = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(8, TunnelWorld.Idp)))
        await second
        const told = world.Edge.Next(ws)
        ;(world.Ingress.Sockets[1] as Socket).destroy()
        const close = TunnelFrames.Decode((await told).Text as string)
        assert.ok(close instanceof CloseStream && close.StreamId === 8)
    })

    it('a name the hive does not serve and the 65th stream are refused', async () =>
    {
        const world = await started()
        const ws = world.Edge.Sessions[0] as WebSocket
        const unknown = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, 'someone-else.hives.pragmatic-tech.ai')))
        const refusal = TunnelFrames.Decode((await unknown).Text as string)
        assert.ok(refusal instanceof CloseStream && refusal.Reason === StreamCloseReason.UnknownName)
        for (let id = 2; id <= HiveTunnelClient.MaxStreams + 1; id++)
        {
            ws.send(TunnelFrames.Encode(new OpenStream(id, TunnelWorld.Console)))
        }
        await TunnelWorld.Until(() => world.Ingress.Sockets.length === HiveTunnelClient.MaxStreams)
        const over = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(500, TunnelWorld.Console)))
        let frame = TunnelFrames.Decode(((await over).Text) as string)
        while (!(frame instanceof CloseStream))
        {
            frame = TunnelFrames.Decode(((await world.Edge.Next(ws)).Text) as string)
        }
        assert.equal(frame.Reason, StreamCloseReason.Capacity)
    })

    it('reconnects with back-off after a drop, and closes the streams it had', async () =>
    {
        const world = await started(() => 0)
        const ws = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.Console)))
        await opened
        const ingressSocket = world.Ingress.Sockets[0] as Socket
        ws.terminate()
        await TunnelWorld.Until(() => world.Edge.Sessions.length === 2)
        await TunnelWorld.Until(() => ingressSocket.destroyed)
        assert.deepEqual(world.Delay.Waits.slice(0, 1), [500], 'a good session starts again from the shortest wait (1 s spread over 50-100%)')
        assert.ok(world.Log.Events.includes('tunnel-dropped'))
    })

    it('an ingress that cannot keep up gets its stream reset; the tunnel is never paused for it and another stream goes on', async () =>
    {
        const world = await started(undefined, w =>
        {
            w.Ingress.StallFirst = true
            w.Options = { StreamBufferBytes: 300_000 }
        })
        const ws = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.Console)))
        await opened
        const seen: TunnelFrame[] = []
        ws.on('message', (data: Buffer, isBinary: boolean) =>
        {
            if (!isBinary)
            {
                seen.push(TunnelFrames.Decode(data.toString()))
            }
        })
        for (let index = 0; index < 60; index += 1)
        {
            ws.send(FakeEdge.Frame(1, Buffer.alloc(60_000, 3)), { binary: true })
        }
        await TunnelWorld.Until(() => seen.some(frame => frame instanceof CloseStream && frame.StreamId === 1 && frame.Reason === StreamCloseReason.Error), 5000)
        assert.equal(ws.readyState, 1, 'the tunnel is still open')
        const second = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(2, TunnelWorld.Idp)))
        assert.deepEqual(TunnelFrames.Decode((await second).Text as string).ToJson(), new StreamOpened(2).ToJson())
        const echo = world.Edge.Next(ws)
        ws.send(FakeEdge.Frame(2, Buffer.from('still works')), { binary: true })
        assert.equal(((await echo).Binary as Buffer).subarray(4).toString(), 'echo:still works')
    })

    it('a stream whose ingress cannot be reached is refused, not done', async () =>
    {
        const world = await started()
        const ws = world.Edge.Sessions[0] as WebSocket
        await world.Ingress.Stop()
        const answer = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.Console)))
        const frame = TunnelFrames.Decode((await answer).Text as string)
        assert.ok(frame instanceof CloseStream && frame.Reason === StreamCloseReason.Refused)
    })

    it('a tunnel the edge falls silent on (a half-open connection) is dropped and opened again', async () =>
    {
        const world = await started(() => 0, w =>
        {
            w.Options = { WatchdogMs: 200 }
        })
        assert.equal(world.Edge.Sessions.length, 1)
        await TunnelWorld.Until(() => world.Edge.Sessions.length === 2, 3000)
        assert.ok(world.Log.Events.includes('tunnel-dropped'))
    })

    it('an edge that pings keeps the tunnel up', async () =>
    {
        const world = await started(undefined, w =>
        {
            w.Options = { WatchdogMs: 300 }
        })
        const ws = world.Edge.Sessions[0] as WebSocket
        const pinger = setInterval(() => ws.ping(), 100)
        await new Promise(resolve => setTimeout(resolve, 800))
        clearInterval(pinger)
        assert.equal(world.Edge.Sessions.length, 1)
        assert.equal(ws.readyState, 1)
    })

    it('waits longer after each failed attempt, up to a minute, spread by jitter', () =>
    {
        const waits = [1, 2, 3, 4, 5, 6, 7, 8, 12].map(attempt => HiveTunnelClient.BackoffMs(attempt, 1))
        assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000])
        assert.equal(HiveTunnelClient.BackoffMs(3, 0), 2000)
        const spread = [0, 0.25, 0.5, 0.75, 0.99].map(jitter => HiveTunnelClient.BackoffMs(4, jitter))
        assert.ok(spread.every((wait, index) => index === 0 || wait > (spread[index - 1] as number)))
    })

    it('an unreachable edge is retried, and never connects a stream before ready', async () =>
    {
        const delay = new RecordingDelay()
        const log = new TunnelLog()
        const clock = new FakeClock()
        const platform = new FakePlatform(clock)
        const agent = new FakeHiveAgent(new FakeAgentChannel(platform), clock)
        await agent.Enrol(platform.IssueHiveCode('acme', HiveLevel.Enrolled), 'acme', HiveLevel.Enrolled, ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        const client = new HiveTunnelClient({
            Url: 'ws://127.0.0.1:1/agent/v2/tunnel', Signing: new HiveSigning(agent.Key, agent.Self.Id, new FakeHiveKube(), 'pragmatic-system', clock), Names: [TunnelWorld.Console],
            Target: new TunnelTarget('127.0.0.1', 1), AgentVersion: '0.1.14', Log: log, Delay: delay, Random: () => 1,
        })
        void client.Run()
        await TunnelWorld.Until(() => delay.Waits.length >= 3)
        client.Stop()
        assert.deepEqual(delay.Waits.slice(0, 3), [1000, 2000, 4000])
        assert.ok(log.Events.some(event => event.startsWith('failed')))
    })
})

describe('tunnel settings', () =>
{
    it('only a relayed hive on its own cluster runs a tunnel: not own-domain, not a direct hive subdomain, not a Hosted hive (its host agent does)', () =>
    {
        const record = (address: ConsoleAddress): HiveNamesRecord => new HiveNamesRecord(address.Option, address.HostName, {})
        assert.equal(record(ConsoleAddress.RelayedHiveSubdomain('acme-prod')).NeedsTunnel(false), true)
        assert.equal(record(ConsoleAddress.RelayedHiveSubdomain('acme-prod')).NeedsTunnel(true), false)
        assert.equal(record(ConsoleAddress.HiveSubdomain('acme-prod', '203.0.113.9')).NeedsTunnel(false), false)
        assert.equal(record(ConsoleAddress.OwnDomain('console.acme.example')).NeedsTunnel(false), false)
        assert.deepEqual(record(ConsoleAddress.OwnDomain('console.acme.example')).Names, [])
    })

    it('the tunnel url is the channel url with wss and the tunnel path', () =>
    {
        assert.equal(TunnelUrl.Of('https://agent.pragmatic-tech.ai'), 'wss://agent.pragmatic-tech.ai/agent/v2/tunnel')
        assert.equal(TunnelUrl.Of('https://agent.pragmatic-tech.ai/'), 'wss://agent.pragmatic-tech.ai/agent/v2/tunnel')
    })

    it('the target defaults to the ingress controller and refuses what is not host:port', () =>
    {
        assert.deepEqual({ ...TunnelTarget.Of({}) }, { Host: 'ingress-nginx-controller.ingress-nginx.svc', Port: 443 })
        assert.deepEqual({ ...TunnelTarget.Of({ PRAGMATIC_AGENT_TUNNEL_TARGET: '10.0.0.5:8443' }) }, { Host: '10.0.0.5', Port: 8443 })
        for (const bad of ['nope', 'host:0', 'host:70000', 'http://host:443'])
        {
            assert.throws(() => TunnelTarget.Of({ PRAGMATIC_AGENT_TUNNEL_TARGET: bad }), TunnelTargetError)
        }
    })
})
