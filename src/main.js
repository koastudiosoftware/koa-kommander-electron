const { app, BrowserWindow, ipcMain, shell, Menu, dialog, nativeImage } = require('electron');
const fs = require('node:fs/promises');
const realFs = require('original-fs').promises;
const fsSync = require('node:fs');
const { watch } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync, spawn } = require('node:child_process');
const windowsAppId = 'com.koastudio.koakommander.electron';
if (process.platform === 'win32') {
  app.setAppUserModelId(windowsAppId);
  // The app does not benefit from persisting compiled GPU shaders, and stale
  // shader-cache rotation can fail with access denied on Windows.
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
}
app.setPath('userData', path.join(app.getPath('appData'), app.getName()));
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const directoryWatchers = new Map();
const activeSearches = new Map();
const activeFolderSizeScans = new Map();
let windowsDriveMetadataCache = { loadedAt: 0, drives: new Map() };
let windowsDriveMetadataPending = null;
const maxThumbnailPixels = 192;
const thumbnailCachePrefix = 'koa-thumbnail-';

/**
 * Retrieves the current Git commit count.
 * @returns The Git commit count, or null if unavailable.
 */
function getGitCommitCount() {
  try {
    const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return /^\d+$/.test(count) ? Number(count) : null;
  } catch {
    return null;
  }
}

/**
 * Expands environment variables in a value.
 * @param {*} value The value to expand.
 * @returns The expanded value.
 */
function expandEnvironmentVariables(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/%([^%]+)%/g, (placeholder, name) => {
    let variable = process.env[name];
    if (variable === undefined && process.platform === 'win32') {
      const match = Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase());
      if (match) variable = process.env[match];
    }
    return variable === undefined ? placeholder : variable;
  });
}

/**
 * Resolves a path and expands environment variables.
 * @param {*} value The path to resolve.
 * @returns The resolved path.
 */
function resolvePath(value) {
  return path.resolve(expandEnvironmentVariables(value));
}

function pathsEqual(first, second) {
  const normalizedFirst = path.resolve(first);
  const normalizedSecond = path.resolve(second);
  return process.platform === 'win32'
    ? normalizedFirst.toLowerCase() === normalizedSecond.toLowerCase()
    : normalizedFirst === normalizedSecond;
}

async function availableCopyName(source, destination, isDirectory) {
  const originalName = path.basename(source);
  const extension = isDirectory ? '' : path.extname(originalName);
  const stem = originalName.slice(0, originalName.length - extension.length);
  for (let index = 1; ; index += 1) {
    const name = index === 1
      ? `Copy of ${originalName}`
      : `Copy of ${stem} (${index})${extension}`;
    try {
      await fs.lstat(path.join(destination, name));
    } catch (error) {
      if (error.code === 'ENOENT') return name;
      throw error;
    }
  }
}

/**
 * Runs a PowerShell script.
 * @param {*} script The PowerShell script to run.
 * @param {*} env The environment variables to use.
 * @returns The PowerShell script output.
 */
function runPowerShell(script, env = {}, timeout = 10000) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      env: { ...process.env, ...env }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

let installedFontsPromise = null;
async function getInstalledFonts() {
  if (installedFontsPromise) return installedFontsPromise;
  installedFontsPromise = (async () => {
    if (process.platform !== 'win32') return ['Arial'];
    try {
      const script = "Add-Type -AssemblyName System.Drawing; $families = (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name } | Sort-Object -Unique; ConvertTo-Json -InputObject @($families) -Compress";
      const output = await runPowerShell(script, {}, 15000);
      const parsed = JSON.parse(output || '[]');
      const names = (Array.isArray(parsed) ? parsed : [parsed])
        .filter((name) => typeof name === 'string' && name.trim())
        .map((name) => name.trim());
      return [...new Set(names)].sort((a, b) => a.localeCompare(b));
    } catch {
      installedFontsPromise = null;
      throw new Error('Could not read the fonts installed on this system.');
    }
  })();
  return installedFontsPromise;
}

async function requestSafeDeviceEject(driveName) {
  const script = String.raw`$ErrorActionPreference = 'Stop'
$driveLetter = $env:KOA_KOMMANDER_DRIVE.TrimEnd(':')
$partition = Get-Partition -DriveLetter $driveLetter | Select-Object -First 1
if (-not $partition) { throw "Windows could not map $env:KOA_KOMMANDER_DRIVE to a disk." }
$disk = Get-Disk -Number $partition.DiskNumber
$device = Get-CimInstance -ClassName Win32_DiskDrive -Filter ("Index={0}" -f $disk.Number)
if (-not $device -or -not $device.PNPDeviceID) { throw "Windows could not find the device behind $env:KOA_KOMMANDER_DRIVE." }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class KoaSafeDeviceEject {
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Locate_DevNodeW", CharSet = CharSet.Unicode)]
  public static extern int LocateDevNode(out UInt32 devInst, string deviceId, UInt32 flags);
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Get_Parent")]
  public static extern int GetParent(out UInt32 parentDevInst, UInt32 devInst, UInt32 flags);
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Get_Device_IDW", CharSet = CharSet.Unicode)]
  public static extern int GetDeviceId(UInt32 devInst, StringBuilder deviceId, UInt32 bufferLength, UInt32 flags);
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Get_DevNode_Status")]
  public static extern int GetDevNodeStatus(out UInt32 status, out UInt32 problem, UInt32 devInst, UInt32 flags);
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Request_Device_EjectW", CharSet = CharSet.Unicode)]
  public static extern int RequestDeviceEject(UInt32 devInst, out int vetoType, StringBuilder vetoName, UInt32 nameLength, UInt32 flags);
}
'@
[UInt32]$devInst = 0
$locateResult = [KoaSafeDeviceEject]::LocateDevNode([ref]$devInst, [string]$device.PNPDeviceID, [UInt32]0)
if ($locateResult -ne 0) {
  [PSCustomObject]@{ success = $false; error = "Windows could not locate the USB device (Configuration Manager code $locateResult)." } | ConvertTo-Json -Compress
  exit 0
}
$ejectDevInst = $devInst
$ejectDeviceId = [string]$device.PNPDeviceID
$currentDevInst = $devInst
for ($depth = 0; $depth -lt 16; $depth++) {
  [UInt32]$status = 0
  [UInt32]$problem = 0
  $statusResult = [KoaSafeDeviceEject]::GetDevNodeStatus([ref]$status, [ref]$problem, $currentDevInst, [UInt32]0)
  if ($statusResult -eq 0 -and ($status -band [UInt32]0x00004000) -ne 0) {
    $idBuffer = New-Object System.Text.StringBuilder 1024
    $idResult = [KoaSafeDeviceEject]::GetDeviceId($currentDevInst, $idBuffer, [UInt32]1024, [UInt32]0)
    if ($idResult -eq 0) {
      $ejectDevInst = $currentDevInst
      $ejectDeviceId = $idBuffer.ToString()
      break
    }
  }
  [UInt32]$parentDevInst = 0
  $parentResult = [KoaSafeDeviceEject]::GetParent([ref]$parentDevInst, $currentDevInst, [UInt32]0)
  if ($parentResult -ne 0) { break }
  $currentDevInst = $parentDevInst
}
$vetoType = 0
$vetoName = New-Object System.Text.StringBuilder 260
$ejectResult = [KoaSafeDeviceEject]::RequestDeviceEject($ejectDevInst, [ref]$vetoType, $vetoName, [UInt32]260, [UInt32]0)
if ($ejectResult -ne 0 -and $ejectDevInst -eq $devInst -and ($vetoType -eq 8 -or $vetoType -eq 10)) {
  $parentSearch = $devInst
  for ($depth = 0; $depth -lt 16; $depth++) {
    [UInt32]$parentDevInst = 0
    $parentResult = [KoaSafeDeviceEject]::GetParent([ref]$parentDevInst, $parentSearch, [UInt32]0)
    if ($parentResult -ne 0) { break }
    [UInt32]$parentStatus = 0
    [UInt32]$parentProblem = 0
    $parentStatusResult = [KoaSafeDeviceEject]::GetDevNodeStatus([ref]$parentStatus, [ref]$parentProblem, $parentDevInst, [UInt32]0)
    if ($parentStatusResult -eq 0 -and ($parentStatus -band [UInt32]0x00004000) -ne 0) {
      $parentIdBuffer = New-Object System.Text.StringBuilder 1024
      $parentIdResult = [KoaSafeDeviceEject]::GetDeviceId($parentDevInst, $parentIdBuffer, [UInt32]1024, [UInt32]0)
      if ($parentIdResult -eq 0) {
        $parentVetoName = New-Object System.Text.StringBuilder 260
        $parentVetoType = 0
        $parentEjectResult = [KoaSafeDeviceEject]::RequestDeviceEject($parentDevInst, [ref]$parentVetoType, $parentVetoName, [UInt32]260, [UInt32]0)
        $ejectDeviceId = $parentIdBuffer.ToString()
        $vetoType = $parentVetoType
        $vetoName = $parentVetoName
        $ejectResult = $parentEjectResult
        break
      }
    }
    $parentSearch = $parentDevInst
  }
}
if ($ejectResult -eq 0) {
  [PSCustomObject]@{ success = $true; error = $null; targetDeviceId = $ejectDeviceId } | ConvertTo-Json -Compress
  exit 0
}
$vetoReasons = @('Unknown reason', 'Legacy device', 'Pending close', 'Windows application', 'Windows service', 'Open file or handle', 'Device veto', 'Driver veto', 'Unsupported removal request', 'Insufficient power', 'Device cannot be disabled', 'Legacy driver', 'Insufficient privileges', 'Already removed', 'User veto', 'Restart required')
$reason = if ($vetoType -ge 0 -and $vetoType -lt $vetoReasons.Count) { $vetoReasons[$vetoType] } else { "Configuration Manager error $ejectResult" }
$vetoDetail = $vetoName.ToString()
$message = if ($vetoDetail) { "Windows blocked safe removal: $reason ($vetoDetail). Close anything using the drive and try again." } else { "Windows blocked safe removal: $reason." }
[PSCustomObject]@{ success = $false; error = $message; vetoType = $vetoType; vetoName = $vetoDetail; targetDeviceId = $ejectDeviceId; result = $ejectResult } | ConvertTo-Json -Compress`;
  const output = await runPowerShell(script, { KOA_KOMMANDER_DRIVE: driveName }, 20000);
  let result;
  try { result = JSON.parse(output); }
  catch { throw new Error(output || 'Windows returned an invalid safe-removal response.'); }
  if (!result.success) throw new Error(result.error || 'Windows refused to eject the drive.');
}

function removeJsonComments(source) {
  let output = '';
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === '\n') { lineComment = false; output += character; }
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') { blockComment = false; index += 1; }
      else if (character === '\n') output += character;
      continue;
    }
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; output += character; }
    else if (character === '/' && next === '/') { lineComment = true; index += 1; }
    else if (character === '/' && next === '*') { blockComment = true; index += 1; }
    else output += character;
  }
  return output.replace(/,\s*([}\]])/g, '$1');
}

async function getWslDistributions() {
  if (process.platform !== 'win32') return { names: [], error: null };
  return new Promise((resolve) => {
    execFile('wsl.exe', ['--list', '--quiet'], { encoding: null, windowsHide: true, timeout: 8000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = Buffer.isBuffer(stderr)
          ? stderr.toString('utf16le').replace(/\0/g, '').trim() || error.message
          : String(stderr || error.message).trim();
        resolve({ names: [], error: detail });
        return;
      }
      if (!stdout) { resolve({ names: [], error: null }); return; }
      const text = stdout.toString('utf16le').replace(/^\uFEFF/, '').replace(/\0/g, '');
      resolve({ names: [...new Set(text.split(/\r?\n/).map((name) => name.trim()).filter(Boolean))], error: null });
    });
  });
}

async function readWindowsTerminalSettings() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const settingsPaths = [
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Microsoft', 'Windows Terminal', 'settings.json')
  ];
  for (const settingsPath of settingsPaths) {
    try {
      const source = await fs.readFile(settingsPath, 'utf8');
      return { settingsPath, settings: JSON.parse(removeJsonComments(source)) };
    } catch { /* Try the next Windows Terminal settings location. */ }
  }
  return null;
}

function terminalProfiles(terminalConfig) {
  const profiles = terminalConfig?.settings?.profiles;
  if (!profiles) return { list: [], defaults: {} };
  const list = Array.isArray(profiles) ? profiles : (Array.isArray(profiles.list) ? profiles.list : []);
  return { list: list.filter((profile) => profile && typeof profile === 'object'), defaults: profiles.defaults || {} };
}

function findTerminalProfile(profiles, kind, distribution) {
  const expectedName = /powershell/i;
  return profiles.find((profile) => {
    const name = String(profile.name || '');
    const commandline = String(profile.commandline || '');
    const source = String(profile.source || '');
    if (kind === 'powershell') return expectedName.test(name) || /(?:^|[\\/ ])(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/i.test(commandline);
    return name.toLowerCase() === distribution.toLowerCase()
      && (source.toLowerCase().includes('wsl') || /wsl\.exe/i.test(commandline) || !source);
  }) || null;
}

async function terminalProfileIcon(terminalConfig, profile, defaults) {
  const configuredIcon = profile?.icon || defaults?.icon;
  if (typeof configuredIcon !== 'string' || !configuredIcon || configuredIcon.startsWith('ms-appx:') || configuredIcon.startsWith('ms-appdata:')) return null;
  let iconPath = expandEnvironmentVariables(configuredIcon);
  if (iconPath.startsWith('file://')) {
    try { iconPath = require('node:url').fileURLToPath(iconPath); } catch { return null; }
  } else if (!path.isAbsolute(iconPath)) {
    iconPath = path.resolve(path.dirname(terminalConfig.settingsPath), iconPath);
  }
  try {
    await fs.access(iconPath);
    let image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) image = await app.getFileIcon(iconPath, { size: 'small' });
    return image.isEmpty() ? null : image.toDataURL();
  } catch { return null; }
}

async function getTerminalMenuOptions() {
  if (process.platform !== 'win32') return { powershell: { label: 'PowerShell', icon: null }, distributions: [] };
  try {
    const [wsl, terminalConfig] = await Promise.all([getWslDistributions(), readWindowsTerminalSettings()]);
    const { list, defaults } = terminalProfiles(terminalConfig);
    const powershellProfile = findTerminalProfile(list, 'powershell');
    const powershellIcon = terminalConfig ? await terminalProfileIcon(terminalConfig, powershellProfile, defaults) : null;
    const distributionOptions = await Promise.all(wsl.names.map(async (name) => {
      const profile = findTerminalProfile(list, 'wsl', name);
      return { name, icon: terminalConfig ? await terminalProfileIcon(terminalConfig, profile, defaults) : null };
    }));
    return { powershell: { label: 'PowerShell', icon: powershellIcon }, distributions: distributionOptions, error: wsl.error };
  } catch (error) {
    return { powershell: { label: 'PowerShell', icon: null }, distributions: [], error: error.message };
  }
}

function launchDetached(executable, args, cwd) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
    } catch (error) { reject(error); return; }
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
  });
}

ipcMain.handle('shell:terminal-menu-options', () => getTerminalMenuOptions());
ipcMain.handle('shell:open-terminal', async (_event, request = {}) => {
  if (process.platform !== 'win32') return { ok: false, error: 'Terminal shortcuts are available only on Windows.' };
  const kind = request.kind;
  const directory = typeof request.directory === 'string' ? path.resolve(request.directory) : process.cwd();
  if (kind !== 'powershell' && kind !== 'wsl') return { ok: false, error: 'Unknown terminal type.' };
  try {
    const stats = await fs.stat(directory);
    if (!stats.isDirectory()) throw new Error('The current panel path is not a directory.');
    if (kind === 'powershell') {
      const script = "$process = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @('-NoLogo', '-NoProfile', '-NoExit') -WorkingDirectory $env:KOA_KOMMANDER_TERMINAL_DIRECTORY -WindowStyle Normal -PassThru; if (-not $process) { throw 'PowerShell did not start.' }; $process.Id";
      await runPowerShell(script, { KOA_KOMMANDER_TERMINAL_DIRECTORY: directory });
      return { ok: true };
    }

    const distribution = typeof request.distribution === 'string' ? request.distribution.trim() : '';
    const wsl = await getWslDistributions();
    if (!distribution || !wsl.names.some((name) => name.toLowerCase() === distribution.toLowerCase())) {
      throw new Error(wsl.error || 'That WSL distribution is no longer available.');
    }
    return await launchDetached('wsl.exe', ['--distribution', distribution, '--cd', directory], directory);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

/**
 * Creates a key for tracking a folder size scan.
 * @param {*} webContentsId The window's web contents ID.
 * @param {*} requestId The scan request ID.
 * @returns The folder size scan key.
 */
function folderSizeScanKey(webContentsId, requestId) {
  return `${webContentsId}:${requestId}`;
}

/**
 * Scans a folder and calculates its size.
 * @param {*} rootPath The root folder path.
 * @param {*} scan The scan state.
 * @param {*} sendProgress The progress callback.
 * @returns The folder size scan result.
 */
async function scanFolderSize(rootPath, scan, sendProgress) {
  const pendingDirectories = [rootPath];
  let totalBytes = 0;
  let fileCount = 0;
  let folderCount = 0;
  let processedSinceProgress = 0;
  let lastProgressAt = Date.now();
  const progress = () => sendProgress({ totalBytes, fileCount, folderCount });
  progress();

  while (pendingDirectories.length) {
    if (scan.cancelled) return { cancelled: true };
    const directory = pendingDirectories.pop();
    let handle;
    try {
      handle = await realFs.opendir(directory);
      for await (const entry of handle) {
        if (scan.cancelled) return { cancelled: true };
        if (entry.isSymbolicLink()) continue;
        const entryPath = path.join(directory, entry.name);
        let stats;
        try { stats = await realFs.lstat(entryPath); }
        catch (error) { throw new Error(`Cannot inspect "${entryPath}": ${error.message}`); }
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          folderCount += 1;
          pendingDirectories.push(entryPath);
        } else if (stats.isFile()) {
          fileCount += 1;
          totalBytes += stats.size;
        }
        processedSinceProgress += 1;
        if (processedSinceProgress >= 64 || Date.now() - lastProgressAt >= 150) {
          progress();
          processedSinceProgress = 0;
          lastProgressAt = Date.now();
        }
      }
    } catch (error) {
      if (scan.cancelled) return { cancelled: true };
      throw new Error(`Cannot read "${directory}": ${error.message}`);
    }
  }
  progress();
  return { cancelled: false, totalBytes, fileCount, folderCount };
}

/**
 * Retrieves Windows drive metadata.
 * @param {boolean} forceRefresh Whether to force a metadata refresh.
 * @returns The Windows drive metadata.
 */
async function getWindowsDriveMetadata(forceRefresh = false) {
  if (!forceRefresh && Date.now() - windowsDriveMetadataCache.loadedAt < 1500) return windowsDriveMetadataCache.drives;
  if (windowsDriveMetadataPending) return windowsDriveMetadataPending;
  const script = "$items = [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.Name -match '^[A-Za-z]:\\\\$' } | ForEach-Object { $label = ''; $driveType = [int]$_.DriveType; $busType = ''; if ($_.IsReady) { try { $label = $_.VolumeLabel } catch {} }; if ($driveType -ne 2) { try { $partition = Get-Partition -DriveLetter $_.Name.Substring(0, 1) -ErrorAction Stop | Select-Object -First 1; if ($partition) { $disk = Get-Disk -Number $partition.DiskNumber -ErrorAction Stop; $busType = [string]$disk.BusType } } catch {} }; [PSCustomObject]@{ name = $_.Name; label = $label; driveType = $driveType; busType = $busType; canEject = ($driveType -eq 2 -or $busType -eq 'USB') } }; ConvertTo-Json -InputObject @($items) -Compress";
  windowsDriveMetadataPending = (async () => {
    let drives = new Map();
    try {
      const output = await runPowerShell(script);
      const parsed = JSON.parse(output || '[]');
      const items = Array.isArray(parsed) ? parsed : [parsed];
      drives = new Map(items.map((item) => [String(item.name || '').toUpperCase(), item]));
    } catch { /* Drive discovery still works without optional labels or removable-drive metadata. */ }
    windowsDriveMetadataCache = { loadedAt: Date.now(), drives };
    return drives;
  })();
  try { return await windowsDriveMetadataPending; }
  finally { windowsDriveMetadataPending = null; }
}

/**
 * Retrieves the thumbnail cache directory.
 * @param {*} directory The configured thumbnail cache directory.
 * @returns The thumbnail cache directory.
 */
function thumbnailCacheDirectory(directory) {
  return typeof directory === 'string' && directory.trim()
    ? resolvePath(directory)
    : path.join(app.getPath('userData'), 'thumbnail-cache');
}

/**
 * Closes a directory watcher.
 * @param {*} key The directory watcher key.
 * @returns Nothing.
 */
function closeDirectoryWatcher(key) {
  const record = directoryWatchers.get(key);
  if (!record) return;
  clearTimeout(record.timer);
  record.watcher.close();
  directoryWatchers.delete(key);
}

/**
 * Closes all directory watchers for a window.
 * @param {*} webContentsId The window's web contents ID.
 * @returns Nothing.
 */
function closeWindowWatchers(webContentsId) {
  for (const [key, record] of directoryWatchers) {
    if (record.webContentsId === webContentsId) closeDirectoryWatcher(key);
  }
}

/**
 * Retrieves the saved window state.
 * @returns The saved window state.
 */
function readWindowState() {
  try {
    const statePath = path.join(app.getPath('userData'), 'window-state.json');
    const saved = JSON.parse(fsSync.readFileSync(statePath, 'utf8'));
    return {
      width: Number.isInteger(saved.width) && saved.width >= 900 ? saved.width : 1440,
      height: Number.isInteger(saved.height) && saved.height >= 600 ? saved.height : 900,
      maximized: saved.maximized === true
    };
  } catch {
    return { width: 1440, height: 900, maximized: false };
  }
}

/**
 * Saves the current window state.
 * @param {*} win The window to save.
 * @returns Nothing.
 */
function saveWindowState(win) {
  if (win.isDestroyed()) return;
  const { width, height } = win.getNormalBounds();
  const statePath = path.join(app.getPath('userData'), 'window-state.json');
  try {
    fsSync.mkdirSync(path.dirname(statePath), { recursive: true });
    fsSync.writeFileSync(statePath, JSON.stringify({ width, height, maximized: win.isMaximized() }));
  } catch (error) {
    console.error('Could not save window size:', error);
  }
}

/**
 * Retrieves the application version information.
 * @returns The application version information.
 */
ipcMain.handle('app:version-info', () => {
  const packageVersion = app.getVersion();
  const majorMinor = packageVersion.match(/^(\d+)\.(\d+)/);
  const commitCount = getGitCommitCount();
  const version = majorMinor && commitCount !== null
    ? `${majorMinor[1]}.${majorMinor[2]}.${commitCount}`
    : packageVersion;
  return { version, commitCount };
});

/**
 * Creates the main application window.
 * @returns The main application window.
 */
function createWindow() {
  const windowState = readWindowState();
  const windowIcon = nativeImage.createFromPath(
    path.join(__dirname, "assets", "koa-kommander-icon.png"),
  );
  const win = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    frame: false,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#f4f6f8",
    icon: windowIcon,
    title: "Koa Kommander",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform === "win32") {
    win.setIcon(windowIcon);
    win.setAppDetails({
      appId: windowsAppId,
      appIconPath: path.join(__dirname, "assets", "koa-kommander-icon.ico"),
      relaunchCommand: `"${process.execPath}" "${path.resolve(__dirname, "..")}"`,
      relaunchDisplayName: "Koa Kommander",
    });
  }

  let saveTimer;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(win), 250);
  };
  win.on("resize", scheduleSave);
  win.on("maximize", scheduleSave);
  win.on("unmaximize", scheduleSave);
  win.on("maximize", () => win.webContents.send("app:window-maximized", true));
  win.on("unmaximize", () => win.webContents.send("app:window-maximized", false));
  win.on("close", () => {
    clearTimeout(saveTimer);
    saveWindowState(win);
  });
  if (windowState.maximized) win.maximize();

  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, "index.html"));
  win.webContents.once("destroyed", () =>
    closeWindowWatchers(win.webContents.id),
  );

  // Enable F12 and Ctrl+Shift+I to toggle DevTools
  win.webContents.on("before-input-event", (event, input) => {
    if (
      input.type === "keyDown" &&
      (input.key === "F12" ||
        (input.control && input.shift && input.key.toLowerCase() === "i"))
    ) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  return win;
}

ipcMain.on('app:window-control', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (action === 'minimize') win.minimize();
  else if (action === 'toggle-maximize') {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  } else if (action === 'close') win.close();
});

ipcMain.handle('app:window-is-maximized', (event) =>
  BrowserWindow.fromWebContents(event.sender)?.isMaximized() || false,
);

ipcMain.handle('fonts:installed', () => getInstalledFonts());

/**
 * Retrieves file information for a directory entry.
 * @param {*} entry The directory entry.
 * @param {*} parent The parent directory path.
 * @returns File information for the directory entry.
 */
function fileInfo(entry, parent) {
  const fullPath = path.join(parent, entry.name);
  return {
    name: entry.name,
    path: fullPath,
    isDirectory: entry.isDirectory(),
    isFile: entry.isFile()
  };
}

/**
 * Retrieves transfer information for a file or directory.
 * @param {*} fullPath The full path to the file or directory.
 * @returns Transfer information for the file or directory.
 */
async function transferInfo(fullPath) {
  const stats = await fs.stat(fullPath);
  return {
    name: path.basename(fullPath),
    path: fullPath,
    isDirectory: stats.isDirectory(),
    size: stats.size,
    modified: stats.mtime.toISOString()
  };
}

ipcMain.handle('fs:roots', async () => {
  const roots = [];
  if (process.platform === 'win32') {
    const driveMetadata = await getWindowsDriveMetadata();
    for (let code = 67; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        await fs.access(drive);
        const metadata = driveMetadata.get(drive.toUpperCase());
        roots.push({
          name: drive.slice(0, 2),
          path: drive,
          label: metadata?.label || '',
          driveType: metadata?.driveType ?? null,
          canEject: metadata?.canEject === true,
          isDirectory: true
        });
      } catch { /* Skip unavailable drives. */ }
    }
  } else {
    roots.push({ name: '/', path: '/', isDirectory: true });
  }
  return roots;
});

ipcMain.handle('fs:eject-drive', async (_event, driveRoot) => {
  if (process.platform !== 'win32' || typeof driveRoot !== 'string' || !/^[A-Za-z]:\\$/.test(driveRoot)) {
    return { ok: false, error: 'This drive cannot be ejected.' };
  }
  const metadata = await getWindowsDriveMetadata(true);
  if (metadata.get(driveRoot.toUpperCase())?.canEject !== true) {
    return { ok: false, error: 'Windows does not identify this as a removable drive.' };
  }

  const affectedWatchers = [];
  const normalizedRoot = path.resolve(driveRoot);
  for (const [key, record] of directoryWatchers) {
    if (record.directory.toLowerCase().startsWith(normalizedRoot.toLowerCase())) {
      affectedWatchers.push({ key, webContents: record.webContents, side: key.split(':').at(-1), directory: record.directory });
      closeDirectoryWatcher(key);
    }
  }

  try {
    const driveName = driveRoot.slice(0, 2);
    await requestSafeDeviceEject(driveName);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { await fs.access(driveRoot); }
      catch (error) {
        if (!['ENOENT', 'ENODEV', 'ENXIO'].includes(error.code)) throw error;
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('fs:drive-ejected', { driveRoot });
        }
        return { ok: true, affected: affectedWatchers.map(({ side, directory }) => ({ side, directory })) };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('Windows did not eject the drive. Close any files or folders using it and try again.');
  } catch (error) {
    for (const watcher of affectedWatchers) {
      if (watcher.webContents.isDestroyed()) continue;
      watcher.webContents.send('fs:restore-directory-watch', { side: watcher.side, directory: watcher.directory });
    }
    return { ok: false, error: error.message };
  }
});

/**
 * Creates a matcher for the given search query and mode.
 * @param {*} query The search query.
 * @param {*} mode The search mode.
 * @returns A matcher for the query.
 */
function createSearchMatcher(query, mode) {
  if (!query) throw new Error('Enter a name to search for.');
  if (mode === 'regex') {
    try { return new RegExp(query, 'i'); }
    catch (error) { throw new Error(`Invalid regular expression: ${error.message}`); }
  }
  if (mode === 'glob') {
    const expression = query.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${expression}$`, 'i');
  }
  return { test: (name) => name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) };
}

ipcMain.handle('fs:search', async (event, { searchId, root, query, mode }) => {
  const matcher = createSearchMatcher(String(query || '').trim(), mode);
  const job = { cancelled: false };
  activeSearches.set(searchId, job);
  const start = resolvePath(root);
  let rootStats;
  try { rootStats = await fs.stat(start); }
  catch (error) { activeSearches.delete(searchId); throw error; }
  if (!rootStats.isDirectory()) {
    activeSearches.delete(searchId);
    throw new Error('Search location must be a folder.');
  }
  const pending = [start];
  const results = [];
  let pendingMatches = [];
  let scanned = 0;
  try {
    while (pending.length && !job.cancelled) {
      const directory = pending.pop();
      let entries;
      try { entries = await fs.readdir(directory, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if (job.cancelled) break;
        scanned += 1;
        const fullPath = path.join(directory, entry.name);
        if (matcher.test(entry.name)) {
          try {
            const stats = await fs.stat(fullPath);
            const match = { name: entry.name, path: fullPath, isDirectory: stats.isDirectory(), isFile: stats.isFile(), size: stats.size, modified: stats.mtime.toISOString() };
            results.push(match);
            pendingMatches.push(match);
          } catch { /* Skip entries removed during search. */ }
        }
        if (entry.isDirectory()) pending.push(fullPath);
        if (scanned % 100 === 0) {
          if (!event.sender.isDestroyed()) event.sender.send('fs:search-progress', { searchId, scanned, matches: results.length, directory, results: pendingMatches });
          pendingMatches = [];
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }
    if (pendingMatches.length && !event.sender.isDestroyed()) {
      event.sender.send('fs:search-progress', { searchId, scanned, matches: results.length, directory: pending.at(-1) || start, results: pendingMatches });
    }
    return { searchId, root: start, results, scanned, cancelled: job.cancelled };
  } finally {
    activeSearches.delete(searchId);
  }
});

ipcMain.handle('fs:cancel-search', (_event, searchId) => {
  const job = activeSearches.get(searchId);
  if (job) job.cancelled = true;
  return Boolean(job);
});

ipcMain.handle('dialog:choose-directory', async (event, defaultPath) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: 'Choose a directory',
    properties: ['openDirectory'],
    ...(typeof defaultPath === 'string' && defaultPath && fsSync.existsSync(defaultPath) ? { defaultPath } : {})
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle('fs:watch-directory', async (event, { side, directory }) => {
  if (side !== 'left' && side !== 'right') throw new Error('Invalid panel for directory watch.');
  const key = `${event.sender.id}:${side}`;
  closeDirectoryWatcher(key);
  const currentDirectory = resolvePath(directory);
  try {
    const watcher = watch(currentDirectory, { persistent: false }, () => {
      const record = directoryWatchers.get(key);
      if (!record || record.watcher !== watcher) return;
      clearTimeout(record.timer);
      record.timer = setTimeout(() => {
        if (!record.webContents.isDestroyed()) {
          record.webContents.send('fs:directory-changed', { side, directory: currentDirectory });
        }
      }, 150);
    });
    watcher.on('error', () => {
      if (directoryWatchers.get(key)?.watcher === watcher) closeDirectoryWatcher(key);
    });
    directoryWatchers.set(key, { watcher, webContents: event.sender, webContentsId: event.sender.id, directory: currentDirectory, timer: null });
    return { ok: true, watched: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('fs:list', async (_event, directory) => {
  const current = resolvePath(directory || app.getPath('home'));
  const entries = await fs.readdir(current, { withFileTypes: true });
  const results = await Promise.all(entries.map(async (entry) => {
    const item = fileInfo(entry, current);
    try {
      const stats = await fs.stat(item.path);
      item.size = stats.size;
      item.modified = stats.mtime.toISOString();
      item.created = stats.birthtime.toISOString();
    } catch {
      item.size = 0;
      item.modified = null;
      item.created = null;
    }
    return item;
  }));
  results.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { path: current, parent: path.dirname(current), entries: results };
});

ipcMain.handle('settings:thumbnail-cache-default-path', () => thumbnailCacheDirectory());

ipcMain.handle('fs:clear-thumbnail-cache', async (_event, directory) => {
  const cacheDirectory = thumbnailCacheDirectory(directory);
  let entries;
  try { entries = await fs.readdir(cacheDirectory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const cachedFiles = entries.filter((entry) => entry.isFile() && /^koa-thumbnail-[a-f0-9]{64}\.png$/i.test(entry.name));
  const results = await Promise.allSettled(cachedFiles.map((entry) => fs.unlink(path.join(cacheDirectory, entry.name))));
  return results.filter((result) => result.status === 'fulfilled').length;
});

ipcMain.handle('fs:thumbnail', async (_event, { itemPath, cachePath }) => {
  const fullPath = resolvePath(itemPath);
  const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.heic']);
  if (!imageExtensions.has(path.extname(fullPath).toLowerCase())) return null;
  try {
    const stats = await fs.stat(fullPath);
    if (!stats.isFile()) return null;
    const cacheDirectory = thumbnailCacheDirectory(cachePath);
    const cacheKey = crypto.createHash('sha256')
      .update(`${fullPath}\0${stats.size}\0${stats.mtimeMs}\0${maxThumbnailPixels}`)
      .digest('hex');
    const cacheFile = path.join(cacheDirectory, `${thumbnailCachePrefix}${cacheKey}.png`);
    try {
      const cachedPng = await fs.readFile(cacheFile);
      if (!nativeImage.createFromBuffer(cachedPng).isEmpty()) return `data:image/png;base64,${cachedPng.toString('base64')}`;
      await fs.unlink(cacheFile).catch(() => {});
    } catch { /* Generate a fresh thumbnail when the cache is missing or unreadable. */ }
    let image = nativeImage.createFromPath(fullPath);
    if (image.isEmpty()) {
      try {
        image = await nativeImage.createThumbnailFromPath(fullPath, { width: maxThumbnailPixels, height: maxThumbnailPixels });
      } catch {
        return null;
      }
    }
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    if (!width || !height) return null;
    const scale = Math.min(1, maxThumbnailPixels / Math.max(width, height));
    if (scale < 1) {
      image = image.resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: 'best'
      });
    }
    if (image.isEmpty()) return null;
    const png = image.toPNG();
    try {
      await fs.mkdir(cacheDirectory, { recursive: true });
      await fs.writeFile(cacheFile, png);
    } catch { /* Previews still work when the cache location is unavailable. */ }
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch {
    return null;
  }
});

ipcMain.handle('fs:disk-space', async (_event, directory) => {
  const stats = await fs.statfs(resolvePath(directory));
  const total = stats.blocks * stats.bsize;
  const free = (stats.bavail ?? stats.bfree) * stats.bsize;
  return { total, free, used: Math.max(0, total - free) };
});

ipcMain.on('fs:start-native-file-drag', (event, requestedPaths) => {
  if (!Array.isArray(requestedPaths)) return;
  const files = [...new Set(requestedPaths)].filter(
    (filePath) =>
      typeof filePath === 'string' &&
      path.isAbsolute(filePath) &&
      fsSync.existsSync(filePath),
  );
  if (!files.length) return;
  const dragIcon = nativeImage
    .createFromPath(path.join(__dirname, 'assets', 'koa-kommander-icon.png'))
    .resize({ width: 32, height: 32 });
  event.sender.startDrag({
    files,
    icon: dragIcon,
  });
});

ipcMain.handle('fs:transfer', async (_event, { sources, destination, operation, conflictAction, renameTo }) => {
  const targetDirectory = resolvePath(destination);
  const results = [];
  for (const rawSource of sources) {
    const source = resolvePath(rawSource);
    if (source === targetDirectory || targetDirectory.startsWith(`${source}${path.sep}`)) {
      results.push({ source, ok: false, error: 'A folder cannot be copied or moved into itself.' });
      continue;
    }
    try {
      const sourceStats = await fs.stat(source);
      const sameDirectory = pathsEqual(path.dirname(source), targetDirectory);
      if (sameDirectory && operation === 'move') {
        results.push({ source, target: source, ok: true, unchanged: true });
        continue;
      }
      if (!sameDirectory && pathsEqual(source, path.join(targetDirectory, path.basename(source)))) {
        results.push({ source, ok: false, error: 'Source and destination are the same.' });
        continue;
      }
      let targetName = path.basename(source);
      if (conflictAction === 'rename') {
        targetName = String(renameTo || '').trim();
        if (!targetName || targetName === '.' || targetName === '..' || path.basename(targetName) !== targetName) {
          throw new Error('Enter a valid name for the incoming item.');
        }
      } else if (operation === 'copy' && sameDirectory) {
        targetName = await availableCopyName(source, targetDirectory, sourceStats.isDirectory());
      }
      const target = path.join(targetDirectory, targetName);
      if (pathsEqual(source, target)) {
        results.push({ source, ok: false, error: 'Source and destination are the same.' });
        continue;
      }
      let targetStats = null;
      try { targetStats = await fs.stat(target); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }

      if (targetStats && !conflictAction) {
        results.push({
          source, target, ok: false, conflict: true,
          sourceInfo: await transferInfo(source),
          targetInfo: await transferInfo(target)
        });
        continue;
      }
      if (conflictAction === 'cancel') {
        results.push({ source, target, ok: false, cancelled: true });
        continue;
      }

      if (targetStats && conflictAction === 'overwrite') {
        if (sourceStats.isDirectory() || targetStats.isDirectory()) {
          throw new Error('Only files can be overwritten. Choose Merge for two folders or Rename.');
        }
        await fs.copyFile(source, target);
        if (operation === 'move') await fs.rm(source, { force: false });
      } else if (targetStats && conflictAction === 'merge') {
        if (!sourceStats.isDirectory() || !targetStats.isDirectory()) {
          throw new Error('Only two folders can be merged. Choose Rename.');
        }
        await fs.cp(source, target, { recursive: true, force: true });
        if (operation === 'move') await fs.rm(source, { recursive: true, force: false });
      } else if (operation === 'move') {
        try {
          await fs.rename(source, target);
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await fs.cp(source, target, { recursive: true, errorOnExist: true });
          await fs.rm(source, { recursive: true, force: false });
        }
      } else {
        await fs.cp(source, target, { recursive: true, errorOnExist: true });
      }
      results.push({ source, target, ok: true });
    } catch (error) {
      results.push({ source, ok: false, error: error.message });
    }
  }
  return results;
});

ipcMain.handle('fs:create-shortcuts', async (_event, { sources, destination }) => {
  if (process.platform !== 'win32') return sources.map((source) => ({ source, ok: false, error: 'Windows shortcuts are only supported on Windows.' }));
  const targetDirectory = resolvePath(destination);
  const results = [];
  for (const rawSource of sources) {
    const source = resolvePath(rawSource);
    try {
      const sourceInfo = await transferInfo(source);
      const base = `${path.basename(source)} - Shortcut`;
      let name = `${base}.lnk`;
      let suffix = 2;
      while (true) {
        try { await fs.lstat(path.join(targetDirectory, name)); name = `${base} (${suffix++}).lnk`; }
        catch (error) { if (error.code === 'ENOENT') break; throw error; }
      }
      const shortcutPath = path.join(targetDirectory, name);
      const created = shell.writeShortcutLink(shortcutPath, 'create', {
        target: source,
        description: `Shortcut to ${sourceInfo.name}`
      });
      if (!created) throw new Error('Windows could not create the shortcut.');
      results.push({ source, target: shortcutPath, ok: true });
    } catch (error) { results.push({ source, ok: false, error: error.message }); }
  }
  return results;
});

ipcMain.handle('shell:new-shortcut-wizard', async (_event, directory) => {
  if (process.platform !== 'win32') throw new Error('The Windows Shortcut wizard is only available on Windows.');
  const targetDirectory = resolvePath(directory);
  const directoryStats = await realFs.stat(targetDirectory);
  if (!directoryStats.isDirectory()) throw new Error('The current location is not a folder.');

  let shortcutPath;
  for (let suffix = 1; ; suffix += 1) {
    const name = suffix === 1 ? 'New Shortcut.lnk' : `New Shortcut (${suffix}).lnk`;
    const candidate = path.join(targetDirectory, name);
    try {
      const placeholder = await fs.open(candidate, 'wx');
      await placeholder.close();
      shortcutPath = candidate;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  return new Promise((resolve, reject) => {
    execFile('rundll32.exe', ['appwiz.cpl,NewLinkHere', shortcutPath], { windowsHide: false }, async (error) => {
      let created = false;
      try {
        const stats = await realFs.stat(shortcutPath);
        created = stats.size > 0;
        if (!created) await fs.rm(shortcutPath, { force: true });
      } catch { /* The wizard may remove its placeholder when cancelled. */ }
      if (error) reject(new Error(`Could not open the Windows Shortcut wizard: ${error.message}`));
      else resolve({ created, path: created ? shortcutPath : null });
    });
  });
});

ipcMain.handle('fs:delete', async (event, { entries, confirm }) => {
  const count = entries.length;
  const confirmation = confirm ? await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
    type: 'warning',
    title: 'Confirm deletion',
    message: count === 1 ? 'Delete this item?' : `Delete these ${count} items?`,
    detail: 'By default, items are moved to the Recycle Bin.',
    checkboxLabel: 'Permanently delete?',
    checkboxChecked: false,
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }) : { response: 0, checkboxChecked: false };
  if (confirmation.response !== 0) return { cancelled: true, permanent: false, results: [] };

  const permanent = confirmation.checkboxChecked;
  const results = [];
  for (const item of entries) {
    try {
      if (permanent) await fs.rm(resolvePath(item), { recursive: true, force: false });
      else await shell.trashItem(resolvePath(item));
      results.push({ path: item, ok: true });
    } catch (error) {
      results.push({ path: item, ok: false, error: error.message });
    }
  }
  return { cancelled: false, permanent, results };
});

ipcMain.handle('fs:open', async (_event, itemPath) => {
  const resolved = resolvePath(itemPath);
  const stats = await fs.stat(resolved);
  if (stats.isDirectory()) return { navigateTo: resolved };
  const error = await shell.openPath(resolved);
  return { error };
});

ipcMain.handle('fs:properties', async (_event, itemPath) => {
  const resolved = resolvePath(itemPath);
  const stats = await realFs.stat(resolved);
  const isDirectory = stats.isDirectory();
  const extension = isDirectory ? '' : path.extname(resolved);
  return {
    name: path.basename(resolved),
    path: resolved,
    location: path.dirname(resolved),
    isDirectory,
    type: isDirectory ? 'File folder' : `${extension ? `${extension.slice(1).toUpperCase()} ` : ''}File`,
    size: stats.size,
    created: stats.birthtime.toISOString(),
    modified: stats.mtime.toISOString(),
    accessed: stats.atime.toISOString()
  };
});

ipcMain.handle('fs:folder-size', async (event, { requestId, itemPath }) => {
  if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throw new Error('Invalid folder size request.');
  const resolved = resolvePath(itemPath);
  const key = folderSizeScanKey(event.sender.id, requestId);
  if (activeFolderSizeScans.has(key)) throw new Error('A size calculation is already running for this request.');
  const scan = { cancelled: false };
  const onDestroyed = () => { scan.cancelled = true; };
  activeFolderSizeScans.set(key, scan);
  event.sender.once('destroyed', onDestroyed);
  try {
    const rootStats = await realFs.lstat(resolved);
    if (rootStats.isSymbolicLink()) throw new Error('Folder size is not calculated for links.');
    if (!rootStats.isDirectory()) throw new Error('The selected item is not a folder.');
    return await scanFolderSize(resolved, scan, (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('fs:folder-size-progress', { requestId, ...progress });
    });
  } finally {
    event.sender.removeListener('destroyed', onDestroyed);
    activeFolderSizeScans.delete(key);
  }
});

ipcMain.on('fs:folder-size-cancel', (event, requestId) => {
  if (typeof requestId !== 'string') return;
  const scan = activeFolderSizeScans.get(folderSizeScanKey(event.sender.id, requestId));
  if (scan) scan.cancelled = true;
});

ipcMain.handle('fs:open-in-file-manager', async (_event, itemPath) => {
  const resolved = resolvePath(itemPath);
  const error = await shell.openPath(resolved);
  return { error };
});

ipcMain.handle('fs:create-folder', async (_event, { parent, name }) => {
  const safeName = path.basename(name.trim());
  if (!safeName || safeName !== name.trim()) throw new Error('Enter a valid folder name.');
  const destination = path.join(resolvePath(parent), safeName);
  await fs.mkdir(destination);
  return destination;
});

ipcMain.handle('fs:rename', async (_event, { source: rawSource, name: rawName }) => {
  const source = resolvePath(rawSource);
  const name = String(rawName).trim();
  const safeName = path.basename(name);
  if (!name || name === '.' || name === '..' || safeName !== name) {
    throw new Error('Enter a valid file name.');
  }
  const destination = path.join(path.dirname(source), safeName);
  if (destination === source) return destination;
  try {
    await fs.lstat(destination);
    throw new Error(`“${safeName}” already exists in this folder.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await fs.rename(source, destination);
  return destination;
});

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
