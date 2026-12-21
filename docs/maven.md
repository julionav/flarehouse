# Maven Release Repository Protocol

Flarehouse implements a private, immutable Maven 2/3 release repository mounted at `/maven`.

## Endpoints

| Endpoint                                                                      | Method        | Purpose                                                                 | Permission                            |
| ----------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------- | ------------------------------------- |
| `/maven/<groupPath>/<artifactId>/<version>/<file>`                            | `GET`, `HEAD` | Download immutable artifact (`.jar`, `.pom`, classifiers, `.asc`, etc.) | `read` on `<groupId>/<artifactId>`    |
| `/maven/<groupPath>/<artifactId>/<version>/<file>.{md5,sha1,sha256,sha512}`   | `GET`, `HEAD` | Download server-computed checksum                                       | `read` on `<groupId>/<artifactId>`    |
| `/maven/<groupPath>/<artifactId>/<version>/<file>`                            | `PUT`         | Publish an immutable artifact file                                      | `publish` on `<groupId>/<artifactId>` |
| `/maven/<groupPath>/<artifactId>/<version>/<file>.{md5,sha1,sha256,sha512}`   | `PUT`         | Verify uploaded checksum against stored artifact                        | `publish` on `<groupId>/<artifactId>` |
| `/maven/<groupPath>/<artifactId>/maven-metadata.xml`                          | `GET`, `HEAD` | Dynamically generated canonical artifact metadata                       | `read` on `<groupId>/<artifactId>`    |
| `/maven/<groupPath>/<artifactId>/maven-metadata.xml.{md5,sha1,sha256,sha512}` | `GET`, `HEAD` | Checksum of generated `maven-metadata.xml`                              | `read` on `<groupId>/<artifactId>`    |
| `/maven/<groupPath>/<artifactId>/maven-metadata.xml` (and checksums)          | `PUT`         | Validate client metadata upload during `mvn deploy`                     | `publish` on `<groupId>/<artifactId>` |

## Canonical Naming and Grants

Maven coordinates `(groupId, artifactId)` map to the canonical Flarehouse package name `<groupId>/<artifactId>` (for example, `com.example.core/my-lib`).

This supports group-scoped grants using Flarehouse's prefix pattern syntax:

- Group-scoped publish: `{ "format": "maven", "pattern": "com.example.core/*", "actions": ["read", "publish"] }`
- Exact artifact read: `{ "format": "maven", "pattern": "com.example.core/my-lib", "actions": ["read"] }`

## Authentication

Flarehouse accepts opaque API tokens via:

- HTTP Basic authentication with any username and `<token>` as password (used by Maven `settings.xml` `<server>`)
- `Authorization: Bearer <token>`

## Client Configuration (`mvn`)

Use an isolated `settings.xml` passed via `mvn -s settings.xml` rather than modifying `~/.m2/settings.xml`:

```xml
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
  <servers>
    <server>
      <id>flarehouse</id>
      <username>flarehouse</username>
      <password>${env.FLAREHOUSE_TOKEN}</password>
    </server>
  </servers>
</settings>
```

Configure `<repositories>` and `<distributionManagement>` in `pom.xml`:

```xml
<repositories>
  <repository>
    <id>flarehouse</id>
    <url>https://registry.example/maven</url>
    <releases>
      <enabled>true</enabled>
      <checksumPolicy>fail</checksumPolicy>
    </releases>
    <snapshots>
      <enabled>false</enabled>
    </snapshots>
  </repository>
</repositories>

<distributionManagement>
  <repository>
    <id>flarehouse</id>
    <url>https://registry.example/maven</url>
  </repository>
</distributionManagement>
```

Deploy and resolve:

```sh
mvn -s settings.xml deploy
mvn -s settings.xml -Dmaven.repo.local=.m2-local compile
```

## Security and Limits

- Release-only immutability: `-SNAPSHOT` versions are rejected with `400 Bad Request`. Re-uploading an existing artifact file returns `409 Conflict`.
- Authoritative checksums and metadata: `.md5`, `.sha1`, `.sha256`, and `.sha512` files are always computed server-side on artifact upload, and `maven-metadata.xml` is generated dynamically from committed releases. Client checksum uploads are verified against the server-computed digest.
- The [upload budget](self-host.md#upload-limits) defaults to 100 MB per request and publication, including generated sidecars. The POM or Gradle module metadata limit is 512 KiB.
- Archive bomb protection: `.jar`, `.war`, `.ear`, `.zip`, and `.aar` uploads are inspected at the ZIP central directory level to reject excessive entry counts, uncompressed sizes, extreme compression ratios, encrypted/ZIP64 payloads, and path traversal entries.
- XML safety: POM and `maven-metadata.xml` parsing forbids `<!DOCTYPE`, `<!ENTITY`, and unknown named entities, and validates that concrete POM coordinates match the upload path.

## Smoke Test

Run the isolated Apache Maven roundtrip test (compiles and deploys two dependent release libraries with `mvn deploy`, purges them from the local repository, resolves them transitively from Flarehouse with `checksumPolicy=fail`, and executes the consumer bytecode):

```sh
bun run smoke maven
```
