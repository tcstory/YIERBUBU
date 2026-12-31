import './petMenu.css';
import type { Character } from './bearScene';
import type { MenuActionSummary } from './characters/types';
import { tauri, type CharacterSelection, type CharacterSelectionSnapshot, type PetPreferences } from './desktopApi';

interface PetMenuState {
  paused: boolean;
  character: Character;
  selection?: CharacterSelection;
  selectionVersion?: number;
  isBuiltin?: boolean;
  theme?: 'warm' | 'cool';
  switchLabel?: string;
  menuActions?: readonly MenuActionSummary[];
  restStatusLabel?: string;
  restCanTriggerNow?: boolean;
  expandLeft?: boolean;
  layoutSeq?: number;
}

type MenuActionPayload =
  | string
  | { interact: string }
  | { interactAction: { actionId: string; selectionVersion: number } };
type CategoryId = 'eat' | 'drink' | 'do';

const stage = document.querySelector<HTMLDivElement>('#menu-stage')!;
const rootMenu = document.querySelector<HTMLDivElement>('#menu-root')!;
const restStatus = document.querySelector<HTMLDivElement>('#rest-status')!;
const restNow = document.querySelector<HTMLButtonElement>('#rest-now')!;
const interactTrigger = document.querySelector<HTMLButtonElement>('#interact-trigger')!;
const interactMenu = document.querySelector<HTMLDivElement>('#submenu-interact')!;
const customInteractMenu = document.querySelector<HTMLDivElement>('#submenu-custom-interact')!;
const switchCharacter = document.querySelector<HTMLButtonElement>('#switch-character')!;
const pause = document.querySelector<HTMLButtonElement>('#pause')!;
const exclusiveInteract = document.querySelector<HTMLButtonElement>('#exclusive-interact')!;

const categoryTriggers = [...interactMenu.querySelectorAll<HTMLButtonElement>('[data-category]')];
const categoryPanels = new Map<CategoryId, HTMLDivElement>();
for (const panel of document.querySelectorAll<HTMLDivElement>('[data-category-panel]')) {
  const id = panel.dataset.categoryPanel as CategoryId | undefined;
  if (id) categoryPanels.set(id, panel);
}

const stageMargin = 5;
const panelGap = 4;
const panelHeaderOffset = 5;
const closeDelayMs = 140;
const switchCategoryDelayMs = 90;

interface MenuLayoutMetrics {
  rootWidth: number;
  level2Width: number;
  level3Width: number;
  width: number;
  height: number;
}

let expandLeft = false;
let activeCategory: CategoryId | null = null;
let usingCustomInteract = false;
let hasInteractSubmenu = true;
let currentSelectionVersion = 0;
let closeTimer: number | undefined;
let switchTimer: number | undefined;
let refreshInFlight: Promise<void> | null = null;
let refreshQueued = false;
let lastMetrics: MenuLayoutMetrics = {
  rootWidth: 170,
  level2Width: 112,
  level3Width: 126,
  width: 426,
  height: 234,
};

function clearTimers() {
  window.clearTimeout(closeTimer);
  closeTimer = undefined;
  window.clearTimeout(switchTimer);
  switchTimer = undefined;
}

function menuItems(panel: HTMLElement): HTMLButtonElement[] {
  return [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(
    (el) => !el.hidden && !el.disabled,
  );
}

function activeInteractPanel(): HTMLDivElement {
  return usingCustomInteract ? customInteractMenu : interactMenu;
}

function measurePanel(panel: HTMLDivElement, naturalHeight = true): { width: number; height: number } {
  const wasHidden = panel.hidden;
  const previousMaxHeight = panel.style.maxHeight;
  const previousOverflowY = panel.style.overflowY;
  if (naturalHeight) {
    panel.style.maxHeight = 'none';
    panel.style.overflowY = 'visible';
  }
  if (wasHidden) panel.hidden = false;
  const rect = panel.getBoundingClientRect();
  const width = Math.ceil(Math.max(panel.offsetWidth, rect.width));
  const height = Math.ceil(Math.max(panel.offsetHeight, rect.height));
  if (wasHidden) panel.hidden = true;
  if (naturalHeight) {
    panel.style.maxHeight = previousMaxHeight;
    panel.style.overflowY = previousOverflowY;
  }
  return { width, height };
}

function measureCurrentMetrics(naturalHeight = true): MenuLayoutMetrics {
  const root = measurePanel(rootMenu, naturalHeight);
  if (!hasInteractSubmenu) {
    return {
      rootWidth: root.width,
      level2Width: 0,
      level3Width: 0,
      width: stageMargin * 2 + root.width,
      height: stageMargin * 2 + root.height,
    };
  }
  if (usingCustomInteract) {
    const level2 = measurePanel(customInteractMenu, naturalHeight);
    return {
      rootWidth: root.width,
      level2Width: level2.width,
      level3Width: 0,
      width: stageMargin * 2 + root.width + panelGap + level2.width,
      height: stageMargin * 2 + Math.max(root.height, level2.height),
    };
  }
  const level2 = measurePanel(interactMenu, naturalHeight);
  let level3Width = 0;
  let level3Height = 0;
  for (const panel of categoryPanels.values()) {
    const size = measurePanel(panel, naturalHeight);
    if (size.width > level3Width) level3Width = size.width;
    if (size.height > level3Height) level3Height = size.height;
  }
  const width = stageMargin * 2 + root.width + panelGap + level2.width + panelGap + level3Width;
  const height = stageMargin * 2 + Math.max(root.height, level2.height, level3Height);
  return {
    rootWidth: root.width,
    level2Width: level2.width,
    level3Width,
    width,
    height,
  };
}

function applyPanelOffsets(metrics: MenuLayoutMetrics = lastMetrics) {
  const viewportWidth = window.innerWidth || metrics.width;
  const useCompact = viewportWidth > 0 && viewportWidth < metrics.width;
  stage.classList.toggle('compact', useCompact);
  const liveRootWidth = measurePanel(rootMenu, false).width;
  const activeMetrics = useCompact
    ? measureCurrentMetrics(false)
    : { ...metrics, rootWidth: Math.max(metrics.rootWidth, liveRootWidth) };
  const activeLevel3Width = activeCategory
    ? measurePanel(categoryPanels.get(activeCategory)!, false).width
    : activeMetrics.level3Width;
  const idealLevel2 = stageMargin + activeMetrics.rootWidth + panelGap;
  const idealLevel3 = idealLevel2 + activeMetrics.level2Width + panelGap;
  let level2 = Math.min(idealLevel2, Math.max(stageMargin, viewportWidth - stageMargin - activeMetrics.level2Width));
  let level3 = Math.min(idealLevel3, Math.max(stageMargin, viewportWidth - stageMargin - activeLevel3Width));
  // If even compact 3-column layout exceeds a narrow work area, keep level 2 and level 3
  // non-overlapping by shifting level 2 beside level 3 while a level-3 panel is open.
  if (activeCategory && level2 + activeMetrics.level2Width + panelGap > level3) {
    level2 = Math.max(stageMargin, level3 - panelGap - activeMetrics.level2Width);
    level3 = Math.max(level2 + activeMetrics.level2Width + panelGap, level3);
    level3 = Math.min(level3, Math.max(stageMargin, viewportWidth - stageMargin - activeLevel3Width));
  }
  stage.style.setProperty('--level-2-offset', `${Math.round(level2)}px`);
  stage.style.setProperty('--level-3-offset', `${Math.round(level3)}px`);
}

function measureMenuLayout(): MenuLayoutMetrics {
  const wasCompact = stage.classList.contains('compact');
  if (wasCompact) stage.classList.remove('compact');
  lastMetrics = measureCurrentMetrics();
  applyPanelOffsets(lastMetrics);
  return lastMetrics;
}

function positionPanel(panel: HTMLDivElement, trigger: HTMLButtonElement) {
  const stageRect = stage.getBoundingClientRect();
  const triggerRect = trigger.getBoundingClientRect();
  const availableHeight = window.innerHeight > 0 ? Math.min(stageRect.height, window.innerHeight) : stageRect.height;
  const maxPanelHeight = Math.max(1, availableHeight - stageMargin * 2);
  panel.classList.remove('is-scrollable');
  const naturalHeight = panel.offsetHeight;
  const scrollable = naturalHeight > maxPanelHeight;
  panel.classList.toggle('is-scrollable', scrollable);
  const panelHeight = scrollable ? maxPanelHeight : naturalHeight;
  const maxTop = Math.max(stageMargin, availableHeight - stageMargin - panelHeight);
  const desiredTop = triggerRect.top - stageRect.top - panelHeaderOffset;
  const top = Math.min(maxTop, Math.max(stageMargin, desiredTop));
  panel.style.top = `${Math.round(top)}px`;
}

function repositionOpenPanels() {
  applyPanelOffsets();
  const level2Panel = activeInteractPanel();
  if (!level2Panel.hidden) positionPanel(level2Panel, interactTrigger);
  if (activeCategory) {
    const trigger = categoryTriggers.find(item => item.dataset.category === activeCategory);
    const panel = categoryPanels.get(activeCategory);
    if (trigger && panel && !panel.hidden) positionPanel(panel, trigger);
  }
}

function closeCategoryMenu() {
  window.clearTimeout(switchTimer);
  switchTimer = undefined;
  activeCategory = null;
  for (const trigger of categoryTriggers) {
    trigger.setAttribute('aria-expanded', 'false');
  }
  for (const panel of categoryPanels.values()) {
    panel.hidden = true;
    panel.classList.remove('is-scrollable');
  }
  applyPanelOffsets();
}

function closeSubmenus() {
  clearTimers();
  closeCategoryMenu();
  interactMenu.hidden = true;
  customInteractMenu.hidden = true;
  interactTrigger.setAttribute('aria-expanded', 'false');
}

function openInteractMenu() {
  if (!hasInteractSubmenu) return;
  clearTimers();
  const panel = activeInteractPanel();
  if (panel.hidden) {
    applyPanelOffsets();
    panel.hidden = false;
    interactTrigger.setAttribute('aria-expanded', 'true');
    positionPanel(panel, interactTrigger);
  }
}

function openCategoryMenu(category: CategoryId) {
  openInteractMenu();
  window.clearTimeout(switchTimer);
  switchTimer = undefined;
  if (activeCategory === category) return;
  closeCategoryMenu();
  const trigger = categoryTriggers.find(item => item.dataset.category === category);
  const panel = categoryPanels.get(category);
  if (!trigger || !panel) return;
  activeCategory = category;
  applyPanelOffsets();
  trigger.setAttribute('aria-expanded', 'true');
  panel.hidden = false;
  positionPanel(panel, trigger);
}

function scheduleCloseSubmenus() {
  if (interactMenu.hidden && customInteractMenu.hidden) return;
  window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(closeSubmenus, closeDelayMs);
}

function scheduleCategorySwitch(category: CategoryId) {
  window.clearTimeout(closeTimer);
  closeTimer = undefined;
  if (!activeCategory) {
    openCategoryMenu(category);
    return;
  }
  if (activeCategory === category) {
    window.clearTimeout(switchTimer);
    switchTimer = undefined;
    return;
  }
  window.clearTimeout(switchTimer);
  switchTimer = window.setTimeout(() => {
    switchTimer = undefined;
    openCategoryMenu(category);
  }, switchCategoryDelayMs);
}

function applyCharacter(character: Character) {
  document.documentElement.dataset.character = character;
  document.documentElement.dataset.theme = character === '布布' ? 'cool' : 'warm';
  switchCharacter.textContent = character === '布布' ? '让一二交班' : '让布布交班';
  if (character === '布布') {
    exclusiveInteract.textContent = '抠鼻屎';
    exclusiveInteract.dataset.interact = 'nosePick';
  } else {
    exclusiveInteract.textContent = '补妆';
    exclusiveInteract.dataset.interact = 'makeup';
  }
}

function applyRestStatus(label?: string, canTriggerNow?: boolean) {
  if (label !== undefined) restStatus.textContent = label;
  if (canTriggerNow !== undefined) restNow.disabled = !canTriggerNow;
}

function applyMenuState(state: PetMenuState) {
  applyRestStatus(state.restStatusLabel, state.restCanTriggerNow);
  currentSelectionVersion = state.selectionVersion ?? 0;
  const isBuiltin = state.isBuiltin !== false;
  if (isBuiltin) {
    usingCustomInteract = false;
    hasInteractSubmenu = true;
    interactTrigger.hidden = false;
    applyCharacter(state.character);
    if (state.switchLabel) switchCharacter.textContent = state.switchLabel;
    if (state.theme) document.documentElement.dataset.theme = state.theme;
    return;
  }

  delete document.documentElement.dataset.character;
  document.documentElement.dataset.theme = state.theme === 'cool' ? 'cool' : 'warm';
  switchCharacter.textContent = state.switchLabel || '切换搭档';

  const actions = state.menuActions ?? [];
  usingCustomInteract = true;
  hasInteractSubmenu = actions.length > 0;
  interactTrigger.hidden = !hasInteractSubmenu;
  closeSubmenus();
  customInteractMenu.replaceChildren();
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      dismiss({
        interactAction: {
          actionId: action.id,
          selectionVersion: currentSelectionVersion,
        },
      });
    });
    customInteractMenu.append(btn);
  }
}

function applyExpand(left: boolean) {
  expandLeft = left;
  document.documentElement.dataset.expand = left ? 'left' : 'right';
}

let closing = false;

async function syncWindowSize(metrics: MenuLayoutMetrics, layoutSeq: number): Promise<boolean> {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  if (!(viewportWidth > 0 && viewportHeight > 0)) return false;
  if (
    viewportWidth >= metrics.width
    && viewportWidth - metrics.width <= 2
    && viewportHeight >= metrics.height
    && viewportHeight - metrics.height <= 2
  ) {
    return false;
  }
  const adjustedExpandLeft = await tauri!.core.invoke<boolean>('fit_pet_menu', {
    width: metrics.width,
    height: metrics.height,
    rootWidth: metrics.rootWidth + stageMargin * 2,
    viewportWidth,
    viewportHeight,
    layoutSeq,
  });
  applyExpand(adjustedExpandLeft);
  applyPanelOffsets(metrics);
  return true;
}

async function runRefreshPass(): Promise<boolean> {
  const state = await tauri!.core.invoke<PetMenuState>('pet_menu_state');
  const { paused, expandLeft: left, layoutSeq = 0 } = state;
  applyMenuState(state);
  if (left !== undefined) applyExpand(left);
  pause.textContent = paused ? '恢复键鼠响应' : '暂停键鼠响应';
  pause.dataset.action = paused ? 'resume' : 'pause';
  const metrics = measureMenuLayout();
  return syncWindowSize(metrics, layoutSeq);
}

function refresh(): Promise<void> {
  if (!tauri) {
    measureMenuLayout();
    stage.style.visibility = '';
    return Promise.resolve();
  }
  if (refreshInFlight) {
    refreshQueued = true;
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    try {
      let resized = await runRefreshPass();
      while (refreshQueued) {
        refreshQueued = false;
        if (resized) {
          await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
        }
        resized = await runRefreshPass();
      }
    } finally {
      refreshInFlight = null;
      stage.style.visibility = '';
    }
  })();
  return refreshInFlight;
}

function opened() {
  closing = false;
  closeSubmenus();
  void refresh().then(() => {
    // A hidden button cannot take focus. Don't steal it back from a submenu.
    if (!closing && document.hasFocus() && document.activeElement === document.body) {
      menuItems(rootMenu)[0]?.focus({ preventScroll: true });
    }
  }).catch(console.error);
}

function dismiss(action?: MenuActionPayload) {
  if (closing) return;
  closing = true;
  closeSubmenus();
  void tauri?.core.invoke('close_pet_menu', { action: action ?? null }).catch(console.error);
}

for (const item of rootMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')) {
  if (item === interactTrigger) {
    item.addEventListener('pointerenter', () => openInteractMenu());
    item.addEventListener('click', event => {
      openInteractMenu();
      if (event.detail === 0) menuItems(activeInteractPanel())[0]?.focus();
    });
  } else {
    item.addEventListener('pointerenter', () => scheduleCloseSubmenus());
    item.addEventListener('click', () => {
      if (!item.disabled) dismiss(item.dataset.action);
    });
  }
}

interactMenu.addEventListener('pointerenter', () => {
  window.clearTimeout(closeTimer);
  closeTimer = undefined;
});
customInteractMenu.addEventListener('pointerenter', () => {
  window.clearTimeout(closeTimer);
  closeTimer = undefined;
});

for (const trigger of categoryTriggers) {
  const category = trigger.dataset.category as CategoryId | undefined;
  if (!category) continue;
  trigger.addEventListener('pointerenter', () => scheduleCategorySwitch(category));
  trigger.addEventListener('click', event => {
    openCategoryMenu(category);
    if (event.detail === 0) {
      const panel = categoryPanels.get(category);
      if (panel) menuItems(panel)[0]?.focus();
    }
  });
}

for (const panel of categoryPanels.values()) {
  panel.addEventListener('pointerenter', () => {
    clearTimers();
  });
  for (const item of panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')) {
    item.addEventListener('click', () => {
      if (item.dataset.interact) dismiss({ interact: item.dataset.interact });
    });
  }
}

document.addEventListener('pointerdown', event => {
  if (!(event.target instanceof Element) || !event.target.closest('[role="menu"]')) {
    dismiss();
  }
});

document.addEventListener('keydown', event => {
  const active = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
  const activePanel = active?.closest<HTMLDivElement>('[role="menu"]') ?? rootMenu;
  const panelItems = menuItems(activePanel);
  const current = active ? panelItems.indexOf(active) : -1;
  const openKey = expandLeft ? 'ArrowLeft' : 'ArrowRight';
  const closeKey = expandLeft ? 'ArrowRight' : 'ArrowLeft';

  switch (event.key) {
    case 'Tab':
      event.preventDefault();
      dismiss();
      return;
    case 'Escape':
      event.preventDefault();
      if (activePanel.dataset.categoryPanel) {
        const trigger = categoryTriggers.find(item => item.dataset.category === activeCategory);
        closeCategoryMenu();
        trigger?.focus();
      } else if (activePanel === interactMenu || activePanel === customInteractMenu) {
        closeSubmenus();
        interactTrigger.focus();
      } else {
        dismiss();
      }
      return;
    case openKey:
      if (active === interactTrigger) {
        event.preventDefault();
        openInteractMenu();
        menuItems(activeInteractPanel())[0]?.focus();
        return;
      }
      if (active?.dataset.category) {
        const category = active.dataset.category as CategoryId;
        event.preventDefault();
        openCategoryMenu(category);
        const panel = categoryPanels.get(category);
        if (panel) menuItems(panel)[0]?.focus();
        return;
      }
      return;
    case closeKey:
      if (activePanel.dataset.categoryPanel) {
        const trigger = categoryTriggers.find(item => item.dataset.category === activeCategory);
        event.preventDefault();
        closeCategoryMenu();
        trigger?.focus();
        return;
      }
      if (activePanel === interactMenu || activePanel === customInteractMenu) {
        event.preventDefault();
        closeSubmenus();
        interactTrigger.focus();
        return;
      }
      return;
    case 'Home':
      if (!panelItems.length) return;
      event.preventDefault();
      panelItems[0].focus();
      panelItems[0].scrollIntoView({ block: 'nearest' });
      return;
    case 'End':
      if (!panelItems.length) return;
      event.preventDefault();
      panelItems[panelItems.length - 1].focus();
      panelItems[panelItems.length - 1].scrollIntoView({ block: 'nearest' });
      return;
    case 'ArrowDown':
      if (!panelItems.length) return;
      event.preventDefault();
      {
        const next = panelItems[(current + 1) % panelItems.length];
        next.focus();
        next.scrollIntoView({ block: 'nearest' });
      }
      return;
    case 'ArrowUp':
      if (!panelItems.length) return;
      event.preventDefault();
      {
        const prev = panelItems[(current - 1 + panelItems.length) % panelItems.length];
        prev.focus();
        prev.scrollIntoView({ block: 'nearest' });
      }
      return;
    default:
      return;
  }
});

document.addEventListener('contextmenu', event => {
  event.preventDefault();
  if (!(event.target instanceof Element) || !event.target.closest('[role="menu"]')) {
    dismiss();
  }
});

const currentWindow = tauri?.window.getCurrentWindow();
void currentWindow?.listen<PetPreferences>('pet-preferences', ({ payload }) => {
  if (!usingCustomInteract) applyCharacter(payload.character);
}).catch(console.error);
void currentWindow?.listen<CharacterSelectionSnapshot>('pet-character-selection', () => {
  void refresh().catch(console.error);
}).catch(console.error);
void currentWindow?.listen<boolean>('pet-menu-layout', ({ payload }) => {
  applyExpand(payload);
}).catch(console.error);
void currentWindow?.listen<string>('pet-rest-status', ({ payload }) => {
  applyRestStatus(payload);
  const metrics = measureMenuLayout();
  if (metrics.width > window.innerWidth || metrics.height > window.innerHeight) {
    void refresh().catch(console.error);
  }
}).catch(console.error);

window.addEventListener('resize', repositionOpenPanels);
window.addEventListener('focus', opened);
window.addEventListener('blur', closeSubmenus);
if (document.hasFocus()) opened();
else void refresh().catch(console.error);
