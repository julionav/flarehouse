import { smokeEnv, redact, nativeTool } from './env'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

async function runCmd(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  expectSuccess = true,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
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
    throw new Error(`Command failed (exit ${code}): ${cmd[0]}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
  }
  return { code, stdout, stderr }
}

const { origin: baseUrl, token } = smokeEnv()

const mvnBin = nativeTool('mvn', 'MAVEN_BIN')
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const groupId = `com.flarehouse.smoke.s${suffix}`
const groupPath = groupId.replaceAll('.', '/')
const version = '1.0.0'

const root = await mkdtemp(join(tmpdir(), 'flarehouse-maven-smoke-'))
try {
  const localRepo = join(root, 'm2-repo')
  const mavenHomeTmp = join(root, 'm2-home')
  const libADir = join(root, 'lib-a')
  const libBDir = join(root, 'lib-b')
  const consumerDir = join(root, 'consumer')

  await Promise.all([
    mkdir(localRepo, { recursive: true }),
    mkdir(mavenHomeTmp, { recursive: true }),
    mkdir(join(libADir, 'src/main/java/com/flarehouse/smoke/a'), { recursive: true }),
    mkdir(join(libBDir, 'src/main/java/com/flarehouse/smoke/b'), { recursive: true }),
    mkdir(join(consumerDir, 'src/main/java/com/flarehouse/smoke/app'), { recursive: true }),
  ])

  const settingsPath = join(root, 'settings.xml')
  await writeFile(
    settingsPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
  <servers>
    <server>
      <id>flarehouse</id>
      <username>flarehouse</username>
      <password>${xmlEscape(token)}</password>
    </server>
  </servers>
</settings>
`,
    { mode: 0o600 },
  )

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    TMPDIR: root,
    ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}),
    HOME: mavenHomeTmp,
  }

  const repoBlock = `  <repositories>
    <repository>
      <id>flarehouse</id>
      <url>${xmlEscape(`${baseUrl}/maven`)}</url>
      <releases>
        <enabled>true</enabled>
        <checksumPolicy>fail</checksumPolicy>
      </releases>
      <snapshots>
        <enabled>false</enabled>
      </snapshots>
    </repository>
  </repositories>`

  const distBlock = `  <distributionManagement>
    <repository>
      <id>flarehouse</id>
      <url>${xmlEscape(`${baseUrl}/maven`)}</url>
    </repository>
  </distributionManagement>`

  const commonMvnFlags = [
    '-B',
    '-s',
    settingsPath,
    `-Dmaven.repo.local=${localRepo}`,
    '-Dmaven.compiler.release=21',
  ]

  // 1. Build and deploy lib-a
  await writeFile(
    join(libADir, 'pom.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>lib-a</artifactId>
  <version>${version}</version>
  <packaging>jar</packaging>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
${distBlock}
</project>
`,
  )
  await writeFile(
    join(libADir, 'src/main/java/com/flarehouse/smoke/a/GreetingA.java'),
    `package com.flarehouse.smoke.a;
public final class GreetingA {
    public static String value() {
        return "flarehouse-maven-${suffix}";
    }
}
`,
  )

  await runCmd([mvnBin, ...commonMvnFlags, 'deploy'], libADir, env)

  // Verify immutability: re-deploying same release version must fail (409)
  const dupDeploy = await runCmd([mvnBin, ...commonMvnFlags, 'deploy'], libADir, env, false)
  if (dupDeploy.code === 0) {
    throw new Error('Expected duplicate Maven release deploy to fail with 409 Conflict')
  }

  // Purge lib-a from local repo so lib-b MUST resolve it over HTTP from Flarehouse
  await rm(join(localRepo, 'com', 'flarehouse'), { recursive: true, force: true })

  // 2. Build and deploy lib-b depending on lib-a
  await writeFile(
    join(libBDir, 'pom.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>lib-b</artifactId>
  <version>${version}</version>
  <packaging>jar</packaging>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
${repoBlock}
${distBlock}
  <dependencies>
    <dependency>
      <groupId>${groupId}</groupId>
      <artifactId>lib-a</artifactId>
      <version>${version}</version>
    </dependency>
  </dependencies>
</project>
`,
  )
  await writeFile(
    join(libBDir, 'src/main/java/com/flarehouse/smoke/b/GreetingB.java'),
    `package com.flarehouse.smoke.b;
import com.flarehouse.smoke.a.GreetingA;
public final class GreetingB {
    public static String combined() {
        return GreetingA.value() + "+libB";
    }
}
`,
  )

  await runCmd([mvnBin, ...commonMvnFlags, 'deploy'], libBDir, env)

  // 3. Purge ALL com.flarehouse artifacts from local repo so consumer resolves lib-b AND transitive lib-a from Flarehouse
  await rm(join(localRepo, 'com', 'flarehouse'), { recursive: true, force: true })

  await writeFile(
    join(consumerDir, 'pom.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>consumer</artifactId>
  <version>${version}</version>
  <packaging>jar</packaging>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
${repoBlock}
  <dependencies>
    <dependency>
      <groupId>${groupId}</groupId>
      <artifactId>lib-b</artifactId>
      <version>${version}</version>
    </dependency>
  </dependencies>
</project>
`,
  )
  await writeFile(
    join(consumerDir, 'src/main/java/com/flarehouse/smoke/app/Main.java'),
    `package com.flarehouse.smoke.app;
import com.flarehouse.smoke.b.GreetingB;
public final class Main {
    public static void main(String[] args) {
        System.out.println(GreetingB.combined());
    }
}
`,
  )

  await runCmd([mvnBin, ...commonMvnFlags, 'compile'], consumerDir, env)

  const cpEntries = [
    join(consumerDir, 'target', 'classes'),
    join(localRepo, groupPath, 'lib-a', version, `lib-a-${version}.jar`),
    join(localRepo, groupPath, 'lib-b', version, `lib-b-${version}.jar`),
  ].join(':')
  const execRes = await runCmd(['java', '-cp', cpEntries, 'com.flarehouse.smoke.app.Main'], consumerDir, env)
  const expected = `flarehouse-maven-${suffix}+libB`
  if (!execRes.stdout.includes(expected)) {
    throw new Error(
      `Unexpected Maven consumer output: expected "${expected}", got "${execRes.stdout.trim()}"`,
    )
  }

  // 4. Verify maven-metadata.xml and checksums over HTTP
  const auth = { authorization: `Bearer ${token}` }
  const metaRes = await fetch(`${baseUrl}/maven/${groupPath}/lib-b/maven-metadata.xml`, { headers: auth })
  if (!metaRes.ok) throw new Error(`Failed to fetch maven-metadata.xml: ${metaRes.status}`)
  const metaXml = await metaRes.text()
  if (!metaXml.includes(`<version>${version}</version>`)) {
    throw new Error('maven-metadata.xml missing deployed version')
  }

  for (const algo of ['md5', 'sha1', 'sha256', 'sha512']) {
    const chk = await fetch(`${baseUrl}/maven/${groupPath}/lib-b/maven-metadata.xml.${algo}`, {
      headers: auth,
    })
    if (!chk.ok) throw new Error(`Failed to fetch metadata .${algo}: ${chk.status}`)
  }

  process.stdout.write(`Maven smoke passed (${groupId}:lib-a, lib-b -> ${expected})\n`)
} finally {
  await rm(root, { recursive: true, force: true })
}
