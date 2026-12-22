# Flarehouse

Single-owner, self-hosted artifact registry. Keep this checkout standalone and safe to publish. No private source, package feeds, credentials, external fonts, or runtime services beyond the configured private storage. Do not provision or publish on behalf of a contributor. Source is licensed under the MIT license.

Use Bun >=1.4.4, TypeScript strict ESM, Effect 4.2.1, effect/ui and its accessible kit for the console. Keep adapters on Web Platform APIs for Workers and Bun. The core enforces grants on every operation, including cached reads. Preserve immutable artifacts, conditional publication, strict URL handling and safe errors. Prefer files under 400 lines. No console in application code, no secrets in logs. Use Vitest, not bun test. Scripts in package.json. Use isolated temporary credentials and localhost in tests. No global tool config changes or outbound publishing. When coordinating, change only the files you own.

# Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md` completely, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the guide doesn't cover, search through the source code in `node_modules/effect/src`.
