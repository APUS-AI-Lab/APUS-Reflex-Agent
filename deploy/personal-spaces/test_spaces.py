import concurrent.futures
import secrets
import tempfile
import unittest
from pathlib import Path

from spaces import Refused, Spaces


class Quota(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.now = 1000
        self.store = Spaces(Path(tmp.name) / 'test.db', lambda: self.now)

    def test_limit(self):
        link = self.store.issue()
        devices = [secrets.token_urlsafe(32) for _ in range(21)]

        def claim(device):
            try:
                return self.store.claim(link, device)
            except Refused:
                return None

        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(claim, devices))
        self.assertEqual(len(set(results) - {None}), 15)
        self.assertEqual(results.count(None), 6)
        for owner, device in zip(results, devices):
            self.assertEqual(self.store.owner(device), owner)
            self.assertEqual(claim(device), owner)

    def test_expiration_and_recovery(self):
        link = self.store.issue()
        device, other = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        self.now += 72 * 3600 - 1
        space = self.store.claim(link, device)
        self.now += 1
        with self.assertRaises(Refused):
            self.store.claim(link, other)
        self.assertEqual(self.store.claim(link, device), space)
        recovery = self.store.issue(1, 1, target=space)
        self.assertEqual(self.store.claim(recovery, other), space)
        self.assertIsNone(self.store.owner(device))
        with self.assertRaises(Refused):
            self.store.claim(recovery, secrets.token_urlsafe(32))
        self.store.disable(space)
        self.assertIsNone(self.store.owner(other))

    def test_duplicate(self):
        device, link = secrets.token_urlsafe(32), self.store.issue(1, 2)
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: self.store.claim(link, device), range(4)))
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(self.store.info(link)['remaining'], 1)
        self.store.revoke(self.store.info(link)['id'])
        with self.assertRaises(Refused):
            self.store.claim(link, secrets.token_urlsafe(32))
        self.assertEqual(self.store.owner(device), results[0])
