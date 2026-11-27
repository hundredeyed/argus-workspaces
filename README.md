# argus-workspaces

The `workspaces` module of [Argus](https://github.com/hundredeyed/argus), a tiny server for AI, built like vim. Version
0.1.0; it works with Argus ^0.2.0.

workspaces from [hvm](https://github.com/kenaucly/hvm), Firecracker microVMs built from a Dockerfile, on any host hvm knows. The hosts are hvm's own contexts (`hvm context ls`): every request picks one with `?context=`, else the current one, and `PUT /api/workspaces/contexts/current` switches it, for the hvm command line too. hvmd is reached as hvm reaches it, over `ssh -T HOST hvm dial-stdio`, with the ssh keys of the user the server runs as. `POST /api/workspaces/apply` takes `hvm.yaml` and `Dockerfile.hvm` as text and runs `hvm apply` on them; `/api/workspaces/ws/<name>/...` inspects, starts, stops, suspends, restores and removes a workspace, and runs commands in it (`exec`, and a WebSocket with a terminal); snapshots, secrets and the console log too. Other modules get the same as `app.modules.workspaces`.

## Install

```sh
argus install hundredeyed/argus-workspaces
argus restart
```

`argus install` takes the newest version that this Argus and the modules installed beside it work with; `@<version>`
pins one, `@^0.1` keeps to a range. `argus update` moves it on later, never to a version that breaks a module.
`argus skill workspaces` describes every endpoint; [MODULE.md](MODULE.md) describes the module in full.

## Develop

A module is developed inside the Argus core, where `argus install` puts it:

```sh
git clone git@github.com:hundredeyed/argus.git && cd argus && npm install
node cli/src/main.ts install hundredeyed/argus-workspaces
cd modules/workspaces && git switch main       # install checks out a release; work on main
```

In `modules/workspaces/`, with the core's tools: `npm run verify` (format, lint, types: the core's rules), `npm test`
(the Docker stores of the core, `docker compose up -d --wait` there, for the tests that need them), and from the
core's folder `node cli/src/main.ts check workspaces` for the module contract. The tests import the core's code and test
helpers by relative path (`../../../src/`, `../../../test/helpers.ts`).

## Release

Raise `version` in `package.json` (and `argus.updated`), commit, tag `v<version>` and push the tag:
`argus update` takes it wherever the modules that need this one allow.
