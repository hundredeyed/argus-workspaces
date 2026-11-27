// Integration tests of the workspaces module against a real hvm host: stubs, not run yet.
//
// They are outside `npm test` on purpose (the file name does not end in .test.ts, and it is not under test/): they need
// an hvm host reachable over ssh, build images and start microVMs. The suite proper runs against test/fake-hvm.ts.
//
// To make them real: give each a body, add a context for a host kept for tests (`hvm context add test ssh://...`),
// name it with ?context=test in every request so the operator's own workspaces are never touched, and run
//
//   node --test modules/workspaces/integration/hvm.integration.ts
//
// In CI, they need a Linux host with KVM and hvmd; until then these stay todo.
import { test } from 'node:test'

void test.todo('GET /contexts lists the contexts of the hvm config, the current one marked')

void test.todo('GET /version through ssh: hvmd, Firecracker and kernel versions')

void test.todo('apply from hvm.yaml and a Dockerfile: the plan, the build, the hooks, then the workspace running')

void test.todo('apply again with nothing changed plans no changes: the same two files make the same build context')

void test.todo('exec runs `uname -a` in the guest and answers its output and code 0; a failing command its own code')

void test.todo('exec with stdin pipes it to the command; with timeoutMs cuts a `sleep 600` off')

void test.todo('the exec WebSocket with pty runs bash: typing, a resize, ctrl+d, the exit code')

void test.todo('stop with grace, start streaming its hooks, suspend and resume')

void test.todo('snapshot take, clone to a second workspace, restore, snapshot rm')

void test.todo('secrets with check reports each secret; without, delivers them and runs on_secrets')

void test.todo('logs gives the console; with follow, the answer grows while the workspace boots')

void test.todo('PUT /contexts/current switches the context the hvm command line uses too')

void test.todo("a host that refuses ssh answers 503 WORKSPACES_UNAVAILABLE with ssh's own reason")

void test.todo('rm without force refuses a running workspace with 409; with force removes it')
