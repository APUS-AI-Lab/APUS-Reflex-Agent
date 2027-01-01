#!/usr/bin/env bash
set -euo pipefail

# 需能读取 origin/main，并能在 gpu004 无交互 sudo。忙碌时不重启；等任务结束后重跑。
# 只更新代码，不改变记忆配置或迁移数据。登录和健康检查不能代替真实请求。
if [[ ${1-} == --help || $# == 0 ]]; then
  printf '用法：%s --apply [--verify-model]\n' "$0"
  printf '更新 gpu004 上的 19503 和 19500。加 --verify-model 时，每臂新建一个会话并发送一条真实模型请求，可能计费；同版也会验证。\n'
  exit 0
fi
[[ ${1-} == --apply && $# -le 2 ]] || exit 2
verify_model=0
if [[ $# == 2 ]]; then
  [[ $2 == --verify-model ]] || exit 2
  verify_model=1
fi
cd -- "$(dirname -- "$0")"
ssh_gpu=(ssh -o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=10 -o ServerAliveInterval=20 gpu004)
export GIT_TERMINAL_PROMPT=0
# 已加载的仓库令牌只交给 GitHub 上的本仓库；不写入配置。
credential='!f() {
  [ "$1" = get ] && [ -n "${GITHUB_TOKEN_AUTOEVAL_SERVER:-}" ] || return 0
  input=$(cat)
  printf "%s\n" "$input" | grep -Fxq protocol=https &&
  printf "%s\n" "$input" | grep -Fxq host=github.com &&
  printf "%s\n" "$input" | grep -Fxq path=Hades-Z/APUS-Reflex-Agent.git &&
  printf "username=x-access-token\npassword=%s\n" "$GITHUB_TOKEN_AUTOEVAL_SERVER"
  return 0
}; f'
auth=()
if [[ -n ${GITHUB_TOKEN_AUTOEVAL_SERVER:-} ]]; then
  auth=(-c credential.useHttpPath=true -c credential.helper= -c "credential.helper=$credential")
fi
ref=$(git "${auth[@]}" ls-remote --exit-code origin refs/heads/main)
read -r target branch <<< "$ref"
[[ $target =~ ^[0-9a-f]{40}$ && $branch == refs/heads/main ]]
git cat-file -e "$target^{commit}" 2>/dev/null || git "${auth[@]}" fetch --no-tags --no-write-fetch-head origin "$target"
tree=$(git rev-parse "$target^{tree}")
versions=$("${ssh_gpu[@]}" 'set -e; for arm in off on; do sudo -n docker exec "apus-web-$arm-20261214" git -C /workspace rev-parse HEAD; done')
base=
while IFS= read -r version; do
  [[ $version =~ ^[0-9a-f]{40}$ ]] || exit 1
  [[ $version != "$target" ]] || continue
  [[ -z $base || $base == "$version" ]] || { printf '两臂部署基线不同，未更新。\n' >&2; exit 1; }
  base=$version
done <<< "$versions"
# 同一提交也要验证原生文件锁；提交号一致不能证明构建产物齐全。
base=${base:-$target}
if [[ $base != "$target" ]]; then
  git merge-base --is-ancestor "$base" "$target" || { printf '无法确认是向前更新，未部署。\n' >&2; exit 1; }
fi

input=$(mktemp -d)
trap 'rm -rf -- "$input"' EXIT
git diff --binary --full-index --no-ext-diff --no-textconv "$base" "$target" > "$input/main.patch"
git cat-file commit "$target" > "$input/commit"
remote=$(cat <<'REMOTE'
set -euo pipefail
umask 077
[[ $(hostname -s) == gpu004 ]]
base=$1 target=$2 tree=$3 verify_model=$4
exec 9>/run/lock/apus-web-deploy.lock
flock -n 9 || { printf '已有双臂更新在运行。\n' >&2; exit 1; }
if [[ $verify_model == 1 ]]; then
  python3 -I -c 'import websocket' || { printf 'gpu004 缺少 Python websocket-client，未开始部署。\n' >&2; exit 1; }
fi
stage= old= image=
if [[ $base != "$target" ]]; then
source_for() {
  docker inspect -f '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}' "$1"
}
for arm in off on; do
  name=apus-web-$arm-20261214
  version=$(docker exec "$name" git -C /workspace rev-parse HEAD)
  [[ $version == "$base" || $version == "$target" ]]
  if [[ $version == "$base" ]]; then
    path=$(source_for "$name")
    [[ -z ${old:-} || $path == "$old" ]] || { printf '两臂源码挂载不同，未更新。\n' >&2; exit 1; }
    old=$path seed=$name
  fi
done
[[ -n ${seed:-} ]] || { printf '部署基线已变化，请重新运行。\n' >&2; exit 1; }
image=$(docker inspect -f '{{.Image}}' "$seed")
[[ $old == /home/ares/*/source && $(git -C "$old" rev-parse HEAD) == "$base" ]]
stage=$(mktemp -d "/home/ares/apus-main-${target:0:10}.XXXXXXXX")
printf '发布目录：%s\n' "$stage"
tar -xf - -C "$stage" main.patch commit
cp -a --reflink=auto "$old" "$stage/source"
cd "$stage/source"
# 先校验纯 main 树，再把同一补丁合入部署副本；有冲突就不切流量。
export GIT_INDEX_FILE="$stage/upstream.index"
git read-tree "$base"
[[ ! -s $stage/main.patch ]] || git apply --cached "$stage/main.patch"
[[ $(git write-tree) == "$tree" && $(git hash-object -t commit -w "$stage/commit") == "$target" ]]
unset GIT_INDEX_FILE
git add -u
[[ ! -s $stage/main.patch ]] || git apply --index --3way "$stage/main.patch"
printf '%s\n' "$target" >> .git/shallow
git update-ref --no-deref HEAD "$target" "$base"

# 原生产物不在 Git 树里。仅当原生源码未变且产物齐全时复用，否则在目标构建镜像内补建。
flock_addon=native/system/packages/linux-x64/bin/glibc/system.node
build_flock=0
if [[ ! -s $flock_addon ]] || ! git diff --quiet "$base" -- native/system; then build_flock=1; fi
deps=(pnpm-lock.yaml pnpm-workspace.yaml .npmrc ':(glob)**/package.json')
install=0 network=none
if ! git diff --quiet "$base" HEAD -- "${deps[@]}"; then install=1 network=bridge; fi
docker run --rm --pull=never --network "$network" --cpus=4 --memory=12g \
  -v "$PWD:/workspace" -w /workspace --entrypoint timeout "$image" 25m bash -euc '
  if [[ $1 == 1 ]]; then pnpm install --frozen-lockfile --prefer-offline; fi
  if [[ $3 == 1 ]]; then node --import tsx/esm native/system/scripts/build.ts --host-addon-only; fi
  export DSH_CLIENT_COMMIT_HASH=$2 DSH_CLIENT_VERSION=$(node -p "require(\"./package.json\").version")
  if [[ -f release/manifest.json ]]; then
    export DSH_CLIENT_PRODUCT_VERSION=$(node -p "require(\"./release/manifest.json\").version")
  fi
  if [[ -n $(git status --porcelain -uno) ]]; then export DSH_CLIENT_GIT_DIRTY=true; fi
  node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc -b tsconfig.host.json
  ./node_modules/.bin/tsdown --env.DSH_BUILD_FACE host
  node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc -b tsconfig.client.json
  ./node_modules/.bin/tsdown --env.DSH_BUILD_FACE client
  cd apps/web
  ./node_modules/.bin/vite build
' -- "$install" "${target:0:7}" "$build_flock" > "$stage/build.log" 2>&1 || {
  printf '构建失败，未切换；远端日志：%s/build.log\n' "$stage" >&2
  exit 1
}
printf '构建完成：%s\n' "$target"
else
  tar -tf - >/dev/null
fi

# 凭据留在 Docker 配置和进程内；只输出验收结果。
python3 -I - "$stage" "$base" "$target" "$old" "$image" "$verify_model" <<'PY'
import hashlib
import http.client
from contextlib import closing
import json
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import time
import uuid

stage, base, target, old_source, image, verify_model = sys.argv[1:]
source = Path(stage) / 'source' if stage else None
arms = (('off', 19503, 19502), ('on', 19500, 19501))
addon = 'native/system/packages/linux-x64/bin/glibc/system.node'


def need(ok, message):
    if not ok:
        raise RuntimeError(message)


def docker(*args, timeout=35, stdin=None):
    result = subprocess.run(['docker', *args], input=stdin, capture_output=True, timeout=timeout)
    need(result.returncode == 0, f'Docker {args[0]} 退出码：{result.returncode}。')
    return result.stdout


flock_probe = b"""
import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tryLockExclusive } from './native/system/packages/entry/lib/flock.js'
assert.equal(process.platform + '-' + process.arch, 'linux-x64')
assert.ok(process.report.getReport().header.glibcVersionRuntime)
const dir = mkdtempSync(join(tmpdir(), 'deploy-web-flock-'))
let first, second
try {
  first = openSync(join(dir, 'lock'), 'w')
  second = openSync(join(dir, 'lock'), 'r+')
  await tryLockExclusive(first)
  await assert.rejects(tryLockExclusive(second), error => ['EAGAIN', 'EWOULDBLOCK'].includes(error.code))
  closeSync(first); first = undefined
  await tryLockExclusive(second)
} finally {
  if (first !== undefined) closeSync(first)
  if (second !== undefined) closeSync(second)
  rmSync(dir, { recursive: true, force: true })
}
"""


def verify_flock(*launch):
    try:
        docker(*launch, '--input-type=module', '-', stdin=flock_probe, timeout=25)
    except (RuntimeError, subprocess.SubprocessError):
        raise RuntimeError(f'文件锁检查失败：请检查 {addon} 及其加载路径。未通过的实例不标记为可用。') from None


def inspect(container):
    return json.loads(docker('inspect', '--type', 'container', container))[0]


def version(container):
    return docker('exec', container, 'git', '-C', '/workspace', 'rev-parse', 'HEAD').decode().strip()


class DockerSocket(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/var/run/docker.sock')


def create(name, config, host):
    with closing(DockerSocket('localhost', timeout=15)) as conn:
        conn.request('POST', '/v1.47/containers/create?name=' + name,
                     json.dumps({**config, 'HostConfig': host}), {'Content-Type': 'application/json'})
        response = conn.getresponse()
        need(response.status == 201, f'Docker 创建候选失败：HTTP {response.status}。')
        return json.loads(response.read())['Id']


def request(port, path, cookie=None, body=None):
    headers = {'Host': f'10.11.50.36:{port}', 'Connection': 'close'}
    if cookie:
        headers['Cookie'] = cookie
    if body is not None:
        headers['Content-Type'] = 'application/json'
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
        conn.request('GET' if body is None else 'POST', path, body, headers)
        response = conn.getresponse()
        # 资源链接可能出现在页面末尾；不把截断的页面当作有效响应。
        limit = 32 * 1024 * 1024
        content = response.read(limit + 1)
        need(len(content) <= limit and response.length in (0, None), 'HTTP 响应过大或不完整。')
        return response.status, response.getheader('Set-Cookie'), content


def login(container, port, backend):
    result = subprocess.run(['docker', 'logs', '--since', container['State']['StartedAt'], container['Id']],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True, timeout=8)
    keys = re.findall(rb'127\.0\.0\.1:' + str(backend).encode() + rb'/\?token=([A-Za-z0-9_-]+)', result.stdout)
    need(keys, '尚未读到 Web 登录入口。')
    status, cookie, _ = request(port, '/?token=' + keys[-1].decode())
    need(status == 303 and cookie, 'Web 登录未返回会话。')
    return cookie.split(';', 1)[0]


def sessions(port, cookie):
    body = b'{"type":"client-request","rpcId":"web-deploy","method":"session/list","payload":{"args":{"_request":{}}}}'
    status, _, data = request(port, '/api/session/list', cookie, body)
    need(status == 200, '会话列表读取失败。')
    result = json.loads(data)['result']
    need(result['ok'] is True and isinstance(result['value']['items'], list), '会话列表格式不符。')
    return result['value']['items']


def web_rpc(port, cookie, method, prompt_request):
    body = json.dumps({'type': 'client-request', 'rpcId': str(uuid.uuid4()), 'method': method,
                       'payload': {'args': {'request': prompt_request}}}).encode()
    status, _, data = request(port, '/api/' + method, cookie, body)
    need(status == 200, f'{method} 返回 HTTP {status}。')
    result = json.loads(data)['result']
    if result['ok'] is not True:
        code = result.get('error', {}).get('code', '')
        safe_code = code if isinstance(code, str) and re.fullmatch(r'[A-Za-z0-9/_-]{1,100}', code) else '未知错误'
        raise RuntimeError(f'{method} 被拒绝：{safe_code}。')
    return result['value']


def history_cursor(port, cookie, address):
    import websocket

    host = f'10.11.50.36:{port}'
    with closing(websocket.create_connection(f'ws://127.0.0.1:{port}/api/remote.mux', timeout=6,
                                               cookie=cookie, host=host, origin='http://' + host)) as conn:
        stream = str(uuid.uuid4())
        conn.send(json.dumps({'type': 'open', 'streamId': stream, 'endpoint': 'session/follow',
                              'payload': {'args': {'request': {'address': address}}}}))
        for _ in range(12):
            frame = json.loads(conn.recv())
            if frame.get('streamId') != stream:
                continue
            if frame.get('type') in ('error', 'end'):
                break
            value = frame.get('value') or {}
            if frame.get('type') == 'item' and value.get('type') == 'snapshot' and type(value.get('cursor')) is int:
                return value['cursor']
    raise RuntimeError('未读到验证会话的事件游标。')


def verify_turn(events, request_id, expected):
    # 系统附加上下文也能记为 user/message；仅按来源和原请求编号认定用户消息。
    user_messages = [e for e in events if e['type'] == 'user/message'
                     and e['data'].get('source', {}).get('kind') == 'user'
                     and e['data']['source'].get('rpcId') == request_id]
    ends = [e for e in events if e['type'] == 'turn/end']
    if not ends:
        return False
    end = ends[-1]
    need(len(user_messages) == 1 and user_messages[0]['seq'] < end['seq'], '未能确认唯一一条原始用户消息。')
    turn = end['data']['turn']
    need(end['data']['reason']['kind'] == 'completed', '验证轮次未正常结束。')
    turn_events = [e for e in events if e['seq'] < end['seq'] and e['data'].get('turn') == turn]
    need(sum(e['type'] == 'llm/dispatch' for e in turn_events) == 1, '验证轮次没有恰好一次模型派发。')
    replies = [e['data']['message'] for e in turn_events if e['type'] == 'assistant/message'
               and not e['data'].get('interrupted')]
    need(replies and replies[-1].get('source', {}).get('kind') == 'model', '未读到模型的最终回复。')
    actual = ''.join(b['text'] for b in replies[-1]['content'] if b['type'] == 'text').strip()
    need(actual == expected, '模型回复与预期不符。')
    return True


def verify_real_request(container, port, backend):
    cookie = login(container, port, backend)
    session = web_rpc(port, cookie, 'session/create', {})['sessionId']
    address = {'kind': 'session', 'sessionId': session}
    history_cursor(port, cookie, address)
    request_id = str(uuid.uuid4())
    print(f'{port} 验证会话：{session}；请求编号：{request_id}。', flush=True)
    text = '请直接算出 7×8 的结果，不调用工具。只输出 WEB-OK- 加上计算结果，不加其他内容。'
    reply = web_rpc(port, cookie, 'session/prompt', {'sessionId': session, 'requestId': request_id,
                                                     'mode': 'queue', 'content': [{'type': 'text', 'text': text}]})
    need(reply.get('accepted') is True, '真实请求未受理。')
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        page = web_rpc(port, cookie, 'session/page', {'address': address, 'maxMessages': 12,
                                                      'throughSeq': history_cursor(port, cookie, address)})
        events = [r['event'] for r in page['records'] if r['type'] == 'event']
        if verify_turn(events, request_id, 'WEB-OK-56'):
            print(f'{port} 真实请求通过：模型返回 WEB-OK-56，轮次正常结束。', flush=True)
            return
        time.sleep(2)
    raise RuntimeError('已受理但未读到结束记录；保留会话，不自动重发。')


def mounts(container):
    rows = container['Mounts']
    paths = {m['Destination']: (m['Source'], m['RW']) for m in rows}
    need(len(paths) == len(rows) and all(m['Type'] == 'bind' for m in rows), '挂载格式已变化。')
    need(not any(p.startswith('/workspace/') for p in paths), '有独立代码覆盖挂载，须先合入候选。')
    need(not paths['/workspace'][1] and paths['/web-state'][1], '代码或会话目录的写入权限已变化。')
    return paths


def relocate(host, source):
    for i, bind in enumerate(host.get('Binds') or []):
        _, dest, *options = bind.split(':', 2)
        if dest == '/workspace':
            host['Binds'][i] = ':'.join([str(source), dest, *options])
            return
    for mount in host.get('Mounts') or []:
        if mount['Target'] == '/workspace':
            mount['Source'] = str(source)
            return
    raise RuntimeError('找不到 /workspace 挂载。')


def healthy(container, port, backend):
    cookie = login(container, port, backend)
    status, _, page = request(port, '/', cookie)
    need(status == 200 and assets.issubset(re.findall(asset_pattern, page)), '首页未返回新版资源链接。')
    for filename in assets:
        status, _, body = request(port, '/' + filename.decode(), cookie)
        need(status == 200 and hashlib.sha256(body).digest() == asset_hashes[filename], '前端资源校验失败。')
    sessions(port, cookie)
    need(request(port, '/v1/capabilities')[0] == 401, '未认证的 SDK 请求未被拒绝。')
    need(version(container['Id']) == target, '运行容器的源码提交不符。')
    actual = docker('exec', container['Id'], 'sha256sum', *file_hashes).decode().splitlines()
    need(actual == [f'{digest}  {path}' for path, digest in file_hashes.items()], '运行容器的关键产物不符。')


def roll(arm, port, backend):
    name = f'apus-web-{arm}-20261214'
    old = inspect(name)
    current = version(old['Id'])
    if current == target:
        need(old['State']['Running'], f'{port} 目标版本容器未运行。')
        verify_flock('exec', '-i', '-w', '/workspace', old['Id'], 'node')
        print(f'{port} 已是 {target}，文件锁检查通过。', flush=True)
        return
    need(source is not None and current == base and old['State']['Running'], f'{port} 的部署基线已变化。')
    paths = mounts(old)
    need(paths['/workspace'][0] == old_source and old['Image'] == image, '运行实例的源码目录或镜像已变化。')
    config, host = old['Config'], old['HostConfig']
    need(host['NetworkMode'] == 'host' and not host['AutoRemove'], '容器网络或保留策略已变化。')
    config['Image'] = old['Image']
    relocate(host, source)
    paths['/workspace'] = (str(source), False)
    registry = Path(paths['/web-state'][0]) / 'sdk-one-20261214/http-state/evaluation-runs'

    def idle():
        need(inspect(name)['Id'] == old['Id'] and registry.is_dir(), '运行容器或 SDK 任务目录已变化。')
        need(all(json.loads(f.read_bytes())['done'] is True for f in registry.glob('*/state.json')),
             f'{port} 有未结算的 SDK 任务，未重启。')
        need(all(s.get('running') is False for s in sessions(port, login(old, port, backend))),
             f'{port} 有运行中或状态未知的 Web 会话，未重启。')

    idle()
    suffix = Path(stage).name
    previous, candidate = f'{name}-before-{suffix}', f'{name}-next-{suffix}'
    new = create(candidate, config, host)
    try:
        staged = inspect(new)
        need(mounts(staged) == paths and staged['Config']['Env'] == config['Env']
             and staged['Config']['Cmd'] == config['Cmd'], '候选容器配置与现网不符。')
        idle()
    except BaseException:
        docker('rm', new)
        raise
    try:
        docker('stop', '-t', '12', old['Id'])
        docker('rename', old['Id'], previous)
        docker('rename', new, name)
        docker('start', new)
        deadline = time.monotonic() + 45
        while True:
            live = inspect(new)
            need(live['State']['Running'], f'{port} 新容器提前退出。')
            try:
                healthy(live, port, backend)
                verify_flock('exec', '-i', '-w', '/workspace', live['Id'], 'node')
                break
            except (OSError, http.client.HTTPException, RuntimeError, ValueError, KeyError) as error:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f'{port} 新版未通过验证：{type(error).__name__}。') from None
                time.sleep(2)
    except BaseException:
        try:
            if inspect(new)['State']['Running']:
                docker('stop', '-t', '8', new)
            if inspect(new)['Name'] == '/' + name:
                docker('rename', new, candidate)
            if inspect(old['Id'])['Name'] == '/' + previous:
                docker('rename', old['Id'], name)
            if not inspect(old['Id'])['State']['Running']:
                docker('start', old['Id'])
            print(f'{port} 已恢复原容器；失败候选保留为 {candidate}。', file=sys.stderr)
        except Exception:
            print(f'{port} 自动回退失败：原容器 {old["Id"]}，候选 {new}。', file=sys.stderr)
        raise
    print(f'{port} 已更新到 {target}；回退容器：{previous}。', flush=True)


def prepare_artifacts():
    dist = source / 'apps/web/dist'
    assets = set(re.findall(asset_pattern, (dist / 'index.html').read_bytes()))
    need(assets, '前端首页缺少构建资源。')
    asset_hashes = {name: hashlib.sha256((dist / name.decode()).read_bytes()).digest() for name in assets}
    paths = (
        addon, 'native/system/packages/entry/lib/flock.js',
        'packages/context/continuum/lib/index.js', 'packages/experimental/continuum-jev/lib/index.js',
        'packages/sdk/server/lib/index.js', 'packages/client/ui-conversation/lib/client.js', 'apps/web/dist/index.html',
    )
    for path in paths:
        need((source / path).is_file() and (source / path).stat().st_size > 0, f'缺少待部署产物：{path}。未切换。')
    verify_flock('run', '--rm', '-i', '--pull=never', '--network', 'none', '--no-healthcheck',
                 '--mount', f'type=bind,source={source},target=/workspace,readonly', '-w', '/workspace',
                 '--entrypoint', 'node', image)
    return assets, asset_hashes, {f'/workspace/{path}': hashlib.sha256((source / path).read_bytes()).hexdigest()
                                 for path in paths}


def interrupt(_signum, _frame):
    raise KeyboardInterrupt


for sig in (signal.SIGHUP, signal.SIGTERM):
    signal.signal(sig, interrupt)
asset_pattern = rb'(?:src|href)="(?:\./|/)?(assets/[A-Za-z0-9_.-]+\.(?:js|css))"'
try:
    if source is not None:
        assets, asset_hashes, file_hashes = prepare_artifacts()
        print('切换前文件锁检查通过。', flush=True)
    for args in arms:
        roll(*args)
except (RuntimeError, OSError, KeyError, ValueError, subprocess.SubprocessError, http.client.HTTPException) as error:
    # 外部响应和容器环境可能含凭据，不回显原始响应。
    sys.exit(str(error) if type(error) is RuntimeError else f'部署停止：{type(error).__name__}。')

# 真实请求可能计费。只在明确选用时发送；发送后不自动重发或回退，以免中断已受理的请求。
if verify_model == '1':
    failed = []
    for arm, port, backend in arms:
        try:
            live = inspect(f'apus-web-{arm}-20261214')
            need(live['State']['Running'] and version(live['Id']) == target, '运行实例已变化，未发送验证请求。')
            verify_real_request(live, port, backend)
        except Exception as error:
            detail = str(error) if type(error) is RuntimeError else type(error).__name__
            print(f'{port} 真实请求未通过：{detail} 保留验证会话，不重发。', file=sys.stderr)
            failed.append(port)
    if failed:
        sys.exit('两臂真实请求验收未全部通过；保留运行实例，按已打印的会话与请求编号核查。')
else:
    print('未发送真实模型请求，尚未完成业务验收。可显式加 --verify-model 验证。', flush=True)
PY
REMOTE
)
tar -C "$input" -cf - main.patch commit |
  "${ssh_gpu[@]}" "sudo -n bash -c $(printf '%q' "$remote") -- $base $target $tree $verify_model"
