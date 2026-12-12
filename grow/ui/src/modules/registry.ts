import type { ComponentType } from 'react';

export const DEFAULT_SPACE_ID = 'main';
export const DEFAULT_SPACE_LABEL = '主画布';

export interface SpaceMeta {
  id: string;
  label: string;
  moduleCount: number;
}

export interface ModuleLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasModuleProps {
  moduleId: string;
  onAskAI?: (prompt: string) => void;
  onRequestPointEdit?: () => void;
  onRequestHide?: () => void;
  onRollbackLastSnapshot?: () => Promise<void>;
}

export type ModuleDock = 'left' | 'free' | 'companion' | 'full';

export interface CanvasModuleDef {
  id: string;
  title: string;
  filePath: string;
  /** 同步组件（向下兼容）或通过 loader 按需代码分片懒加载，二选一即可 */
  component?: ComponentType<CanvasModuleProps>;
  /** 推荐：按需代码分片懒加载，切走房间即卸载不占首屏内存 */
  loader?: () => Promise<{ default: ComponentType<CanvasModuleProps> }>;
  /**
   * 4 种标准画布插座：
   * - 'free'（默认）：自由悬浮卡片
   * - 'left'：左侧停靠栏位
   * - 'companion'：轻量悬浮桌面伴侣（默认跨房间全局跟随）
   * - 'full'：整屏独占槽位（适合白板、大画布、大表格）
   */
  dock?: ModuleDock;
  /** 所属空间/房间 ID，默认为 'main'（companion 缺省为全局跨房间跟随） */
  space?: string;
  /** 房间展示名（如 '工作'、'白板'），缺省显示 space ID */
  spaceLabel?: string;
  /** 显式声明模块关联的 KV 键名，供 @Point-to-Grow 自动注入上下文 */
  kvKeys?: string[];
  /** 显式声明模块关联的本地 SQLite 集合名，供 @Point-to-Grow 自动注入摘要 */
  collections?: string[];
  defaultLayout?: {
    x?: number;
    y?: number;
    w?: number;
    h?: number;
  };
}

export function normalizeSpaceId(raw?: string): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s || DEFAULT_SPACE_ID;
}

export function isModuleInSpace(mod: CanvasModuleDef, spaceId: string): boolean {
  if (mod.dock === 'companion' && !mod.space?.trim()) return true;
  return normalizeSpaceId(mod.space) === normalizeSpaceId(spaceId);
}

/** 汇总所有已声明的空间列表（仅 1 个空间时界面自动隐藏空间胶囊，保持第 1 天纯白无噪音） */
export function collectSpaces(defs: readonly CanvasModuleDef[]): SpaceMeta[] {
  const map = new Map<string, SpaceMeta>([
    [DEFAULT_SPACE_ID, { id: DEFAULT_SPACE_ID, label: DEFAULT_SPACE_LABEL, moduleCount: 0 }],
  ]);
  for (const mod of defs) {
    if (mod.dock === 'companion' && !mod.space?.trim()) continue;
    const id = normalizeSpaceId(mod.space);
    const cur = map.get(id);
    if (cur) {
      cur.moduleCount += 1;
      if (id !== DEFAULT_SPACE_ID && mod.spaceLabel?.trim() && cur.label === id) {
        cur.label = mod.spaceLabel.trim();
      }
    } else {
      map.set(id, {
        id,
        label: mod.spaceLabel?.trim() || (id === DEFAULT_SPACE_ID ? DEFAULT_SPACE_LABEL : id),
        moduleCount: 1,
      });
    }
  }
  return Array.from(map.values());
}

export const modules: CanvasModuleDef[] = [];
