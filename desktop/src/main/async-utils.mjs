// 主进程共用的底层异步与原子写工具（收口多处重复实现，保持行为一致且可单测）。
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFile, rename, unlink } from 'node:fs/promises';

/**
 * 串行化异步操作队列：每个操作按入队顺序依次执行；
 * 单个操作抛错只会 reject 它自己的返回值，不会污染后续排队任务。
 */
export function createSerializer() {
  let queue = Promise.resolve();
  return function serialize(operation) {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
}

/**
 * 给任意 Promise 加超时保护，并在 settle 后确保清理 timer，避免句柄泄漏。
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string | (() => string)} [message='timeout']
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, message = 'timeout') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = globalThis.setTimeout(() => {
      const text = typeof message === 'function' ? message() : message;
      reject(new Error(text));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => globalThis.clearTimeout(timer));
}

/**
 * 原子写文件：先写同目录唯一临时文件再 rename 替换，失败时清理临时文件，
 * 避免固定 .tmp 文件名在并发写入时互相覆盖或残留。
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {{ encoding?: BufferEncoding }} [opts]
 */
export async function atomicWriteFile(file, data, { encoding = 'utf8' } = {}) {
  const abs = path.resolve(String(file));
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.fc-${randomUUID().slice(0, 8)}.tmp`);
  try {
    if (typeof data === 'string') await writeFile(tmp, data, encoding);
    else await writeFile(tmp, data);
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
