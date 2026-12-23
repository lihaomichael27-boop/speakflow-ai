export function localPorts(env: Record<string, string | undefined>) {
  function port(name: string, fallback: number) {
    const raw = env[name]?.trim() || String(fallback)
    if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
      throw new Error(name + ' 必须为 1 到 65535 之间的端口号')
    }
    return Number(raw)
  }
  const serverPort = port('SERVER_PORT', 8090)
  const webPort = port('WEB_PORT', 5173)
  if (serverPort === webPort) throw new Error('WEB_PORT 与 SERVER_PORT 不能相同')
  return { serverPort, webPort }
}
