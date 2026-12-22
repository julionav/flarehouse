import { smokeEnv, redact } from './env'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { nugetConfig } from '../../src/client-examples'

async function runDotnet(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  expectSuccess = true,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['dotnet', ...args], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text().then(redact),
    new Response(proc.stderr).text().then(redact),
    proc.exited,
  ])
  if (expectSuccess && code !== 0) {
    throw new Error(`dotnet ${args[0]} failed (exit ${code})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
  }
  return { code, stdout, stderr }
}

const { origin: baseUrl, token } = smokeEnv()

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const libAId = `FlarehouseSmoke.LibA.${suffix}`
const libBId = `FlarehouseSmoke.LibB.${suffix}`
const version = '1.0.0'

const root = await mkdtemp(join(tmpdir(), 'flarehouse-nuget-smoke-'))
try {
  const dotnetHome = join(root, 'dotnet-home')
  const nugetPackages = join(root, 'nuget-packages')
  const httpCache = join(root, 'nuget-http-cache')
  const pluginsCache = join(root, 'nuget-plugins-cache')
  const scratchDir = join(root, 'nuget-scratch')
  const libADir = join(root, 'lib-a')
  const libBDir = join(root, 'lib-b')
  const consumerDir = join(root, 'consumer')

  await Promise.all([
    mkdir(dotnetHome, { recursive: true }),
    mkdir(nugetPackages, { recursive: true }),
    mkdir(httpCache, { recursive: true }),
    mkdir(pluginsCache, { recursive: true }),
    mkdir(scratchDir, { recursive: true }),
    mkdir(libADir, { recursive: true }),
    mkdir(libBDir, { recursive: true }),
    mkdir(consumerDir, { recursive: true }),
  ])

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    TMPDIR: root,
    HOME: dotnetHome,
    FLAREHOUSE_TOKEN: token,
    DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    ...(process.env.DOTNET_ROOT ? { DOTNET_ROOT: process.env.DOTNET_ROOT } : {}),
    DOTNET_CLI_HOME: dotnetHome,
    NUGET_PACKAGES: nugetPackages,
    NUGET_HTTP_CACHE_PATH: httpCache,
    NUGET_PLUGINS_CACHE_PATH: pluginsCache,
    NUGET_SCRATCH: scratchDir,
    // Build servers outlive this test and its temporary home. A later run could reuse a broken one.
    DOTNET_CLI_USE_MSBUILD_SERVER: '0',
    MSBUILDDISABLENODEREUSE: '1',
    UseSharedCompilation: 'false',
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  }

  const nugetConfigPath = join(root, 'nuget.config')
  await writeFile(nugetConfigPath, nugetConfig(baseUrl + '/nuget/index.json'))

  // 1. Create, pack, and push LibA
  await writeFile(
    join(libADir, 'LibA.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net9.0</TargetFramework>
    <PackageId>${libAId}</PackageId>
    <Version>${version}</Version>
    <Authors>Flarehouse Smoke</Authors>
    <Description>Flarehouse NuGet smoke library A</Description>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`,
  )
  await writeFile(
    join(libADir, 'GreetingA.cs'),
    `namespace FlarehouseSmokeA;
public static class GreetingA
{
    public static string Value() => "flarehouse-nuget-${suffix}";
}
`,
  )

  await runDotnet(['pack', 'LibA.csproj', '-c', 'Release', '-o', join(root, 'out-a')], libADir, env)
  const libANupkg = join(root, 'out-a', `${libAId}.${version}.nupkg`)
  await runDotnet(['nuget', 'push', libANupkg, '--source', 'flarehouse'], root, env)

  // Verify immutability: pushing duplicate version without --skip-duplicate fails
  const dupAttempt = await runDotnet(['nuget', 'push', libANupkg, '--source', 'flarehouse'], root, env, false)
  if (dupAttempt.code === 0) {
    throw new Error('Expected duplicate NuGet push to fail with 409 Conflict')
  }

  // Verify --skip-duplicate succeeds on 409
  await runDotnet(['nuget', 'push', libANupkg, '--source', 'flarehouse', '--skip-duplicate'], root, env)

  // 2. Create LibB depending on LibA (restored from Flarehouse), pack, and push LibB
  await writeFile(
    join(libBDir, 'LibB.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net9.0</TargetFramework>
    <PackageId>${libBId}</PackageId>
    <Version>${version}</Version>
    <Authors>Flarehouse Smoke</Authors>
    <Description>Flarehouse NuGet smoke library B</Description>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="${libAId}" Version="${version}" />
  </ItemGroup>
</Project>
`,
  )
  await writeFile(
    join(libBDir, 'GreetingB.cs'),
    `using FlarehouseSmokeA;
namespace FlarehouseSmokeB;
public static class GreetingB
{
    public static string Combined() => $"{GreetingA.Value()}+libB";
}
`,
  )

  await runDotnet(['restore', 'LibB.csproj', '--configfile', nugetConfigPath, '--no-cache'], libBDir, env)
  await runDotnet(
    ['pack', 'LibB.csproj', '-c', 'Release', '--no-restore', '-o', join(root, 'out-b')],
    libBDir,
    env,
  )
  const libBNupkg = join(root, 'out-b', `${libBId}.${version}.nupkg`)
  await runDotnet(['nuget', 'push', libBNupkg, '--source', 'flarehouse'], root, env)

  // 3. Clear caches completely and resolve LibB + transitive LibA in a fresh consumer app
  await rm(nugetPackages, { recursive: true, force: true })
  await rm(httpCache, { recursive: true, force: true })
  await mkdir(nugetPackages, { recursive: true })
  await mkdir(httpCache, { recursive: true })

  await writeFile(
    join(consumerDir, 'Consumer.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net9.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="${libBId}" Version="${version}" />
  </ItemGroup>
</Project>
`,
  )
  await writeFile(
    join(consumerDir, 'Program.cs'),
    `using FlarehouseSmokeB;
Console.WriteLine(GreetingB.Combined());
`,
  )

  await runDotnet(
    ['restore', 'Consumer.csproj', '--configfile', nugetConfigPath, '--no-cache'],
    consumerDir,
    env,
  )
  const runResult = await runDotnet(['run', '--project', 'Consumer.csproj', '--no-restore'], consumerDir, env)
  const expected = `flarehouse-nuget-${suffix}+libB`
  if (!runResult.stdout.includes(expected)) {
    throw new Error(`Unexpected consumer output: expected "${expected}", got "${runResult.stdout.trim()}"`)
  }

  // 4. Verify search & registration endpoints over HTTP
  const searchRes = await fetch(`${baseUrl}/nuget/query?q=${encodeURIComponent(suffix)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!searchRes.ok) throw new Error(`NuGet search failed: ${searchRes.status}`)
  const searchJson = (await searchRes.json()) as { totalHits: number }
  if (searchJson.totalHits < 2) {
    throw new Error(`Expected at least 2 NuGet search hits, got ${searchJson.totalHits}`)
  }

  const regRes = await fetch(`${baseUrl}/nuget/v3/registration/${libBId.toLowerCase()}/index.json`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!regRes.ok) throw new Error(`NuGet registration fetch failed: ${regRes.status}`)

  process.stdout.write(`NuGet smoke passed (${libAId}, ${libBId} -> ${expected})\n`)
} finally {
  await rm(root, { recursive: true, force: true })
}
