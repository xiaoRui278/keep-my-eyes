import type { BlinkConfig, BlinkQuality } from "./types";

/**
 * 纯函数分类（PRD 5.3 签名）。
 * coverageRatio：闭眼期最低 EAR 相对基线的覆盖比例（0~1）。
 */
export function classifyBlink(
  coverageRatio: number,
  closeDurationMs: number,
  config: BlinkConfig
): BlinkQuality {
  if (coverageRatio < config.completeCoverageRatio) return "incomplete";
  if (closeDurationMs < config.minCloseDurationMs) return "incomplete";
  return "complete";
}
