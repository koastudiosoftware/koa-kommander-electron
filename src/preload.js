const { contextBridge, ipcRenderer, webUtils } = require("electron");


contextBridge.exposeInMainWorld("fileManager", {
  versionInfo: () => ipcRenderer.invoke("app:version-info"),
  installedFonts: () => ipcRenderer.invoke("fonts:installed"),
  roots: () => ipcRenderer.invoke("fs:roots"),
  ejectDrive: (driveRoot) => ipcRenderer.invoke("fs:eject-drive", driveRoot),
  onRestoreDirectoryWatch: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on("fs:restore-directory-watch", listener);
    return () =>
      ipcRenderer.removeListener("fs:restore-directory-watch", listener);
  },
  onDriveEjected: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on("fs:drive-ejected", listener);
    return () => ipcRenderer.removeListener("fs:drive-ejected", listener);
  },
  watchDirectory: (side, directory) =>
    ipcRenderer.invoke("fs:watch-directory", { side, directory }),
  onDirectoryChanged: (callback) => {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on("fs:directory-changed", listener);
    return () => ipcRenderer.removeListener("fs:directory-changed", listener);
  },
  chooseDirectory: (defaultPath) =>
    ipcRenderer.invoke("dialog:choose-directory", defaultPath),
  list: (directory) => ipcRenderer.invoke("fs:list", directory),
  search: (request) => ipcRenderer.invoke("fs:search", request),
  cancelSearch: (searchId) => ipcRenderer.invoke("fs:cancel-search", searchId),
  onSearchProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("fs:search-progress", listener);
    return () => ipcRenderer.removeListener("fs:search-progress", listener);
  },
  thumbnail: (itemPath, cachePath) =>
    ipcRenderer.invoke("fs:thumbnail", { itemPath, cachePath }),
  thumbnailCacheDefaultPath: () =>
    ipcRenderer.invoke("settings:thumbnail-cache-default-path"),
  clearThumbnailCache: (cachePath) =>
    ipcRenderer.invoke("fs:clear-thumbnail-cache", cachePath),
  diskSpace: (directory) => ipcRenderer.invoke("fs:disk-space", directory),
  transfer: (request) => ipcRenderer.invoke("fs:transfer", request),
  startNativeFileDrag: (paths) =>
    ipcRenderer.send("fs:start-native-file-drag", paths),
  pathForDroppedFile: (file) => webUtils.getPathForFile(file),
  windowControl: (action) => ipcRenderer.send("app:window-control", action),
  windowIsMaximized: () => ipcRenderer.invoke("app:window-is-maximized"),
  onWindowMaximized: (callback) => {
    const listener = (_event, maximized) => callback(maximized);
    ipcRenderer.on("app:window-maximized", listener);
    return () => ipcRenderer.removeListener("app:window-maximized", listener);
  },
  createShortcuts: (request) =>
    ipcRenderer.invoke("fs:create-shortcuts", request),
  createShortcutWizard: (directory) =>
    ipcRenderer.invoke("shell:new-shortcut-wizard", directory),
  delete: (request) => ipcRenderer.invoke("fs:delete", request),
  open: (itemPath) => ipcRenderer.invoke("fs:open", itemPath),
  properties: (itemPath) => ipcRenderer.invoke("fs:properties", itemPath),
  folderSize: (request) => ipcRenderer.invoke("fs:folder-size", request),
  cancelFolderSize: (requestId) =>
    ipcRenderer.send("fs:folder-size-cancel", requestId),
  onFolderSizeProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("fs:folder-size-progress", listener);
    return () =>
      ipcRenderer.removeListener("fs:folder-size-progress", listener);
  },
  openInFileManager: (itemPath) =>
    ipcRenderer.invoke("fs:open-in-file-manager", itemPath),
  terminalMenuOptions: () => ipcRenderer.invoke("shell:terminal-menu-options"),
  openTerminal: (request) => ipcRenderer.invoke("shell:open-terminal", request),
  createFolder: (request) => ipcRenderer.invoke("fs:create-folder", request),
  rename: (request) => ipcRenderer.invoke("fs:rename", request),
});

