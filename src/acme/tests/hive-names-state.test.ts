import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ConsoleAddress, ConsoleAddressOption, HiveLevel, SigningKeyPair } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { EnrolmentState } from '../../enrolment/enrolment-state.js'
import { HiveEnrolment } from '../../enrolment/hive-enrolment.js'
import { FakeHiveKube } from '../../kube/tests/fake-hive-kube.js'
import { AcmeDirectory, AcmeDirectoryError } from '../acme-directory.js'
import { HiveNamesState } from '../hive-names-state.js'

class NamesCases
{
    public static readonly Namespace = 'pragmatic-system'
    public static readonly Console = 'acme-prod.hives.pragmatic-tech.ai'
}

describe('HiveNamesState', () =>
{
    it('keeps the console address the hive enrolled with and derives both names', async () =>
    {
        const kube = new FakeHiveKube()
        const state = new HiveNamesState(kube, NamesCases.Namespace)
        assert.equal(await state.Read(), undefined)
        await state.Write(ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        const record = await state.Read()
        assert.equal(record?.Option, ConsoleAddressOption.RelayedHiveSubdomain)
        assert.deepEqual(record?.Names, [NamesCases.Console, 'acme-prod-idp.hives.pragmatic-tech.ai'])
        assert.equal(record?.IdpName, 'acme-prod-idp.hives.pragmatic-tech.ai')
    })

    it('a hive on its own domain has no names of ours', async () =>
    {
        const state = new HiveNamesState(new FakeHiveKube(), NamesCases.Namespace)
        await state.Write(ConsoleAddress.OwnDomain('console.acme.example'))
        const record = await state.Read()
        assert.equal(record?.OnOurDomain, false)
        assert.deepEqual(record?.Names, [])
    })

    it('records when each certificate expires, keeps them when the same name is written again and drops them for another name', async () =>
    {
        const state = new HiveNamesState(new FakeHiveKube(), NamesCases.Namespace)
        await state.RecordCertificate(NamesCases.Console, new Date('2027-02-01T00:00:00Z'))
        assert.equal(await state.Read(), undefined, 'nothing to attach a certificate to before the hive enrolled')
        await state.Write(ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        await state.RecordCertificate(NamesCases.Console, new Date('2027-02-01T00:00:00Z'))
        await state.Write(ConsoleAddress.RelayedHiveSubdomain('acme-prod'))
        assert.deepEqual((await state.Read())?.Certificates, { [NamesCases.Console]: '2027-02-01T00:00:00.000Z' })
        await state.Write(ConsoleAddress.RelayedHiveSubdomain('acme-new'))
        assert.deepEqual((await state.Read())?.Certificates, {})
    })

    it('an enrolment stores the names before the enrolment itself', async () =>
    {
        const kube = new FakeHiveKube()
        const clock = new FakeClock()
        const platform = new FakePlatform(clock)
        const key = SigningKeyPair.Generate()
        const names = new HiveNamesState(kube, NamesCases.Namespace)
        const enrolment = new HiveEnrolment({
            Key: key, Channel: new FakeAgentChannel(platform), State: new EnrolmentState(kube, NamesCases.Namespace, platform.TrustRoot), PinnedTrustRoot: platform.TrustRoot, Tenant: 'acme',
            EngineVersion: '0.1.0', Clock: clock, Names: names,
        })
        await enrolment.Enrol({ Code: platform.IssueHiveCode('acme', HiveLevel.Enrolled), Level: HiveLevel.Enrolled, ConsoleAddress: ConsoleAddress.RelayedHiveSubdomain('acme-prod') })
        assert.equal((await names.Read())?.ConsoleName, NamesCases.Console)
        assert.ok(kube.ConfigMaps.has(NamesCases.Namespace + '/pragmatic-hive-enrolment'))
    })
})

describe('AcmeDirectory', () =>
{
    it('is Let\'s Encrypt production unless set, and takes an https directory (or a loopback http one)', () =>
    {
        assert.equal(AcmeDirectory.Of({}), 'https://acme-v02.api.letsencrypt.org/directory')
        assert.equal(AcmeDirectory.Of({ PRAGMATIC_AGENT_ACME_DIRECTORY: 'https://acme-staging-v02.api.letsencrypt.org/directory' }), 'https://acme-staging-v02.api.letsencrypt.org/directory')
        assert.equal(AcmeDirectory.Of({ PRAGMATIC_AGENT_ACME_DIRECTORY: 'http://127.0.0.1:14000/dir' }), 'http://127.0.0.1:14000/dir')
        for (const bad of ['http://acme.example/dir', 'not a url', 'ftp://acme.example'])
        {
            assert.throws(() => AcmeDirectory.Of({ PRAGMATIC_AGENT_ACME_DIRECTORY: bad }), AcmeDirectoryError)
        }
    })
})
