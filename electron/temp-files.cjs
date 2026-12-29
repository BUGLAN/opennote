'use strict'

/**
 * 原子写用的临时文件：起名、登记「正在写」、清掉没人要的。
 *
 * 应用在写的途中被强制结束或断电，临时文件就留在笔记本里。打开笔记本时清掉它们。
 * 删的是用户磁盘上的文件，下面几条全部成立才删：
 *
 * 1. 名字是我们起的：`.<文件名>.<进程号><写入时间><6 位随机>.tmp`（都是 36 进制），
 *    而且名字里的写入时间和文件的修改时间对得上 —— 人起的名字凑不出这一条。
 * 2. 写它的进程已经不在了；是本进程的，就看它登没登记在写。
 * 3. 静置了一会儿：同一个文件夹可能在网盘上，另一台电脑正在写，它的进程号在这里查不到。
 *    写的过程中修改时间一直在变，写完立刻改名，所以静置的就是没人在写的。
 *
 * 只走真实的目录，不跟着符号链接（junction）出笔记本。
 */

const { lstat, readdir, realpath, rm } = require('node:fs/promises')
const path = require('node:path')

const TEMP_NAME = /^\..+\.([0-9a-z]{1,7})([0-9a-z]{8})[0-9a-z]{6}\.tmp$/
/** 名字里的写入时间和修改时间最多差这么多：大文件要写一会儿，有的磁盘按另一个时区记时间。 */
const TIME_TOLERANCE_MS = 60 * 60 * 1000
const SETTLED_AFTER_MS = 60 * 1000
/** 应用从不往里写、又可能非常大的目录。 */
const NEVER_WRITTEN = new Set(['.git', 'node_modules'])

/** 本进程正在写的临时文件名（名字带随机数，不用带目录）。 */
const writing = new Set()

/** 给 `destination` 起一个同目录的临时文件路径，登记为「正在写」；临时文件消失后调用 `release()`。 */
function claimTempPath(destination) {
  const random = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  const name = `.${path.basename(destination)}.${process.pid.toString(36)}${Date.now().toString(36)}${random}.tmp`
  writing.add(name)
  return { path: path.join(path.dirname(destination), name), release: () => writing.delete(name) }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0) // 信号 0 只查在不在，不会动它
    return true
  } catch (error) {
    // 没权限查的也是活着的；只有「没有这个进程」才算不在
    return error.code !== 'ESRCH'
  }
}

/** @returns {Promise<'keep' | 'unsettled' | 'abandoned'>} */
async function inspect(file, settledAfterMs) {
  const name = path.basename(file)
  const match = TEMP_NAME.exec(name)
  if (!match || writing.has(name)) return 'keep'
  const info = await lstat(file)
  const writtenAt = parseInt(match[2], 36)
  if (!info.isFile() || Math.abs(info.mtimeMs - writtenAt) > TIME_TOLERANCE_MS) return 'keep'
  const pid = parseInt(match[1], 36)
  if (pid !== process.pid && isProcessAlive(pid)) return 'keep'
  return Date.now() - Math.max(info.mtimeMs, writtenAt) < settledAfterMs ? 'unsettled' : 'abandoned'
}

/** 没人要的就删掉；还没静置够的返回 true。 */
async function removeIfAbandoned(file, settledAfterMs) {
  try {
    const state = await inspect(file, settledAfterMs)
    if (state === 'abandoned') await rm(file, { force: true })
    return state === 'unsettled'
  } catch (error) {
    // 列出来之后它被改名或删掉了
    if (error.code !== 'ENOENT') console.warn('[opennote] 上次没写完的临时文件删不掉', file, error)
    return false
  }
}

async function findTemps(root) {
  const found = []
  const dirs = [root]
  while (dirs.length > 0) {
    const dir = dirs.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[opennote] 清理临时文件时读不了目录', dir, error)
      continue
    }
    for (const entry of entries) {
      // 符号链接两样都不是，所以不会跟过去
      if (entry.isDirectory() && !NEVER_WRITTEN.has(entry.name)) dirs.push(path.join(dir, entry.name))
      else if (entry.isFile() && TEMP_NAME.test(entry.name)) found.push(path.join(dir, entry.name))
    }
  }
  return found
}

/**
 * 清掉 `root` 里上次没写完留下的临时文件。还没静置够的等够了再看一次，所以整个过程可能要一分钟，别等它。
 * 一个目录或文件出错不耽误其余的。
 */
async function removeAbandonedTemps(root, { settledAfterMs = SETTLED_AFTER_MS } = {}) {
  const unsettled = []
  // 笔记本本身可以在符号链接后面：那是用户选的
  for (const file of await findTemps(await realpath(root))) {
    if (await removeIfAbandoned(file, settledAfterMs)) unsettled.push(file)
  }
  if (unsettled.length === 0) return
  // unref：应用要退出时不为它多等
  await new Promise((resolve) => setTimeout(resolve, settledAfterMs).unref())
  for (const file of unsettled) await removeIfAbandoned(file, settledAfterMs)
}

module.exports = { claimTempPath, removeAbandonedTemps }
