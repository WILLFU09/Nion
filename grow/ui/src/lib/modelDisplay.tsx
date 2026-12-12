import React, { useId } from 'react';
import { Sparkles } from 'lucide-react';

/**
 * 将原始模型 ID（如 `gemini-4-neon`、`gpt-6.2-sol`、`claude-sonnet-4-6`）格式化为简洁可读名称。
 */
export function formatReadableModelId(rawId?: string | null): string {
  const id = (rawId ?? '').trim();
  if (!id || id === 'default') return '';
  if (/[A-Z]/.test(id) && id.includes(' ')) return id;
  if (/^gpt-/i.test(id)) return id.replace(/^gpt-/i, 'GPT-');
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^gpt$/i.test(part)) return 'GPT';
      if (/^[a-z]/.test(part)) return part[0]!.toUpperCase() + part.slice(1);
      return part;
    })
    .join(' ');
}

/**
 * 去掉「通道名 · 模型名」里的通道前缀（如 `Antigravity CLI · Gemini 4 Neon` -> `Gemini 4 Neon`），
 * 同时清理冷启动占位后缀 `(默认)` / `CLI`，让苹果玻璃胶囊始终一眼看清模型名。
 */
export function extractPureModelLabel(raw?: string | null, fallbackModelId?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return formatReadableModelId(fallbackModelId);
  const sepIdx = trimmed.indexOf('·');
  const candidate =
    sepIdx > 0 && sepIdx < trimmed.length - 1 ? trimmed.slice(sepIdx + 1).trim() : trimmed;
  if (!candidate || /\(默认\)$/.test(candidate)) {
    const readable = formatReadableModelId(fallbackModelId);
    if (readable) return readable;
    return candidate.replace(/\s*CLI\s*/gi, ' ').replace(/\s*\(默认\)\s*$/, '').trim();
  }
  return candidate;
}

export type ModelVendorFamily = 'gemini' | 'claude' | 'openai' | 'generic';

export function detectModelVendorFamily(
  label?: string | null,
  modelId?: string | null,
  providerId?: string | null
): ModelVendorFamily {
  const hay = `${label ?? ''} ${modelId ?? ''} ${providerId ?? ''}`.toLowerCase();
  if (/(gemini|nano-banana|imagen|neon|hydrogen|boron|helium)/.test(hay)) {
    return 'gemini';
  }
  if (/(claude|sonnet|opus|haiku|anthropic)/.test(hay)) {
    return 'claude';
  }
  if (/(gpt|openai|codex|\bo[134](?:-|\b)|chatgpt)/.test(hay)) {
    return 'openai';
  }
  return 'generic';
}

export interface ModelVendorGlyphProps {
  label?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  className?: string;
}

/**
 * 轻量 13px 厂商微标（Gemini 渐变四芒星 / Claude 陶土星芒 / OpenAI 旋环 / 通用星芒），
 * 直接嵌进内置 Apple Liquid Glass 胶囊，取代冗长的通道前缀文字。
 */
export function ModelVendorGlyph({
  label,
  modelId,
  providerId,
  className = 'h-3.5 w-3.5 shrink-0',
}: ModelVendorGlyphProps) {
  const gradId = useId();
  const vendor = detectModelVendorFamily(label, modelId, providerId);

  if (vendor === 'gemini') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={className}
      >
        <defs>
          <linearGradient id={gradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="55%" stopColor="#6B7BFF" />
            <stop offset="100%" stopColor="#22B8CF" />
          </linearGradient>
        </defs>
        <path
          d="M12 2C12.45 7.45 16.55 11.55 22 12C16.55 12.45 12.45 16.55 12 22C11.55 16.55 7.45 12.45 2 12C7.45 11.55 11.55 7.45 12 2Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    );
  }

  if (vendor === 'claude') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={className}
      >
        <path
          d="M12 3.2v17.6M4.4 7.6l15.2 8.8M19.6 7.6L4.4 16.4"
          stroke="#D97757"
          strokeWidth="2.15"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (vendor === 'openai') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={`${className} text-[var(--text-primary)] opacity-85`}
      >
        <circle cx="12" cy="12" r="8.25" />
        <path d="M8.4 10.4c1.2-2.1 6-2.1 7.2 0M8.4 13.6c1.2 2.1 6 2.1 7.2 0" />
      </svg>
    );
  }

  return <Sparkles aria-hidden="true" className={`${className} text-[var(--accent-blue)]`} />;
}
