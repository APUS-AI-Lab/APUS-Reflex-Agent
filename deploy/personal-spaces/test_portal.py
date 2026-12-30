import tempfile
import unittest
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer
from aiohttp import DummyCookieJar
from spaces import Spaces
from web import app


class Portal(unittest.IsolatedAsyncioTestCase):
    async def test_bound(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = Spaces(root / 'db')
            code = store.issue(72, 2)
            base = 'https://portal.invalid'
            service = app(store, lambda: base, root / 'missing')
            async with TestClient(TestServer(service), cookie_jar=DummyCookieJar()) as client:
                head = {'Host': 'portal.invalid', 'Origin': base}
                page = await client.get('/invite', headers=head)
                self.assertEqual(page.status, 200)
                cookie = page.cookies['__Host-space']
                self.assertTrue(cookie['httponly'] and cookie['secure'])
                self.assertEqual(store.info(code)['remaining'], 2)
                first = dict(head, Cookie='__Host-space=' + cookie.value)
                data = {'code': code}
                bad = await client.post('/claim', headers=dict(first, Origin='https://other.invalid'), json=data)
                self.assertEqual(bad.status, 403)
                self.assertEqual(store.info(code)['remaining'], 2)
                result = await client.post('/claim', headers=first, json=data)
                self.assertEqual(result.status, 200)
                url = (await result.json())['url']
                self.assertRegex(url, r'^https://portal\.invalid/u/[0-9a-f]{32}$')
                other = await client.get('/invite', headers=head)
                second = dict(head, Cookie='__Host-space=' + other.cookies['__Host-space'].value)
                second_url = (await (await client.post('/claim', headers=second, json=data)).json())['url']
                self.assertNotEqual(url, second_url)
                self.assertEqual(store.info(code)['remaining'], 0)
                path = url[len(base):]
                self.assertEqual((await client.get(path, headers=second)).status, 403)
                self.assertEqual((await client.get(path, headers=first)).status, 200)
                self.assertEqual((await client.get('/api/session/list', headers=head)).status, 401)
                self.assertEqual((await client.get('/api/remote.mux', headers=head)).status, 401)
                self.assertEqual((await client.get('/api/remote.mux', headers=dict(first, Origin='https://other.invalid'))).status, 403)
                self.assertEqual((await client.get('/?token=foo', headers=first)).status, 403)
                self.assertEqual((await client.get('/', headers=first)).status, 503)
