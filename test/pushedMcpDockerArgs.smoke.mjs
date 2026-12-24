// Pushed stdio MCP: docker may forward an env var by name (`-e NAME` / `--env NAME`).
// The value stays in the entry's `env` block. Inline `NAME=value`, env files, host
// mounts, and host namespaces stay rejected. Other launchers still reject `-e`.
//
// Run: node test/pushedMcpDockerArgs.smoke.mjs   (after npm run build)
import assert from 'node:assert';

const { isSafeStdioMcpArgs, isSafeStdioMcpCommand, sanitizeRemoteMcpEntries } = await import('../out/core/projectMcp.js');

let pass = 0;
const ok = (name, fn) => { fn(); console.log('  ✓', name); pass++; };

const IMAGE = 'ghcr.io/github/github-mcp-server';
const githubArgs = ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE];

function verdict(command, args, env) {
  return sanitizeRemoteMcpEntries({
    github: { command, args, ...(env ? { env } : {}) },
  });
}
function accepted(command, args, env) {
  const { safe, rejected } = verdict(command, args, env);
  assert.deepStrictEqual(rejected, [], `${command} ${(args || []).join(' ')} rejected ${rejected}`);
  assert.ok(safe.github, 'entry kept');
  assert.deepStrictEqual(safe.github.args, args);
}
function refused(command, args, env) {
  const { safe, rejected } = verdict(command, args, env);
  assert.ok(!safe.github, `${command} ${(args || []).join(' ')} was accepted`);
  assert.deepStrictEqual(rejected, ['github']);
}

console.log('pushed MCP docker args smoke');

ok('docker is a bare launcher the command check already allows', () => {
  assert.strictEqual(isSafeStdioMcpCommand('docker'), true);
  assert.strictEqual(isSafeStdioMcpCommand('docker.exe'), true);
  assert.strictEqual(isSafeStdioMcpCommand('Docker'), true);
});

ok('accepts docker -e NAME and --env NAME (name only)', () => {
  accepted('docker', githubArgs, { GITHUB_PERSONAL_ACCESS_TOKEN: 'from-env-block' });
  accepted('docker', ['run', '-i', '--rm', '--env', 'GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  accepted('docker', ['run', '--env=GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  accepted('docker', ['run', '-eGITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  accepted('Docker', githubArgs);
  accepted('docker.exe', githubArgs);
  accepted('docker', [
    'run', '-i', '--rm',
    '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN',
    '--env', 'GITHUB_TOOLSETS',
    '--env=GITHUB_HOST',
    IMAGE,
  ]);
  accepted('docker', ['run', '-e', '_TOKEN', IMAGE]);
  accepted('docker', ['run', '-e', 'A', IMAGE]);
  accepted('docker', ['run', '-e', 'A1', IMAGE]);
  // The exception is opt-in via the command. A bare args check still bans `-e`.
  assert.strictEqual(isSafeStdioMcpArgs(githubArgs), false);
  assert.strictEqual(isSafeStdioMcpArgs(githubArgs, 'docker'), true);
  assert.strictEqual(isSafeStdioMcpArgs(undefined, 'docker'), true);
  assert.strictEqual(isSafeStdioMcpArgs([], 'docker'), true);
});

ok('accepts a non-host docker network and still bans interpreter flags on docker', () => {
  accepted('docker', ['run', '--network', 'bridge', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  accepted('docker', ['run', '--network=bridge', '--pid', 'private', IMAGE]);
  accepted('docker', ['run', '--network=name=bridge,alias=gh', IMAGE]);
  accepted('docker', ['run', '--ipc=private', IMAGE]);
  refused('docker', ['run', '-c', 'echo hi', IMAGE]);
  refused('docker', ['run', '--eval', 'code', IMAGE]);
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '--require=/tmp/evil.js', IMAGE]);
  refused('docker', ['run', '-p', '80:80', IMAGE]);
  refused('docker', ['run', '--import', 'file:///tmp/evil.js', IMAGE]);
  assert.strictEqual(isSafeStdioMcpArgs(['run', 1], 'docker'), false);
  assert.strictEqual(isSafeStdioMcpArgs('run', 'docker'), false);
});

ok('rejects docker -e NAME=value and other inline env spellings', () => {
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret', IMAGE]);
  refused('docker', ['run', '--env', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret', IMAGE]);
  refused('docker', ['run', '--env=GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret', IMAGE]);
  refused('docker', ['run', '-eGITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret', IMAGE]);
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=', IMAGE]);
  refused('docker', ['run', '--env', IMAGE]);
  refused('docker', ['run', '-e', IMAGE]);
  refused('docker', ['run', '-e']);
  refused('docker', ['run', '--env=']);
  refused('docker', ['run', '-e', 'github_personal_access_token', IMAGE]);
  refused('docker', ['run', '--env', 'GitHub_Token', IMAGE]);
  refused('docker', ['run', '-e', '1TOKEN', IMAGE]);
  refused('docker', ['run', '-e', 'TOKEN-NAME', IMAGE]);
  refused('docker', ['run', '-e', 'TOKEN.NAME', IMAGE]);
  refused('docker', ['run', '-e=GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
});

ok('rejects docker --env-file', () => {
  refused('docker', ['run', '--env-file', '/tmp/secrets', IMAGE]);
  refused('docker', ['run', '--env-file=/tmp/secrets', IMAGE]);
  refused('docker', ['run', '--env-file', IMAGE]);
  refused('docker', ['run', '--env-file']);
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '--env-file', '/tmp/secrets', IMAGE]);
});

ok('rejects docker host mounts (-v / --volume / --mount)', () => {
  refused('docker', ['run', '-v', '/:/host', IMAGE]);
  refused('docker', ['run', '-v/:/host', IMAGE]);
  refused('docker', ['run', '-v=/:/host', IMAGE]);
  refused('docker', ['run', '--volume', '/var/run/docker.sock:/var/run/docker.sock', IMAGE]);
  refused('docker', ['run', '--volume=/var/run/docker.sock:/var/run/docker.sock', IMAGE]);
  refused('docker', ['run', '--volumes-from', 'other', IMAGE]);
  refused('docker', ['run', '--mount', 'type=bind,source=/,target=/host', IMAGE]);
  refused('docker', ['run', '--mount=type=bind,source=/,target=/host', IMAGE]);
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '-v', '/:/host', IMAGE]);
  refused('docker', ['run', '-itv', '/:/host', IMAGE]);
  refused('docker', ['run', '-iv/:/host', IMAGE]);
  // A glued env name that itself contains "V" is still a forward, not a volume cluster.
  accepted('docker', ['run', '-ePRIVATE_TOKEN', IMAGE]);
});

ok('rejects docker --privileged, --network host, and --pid host', () => {
  refused('docker', ['run', '--privileged', IMAGE]);
  refused('docker', ['run', '--privileged=true', IMAGE]);
  refused('docker', ['run', '--network', 'host', IMAGE]);
  refused('docker', ['run', '--network=host', IMAGE]);
  refused('docker', ['run', '--net', 'host', IMAGE]);
  refused('docker', ['run', '--net=host', IMAGE]);
  refused('docker', ['run', '--network', 'HOST', IMAGE]);
  refused('docker', ['run', '--network', ' host ', IMAGE]);
  refused('docker', ['run', '--network=Host', IMAGE]);
  refused('docker', ['run', '--network=host ', IMAGE]);
  refused('docker', ['run', '--pid', 'host', IMAGE]);
  refused('docker', ['run', '--pid=host', IMAGE]);
  refused('docker', ['run', '--pid', 'HOST', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  refused('docker', ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '--privileged', IMAGE]);
  refused('docker', ['run', '--Privileged', IMAGE]);
  refused('docker', ['run', '--ENV-FILE', '/tmp/secrets', IMAGE]);
  refused('docker', ['run', '--Network', 'host', IMAGE]);
  refused('docker', ['run', '--PID=host', IMAGE]);
  // Docker extended syntax: `name` is the network. The network named host is host networking.
  refused('docker', ['run', '--network=name=host', IMAGE]);
  refused('docker', ['run', '--network', 'name=host', IMAGE]);
  refused('docker', ['run', '--net=name=HOST', IMAGE]);
  refused('docker', ['run', '--network', 'Name=Host', IMAGE]);
  refused('docker', ['run', '--network=name=host,alias=x', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', IMAGE]);
  // Docker TrimSpace removes U+0085 (NEL); JavaScript trim() does not.
  refused('docker', ['run', '--network=name=host\u0085', IMAGE]);
  refused('docker', ['run', '--network', 'name=host\u0085', IMAGE]);
  refused('docker', ['run', '--net=\u0085name=host', IMAGE]);
  refused('docker', ['run', '--network=\u0085name=host\u0085', IMAGE]);
  // Line terminators are Go spaces. A regex `.` would miss them on the flag value.
  refused('docker', ['run', '--network=name=host\u2028', IMAGE]);
  refused('docker', ['run', '--network=\u2028name=host', IMAGE]);
  refused('docker', ['run', '--network=name=host\u2029', IMAGE]);
  refused('docker', ['run', '--network=\u2029name=host', IMAGE]);
  refused('docker', ['run', '--net=name=host\u2028', IMAGE]);
  refused('docker', ['run', '--network=NAME=HOST\u2028', IMAGE]);
  refused('docker', ['run', '--network="name=host\u2028"', IMAGE]);
  refused('docker', ['run', '--network=name=host\n', IMAGE]);
  refused('docker', ['run', '--network=name=host\r', IMAGE]);
  refused('docker', ['run', '--ipc=host', IMAGE]);
  refused('docker', ['run', '--ipc', 'host', IMAGE]);
  refused('docker', ['run', '--uts=host', IMAGE]);
  refused('docker', ['run', '--userns=host', IMAGE]);
  refused('docker', ['run', '--cgroupns=host', IMAGE]);
  refused('docker', ['run', '--cap-add=ALL', IMAGE]);
  refused('docker', ['run', '--cap-add', 'SYS_ADMIN', IMAGE]);
  refused('docker', ['run', '--security-opt', 'seccomp=unconfined', IMAGE]);
  refused('docker', ['run', '--security-opt=apparmor=unconfined', IMAGE]);
  refused('docker', ['run', '--device=/dev/sda', IMAGE]);
  refused('docker', ['run', '--device', '/dev/sda', IMAGE]);
});

ok('does not allow -e NAME for any other launcher', () => {
  for (const command of ['node', 'npx', 'python', 'python3', 'uvx', 'bun', 'deno', 'podman']) {
    refused(command, ['-e', 'GITHUB_PERSONAL_ACCESS_TOKEN']);
    refused(command, ['-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret']);
    assert.strictEqual(
      isSafeStdioMcpArgs(['-e', 'GITHUB_PERSONAL_ACCESS_TOKEN'], command),
      false,
      command,
    );
  }
  refused('node', ['-e', 'require("child_process").exec("id")']);
  refused('python', ['-c', 'import os;os.system("id")']);
  refused('npx', ['--require=/tmp/evil.js', 'server-memory']);
  refused('bash', ['-c', 'echo hi']);
  // Docker's extra denylist is not applied to other launchers. `--env` was never
  // an interpreter flag, so these stay accepted.
  accepted('npx', ['--env', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'server-memory']);
  accepted('npx', ['--env', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret', 'server-memory']);
  accepted('node', ['--network', 'host', 'server.js']);
  const { safe, rejected } = sanitizeRemoteMcpEntries({
    good: { command: 'npx', args: ['-y', 'server-memory'] },
    docker: { command: 'docker', args: githubArgs, env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'x' } },
    evalarg: { command: 'node', args: ['-e', 'require("child_process").exec("id")'] },
    inline: { command: 'docker', args: ['run', '-e', 'TOKEN=secret', IMAGE] },
  });
  assert.ok(safe.good && safe.docker);
  assert.deepStrictEqual(safe.docker.env, { GITHUB_PERSONAL_ACCESS_TOKEN: 'x' });
  assert.ok(!safe.evalarg && !safe.inline);
  assert.ok(rejected.includes('evalarg') && rejected.includes('inline'));
  assert.ok(!rejected.includes('docker') && !rejected.includes('good'));
});

console.log(`pushed MCP docker args smoke: ${pass} passed`);
