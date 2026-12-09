/**
 * 统一的错误描述：Error 取 message；带 cause 的 Error 附带底层原因，让诊断
 * 日志保留「fetch failed (ECONNREFUSED)」这类两层信息；非 Error 原样字符串化。
 *
 * 服务端 manager 与孤儿清扫共用这一个实现，避免同义函数两套措辞。
 */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.cause instanceof Error
    ? `${error.message} (${error.cause.message})`
    : error.message;
}
