#!/usr/bin/env bash
# 一次性 GitHub Ubuntu runner。独立测试密钥和行情替身只写入本次测试包。
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true ]]
[[ ! -e /opt/xyz-io-lab && ! -e /etc/trading-platform-dex && ! -e /etc/systemd/system/xyz-io-lab.service ]]
[[ ! -e /run/trading-platform-dex && ! -e /var/lib/trading-platform-dex ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sudo install -d -m 755 /opt/xyz-io-lab /etc/trading-platform-dex
sudo install -m 755 "$(command -v node)" /opt/xyz-io-lab/node
sudo setfacl -m d:u::rwx,d:g::r-x,d:o::--- /opt/xyz-io-lab
node --input-type=module - "$work" <<'JS'
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { installer } from './tools/varlighter/lab-publish.ts';
import { BRANCH, files, sha, publicKey as original } from './tools/varlighter/lab-update.ts';
const work = process.argv[2];
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const der = key => key.export({ type: 'spki', format: 'der' }).toString('base64');
const read = file => readFileSync(file, 'utf8');
const source = name => read('tools/varlighter/' + name);
const sources = Object.fromEntries(files.map(name => [name, source(name)]));
sources['reference-stream.ts'] = `
export function startStream(ref, emit) {
  if (process.env.XYZ_ACCOUNT || process.env.IO_ACCOUNT || ref !== '0x' + '1'.repeat(40)) throw Error('采集身份错配');
  emit({kind:'connect'});
  return () => emit({kind:'disconnect'});
}`;
sources['reference-history.ts'] += `
globalThis.fetch = async (_url, options) => {
  const {type, dex, user} = JSON.parse(options.body);
  if (type !== 'clearinghouseState') return Response.json([]);
  if (user !== '0x' + (dex === 'io' ? '2' : '3').repeat(40)) throw Error('账户错配');
  return Response.json({time: Date.now(), assetPositions: []});
};`;
const body = JSON.stringify({ channel: BRANCH, commit: 'a'.repeat(40), version: 1,
  hashes: Object.fromEntries(files.map(name => [name, sha(sources[name])])) });
const payload = { ...sources, 'channel.json': JSON.stringify({body, signature:sign(null, Buffer.from(body), privateKey).toString('base64')}) };
const code = source('lab-update.ts').replace(der(original), der(publicKey))
  .replace('if (import.meta.main &&', () => 'globalThis.fetch = async url => new Response(' + JSON.stringify(payload) + '[url.split("/").at(-1)]);\nif (import.meta.main &&');
writeFileSync(work + '/install.sh', installer(read('deploy/install-xyz-lab.sh'), code));
const config = { version: 1, entropy: {address: '0x'+'2'.repeat(40)}, lighter: {accountIndex: 123456} };
writeFileSync(work + '/keys.env', 'TP_DEX_KEYS=' + Buffer.from(JSON.stringify(config)).toString('base64url') + '\n');
JS
ref=0x1111111111111111111111111111111111111111
# 在一次性 runner 本机模拟专网网卡和指定设备，不访问真实账户或外部网络。
sudo ip link add tailscale0 type dummy
sudo ip addr add 100.101.10.200/32 dev tailscale0
sudo ip link set tailscale0 up
sudo ip addr add 100.101.10.201/32 dev lo
sudo bash "$work/install.sh" "$ref" --import --peer 100.101.10.201 || { sudo journalctl -u xyz-io-lab.service --no-pager; exit 1; }
systemctl is-active --quiet xyz-io-lab.timer
systemctl show xyz-io-lab.service --property=DynamicUser | grep -qx DynamicUser=yes
# 首装缺账户仍能与平台分离运行，再从平台补录地址。所有文件与 IPC 应答只用替身。
accounts=/opt/xyz-io-lab/accounts.env
for config in "$accounts" /opt/xyz-io-lab/capture.env; do
  [[ $(sudo stat -c '%u:%h:%a' "$config") == 0:1:600 ]]
done
[[ $(sudo cat "$accounts") == "XYZ_REFERENCE=$ref" ]]
sudo grep -q '"status":"upgraded"' /var/lib/xyz-io-lab/latest.json
sudo grep -q '"accounts":null' /var/lib/xyz-io-lab/latest.json
capture_pid() { systemctl show xyz-io-lab-capture.service --property=MainPID --value; }
pid=$(capture_pid)
[[ $pid != 0 ]]
sudo install -m 600 "$work/keys.env" /etc/trading-platform-dex/keys.env
sudo install -d -m 700 /var/lib/trading-platform-dex /run/trading-platform-dex
sudo /opt/xyz-io-lab/node --input-type=module - "$work" "$ref" <<'XYZ_TEST'
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync, statSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { promisify } from 'node:util';
const [work, ref] = process.argv.slice(2);
const file = '/opt/xyz-io-lab/accounts.env', initial = 'XYZ_REFERENCE=' + ref + '\n';
const io = '0x'+'2'.repeat(40), xyz = '0x'+'3'.repeat(40);
const read = () => readFileSync(file, 'utf8');
const run = async (...args) => {
  const {stdout, stderr} = await promisify(execFile)('/bin/bash', [work+'/install.sh', ref, '--import', ...args], { timeout: 12000 });
  assert.ok(![io, xyz, 'internal-detail'].some(v => (stdout+stderr).includes(v)));
};
const marker = '/var/lib/trading-platform-dex/live-keys.json';
writeFileSync(marker, '{}', { flag: 'wx' });
await run();
assert.equal(read(), initial);
unlinkSync(marker);
const keys = '/etc/trading-platform-dex/keys.env', saved = readFileSync(keys);
for (const bad of [{xyzWrong:{address:xyz}}, {rh:{accountIndex:-1}}, {xyz:{address:xyz, unrecognized:true}}]) {
  const raw = JSON.stringify({version:1, entropy:{address:io}, ...bad});
  writeFileSync(keys, 'TP_DEX_KEYS='+Buffer.from(raw).toString('base64url')+'\n');
  await run();
  assert.equal(read(), initial);
}
writeFileSync(keys, saved);
const importer = readFileSync(work+'/install.sh', 'utf8').split("<<'XYZ_LAB_IMPORT'\n")[1].split('\nXYZ_LAB_IMPORT\n')[0];
const full = openSync('/dev/full', 'w');
try {
  const failure = spawnSync(process.execPath, ['--input-type=module', '-'], {
    stdio:['pipe', full, 'pipe'], input:importer, encoding:'utf8', timeout:5000
  });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /无法写入临时地址副本/);
} finally { closeSync(full); }
await run();
assert.equal(read(), initial+'XYZ_ACCOUNT='+io+'\nIO_ACCOUNT='+io+'\n');
writeFileSync(file, initial);

let calls = 0, reply;
const server = createServer((req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.url, '/dex/v1/accounts');
  calls++;
  res.end(JSON.stringify(reply));
});
server.listen('/run/trading-platform-dex/dex.sock');
await once(server, 'listening');
try {
  const accounts = { entropy:{address:io}, xyz:{address:xyz} };
  const invalid = [{accounts, problem:'internal-detail'}, {accounts:{}, problem:null},
    {accounts:{...accounts, xyz:null}, problem:null}, {accounts, problem:null, excess:'x'.repeat(16384)},
    {accounts:{entropy:accounts.entropy, xyzWrong:accounts.xyz}, problem:null}];
  for (reply of invalid) {
    await run();
    assert.equal(read(), initial);
  }
  reply = {accounts, problem:null};
  const capture = '/opt/xyz-io-lab/capture.env', base = readFileSync(capture, 'utf8');
  for (const line of ['XYZ_REFERENCE='+xyz, 'XYZ_PEER=100.101.10.202']) {
    writeFileSync(capture, base + line + '\n');
    await assert.rejects(run('--peer', '100.101.10.201'), /已有其他参考地址|已配置其他取回范围/);
    assert.equal(readFileSync(capture, 'utf8'), base + line + '\n');
  }
  writeFileSync(capture, base);
  await assert.rejects(run('--peer', '100.101.10.202'), /已配置其他取回范围/);
  assert.equal(read(), initial);
  assert.equal(calls, invalid.length);
  await run('--peer', '100.101.10.201');
  assert.equal(read(), initial+'XYZ_ACCOUNT='+xyz+'\nIO_ACCOUNT='+io+'\n');
  const info = statSync(file);
  assert.equal(info.uid, 0);
  assert.equal(info.mode & 0o777, 0o600);
  reply = {accounts:{entropy:{address:io}}, problem:null};
  await run();
  assert.equal(calls, invalid.length+1);
  assert.equal(statSync(file).ino, info.ino);
} finally { server.close(); }
XYZ_TEST
[[ $(capture_pid) == "$pid" ]]
sudo mv /etc/trading-platform-dex/keys.env /etc/trading-platform-dex/test-offline
sudo bash "$work/install.sh" "$ref" --import | grep -q '跳过重新安装'
sudo systemctl start xyz-io-lab.service
sudo grep -Eq '"accounts":\{"xyzAt":[0-9]+,"ioAt":[0-9]+' /var/lib/xyz-io-lab/latest.json
sudo grep -q '"status":"current"' /var/lib/xyz-io-lab/latest.json
systemctl is-active --quiet xyz-io-lab-capture.service
probe=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' http://100.101.10.200:18743/v1/index)
"${probe[@]}" --interface 100.101.10.201 --retry 5 --retry-connrefused --retry-delay 1 -f | grep -q '"version":1'
[[ $("${probe[@]}" -o /dev/null -w '%{http_code}') == 403 ]]
# 平台独立账户只需访问回环摘要，只有专网指定设备能提交数字和枚举。
local_view=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' http://127.0.0.1:18744/v1/progress)
"${local_view[@]}" -f | grep -q '"iteration":null'
generation=$(curl --noproxy '*' -fsS --max-time 3 -D - -o /dev/null -H 'X-XYZ-Lab: 1' --interface 100.101.10.201 \
  http://100.101.10.200:18743/v1/progress | awk 'tolower($1) == "x-xyz-generation:" {sub(/\r$/, "", $2);print $2}')
[[ $generation =~ ^[0-9]+$ ]]
post=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' -H 'Content-Type: application/json'
  --data-binary '{"generation":'"$generation"',"task":1,"revision":0,"published":1,"stage":"sync","round":null}' http://100.101.10.200:18743/v1/result)
[[ $("${post[@]}" -o /dev/null -w '%{http_code}') == 403 ]]
"${post[@]}" --interface 100.101.10.201 -f
"${local_view[@]}" -f | grep -q '"stage":"sync"'
[[ $("${local_view[@]}" -X POST -o /dev/null -w '%{http_code}') == 403 ]]
sudo systemctl restart xyz-io-lab-capture.service
"${local_view[@]}" --retry 5 --retry-connrefused --retry-delay 1 -f | grep -q '"revision":1'
sudo systemctl stop xyz-io-lab-capture.service
sudo find /var/lib/xyz-io-lab/segments -name '*.jsonl.gz' -exec gzip -cd {} \; | grep '"kind":"connect"'
sudo systemctl disable xyz-io-lab-capture.service
sudo systemctl disable --now xyz-io-lab.timer
