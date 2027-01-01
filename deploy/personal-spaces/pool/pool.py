"""gpu004 上的共享执行池。控制套接字只供经身份核验的中转使用。"""
import asyncio
import contextlib
import json
import os
import pwd
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path

import aiohttp
from aiohttp import web

ROOT = Path('/data/apus-spaces')
RUN = Path('/run/apus-spaces')
UID = 10001
LIMIT = int(os.getenv('APUS_SLOTS', '4'))
IDLE = int(os.getenv('APUS_IDLE_SECONDS', '1800'))
LABEL = 'apus.spaces.pool=v18'
IMAGE = 'sha256:e4afe3dde6bf13ff8741da0943711eafcbab16f358288889f40d398a4d4e5877'
SPACE = re.compile(rb'[a-f0-9]{32}\n')
SAFE_ENV = {'JEV_MODEL', 'JEV_PROTOCOL', 'JEV_ENABLE_THINKING', 'LLM_PROVIDER',
            'LLM_CONTEXT_WINDOW', 'LLM_INPUT_MODALITIES', 'LLM_MODEL', 'LLM_MAX_TOKENS',
            'CONTINUUM_MEMORY_ENABLED', 'CONTINUUM_JEV_MODE', 'CONTINUUM_MEMORY_SCOPES'}


def baseline():
    source, = json.loads(subprocess.check_output(['docker', 'inspect', 'apus-private-v18']))
    if source['Image'] != IMAGE:
        raise RuntimeError('基准镜像不匹配')
    env = dict(x.split('=', 1) for x in source['Config']['Env'])
    image, = json.loads(subprocess.check_output(['docker', 'image', 'inspect', IMAGE]))
    clean = {x.split('=', 1)[0]: '' for x in image['Config']['Env']
             if x.startswith(('DSH_', 'LLM_', 'JEV_', 'AUTOEVAL_', 'PIPELINE_'))}
    clean.update({k: env[k] for k in SAFE_ENV if k in env})
    clean.update(HOME='/projects', DSH_HOME='/web-state', DSH_PROFILE='web', APUS_PERSONAL_SPACES='1',
                 LLM_BASE_URL='http://127.0.0.1:18801/v1', JEV_ENDPOINT='http://127.0.0.1:18802/v1',
                 LLM_API_KEY='local-proxy', JEV_API_KEY='local-proxy', NODE_OPTIONS='--max-old-space-size=4096')
    providers = {'llm': (env['LLM_BASE_URL'], env['LLM_API_KEY'], env['LLM_MODEL']),
                 'jev': (env['JEV_ENDPOINT'], env['JEV_API_KEY'], env['JEV_MODEL'])}
    return clean, providers


def command(space, sockets, env):
    user_data = ROOT / 'users' / space
    user_data.mkdir(mode=0o700, parents=True, exist_ok=True)
    args = ['docker', 'run', '--rm', '--init', '--label', LABEL, '--name', 'apus-slot-' + space,
            '--network=none', '--read-only', '--security-opt=no-new-privileges', '--cap-drop=ALL',
            '--user', f'{UID}:{UID}', '--pids-limit=384', '--cpus=3', '--memory=6g', '--memory-swap=6g',
            '--log-driver=none', '--no-healthcheck', '--tmpfs', '/tmp:size=256m,mode=1777,nosuid,nodev,exec',
            '--ulimit', 'nofile=4096:4096', '-w', '/workspace', '-v', f'{sockets}:/bridge:ro',
            '-v', f'{ROOT}/bin/bridge.mjs:/opt/bridge.mjs:ro']
    # 目录根由宿主拥有。只挂载两个固定子目录，不能从工作区选择宿主路径。
    for dest in ['web-state', 'projects']:
        path = user_data / dest
        if not path.exists():
            path.mkdir(mode=0o700)
            if dest == 'web-state':
                (path / 'memory').mkdir(mode=0o700)
                os.chown(path / 'memory', UID, UID)
            os.chown(path, UID, UID)
        if path.resolve() != path or path.stat().st_uid != UID:
            raise ValueError('工作区目录不可用')
        args += ['-v', f'{path}:/{dest}:rw']
    for dest in ['workspace', 'web.patch.yml', 'opt/system3', 'opt/dispatch.mjs', 'opt/early.mjs']:
        args += ['-v', f'{ROOT}/release/{dest}:/{dest}:ro']
    for key, value in env.items():
        args += ['-e', f'{key}={value}']
    return args + [IMAGE, 'sh', '-c', 'node /opt/bridge.mjs & exec node --import tsx/esm '
                   'apps/cli/src/bin.ts --profile web --patch /web.patch.yml --host 127.0.0.1 '
                   '--port 19505 --no-open --trusted-host 127.0.0.1:19505']


async def forward_model(request, session, provider, limit):
    base, key, model = provider
    path = request.raw_path
    body = None
    if request.method == 'POST' and path in ('/v1/chat/completions', '/v1/systemone'):
        if request.content_type != 'application/json' or request.headers.get('Content-Encoding'):
            raise web.HTTPUnsupportedMediaType()
        try:
            data = json.loads(await request.read())
            if not isinstance(data, dict) or data.get('model', model) != model:
                raise ValueError()
            data['model'] = model
            body = json.dumps(data, allow_nan=False).encode()
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest() from None
    elif request.method != 'GET' or path not in ('/v1/models', '/health'):
        raise web.HTTPForbidden()
    if limit.locked():
        raise web.HTTPTooManyRequests()
    headers = {'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'}
    async with limit:
        async with session.request(request.method, base.removesuffix('/v1') + path,
                                   headers=headers, data=body, allow_redirects=False) as response:
            if not 200 <= response.status < 300:
                raise web.HTTPBadGateway()
            result = web.StreamResponse(headers={'Content-Type': response.headers.get('Content-Type', 'application/json')})
            await result.prepare(request)
            async for block in response.content.iter_any():
                await result.write(block)
            await result.write_eof()
            return result


async def pipe(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def bridge(r, w, reader, writer):
    tasks = [asyncio.create_task(pipe(r, writer)), asyncio.create_task(pipe(reader, w))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        writer.close()


class Worker:
    def __init__(self, space):
        self.space = space
        self.channels = asyncio.Queue(maxsize=12)
        self.proc = self.reader = self.server = None
        self.runners = []
        self.token = asyncio.get_running_loop().create_future()
        self.last = time.monotonic()
        self.active = 0
        self.dir = RUN / 'private' / space

    def accept(self, r, w):
        if self.channels.full():
            w.close()
        else:
            self.channels.put_nowait((r, w))

    async def model(self, path, provider, session):
        gate = asyncio.Semaphore(4)

        async def call(req):
            try:
                return await forward_model(req, session, provider, gate)
            except web.HTTPException:
                raise
            except Exception:
                raise web.HTTPBadGateway() from None

        app = web.Application(client_max_size=16*1024*1024)
        app.router.add_route('*', '/{tail:.*}', call)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=4, auto_decompress=False)
        self.runners.append(runner)
        await runner.setup()
        await web.UnixSite(runner, str(path)).start()
        os.chown(path, UID, UID)
        path.chmod(0o600)

    async def start(self, env, providers, session):
        self.dir.mkdir(mode=0o711)
        self.dir.chmod(0o711)
        self.server = await asyncio.start_unix_server(self.accept, path=self.dir / 'web')
        os.chown(self.dir / 'web', UID, UID)
        (self.dir / 'web').chmod(0o600)
        for name, provider in providers.items():
            await self.model(self.dir / name, provider, session)
        self.proc = await asyncio.create_subprocess_exec(*command(self.space, self.dir, env),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        self.reader = asyncio.create_task(self.read_output())
        await asyncio.wait_for(asyncio.shield(self.token), timeout=48)

    async def read_output(self):
        data = b''
        while chunk := await self.proc.stdout.read(4096):
            if not self.token.done():
                data = (data + chunk)[-8192:]
                match = re.search(rb'dsh web: http://127\.0\.0\.1:19505/\?token=([a-zA-Z0-9_-]+)\s', data)
                if match:
                    self.token.set_result(match[1])
        if not self.token.done():
            self.token.set_exception(RuntimeError('Web 启动失败'))

    async def channel(self):
        while True:
            reader, writer = await self.channels.get()
            try:
                writer.write(b'G')
                await writer.drain()
                if await asyncio.wait_for(reader.read(1), 3) == b'Y':
                    return reader, writer
            except (ConnectionError, asyncio.TimeoutError):
                pass
            writer.close()

    async def stop(self):
        if self.proc and self.proc.returncode is None:
            await stop_container('apus-slot-' + self.space)
            await self.proc.wait()
        if self.reader:
            await self.reader
        if self.server:
            self.server.close()
            await self.server.wait_closed()
        while not self.channels.empty():
            self.channels.get_nowait()[1].close()
        for runner in self.runners:
            await runner.cleanup()
        if self.dir.exists():
            shutil.rmtree(self.dir)


async def stop_container(name):
    proc = await asyncio.create_subprocess_exec('docker', 'stop', '-t', '20', name,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    await proc.wait()


class Pool:
    def __init__(self, session):
        self.env, self.providers = baseline()
        self.lock = asyncio.Lock()
        self.workers = {}
        self.session = session

    async def acquire(self, space):
        async with self.lock:
            worker = self.workers.get(space)
            if worker and worker.proc.returncode is not None:
                await worker.stop()
                del self.workers[space]
                worker = None
            if not worker:
                if len(self.workers) >= LIMIT:
                    raise RuntimeError('执行池已满')
                worker = Worker(space)
                try:
                    await worker.start(self.env, self.providers, self.session)
                except BaseException:
                    await worker.stop()
                    raise
                self.workers[space] = worker
            worker.active += 1
            return worker

    async def handle(self, r, w):
        worker = None
        ready = False
        try:
            line = await asyncio.wait_for(r.readexactly(33), 5)
            if not SPACE.fullmatch(line):
                raise ValueError('空间标识无效')
            worker = await asyncio.wait_for(self.acquire(line[:32].decode()), 55)
            reader, writer = await asyncio.wait_for(worker.channel(), 5)
            ready = True
            w.write(b'READY ' + worker.token.result() + b'\n')
            await bridge(r, w, reader, writer)
        except Exception as exc:
            if not ready:
                print('未建立连接：', type(exc).__name__, flush=True)
                with contextlib.suppress(OSError):
                    w.write(b'ERROR\n')
                    await w.drain()
        finally:
            if worker:
                worker.active -= 1
                worker.last = time.monotonic()
            w.close()

    async def reap(self):
        while True:
            await asyncio.sleep(30)
            async with self.lock:
                for space, worker in list(self.workers.items()):
                    if not worker.active and time.monotonic() - worker.last >= IDLE:
                        await worker.stop()
                        del self.workers[space]


async def main():
    os.umask(0o077)
    RUN.mkdir(mode=0o711, exist_ok=True)
    RUN.chmod(0o711)
    (RUN / 'private').mkdir(mode=0o700, exist_ok=True)
    clients = subprocess.check_output(['docker', 'ps', '--filter', 'label=' + LABEL, '--format', '{{.Names}}']).decode()
    for name in clients.splitlines():
        if re.fullmatch('apus-slot-[a-f0-9]{32}', name):
            await stop_container(name)
    async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar(), trust_env=False,
                                     timeout=aiohttp.ClientTimeout(total=600, sock_connect=8)) as http:
        pool = Pool(http)
        stop = asyncio.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            asyncio.get_running_loop().add_signal_handler(sig, stop.set)
        path = RUN / 'control.sock'
        service = await asyncio.start_unix_server(pool.handle, path=path)
        os.chown(path, pwd.getpwnam('ares').pw_uid, -1)
        path.chmod(0o600)
        task = asyncio.create_task(pool.reap())
        async with service:
            await stop.wait()
            service.close()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        async with pool.lock:
            await asyncio.gather(*(w.stop() for w in pool.workers.values()))


if __name__ == '__main__':
    asyncio.run(main())
