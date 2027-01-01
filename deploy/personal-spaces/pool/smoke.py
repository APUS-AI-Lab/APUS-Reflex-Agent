"""从本机受保护的控制接口检查专用测试空间，不调用模型。"""
import concurrent.futures
import http.client
import pathlib
import re
import socket

SOCKET = '/run/apus-spaces/control.sock'
TEST = b'b' * 32


def connect(space):
    conn = socket.socket(socket.AF_UNIX)
    conn.settimeout(65)
    conn.connect(SOCKET)
    conn.sendall(space + b'\n')
    with conn.makefile('rb') as incoming:
        response = incoming.readline(256)
    return conn, response


def fetch(path, cookie=''):
    conn, header = connect(TEST)
    with conn:
        assert re.fullmatch(rb'READY [A-Za-z0-9_-]+\n', header)
        token = header[6:-1].decode()
        headers = ['GET ' + path.replace(':token', token) + ' HTTP/1.1',
                   'Host: 127.0.0.1:19505', 'Connection: close']
        if cookie:
            headers.append('Cookie: ' + cookie)
        conn.sendall(('\r\n'.join(headers) + '\r\n\r\n').encode())
        with http.client.HTTPResponse(conn) as response:
            response.begin()
            data = response.read()
            return (response.status, response.getheader('Set-Cookie', '').split(';')[0],
                    b'apus-mux-start' in data, token)


def main():
    assert pathlib.Path(SOCKET).is_socket()
    for invalid in (b'/' * 32, b'X' * 32):
        sock, line = connect(invalid)
        sock.close()
        assert line == b'ERROR\n'
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        rows = list(pool.map(fetch, ['/'] * 4))
    assert len({row[3] for row in rows}) == 1
    assert all(row[0] == 401 for row in rows)
    status, cookie, _, _ = fetch('/?token=:token')
    assert status == 303 and cookie.startswith('dsh-auth-')
    status, _, shell, _ = fetch('/', cookie)
    assert status == 200 and shell
    print('非法标识已拒绝；四路并发复用同一实例；未登录 401，换票 303，网页 200。')


if __name__ == '__main__':
    main()
