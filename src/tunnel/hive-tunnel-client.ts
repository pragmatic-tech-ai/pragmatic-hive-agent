import { connect, type Socket } from 'node:net'
import { CloseStream, MessageKind, OpenStream, StreamCloseReason, StreamOpened, TunnelFrames, TunnelHello, TunnelReady, type TunnelFrame } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { WebSocket } from 'ws'
import type { HiveSigning } from '../identity/hive-signing.js'
import { TimerTickDelay, type ITickDelay } from '../tick-loop.js'
import type { TunnelTarget } from './tunnel-target.js'

/** What the tunnel client logs: events and error names only, never an address or a byte of a stream. */
export interface ITunnelLog
{
    Event(event: string): void
    Failed(error: unknown, backoffMs: number): void
}

export interface HiveTunnelOptions
{
    /** `wss://agent.pragmatic-tech.ai/agent/v2/tunnel` (or the test edge). */
    Url: string
    Signing: HiveSigning
    /** The SNI names this hive serves (its console and sign-in names). */
    Names: readonly string[]
    Target: TunnelTarget
    AgentVersion: string
    Log: ITunnelLog
    Delay?: ITickDelay
    /** A number in [0, 1) for the back-off jitter. */
    Random?: () => number
    /** How a stream reaches the target (tests); default a TCP connection. */
    Connect?: (target: TunnelTarget) => Socket
    /** The tunnel is dropped and re-opened when the edge has sent nothing (its ping included) for this long (default 90 s). */
    WatchdogMs?: number
    /** Bytes written for one stream that its ingress has not taken; more resets that stream (default 4 MiB). */
    StreamBufferBytes?: number
}

/** One open stream: its connection to the ingress. */
class TunnelConnection
{
    public RemoteClosed = false
    /** The connection to the ingress was made (a stream that never connected is refused, not done). */
    public Connected = false
    /** Its ingress could not keep up: the stream is reset. */
    public Overflowed = false

    public constructor(public readonly Socket: Socket)
    {
    }
}

/**
 * A relayed hive's outbound tunnel (C5.2): a WebSocket to the platform's edge, opened by this agent (the cluster needs no
 * public address), whose first message is the signed `TunnelHello` naming the hive's two names. The edge answers `ready`
 * with the names it admitted; from then on each client of those names arrives as a stream the agent connects to the
 * cluster's ingress, passing the client's TLS through untouched. Binary frames are `[u32 big-endian stream id][payload of at
 * most 64 KiB]`; a side stops reading while the other cannot keep up (1 MiB buffered on the socket). When the socket drops
 * every stream is closed and the agent reconnects with jittered back-off from 1 s to 60 s (a good session resets it); at most
 * 64 streams at once.
 */
export class HiveTunnelClient
{
    public static readonly MaxStreams = 64
    public static readonly FrameBytes = 64 * 1024
    public static readonly BufferLimitBytes = 1024 * 1024
    public static readonly MinBackoffMs = 1000
    public static readonly MaxBackoffMs = 60_000
    public static readonly ReadyTimeoutMs = 10_000
    public static readonly DefaultWatchdogMs = 90_000
    public static readonly DefaultStreamBufferBytes = 4 * 1024 * 1024
    private static readonly PingEvent = 'ping'
    private static readonly IdBytes = 4
    private static readonly MessageEvent = 'message'
    private static readonly OpenEvent = 'open'
    private static readonly CloseEvent = 'close'
    private static readonly ErrorEvent = 'error'
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly ConnectEvent = 'connect'
    private static readonly ConnectedEvent = 'tunnel-connected'
    private static readonly DroppedEvent = 'tunnel-dropped'

    private stopped = false
    private current: WebSocket | undefined

    public constructor(private readonly options: HiveTunnelOptions)
    {
    }

    /** Connects and serves until stopped, reconnecting after every drop. */
    public async Run(): Promise<void>
    {
        const T = HiveTunnelClient
        const delay = this.options.Delay ?? new TimerTickDelay()
        const random = this.options.Random ?? Math.random
        let attempt = 0
        while (!this.stopped)
        {
            let ready = false
            try
            {
                ready = await this.Session()
            }
            catch (error)
            {
                this.options.Log.Failed(error, 0)
            }
            if (this.stopped)
            {
                return
            }
            attempt = ready ? 1 : attempt + 1
            const wait = T.BackoffMs(attempt, random())
            this.options.Log.Event(T.DroppedEvent)
            await delay.Wait(wait)
        }
    }

    public Stop(): void
    {
        this.stopped = true
        this.current?.terminate()
    }

    /** The wait before attempt `attempt` (1-based): 1 s, doubling to 60 s, spread over 50-100% of it by `jitter`. */
    public static BackoffMs(attempt: number, jitter: number): number
    {
        const T = HiveTunnelClient
        const base = Math.min(T.MaxBackoffMs, T.MinBackoffMs * 2 ** Math.max(0, attempt - 1))
        return Math.round(base * (0.5 + 0.5 * jitter))
    }

    /** One connection: resolves true when the edge admitted the names (the session was good), false when it did not. */
    private Session(): Promise<boolean>
    {
        const T = HiveTunnelClient
        const o = this.options
        return new Promise((resolve, reject) =>
        {
            const ws = new WebSocket(o.Url, { maxPayload: T.FrameBytes + T.IdBytes, handshakeTimeout: T.ReadyTimeoutMs })
            this.current = ws
            const streams = new Map<number, TunnelConnection>()
            const paused = new Set<Socket>()
            let ready = false
            let readyTimer: NodeJS.Timeout | undefined
            let watchdog: NodeJS.Timeout | undefined
            // A half-open connection never errors: the edge pings every 30 s, so silence for 90 s means the tunnel is gone.
            const watch = (): void =>
            {
                clearTimeout(watchdog)
                watchdog = setTimeout(() => ws.terminate(), o.WatchdogMs ?? T.DefaultWatchdogMs)
            }
            ws.on(T.ErrorEvent, error => reject(error))
            ws.on(T.PingEvent, watch)
            ws.on(T.OpenEvent, () =>
            {
                watch()
                ws.send(o.Signing.Sign(MessageKind.TunnelHello, TunnelHello.Create(o.Names, o.AgentVersion)).Encode())
                readyTimer = setTimeout(() => ws.terminate(), T.ReadyTimeoutMs)
            })
            ws.on(T.CloseEvent, () =>
            {
                clearTimeout(readyTimer)
                clearTimeout(watchdog)
                for (const connection of streams.values())
                {
                    connection.Socket.destroy()
                }
                streams.clear()
                resolve(ready)
            })
            ws.on(T.MessageEvent, (data: Buffer, isBinary: boolean) =>
            {
                watch()
                if (isBinary)
                {
                    this.OnData(ws, streams, data)
                    return
                }
                let frame: TunnelFrame
                try
                {
                    frame = TunnelFrames.Decode(data.toString())
                }
                catch
                {
                    ws.terminate()
                    return
                }
                if (frame instanceof TunnelReady)
                {
                    clearTimeout(readyTimer)
                    ready = true
                    o.Log.Event(T.ConnectedEvent)
                }
                else if (frame instanceof OpenStream && ready)
                {
                    this.OnOpen(ws, streams, paused, frame)
                }
                else if (frame instanceof CloseStream)
                {
                    const connection = streams.get(frame.StreamId)
                    if (connection !== undefined)
                    {
                        connection.RemoteClosed = true
                        connection.Socket.destroy()
                    }
                }
                else
                {
                    ws.terminate()
                }
            })
        })
    }

    private OnOpen(ws: WebSocket, streams: Map<number, TunnelConnection>, paused: Set<Socket>, frame: OpenStream): void
    {
        const T = HiveTunnelClient
        const o = this.options
        if (!o.Names.includes(frame.Name))
        {
            ws.send(TunnelFrames.Encode(new CloseStream(frame.StreamId, StreamCloseReason.UnknownName)))
            return
        }
        if (streams.size >= T.MaxStreams)
        {
            ws.send(TunnelFrames.Encode(new CloseStream(frame.StreamId, StreamCloseReason.Capacity)))
            return
        }
        const socket = (o.Connect ?? T.Dial)(o.Target)
        const connection = new TunnelConnection(socket)
        streams.set(frame.StreamId, connection)
        socket.on(T.ErrorEvent, () => undefined)
        socket.once(T.ConnectEvent, () =>
        {
            connection.Connected = true
            if (streams.get(frame.StreamId) === connection && ws.readyState === WebSocket.OPEN)
            {
                ws.send(TunnelFrames.Encode(new StreamOpened(frame.StreamId)))
            }
        })
        socket.on(T.DataEvent, (chunk: Buffer) => this.Forward(ws, frame.StreamId, chunk, socket, paused))
        socket.on(T.CloseEvent, () =>
        {
            paused.delete(socket)
            if (streams.get(frame.StreamId) === connection)
            {
                streams.delete(frame.StreamId)
                if (!connection.RemoteClosed && ws.readyState === WebSocket.OPEN)
                {
                    ws.send(TunnelFrames.Encode(new CloseStream(frame.StreamId, HiveTunnelClient.ReasonOf(connection))))
                }
            }
        })
        socket.on(T.EndEvent, () => socket.end())
    }

    private OnData(ws: WebSocket, streams: Map<number, TunnelConnection>, data: Buffer): void
    {
        const T = HiveTunnelClient
        if (data.length < T.IdBytes || data.length - T.IdBytes > T.FrameBytes)
        {
            ws.terminate()
            return
        }
        const connection = streams.get(data.readUInt32BE(0))
        if (connection !== undefined && !connection.Socket.write(data.subarray(T.IdBytes)) && connection.Socket.writableLength > (this.options.StreamBufferBytes ?? T.DefaultStreamBufferBytes))
        {
            // The tunnel is never paused for one ingress connection (the edge pings, and every other stream shares it): this stream is reset.
            connection.Overflowed = true
            connection.Socket.destroy()
        }
    }

    /** The target's bytes to the edge in frames of at most 64 KiB; the socket waits while the tunnel is backed up. */
    private Forward(ws: WebSocket, id: number, chunk: Buffer, socket: Socket, paused: Set<Socket>): void
    {
        const T = HiveTunnelClient
        for (let at = 0; at < chunk.length; at += T.FrameBytes)
        {
            const header = Buffer.alloc(T.IdBytes)
            header.writeUInt32BE(id, 0)
            ws.send(Buffer.concat([header, chunk.subarray(at, at + T.FrameBytes)]), { binary: true }, () => this.Resume(ws, paused))
        }
        if (ws.bufferedAmount > T.BufferLimitBytes)
        {
            paused.add(socket)
            socket.pause()
        }
    }

    private Resume(ws: WebSocket, paused: Set<Socket>): void
    {
        if (ws.bufferedAmount <= HiveTunnelClient.BufferLimitBytes)
        {
            for (const socket of paused)
            {
                socket.resume()
            }
            paused.clear()
        }
    }

    /** Why a stream the agent ends is over: its ingress could not be reached, could not keep up, or it simply finished. */
    private static ReasonOf(connection: TunnelConnection): StreamCloseReason
    {
        if (connection.Overflowed)
        {
            return StreamCloseReason.Error
        }
        return connection.Connected ? StreamCloseReason.Done : StreamCloseReason.Refused
    }

    private static Dial(target: TunnelTarget): Socket
    {
        return connect({ host: target.Host, port: target.Port })
    }
}
