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
    private static readonly NotSignedChannelMessage = 'pragmatic-agentd has no signed agent channel configured (the pinned trust root file is unset): the legacy bearer agent channel is retired'

    private constructor()
    {
    }

    public static async Run(): Promise<void>
    {
        // First of all: the applied configuration (the mounted pragmatic-config-pragmatic-hive-agent) over the environment.
        await ComponentStartConfiguration.ApplyOrExit({ Declaration: HiveAgentComponent.Declaration, Env: process.env })
        // The legacy bearer token channel (C5.3) is retired: a still-set token refuses the start, naming it.
        AgentSettings.RefuseLegacyToken(process.env)
        if (!ConnectedSettings.IsConnected(process.env))
        {
            throw new Error(AgentMain.NotSignedChannelMessage)
        }
        // An engine installed by the chart (levels connected and Hosted) enrols itself by its own key and reports over the
        // signed agent channel.
        await ConnectedAgent.Run(process.env, StructuredLogger.ToStdout(), AgentWiring.Required(AgentSettings.HiveIdEnv))
    }

    public static Fail(error: unknown): void
    {
        StructuredLogger.ToStdout().Error(AgentMain.StartFailedPrefix + (error instanceof Error ? error.message : AgentMain.UnknownError), { [AgentMain.EventKey]: AgentMain.StartFailedEvent })
        process.exit(1)
    }
}
