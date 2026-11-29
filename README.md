# pragmatic-hive-agent

The hive agent (`pragmatic-agentd`, image `ghcr.io/pragmatic-tech-ai/pragmatic-hive-agent`). It runs inside a hive's
cluster, polls the platform agent channel for the hive's rollout target, patches the environment server deployments it
labels to the target images, and reports a snapshot back. It listens on no port and stores nothing.

Split out of pragmatic-server (seed commit `chore: seed from pragmatic-server@2a2e8138`); image name, environment
variables and component descriptor are unchanged. It stays dependency-light: node built-ins, `pragmatic-kube`,
`pragmatic-observability` and `pragmatic-component` (and `acme-client` and `ws` for its certificates and tunnel); no TODL, Mural or todl-runtime (`tests/package-deps.test.ts`).

## Configuration

`PRAGMATIC_AGENT_REGISTRY_URL`, `PRAGMATIC_AGENT_HIVE_ID`, `PRAGMATIC_AGENT_TOKEN` (required);
`PRAGMATIC_AGENT_POLL_INTERVAL_MS` (default 30000), `PRAGMATIC_AGENT_MAX_BACKOFF_MS` (default 300000). The Kubernetes
API is reached through the pod's service account.

At start the mounted `pragmatic-config-pragmatic-hive-agent` (the tenant admin console's applied configuration) is laid
over these variables; one the agent cannot start with exits 78 with the reason. Only the poll timing is configurable
there: the channel, the hive and the token are the platform's (`PRAGMATIC_AGENT_TOKEN_FILE` names the token's file when
it is mounted rather than injected).

## Hive subdomains (C5.2)

A hive that enrolled on our domain (`hive-subdomain` or `relayed-hive-subdomain`) answers at `<label>.hives.pragmatic-tech.ai` and
`<label>-idp.hives...`. The agent keeps the console address it enrolled with in the ConfigMap `pragmatic-hive-names` (and, for each
name, when its certificate expires: a date, never a key) and then:

- **Certificates** (`src/acme/`): `CertificateKeeper` orders a publicly trusted certificate for each name over ACME DNS-01
  (`acme-client`; the platform publishes the TXT record: `DnsChallengeRequest`/`Ready`/`Clear`, only for this hive's own names), with
  an ECDSA P-256 key generated in memory and written once into the Secret `<name>-tls` (created, or patched; never read back);
  one CA account for the process; renews 30 days before expiry with a new key; a certificate issued but not yet written is written again, never ordered again; a name with no certificate backs off from a minute to an hour; a failing renewal keeps the certificate in place, is retried hourly and the component
  `pragmatic-certificates` reports `degraded` from 14 days before expiry. `PRAGMATIC_AGENT_ACME_DIRECTORY` (default Let's Encrypt
  production; the chart sets it, staging for a first run).
- **Image proxy** (`src/registry/`): `RegistryGrantKeeper` asks the platform for a pull grant (`RegistryGrantRequest`, 24 h) at start and
  again 12 h before it expires, and writes the Secret `pragmatic-registry` (`kubernetes.io/dockerconfigjson`, user `hive-<id>`, the grant as the
  password; created or patched, never read back) into the engine's namespace and every environment's `pragmatic-env-<name>`; a new environment
  gets it at the next tick. At the first grant `EngineRepointer` moves each engine workload's `ghcr.io/pragmatic-tech-ai/<app>@sha256:<d>` images to
  `registry.pragmatic-tech.ai/...@sha256:<d>` (digest unchanged, images only, one roll per workload, the agent's own last), after the proxy served
  each image to the hive. A hive the platform will not grant (revoked) is left running as it is and asked again hourly.
- **Tunnel** (`src/tunnel/`): a relayed hive's cluster needs no public address. `HiveTunnelClient` opens
  `wss://<channel>/agent/v2/tunnel`, sends a signed `TunnelHello` with the two names, and forwards each stream the edge opens to the
  ingress controller (`PRAGMATIC_AGENT_TUNNEL_TARGET`, default `ingress-nginx-controller.ingress-nginx.svc:443`) with the client's TLS
  untouched; back-off 1 s to 60 s with jitter; 64 streams at most; the tunnel is never paused for one slow ingress connection (that stream is reset past 4 MiB unwritten) and is dropped and re-opened when the edge has been silent for 90 s (it pings every 30 s). A Hosted hive's tunnel is its host agent's, and a hive on its own
  domain or on a plain hive subdomain runs none.

## Development

Packages come from GitHub Packages (`@pragmatic-tech-ai` scope, `.npmrc` reads the token from `NODE_AUTH_TOKEN`).

    npm ci
    npm run build
    npm test
    npm run typecheck
    npx pragmatic-closure-check

The image is built from `Dockerfile` with `docker-bake.hcl` in two steps (the header of either file shows the commands).
CI and the image release (tag `v<version>`, equal to `package.json`'s version) run pragmatic-shared's reusable container
workflows. The build files are rendered by `pragmatic-container-template` (`@pragmatic-tech-ai/pragmatic-release-toolkit`):

    npx pragmatic-container-template render --app pragmatic-hive-agent --entry src/bin/pragmatic-agentd.ts --out .
