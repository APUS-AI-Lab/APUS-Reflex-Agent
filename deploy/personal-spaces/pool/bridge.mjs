import net from 'node:net'

// 从沙箱内部连接只读挂载下的固定 Unix 套接字。宿主不解析用户控制的文件路径。
function pair(a, b) {
  a.on('error', () => b.destroy())
  b.on('error', () => a.destroy())
  a.once('close', () => b.destroy())
  b.once('close', () => a.destroy())
  a.pipe(b).pipe(a)
}
for (const [name, port] of [['llm', 18801], ['jev', 18802]]) {
  net.createServer(s => pair(s, net.connect(`/bridge/${name}`))).listen(port, '127.0.0.1')
}

// 每个等待中的连接只给一个 HTTP 请求或一条 WebSocket 使用。
function standby() {
  const channel = net.connect('/bridge/web')
  let accepted = false
  channel.on('error', () => channel.destroy())
  channel.once('close', () => { if (!accepted) setTimeout(standby, 1000) })
  channel.once('data', signal => {
    if (signal.toString() !== 'G') return channel.destroy()
    accepted = true
    standby()
    const local = net.connect(19505, '127.0.0.1')
    local.on('error', () => channel.destroy())
    local.once('connect', () => {
      if (channel.destroyed) return local.destroy()
      channel.write('Y')
      pair(channel, local)
    })
  })
}
for (let i = 0; i < 6; i++) standby()
