import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
    AgentChannelUnavailableError, AgentInternalLink, ConsoleAdvert, ConsoleAdvertAccepted, ConsoleDomainVerified, ConsoleDomainVerify, MessageKind, ProtocolDecodeError,
    type DomainVerificationAnswerJson, type EnvelopeVerifier, type IAgentChannel,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { HiveSigning } from '../identity/hive-signing.js'
import type { IInternalApiLog } from './agent-internal-api.js'
import type { ConsoleCallerCheck } from './console-caller-check.js'

/**
 * The hosted hive's console-advert relay: the in-hive console keeps posting its advert and domain checks to the agent's
 * internal port (`POST /agent/hives/<id>/console`, `.../console/verify-domain`); the agent authorises the caller as the
 * console's service account, signs each as the hive, exchanges it over the signed channel, verifies the platform's signed
 * reply and answers in the console's own (camelCase) wire shape. The `<id>` segment is ignored: identity is the signature.
 */
export class ConsoleAdvertRelay
{
    private static readonly Post = 'POST'
    private static readonly StatusOk = 200
    private static readonly StatusBadRequest = 400
    private static readonly StatusForbidden = 403
    private static readonly StatusNotFound = 404
    private static readonly StatusMethodNotAllowed = 405
    private static readonly StatusTooLarge = 413
    private static readonly StatusBadGateway = 502
    private static readonly ContentType = 'Content-Type'
    private static readonly JsonType = 'application/json'
    private static readonly CacheControl = 'Cache-Control'
    private static readonly NoStore = 'no-store'
    private static readonly QuerySeparator = '?'
    private static readonly Utf8 = 'utf8'
    private static readonly AnyAddress = '0.0.0.0'
    private static readonly ErrorEvent = 'error'
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly PathPattern = /^\/agent\/hives\/[^/]+\/console(\/verify-domain)?$/
    private static readonly NotFoundBody = { error: 'not-found' }
    private static readonly MethodBody = { error: 'method-not-allowed' }
    private static readonly TooLargeBody = { error: 'too-large' }
    private static readonly ForbiddenBody = { error: 'not-console' }
    private static readonly MalformedBody = { error: 'malformed' }
    private static readonly UnavailableBody = { error: 'unavailable' }
    private static readonly CallerRefusedEvent = 'console-advert-caller-refused'
    private static readonly FailedEvent = 'console-advert-relay-failed'
    private static readonly NoAnswerEvent = 'console-advert-no-answer'
    private static readonly RefusedEvent = 'console-advert-relay-refused'

    /** The console's request keys. */
    private static readonly ConsoleUrlKey = 'consoleUrl'
    private static readonly FingerprintsKey = 'fingerprints'
    private static readonly EmailDomainsKey = 'emailDomains'
    private static readonly DomainKey = 'domain'
    /** The console's answer keys (it reads camelCase and drops anything else). */
    private static readonly RefusedKey = 'refusedEmailDomains'
    private static readonly OwnerResetAtKey = 'ownerResetAt'
    private static readonly VerificationsKey = 'domainVerifications'
    private static readonly VerificationKey = 'verification'
    private static readonly TokenKey = 'token'
    private static readonly VerifiedKey = 'verified'
    private static readonly StateKey = 'state'
    private static readonly LastCheckedAtKey = 'lastCheckedAt'

    private server: Server | undefined

    public constructor(
        private readonly signing: HiveSigning,
        private readonly channel: IAgentChannel,
        private readonly verifier: () => EnvelopeVerifier,
        private readonly callers: ConsoleCallerCheck,
        private readonly log: IInternalApiLog)
    {
    }

    public Listen(port: number = AgentInternalLink.Port, bind: string = ConsoleAdvertRelay.AnyAddress): Promise<void>
    {
        const server = createServer((req, res) =>
        {
            void this.Serve(req, res)
        })
        return new Promise((resolve, reject) =>
        {
            server.once(ConsoleAdvertRelay.ErrorEvent, reject)
            server.listen(port, bind, () =>
            {
                server.off(ConsoleAdvertRelay.ErrorEvent, reject)
                this.server = server
                resolve()
            })
        })
    }

    public Address(): { address: string, port: number }
    {
        const address = this.server?.address() as AddressInfo
        return { address: address.address, port: address.port }
    }

    public async Close(): Promise<void>
    {
        const server = this.server
        this.server = undefined
        if (server !== undefined)
        {
            server.closeAllConnections()
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    }

    private async Serve(req: IncomingMessage, res: ServerResponse): Promise<void>
    {
        const R = ConsoleAdvertRelay
        try
        {
            // The caller is authorised before anything else is looked at.
            if (!await this.callers.IsConsole(req.headers.authorization))
            {
                req.resume()
                this.log.Event(R.CallerRefusedEvent)
                R.Write(res, R.StatusForbidden, R.ForbiddenBody)
                return
            }
            const path = (req.url ?? '').split(R.QuerySeparator)[0] ?? ''
            const match = R.PathPattern.exec(path)
            if (match === null)
            {
                req.resume()
                R.Write(res, R.StatusNotFound, R.NotFoundBody)
                return
            }
            if (req.method !== R.Post)
            {
                req.resume()
                R.Write(res, R.StatusMethodNotAllowed, R.MethodBody)
                return
            }
            const text = await R.ReadBody(req)
            if (text === undefined)
            {
                R.Write(res, R.StatusTooLarge, R.TooLargeBody)
                return
            }
            let input: Record<string, unknown>
            try
            {
                input = JSON.parse(text) as Record<string, unknown>
            }
            catch (error)
            {
                if (error instanceof SyntaxError)
                {
                    R.Write(res, R.StatusBadRequest, R.MalformedBody)
                    return
                }
                throw error
            }
            const answer = match[1] === undefined ? await this.RelayAdvert(input) : await this.RelayVerify(input)
            if (answer === undefined)
            {
                this.log.Event(R.NoAnswerEvent)
                R.Write(res, R.StatusBadGateway, R.UnavailableBody)
                return
            }
            R.Write(res, R.StatusOk, answer)
        }
        catch (error)
        {
            if (error instanceof ProtocolDecodeError && !res.headersSent)
            {
                R.Write(res, R.StatusBadRequest, R.MalformedBody)
                return
            }
            // A platform refusal carries the status it answered: surfaced to the console verbatim (401/409 count as
            // refused there, so a deregistered token or a disabled console is no longer mistaken for a transient 502).
            if (error instanceof AgentChannelUnavailableError && error.Status !== null && !res.headersSent)
            {
                this.log.Event(R.RefusedEvent, error.Code ?? undefined)
                R.Write(res, error.Status, R.UnavailableBody)
                return
            }
            this.log.Event(R.FailedEvent, error instanceof Error ? error.name : undefined)
            if (!res.headersSent)
            {
                R.Write(res, R.StatusBadGateway, R.UnavailableBody)
            }
        }
    }

    /** The console's answer to an advert, or undefined when the platform gave none. */
    private async RelayAdvert(input: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
    {
        const R = ConsoleAdvertRelay
        const advert = ConsoleAdvert.Parse({ ConsoleUrl: input[R.ConsoleUrlKey], Fingerprints: input[R.FingerprintsKey], EmailDomains: input[R.EmailDomainsKey] })
        const reply = await this.channel.Exchange(this.signing.Sign(MessageKind.ConsoleAdvert, advert))
        if (reply === null)
        {
            return undefined
        }
        const accepted = (await this.verifier().Verify(reply, MessageKind.ConsoleAdvertAccepted, ConsoleAdvertAccepted)).Body
        const out: Record<string, unknown> = { [R.RefusedKey]: [...accepted.RefusedEmailDomains] }
        if (accepted.OwnerResetAt !== undefined)
        {
            out[R.OwnerResetAtKey] = accepted.OwnerResetAt
        }
        if (accepted.DomainVerifications !== undefined)
        {
            out[R.VerificationsKey] = accepted.DomainVerifications.map(v => R.Camel(v.ToJson()))
        }
        return out
    }

    /** The console's answer to a domain check, or undefined when the platform gave none. */
    private async RelayVerify(input: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
    {
        const R = ConsoleAdvertRelay
        const verify = ConsoleDomainVerify.Parse({ Domain: input[R.DomainKey] })
        const reply = await this.channel.Exchange(this.signing.Sign(MessageKind.ConsoleDomainVerify, verify))
        if (reply === null)
        {
            return undefined
        }
        const verified = (await this.verifier().Verify(reply, MessageKind.ConsoleDomainVerified, ConsoleDomainVerified)).Body
        return { [R.VerificationKey]: R.Camel(verified.Verification.ToJson()) }
    }

    /** One verification in the console's camelCase shape; an unchecked time is left out. */
    private static Camel(answer: DomainVerificationAnswerJson): Record<string, unknown>
    {
        const R = ConsoleAdvertRelay
        const out: Record<string, unknown> = {
            [R.DomainKey]: answer.Domain, [R.TokenKey]: answer.Token, [R.VerifiedKey]: answer.Verified, [R.StateKey]: answer.State,
        }
        if (answer.LastCheckedAt !== null)
        {
            out[R.LastCheckedAtKey] = answer.LastCheckedAt
        }
        return out
    }

    private static Write(res: ServerResponse, status: number, body: unknown): void
    {
        const R = ConsoleAdvertRelay
        res.writeHead(status, { [R.ContentType]: R.JsonType, [R.CacheControl]: R.NoStore })
        res.end(JSON.stringify(body))
    }

    /** The body under the API's limit, or undefined when it is over (the rest is drained). */
    private static ReadBody(req: IncomingMessage): Promise<string | undefined>
    {
        return new Promise((resolve, reject) =>
        {
            const chunks: Buffer[] = []
            let size = 0
            let tooLarge = false
            req.on(ConsoleAdvertRelay.DataEvent, (chunk: Buffer) =>
            {
                size += chunk.length
                if (size > AgentInternalLink.BodyLimit)
                {
                    tooLarge = true
                    chunks.length = 0
                    return
                }
                if (!tooLarge)
                {
                    chunks.push(chunk)
                }
            })
            req.on(ConsoleAdvertRelay.EndEvent, () => resolve(tooLarge ? undefined : Buffer.concat(chunks).toString(ConsoleAdvertRelay.Utf8)))
            req.on(ConsoleAdvertRelay.ErrorEvent, reject)
        })
    }
}
