/**
 * 白境（Baijing）Liquid Glass 一站式统一导出桶（`@/lib/glass`）
 *
 * 完整重导出 https://liquidglass.onemorethink.dev 全套 21 个 WebGL2 光学玻璃组件、
 * 子组件、控制器、底层光学积木、类型定义，以及白境无限画布缩放自适应原语与精密画廊轨道布局积木。
 */

// 01. Press — GlassButton
export {
  GlassButton,
  type GlassButtonProps,
  type GlassButtonSize,
} from '@/components/liquid-glass/glass-button';

// 02. Merge — GlassActionButton
export {
  GlassActionButton,
  type GlassActionButtonProps,
  type GlassActionState,
  type GlassActionSweep,
} from '@/components/liquid-glass/glass-action-button';

// 03. Travel — GlassTabs
export {
  GlassTabs,
  type GlassTabsProps,
  type GlassTabOption,
} from '@/components/liquid-glass/glass-tabs';

// 04. Flow / Badge — GlassBadge（默认静止全宽光学胶囊 0 GPU 开销）& GlassFlowBadge（上游跑马灯）
export {
  GlassBadge,
  GlassFlowBadge,
  type GlassBadgeProps,
  type GlassFlowBadgeProps,
} from '@/lib/liquid-glass-bridge';

// 05. Drag — GlassSlideToConfirm
export {
  GlassSlideToConfirm,
  type GlassSlideToConfirmProps,
  type GlassSlideState,
  type GlassSlideSize,
} from '@/components/liquid-glass/glass-slide-to-confirm';

// 06. Hold — GlassCard
export {
  GlassCard,
  type GlassCardProps,
} from '@/components/liquid-glass/glass-card';

// 07. Slide — RangeSlider (同时提供 GlassRangeSlider / GlassSlider 别名)
export {
  RangeSlider,
  RangeSlider as GlassRangeSlider,
  RangeSlider as GlassSlider,
  type RangeSliderProps,
  type RangeSliderProps as GlassRangeSliderProps,
  type RangeSliderProps as GlassSliderProps,
} from '@/components/liquid-glass/controls/RangeSlider';

// 08. Flip — Switch (同时提供 GlassSwitch 别名)
export {
  Switch,
  Switch as GlassSwitch,
  type SwitchProps,
  type SwitchProps as GlassSwitchProps,
} from '@/components/liquid-glass/controls/Switch';

// 09. Tick — Checkbox (同时提供 GlassCheckbox 别名)
export {
  Checkbox,
  Checkbox as GlassCheckbox,
  useGlassCap,
  type CheckboxProps,
  type CheckboxProps as GlassCheckboxProps,
} from '@/components/liquid-glass/controls/Checkbox';

// 10. Stretch — GlassSelect
export {
  GlassSelect,
  type GlassSelectProps,
  type GlassSelectOption,
} from '@/components/liquid-glass/glass-select';

// 11. Share — GlassButtonGroup
export {
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassButtonGroupText,
  type GlassButtonGroupProps,
  type GlassButtonGroupItemProps,
  type GlassButtonGroupSize,
  type GlassButtonGroupOrientation,
} from '@/components/liquid-glass/glass-button-group';

// 12. Open — GlassDropdownMenu
export {
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  type GlassDropdownMenuProps,
  type GlassDropdownMenuTriggerProps,
  type GlassDropdownMenuContentProps,
  type GlassDropdownMenuItemProps,
} from '@/components/liquid-glass/glass-dropdown-menu';

// 13. Unfold — GlassPopover
export {
  GlassPopover,
  GlassPopoverTrigger,
  GlassPopoverContent,
  GlassPopoverTitle,
  GlassPopoverDescription,
  GlassPopoverClose,
  type GlassPopoverProps,
  type GlassPopoverTriggerProps,
  type GlassPopoverContentProps,
  type GlassPopoverCloseProps,
} from '@/components/liquid-glass/glass-popover';

// 14. Grow — GlassMenu
export {
  GlassMenu,
  GlassMenuTrigger,
  GlassMenuContent,
  GlassMenuItem,
  GlassMenuCheckboxItem,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
  GlassMenuGroup,
  GlassMenuLabel,
  GlassMenuShortcut,
  GlassMenuSeparator,
  GlassMenuSub,
  GlassMenuSubTrigger,
  GlassMenuSubContent,
  type GlassMenuProps,
  type GlassMenuTriggerProps,
  type GlassMenuContentProps,
  type GlassMenuItemProps,
  type GlassMenuCheckboxItemProps,
  type GlassMenuRadioItemProps,
  type GlassMenuSubTriggerProps,
} from '@/components/liquid-glass/glass-menu';

// 15. Find — GlassSearch
export {
  GlassSearch,
  SEARCH,
  SEARCH_QUICK,
  type GlassSearchProps,
  type GlassSearchItem,
  type GlassSearchLayer,
} from '@/components/liquid-glass/glass-search';

// 16. Type — GlassInput
export {
  GlassInput,
  GlassInputError,
  INPUT_SHAKE,
  INPUT_ERROR,
  type GlassInputProps,
  type GlassInputSize,
  type GlassInputErrorProps,
} from '@/components/liquid-glass/glass-input';

// 17. Rise — GlassDialog
export {
  GlassDialog,
  GlassDialogTrigger,
  GlassDialogContent,
  GlassDialogIcon,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogClose,
  createDialogController,
  createAlertDialogController,
  createConfirm,
  type GlassDialogProps,
  type GlassDialogTriggerProps,
  type GlassDialogContentProps,
  type GlassDialogCloseProps,
} from '@/components/liquid-glass/glass-dialog';

// 18. Expand — GlassAccordion
export {
  GlassAccordion,
  GlassAccordionList,
  GlassAccordionItem,
  GlassAccordionTrigger,
  GlassAccordionContent,
  GlassAccordionPrevious,
  GlassAccordionNext,
  GlassAccordionClose,
  createAccordionController,
  type GlassAccordionVariant,
  type GlassAccordionProps,
  type GlassAccordionListProps,
  type GlassAccordionItemProps,
  type GlassAccordionTriggerProps,
  type GlassAccordionContentProps,
  type GlassAccordionControlProps,
} from '@/components/liquid-glass/glass-accordion';

// 19. Arrive — GlassToaster & toast
export {
  GlassToaster,
  GlassToast,
  GlassToastTitle,
  GlassToastDescription,
  GlassToastAction,
  GlassToastClose,
  createToaster,
  toast,
  HAZE,
  ARRIVE,
  LEAVE,
  type GlassToasterProps,
  type GlassToastProps,
  type GlassToastData,
} from '@/components/liquid-glass/glass-toast';

// 20. Spin — GlassDateReel
export {
  GlassDateReel,
  DATE_REEL,
  type GlassDateReelProps,
  type GlassDateReelMode,
} from '@/components/liquid-glass/glass-date-reel';

// 21. Turn — sweepPage
export {
  sweepPage,
  sweepFrom,
  warmSweep,
  pullPage,
  SWEEP,
  SWEEP_CSS,
  type SweepOptions,
  type SweepFrom,
  type SweepLook,
  type SweepWave,
} from '@/components/liquid-glass/glass-sweep';

// 底层光学构建积木（GlassLayer / GlassLens / GlassPopup / Gather / Engine / Controls）
export {
  GlassLayer,
  GlassStyles,
  GlassSwap,
  GlassReveal,
  GLASS_REVEAL,
  GLASS_CSS,
  followGlass,
  lightGlass,
  whenSettled,
  useGlassTempo,
  type GlassLayerProps,
  type GlassMaterial,
  type GlassDroplet,
  type GlassOptics,
} from '@/components/liquid-glass/glass-layer';

export {
  GlassLens,
  type GlassLensProps,
} from '@/components/liquid-glass/glass-lens';

export {
  GlassPopupAnchor,
  GlassPopupSurface,
  GlassPopupText,
  GlassPopupContext,
  useGlassPopup,
  spellLabel,
  SURFACE_CARD,
  OVER_CENTER,
  OVER_EDGE,
  type GlassPopup,
  type GlassPopupFrom,
  type GlassPopupOpening,
} from '@/components/liquid-glass/glass-popup';

export {
  gatherPage,
  leanPage,
  warmLean,
  canGather,
  GATHER,
  type GatherOptions,
  type PageLean,
} from '@/components/liquid-glass/glass-gather';

export {
  getGlassEngine,
  setGlassTempo,
  glassTempo,
  onGlassTempo,
  tempoOf,
  QUICK,
  TEMPO_CSS,
  surfaceColorOf,
  type GlassTempo,
  type GlassEngine,
  type GlassView,
  type GlassLens as GlassEngineLens,
  type Rgb,
  type Rgba,
  type Spring,
} from '@/components/liquid-glass/engine';

export {
  Icon as GlassIcon,
  iconNames as glassIconNames,
  iconShapes as glassIconShapes,
  type IconName as GlassIconName,
  type IconProps as GlassIconProps,
} from '@/components/liquid-glass/controls/Icon';

export {
  glassTokens,
  type GlassThemeName,
  type GlassTokens,
} from '@/components/liquid-glass/controls/glass/tokens';

export type { Theme as GlassControlTheme } from '@/components/liquid-glass/controls/shared';

// 白境无限画布缩放自适应原语 & 官网同款精密画廊布局积木
export {
  CANVAS_GLASS_ZOOM_EPSILON,
  isCanvasGlassOff,
  getGlassOffProps,
  CanvasGlassScaleProvider,
  CanvasGlassSurface,
  useCanvasGlassOff,
  useCanvasGlassScale,
  useCanvasGlassOffProps,
  useSyncLiquidGlassTheme,
  PORCELAIN_GLASS_BTN_CLASS,
  prewarmGlassFrost,
  Rivet,
  CornerRivets,
  RailFrame,
  RailPanel,
  RailSectionHeader,
  RailDivider,
  type GlassOffProps,
  type CanvasGlassScaleState,
  type CanvasGlassScaleProviderProps,
  type CanvasGlassSurfaceProps,
  type RivetCorner,
  type RivetVariant,
  type RivetProps,
  type CornerRivetsProps,
  type RailEdges,
  type RailSurfaceTone,
  type RailFrameProps,
  type RailPanelProps,
  type RailSectionHeaderProps,
  type RailDividerProps,
} from '@/lib/liquid-glass-bridge';
