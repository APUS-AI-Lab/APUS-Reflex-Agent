"""将临时隧道当前域名写入入口状态，不保存请求 URL 或隧道日志。"""
import os
import re
import subprocess
from pathlib import Path

os.umask(0o077)
root = Path('runtime')
with subprocess.Popen([
    str(Path.home() / 'pub-relay/cloudflared'), 'tunnel', '--url',
    'http://127.0.0.1:19871', '--no-autoupdate', '--loglevel', 'info',
], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as tunnel:
    for line in tunnel.stdout:
        match = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com\b', line)
        if match and 'INF' in line and '|' in line:
            tmp = root / 'origin.tmp'
            tmp.write_text(match[0] + '\n')
            tmp.replace(root / 'origin')
        if 'Registered tunnel connection' in line:
            print('个人空间隧道已连接', flush=True)
    raise SystemExit(tunnel.wait())
