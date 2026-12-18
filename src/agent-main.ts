import { ComponentStartConfiguration } from '@pragmatic-tech-ai/pragmatic-configuration-runtime'
import { AgentSettings } from './agent-settings.js'
import { HiveAgentComponent } from './hive-agent-component.js'
import { AgentWiring } from './agent-wiring.js'
import { StructuredLogger } from '@pragmatic-tech-ai/pragmatic-observability'
import { ConnectedAgent } from './enrolment/connected-agent.js'
import { ConnectedSettings } from './enrolment/connected-settings.js'

/** The agent's start (the default command): the signed-channel agent, enrolled by its own key (C3.3, C5.1). */
export class AgentMain
{
    private static readonly StartFailedPrefix = 'pragmatic-agentd failed to start: '
    private static readonly UnknownError = 'unknown error'
    private static readonly EventKey = 'event'
    private static readonly StartFailedEvent = 'start-failed'
    // Phrased as a configuration refusal ("is required") so container-ci's start smoke recognises a no-configuration
    // start as a refusal (the default refusal pattern is /is required|required environment|must be set/), not a crash.
    private static readonly NotSignedChannelMessage = 'pragmatic-agentd has no signed agent channel: the pinned trust root file (' + ConnectedSettings.TrustRootFileEnv + ') is required — the legacy bearer agent channel is retired'

    private constructor()
    {
    }

    public static async Run(): Promise<void>
    {
        // First of all: the applied configuration (the mounted pragmatic-config-pragmatic-hive-agent) over the environment.
        await ComponentStartConfiguration.ApplyOrExit({ Declaration: HiveAgentComponent.Declaration, Env: process.env })
        // The legacy bearer token channel (C5.3) is retired: a still-set token refuses the start, naming it.
        AgentSettings.RefuseLegacyToken(process.env)
        AgentMain.RequireSignedChannel(process.env)
        // An engine installed by the chart (levels connected and Hosted) enrols itself by its own key and reports over the
        // signed agent channel.
        await ConnectedAgent.Run(process.env, StructuredLogger.ToStdout(), AgentWiring.Required(AgentSettings.HiveIdEnv))
    }

    /** The signed agent channel is mandatory (C5.3): without the pinned trust root the start is refused. */
    public static RequireSignedChannel(env: NodeJS.ProcessEnv): void
    {
        if (!ConnectedSettings.IsConnected(env))
        {
            throw new Error(AgentMain.NotSignedChannelMessage)
        }
    }

    public static Fail(error: unknown): void
    {
        StructuredLogger.ToStdout().Error(AgentMain.StartFailedPrefix + (error instanceof Error ? error.message : AgentMain.UnknownError), { [AgentMain.EventKey]: AgentMain.StartFailedEvent })
        process.exit(1)
    }
}
