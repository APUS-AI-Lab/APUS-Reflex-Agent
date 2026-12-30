"""个人空间入口。浏览器身份只由入口消费，后端及其登录凭据不对外暴露。"""
import asyncio
import logging
import os
import re
import secrets
import socket
import time
from contextlib import asynccontextmanager
from pathlib import Path

import aiohttp
from aiohttp import web
from yarl import URL

from spaces import LIFETIME, Refused, Spaces, origin

DEVICE = '__Host-space'
LOCAL = 'http://127.0.0.1:19505'
HERE = Path(__file__).resolve().parent
MAX_BODY = 64 * 1024 * 1024


class Connected(aiohttp.BaseConnector):
    """一次连接只交给选定空间，不跟随重定向访问其他主机。"""
    def __init__(self, sock):
        super().__init__(force_close=True)
        self.once = sock

    async def _create_connection(self, req, traces, timeout):
        if self.once is None or req.url.host != '127.0.0.1' or req.url.port != 19505:
            raise ConnectionError('不允许重新选择上游')
        sock, self.once = self.once, None
        _, protocol = await asyncio.get_running_loop().create_unix_connection(self._factory, sock=sock)
        return protocol


@asynccontextmanager
async def channel(path, space):
    if not re.fullmatch('[0-9a-f]{32}', space):
        raise ValueError('空间编号无效')
    loop = asyncio.get_running_loop()
    sock = socket.socket(socket.AF_UNIX)
    sock.setblocking(False)
    try:
        async with asyncio.timeout(70):
            await loop.sock_connect(sock, str(path))
            await loop.sock_sendall(sock, (space + '\n').encode('ascii'))
            line = bytearray()
            while len(line) < 1024 and not line.endswith(b'\n'):
                chunk = await loop.sock_recv(sock, 1024)
                if not chunk:
                    break
                line.extend(chunk)
            match = re.fullmatch(rb'READY ([a-zA-Z0-9._~-]{12,960})\n', line)
            if not match:
                raise ConnectionError('空间暂不可用')
        async with aiohttp.ClientSession(
            connector=Connected(sock), cookie_jar=aiohttp.DummyCookieJar(),
            auto_decompress=False, timeout=aiohttp.ClientTimeout(total=None, connect=12),
        ) as client:
            yield client, match[1].decode('ascii')
    finally:
        sock.close()


async def login(pool, space, token):
    async with channel(pool, space) as (client, current):
        if token != current:
            raise ConnectionError('实例已切换')
        async with client.get(LOCAL + '/', params={'token': current}, allow_redirects=False,
                              timeout=aiohttp.ClientTimeout(total=12)) as response:
            auth = [cookie.OutputString(attrs=[]) for name, cookie in response.cookies.items()
                    if name.startswith('dsh-auth-')]
            if response.status != 303 or len(auth) != 1:
                raise ConnectionError('登录未完成')
            return auth[0]


async def transfer(source, destination):
    async for frame in source:
        if frame.type == aiohttp.WSMsgType.TEXT:
            await destination.send_str(frame.data)
        elif frame.type == aiohttp.WSMsgType.BINARY:
            await destination.send_bytes(frame.data)
        else:
            break


async def monitor(store, device, space):
    while True:
        await asyncio.sleep(10)
        if store.owner(device) != space:
            return


async def bridge(request, upstream, store, device, space):
    ws = web.WebSocketResponse(max_msg_size=MAX_BODY, heartbeat=30)
    await ws.prepare(request)
    tasks = [asyncio.create_task(job) for job in (
        transfer(ws, upstream), transfer(upstream, ws), monitor(store, device, space))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await ws.close()
    return ws


class Gateway:
    def __init__(self, store, base, pool):
        self.store = store
        self.base = base
        self.pool = pool
        self.auth = {}
        self.locks = {}
        self.page = (HERE / 'portal.html').read_text()

    def landing(self, device, space, base):
        nonce = secrets.token_urlsafe(18)
        html = self.page.replace('@@NONCE@@', nonce).replace('@@SPACE@@', space or '')
        response = web.Response(text=html, content_type='text/html', headers={
            'Content-Security-Policy': f"default-src 'none'; script-src 'nonce-{nonce}'; "
                                       "style-src 'unsafe-inline'; connect-src 'self'; "
                                       "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        })
        if not device:
            response.set_cookie(DEVICE, secrets.token_urlsafe(32), secure=True, httponly=True,
                                samesite='Lax', max_age=LIFETIME, path='/')
        return response

    async def dispatch(self, request):
        base = self.base()
        if request.headers.get('Host') != base[8:]:
            raise web.HTTPForbidden()
        device = request.cookies.get(DEVICE)
        try:
            space = self.store.owner(device)
        except Refused:
            device = space = None
        path = request.path
        if request.method == 'GET' and path in ('/invite', '/spaces'):
            return self.landing(device, space, base)
        if path == '/claim':
            if (not device or request.method != 'POST' or request.content_type != 'application/json'
                    or request.headers.get('Origin') != base or request.content_length is None
                    or request.content_length > 512):
                raise web.HTTPForbidden()
            try:
                body = await request.json()
                if not isinstance(body, dict):
                    raise web.HTTPBadRequest()
                sid = self.store.claim(body.get('code'), device)
                answer = web.json_response({'url': f'{base}/u/{sid}'})
                answer.set_cookie(DEVICE, device, secure=True, httponly=True,
                                  samesite='Lax', max_age=LIFETIME, path='/')
                return answer
            except Refused as error:
                return web.json_response({'error': str(error)}, status=410)
            except ValueError:
                raise web.HTTPBadRequest() from None
        if path.startswith('/u/'):
            if not space or path != '/u/' + space or request.method != 'GET':
                raise web.HTTPForbidden(text='此浏览器未获该空间授权。请使用原浏览器，或联系管理员恢复。')
            return self.landing(device, space, base)
        if not space:
            if path == '/' and request.method == 'GET':
                return self.landing(device, None, base)
            raise web.HTTPUnauthorized()
        upgrade = request.headers.get('Upgrade', '').lower() == 'websocket'
        if ('token' in request.query or 'key' in request.query or request.raw_path.startswith('//')
                or request.method not in {'GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'}
                or request.headers.get('Origin', base) != base
                or (upgrade or request.method not in {'GET', 'HEAD'}) and request.headers.get('Origin') != base
                or request.headers.get('Sec-Fetch-Site') in {'cross-site', 'same-site'} and path != '/'
                or request.headers.get('Service-Worker') or request.headers.get('Sec-Fetch-Dest') == 'serviceworker'):
            raise web.HTTPForbidden()
        try:
            return await self.proxy(request, space, device, upgrade)
        except (OSError, TimeoutError, aiohttp.ClientError, ValueError) as error:
            logging.warning('空间暂不可用：%s', type(error).__name__)
            return web.Response(status=503, text='空间暂时繁忙或正在启动，请稍后刷新。无需重新领取。')

    async def proxy(self, request, space, device, upgrade):
        async with channel(self.pool, space) as (client, token):
            async with self.locks.setdefault(space, asyncio.Lock()):
                previous, cookie = self.auth.get(space, (None, None))
                if previous != token:
                    cookie = await login(self.pool, space, token)
                    self.auth[space] = token, cookie
            if self.store.owner(device) != space:
                raise web.HTTPForbidden()
            headers = {'Cookie': cookie, 'Origin': LOCAL}
            target = URL(LOCAL + request.raw_path, encoded=True)
            if upgrade:
                async with client.ws_connect(target, headers=headers, max_msg_size=MAX_BODY) as backend:
                    return await bridge(request, backend, self.store, device, space)
            for key in ('Accept', 'Accept-Language', 'Content-Type', 'Range', 'If-Range', 'Accept-Encoding'):
                if key in request.headers:
                    headers[key] = request.headers[key]
            body = await request.read() if request.can_read_body else None
            async with client.request(request.method, target, headers=headers,
                                      data=body, allow_redirects=False) as upstream:
                if upstream.status == 401:
                    self.auth.pop(space, None)
                allowed = ('Content-Type', 'Content-Encoding', 'Content-Disposition', 'Content-Range',
                           'Accept-Ranges', 'Content-Security-Policy', 'X-Content-Type-Options')
                copied = {k: upstream.headers[k] for k in allowed if k in upstream.headers}
                if upstream.status in (301, 302, 303, 307, 308):
                    location = upstream.headers.get('Location', '')
                    if location.startswith('/') and not location.startswith('//') and '\\' not in location:
                        copied['Location'] = location
                response = web.StreamResponse(status=upstream.status, headers=copied)
                await response.prepare(request)
                last = time.monotonic()
                async for data in upstream.content.iter_any():
                    if time.monotonic() - last > 10:
                        if self.store.owner(device) != space:
                            break
                        last = time.monotonic()
                    await response.write(data)
                return response


async def protect(request, response):
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['Referrer-Policy'] = 'no-referrer'
    response.headers['X-Frame-Options'] = 'DENY'
    response.headers['X-Content-Type-Options'] = 'nosniff'


def app(store, base, pool):
    service = web.Application(client_max_size=MAX_BODY)
    service.on_response_prepare.append(protect)
    service.router.add_route('*', '/{tail:.*}', Gateway(store, base, pool).dispatch)
    return service


if __name__ == '__main__':
    os.umask(0o077)
    root = Path('runtime').resolve()
    # 不记录请求地址、头、正文或上游异常详情。
    logging.getLogger('aiohttp.server').disabled = True
    web.run_app(app(Spaces(root / 'spaces.sqlite'), lambda: origin(root), root / 'pool.sock'),
                host='127.0.0.1', port=19871, access_log=None, handler_cancellation=True)
