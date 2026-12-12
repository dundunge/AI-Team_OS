// 统一的错误类型：code 给程序判断，message 是看板上直接显示的中文提示。
import { redact } from '../env.mjs';

export class SpeakError extends Error {
  constructor(code, message, extra = {}) {
    super(redact(message));
    this.code = code;
    Object.assign(this, extra);
  }
}

export const isAbort = e => e?.code === 'aborted';
