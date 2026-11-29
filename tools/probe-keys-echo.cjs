#!/usr/bin/env node
/**
 * v2.3.0 S9 键位拦截探针的回显程序（PTY 里的「假 claude」）。
 *
 * 职责：把 stdin 收到的任何字节立刻原样回显为一行 `HEX:<小写十六进制>\n`——探针（main.ts
 * --probe-keys）据此读出「某键是否让 xterm 向 PTY 写了字节、写了什么」。忽略全部命令行参数
 * （spawnClaude 仍会附加 --session-id / -n / --settings），不主动退出，直到被 kill。
 *
 * stdin 设 raw mode：逐字节到达、立刻可读（行输入下控制键要等换行才送达）。非 TTY stdin
 * （setRawMode 不可用）退化为流式读取并回显，同时向 stderr 说明——不假装成功。
 *
 * 回显后延时清屏（CLEAR_DELAY_MS）：ConPTY 在 resize 时会把整屏重发一遍（实测）——不清屏则此前
 * 打印过的 HEX 行会在后续按键的窗口里再次出现，被算成那一键的字节。清屏输出不含 HEX 文本，
 * 探针的解析器（src/main/probe-keys.ts extractProbeHex）自然忽略；延时是为了让回显行先被画出来。
 *
 * 启动方式：Windows 经同目录 probe-keys-echo.cmd 包装（.cmd 无法被 CreateProcess 直接解析），
 * 其它平台靠上面的 shebang 直接 exec。两者都要求 node 在 PATH 上。
 */
'use strict'

const CLEAR_DELAY_MS = 200

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
} else {
  process.stderr.write('probe-keys-echo: stdin is not a TTY; raw mode unavailable, echoing in stream mode\n')
}
process.stdin.resume()

let clearTimer = null
process.stdin.on('data', (chunk) => {
  // 不设 setEncoding：按进程实际收到的字节取十六进制（非 UTF-8 的裸字节也要原样）
  const hex = Buffer.from(chunk).toString('hex')
  process.stdout.write(`HEX:${hex}\n`)
  if (clearTimer !== null) clearTimeout(clearTimer)
  clearTimer = setTimeout(() => {
    clearTimer = null
    process.stdout.write('\x1b[2J\x1b[H')
  }, CLEAR_DELAY_MS)
})
