import { PanelModel } from "./models/PanelModel.js";
import {
  defaultKeyboardShortcuts,
  formatShortcut,
  keyboardShortcutDefinitions,
  normalizeKeyboardShortcuts,
  shortcutFromEvent,
  shortcutMatches,
} from "./utils/keyboard-shortcuts.js";
import { initSearchService } from "./ui/search-service.js";
import { renderPanel } from "./ui/panel-renderer.js";
import { initLayoutService, setPanelRatio } from "./ui/layout-service.js";
import { createFolder } from "./ui/panel-interaction-service.js";

import {
  loadLayout,
  loadPreferences,
  persistLayout,
  persistPreferences,
} from "./utils/storage-utils.js";

import {
  initPanelInteractionService,
  bindPanel,
  refreshSelection,
  updateToolbarState,
} from "./ui/panel-interaction-service.js";

import {
  actionIcon,
  escapeHtml,
  formatSize,
  pathParts,
  setStatus,
  toast,
} from "./utils/panel-utils.js";

import {
  copySelection,
  deleteSelection,
  getSelected,
  initClipboardService,
  pasteSelection,
  renameSelection,
  transferWithConflicts,
} from "./ui/context-menu-service.js";

import {
  initDialogsService,
  makeDialogDraggable,
  showProperties,
  closeProperties,
  askTransferConflict,
  finishConflictDecision,
  askForName,
  finishNameDialog,
  openAbout,
  closeAbout,
} from "./ui/dialogs-service.js";

import {
  initSettingsService,
  openSettings,
  closeSettings,
  renderSettingsCategory,
  closeDirectorySetMenu,
  openDirectorySet,
  orderedDirectorySets,
  groupDirectorySets,
  directorySetLabel,
  directorySetDetails,
  renderDirectorySets,
  getDirectorySetDraft,
  setDirectorySetDraft,
  switchCategory,
} from "./ui/settings-service.js";

import {
  initDragDropService,
  handlePointerDown,
  handlePointerMove,
  handlePointerUp,
  handlePointerCancel,
  shouldSuppressRightContext,
  executeDropAction,
  getRightDragCandidate,
  openDropActionMenu,
} from "./ui/drag-drop-service.js";

import {
  bindDriveButtons,
  initDrivesService,
  refreshDetectedDrives,
  refreshDriveButtonGroups,
} from "./ui/drives-service.js";

import {
  applyThumbnailSize,
  initThumbnailHistoryService,
  loadThumbnailImages,
  updateSummary,
  moveHistory,
  bindHistoryLongPress,
} from "./ui/thumbnail-history-service.js";

// ============================================================================
// 1. STATE INITIALIZATION & LAYOUT RESTORATION
// ============================================================================

let savedLayout = loadLayout({});

let activeSide = "left";
// const currentActiveSide = () => activeSide;
const panels = {
  left: new PanelModel("left", savedLayout.left),
  right: new PanelModel("right", savedLayout.right),
};
let layoutInitialized = false;
let clipboard = null;

function updatePasteControls() {
  const canPaste = Boolean(clipboard?.paths?.length);
  document
    .querySelectorAll(
      '[data-action="paste"], [data-top-action="paste"], [data-background-action="paste"]',
    )
    .forEach((button) => {
      button.disabled = !canPaste;
      button.setAttribute("aria-disabled", String(!canPaste));
    });
}

// ============================================================================
// 2. PREFERENCES & CONFIGURATION STATE
// ============================================================================

const defaultPreferences = {
  showHidden: false,
  groupFolders: true,
  confirmDelete: true,
  dateFormat: "us",
  timeFormat: "12h",
  theme: "system",
  directorySets: [],
  directorySetSort: "manual",
  directoryViewStates: {},
  defaultThumbnailSize: 48,
  thumbnailCachePath: "",
  fontSettings: {},
  keyboardShortcuts: defaultKeyboardShortcuts(),
};
let preferences;
let savedPreferences = loadPreferences({});

preferences = { ...defaultPreferences, ...savedPreferences };
preferences.keyboardShortcuts = normalizeKeyboardShortcuts(preferences.keyboardShortcuts);

if (typeof preferences.thumbnailCachePath !== "string")
  preferences.thumbnailCachePath = "";

function normalizeThumbnailSize(size, fallback = 48) {
  if (!Number.isFinite(Number(size))) return fallback;
  return Math.max(32, Math.min(160, 32 + Math.round((Number(size) - 32) / 8) * 8));
}

preferences.defaultThumbnailSize = normalizeThumbnailSize(
  preferences.defaultThumbnailSize,
);

if (!["manual", "alphabetical"].includes(preferences.directorySetSort))
  preferences.directorySetSort = "manual";

if (!Array.isArray(savedPreferences.directorySets))
  preferences.directorySets = (savedPreferences.bookmarks || []).map(
    (directory) => ({
      type: "single",
      path: directory,
      openIn: "active",
      name: "",
    }),
  );

if (
  !preferences.directoryViewStates ||
  typeof preferences.directoryViewStates !== "object" ||
  Array.isArray(preferences.directoryViewStates)
)
  preferences.directoryViewStates = {};

delete preferences.bookmarks;

function directoryViewKey(directory) {
  if (typeof directory !== "string" || !directory) return "";
  let key = directory.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!key && directory.startsWith("/")) key = "/";
  if (/^[a-z]:\//i.test(key) || key.startsWith("//"))
    key = key.toLocaleLowerCase();
  return key;
}

function saveDirectoryViewState(directory, panel) {
  const key = directoryViewKey(directory);
  if (!key) return;
  preferences.directoryViewStates[key] = {
    view: panel.view === "icons" ? "icons" : "details",
    iconSize: normalizeThumbnailSize(panel.iconSize),
    thumbnailSizeCustomized: panel.thumbnailSizeCustomized === true,
  };
  persistPreferences(preferences);
}

function restoreDirectoryViewState(directory, panel) {
  const state = preferences.directoryViewStates[directoryViewKey(directory)];
  if (state && (state.view === "icons" || state.view === "details")) {
    panel.view = state.view;
    const hasCachedSize = Number.isFinite(state.iconSize);
    const isLegacyCachedSize =
      state.thumbnailSizeCustomized === undefined &&
      hasCachedSize &&
      (state.view === "icons" || normalizeThumbnailSize(state.iconSize) !== 48);
    panel.thumbnailSizeCustomized =
      state.thumbnailSizeCustomized === true || isLegacyCachedSize;
    panel.iconSize = panel.thumbnailSizeCustomized && hasCachedSize
      ? normalizeThumbnailSize(state.iconSize)
      : preferences.defaultThumbnailSize;
  } else {
    panel.view = "details";
    panel.thumbnailSizeCustomized = false;
    panel.iconSize = preferences.defaultThumbnailSize;
  }
}

// ============================================================================
// 3. UI ELEMENT REFERENCES & GLOBAL MODAL STATE
// ============================================================================

const summary = document.querySelector("#drive-space-summary");
const menu = document.querySelector("#context-menu");
let backgroundMenuRequest = 0;
const historyMenu = document.querySelector("#history-menu");
const directorySetMenu = document.querySelector("#directory-set-menu");
let directorySetMenuSide = null;
let detectedDrives = [];

const driveContextMenu = document.querySelector("#drive-context-menu");
const dropActionMenu = document.querySelector("#drop-action-menu");
const conflictBackdrop = document.querySelector("#conflict-backdrop");
const conflictItems = document.querySelector("#conflict-items");
const conflictActions = document.querySelector("#conflict-actions");
const conflictApplyAll = document.querySelector("#conflict-apply-all");
const conflictRename = document.querySelector("#conflict-rename");
const conflictRenameInput = document.querySelector("#conflict-rename-name");
const settingsBackdrop = document.querySelector("#settings-backdrop");
const settingsContent = document.querySelector("#settings-content");
const nameDialogBackdrop = document.querySelector("#name-dialog-backdrop");
const nameDialogForm = document.querySelector("#name-dialog-form");
const nameDialogInput = document.querySelector("#name-dialog-input");
const aboutBackdrop = document.querySelector("#about-backdrop");
const propertiesBackdrop = document.querySelector("#properties-backdrop");
const minimizeWindowButton = document.querySelector("#window-minimize");
const maximizeWindowButton = document.querySelector("#window-maximize");
const closeWindowButton = document.querySelector("#window-close");
const appTitle = document.querySelector("#app-title");
let defaultThumbnailCachePath = "";
let activeFolderSizeRequest = null;
const fontSettingDefinitions = [
  { id: "default", label: "Default", size: 13 },
  { id: "fileName", label: "File name", size: 11.5 },
  { id: "date", label: "Date", size: 11.5 },
  { id: "size", label: "Size", size: 11.5 },
  { id: "breadcrumb", label: "Breadcrumb", size: 13 },
  { id: "statusBar", label: "Status bar", size: 10 },
  { id: "toast", label: "Toast", size: 11 },
];
const fontCssNames = {
  default: "default",
  fileName: "file-name",
  date: "date",
  size: "size",
  breadcrumb: "breadcrumb",
  statusBar: "status-bar",
  toast: "toast",
};
const fontPickerBackdrop = document.querySelector("#font-picker-backdrop");
const fontPickerSearch = document.querySelector("#font-picker-search");
const fontPickerList = document.querySelector("#font-picker-list");
const fontPickerPreview = document.querySelector("#font-picker-preview");
let fontPickerTarget = null;
let installedFonts = null;
preferences.fontSettings = normalizeFontSettings(preferences.fontSettings);

function normalizeFontSettings(value) {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  return Object.fromEntries(fontSettingDefinitions.map(({ id, size }) => {
    const item = source[id] && typeof source[id] === "object" ? source[id] : {};
    const parsedSize = Number(item.size);
    return [id, {
      family: typeof item.family === "string" ? item.family.trim() : "",
      size: Number.isFinite(parsedSize)
        ? Math.max(6, Math.min(48, Math.round(parsedSize * 2) / 2))
        : size,
    }];
  }));
}

function cssFontName(family) {
  return `"${String(family).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function fontStack(family) {
  const fallback = '"Segoe UI", Arial, sans-serif';
  return family ? `${cssFontName(family)}, var(--font-default-family, ${fallback})` : `var(--font-default-family, ${fallback})`;
}

function updateFontNamePreviews() {
  const defaults = preferences.fontSettings.default;
  settingsContent.querySelectorAll("[data-font-family]").forEach((input) => {
    const setting = preferences.fontSettings[input.dataset.fontFamily];
    if (!setting) return;
    input.style.fontFamily = fontStack(setting.family || defaults.family);
    input.style.fontSize = `${setting.size}px`;
  });
}

function applyFontSettings() {
  const root = document.documentElement;
  const defaults = preferences.fontSettings.default;
  const defaultFallback = '"Segoe UI", Arial, sans-serif';
  root.style.setProperty(
    "--font-default-family",
    defaults.family ? `${cssFontName(defaults.family)}, ${defaultFallback}` : defaultFallback,
  );
  root.style.setProperty("--font-default-size", `${defaults.size}px`);
  for (const { id } of fontSettingDefinitions) {
    if (id === "default") continue;
    const setting = preferences.fontSettings[id];
    const cssName = fontCssNames[id];
    const familyProperty = `--font-${cssName}-family`;
    if (setting.family) root.style.setProperty(familyProperty, fontStack(setting.family));
    else root.style.removeProperty(familyProperty);
    root.style.setProperty(`--font-${cssName}-size`, `${setting.size}px`);
  }
  updateFontNamePreviews();
}

function populateFontPicker() {
  if (!fontPickerTarget) return;
  const selectedFamily = fontPickerList.value;
  const search = fontPickerSearch.value.trim().toLocaleLowerCase();
  fontPickerList.replaceChildren(new Option("System default", ""));
  const names = (installedFonts || ["Segoe UI", "Arial"]).filter((name) =>
    name.toLocaleLowerCase().includes(search),
  );
  const currentFamily = preferences.fontSettings[fontPickerTarget].family;
  if (currentFamily && !names.some((name) => name.toLocaleLowerCase() === currentFamily.toLocaleLowerCase()) && currentFamily.toLocaleLowerCase().includes(search)) {
    names.unshift(`${currentFamily}`);
  }
  for (const family of names) fontPickerList.add(new Option(family, family));
  const desiredFamily = selectedFamily || currentFamily;
  fontPickerList.value = [...fontPickerList.options].some((option) =>
    option.value.toLocaleLowerCase() === desiredFamily.toLocaleLowerCase(),
  ) ? desiredFamily : "";
  updateFontPickerPreview();
}

function updateFontPickerPreview() {
  if (!fontPickerTarget) return;
  const setting = preferences.fontSettings[fontPickerTarget];
  const family = fontPickerList.value || preferences.fontSettings.default.family;
  fontPickerPreview.style.fontFamily = fontStack(family);
  fontPickerPreview.style.fontSize = `${setting.size}px`;
}

function closeFontPicker() {
  fontPickerBackdrop.hidden = true;
  fontPickerTarget = null;
}

async function openFontPicker(target) {
  fontPickerTarget = target;
  fontPickerSearch.value = "";
  fontPickerList.replaceChildren(new Option("Loading installed fonts…", ""));
  fontPickerBackdrop.hidden = false;
  try {
    installedFonts ||= await window.fileManager.installedFonts();
  } catch (error) {
    installedFonts = ["Segoe UI", "Arial"];
    toast(error.message || "Could not load installed fonts.");
  }
  if (!fontPickerBackdrop.hidden && fontPickerTarget === target) {
    populateFontPicker();
    fontPickerSearch.focus();
  }
}

function applyFontPickerSelection() {
  if (!fontPickerTarget) return;
  preferences.fontSettings[fontPickerTarget].family = fontPickerList.value;
  persistPreferences(preferences);
  applyFontSettings();
  closeFontPicker();
  renderSettingsCategory();
}

const workspaceElement = document.querySelector(".workspace");
const splitterElement = document.querySelector(".splitter");
applyFontSettings();

fontPickerSearch.addEventListener("input", populateFontPicker);
fontPickerList.addEventListener("change", updateFontPickerPreview);
fontPickerList.addEventListener("dblclick", applyFontPickerSelection);
document.querySelector("#font-picker-cancel").addEventListener("click", closeFontPicker);
document.querySelector("#font-picker-apply").addEventListener("click", applyFontPickerSelection);
fontPickerBackdrop.addEventListener("click", (event) => {
  if (event.target === fontPickerBackdrop) closeFontPicker();
});

initDrivesService({
  panels,
  navigate,
  updateSummary,
  getDetectedDrives: () => detectedDrives,
  setDetectedDrives: (drives) => {
    detectedDrives = drives;
  },
  getActiveSide: () => activeSide,
  setActiveSide: (side) => {
    activeSide = side;
  },
  driveContextMenu,
});

initDragDropService({
  panels,
  activeSide: () => activeSide,
  getSelected,
  transferWithConflicts,
  navigate,
  dropActionMenu,
  dragPreview: document.querySelector("#right-drag-preview"),
  refreshSelection,
  getThumbnail: (side, entry) => {
    const panel = panels[side];
    const entryIndex = panel.entries.indexOf(entry);
    const loadedThumbnail =
      entryIndex >= 0
        ? panel.element.querySelector(
            `[data-entry="${entryIndex}"] .thumbnail-image`,
          )
        : null;
    return loadedThumbnail?.src ||
      window.fileManager.thumbnail(entry.path, preferences.thumbnailCachePath);
  },
});

initClipboardService({
  panels,
  preferences: () => preferences, // or direct reference if preferences is mutated in place
  getActiveSide: () => activeSide,
  setActiveSide: (side) => {
    activeSide = side;
  },
  getClipboard: () => clipboard,
  setClipboard: (val) => {
    clipboard = val;
    updatePasteControls();
  },
  navigate,
  askTransferConflict,
  askForName,
});

initSettingsService({
  preferences: () => preferences,
  panels,
  getActiveSide: () => activeSide,
  setActiveSide: (side) => {
    activeSide = side;
  },
  navigate,
  savePreferences: preferences,
  renderPanel,
  currentActiveSide: () => activeSide, // Pass as getter
  detectedDrives: () => detectedDrives,
  settingsBackdrop,
  settingsContent,
  directorySetMenu,
});

initThumbnailHistoryService({
  panels,
  preferences: () => preferences,
  getActiveSide: () => activeSide,
  navigate,
  summary,
  historyMenu,
});

initSearchService({
  panels,
  preferences: () => preferences,
  getActiveSide: () => activeSide,
  navigate,
  renderPanel: (side, opts) =>
    renderPanel(
      side,
      panels,
      activeSide, // Use activeSide directly
      detectedDrives,
      preferences,
      opts,
    ),
  bindPanel,
  searchForm: document.querySelector("#global-search"),
  searchQuery: document.querySelector("#search-query"),
  searchMode: document.querySelector("#search-mode"),
  searchCancel: document.querySelector("#search-cancel"),
});

initPanelInteractionService({
  panels,
  currentActiveSide: () => activeSide,
  detectedDrives: () => detectedDrives,
  preferences: () => preferences,
  navigate,
  renderPanel: (side, opts) =>
    renderPanel(side, panels, activeSide, detectedDrives, preferences, opts),
  bindDriveButtons,
  getSelected,
  transferWithConflicts,
  askForName,
  showContextMenu,
  showBackgroundContextMenu,
  updateSummary,
  handleDrop,
  onDirectoryViewChange: (side) =>
    saveDirectoryViewState(panels[side].path, panels[side]),
  onOpenDirectorySets: (side, event) => {
    directorySetMenuSide = side;

    // Preserve your exact rich HTML generation and styling logic
    if (!preferences.directorySets || preferences.directorySets.length === 0) {
      directorySetMenu.innerHTML =
        '<div class="menu-item" style="padding: 8px 12px; color: #666;">No directory sets saved</div>';
    } else {
      const orderedSets = orderedDirectorySets();
      const groups = groupDirectorySets(orderedSets);
      const renderGroup = (items, title) =>
        items.length
          ? `<div class="directory-set-menu-group-title">${title}</div>${items
              .map(
                ({ set, index }) =>
                  `<button role="menuitem" data-menu-directory-set="${index}"><strong>${escapeHtml(directorySetLabel(set))}</strong><span class="directory-set-locations">${directorySetDetails(
                    set,
                  )
                    .map(
                      ([label, directory]) =>
                        `<span class="directory-set-location-label">${escapeHtml(label)}</span><span class="directory-set-location-path">${escapeHtml(directory || "")}</span>`,
                    )
                    .join("")}</span></button>`,
              )
              .join("")}`
          : "";
      directorySetMenu.innerHTML = orderedSets.length
        ? `${renderGroup(groups.single, "Single directory")}${renderGroup(groups.pair, "Left / Right pair")}`
        : '<div class="directory-set-menu-empty">No directory sets saved.</div>';
    }

    // Safely resolve the actual <button> element in case an inner icon/span was clicked
    const el =
      event instanceof Event ? event.currentTarget || event.target : event;
    const buttonEl = el?.closest ? el.closest("button") || el : el;

    if (!buttonEl || typeof buttonEl.getBoundingClientRect !== "function")
      return;

    // Unhide first so the browser can accurately measure offsetWidth/height
    directorySetMenu.hidden = false;

    const bounds = buttonEl.getBoundingClientRect();
    const menuWidth = directorySetMenu.offsetWidth;
    const menuHeight = directorySetMenu.offsetHeight;

    // Align the right edge of the pop-up menu with the right edge of the button
    const left = Math.max(
      8,
      Math.min(bounds.right - menuWidth, innerWidth - menuWidth - 8),
    );

    const below = bounds.bottom + 6;
    const top =
      below + menuHeight <= innerHeight - 8
        ? below
        : Math.max(8, bounds.top - menuHeight - 6);

    directorySetMenu.style.left = `${left}px`;
    directorySetMenu.style.top = `${top}px`;
  },
});

initLayoutService({
  workspaceElement,
  splitterElement,
  savedPanelRatio: savedLayout.panelRatio,
  persistLayout: () => persistLayout(panels, layoutInitialized),
});

// ============================================================================
// 4. STORAGE PERSISTENCE & THEME SYNC
// ============================================================================

window.addEventListener("storage", (event) => {
  if (event.key !== "koa-settings") return;
  try {
    savedPreferences = event.newValue ? JSON.parse(event.newValue) : {};
    preferences = { ...defaultPreferences, ...savedPreferences };
    preferences.keyboardShortcuts = normalizeKeyboardShortcuts(preferences.keyboardShortcuts);
    preferences.fontSettings = normalizeFontSettings(preferences.fontSettings);
    if (typeof preferences.thumbnailCachePath !== "string")
      preferences.thumbnailCachePath = "";
    if (
      !preferences.directoryViewStates ||
      typeof preferences.directoryViewStates !== "object" ||
      Array.isArray(preferences.directoryViewStates)
    )
      preferences.directoryViewStates = {};
    if (!["manual", "alphabetical"].includes(preferences.directorySetSort))
      preferences.directorySetSort = "manual";
    if (!Array.isArray(savedPreferences.directorySets)) {
      preferences.directorySets = (savedPreferences.bookmarks || []).map(
        (directory) => ({
          type: "single",
          path: directory,
          openIn: "active",
          name: "",
        }),
      );
    }
    delete preferences.bookmarks;
    document.documentElement.dataset.theme = preferences.theme;
    applyFontSettings();
    if (layoutInitialized) {
      restoreDirectoryViewState(panels.left.path, panels.left);
      restoreDirectoryViewState(panels.right.path, panels.right);
      renderPanel("left", panels, activeSide, detectedDrives, preferences);
      bindPanel(
        "left",
        () => activeSide,
        (s) => {
          activeSide = s;
        },
        applyThumbnailSize,
      );
      renderPanel("right", panels, activeSide, detectedDrives, preferences);
      bindPanel(
        "right",
        () => activeSide,
        (s) => {
          activeSide = s;
        },
        applyThumbnailSize,
      );
    }
    if (!settingsBackdrop.hidden && !getDirectorySetDraft())
      renderSettingsCategory();
  } catch {
    /* Keep the current window usable if another instance writes malformed settings. */
  }
});

persistPreferences(preferences);

// ============================================================================
// 6, 7, 8. DIALOGS, PROPERTIES & CONFLICT RESOLUTION
// ============================================================================

// Initialize the dialogs service with DOM elements and preferences
initDialogsService({
  preferences: () => preferences,
  propertiesBackdrop,
  conflictBackdrop,
  conflictItems,
  conflictActions,
  conflictRename,
  conflictRenameInput,
  nameDialogBackdrop,
  nameDialogInput,
});

// Folder size progress listener (relies on activeFolderSizeRequest from service)
window.fileManager.onFolderSizeProgress((progress) => {
  if (propertiesBackdrop.hidden) return;
  const sizeEl = document.querySelector("#properties-size");
  const fileCountEl = document.querySelector("#properties-file-count");
  const folderCountEl = document.querySelector("#properties-folder-count");
  const scanStatusEl = document.querySelector("#properties-scan-status");

  if (sizeEl)
    sizeEl.textContent = `${formatSize(progress.totalBytes, false)} so far`;
  if (fileCountEl) fileCountEl.textContent = String(progress.fileCount);
  if (folderCountEl) folderCountEl.textContent = String(progress.folderCount);
  if (scanStatusEl)
    scanStatusEl.textContent = "Calculating folder size and contents…";
});

// Make dialogs draggable
[
  [".settings-dialog", ".settings-header"],
  [".conflict-dialog", ".conflict-header"],
  [".name-dialog", "h2"],
  [".about-dialog", "h2"],
  [".properties-dialog", ".properties-header"],
].forEach(([dialogSelector, handleSelector]) =>
  makeDialogDraggable(dialogSelector, handleSelector),
);

// Conflict resolution DOM event bindings
conflictItems.addEventListener("click", (event) => {
  const choice = event.target.closest("[data-conflict-choice]")?.dataset
    .conflictChoice;
  if (choice)
    finishConflictDecision({ choice, applyToAll: conflictApplyAll.checked });
});

conflictActions.addEventListener("click", (event) => {
  const choice = event.target.closest("[data-conflict-choice]")?.dataset
    .conflictChoice;
  if (!choice) return;
  if (choice === "rename") {
    conflictRename.hidden = false;
    conflictRenameInput.focus();
    conflictRenameInput.select();
    return;
  }
  finishConflictDecision({ choice, applyToAll: conflictApplyAll.checked });
});

document
  .querySelector("[data-conflict-confirm-rename]")
  .addEventListener("click", () => {
    const name = conflictRenameInput.value.trim();
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
      toast("Enter a valid file name");
      return;
    }
    finishConflictDecision({ choice: "rename", name });
  });

conflictRenameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    document.querySelector("[data-conflict-confirm-rename]").click();
  }
});

// ============================================================================
// 9. NAVIGATION & PANEL CORE LOGIC
// ============================================================================

async function navigate(
  side,
  directory,
  { historyMode = "push", historyIndex = -1, suppressToast = false } = {},
) {
  const panel = panels[side];
  const previousPath = panel.path;
  if (panel.path) saveDirectoryViewState(panel.path, panel);
  panel.thumbnailGeneration += 1;
  if (panel.searchId) window.fileManager.cancelSearch(panel.searchId);
  panel.searchId = null;
  panel.searchRoot = null;
  setStatus("Loading folder…");
  try {
    const result = await window.fileManager.list(directory);
    panel.path = result.path;
    restoreDirectoryViewState(panel.path, panel);
    panel.entries = result.entries;
    if (panel.watchPath !== result.path) {
      const watchedPath = result.path;
      panel.watchPath = watchedPath;
      window.fileManager
        .watchDirectory(side, watchedPath)
        .then((watchResult) => {
          if (!watchResult.ok && panel.watchPath === watchedPath)
            panel.watchPath = null;
        })
        .catch(() => {
          if (panel.watchPath === watchedPath) panel.watchPath = null;
        });
    }
    if (historyMode === "move") panel.historyIndex = historyIndex;
    else if (historyMode === "push") {
      if (previousPath === result.path) {
        const currentHistoryIndex = panel.history[panel.historyIndex] === result.path
          ? panel.historyIndex
          : panel.history.lastIndexOf(result.path);
        if (currentHistoryIndex >= 0) panel.historyIndex = currentHistoryIndex;
        else {
          panel.history = [result.path];
          panel.historyIndex = 0;
        }
      } else {
        const previousHistoryIndex = panel.history[panel.historyIndex] === previousPath
          ? panel.historyIndex
          : panel.history.lastIndexOf(previousPath);
        if (previousHistoryIndex >= 0) panel.historyIndex = previousHistoryIndex;
        panel.history = panel.history.slice(0, panel.historyIndex + 1);
        panel.history.push(result.path);
        panel.historyIndex = panel.history.length - 1;
      }
    }
    panel.selected.clear();
    renderPanel(side, panels, activeSide, detectedDrives, preferences);
    bindPanel(
      side,
      () => activeSide,
      (s) => {
        activeSide = s;
      },
      applyThumbnailSize,
    );
    persistLayout(panels, layoutInitialized);
    setStatus("Ready");

    // Update toolbar back/forward button states after successful navigation
    updateToolbarState(panels, activeSide);

    return true;
  } catch (error) {
    if (panel.view === "icons")
      loadThumbnailImages(side, panel.thumbnailGeneration);

    if (!suppressToast) {
      toast(`Could not open folder: ${error.message}`);
      setStatus("Could not load folder");
    }

    return false;
  }
}

// ============================================================================
// 11. THUMBNAILS, STATUS & HISTORY
// ============================================================================

bindHistoryLongPress();

window.fileManager.onDirectoryChanged(({ side, directory }) => {
  const panel = panels[side];
  if (!panel || panel.path !== directory) return;
  window.fileManager
    .list(directory)
    .then((result) => {
      if (panel.path !== directory) return;
      panel.entries = result.entries;
      const availablePaths = new Set(result.entries.map((entry) => entry.path));
      for (const selectedPath of panel.selected) {
        if (!availablePaths.has(selectedPath))
          panel.selected.delete(selectedPath);
      }
      renderPanel(side, panels, activeSide, detectedDrives, preferences);
      bindPanel(
        side,
        () => activeSide,
        (s) => {
          activeSide = s;
        },
        applyThumbnailSize,
      );
    })
    .catch(() => {});
});

document.addEventListener("auxclick", (event) => {
  if (event.button !== 3 && event.button !== 4) return;
  event.preventDefault();
  event.stopPropagation();
  moveHistory(activeSide, event.button === 3 ? -1 : 1);
});

// ============================================================================
// 12. DIRECTORY SETS, BOOKMARKS & SETTINGS MODAL
// ============================================================================

directorySetMenu.addEventListener("click", async (event) => {
  const item = event.target.closest("[data-menu-directory-set]");
  if (!item) return;
  const set = preferences.directorySets[Number(item.dataset.menuDirectorySet)];
  const side = directorySetMenuSide || activeSide;
  closeDirectorySetMenu();
  if (set) await openDirectorySet(set, side);
});

// ============================================================================
// 14. CONTEXT MENUS & CLIPBOARD OPERATIONS
// ============================================================================

function showContextMenu(x, y, side, entry) {
  const topActions = [
    ["Cut", "Ctrl+X", "cut", () => copySelection(side, true)],
    ["Copy", "Ctrl+C", "copy", () => copySelection(side, false)],
    ["Paste", "Ctrl+V", "paste", () => pasteSelection(side)],
    ["Rename", "", "rename", () => renameSelection(side)],
    ["Delete", "Delete", "delete", () => deleteSelection(side)],
  ];

  const mainActions = [
    [
      "Open",
      "Enter",
      () =>
        window.fileManager
          .open(entry.path)
          .then(
            (result) => result.navigateTo && navigate(side, result.navigateTo),
          ),
    ],
  ];

  if (entry.isDirectory) {
    mainActions.push([
      "Open in File Explorer",
      "",
      () => window.fileManager.openInFileManager(entry.path),
    ]);
  }

  mainActions.push([
    "Properties",
    "",
    async () => {
      try {
        showProperties(await window.fileManager.properties(entry.path));
      } catch (error) {
        toast(`Could not open Properties: ${error.message}`);
      }
    },
  ]);

  const topRowHtml = `
    <div class="context-menu-top-row">
      ${topActions
        .map(
          ([label, shortcut, actionKey], i) => `
        <button role="menuitem" class="context-top-button" data-top-action="${actionKey}" title="${label}">
          ${actionIcon(actionKey)}
          <span>${label}</span>
        </button>
      `,
        )
        .join("")}
    </div>
    <div class="menu-separator"></div>
  `;

  const mainHtml = mainActions
    .map(
      ([label, shortcut], index) =>
        `<button role="menuitem" data-menu-index="${index}">${label}<kbd>${shortcut}</kbd></button>`,
    )
    .join("");

  menu.innerHTML = topRowHtml + mainHtml;
  menu.dataset.menuKind = "object";
  backgroundMenuRequest += 1;
  menu.hidden = false;
  updatePasteControls();
  menu.style.left = `${Math.min(x, innerWidth - 230)}px`;
  menu.style.top = `${Math.min(y, innerHeight - 280)}px`;

  // Bind top toolbar actions
  menu.querySelectorAll("[data-top-action]").forEach((button) => {
    button.addEventListener("click", () => {
      menu.hidden = true;
      const actionKey = button.dataset.topAction;
      if (actionKey === "cut") copySelection(side, true);
      else if (actionKey === "copy") copySelection(side, false);
      else if (actionKey === "paste") pasteSelection(side);
      else if (actionKey === "rename") renameSelection(side);
      else if (actionKey === "delete") deleteSelection(side);
    });
  });

  // Bind main menu actions
  menu.querySelectorAll("[data-menu-index]").forEach((button) => {
    button.addEventListener("click", () => {
      menu.hidden = true;
      const index = Number(button.dataset.menuIndex);
      mainActions[index][2]();
    });
  });

  document.addEventListener("mousedown", hideMenu, { once: true });
}

function showBackgroundContextMenu(x, y, side) {
  const panel = panels[side];
  const menuRequest = ++backgroundMenuRequest;
  const option = (label, attributes, selected) =>
    `<button role="menuitemradio" aria-checked="${selected}" ${attributes}>${label}<span class="context-choice-indicator">${selected ? "●" : ""}</span></button>`;
  menu.innerHTML = `
    <div class="context-menu-top-row"><button role="menuitem" class="context-top-button" data-background-action="paste" title="Paste">${actionIcon("paste")}<span>Paste</span></button></div>
    <div class="menu-separator"></div>
    <div class="context-menu-item context-submenu-parent">
      <button role="menuitem" data-submenu-trigger aria-haspopup="true" aria-expanded="false">View<span aria-hidden="true">›</span></button>
      <div class="context-submenu" hidden>
        ${option("Extra Large Icons", 'data-view-preset="160"', panel.view === "icons" && panel.iconSize === 160)}
        ${option("Large Icons", 'data-view-preset="128"', panel.view === "icons" && panel.iconSize === 128)}
        ${option("Medium Icons", 'data-view-preset="96"', panel.view === "icons" && panel.iconSize === 96)}
        ${option("Small Icons", 'data-view-preset="64"', panel.view === "icons" && panel.iconSize === 64)}
        ${option("Details", 'data-view-preset="details"', panel.view === "details")}
      </div>
    </div>
    <div class="context-menu-item context-submenu-parent">
      <button role="menuitem" data-submenu-trigger aria-haspopup="true" aria-expanded="false">Sort<span aria-hidden="true">›</span></button>
      <div class="context-submenu" hidden>
        ${option("Name", 'data-sort-by="name"', panel.sortBy === "name")}
        ${option("Date modified", 'data-sort-by="modified"', panel.sortBy === "modified")}
        ${option("Type", 'data-sort-by="type"', panel.sortBy === "type")}
        ${option("Size", 'data-sort-by="size"', panel.sortBy === "size")}
        <div class="menu-separator"></div>
        ${option("Ascending", 'data-sort-direction="asc"', panel.sortDirection === "asc")}
        ${option("Descending", 'data-sort-direction="desc"', panel.sortDirection === "desc")}
      </div>
    </div>
    <div class="menu-separator"></div>
    <div class="context-menu-item context-submenu-parent">
      <button role="menuitem" data-submenu-trigger aria-haspopup="true" aria-expanded="false">New<span aria-hidden="true">›</span></button>
      <div class="context-submenu" hidden><button role="menuitem" data-background-action="folder">Folder</button><button role="menuitem" data-background-action="shortcut">Shortcut</button></div>
    </div>
    <div class="menu-separator"></div>
    <button role="menuitem" data-background-action="properties">Properties</button><button role="menuitem" data-background-action="explorer">Open in File Explorer</button>
    <div class="menu-separator"></div>
    <div class="context-menu-item context-submenu-parent">
      <button role="menuitem" data-submenu-trigger aria-haspopup="true" aria-expanded="false">Open in Terminal<span aria-hidden="true">›</span></button>
      <div class="context-submenu terminal-submenu" hidden>
        <button role="menuitem" data-terminal-kind="powershell"><span class="terminal-menu-label"><span class="terminal-menu-fallback" aria-hidden="true">&gt;_</span><span>PowerShell</span></span></button>
        <div class="menu-separator" data-terminal-separator hidden></div>
        <div class="terminal-distro-list"><span class="terminal-menu-loading">Detecting WSL distributions…</span></div>
      </div>
    </div>`;
  menu.dataset.menuKind = "background";
  menu.hidden = false;
  updatePasteControls();
  const menuWidth = menu.offsetWidth;
  const menuHeight = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menuWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menuHeight - 8))}px`;
  menu.querySelectorAll(".context-submenu-parent").forEach((submenuParent) => {
    const submenuButton = submenuParent.querySelector("[data-submenu-trigger]");
    const submenu = submenuParent.querySelector(".context-submenu");
    const showSubmenu = () => {
      submenu.hidden = false;
      submenuButton.setAttribute("aria-expanded", "true");
      const rect = menu.getBoundingClientRect();
      submenuParent.classList.toggle("opens-left", rect.right + 190 > innerWidth);
    };
    const hideSubmenu = () => {
      submenu.hidden = true;
      submenuButton.setAttribute("aria-expanded", "false");
    };
    submenuParent.addEventListener("mouseenter", showSubmenu);
    submenuParent.addEventListener("mouseleave", hideSubmenu);
    submenuButton.addEventListener("focus", showSubmenu);
    submenuButton.addEventListener("click", showSubmenu);
  });
  const dismissBackgroundMenu = (event) => {
    if (menu.contains(event.target)) return;
    menu.hidden = true;
    document.removeEventListener("mousedown", dismissBackgroundMenu);
  };
  document.addEventListener("mousedown", dismissBackgroundMenu);

  menu.querySelector(".terminal-submenu").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-terminal-kind]");
    if (!button) return;
    const request = {
      kind: button.dataset.terminalKind,
      distribution: button.dataset.distribution || undefined,
      directory: panels[side].path,
    };
    menu.hidden = true;
    document.removeEventListener("mousedown", dismissBackgroundMenu);
    const result = await window.fileManager.openTerminal(request);
    if (!result?.ok) toast(result?.error || "Could not open the terminal.");
  });
  window.fileManager.terminalMenuOptions().then((options) => {
    if (menu.hidden || menuRequest !== backgroundMenuRequest || menu.dataset.menuKind !== "background") return;
    const powershellButton = menu.querySelector('[data-terminal-kind="powershell"]');
    if (powershellButton && options?.powershell?.icon) {
      powershellButton.querySelector(".terminal-menu-fallback")?.remove();
      powershellButton.querySelector(".terminal-menu-label").insertAdjacentHTML(
        "afterbegin",
        `<img class="terminal-menu-icon" src="${options.powershell.icon}" alt="">`,
      );
    }
    const distroList = menu.querySelector(".terminal-distro-list");
    const separator = menu.querySelector("[data-terminal-separator]");
    if (!distroList) return;
    if (!options?.distributions?.length) {
      const message = options?.error
        ? `WSL unavailable: ${options.error}`
        : "No WSL distributions found";
      distroList.innerHTML = `<span class="terminal-menu-empty" title="${escapeHtml(message)}">${escapeHtml(message)}</span>`;
    } else {
      if (separator) separator.hidden = false;
      distroList.innerHTML = options.distributions.map(({ name, icon }) => `
        <button role="menuitem" data-terminal-kind="wsl" data-distribution="${escapeHtml(name)}">
          <span class="terminal-menu-label">${icon ? `<img class="terminal-menu-icon" src="${icon}" alt="">` : '<span class="terminal-menu-fallback" aria-hidden="true">&gt;_</span>'}<span>${escapeHtml(name)}</span></span>
        </button>`).join("");
    }
    const menuHeight = menu.offsetHeight;
    menu.style.top = `${Math.max(8, Math.min(Number.parseFloat(menu.style.top) || y, innerHeight - menuHeight - 8))}px`;
  }).catch((error) => {
    const distroList = menu.querySelector(".terminal-distro-list");
    if (distroList && !menu.hidden && menuRequest === backgroundMenuRequest) {
      const message = `WSL unavailable: ${error.message || error}`;
      distroList.innerHTML = `<span class="terminal-menu-empty" title="${escapeHtml(message)}">${escapeHtml(message)}</span>`;
    }
  });

  const applyPanelMenuChange = () => {
    activeSide = side;
    saveDirectoryViewState(panel.path, panel);
    renderPanel(side, panels, activeSide, detectedDrives, preferences);
    bindPanel(side, () => activeSide, (nextSide) => { activeSide = nextSide; }, applyThumbnailSize);
    updateToolbarState(panels, activeSide);
    persistLayout(panels, layoutInitialized);
    menu.hidden = true;
    document.removeEventListener("mousedown", dismissBackgroundMenu);
  };

  menu.querySelectorAll("[data-view-preset]").forEach((button) =>
    button.addEventListener("click", () => {
      const preset = button.dataset.viewPreset;
      if (preset === "details") panel.view = "details";
      else {
        panel.view = "icons";
        panel.iconSize = Number(preset);
        panel.thumbnailSizeCustomized = true;
      }
      applyPanelMenuChange();
    }),
  );
  menu.querySelectorAll("[data-sort-by]").forEach((button) =>
    button.addEventListener("click", () => {
      panel.sortBy = button.dataset.sortBy;
      applyPanelMenuChange();
    }),
  );
  menu.querySelectorAll("[data-sort-direction]").forEach((button) =>
    button.addEventListener("click", () => {
      panel.sortDirection = button.dataset.sortDirection;
      applyPanelMenuChange();
    }),
  );

  menu.querySelectorAll("[data-background-action]").forEach((button) =>
    button.addEventListener("click", async () => {
      const action = button.dataset.backgroundAction;
      menu.hidden = true;
      document.removeEventListener("mousedown", dismissBackgroundMenu);
      if (action === "folder") {
        await createFolder(side);
      } else if (action === "paste") {
        await pasteSelection(side);
      } else if (action === "shortcut") {
        try {
          const result = await window.fileManager.createShortcutWizard(
            panels[side].path,
          );
          await navigate(side, panels[side].path);
          if (result.created) toast("Shortcut created");
        } catch (error) {
          toast(error.message);
        }
      } else if (action === "properties") {
        try {
          showProperties(
            await window.fileManager.properties(panels[side].path),
          );
        } catch (error) {
          toast(`Could not open Properties: ${error.message}`);
        }
      } else if (action === "explorer") {
        const result = await window.fileManager.openInFileManager(
          panels[side].path,
        );
        if (result?.error) toast(result.error);
      }
    }),
  );
}

function hideMenu(event) {
  if (!menu.contains(event.target)) menu.hidden = true;
}

async function handleDrop(event, destinationSide, destination) {
  let payload = null;
  let paths = [];
  let sourceSide = null;
  let isNativeDrop = false;
  try {
    const appPayload = event.dataTransfer.getData("application/x-koa-files");
    if (appPayload) payload = JSON.parse(appPayload);
  } catch {
    payload = null;
  }
  if (payload?.paths?.length) {
    paths = payload.paths;
    sourceSide = payload.side;
  } else {
    isNativeDrop = true;
    paths = Array.from(event.dataTransfer.files || [])
      .map((file) => {
        try {
          return window.fileManager.pathForDroppedFile(file);
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    sourceSide = Object.keys(panels).find((side) =>
      paths.some((filePath) =>
        panels[side].entries.some((entry) => entry.path === filePath),
      ),
    );
  }
  if (!paths.length) return;
  const normalizePath = (value) => value.replace(/[\\/]+$/, "").toLocaleLowerCase();
  const sameFolderDrop = paths.every((source) => {
    const separator = Math.max(source.lastIndexOf("/"), source.lastIndexOf("\\"));
    const sourceParent = separator < 0 ? "" : source.slice(0, separator);
    return normalizePath(sourceParent) === normalizePath(destination);
  });
  if (isNativeDrop || sameFolderDrop) {
    openDropActionMenu(
      paths,
      { side: destinationSide, path: destination },
      event.clientX,
      event.clientY,
      sourceSide,
    );
    return;
  }
  const operation = event.ctrlKey ? "copy" : "move";
  const result = await transferWithConflicts({
    sources: paths,
    destination,
    operation,
  });
  const failed = result.find(
    (item) => !item.ok && !item.cancelled && !item.skipped,
  );
  const cancelled = result.some((item) => item.cancelled);
  await Promise.all([
    navigate("left", panels.left.path),
    navigate("right", panels.right.path),
  ]);
  const succeeded = result.filter((item) => item.ok && !item.unchanged).length;
  const unchanged = result.filter((item) => item.unchanged).length;
  const skipped = result.filter((item) => item.skipped).length;
  if (failed) toast(failed.error);
  else if (cancelled)
    toast(
      succeeded
        ? `${operation === "copy" ? "Copied" : "Moved"} ${succeeded} item${succeeded === 1 ? "" : "s"}; remaining items skipped`
        : "Transfer cancelled",
    );
  else if (skipped && succeeded)
    toast(
      `${operation === "copy" ? "Copied" : "Moved"} ${succeeded} item${succeeded === 1 ? "" : "s"}; skipped ${skipped} existing item${skipped === 1 ? "" : "s"}`,
    );
  else if (skipped)
    toast(`Skipped ${skipped} existing item${skipped === 1 ? "" : "s"}`);
  else if (unchanged && !succeeded) toast("Already in this folder");
  else
    toast(
      `${operation === "copy" ? "Copied" : "Moved"} ${succeeded} item${succeeded === 1 ? "" : "s"}`,
    );
}

// ============================================================================
// 15. DRAG & DROP BETWEEN PANELS
// ============================================================================

document.addEventListener("pointerdown", (event) => {
  handlePointerDown(event, panels, getSelected);
});

document.addEventListener("pointermove", (event) => {
  handlePointerMove(event, refreshSelection);
});

window.addEventListener("pointerup", handlePointerUp);

window.addEventListener("pointercancel", handlePointerCancel);

document.addEventListener("contextmenu", (event) => {
  if (shouldSuppressRightContext(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  const row = event.target.closest?.("[data-entry]");
  const panelElement = row?.closest(".panel");
  if (!row || !panelElement) return;
  event.preventDefault();
  const side = panelElement.dataset.panel;
  const entry = panels[side]?.entries[Number(row.dataset.entry)];
  if (!entry || getRightDragCandidate()?.dragging) return;
  activeSide = side;
  if (!panels[side].selected.has(entry.path)) {
    panels[side].selected.clear();
    panels[side].selected.add(entry.path);
  }
  refreshSelection(side);
  showContextMenu(event.clientX, event.clientY, side, entry);
  event.stopPropagation();
}, true);

dropActionMenu.addEventListener("click", async (event) => {
  const choice = event.target.closest("[data-drop-choice]")?.dataset.dropChoice;
  if (choice) await executeDropAction(choice);
});

document.addEventListener("mousedown", (event) => {
  if (
    directorySetMenu.contains(event.target) ||
    event.target.closest('[data-action="directory-sets"]')
  )
    return;
  closeDirectorySetMenu();
});

// ============================================================================
// 16. GLOBAL EVENT LISTENERS & KEYBOARD SHORTCUTS
// ============================================================================

document.addEventListener("click", (event) => {
  const panelElement = event.target.closest(".panel");
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (panelElement) activeSide = panelElement.dataset.panel;
  else if (!action) return;
  document
    .querySelectorAll(".panel")
    .forEach((panel) =>
      panel.classList.toggle("is-active", panel.dataset.panel === activeSide),
    );
  updateSummary();
  if (action === "copy") copySelection(activeSide, false);
  if (action === "cut") copySelection(activeSide, true);
  if (action === "paste") pasteSelection();
  if (action === "rename") renameSelection(activeSide);
  if (action === "delete") deleteSelection(activeSide);
  if (action === "new-folder") createFolder(activeSide);
  if (action === "about") openAbout(aboutBackdrop);
  if (action === "back") {
    moveHistory(activeSide, -1);
    updateToolbarState(panels, activeSide);
  }
  if (action === "forward") {
    moveHistory(activeSide, 1);
    updateToolbarState(panels, activeSide);
  }
});

const keyboardSelectionAnchors = { left: null, right: null };
const keyboardSelectionHeads = { left: null, right: null };

function selectPanelItem(side, direction, extendSelection) {
  const panel = panels[side];
  const panelElement = document.querySelector(`.panel[data-panel="${side}"]`);
  const parentItem = panelElement?.querySelector('[data-special-entry="up"]:not(.disabled)');
  const items = [
    ...(parentItem ? [{ element: parentItem, path: "__UP__" }] : []),
    ...[...(panelElement?.querySelectorAll("[data-entry]") || [])]
      .map((element) => ({ element, path: panel.entries[Number(element.dataset.entry)]?.path }))
      .filter(({ path }) => Boolean(path)),
  ];
  if (!items.length) return;
  let currentIndex = items.findIndex(({ path }) => panel.selected.has(path));
  if (currentIndex < 0) currentIndex = direction > 0 ? -1 : items.length;
  let targetIndex = Math.max(0, Math.min(items.length - 1, currentIndex + direction));
  let target = items[targetIndex];
  if (!extendSelection) {
    panel.selected.clear();
    panel.selected.add(target.path);
    keyboardSelectionAnchors[side] = target.path;
    keyboardSelectionHeads[side] = target.path;
  } else {
    const selectableItems = items.filter(({ path }) => path !== "__UP__");
    if (!selectableItems.length) return;
    const selectedIndices = selectableItems
      .map(({ path }, index) => panel.selected.has(path) ? index : -1)
      .filter((index) => index >= 0);
    if (!selectedIndices.length && panel.selected.has("__UP__") && direction < 0) return;
    let anchorIndex = selectableItems.findIndex(({ path }) => path === keyboardSelectionAnchors[side]);
    let headIndex = selectableItems.findIndex(({ path }) => path === keyboardSelectionHeads[side]);
    if (
      anchorIndex < 0 ||
      headIndex < 0 ||
      !panel.selected.has(keyboardSelectionAnchors[side]) ||
      !panel.selected.has(keyboardSelectionHeads[side])
    ) {
      if (selectedIndices.length) {
        anchorIndex = selectedIndices[0];
        headIndex = selectedIndices.at(-1);
      } else {
        anchorIndex = direction > 0 ? 0 : selectableItems.length - 1;
        headIndex = direction > 0 ? -1 : selectableItems.length;
      }
      keyboardSelectionAnchors[side] = selectableItems[anchorIndex].path;
    }
    targetIndex = Math.max(0, Math.min(selectableItems.length - 1, headIndex + direction));
    target = selectableItems[targetIndex];
    keyboardSelectionHeads[side] = selectableItems[targetIndex].path;
    panel.selected.clear();
    selectableItems.slice(Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex) + 1)
      .forEach(({ path }) => panel.selected.add(path));
  }
  refreshSelection(side);
  target.element.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function selectAllPanelItems(side) {
  const panel = panels[side];
  const panelElement = document.querySelector(`.panel[data-panel="${side}"]`);
  const items = [...(panelElement?.querySelectorAll("[data-entry]") || [])]
    .map((element) => panel.entries[Number(element.dataset.entry)])
    .filter(Boolean);
  panel.selected.clear();
  items.forEach((entry) => panel.selected.add(entry.path));
  keyboardSelectionAnchors[side] = items[0]?.path || null;
  keyboardSelectionHeads[side] = items.at(-1)?.path || null;
  refreshSelection(side);
}

document.addEventListener("keydown", async (event) => {
  if (!settingsBackdrop.hidden) {
    const captureButton = event.target.closest?.("[data-shortcut-capture][data-recording='true']");
    if (captureButton) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        captureButton.dataset.recording = "false";
        captureButton.textContent = formatShortcut(
          preferences.keyboardShortcuts[captureButton.dataset.shortcutId][Number(captureButton.dataset.shortcutIndex)],
        );
        return;
      }
      const binding = shortcutFromEvent(event);
      if (!binding) {
        captureButton.textContent = "Press a key…";
        return;
      }
      const actionId = captureButton.dataset.shortcutId;
      const bindingIndex = Number(captureButton.dataset.shortcutIndex);
      const duplicate = keyboardShortcutDefinitions.some(({ id }) =>
        (preferences.keyboardShortcuts[id] || []).some((existing, index) =>
          !(id === actionId && index === bindingIndex) && existing.toLowerCase() === binding.toLowerCase(),
        ),
      );
      if (duplicate) {
        captureButton.textContent = "Already assigned";
        setTimeout(() => {
          if (captureButton.isConnected && captureButton.dataset.recording === "true")
            captureButton.textContent = "Press a key…";
        }, 900);
        return;
      }
      preferences.keyboardShortcuts[actionId][bindingIndex] = binding;
      persistPreferences(preferences);
      captureButton.dataset.recording = "false";
      captureButton.textContent = formatShortcut(binding);
      return;
    }
  }
  if (!fontPickerBackdrop.hidden) {
    if (event.key === "Escape") closeFontPicker();
    return;
  }
  if (!nameDialogBackdrop.hidden) {
    if (event.key === "Escape") finishNameDialog(null);
    return;
  }
  if (!aboutBackdrop.hidden) {
    if (event.key === "Escape") closeAbout(aboutBackdrop);
    return;
  }
  if (!propertiesBackdrop.hidden) {
    if (event.key === "Escape") closeProperties();
    return;
  }
  if (!conflictBackdrop.hidden) {
    if (event.key === "Escape") finishConflictDecision({ choice: "cancel" });
    return;
  }
  if (!settingsBackdrop.hidden) {
    if (event.key === "Escape") closeSettings();
    return;
  }
  if (!directorySetMenu.hidden && event.key === "Escape") {
    closeDirectorySetMenu();
    return;
  }
  const target = event.target;
  const isEditingText =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

  if (event.key === "Tab") event.preventDefault();
  if (isEditingText && event.key !== "Tab") return;

  const shortcutAction = keyboardShortcutDefinitions
    .filter(({ id }) => id !== "undo")
    .flatMap(({ id }) => (preferences.keyboardShortcuts[id] || []).map((binding, index) => ({ id, binding, index })))
    .find(({ binding }) => shortcutMatches(event, binding));
  if (shortcutAction) {
    event.preventDefault();
    const side = activeSide;
    const panel = panels[side];
    if (shortcutAction.id === "cut") copySelection(side, true);
    else if (shortcutAction.id === "copy") copySelection(side, false);
    else if (shortcutAction.id === "paste") await pasteSelection();
    else if (shortcutAction.id === "delete") await deleteSelection(side);
    else if (shortcutAction.id === "switchPanel") {
      activeSide = side === "left" ? "right" : "left";
      document.querySelectorAll(".panel").forEach((panelElement) =>
        panelElement.classList.toggle("is-active", panelElement.dataset.panel === activeSide),
      );
      updateSummary();
      updateToolbarState(panels, activeSide);
    } else if (shortcutAction.id === "previousHistory") {
      await moveHistory(side, -1);
      updateToolbarState(panels, side);
    } else if (shortcutAction.id === "nextHistory") {
      await moveHistory(side, 1);
      updateToolbarState(panels, side);
    } else if (shortcutAction.id === "parentDirectory") {
      const parts = pathParts(panel.path);
      if (parts.length > 1) await navigate(side, parts.at(-2).path);
    } else if (["previousItem", "nextItem", "selectAdjacent"].includes(shortcutAction.id)) {
      const direction = shortcutAction.id === "previousItem"
        ? -1
        : shortcutAction.id === "nextItem"
          ? 1
          : shortcutAction.index === 0 ? -1 : 1;
      selectPanelItem(side, direction, shortcutAction.id === "selectAdjacent");
    } else if (shortcutAction.id === "rename") await renameSelection(side);
    else if (shortcutAction.id === "newFolder") await createFolder(side, side);
    else if (shortcutAction.id === "refresh") {
      document.querySelector(`.panel[data-panel="${side}"] [data-action="refresh"]`)?.click();
    }
    else if (shortcutAction.id === "selectAll") selectAllPanelItems(side);
    return;
  }

  if (
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    /^\p{L}$/u.test(event.key)
  ) {
    const panel = panels[activeSide];
    const panelEl = document.querySelector(
      `.panel[data-panel="${activeSide}"]`,
    );
    const key = event.key.toLocaleLowerCase();
    const match = [...(panelEl?.querySelectorAll("[data-entry]") || [])].find(
      (item) => {
        const name =
          item.querySelector(".file-name")?.textContent ||
          item.querySelector(".tile-name")?.textContent ||
          "";
        return name.toLocaleLowerCase().startsWith(key);
      },
    );
    if (match) {
      const entry = panel.entries[Number(match.dataset.entry)];
      if (entry) {
        panel.selected.clear();
        panel.selected.add(entry.path);
        refreshSelection(activeSide);
        match.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  } else if (event.key === "Enter") {
    if (panels[activeSide].selected.has("__UP__")) {
      const parts = pathParts(panels[activeSide].path);
      if (parts.length > 1) await navigate(activeSide, parts.at(-2).path);
      return;
    }
    const entry = getSelected(activeSide)[0];
    if (entry) {
      const result = await window.fileManager.open(entry.path);
      if (result.navigateTo) navigate(activeSide, result.navigateTo);
    }
  } else if (event.key === "Escape") {
    menu.hidden = true;
    historyMenu.hidden = true;
    dropActionMenu.hidden = true;
    pendingRightDrop = null;
    if (!settingsBackdrop.hidden) closeSettings();
  }
});

// ============================================================================
// 17. SETTINGS & DIALOG BINDINGS
// ============================================================================

const updateMaximizeButton = (maximized) => {
  maximizeWindowButton.classList.toggle("is-maximized", maximized);
  maximizeWindowButton.title = maximized ? "Restore" : "Maximize";
  maximizeWindowButton.setAttribute(
    "aria-label",
    maximized ? "Restore window" : "Maximize window",
  );
};

window.fileManager.windowIsMaximized().then(updateMaximizeButton);
window.fileManager.onWindowMaximized(updateMaximizeButton);
minimizeWindowButton.addEventListener("click", () =>
  window.fileManager.windowControl("minimize"),
);
maximizeWindowButton.addEventListener("click", () =>
  window.fileManager.windowControl("toggle-maximize"),
);
closeWindowButton.addEventListener("click", () =>
  window.fileManager.windowControl("close"),
);
appTitle.addEventListener("dblclick", () =>
  window.fileManager.windowControl("toggle-maximize"),
);

document
  .querySelector("#settings-button")
  .addEventListener("click", () => openSettings(settingsBackdrop));

document
  .querySelector("#settings-close")
  .addEventListener("click", () => closeSettings(settingsBackdrop));

nameDialogForm.addEventListener("submit", (event) => {
  event.preventDefault();
  finishNameDialog(nameDialogInput.value);
});

document
  .querySelector("#name-dialog-cancel")
  .addEventListener("click", () => finishNameDialog(null));

nameDialogBackdrop.addEventListener("click", (event) => {
  if (event.target === nameDialogBackdrop) finishNameDialog(null);
});

document
  .querySelector("#about-close")
  .addEventListener("click", () => closeAbout(aboutBackdrop));

aboutBackdrop.addEventListener("click", (event) => {
  if (event.target === aboutBackdrop) closeAbout(aboutBackdrop);
});

document
  .querySelector("#properties-close")
  .addEventListener("click", closeProperties);

propertiesBackdrop.addEventListener("click", (event) => {
  if (event.target.closest("#properties-cancel-scan")) {
    if (activeFolderSizeRequest) {
      window.fileManager.cancelFolderSize(activeFolderSizeRequest);
      event.target.disabled = true;
      document.querySelector("#properties-scan-status").textContent =
        "Cancelling folder size calculation…";
    }
    return;
  }
  if (event.target === propertiesBackdrop) closeProperties();
});

document.querySelectorAll(".settings-category").forEach((button) =>
  button.addEventListener("click", () => {
    switchCategory(button.dataset.category);
  }),
);

settingsContent.addEventListener("change", (event) => {
  const fontSizeControl = event.target.closest("[data-font-size]");
  if (fontSizeControl) {
    const setting = preferences.fontSettings[fontSizeControl.dataset.fontSize];
    setting.size = normalizeFontSettings({
      [fontSizeControl.dataset.fontSize]: { ...setting, size: fontSizeControl.value },
    })[fontSizeControl.dataset.fontSize].size;
    fontSizeControl.value = String(setting.size);
    persistPreferences(preferences);
    applyFontSettings();
    return;
  }
  const setField = event.target.closest("[data-set-field]");
  const draft = getDirectorySetDraft();
  if (setField && draft) {
    draft[setField.dataset.setField] = setField.value;
    if (setField.dataset.setField === "type") {
      if (setField.value === "pair") {
        draft.leftPath ||= panels.left.path || "";
        draft.rightPath ||= panels.right.path || "";
      } else draft.path ||= panels[activeSide].path || "";
      renderDirectorySets();
    }
    return;
  }
  const control = event.target.closest("[data-preference]");
  if (!control) return;
  preferences[control.dataset.preference] = control.type === "checkbox"
    ? control.checked
    : control.type === "range"
      ? normalizeThumbnailSize(control.value)
      : control.value;
  persistPreferences(preferences);
  if (control.dataset.preference === "defaultThumbnailSize") {
    for (const side of ["left", "right"]) {
      const panel = panels[side];
      if (panel.thumbnailSizeCustomized) continue;
      panel.iconSize = preferences.defaultThumbnailSize;
      if (panel.view === "icons") {
        applyThumbnailSize(panel);
        const panelElement = getPanelElement(side);
        const slider = panelElement.querySelector('[data-action="icon-size"]');
        if (slider) slider.value = String(panel.iconSize);
        const value = panelElement.querySelector("[data-size-value]");
        if (value) value.textContent = String(panel.iconSize);
      }
    }
  }
  if (control.dataset.preference === "directorySetSort") renderDirectorySets();
  if (
    control.dataset.preference === "showHidden" ||
    control.dataset.preference === "groupFolders"
  ) {
    renderPanel("left", panels, activeSide, detectedDrives, preferences);
    renderPanel("right", panels, activeSide, detectedDrives, preferences);
  }
  if (
    control.dataset.preference === "dateFormat" ||
    control.dataset.preference === "timeFormat"
  ) {
    renderPanel("left", panels, activeSide, detectedDrives, preferences);
    renderPanel("right", panels, activeSide, detectedDrives, preferences);
  }
});

settingsContent.addEventListener("input", (event) => {
  const fontSizeControl = event.target.closest("[data-font-size]");
  if (fontSizeControl) {
    const size = Number(fontSizeControl.value);
    if (Number.isFinite(size) && size >= 6 && size <= 48) {
      preferences.fontSettings[fontSizeControl.dataset.fontSize].size = Math.round(size * 2) / 2;
      applyFontSettings();
      if (fontPickerTarget === fontSizeControl.dataset.fontSize) updateFontPickerPreview();
    }
    return;
  }
  const slider = event.target.closest('[data-preference="defaultThumbnailSize"]');
  if (!slider) return;
  const value = normalizeThumbnailSize(slider.value);
  settingsContent.querySelector("[data-default-thumbnail-size-value]").textContent = String(value);
});

settingsContent.addEventListener("dragstart", (event) => {
  const row = event.target.closest("[data-sortable-set]");
  if (!row || preferences.directorySetSort !== "manual") {
    event.preventDefault();
    return;
  }
  event.dataTransfer.setData("text/plain", row.dataset.sortPosition);
  event.dataTransfer.effectAllowed = "move";
  row.classList.add("is-dragging");
});

settingsContent.addEventListener("dragend", (event) => {
  event.target.closest("[data-sortable-set]")?.classList.remove("is-dragging");
  settingsContent
    .querySelectorAll(".drop-before,.drop-after")
    .forEach((row) => row.classList.remove("drop-before", "drop-after"));
});

settingsContent.addEventListener("dragover", (event) => {
  const row = event.target.closest("[data-sortable-set]");
  if (preferences.directorySetSort !== "manual" || !row) return;
  event.preventDefault();
  settingsContent
    .querySelectorAll(".drop-before,.drop-after")
    .forEach((item) => item.classList.remove("drop-before", "drop-after"));
  const position =
    event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2
      ? "drop-before"
      : "drop-after";
  row.classList.add(position);
});

settingsContent.addEventListener("drop", (event) => {
  const target = event.target.closest("[data-sortable-set]");
  const draggedIndex = event.dataTransfer.getData("text/plain");
  if (
    !target ||
    preferences.directorySetSort !== "manual" ||
    !/^\d+$/.test(draggedIndex)
  )
    return;
  const sourcePosition = Number(draggedIndex);
  event.preventDefault();
  const targetPosition = Number(target.dataset.sortPosition);
  const ordered = orderedDirectorySets();
  const sourceItem = ordered[sourcePosition];
  const targetItem = ordered[targetPosition];
  const isPair = (item) => item?.set.type === "pair";
  if (
    !sourceItem ||
    !targetItem ||
    isPair(sourceItem) !== isPair(targetItem)
  )
    return;
  const { single, pair } = groupDirectorySets(ordered);
  const group = isPair(sourceItem) ? pair : single;
  const sourceGroupIndex = group.findIndex(
    (item) => item.index === sourceItem.index,
  );
  const targetGroupIndex = group.findIndex(
    (item) => item.index === targetItem.index,
  );
  if (sourceGroupIndex === targetGroupIndex) return;
  let insertIndex =
    targetGroupIndex + (target.classList.contains("drop-after") ? 1 : 0);
  const [moved] = group.splice(sourceGroupIndex, 1);
  if (sourceGroupIndex < insertIndex) insertIndex -= 1;
  group.splice(insertIndex, 0, moved);
  preferences.directorySets = [...single, ...pair].map(({ set }) => set);
  persistPreferences(preferences);
  renderDirectorySets();
});

settingsContent.addEventListener("input", (event) => {
  const field = event.target.closest("[data-set-field]");
  const draft = getDirectorySetDraft();
  if (field && draft && field.dataset.setField !== "type") {
    draft[field.dataset.setField] = field.value;
  }
});

settingsContent.addEventListener("click", async (event) => {
  const fontBrowse = event.target.closest("[data-font-browse]");
  if (fontBrowse) {
    openFontPicker(fontBrowse.dataset.fontBrowse);
    return;
  }
  const shortcutCapture = event.target.closest("[data-shortcut-capture]");
  if (shortcutCapture) {
    settingsContent.querySelectorAll("[data-shortcut-capture]").forEach((button) => {
      button.dataset.recording = "false";
      if (button !== shortcutCapture) {
        const actionId = button.dataset.shortcutId;
        const bindingIndex = Number(button.dataset.shortcutIndex);
        button.textContent = formatShortcut(preferences.keyboardShortcuts[actionId][bindingIndex]);
      }
    });
    shortcutCapture.dataset.recording = "true";
    shortcutCapture.textContent = "Press a key…";
    shortcutCapture.focus();
    return;
  }
  if (event.target.closest("[data-shortcut-reset]")) {
    preferences.keyboardShortcuts = defaultKeyboardShortcuts();
    persistPreferences(preferences);
    renderSettingsCategory();
    return;
  }
  if (event.target.closest("[data-cache-browse]")) {
    const input = settingsContent.querySelector("#thumbnail-cache-path");
    try {
      const directory = await window.fileManager.chooseDirectory(
        input.value.trim() || defaultThumbnailCachePath,
      );
      if (directory) {
        preferences.thumbnailCachePath = directory;
        persistPreferences(preferences);
        renderSettingsCategory();
      }
    } catch (error) {
      toast(`Could not choose cache folder: ${error.message}`);
    }
    return;
  }
  if (event.target.closest("[data-cache-default]")) {
    preferences.thumbnailCachePath = "";
    persistPreferences(preferences);
    renderSettingsCategory();
    return;
  }
  if (event.target.closest("[data-clear-thumbnail-cache]")) {
    const button = event.target.closest("[data-clear-thumbnail-cache]");
    const input = settingsContent.querySelector("#thumbnail-cache-path");
    const status = settingsContent.querySelector("#thumbnail-cache-status");
    preferences.thumbnailCachePath = input.value.trim();
    persistPreferences(preferences);
    button.disabled = true;
    status.textContent = "Clearing cached thumbnails…";
    try {
      const count = await window.fileManager.clearThumbnailCache(
        preferences.thumbnailCachePath,
      );
      status.textContent = `Cleared ${count} cached thumbnail${count === 1 ? "" : "s"}.`;
    } catch (error) {
      status.textContent = `Could not clear the cache: ${error.message}`;
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (event.target.closest("[data-new-set]")) {
    setDirectorySetDraft({
      index: null,
      type: "single",
      path: panels[activeSide].path || "",
      openIn: "active",
      name: "",
    });
    renderDirectorySets();
    return;
  }
  const usePanel = event.target.closest("[data-use-panel]");
  const draft = getDirectorySetDraft();
  if (usePanel && draft) {
    const side = usePanel.dataset.usePanel;
    const field = draft.type === "pair" ? `${side}Path` : "path";
    draft[field] = panels[side].path || "";
    renderDirectorySets();
    return;
  }
  const browse = event.target.closest("[data-browse-field]");
  if (browse && draft) {
    try {
      const directory = await window.fileManager.chooseDirectory();
      if (directory) {
        draft[browse.dataset.browseField] = directory;
        renderDirectorySets();
      }
    } catch (error) {
      toast(`Could not open folder picker: ${error.message}`);
    }
    return;
  }
  if (event.target.closest("[data-cancel-set]")) {
    setDirectorySetDraft(null);
    renderDirectorySets();
    return;
  }
  if (event.target.closest("[data-save-set]")) {
    const saveDraft = getDirectorySetDraft();
    const requiredPaths =
      saveDraft.type === "pair" ? [saveDraft.leftPath, saveDraft.rightPath] : [saveDraft.path];
    if (requiredPaths.some((directory) => !directory?.trim())) {
      toast("Enter a directory for each panel");
      return;
    }
    const record =
      saveDraft.type === "pair"
        ? {
            type: "pair",
            leftPath: saveDraft.leftPath.trim(),
            rightPath: saveDraft.rightPath.trim(),
            name: (saveDraft.name || "").trim(),
          }
        : {
            type: "single",
            path: saveDraft.path.trim(),
            openIn: saveDraft.openIn || "active",
            name: (saveDraft.name || "").trim(),
          };
    if (saveDraft.index === null) preferences.directorySets.push(record);
    else preferences.directorySets[saveDraft.index] = record;
    persistPreferences(preferences);
    setDirectorySetDraft(null);
    renderDirectorySets();
    return;
  }
  const remove = event.target.closest("[data-remove-set]");
  if (remove) {
    preferences.directorySets.splice(Number(remove.dataset.removeSet), 1);
    persistPreferences(preferences);
    renderDirectorySets();
    return;
  }
  const edit = event.target.closest("[data-edit-set]");
  if (edit) {
    setDirectorySetDraft({
      ...preferences.directorySets[Number(edit.dataset.editSet)],
      index: Number(edit.dataset.editSet),
    });
    renderDirectorySets();
    return;
  }
  const open = event.target.closest("[data-open-set]");
  if (open) {
    const set = preferences.directorySets[Number(open.dataset.openSet)];
    if (!set) return;
    closeSettings();
    openDirectorySet(set, activeSide);
  }
});

// ============================================================================
// 18. APP INITIALIZATION & SPLITTER RESIZING
// ============================================================================

async function initialize() {
  const home = await window.fileManager.list(undefined).catch(() => null);
  refreshDetectedDrives();
  const start = home?.path || "C:\\";
  const docs = `${start.replace(/[\\/]$/, "")}${start.includes("\\") ? "\\" : "/"}Documents`;
  const savedLeft =
    typeof savedLayout.left?.path === "string" ? savedLayout.left.path : null;
  const savedRight =
    typeof savedLayout.right?.path === "string" ? savedLayout.right.path : null;
  const leftOpened = await navigate("left", savedLeft || start);
  if (!leftOpened && savedLeft) await navigate("left", start);
  const rightStart = savedRight || docs;
  let rightExists = await window.fileManager.list(rightStart).catch(() => null);
  if (!rightExists && savedRight)
    rightExists = await window.fileManager.list(docs).catch(() => null);
  await navigate("right", rightExists?.path || start);
  layoutInitialized = true;
  persistLayout(panels, layoutInitialized);
  updateToolbarState(panels, activeSide);
}

initialize();

window.addEventListener("focus", refreshDetectedDrives);

document.querySelectorAll(".menu-trigger").forEach((trigger) => {
  trigger.addEventListener("click", () => {
    const wasOpen = trigger.getAttribute("aria-expanded") === "true";
    document.querySelectorAll(".menu-trigger").forEach((item) => {
      item.setAttribute("aria-expanded", "false");
      item.nextElementSibling.hidden = true;
    });
    if (!wasOpen) {
      trigger.setAttribute("aria-expanded", "true");
      trigger.nextElementSibling.hidden = false;
    }
  });
});

document.addEventListener("click", (event) => {
  if (event.target.closest(".menu-group")) return;
  document.querySelectorAll(".menu-trigger").forEach((trigger) => {
    trigger.setAttribute("aria-expanded", "false");
    trigger.nextElementSibling.hidden = true;
  });
});

document.querySelectorAll(".menu-group").forEach((group) => {
  group.addEventListener("mouseenter", () => {
    const triggers = [...document.querySelectorAll(".menu-trigger")];
    const menuIsOpen = triggers.some(
      (trigger) => trigger.getAttribute("aria-expanded") === "true",
    );
    if (!menuIsOpen) return;
    const current = group.querySelector(".menu-trigger");
    triggers.forEach((trigger) => {
      const shouldOpen = trigger === current;
      trigger.setAttribute("aria-expanded", String(shouldOpen));
      trigger.nextElementSibling.hidden = !shouldOpen;
    });
  });
});

let panelRatio = Number.isFinite(savedLayout.panelRatio)
  ? savedLayout.panelRatio
  : 0.5;

setPanelRatio(panelRatio);

window.addEventListener("beforeunload", () => {
  saveDirectoryViewState(panels.left.path, panels.left);
  saveDirectoryViewState(panels.right.path, panels.right);
  persistLayout(panels, layoutInitialized);
});
