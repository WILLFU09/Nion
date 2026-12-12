import type { BrainTokenUsage } from './types.ts';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const WORD_RE = /[A-Za-z0-9_]+/g;
const SYMBOL_RE = /[^\sA-Za-z0-9_\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * 精准本地 Token 估算器：
 * - 中日韩字符按 ~0.85 tokens/字
 * - 英文/数字/标识符按 ~1.3 tokens/词
 * - 代码标点符号按 ~0.5 tokens/符
 */
export function estimateTokens(text: string): number {
  const s = text?.trim();
  if (!s) return 0;
  const cjk = s.match(CJK_RE)?.length ?? 0;
  const words = s.match(WORD_RE)?.length ?? 0;
  const symbols = s.match(SYMBOL_RE)?.length ?? 0;
  const est = Math.ceil(cjk * 0.85 + words * 1.3 + symbols * 0.5);
  return Math.max(1, est);
}

export class UsageAccumulator {
  private inputTokens = 0;
  private outputTokens = 0;
  private totalTokens = 0;
  private cachedTokens = 0;
  private hasExact = false;

  addExact(part: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
  }): void {
    const inp = Math.max(0, Math.round(Number(part.inputTokens ?? 0) || 0));
    const out = Math.max(0, Math.round(Number(part.outputTokens ?? 0) || 0));
    const cached = Math.max(0, Math.round(Number(part.cachedTokens ?? 0) || 0));
    const tot = Math.max(inp + out, Math.round(Number(part.totalTokens ?? 0) || 0));
    if (inp === 0 && out === 0 && tot === 0 && cached === 0) return;
    this.inputTokens += inp;
    this.outputTokens += out;
    this.totalTokens += tot;
    this.cachedTokens += cached;
    this.hasExact = true;
  }

  finalize(fallbackInputText: string, fallbackOutputText: string): BrainTokenUsage {
    if (this.hasExact) {
      return {
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        totalTokens: Math.max(this.totalTokens, this.inputTokens + this.outputTokens),
        ...(this.cachedTokens > 0 ? { cachedTokens: this.cachedTokens } : {}),
        exact: true,
      };
    }
    const inputTokens = estimateTokens(fallbackInputText);
    const outputTokens = estimateTokens(fallbackOutputText);
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      exact: false,
    };
  }
}
