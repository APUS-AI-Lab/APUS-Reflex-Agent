"""在 gpu004 从指定的已验证 Web 实例提取只读发布文件，不复制工作区。"""
import json
import os
import stat
import subprocess
from pathlib import Path

ROOT = Path('/data/apus-spaces')
IMAGE = 'sha256:e4afe3dde6bf13ff8741da0943711eafcbab16f358288889f40d398a4d4e5877'
BASE = Path('/home/ares/apus-release-20261224')
FILES = ('apps/web', 'apps/cli', 'vendor', 'node_modules', 'packages', 'native',
         'package.json', 'tsconfig.json', 'tsconfig.base.json', 'pnpm-workspace.yaml')
EXTRA = {'/opt/dispatch.mjs', '/opt/early.mjs', '/opt/system3', '/web.patch.yml'}


def copy(src, target):
    if src.is_symlink() or not src.exists():
        raise ValueError('发布源不得是符号链接或缺失')
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_dir() and src.is_dir():
        # 目录覆盖不能遗留上一版本的文件。
        import shutil
        shutil.rmtree(target)
    if target.is_symlink():
        raise ValueError('拒绝覆盖符号链接')
    subprocess.run(['cp', '-a', '--reflink=auto', str(src), str(target)], check=True)


def stage():
    os.umask(0o077)
    baseline, = json.loads(subprocess.check_output(['docker', 'inspect', 'apus-private-v18']))
    if baseline['Image'] != IMAGE or baseline['State']['Health']['Status'] != 'healthy':
        raise RuntimeError('公共版镜像与预期不符或未就绪')
    mounts = {x['Destination']: Path(x['Source']) for x in baseline['Mounts'] if not x['RW']}
    if mounts.pop('/workspace') != BASE or not EXTRA.issubset(mounts):
        raise RuntimeError('缺少已验证的发布目录或 Web 组件')
    out = ROOT / 'release.next'
    out.mkdir(mode=0o700)
    for name in FILES:
        copy(BASE / name, out / 'workspace' / name)
    for path, src in sorted(mounts.items(), key=lambda item: len(item[0])):
        if path in {'/workspace/node_modules', '/workspace/node_modules/@earendil-works'}:
            if src != BASE / path.removeprefix('/workspace/'):
                raise ValueError('依赖路径发生变化')
            continue
        if path not in EXTRA and not path.startswith(('/workspace/packages/', '/workspace/.python-venv', '/workspace/python/continuum-normalization/')):
            raise ValueError('拒绝挂载非发布文件')
        destination = out / path.lstrip('/')
        if destination.parent.resolve() != destination.parent:
            raise ValueError('拒绝通过符号链接覆盖发布文件')
        copy(src, destination)
    for directory, dirs, files in os.walk(out):
        folder = Path(directory)
        if '.claude' in dirs and 'node_modules' in folder.parts:
            import shutil
            extra = folder / '.claude'
            if extra.is_symlink():
                extra.unlink()
            else:
                shutil.rmtree(extra)
            dirs.remove('.claude')
        if any(name in {'.ssh', '.git', '.claude', '.env', '.credentials.yaml', '.netrc', '.npmrc'} for name in dirs + files):
            raise RuntimeError(f'发布目录含非运行文件：{folder.relative_to(out)}')
        folder.chmod(0o755)
        for name in files:
            path = folder / name
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                continue
            if not stat.S_ISREG(mode):
                raise ValueError('不允许发布特殊文件')
            path.chmod(0o755 if mode & 0o111 else 0o644)
    if (ROOT / 'release').exists():
        raise RuntimeError('目标已存在，不覆盖运行版本')
    out.rename(ROOT / 'release')
    print('只读发布目录已就绪。')


if __name__ == '__main__':
    stage()
