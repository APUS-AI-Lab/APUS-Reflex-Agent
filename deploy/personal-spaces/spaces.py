"""邀请只控制首次申请，访问权限绑定独立的浏览器凭证。"""
import argparse
import hashlib
import os
import re
import secrets
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path

LIFETIME = 90 * 86400


class Refused(Exception):
    pass


def digest(token):
    if not isinstance(token, str) or not re.fullmatch(r'[\w-]{43}', token, re.ASCII):
        raise Refused('请使用管理员提供的完整邀请链接。')
    return hashlib.sha256(token.encode('ascii')).digest()


class Spaces:
    def __init__(self, path, clock=time.time):
        self.path = path
        self.clock = clock
        with self.connection() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS invitations(
                    id INTEGER PRIMARY KEY, code BLOB UNIQUE NOT NULL,
                    expires INTEGER NOT NULL, remaining INTEGER NOT NULL CHECK(remaining>=0),
                    target TEXT, revoked INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS spaces(
                    id TEXT PRIMARY KEY, invite INTEGER NOT NULL, browser BLOB UNIQUE NOT NULL,
                    expires INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
            ''')

    @contextmanager
    def connection(self, write=False):
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            if write:
                db.execute('BEGIN IMMEDIATE')
            yield db

    def issue(self, hours=72, limit=15, target=None):
        if not (1 <= hours <= 8760 and 1 <= limit <= 1000):
            raise ValueError('有效期或名额超出范围')
        token = secrets.token_urlsafe(32)
        with self.connection(True) as db:
            if target:
                if not db.execute('SELECT 1 FROM spaces WHERE id=? AND NOT disabled', (target,)).fetchone():
                    raise Refused('没有可以恢复的空间。')
                db.execute('UPDATE invitations SET revoked=1 WHERE target=?', (target,))
                limit = 1
            db.execute('INSERT INTO invitations(code, expires, remaining, target) VALUES (?,?,?,?)',
                       (digest(token), int(self.clock()) + 3600 * hours, limit, target))
        return token

    def info(self, code):
        with self.connection() as db:
            row = db.execute('SELECT id,expires,remaining,revoked,target FROM invitations WHERE code=?',
                             (digest(code),)).fetchone()
            if not row:
                raise Refused('邀请无效。')
            return dict(row)

    def revoke(self, number):
        with self.connection(True) as db:
            if not db.execute('UPDATE invitations SET revoked=1 WHERE id=?', (number,)).rowcount:
                raise Refused('未找到该邀请。')

    def disable(self, space):
        with self.connection(True) as db:
            if not db.execute('UPDATE spaces SET disabled=1 WHERE id=?', (space,)).rowcount:
                raise Refused('未找到该空间。')
            db.execute('UPDATE invitations SET revoked=1 WHERE target=?', (space,))

    def owner(self, browser):
        if not browser:
            return None
        with self.connection() as db:
            row = db.execute('SELECT id FROM spaces WHERE browser=? AND NOT disabled AND expires>?',
                             (digest(browser), self.clock())).fetchone()
            return row[0] if row else None

    def claim(self, code, browser):
        device = digest(browser)
        with self.connection(True) as db:
            now = int(self.clock())
            current = db.execute('SELECT * FROM spaces WHERE browser=?', (device,)).fetchone()
            if current:
                if current['disabled'] or current['expires'] <= now:
                    raise Refused('浏览器授权已失效，请联系管理员。')
                return current['id']
            row = db.execute('SELECT * FROM invitations WHERE code=?', (digest(code),)).fetchone()
            if not row or row['revoked'] or row['expires'] <= now:
                raise Refused('邀请已失效，请向管理员申请新链接。')
            if not row['remaining']:
                raise Refused('邀请名额已用完。')
            db.execute('UPDATE invitations SET remaining=remaining-1 WHERE id=?', (row['id'],))
            space = row['target']
            if space:
                if not db.execute('UPDATE spaces SET browser=?,expires=? WHERE id=? AND NOT disabled',
                                  (device, now + LIFETIME, space)).rowcount:
                    raise Refused('无法恢复该空间。')
            else:
                space = secrets.token_hex(16)
                db.execute('INSERT INTO spaces(id,invite,browser,expires) VALUES (?,?,?,?)',
                           (space, row['id'], device, now + LIFETIME))
            return space


def origin(directory):
    value = (directory / 'origin').read_text().strip()
    if not re.fullmatch(r'https://[a-z0-9.-]+', value):
        raise ValueError('公网地址无效')
    return value


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['invite', 'recover', 'revoke', 'disable', 'status'])
    parser.add_argument('value', nargs='?')
    parser.add_argument('--hours', type=int)
    parser.add_argument('--limit', type=int, default=15)
    data = Path('runtime')
    args = parser.parse_args()
    store = Spaces(data / 'spaces.sqlite')
    if args.action == 'revoke':
        store.revoke(int(args.value))
    elif args.action == 'disable':
        store.disable(args.value)
    elif args.action == 'status':
        with store.connection() as db:
            for item in db.execute('SELECT id,expires,remaining,revoked,target IS NOT NULL AS recovery FROM invitations'):
                print(dict(item))
    else:
        if args.action == 'recover' and not args.value:
            parser.error('请指定已核验归属的空间编号')
        base = origin(data)
        recovery = args.action == 'recover'
        hours = args.hours if args.hours is not None else (1 if recovery else 72)
        token = store.issue(hours, args.limit, args.value if recovery else None)
        info = store.info(token)
        path = data / f"invite-{info['id']}.txt"
        with path.open('x') as handle:
            handle.write(f'{base}/invite#{token}\n')
        print(info['id'], info['expires'], info['remaining'], path)


if __name__ == '__main__':
    main()
