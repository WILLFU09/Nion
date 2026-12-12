import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  Cpu,
  Download,
  FileCode2,
  FileText,
  FolderSearch,
  ImageOff,
  Loader2,
  Sparkles,
  Terminal,
  Undo2,
  Users,
  Wand2,
  ZoomIn,
} from 'lucide-react';
import {
  GlassBadge,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  RailPanel,
} from '@/lib/glass';
import { fetchImageBlob } from '../lib/api';
import type {
  AgentProgressItem,
  BrainId,
  BuildPhase,
  ChatMessage,
  LightboxImageItem,
  MessageMetrics,
  RecallHit,
  TimelineSegment,
  ToolActivity,
} from '../lib/types';

/* ==================== 扩展换班元数据类型兼容 ==================== */

type ExtendedMessageMetrics = MessageMetrics & {
  fallbackFrom?: string;
  fallbackProviderName?: string;
};

type ExtendedChatMessage = ChatMessage & {
  fallbackFrom?: string;
};

const BRAIN_CHANNEL_LABELS: Record<BrainId, string> = {
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
};

/* ==================== 相对时间与耗时格式化 ==================== */

function formatRelativeTime(iso?: string): string {
  if (!iso) return '刚刚';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '刚刚';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDurationMs(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatNum(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US');
}

/* ==================== 安全图片工具与 Markdown 图像卡片 ==================== */

function isSafeImageSrc(src: string): boolean {
  const s = src.trim();
  return (
    s.startsWith('/api/blobs/') ||
    s.startsWith('data:image/') ||
    /^https?:\/\//i.test(s)
  );
}

function extractMarkdownImages(text: string): LightboxImageItem[] {
  const items: LightboxImageItem[] = [];
  const re = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const src = m[2].trim();
    if (isSafeImageSrc(src)) {
      items.push({ src, alt: m[1] || '图片', name: m[1] || undefined });
    }
  }
  return items;
}

function MarkdownImageCard({
  src,
  alt,
  onOpen,
}: {
  src: string;
  alt: string;
  onOpen: () => void;
}) {
  const [failed, setFailed] = useState(false);

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const filename = (alt || 'baijing-image').replace(/[\\/:*?"<>|]+/g, '_') + '.png';
    try {
      const blob = await fetchImageBlob(src);
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
    } catch {
      if (/^https?:\/\//i.test(src) && !src.startsWith(`${window.location.origin}/api/`)) {
        const a = document.createElement('a');
        a.href = src;
        a.download = filename;
        a.target = '_blank';
        a.rel = 'noreferrer';
        a.click();
      }
    }
  };

  if (failed) {
    return (
      <div className="my-2 inline-flex items-center gap-2 border border-rail bg-[var(--bg-subtle)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
        <ImageOff className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
        <span>图片暂时无法加载{alt ? `（${alt}）` : ''}</span>
      </div>
    );
  }

  return (
    <figure className="group relative my-2.5 inline-block max-w-full overflow-hidden rounded-2xl border border-rail bg-[var(--surface-card)] shadow-[var(--shadow-card)]">
      <img
        src={src}
        alt={alt || '回复中的图片'}
        loading="lazy"
        onClick={onOpen}
        onError={() => setFailed(true)}
        className="block max-h-[340px] max-w-full cursor-zoom-in object-contain transition-transform duration-200 group-hover:scale-[1.01]"
      />
      <div
        data-theme="dark"
        className="absolute top-2.5 right-2.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
      >
        <GlassButtonGroup size="sm" material="clear" aria-label="图片操作">
          <GlassButtonGroupItem onClick={onOpen} title="放大查看">
            <ZoomIn />
            <span>放大</span>
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem onClick={handleDownload} title="下载原图">
            <Download />
            <span>下载</span>
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      </div>
      {alt && alt !== '图片' && (
        <figcaption className="border-t border-rail bg-[var(--bg-canvas-subtle)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
          {alt}
        </figcaption>
      )}
    </figure>
  );
}

/* ==================== 轻量安全 Markdown 渲染 & Flexoki 纸墨暗色代码框 ==================== */

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {});
  };

  return (
    <div className="flexoki-code-surface my-2.5 overflow-hidden rounded-xl">
      <div
        data-theme="dark"
        className="flexoki-code-header flex items-center justify-between px-3.5 py-1.5 text-[11.5px]"
      >
        <span className="font-mono tracking-wide text-[var(--flexoki-400)]">
          {lang || 'text'}
        </span>
        <GlassButton
          size="sm"
          material="clear"
          pull={false}
          tempo="quick"
          icon={copied ? <Check className="text-[var(--flexoki-green-400)]" /> : <Copy />}
          iconPosition="start"
          onClick={handleCopy}
          className="!h-7 !px-2.5 !text-[11.5px]"
        >
          {copied ? '已复制' : '复制'}
        </GlassButton>
      </div>
      <pre className="flexoki-scroll selectable overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(
  text: string,
  onOpenImageSrc?: (src: string, alt: string) => void
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern =
    /(!\[[^\]]*\]\([^)\s]+\)|`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('![')) {
      const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
      if (imgMatch && isSafeImageSrc(imgMatch[2])) {
        const alt = imgMatch[1] || '图片';
        const src = imgMatch[2].trim();
        nodes.push(
          <span key={`img-${keyIdx++}`} className="my-1.5 block">
            <MarkdownImageCard
              src={src}
              alt={alt}
              onOpen={() => onOpenImageSrc?.(src, alt)}
            />
          </span>
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c-${keyIdx++}`}
          className="rounded-md border border-rail bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--text-primary)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`b-${keyIdx++}`} className="font-semibold">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push(
          <a
            key={`a-${keyIdx++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--accent-blue)] underline decoration-[var(--accent-blue-ring)] underline-offset-2 hover:decoration-[var(--accent-blue)]"
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function MarkdownBlocks({
  text,
  allImagesOverride,
  onOpenLightbox,
}: {
  text: string;
  allImagesOverride?: LightboxImageItem[];
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
}) {
  const localImages = useMemo(() => extractMarkdownImages(text), [text]);
  const gallery =
    allImagesOverride && allImagesOverride.length > 0 ? allImagesOverride : localImages;
  const handleOpenImageSrc = (src: string, alt: string) => {
    if (!onOpenLightbox) return;
    const idx = gallery.findIndex((it) => it.src === src);
    if (idx >= 0) onOpenLightbox(gallery, idx);
    else onOpenLightbox([{ src, alt }], 0);
  };

  const segments: Array<
    { kind: 'code'; lang: string; content: string } | { kind: 'text'; content: string }
  > = [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  let inFence = false;
  let fenceLang = '';
  let textBuf: string[] = [];
  let codeBuf: string[] = [];

  const flushText = () => {
    if (textBuf.length > 0) {
      segments.push({ kind: 'text', content: textBuf.join('\n') });
      textBuf = [];
    }
  };

  for (const line of rawLines) {
    if (!inFence) {
      const openMatch = /^```([^\n]*)$/.exec(line);
      if (openMatch && !openMatch[1].includes('```')) {
        flushText();
        inFence = true;
        fenceLang = openMatch[1].trim();
        codeBuf = [];
        continue;
      }
      textBuf.push(line);
    } else if (/^```\s*$/.test(line)) {
      segments.push({ kind: 'code', lang: fenceLang, content: codeBuf.join('\n') });
      inFence = false;
      fenceLang = '';
      codeBuf = [];
    } else {
      codeBuf.push(line);
    }
  }

  if (inFence) {
    segments.push({ kind: 'code', lang: fenceLang, content: codeBuf.join('\n') });
  } else {
    flushText();
  }

  return (
    <div className="selectable space-y-2 text-[14.5px] leading-[1.7] text-[var(--text-primary)]">
      {segments.map((seg, sIdx) => {
        if (seg.kind === 'code') {
          return <CodeBlock key={sIdx} lang={seg.lang} code={seg.content} />;
        }

        const lines = seg.content.split('\n');
        const blocks: React.ReactNode[] = [];
        let listBuffer: string[] = [];
        let listType: 'ul' | 'ol' | null = null;

        const flushList = (keyBase: string) => {
          if (!listBuffer.length || !listType) return;
          const Tag = listType;
          blocks.push(
            <Tag
              key={keyBase}
              className={
                listType === 'ul'
                  ? 'my-1.5 list-disc space-y-1 pl-5'
                  : 'my-1.5 list-decimal space-y-1 pl-5'
              }
            >
              {listBuffer.map((item, idx) => (
                <li key={idx}>{renderInline(item, handleOpenImageSrc)}</li>
              ))}
            </Tag>
          );
          listBuffer = [];
          listType = null;
        };

        lines.forEach((rawLine, lIdx) => {
          const line = rawLine.trimEnd();
          const trimmed = line.trim();
          const standaloneImg = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(trimmed);
          if (standaloneImg && isSafeImageSrc(standaloneImg[2])) {
            flushList(`l-${sIdx}-${lIdx}`);
            const alt = standaloneImg[1] || '图片';
            const src = standaloneImg[2].trim();
            blocks.push(
              <div key={`imgb-${sIdx}-${lIdx}`}>
                <MarkdownImageCard
                  src={src}
                  alt={alt}
                  onOpen={() => handleOpenImageSrc(src, alt)}
                />
              </div>
            );
            return;
          }

          const ulMatch = /^\s*[-*•]\s+(.*)$/.exec(line);
          const olMatch = /^\s*\d+\.\s+(.*)$/.exec(line);

          if (ulMatch) {
            if (listType && listType !== 'ul') flushList(`l-${sIdx}-${lIdx}`);
            listType = 'ul';
            listBuffer.push(ulMatch[1]);
            return;
          }
          if (olMatch) {
            if (listType && listType !== 'ol') flushList(`l-${sIdx}-${lIdx}`);
            listType = 'ol';
            listBuffer.push(olMatch[1]);
            return;
          }

          flushList(`l-${sIdx}-${lIdx}`);

          if (!trimmed) return;

          if (line.startsWith('### ')) {
            blocks.push(
              <h3
                key={`h3-${sIdx}-${lIdx}`}
                className="mt-3 text-[15px] font-semibold tracking-[-0.01em]"
              >
                {renderInline(line.slice(4), handleOpenImageSrc)}
              </h3>
            );
          } else if (line.startsWith('## ')) {
            blocks.push(
              <h2
                key={`h2-${sIdx}-${lIdx}`}
                className="mt-3 text-[16px] font-semibold tracking-[-0.012em]"
              >
                {renderInline(line.slice(3), handleOpenImageSrc)}
              </h2>
            );
          } else if (line.startsWith('# ')) {
            blocks.push(
              <h1
                key={`h1-${sIdx}-${lIdx}`}
                className="mt-3 text-[17.5px] font-semibold tracking-[-0.012em]"
              >
                {renderInline(line.slice(2), handleOpenImageSrc)}
              </h1>
            );
          } else if (line.startsWith('> ')) {
            blocks.push(
              <blockquote
                key={`q-${sIdx}-${lIdx}`}
                className="border-l-2 border-[var(--rail-color-strong)] pl-3 text-[var(--text-secondary)]"
              >
                {renderInline(line.slice(2), handleOpenImageSrc)}
              </blockquote>
            );
          } else {
            blocks.push(
              <p key={`p-${sIdx}-${lIdx}`} className="whitespace-pre-wrap">
                {renderInline(line, handleOpenImageSrc)}
              </p>
            );
          }
        });

        flushList(`l-end-${sIdx}`);
        return <React.Fragment key={sIdx}>{blocks}</React.Fragment>;
      })}
    </div>
  );
}

/* ==================== 记忆呼吸浮丸 ==================== */

function RecallBreathPill({ recalls }: { recalls: RecallHit[] }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="mb-2">
      <GlassButton
        size="sm"
        material="clear"
        pull={false}
        tempo="quick"
        icon={<Sparkles className="text-[var(--accent-blue)]" />}
        iconPosition="start"
        onClick={() => setExpanded((v) => !v)}
        className="!h-7 !px-3 !text-[11.5px]"
      >
        <span className="inline-flex items-center gap-1">
          <span className="tabular-nums">想起 {recalls.length} 条记忆</span>
          {expanded ? (
            <ChevronDown className="h-3 w-3 opacity-65" />
          ) : (
            <ChevronRight className="h-3 w-3 opacity-65" />
          )}
        </span>
      </GlassButton>

      {expanded && (
        <RailPanel
          rivets
          padded={false}
          className="mt-2"
          bodyClassName="space-y-1.5 p-3 text-[12px] text-[var(--text-secondary)]"
        >
          {recalls.map((hit, idx) => (
            <div
              key={hit.id ?? idx}
              className="selectable flex items-start gap-2 leading-relaxed"
            >
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-blue)]" />
              <span className="line-clamp-3">{hit.snippet}</span>
            </div>
          ))}
        </RailPanel>
      )}
    </div>
  );
}

/* ==================== Antigravity 工具名称 & 交错时间线归并 ==================== */

type ToolSegment = Extract<TimelineSegment, { kind: 'tool' }>;

function extractBasename(raw?: string): string {
  if (!raw) return '';
  const clean = raw.replace(/\\/g, '/').trim();
  if (!clean) return '';
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function extractTargetFromInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const pathKeys = ['path', 'filePath', 'file_path', 'Path', 'TargetFile', 'file', 'filename'];
  for (const k of pathKeys) {
    if (typeof rec[k] === 'string' && rec[k]) {
      return String(rec[k]).replace(/\\/g, '/');
    }
  }
  const cmdKeys = ['command', 'CommandLine', 'cmd'];
  for (const k of cmdKeys) {
    if (typeof rec[k] === 'string' && rec[k]) {
      return String(rec[k]).trim();
    }
  }
  return '';
}

function getToolTargetPath(tool: Pick<ToolSegment, 'targetFile' | 'input' | 'summary'>): string {
  if (tool.targetFile?.trim()) return tool.targetFile.trim();
  const fromIn = extractTargetFromInput(tool.input);
  if (fromIn) return fromIn;
  if (tool.summary) {
    const pathMatch = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})/.exec(tool.summary);
    if (pathMatch) return pathMatch[1];
  }
  return '';
}

function getFileExtBadge(filename: string): string {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(filename);
  if (!m) return 'FILE';
  return m[1].toUpperCase().slice(0, 4);
}

function isReadOnlyExplorationTool(name: string): boolean {
  const n = name.toLowerCase();
  return (
    n.includes('read') ||
    n.includes('view_file') ||
    n.includes('list') ||
    n.includes('glob') ||
    n.includes('find') ||
    n.includes('grep') ||
    n.includes('search')
  );
}

function isEditTool(name: string): boolean {
  const n = name.toLowerCase();
  return (
    n.includes('write') ||
    n.includes('edit') ||
    n.includes('patch') ||
    n.includes('replace') ||
    n.includes('create_file')
  );
}

function isCommandTool(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes('command') || n.includes('shell') || n.includes('bash') || n.includes('exec');
}

export function formatFriendlyToolLabel(tool: ToolActivity): string {
  const n = tool.name.toLowerCase();
  const running = tool.status === 'running';
  const failed = tool.status === 'error';
  const target = extractBasename(getToolTargetPath(tool));

  if (n.includes('read') || n.includes('view_file')) {
    const label = target || '文件';
    return running ? `正在读取 ${label}…` : failed ? `读取 ${label} 失败` : `已读取 ${label}`;
  }
  if (n.includes('write') || n.includes('create_file')) {
    const label = target || '文件';
    return running ? `正在写入 ${label}…` : failed ? `写入 ${label} 失败` : `已写入 ${label}`;
  }
  if (n.includes('edit') || n.includes('patch') || n.includes('replace')) {
    const label = target || '文件';
    return running ? `正在编辑 ${label}…` : failed ? `编辑 ${label} 失败` : `已编辑 ${label}`;
  }
  if (n.includes('list') || n.includes('glob') || n.includes('find')) {
    return running ? '正在查看文件列表…' : failed ? '查看目录失败' : '已查看文件列表';
  }
  if (n.includes('grep') || n.includes('search')) {
    return running ? '正在检索内容…' : failed ? '检索失败' : '已完成检索';
  }
  if (isCommandTool(n)) {
    return running ? '正在执行命令…' : failed ? '执行命令失败' : '已执行命令';
  }
  if (tool.summary && tool.summary.trim()) return tool.summary.trim();
  return running ? `正在处理 ${tool.name}…` : failed ? `${tool.name} 失败` : `已完成 ${tool.name}`;
}

type RenderableTimelineBlock =
  | { kind: 'thought'; id: string; text: string; durationMs?: number; startedAt?: number }
  | { kind: 'read_group'; id: string; items: ToolSegment[] }
  | { kind: 'tool_single'; id: string; tool: ToolSegment }
  | { kind: 'text'; id: string; text: string };

function coalesceTimeline(segments: TimelineSegment[]): RenderableTimelineBlock[] {
  const blocks: RenderableTimelineBlock[] = [];
  let readBuf: ToolSegment[] = [];

  const flushReads = () => {
    if (readBuf.length === 0) return;
    blocks.push({
      kind: 'read_group',
      id: `rg_${readBuf[0].id}_${readBuf.length}`,
      items: readBuf,
    });
    readBuf = [];
  };

  segments.forEach((seg, idx) => {
    if (seg.kind === 'tool' && isReadOnlyExplorationTool(seg.name)) {
      readBuf.push(seg);
      return;
    }
    flushReads();
    if (seg.kind === 'thought') {
      blocks.push({
        kind: 'thought',
        id: seg.id || `th_${idx}`,
        text: seg.text,
        durationMs: seg.durationMs,
        startedAt: seg.startedAt,
      });
    } else if (seg.kind === 'tool') {
      blocks.push({ kind: 'tool_single', id: seg.id || `ts_${idx}`, tool: seg });
    } else if (seg.kind === 'text' && seg.text.trim().length > 0) {
      blocks.push({ kind: 'text', id: seg.id || `tx_${idx}`, text: seg.text });
    }
  });

  flushReads();
  return blocks;
}

function buildEffectiveTimeline(msg: ChatMessage): TimelineSegment[] {
  if (msg.timeline && msg.timeline.length > 0) return msg.timeline;
  const fallback: TimelineSegment[] = [];
  if (msg.thoughts && msg.thoughts.trim()) {
    fallback.push({
      kind: 'thought',
      id: 'legacy_thought',
      text: msg.thoughts,
      startedAt: msg.thoughtStartedAt,
      durationMs:
        typeof msg.thoughtDurationSec === 'number' ? msg.thoughtDurationSec * 1000 : undefined,
    });
  }
  if (msg.tools && msg.tools.length > 0) {
    for (const t of msg.tools) {
      fallback.push({
        kind: 'tool',
        id: t.id,
        name: t.name,
        status: t.status,
        summary: t.summary,
        targetFile: t.targetFile,
        addedLines: t.addedLines,
        removedLines: t.removedLines,
        input: t.input,
        durationMs: t.durationMs,
        startedAt: t.startedAt,
      });
    }
  }
  if (msg.content && msg.content.trim()) {
    fallback.push({ kind: 'text', id: 'legacy_text', text: msg.content });
  }
  return fallback;
}

/* ==================== 思考折叠条（精密轨道呼吸胶囊） ==================== */

function ThoughtTimelineRow({
  text,
  durationMs,
  startedAt,
  isLive,
}: {
  text: string;
  durationMs?: number;
  startedAt?: number;
  isLive: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [liveSec, setLiveSec] = useState(() =>
    startedAt ? Math.max(1, Math.round((Date.now() - startedAt) / 1000)) : 1
  );

  useEffect(() => {
    if (!isLive) return;
    const base = startedAt ?? Date.now();
    const tick = () => setLiveSec(Math.max(1, Math.round((Date.now() - base) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [isLive, startedAt]);

  const sec =
    typeof durationMs === 'number' && durationMs > 0
      ? Math.max(1, Math.round(durationMs / 1000))
      : 0;
  const label = isLive ? `思考中 ${liveSec}s` : sec > 0 ? `已思考 ${sec}s` : '已思考';

  return (
    <div className="my-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-rail bg-[var(--rail-surface-bg)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--rail-color-strong)] hover:text-[var(--text-primary)]"
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            isLive ? 'stream-dot bg-[var(--accent-blue)]' : 'bg-[var(--text-tertiary)]'
          }`}
        />
        <span className="tabular-nums font-medium">{label}</span>
        {open || isLive ? (
          <ChevronDown className="h-3.5 w-3.5 opacity-70" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 opacity-70" />
        )}
      </button>
      {open && (
        <div className="selectable mt-1.5 ml-2.5 border-l border-[var(--rail-color-strong)] pl-3.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
          {text}
        </div>
      )}
    </div>
  );
}

/* ==================== 连续只读探查工具智能折叠胶囊 ==================== */

function ReadGroupRow({ items }: { items: ToolSegment[] }) {
  const runningItem = [...items].reverse().find((it) => it.status === 'running');
  const isRunning = Boolean(runningItem);
  const [expanded, setExpanded] = useState(false);
  const [liveSec, setLiveSec] = useState(1);

  useEffect(() => {
    if (!isRunning) return;
    const base = runningItem?.startedAt ?? Date.now();
    const tick = () => setLiveSec(Math.max(1, Math.round((Date.now() - base) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [isRunning, runningItem?.startedAt]);

  const uniqueFiles = useMemo(() => {
    const names: string[] = [];
    for (const it of items) {
      const f = extractBasename(getToolTargetPath(it));
      if (f && !names.includes(f)) names.push(f);
    }
    return names;
  }, [items]);

  const activeName = runningItem ? extractBasename(getToolTargetPath(runningItem)) : '';
  const singleName = uniqueFiles[0] || '';

  const headerLabel = isRunning
    ? activeName
      ? `正在读取 ${activeName} ${liveSec}s`
      : `正在分析文件 ${liveSec}s`
    : items.length === 1
      ? singleName
        ? `已读取 ${singleName}`
        : formatFriendlyToolLabel(items[0])
      : `已分析 ${items.length} 个文件`;

  const showTree = isRunning || expanded;

  return (
    <div className="my-1.5" data-timeline-read-group="true">
      <button
        type="button"
        aria-expanded={showTree}
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-rail bg-[var(--rail-surface-bg)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--rail-color-strong)] hover:text-[var(--text-primary)]"
      >
        {isRunning ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent-blue)]" />
        ) : (
          <FolderSearch className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
        )}
        <span className="tabular-nums font-medium">{headerLabel}</span>
        {showTree ? (
          <ChevronDown className="h-3.5 w-3.5 opacity-70" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 opacity-70" />
        )}
      </button>

      {showTree && (
        <div className="mt-1.5 ml-2.5 space-y-1 border-l border-[var(--rail-color-strong)] pl-3 text-[12px]">
          {items.map((it) => {
            const fullPath = getToolTargetPath(it);
            const name = extractBasename(fullPath) || formatFriendlyToolLabel(it);
            const ext = fullPath ? getFileExtBadge(name) : 'INFO';
            const dur = formatDurationMs(it.durationMs);
            return (
              <div key={it.id} className="flex items-center justify-between gap-2 py-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 border border-rail bg-[var(--bg-subtle)] px-1.5 py-[1px] font-mono text-[9.5px] font-semibold text-[var(--text-secondary)]">
                    {ext}
                  </span>
                  <span
                    className="truncate font-mono text-[12px] text-[var(--text-secondary)]"
                    title={fullPath || name}
                  >
                    {name}
                  </span>
                </div>
                <span className="tabular-nums shrink-0 text-[11px] text-[var(--text-tertiary)]">
                  {it.status === 'running' ? (
                    <span className="stream-dot text-[var(--accent-blue)]">运行中…</span>
                  ) : it.status === 'error' ? (
                    <span className="text-[var(--status-danger)]">失败</span>
                  ) : (
                    dur
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ==================== 文件编辑 / 命令单行工具调用胶囊 ==================== */

function parseDiffCounts(tool: ToolSegment): { added?: number; removed?: number } {
  if (typeof tool.addedLines === 'number' || typeof tool.removedLines === 'number') {
    return { added: tool.addedLines, removed: tool.removedLines };
  }
  if (tool.summary) {
    const m = /\+(\d+)\s+-(\d+)/.exec(tool.summary);
    if (m) return { added: Number(m[1]), removed: Number(m[2]) };
  }
  return {};
}

function SingleToolTimelineRow({ tool }: { tool: ToolSegment }) {
  const [expanded, setExpanded] = useState(false);
  const targetPath = getToolTargetPath(tool);
  const shortTarget = extractBasename(targetPath);
  const isEdit = isEditTool(tool.name);
  const isCmd = isCommandTool(tool.name);
  const { added, removed } = isEdit ? parseDiffCounts(tool) : {};
  const dur = formatDurationMs(tool.durationMs);

  const label = isEdit
    ? tool.status === 'running'
      ? `正在编辑 ${shortTarget || '文件'}…`
      : tool.status === 'error'
        ? `编辑 ${shortTarget || '文件'} 失败`
        : `已编辑 ${targetPath || shortTarget || '文件'}`
    : isCmd
      ? tool.status === 'running'
        ? '正在执行命令…'
        : tool.status === 'error'
          ? '执行命令失败'
          : '已执行命令'
      : formatFriendlyToolLabel(tool);

  const detailText = tool.summary || targetPath || '';

  return (
    <div className="my-1.5" data-timeline-tool-row="true">
      <button
        type="button"
        disabled={!detailText}
        aria-expanded={expanded}
        onClick={() => detailText && setExpanded((v) => !v)}
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-rail bg-[var(--rail-surface-bg)] px-2.5 py-1 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--rail-color-strong)] hover:text-[var(--text-primary)] disabled:cursor-default"
      >
        {tool.status === 'running' ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent-blue)]" />
        ) : isCmd ? (
          <Terminal className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
        ) : isEdit ? (
          <FileCode2 className="h-3 w-3 shrink-0 text-[var(--accent-blue)]" />
        ) : null}
        <span className="truncate font-medium">{label}</span>
        {isEdit && (typeof added === 'number' || typeof removed === 'number') && (
          <span className="tabular-nums inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-1.5 py-[1px] font-mono text-[10.5px]">
            {typeof added === 'number' && (
              <span className="text-[var(--status-ok)]">+{added}</span>
            )}
            {typeof removed === 'number' && (
              <span className="text-[var(--status-danger)]">-{removed}</span>
            )}
          </span>
        )}
        {dur && tool.status !== 'running' && (
          <span className="tabular-nums shrink-0 text-[11px] text-[var(--text-tertiary)]">
            {dur}
          </span>
        )}
        {detailText &&
          (expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          ))}
      </button>

      {expanded && detailText && (
        <div
          className={
            isCmd
              ? 'flexoki-code-surface flexoki-scroll selectable mt-1.5 ml-2.5 overflow-x-auto rounded-lg px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap'
              : 'selectable mt-1.5 ml-2.5 border-l border-[var(--rail-color-strong)] pl-3 font-mono text-[11.5px] whitespace-pre-wrap text-[var(--text-secondary)]'
          }
        >
          {detailText}
        </div>
      )}
    </div>
  );
}

/* ==================== 多阶段 Checklist 画廊轨道卡（多 Agent 会诊 / 编译自愈） ==================== */

function shortModelLabel(model: string): string {
  if (!model) return '默认模型';
  if (model.includes('claude-opus-5-5')) return 'Claude Opus 5.5';
  if (model.includes('claude-sonnet-5-5')) return 'Claude Sonnet 5.5';
  if (model.includes('gemini-4-neon')) return 'Gemini 4 Neon';
  if (model.includes('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen';
  return model;
}

function StepChecklistCard({
  reports,
  buildPhase,
  buildDurationMs,
  healAttempt,
  buildNote,
  streaming,
  onOpenLightbox,
}: {
  reports?: AgentProgressItem[];
  buildPhase: BuildPhase;
  buildDurationMs?: number | null;
  healAttempt?: number;
  buildNote?: string;
  streaming?: boolean;
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
}) {
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({});
  const hasReports = Boolean(reports && reports.length > 0);
  const showBuildRow =
    (streaming &&
      (buildPhase === 'building' || buildPhase === 'healing' || buildPhase === 'ok')) ||
    Boolean(buildNote);

  if (!hasReports && !showBuildRow) return null;

  const doneExperts = (reports ?? []).filter((r) => r.status !== 'running').length;

  return (
    <RailPanel
      rivets
      padded={false}
      className="my-2.5"
      header={
        hasReports ? (
          <div className="flex items-center justify-between text-[11.5px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <Users className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
              <span>多 Agent 并行会诊</span>
            </span>
            <GlassBadge
              className={
                doneExperts === reports!.length ? 'w-24 bg-emerald-600' : 'w-24 bg-[#007AFF]'
              }
            >
              {doneExperts === reports!.length
                ? `${reports!.length} 位已完成`
                : `会诊 ${doneExperts}/${reports!.length}`}
            </GlassBadge>
          </div>
        ) : undefined
      }
      bodyClassName="space-y-1 p-2.5"
    >
      {(reports ?? []).map((rep) => {
        const expanded = Boolean(openIds[rep.agentId]);
        const hasBody = Boolean((rep.output && rep.output.trim()) || rep.error);
        const secStr = formatDurationMs(rep.elapsedMs);
        return (
          <div
            key={rep.agentId}
            className="border border-transparent transition-colors hover:border-rail hover:bg-[var(--bg-hover)]"
          >
            <button
              type="button"
              disabled={!hasBody}
              onClick={() =>
                hasBody && setOpenIds((p) => ({ ...p, [rep.agentId]: !p[rep.agentId] }))
              }
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-[12.5px] disabled:cursor-default"
            >
              <div className="flex min-w-0 items-center gap-2">
                {rep.status === 'running' ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-blue)]" />
                ) : rep.status === 'error' ? (
                  <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                )}
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {rep.name}
                </span>
                <span className="truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">
                  {shortModelLabel(rep.model)}
                </span>
              </div>
              <div className="tabular-nums flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-tertiary)]">
                <span>
                  {rep.status === 'running'
                    ? '分析中…'
                    : rep.status === 'error'
                      ? '未完成'
                      : secStr || '已完成'}
                </span>
                {hasBody &&
                  (expanded ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  ))}
              </div>
            </button>

            {expanded && hasBody && (
              <div className="mx-2 mb-2 border border-rail bg-[var(--surface-card)] px-3 py-2 text-[12.5px]">
                {rep.error ? (
                  <p className="text-[var(--status-danger)]">{rep.error}</p>
                ) : (
                  <MarkdownBlocks text={rep.output || ''} onOpenLightbox={onOpenLightbox} />
                )}
              </div>
            )}
          </div>
        );
      })}

      {showBuildRow && (
        <div className="flex items-center justify-between gap-2 px-2 py-1 text-[12px]">
          <div className="flex items-center gap-2">
            {streaming && (buildPhase === 'building' || buildPhase === 'healing') ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-blue)]" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
            )}
            <span className="text-[var(--text-primary)]">
              {streaming && buildPhase === 'healing'
                ? `自动修复并重新编译${healAttempt && healAttempt > 1 ? `（第 ${healAttempt} 次）` : ''}`
                : streaming && buildPhase === 'building'
                  ? '画布影子编译校验'
                  : buildNote ||
                    `画布编译校验通过${typeof buildDurationMs === 'number' ? ` · ${buildDurationMs}ms` : ''}`}
            </span>
          </div>
          <span className="tabular-nums text-[11px] text-[var(--text-tertiary)]">
            {streaming && buildPhase === 'building'
              ? '60%'
              : streaming && buildPhase === 'healing'
                ? '50%'
                : '100%'}
          </span>
        </div>
      )}
    </RailPanel>
  );
}

/* ==================== 响应指标徽章栏（通道名 + Token 统计 + 多油箱自动换班 GlassBadge） ==================== */

function MetricsFooterBar({
  metrics,
  fallbackFromOverride,
  copyText,
}: {
  metrics?: ExtendedMessageMetrics;
  fallbackFromOverride?: string;
  copyText: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!copyText) return;
    navigator.clipboard
      ?.writeText(copyText)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  if (!metrics && !copyText && !fallbackFromOverride) return null;

  const prefix = metrics && !metrics.exactTokens ? '~' : '';
  const totalSec = metrics ? formatDurationMs(metrics.totalMs) : '';
  const ttftSec = metrics?.ttftMs ? formatDurationMs(metrics.ttftMs) : '';

  const channelLabel = useMemo(() => {
    if (!metrics) return '';
    const provider = metrics.providerName?.trim() || '';
    const brainName = metrics.brain ? BRAIN_CHANNEL_LABELS[metrics.brain] : '';
    const modelName = metrics.model ? shortModelLabel(metrics.model) : '';
    const head = provider || brainName;
    if (head && modelName && !modelName.toLowerCase().includes(head.toLowerCase())) {
      return `${head} · ${modelName}`;
    }
    return modelName || head;
  }, [metrics]);

  const fallbackSource =
    metrics?.fallbackFrom?.trim() ||
    metrics?.fallbackProviderName?.trim() ||
    fallbackFromOverride?.trim() ||
    '';

  return (
    <div
      data-message-metrics="true"
      className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-rail pt-2 text-[11px] text-[var(--text-tertiary)]"
    >
      <div className="tabular-nums flex flex-wrap items-center gap-2">
        {channelLabel && (
          <span className="inline-flex items-center gap-1 rounded-full border border-rail bg-[var(--rail-surface-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
            <Cpu className="h-2.5 w-2.5 text-[var(--accent-blue)]" />
            <span>{channelLabel}</span>
          </span>
        )}

        {fallbackSource && (
          <GlassBadge className="w-28 bg-amber-600">
            {`换班自 ${fallbackSource}`}
          </GlassBadge>
        )}

        {metrics && (
          <span className="tabular-nums inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {totalSec && (
              <span>
                用时 {totalSec}
                {ttftSec ? `（首字 ${ttftSec}）` : ''}
              </span>
            )}
            {metrics.totalTokens > 0 && (
              <>
                {totalSec && <span>·</span>}
                <span>
                  输入 {prefix}
                  {formatNum(metrics.inputTokens)} / 输出 {prefix}
                  {formatNum(metrics.outputTokens)} · 共 {prefix}
                  {formatNum(metrics.totalTokens)} tokens
                </span>
              </>
            )}
          </span>
        )}
      </div>

      {copyText && (
        <GlassButton
          size="sm"
          material="clear"
          pull={false}
          tempo="quick"
          icon={copied ? <Check className="text-[var(--status-ok)]" /> : <Copy />}
          iconPosition="start"
          aria-label="复制本条回复"
          title="复制本条回复"
          onClick={handleCopy}
          className="!h-6 !px-2.5 !text-[11px]"
        >
          {copied ? '已复制' : '复制'}
        </GlassButton>
      )}
    </div>
  );
}

/* ==================== 单条消息渲染隔离 ==================== */

const MessageItem = React.memo(function MessageItem({
  msg,
  buildPhase,
  buildDurationMs,
  healAttempt,
  isReverting,
  onRevertMessage,
  onOpenLightbox,
}: {
  msg: ExtendedChatMessage;
  buildPhase: BuildPhase;
  buildDurationMs?: number | null;
  healAttempt?: number;
  isReverting?: boolean;
  onRevertMessage?: (msg: ChatMessage, restoreCode: boolean) => void;
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
}) {
  const [userCopied, setUserCopied] = useState(false);
  const [confirmRevertOpen, setConfirmRevertOpen] = useState(false);

  useEffect(() => {
    if (!isReverting) return;
    setConfirmRevertOpen(true);
  }, [isReverting]);

  if (msg.role === 'user') {
    const allAtts = msg.attachments ?? [];
    const imageAtts = allAtts.filter((a) => a.kind === 'image' && (a.url || a.dataUrl));
    const fileAtts = allAtts.filter((a) => !(a.kind === 'image' && (a.url || a.dataUrl)));
    const lightboxItems: LightboxImageItem[] = imageAtts.map((a) => ({
      src: a.url || a.dataUrl || '',
      alt: a.name,
      name: a.name,
    }));
    const canRevert = Boolean(onRevertMessage && msg.id && !msg.id.startsWith('tmp_user_'));

    const handleCopyUser = () => {
      if (!msg.content) return;
      navigator.clipboard
        ?.writeText(msg.content)
        .then(() => {
          setUserCopied(true);
          window.setTimeout(() => setUserCopied(false), 1200);
        })
        .catch(() => {});
    };

    return (
      <div className="msg-enter group/user flex flex-col items-end">
        <div className="max-w-[85%] space-y-2">
          {(msg.pointTarget || fileAtts.length > 0) && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {msg.pointTarget && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-blue-ring)] bg-[var(--accent-blue-soft)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--accent-blue)]">
                  <Wand2 className="h-3 w-3" />@{msg.pointTarget.title}
                </span>
              )}
              {fileAtts.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-rail bg-[var(--surface-card)] px-2.5 py-0.5 text-[11.5px] text-[var(--text-secondary)]"
                >
                  <FileText className="h-3 w-3" />
                  <span className="max-w-[160px] truncate">{att.name}</span>
                </span>
              ))}
            </div>
          )}

          {imageAtts.length > 0 && (
            <div
              className={`ml-auto ${
                imageAtts.length === 1
                  ? 'w-fit'
                  : imageAtts.length === 2
                    ? 'grid w-fit grid-cols-2 gap-1.5'
                    : 'grid max-w-[340px] grid-cols-3 gap-1.5'
              }`}
            >
              {imageAtts.map((att, idx) => {
                const src = att.url || att.dataUrl || '';
                return (
                  <button
                    key={att.id}
                    type="button"
                    onClick={() => onOpenLightbox?.(lightboxItems, idx)}
                    title={`点击放大：${att.name}`}
                    className="group relative block cursor-pointer overflow-hidden rounded-2xl border border-rail bg-[var(--surface-card)] shadow-[var(--shadow-card)] focus:outline-none"
                  >
                    <img
                      src={src}
                      alt={att.name}
                      loading="lazy"
                      className={
                        imageAtts.length === 1
                          ? 'block max-h-[240px] max-w-[300px] cursor-zoom-in object-cover transition-transform duration-200 group-hover:scale-[1.02]'
                          : 'block h-26 w-26 cursor-zoom-in object-cover transition-transform duration-200 group-hover:scale-[1.03]'
                      }
                    />
                    <span className="pointer-events-none absolute right-2 bottom-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:opacity-100">
                      <ZoomIn className="h-3.5 w-3.5" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {msg.content && (
            <div className="selectable ml-auto w-fit whitespace-pre-wrap rounded-[20px] rounded-br-[6px] border border-rail bg-[var(--surface-secondary)] px-4 py-2.5 text-[14.5px] leading-[1.6] text-[var(--text-primary)]">
              {msg.content}
            </div>
          )}
        </div>

        {/* 用户气泡底部精密微控栏：相对时间 · 液态玻璃复制与快照回退按钮组 */}
        <div
          data-user-microbar="true"
          className="mt-1.5 flex items-center justify-end gap-2 pr-0.5 text-[11px] text-[var(--text-tertiary)]"
        >
          <span className="tabular-nums">{formatRelativeTime(msg.createdAt)}</span>
          {(msg.content || onRevertMessage) && (
            <GlassButtonGroup size="sm" material="clear" aria-label="用户消息操作">
              {msg.content && (
                <GlassButtonGroupItem
                  onClick={handleCopyUser}
                  title="复制此条消息"
                  aria-label="复制此条消息"
                  className="!h-6 !min-w-6 !px-2"
                >
                  {userCopied ? (
                    <Check className="text-[var(--status-ok)]" />
                  ) : (
                    <Copy />
                  )}
                </GlassButtonGroupItem>
              )}
              {msg.content && onRevertMessage && <GlassButtonGroupSeparator />}
              {onRevertMessage && (
                <GlassButtonGroupItem
                  data-revert-trigger="true"
                  disabled={!canRevert || isReverting}
                  onClick={() => setConfirmRevertOpen((v) => !v)}
                  title={canRevert ? '回退到此步重改重发' : '正在保存快照…'}
                  aria-label="回退到此步重改重发"
                  className={`!h-6 !min-w-6 !px-2 ${
                    confirmRevertOpen ? 'text-[var(--accent-blue)]' : ''
                  }`}
                >
                  <Undo2 />
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
          )}
        </div>

        {/* 就地精密轨道快照回退确认面板（零 window.confirm） */}
        {confirmRevertOpen && onRevertMessage && (
          <RailPanel
            rivets
            padded={false}
            className="mt-2 max-w-[92%]"
            bodyClassName="flex flex-wrap items-center justify-end gap-2 px-3 py-2 text-[11.5px]"
          >
            <span className="text-[var(--text-secondary)]">
              {msg.snapshotId
                ? '回退到此步并还原当时画布代码？'
                : '撤回此步及后续对话重新编辑？'}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {msg.snapshotId ? (
                <>
                  <GlassButton
                    size="sm"
                    material="tinted"
                    disabled={isReverting}
                    className="!h-7 bg-neutral-900 !px-3 !text-[11.5px] text-white dark:bg-white dark:text-neutral-900"
                    onClick={() => {
                      setConfirmRevertOpen(false);
                      onRevertMessage(msg, true);
                    }}
                  >
                    {isReverting ? '回退中…' : '回退代码与对话'}
                  </GlassButton>
                  <GlassButton
                    size="sm"
                    material="clear"
                    disabled={isReverting}
                    className="!h-7 !px-3 !text-[11.5px]"
                    onClick={() => {
                      setConfirmRevertOpen(false);
                      onRevertMessage(msg, false);
                    }}
                  >
                    仅撤回对话
                  </GlassButton>
                </>
              ) : (
                <GlassButton
                  size="sm"
                  material="tinted"
                  disabled={isReverting}
                  className="!h-7 bg-neutral-900 !px-3 !text-[11.5px] text-white dark:bg-white dark:text-neutral-900"
                  onClick={() => {
                    setConfirmRevertOpen(false);
                    onRevertMessage(msg, false);
                  }}
                >
                  {isReverting ? '撤回中…' : '撤回并重改'}
                </GlassButton>
              )}
              <GlassButton
                size="sm"
                material="clear"
                disabled={isReverting}
                className="!h-7 !px-2.5 !text-[11.5px]"
                onClick={() => setConfirmRevertOpen(false)}
              >
                取消
              </GlassButton>
            </div>
          </RailPanel>
        )}
      </div>
    );
  }

  const rawTimeline = useMemo(() => buildEffectiveTimeline(msg), [msg]);
  const blocks = useMemo(() => coalesceTimeline(rawTimeline), [rawTimeline]);
  const fullGallery = useMemo(() => extractMarkdownImages(msg.content || ''), [msg.content]);

  const hasVisibleBody =
    blocks.length > 0 || Boolean(msg.agentReports && msg.agentReports.length > 0);
  const statusNote =
    msg.streaming && !hasVisibleBody
      ? buildPhase === 'healing'
        ? '正在自动修复界面…'
        : buildPhase === 'building'
          ? '正在编译校验…'
          : '思考中…'
      : null;

  return (
    <div className="msg-enter w-full">
      {msg.recalls && msg.recalls.length > 0 && <RecallBreathPill recalls={msg.recalls} />}

      <StepChecklistCard
        reports={msg.agentReports}
        buildPhase={buildPhase}
        buildDurationMs={buildDurationMs}
        healAttempt={healAttempt}
        buildNote={msg.buildNote}
        streaming={msg.streaming}
        onOpenLightbox={onOpenLightbox}
      />

      {/* Antigravity 交错式垂直时间线：文字 ↔ 折叠工具组 ↔ 思考 ↔ 文件编辑 */}
      <div className="space-y-1.5">
        {blocks.map((blk, idx) => {
          const isLastBlock = idx === blocks.length - 1;
          if (blk.kind === 'thought') {
            return (
              <ThoughtTimelineRow
                key={blk.id}
                text={blk.text}
                durationMs={blk.durationMs}
                startedAt={blk.startedAt}
                isLive={Boolean(msg.streaming && isLastBlock && !blk.durationMs)}
              />
            );
          }
          if (blk.kind === 'read_group') {
            return <ReadGroupRow key={blk.id} items={blk.items} />;
          }
          if (blk.kind === 'tool_single') {
            return <SingleToolTimelineRow key={blk.id} tool={blk.tool} />;
          }
          return (
            <div key={blk.id} className="py-0.5">
              <MarkdownBlocks
                text={blk.text}
                allImagesOverride={fullGallery}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          );
        })}
      </div>

      {statusNote && (
        <div className="inline-flex items-center gap-2 py-1 text-[13px] text-[var(--text-secondary)]">
          <span className="stream-dot h-2 w-2 rounded-full bg-[var(--accent-blue)]" />
          <span>{statusNote}</span>
        </div>
      )}

      {msg.error && (
        <p className="mt-2 border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--status-danger)]">
          {msg.error}
        </p>
      )}

      {!msg.streaming && (
        <MetricsFooterBar
          metrics={msg.metrics as ExtendedMessageMetrics | undefined}
          fallbackFromOverride={msg.fallbackFrom}
          copyText={msg.content || ''}
        />
      )}
    </div>
  );
});

/* ==================== 主对话流（80px 智能防回拉） ==================== */

export interface MessageStreamProps {
  messages: ChatMessage[];
  buildPhase: BuildPhase;
  buildDurationMs?: number | null;
  healAttempt?: number;
  compact?: boolean;
  revertingMessageId?: string | null;
  onRevertMessage?: (msg: ChatMessage, restoreCode: boolean) => void;
  onOpenLightbox?: (images: LightboxImageItem[], startIndex: number) => void;
}

export function MessageStream({
  messages,
  buildPhase,
  buildDurationMs,
  healAttempt,
  compact = false,
  revertingMessageId,
  onRevertMessage,
  onOpenLightbox,
}: MessageStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= 80;
    pinnedToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, buildPhase]);

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedToBottomRef.current = true;
    setShowJumpBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className="relative h-full w-full">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={`porcelain-scroll relative h-full w-full overflow-y-auto ${
          compact ? 'px-4 pt-3 pb-6' : 'px-4 pt-16 pb-40'
        }`}
        style={
          compact
            ? undefined
            : {
                maskImage:
                  'linear-gradient(to bottom, transparent 0px, black 44px, black calc(100% - 88px), transparent 100%)',
                WebkitMaskImage:
                  'linear-gradient(to bottom, transparent 0px, black 44px, black calc(100% - 88px), transparent 100%)',
              }
        }
      >
        <div className={`mx-auto w-full space-y-6 ${compact ? '' : 'max-w-[700px]'}`}>
          {messages.map((msg) => (
            <MessageItem
              key={msg.id}
              msg={msg as ExtendedChatMessage}
              buildPhase={msg.streaming ? buildPhase : 'idle'}
              buildDurationMs={msg.streaming ? buildDurationMs : undefined}
              healAttempt={msg.streaming ? healAttempt : undefined}
              isReverting={revertingMessageId === msg.id}
              onRevertMessage={onRevertMessage}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      </div>

      {showJumpBottom && (
        <div
          className={`pop-surface absolute left-1/2 z-30 -translate-x-1/2 ${
            compact ? 'bottom-3' : 'bottom-32'
          }`}
        >
          <GlassButton
            size="sm"
            material="clear"
            icon={<ArrowDown className="text-[var(--accent-blue)]" />}
            iconPosition="start"
            onClick={jumpToBottom}
          >
            回到最新回复
          </GlassButton>
        </div>
      )}
    </div>
  );
}
