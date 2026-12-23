# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This is the `workspaces` module of Argus, in a repository of its own. It is developed inside the Argus core
(`hundredeyed/argus`), as `modules/workspaces/` there, and follows the core's CLAUDE.md: its language rules, code
style, Fastify conventions and the module contract (`docs/module-contract.md` there). The core's tools check it:
`npm run verify` and `npm test` here (see README.md). `MODULE.md` is written with the core's `argus-module-docs`
skill. A release is a tag `v<version>` matching `package.json`.

## Notes

- `workspaces` drives hvm (`~/Work/hvm/hvm`, the user's own project). hvmd's API is reached per request (`hvmd.ts`): the local socket for context `default`, else `ssh -T [-p] [-l] -- HOST hvm dial-stdio --socket 'SOCKET'`, its stdio wrapped as the HTTP connection; the stream ends when ssh exits, so a refused ssh reports ssh's own words. `exec.ts` speaks hvm-exec/2 (`[type u8][length u32 BE][payload]`, stdin by credit). What only hvm's command line does runs it (`cli.ts`): `apply` and `secrets` (`apply.ts`) on files sent as text and written to a private temp folder (the build context is those files, so `build.context`/`build.dockerfile` are refused), and `hvm context use/add/rm`. The contexts file is hvm's own (`contexts.ts`), read on every request. Its tests use `test/fake-hvm.ts`: a fake hvmd, a fake ssh and a fake hvm, written as `.cjs` (an extensionless script inside the repository would load as an ES module).
- `inventory.ts` keeps one list of workspaces per host for `GET /ws` and the disks report (clients poll both about once a minute; each list asked of a remote host is an ssh). It and `disks.ts` refresh once, `AHEAD_MS` (40 s) after an ask, so the next poll waits for nothing. Do not turn that into "answer the old one, refresh behind": samples would then be a minute old when answered and pass the clients' 120 s limit just before each poll. Whatever changes a workspace goes through `change` (or `lists.changing()` for a stream), which drops the lists. The module's own API (`list`) always asks the host.
- Its own package `yaml` is in its own `node_modules` (`argus install` runs npm there); the core does not have it for it.
- The integration tests in `integration/` are stubs (`test.todo`), outside `npm test` (their names do not end in `.test.ts`), to be filled and run by hand against an hvm host kept for tests and named with `?context=` in every request (`node --test integration/hvm.integration.ts`).
