"""用回环替身核对模型代理的固定路由、鉴权替换、流式转发与拒绝行为。"""
import asyncio
import runpy
import unittest
from pathlib import Path

from aiohttp import ClientSession, DummyCookieJar, web
from aiohttp.test_utils import TestClient, TestServer

pool = runpy.run_path(str(Path(__file__).with_name('pool.py')))


class ProxyTest(unittest.IsolatedAsyncioTestCase):
    async def test_forward_and_reject(self):
        calls = []

        async def model(req):
            calls.append((req.path, req.headers.get('Authorization'), await req.json()))
            response = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
            await response.prepare(req)
            await response.write(b'data: ok\n\n')
            await response.write(b'data: [DONE]\n\n')
            await response.write_eof()
            return response

        app = web.Application()
        app.router.add_post('/v1/chat/completions', model)
        async with TestServer(app) as server, ClientSession(cookie_jar=DummyCookieJar()) as upstream:
            provider = (str(server.make_url('/v1')), 'test-only', 'demo')
            gate = asyncio.Semaphore(1)

            async def proxy(req):
                return await pool['forward_model'](req, upstream, provider, gate)

            gateway = web.Application()
            gateway.router.add_route('*', '/{path:.*}', proxy)
            async with TestClient(TestServer(gateway)) as c:
                path = '/v1/chat/completions'
                self.assertEqual((await c.post('/other', json={})).status, 403)
                self.assertEqual((await c.post(path + '?target=x', json={})).status, 403)
                self.assertEqual((await c.post(path, json={'model': 'other'})).status, 400)
                self.assertEqual((await c.post(path, data=b'{}')).status, 415)
                async with gate:
                    self.assertEqual((await c.post(path, json={})).status, 429)
                self.assertEqual(calls, [])
                response = await c.post(path, json={'model': 'demo'}, headers={'Authorization': 'untrusted'})
                self.assertEqual(response.status, 200)
                self.assertEqual(response.content_type, 'text/event-stream')
                self.assertEqual(await response.read(), b'data: ok\n\ndata: [DONE]\n\n')
                self.assertEqual(calls, [(path, 'Bearer test-only', {'model': 'demo'})])
                self.assertNotIn('Authorization', response.headers)


if __name__ == '__main__':
    unittest.main()
