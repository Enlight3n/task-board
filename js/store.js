/* 灵光库 v2 · js/store.js
 * 唯一状态中心：多工作空间 (.md) 管理、5s 防抖自动同步、双层 Revert 回退（未同步基线放弃 + 历史版本快照回滚）、25 步 Ctrl+Z 撤销栈
 */
(function (root) {
  'use strict';

  var MD = root.IdeaPool.Markdown;
  var Sync = root.IdeaPool.Sync;

  var MAX_UNDO = 25;
  var MAX_LOCAL_HISTORY = 15;
  var AUTO_SYNC_DELAY_MS = 5000;

  function safeGetStorage(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v !== null ? v : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function safeSetStorage(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (_) {}
  }

  function todayIsoDate() {
    var d = new Date();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  var SEED_WORKSPACES = [
    { id: 'ws_main', name: '示例工作区', path: 'TASKS.md' }
  ];

  var SEED_MARKDOWN_BY_PATH = {
    'TASKS.md': [
      '# Now',
      '- [ ] #日常 整理本周待办与会议纪要',
      '  - [x] 核对周报进度',
      '  - [ ] 汇总下周排期确认项',
      '',
      '# Next',
      '- [ ] #流程 优化文档归档目录结构',
      '- [ ] #工具 备份常用配置文件',
      '',
      '# Later',
      '- #调研 评估下季度自动化脚本方案',
      '',
      '# 【第四区：已完成（归档备查与防重复）】',
      '- [x] 2026-12-19 #日常 初始化工作区',
      ''
    ].join('\n')
  };

  var listeners = [];
  var autoSyncTimer = null;
  var countdownTimer = null;

  var state = {
    theme: safeGetStorage('idea_theme', 'light') === 'dark' ? 'dark' : 'light',
    workspaces: [],
    activeWorkspaceId: '',
    board: { tagOrder: [], todo: [], pool: [], ice: [], done: [] },

    // 筛选与主从布局状态
    searchQuery: '',
    filterPolishOnly: false,
    selectedTags: [],
    rightTab: 'pool', // 'pool' | 'ice'
    selectedGroup: null,
    mobileActiveSection: 'pool',
    mobileDrillIn: false,

    // 同步与 Revert 基线状态
    ghConfig: {
      owner: safeGetStorage('gh_owner', ''),
      repo: safeGetStorage('gh_repo', ''),
      branch: safeGetStorage('gh_branch', 'main'),
      token: safeGetStorage('gh_token', ''),
      autoSync: safeGetStorage('gh_autosync', '1') !== '0'
    },
    syncState: 'local', // 'local' | 'synced' | 'dirty' | 'syncing' | 'error'
    syncMessage: '本地已存',
    autoSyncCountdownSec: 0,
    isDirty: false,
    fileSha: '',
    syncedBaselineMd: '',
    folderShas: {},
    folderBaselines: {},
    lastChangeSummary: '',

    // 本地版本快照环 + 远端 Git Commit 历史
    localHistory: [],
    remoteHistory: [],
    isLoadingHistory: false,

    // 25 步 Ctrl+Z 内存撤销栈
    undoStack: [],
    activeUndoToast: null
  };

  function hasGitHubCredentials() {
    return Boolean(
      state.ghConfig.owner.trim() &&
      state.ghConfig.repo.trim() &&
      state.ghConfig.token.trim()
    );
  }

  function getActiveWorkspace() {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === state.activeWorkspaceId) return state.workspaces[i];
    }
    return state.workspaces[0];
  }

  function emitChange() {
    for (var i = 0; i < listeners.length; i++) {
      listeners[i](state);
    }
  }

  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      listeners = listeners.filter(function (f) { return f !== fn; });
    };
  }

  function applyTheme(nextTheme) {
    state.theme = nextTheme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    safeSetStorage('idea_theme', state.theme);
    emitChange();
  }

  function toggleTheme() {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  }

  /* ==================== 工作空间持久化 ==================== */

  function storageKeyPrefix(path) {
    return 'ideapool_v2_' + path;
  }

  function loadWorkspacesList() {
    var raw = safeGetStorage('ideapool_v2_workspaces', '');
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (_) {}
    }

    var hasExistingUserState = Boolean(
      safeGetStorage('gh_repo', '').trim() ||
      safeGetStorage('gh_token', '').trim() ||
      safeGetStorage('ideas_draft_v2', '').trim() ||
      safeGetStorage('ideas_draft', '').trim()
    );

    if (hasExistingUserState) {
      var realPath = safeGetStorage('gh_path', '').trim() || 'IDEAS.md';
      var displayName = realPath.toUpperCase() === 'IDEAS.MD' ? '工作台' : realPath.replace(/\.md$/i, '');
      var singleList = [{ id: 'ws_main', name: displayName, path: realPath }];
      safeSetStorage('ideapool_v2_workspaces', JSON.stringify(singleList));
      return singleList;
    }

    var list = deepClone(SEED_WORKSPACES);
    safeSetStorage('ideapool_v2_workspaces', JSON.stringify(list));
    return list;
  }

  function saveWorkspacesList() {
    safeSetStorage('ideapool_v2_workspaces', JSON.stringify(state.workspaces));
  }

  function loadLocalHistory(path) {
    var raw = safeGetStorage(storageKeyPrefix(path) + '_history', '');
    if (raw) {
      try {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr;
      } catch (_) {}
    }
    return [];
  }

  function saveLocalHistory(path, list) {
    safeSetStorage(storageKeyPrefix(path) + '_history', JSON.stringify(list.slice(0, MAX_LOCAL_HISTORY)));
  }

  function recordLocalCheckpoint(path, mdText, summaryLabel) {
    var hist = loadLocalHistory(path);
    if (hist.length > 0 && hist[0].md === mdText) return hist;
    var snap = {
      id: 'loc_' + Date.now().toString(36),
      shortSha: '本地快照',
      message: summaryLabel || '更新看板基线',
      dateIso: new Date().toISOString(),
      source: 'local',
      md: mdText
    };
    hist.unshift(snap);
    if (hist.length > MAX_LOCAL_HISTORY) hist = hist.slice(0, MAX_LOCAL_HISTORY);
    saveLocalHistory(path, hist);
    return hist;
  }

  function loadWorkspaceBoard(ws) {
    clearAutoSyncTimers();
    var pfx = storageKeyPrefix(ws.path);
    var savedMd = safeGetStorage(pfx + '_md', '');

    // 兼容旧版 ideas_draft_v2 (仅当路径为默认 IDEAS.md 且尚未迁移时)
    if (!savedMd && ws.path === 'IDEAS.md') {
      var legacyJson = safeGetStorage('ideas_draft_v2', '');
      if (legacyJson) {
        try {
          var legacyObj = JSON.parse(legacyJson);
          if (legacyObj && (legacyObj.todo || legacyObj.pool)) {
            savedMd = MD.toMarkdown(legacyObj);
          }
        } catch (_) {}
      }
    }

    if (!savedMd) {
      savedMd = SEED_MARKDOWN_BY_PATH[ws.path] || MD.toMarkdown({ tagOrder: [], todo: [], pool: [], ice: [], done: [] });
      safeSetStorage(pfx + '_md', savedMd);
    }

    var baselineMd = safeGetStorage(pfx + '_baseline', '') || savedMd;
    safeSetStorage(pfx + '_baseline', baselineMd);

    state.board = MD.parseMarkdown(savedMd);
    var savedTagOrder = safeGetStorage(pfx + '_tagorder', '');
    if (savedTagOrder) {
      try {
        var parsedOrder = JSON.parse(savedTagOrder);
        if (Array.isArray(parsedOrder)) state.board.tagOrder = parsedOrder;
      } catch (_) {}
    }
    safeSetStorage('gh_path', ws.path);
    state.fileSha = safeGetStorage(pfx + '_sha', '');
    state.folderShas = {};
    state.folderBaselines = {};
    state.syncedBaselineMd = baselineMd;
    state.isDirty = savedMd !== baselineMd;
    state.localHistory = loadLocalHistory(ws.path);
    if (state.localHistory.length === 0) {
      state.localHistory = recordLocalCheckpoint(ws.path, baselineMd, '初始基线快照');
    }
    state.remoteHistory = [];
    state.searchQuery = '';
    state.selectedTags = [];
    state.filterPolishOnly = false;
    state.selectedGroup = null;
    state.mobileDrillIn = false;

    updateSyncIndicatorIdle();
  }

  function persistCurrentBoard(changeSummary, recordMilestone) {
    var ws = getActiveWorkspace();
    var pfx = storageKeyPrefix(ws.path);
    var currentMd = MD.toMarkdown(state.board);
    safeSetStorage(pfx + '_md', currentMd);
    if (state.board.tagOrder && state.board.tagOrder.length > 0) {
      safeSetStorage(pfx + '_tagorder', JSON.stringify(state.board.tagOrder));
    }

    state.lastChangeSummary = changeSummary || '更新条目';

    if (hasGitHubCredentials()) {
      state.isDirty = currentMd !== state.syncedBaselineMd;
      if (state.isDirty) {
        state.syncState = 'dirty';
        if (state.ghConfig.autoSync) {
          scheduleAutoSync();
        } else {
          state.syncMessage = '未同步';
        }
      } else {
        clearAutoSyncTimers();
        state.syncState = 'synced';
        state.syncMessage = '已同步';
      }
    } else {
      // 纯本地模式：仍保留与上一次稳定基线对比，并在防抖到期后生成本地历史版本节点，方便随时测试/使用 Revert！
      state.isDirty = currentMd !== state.syncedBaselineMd;
      if (recordMilestone) {
        state.syncedBaselineMd = currentMd;
        safeSetStorage(pfx + '_baseline', currentMd);
        state.localHistory = recordLocalCheckpoint(ws.path, currentMd, state.lastChangeSummary);
        state.isDirty = false;
        state.syncState = 'local';
        state.syncMessage = '本地已存';
      } else if (state.isDirty) {
        state.syncState = 'dirty';
        scheduleAutoSync();
      }
    }

    emitChange();
  }

  function updateSyncIndicatorIdle() {
    if (state.isDirty) {
      state.syncState = 'dirty';
      state.syncMessage = hasGitHubCredentials() ? '待同步' : '待存基线';
    } else if (hasGitHubCredentials()) {
      state.syncState = 'synced';
      state.syncMessage = '已同步';
    } else {
      state.syncState = 'local';
      state.syncMessage = '本地已存';
    }
  }

  /* ==================== 5s 防抖自动同步 & 双层 Revert ==================== */

  function clearAutoSyncTimers() {
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    state.autoSyncCountdownSec = 0;
  }

  function scheduleAutoSync() {
    clearAutoSyncTimers();
    state.autoSyncCountdownSec = Math.ceil(AUTO_SYNC_DELAY_MS / 1000);
    state.syncMessage = (hasGitHubCredentials() ? '自动同步 ' : '自动存版 ') + state.autoSyncCountdownSec + 's';

    countdownTimer = setInterval(function () {
      if (state.autoSyncCountdownSec > 1) {
        state.autoSyncCountdownSec--;
        state.syncMessage = (hasGitHubCredentials() ? '自动同步 ' : '自动存版 ') + state.autoSyncCountdownSec + 's';
        emitChange();
      }
    }, 1000);

    autoSyncTimer = setTimeout(function () {
      clearAutoSyncTimers();
      syncNow(true);
    }, AUTO_SYNC_DELAY_MS);
  }

  /* 按大组（主标签）拆分看板为独立 .md 文件映射：{ '<group>.md': mdText } */
  function splitBoardByPrimaryGroup(board) {
    var groupsMap = {};
    var order = [];

    function ensureGroup(gName) {
      if (!groupsMap[gName]) {
        groupsMap[gName] = { tagOrder: [], todo: [], pool: [], ice: [], done: [] };
        order.push(gName);
      }
      return groupsMap[gName];
    }

    MD.SECTIONS.forEach(function (sec) {
      (board[sec] || []).forEach(function (it) {
        var g = getPrimaryGroup(it);
        var label = g === UNGROUPED_KEY ? '未分组' : g;
        var bucket = ensureGroup(label);
        bucket[sec].push(it);
        (it.tags || []).forEach(function (t) {
          if (bucket.tagOrder.indexOf(t) === -1) bucket.tagOrder.push(t);
        });
      });
    });

    var out = {};
    order.forEach(function (gName) {
      var safeFile = gName.replace(/[\\/:*?"<>|]/g, '_') + '.md';
      out[safeFile] = MD.toMarkdown(groupsMap[gName]);
    });
    return out;
  }

  async function syncFolderWorkspace(ws, pfx) {
    var folderClean = Sync.normalizeFolderPath(ws.path);
    var nextFiles = splitBoardByPrimaryGroup(state.board);

    if (!state.isDirty) {
      var pulled = await Sync.pullFolderBoard(state.ghConfig, folderClean);
      if (!pulled.exists) {
        var initNames = Object.keys(nextFiles);
        for (var i = 0; i < initNames.length; i++) {
          var fn = initNames[i];
          var rel = folderClean + '/' + fn;
          var parsedSlice = MD.parseMarkdown(nextFiles[fn]);
          var initRes = await Sync.pushFileWithAutoMerge(state.ghConfig, rel, parsedSlice, '', 'init: ' + rel);
          state.folderShas[fn] = initRes.sha;
          state.folderBaselines[fn] = initRes.finalMd;
        }
      } else {
        state.board = pulled.board;
        state.folderShas = {};
        state.folderBaselines = {};
        Object.keys(pulled.files).forEach(function (fn) {
          state.folderShas[fn] = pulled.files[fn].sha;
          state.folderBaselines[fn] = pulled.files[fn].content;
        });
        var fullMd = MD.toMarkdown(state.board);
        state.syncedBaselineMd = fullMd;
        safeSetStorage(pfx + '_md', fullMd);
      }
    } else {
      var changedFiles = Object.keys(nextFiles).filter(function (fn) {
        return state.folderBaselines[fn] !== nextFiles[fn];
      });
      for (var j = 0; j < changedFiles.length; j++) {
        var cfn = changedFiles[j];
        var cRel = folderClean + '/' + cfn;
        var cSlice = MD.parseMarkdown(nextFiles[cfn]);
        var cMsg = 'sync(' + ws.name + '/' + cfn + '): ' + (state.lastChangeSummary || '更新');
        var cRes = await Sync.pushFileWithAutoMerge(state.ghConfig, cRel, cSlice, state.folderShas[cfn] || '', cMsg);
        state.folderShas[cfn] = cRes.sha;
        state.folderBaselines[cfn] = cRes.finalMd;
      }
      var mergedMd = MD.toMarkdown(state.board);
      state.syncedBaselineMd = mergedMd;
      safeSetStorage(pfx + '_md', mergedMd);
    }

    safeSetStorage(pfx + '_baseline', state.syncedBaselineMd);
    state.localHistory = recordLocalCheckpoint(ws.path, state.syncedBaselineMd, state.lastChangeSummary || '文件夹分片同步');
    state.isDirty = false;
    state.syncState = 'synced';
    state.syncMessage = '已同步';
    emitChange();
    return { ok: true, mode: 'github-folder' };
  }

  async function syncRemoteWorkspacesManifest() {
    if (!hasGitHubCredentials()) return false;
    try {
      var wsFile = await Sync.pullFile(state.ghConfig, 'workspaces.json');
      if (!wsFile.exists || !wsFile.content) return false;
      var remoteList = JSON.parse(wsFile.content);
      if (!Array.isArray(remoteList) || remoteList.length === 0) return false;
      var valid = remoteList.filter(function (w) { return w && w.id && w.name && w.path; });
      if (!valid.length) return false;

      var prevActive = state.activeWorkspaceId;
      var prevWs = getActiveWorkspace();
      var prevPath = prevWs ? prevWs.path : '';
      var prevJson = JSON.stringify(state.workspaces);
      var nextJson = JSON.stringify(valid);
      if (prevJson === nextJson) return false;

      state.workspaces = valid;
      saveWorkspacesList();
      var matched = valid.find(function (w) { return w.id === prevActive; });
      if (!matched || matched.path !== prevPath) {
        var nextWs = matched || valid[0];
        state.activeWorkspaceId = nextWs.id;
        safeSetStorage('ideapool_v2_active_ws', state.activeWorkspaceId);
        loadWorkspaceBoard(nextWs);
        return true;
      }
      emitChange();
      return false;
    } catch (_) {
      return false;
    }
  }

  async function syncNow(isAuto, opts) {
    clearAutoSyncTimers();
    var skipManifestPull = Boolean(opts && opts.skipManifestPull);
    var ws = getActiveWorkspace();
    var pfx = storageKeyPrefix(ws.path);
    var currentMd = MD.toMarkdown(state.board);

    if (!hasGitHubCredentials()) {
      // 本地模式固化为一个可回退的基线版本
      state.syncedBaselineMd = currentMd;
      safeSetStorage(pfx + '_baseline', currentMd);
      state.localHistory = recordLocalCheckpoint(ws.path, currentMd, state.lastChangeSummary || '本地保存基线');
      state.isDirty = false;
      state.syncState = 'local';
      state.syncMessage = '本地已存';
      emitChange();
      return { ok: true, mode: 'local' };
    }

    state.syncState = 'syncing';
    state.syncMessage = '同步中...';
    emitChange();

    try {
      if (!state.isDirty && !skipManifestPull) {
        var switched = await syncRemoteWorkspacesManifest();
        if (switched) {
          ws = getActiveWorkspace();
          pfx = storageKeyPrefix(ws.path);
        }
      }

      if (Sync.isFolderPath && Sync.isFolderPath(ws.path)) {
        return await syncFolderWorkspace(ws, pfx);
      }
      if (!state.isDirty) {
        var pulled = await Sync.pullFile(state.ghConfig, ws.path);
        if (!pulled.exists) {
          var initRes = await Sync.pushFileWithAutoMerge(
            state.ghConfig,
            ws.path,
            state.board,
            '',
            'init: 初始化 ' + ws.path
          );
          state.fileSha = initRes.sha;
          state.syncedBaselineMd = initRes.finalMd;
        } else {
          state.fileSha = pulled.sha;
          state.syncedBaselineMd = pulled.content;
          state.board = MD.parseMarkdown(pulled.content);
          safeSetStorage(pfx + '_md', pulled.content);
        }
      } else {
        var commitMsg = 'sync(' + ws.name + '): ' + (state.lastChangeSummary || '更新条目');
        var pushRes = await Sync.pushFileWithAutoMerge(
          state.ghConfig,
          ws.path,
          state.board,
          state.fileSha,
          commitMsg
        );
        state.fileSha = pushRes.sha;
        state.syncedBaselineMd = pushRes.finalMd;
        if (pushRes.mergedBoard) {
          state.board = pushRes.mergedBoard;
        }
        safeSetStorage(pfx + '_md', pushRes.finalMd);
      }

      safeSetStorage(pfx + '_sha', state.fileSha);
      safeSetStorage(pfx + '_baseline', state.syncedBaselineMd);
      state.localHistory = recordLocalCheckpoint(ws.path, state.syncedBaselineMd, state.lastChangeSummary || 'GitHub 同步快照');
      state.isDirty = false;
      state.syncState = 'synced';
      state.syncMessage = '已同步';
      emitChange();
      return { ok: true, mode: 'github' };
    } catch (err) {
      state.syncState = 'error';
      state.syncMessage = isAuto ? '同步失败 · 点此重试' : (err && err.message ? err.message : '同步失败');
      emitChange();
      return { ok: false, error: state.syncMessage };
    }
  }

  /* 第一层 Revert：一键放弃当前未同步修改，立即回退到上次同步基线（同时压入 Ctrl+Z 撤销栈防误触） */
  function revertUnsyncedChanges() {
    if (!state.isDirty || !state.syncedBaselineMd) return false;
    clearAutoSyncTimers();
    pushUndo('已放弃未同步修改', deepClone(state.board));

    var ws = getActiveWorkspace();
    var pfx = storageKeyPrefix(ws.path);
    state.board = MD.parseMarkdown(state.syncedBaselineMd);
    safeSetStorage(pfx + '_md', state.syncedBaselineMd);
    state.isDirty = false;
    updateSyncIndicatorIdle();
    emitChange();
    return true;
  }

  /* 第二层 Revert：拉取远端 Git Commit 历史 + 本地快照并支持预览与一键回滚 */
  async function loadVersionHistory() {
    var ws = getActiveWorkspace();
    state.localHistory = loadLocalHistory(ws.path);
    if (!hasGitHubCredentials()) {
      state.remoteHistory = [];
      emitChange();
      return;
    }

    state.isLoadingHistory = true;
    emitChange();
    try {
      state.remoteHistory = await Sync.fetchCommitHistory(state.ghConfig, ws.path, 15);
    } catch (_) {
      state.remoteHistory = [];
    }
    state.isLoadingHistory = false;
    emitChange();
  }

  async function fetchHistoryEntryMarkdown(entry) {
    if (entry.md) return entry.md;
    var ws = getActiveWorkspace();
    return await Sync.fetchSnapshotAtCommit(state.ghConfig, ws.path, entry.sha);
  }

  async function revertToSnapshotMarkdown(mdText, versionLabel) {
    if (!mdText) return;
    clearAutoSyncTimers();
    pushUndo('已回退至版本「' + versionLabel + '」', deepClone(state.board));

    state.board = MD.parseMarkdown(mdText);
    persistCurrentBoard('revert: 回退至 ' + versionLabel, false);
    if (hasGitHubCredentials() && state.ghConfig.autoSync) {
      await syncNow(false);
    } else if (!hasGitHubCredentials()) {
      await syncNow(true);
    }
  }

  /* ==================== 25 步 Ctrl+Z 撤销栈 ==================== */

  var undoToastTimer = null;

  function pushUndo(message, boardSnapshot) {
    state.undoStack.push({
      message: message,
      board: boardSnapshot
    });
    if (state.undoStack.length > MAX_UNDO) {
      state.undoStack.shift();
    }
    state.activeUndoToast = message;
    if (undoToastTimer) clearTimeout(undoToastTimer);
    undoToastTimer = setTimeout(function () {
      state.activeUndoToast = null;
      emitChange();
    }, 4500);
  }

  function performUndo() {
    if (state.undoStack.length === 0) return false;
    var last = state.undoStack.pop();
    state.board = last.board;
    state.activeUndoToast = null;
    if (undoToastTimer) clearTimeout(undoToastTimer);
    persistCurrentBoard('撤销操作', false);
    return true;
  }

  function dismissUndoToast() {
    state.activeUndoToast = null;
    if (undoToastTimer) clearTimeout(undoToastTimer);
    emitChange();
  }

  /* ==================== 业务增删改拖与标签管理 ==================== */

  function collectAllTags() {
    var counts = {};
    var seen = [];
    (state.board.tagOrder || []).forEach(function (t) {
      if (t && seen.indexOf(t) === -1) {
        seen.push(t);
        counts[t] = 0;
      }
    });

    ['todo', 'pool', 'ice'].forEach(function (sec) {
      (state.board[sec] || []).forEach(function (it) {
        (it.tags || []).forEach(function (t) {
          if (seen.indexOf(t) === -1) seen.push(t);
          counts[t] = (counts[t] || 0) + 1;
        });
      });
    });

    return seen
      .filter(function (t) { return (counts[t] || 0) > 0 || (state.board.tagOrder || []).indexOf(t) !== -1; })
      .map(function (t) { return { name: t, count: counts[t] || 0 }; });
  }

  function findItemById(id) {
    for (var i = 0; i < MD.SECTIONS.length; i++) {
      var sec = MD.SECTIONS[i];
      var arr = state.board[sec] || [];
      for (var j = 0; j < arr.length; j++) {
        if (arr[j].id === id) {
          return { section: sec, index: j, item: arr[j] };
        }
      }
    }
    return null;
  }

  function createIdea(payload) {
    var sec = payload.section || 'pool';
    var item = MD.normalizeItem({
      text: payload.text || '',
      detail: payload.detail || '',
      polish: Boolean(payload.polish),
      dirty: payload.dirty !== undefined ? Boolean(payload.dirty) : (sec !== 'done'),
      tags: payload.tags || []
    }, sec);

    item.tags.forEach(function (t) {
      if (state.board.tagOrder.indexOf(t) === -1) state.board.tagOrder.push(t);
    });

    state.board[sec].unshift(item);
    persistCurrentBoard('新增「' + item.text.slice(0, 14) + '」', false);
    return item;
  }

  function updateIdea(id, patch) {
    var found = findItemById(id);
    if (!found) return null;

    var targetSec = patch.section || found.section;
    var nextTags = patch.tags !== undefined ? patch.tags : found.item.tags;
    var prevGroup = getPrimaryGroup(found.item);
    var nextGroup = (nextTags && nextTags.length > 0) ? nextTags[0] : UNGROUPED_KEY;
    var groupChanged = prevGroup !== nextGroup;
    var sectionChanged = targetSec !== found.section;
    var nextDirty = targetSec === 'done'
      ? false
      : (patch.dirty !== undefined
          ? Boolean(patch.dirty)
          : ((groupChanged || sectionChanged) ? true : Boolean(found.item.dirty)));

    var updated = MD.normalizeItem({
      id: found.item.id,
      text: patch.text !== undefined ? patch.text : found.item.text,
      detail: patch.detail !== undefined ? patch.detail : found.item.detail,
      polish: patch.polish !== undefined ? patch.polish : found.item.polish,
      dirty: nextDirty,
      completedDate: targetSec === 'done'
        ? (found.item.completedDate || todayIsoDate())
        : '',
      tags: nextTags
    }, targetSec);

    updated.tags.forEach(function (t) {
      if (state.board.tagOrder.indexOf(t) === -1) state.board.tagOrder.push(t);
    });

    if (targetSec === found.section) {
      state.board[found.section][found.index] = updated;
    } else {
      state.board[found.section].splice(found.index, 1);
      state.board[targetSec].unshift(updated);
    }

    persistCurrentBoard('编辑「' + updated.text.slice(0, 14) + '」', false);
    return updated;
  }

  function moveIdeaSection(id, targetSec, targetIndex) {
    var found = findItemById(id);
    if (!found) return;

    var prevSnap = deepClone(state.board);
    var moving = deepClone(found.item);
    state.board[found.section].splice(found.index, 1);

    if (targetSec === 'done') {
      moving.done = true;
      moving.polish = false;
      moving.dirty = false;
      moving.completedDate = moving.completedDate || todayIsoDate();
    } else {
      moving.done = false;
      moving.completedDate = '';
      if (found.section !== targetSec) {
        moving.dirty = true;
      }
    }

    var destList = state.board[targetSec];
    if (typeof targetIndex === 'number' && targetIndex >= 0 && targetIndex <= destList.length) {
      destList.splice(targetIndex, 0, moving);
    } else {
      destList.unshift(moving);
    }

    var secName = root.IdeaPool.Dedup.SECTION_LABELS[targetSec] || targetSec;
    pushUndo('已移动「' + moving.text.slice(0, 12) + '」', prevSnap);
    persistCurrentBoard('移动「' + moving.text.slice(0, 12) + '」至' + secName, false);
  }

  function jumpIdeaRank(id, oneBasedRank) {
    var found = findItemById(id);
    if (!found) return;
    var list = state.board[found.section];
    var clamped = Math.max(0, Math.min(list.length - 1, oneBasedRank - 1));
    if (clamped === found.index) return;

    var moved = list.splice(found.index, 1)[0];
    list.splice(clamped, 0, moved);
    persistCurrentBoard('调整「' + moved.text.slice(0, 12) + '」名次至 #' + (clamped + 1), false);
  }

  function deleteIdea(id) {
    var found = findItemById(id);
    if (!found) return;
    var prevSnap = deepClone(state.board);
    var removed = state.board[found.section].splice(found.index, 1)[0];
    pushUndo('已删除「' + removed.text.slice(0, 14) + '」', prevSnap);
    persistCurrentBoard('删除「' + removed.text.slice(0, 14) + '」', false);
  }

  var UNGROUPED_KEY = '__ungrouped__';

  function getPrimaryGroup(item) {
    return (item && item.tags && item.tags.length > 0) ? item.tags[0] : UNGROUPED_KEY;
  }

  function getGroupedItems(section, filterFn) {
    var list = state.board[section] || [];
    var buckets = {};
    var appearanceOrder = [];

    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (filterFn && !filterFn(it)) continue;
      var key = getPrimaryGroup(it);
      if (!buckets[key]) {
        buckets[key] = [];
        appearanceOrder.push(key);
      }
      buckets[key].push(it);
    }

    var orderedKeys = [];
    (state.board.tagOrder || []).forEach(function (t) {
      if (buckets[t] && orderedKeys.indexOf(t) === -1) {
        orderedKeys.push(t);
      }
    });
    appearanceOrder.forEach(function (k) {
      if (k !== UNGROUPED_KEY && orderedKeys.indexOf(k) === -1) {
        orderedKeys.push(k);
      }
    });
    if (buckets[UNGROUPED_KEY]) {
      orderedKeys.push(UNGROUPED_KEY);
    }

    return orderedKeys.map(function (k) {
      var arr = buckets[k];
      var dirtyCount = 0;
      for (var d = 0; d < arr.length; d++) {
        if (arr[d].dirty) dirtyCount++;
      }
      return {
        key: k,
        label: k === UNGROUPED_KEY ? '未分组' : k,
        isUngrouped: k === UNGROUPED_KEY,
        items: arr,
        head: arr[0],
        count: arr.length,
        dirtyCount: dirtyCount,
        isDirty: dirtyCount > 0
      };
    });
  }

  function countDirtyInSection(section) {
    var arr = state.board[section] || [];
    var n = 0;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].dirty) n++;
    }
    return n;
  }

  function hasDirtyInSection(section) {
    return countDirtyInSection(section) > 0;
  }

  function setGroupDirty(section, groupKey, isDirty) {
    if (!section || section === 'done' || !groupKey) return 0;
    var arr = state.board[section] || [];
    var targetVal = Boolean(isDirty);
    var changed = 0;

    for (var i = 0; i < arr.length; i++) {
      if (getPrimaryGroup(arr[i]) === groupKey && Boolean(arr[i].dirty) !== targetVal) {
        changed++;
      }
    }
    if (changed === 0) return 0;

    var prevSnap = deepClone(state.board);
    for (var j = 0; j < arr.length; j++) {
      if (getPrimaryGroup(arr[j]) === groupKey) {
        arr[j].dirty = targetVal;
      }
    }

    var label = groupKey === UNGROUPED_KEY ? '未分组' : ('#' + groupKey);
    var actionText = targetVal ? ('已标脏分组 ' + label) : ('已将分组 ' + label + ' 标记干净');
    pushUndo(actionText, prevSnap);
    persistCurrentBoard(actionText, false);
    return changed;
  }

  function ensureTagOrderIncludes(keys) {
    var order = (state.board.tagOrder || []).slice();
    keys.forEach(function (k) {
      if (k !== UNGROUPED_KEY && order.indexOf(k) === -1) {
        order.push(k);
      }
    });
    state.board.tagOrder = order;
    return order;
  }

  function setRightTab(tab) {
    var next = tab === 'ice' ? 'ice' : 'pool';
    if (state.rightTab === next) return;
    state.rightTab = next;
    state.selectedGroup = null;
    state.mobileDrillIn = false;
    emitChange();
  }

  function setSelectedGroup(groupKey, drillIn) {
    state.selectedGroup = groupKey;
    if (typeof drillIn === 'boolean') {
      state.mobileDrillIn = drillIn;
    }
    emitChange();
  }

  function reorderGroup(section, draggedKey, targetKey, insertBefore) {
    if (!draggedKey || !targetKey || draggedKey === targetKey) return;
    if (draggedKey === UNGROUPED_KEY || targetKey === UNGROUPED_KEY) return;

    var prevSnap = deepClone(state.board);
    var groups = getGroupedItems(section);
    var keys = groups.map(function (g) { return g.key; }).filter(function (k) { return k !== UNGROUPED_KEY; });
    var order = ensureTagOrderIncludes(keys);

    var fromIdx = order.indexOf(draggedKey);
    var toIdx = order.indexOf(targetKey);
    if (fromIdx === -1 || toIdx === -1) return;

    order.splice(fromIdx, 1);
    var newToIdx = order.indexOf(targetKey);
    var insertAt = insertBefore ? newToIdx : newToIdx + 1;
    order.splice(insertAt, 0, draggedKey);
    state.board.tagOrder = order;

    pushUndo('已调整分组 #' + draggedKey, prevSnap);
    persistCurrentBoard('调整分组顺序 #' + draggedKey, false);
  }

  function swapGroupOrder(groupKeyA, groupKeyB) {
    if (!groupKeyA || !groupKeyB || groupKeyA === groupKeyB) return;
    if (groupKeyA === UNGROUPED_KEY || groupKeyB === UNGROUPED_KEY) return;

    var prevSnap = deepClone(state.board);
    var order = ensureTagOrderIncludes([groupKeyA, groupKeyB]);
    var idxA = order.indexOf(groupKeyA);
    var idxB = order.indexOf(groupKeyB);
    if (idxA === -1 || idxB === -1) return;

    var tmp = order[idxA];
    order[idxA] = order[idxB];
    order[idxB] = tmp;
    state.board.tagOrder = order;

    pushUndo('已调换分组 #' + groupKeyA + ' / #' + groupKeyB, prevSnap);
    persistCurrentBoard('冠军 PK 调整分组顺序', false);
  }

  function reorderItemInGroup(section, draggedId, targetId, insertBefore) {
    if (!draggedId || !targetId || draggedId === targetId) return;
    var arr = state.board[section] || [];
    var fromIdx = arr.findIndex(function (x) { return x.id === draggedId; });
    var toIdx = arr.findIndex(function (x) { return x.id === targetId; });
    if (fromIdx === -1 || toIdx === -1) return;

    var prevSnap = deepClone(state.board);
    var moved = arr.splice(fromIdx, 1)[0];
    var nextToIdx = arr.findIndex(function (x) { return x.id === targetId; });
    var insertAt = insertBefore ? nextToIdx : nextToIdx + 1;
    arr.splice(insertAt, 0, moved);

    pushUndo('已调整「' + moved.text.slice(0, 12) + '」排序', prevSnap);
    persistCurrentBoard('组内调整「' + moved.text.slice(0, 12) + '」', false);
  }

  function swapItemsById(section, idA, idB) {
    var arr = state.board[section] || [];
    var idxA = arr.findIndex(function (x) { return x.id === idA; });
    var idxB = arr.findIndex(function (x) { return x.id === idB; });
    if (idxA === -1 || idxB === -1 || idxA === idxB) return;
    var tmp = arr[idxA];
    arr[idxA] = arr[idxB];
    arr[idxB] = tmp;
    persistCurrentBoard('组内 PK 调整排序', false);
  }

  function moveIdeaToGroup(id, targetSec, targetGroupKey) {
    var found = findItemById(id);
    if (!found) return;
    var prevSnap = deepClone(state.board);
    var moving = deepClone(found.item);
    state.board[found.section].splice(found.index, 1);

    if (targetSec === 'done') {
      moving.done = true;
      moving.polish = false;
      moving.dirty = false;
      moving.completedDate = moving.completedDate || todayIsoDate();
    } else {
      moving.done = false;
      moving.dirty = true;
      moving.completedDate = '';
    }

    if (targetGroupKey && targetGroupKey !== UNGROUPED_KEY) {
      var restTags = (moving.tags || []).filter(function (t) { return t !== targetGroupKey; });
      moving.tags = [targetGroupKey].concat(restTags);
      if (state.board.tagOrder.indexOf(targetGroupKey) === -1) {
        state.board.tagOrder.push(targetGroupKey);
      }
    } else if (targetGroupKey === UNGROUPED_KEY) {
      moving.tags = [];
    }

    state.board[targetSec].unshift(moving);
    var label = targetGroupKey && targetGroupKey !== UNGROUPED_KEY
      ? ('#' + targetGroupKey)
      : (root.IdeaPool.Dedup.SECTION_LABELS[targetSec] || targetSec);
    pushUndo('已移至 ' + label, prevSnap);
    persistCurrentBoard('移动「' + moving.text.slice(0, 12) + '」至 ' + label, false);
  }

  function jumpItemRankInGroup(section, groupKey, id, oneBasedRank) {
    var arr = state.board[section] || [];
    var groupIndices = [];
    for (var i = 0; i < arr.length; i++) {
      if (getPrimaryGroup(arr[i]) === groupKey) groupIndices.push(i);
    }
    var curLocalIdx = -1;
    for (var j = 0; j < groupIndices.length; j++) {
      if (arr[groupIndices[j]].id === id) {
        curLocalIdx = j;
        break;
      }
    }
    if (curLocalIdx === -1) return;
    var clampedLocal = Math.max(0, Math.min(groupIndices.length - 1, oneBasedRank - 1));
    if (clampedLocal === curLocalIdx) return;

    var prevSnap = deepClone(state.board);
    var fromGlobal = groupIndices[curLocalIdx];
    var targetId = arr[groupIndices[clampedLocal]].id;
    var insertBefore = clampedLocal < curLocalIdx;
    var moved = arr.splice(fromGlobal, 1)[0];
    var newTargetGlobal = arr.findIndex(function (x) { return x.id === targetId; });
    arr.splice(insertBefore ? newTargetGlobal : newTargetGlobal + 1, 0, moved);

    pushUndo('已调整「' + moved.text.slice(0, 12) + '」至 #' + (clampedLocal + 1), prevSnap);
    persistCurrentBoard('组内跳排「' + moved.text.slice(0, 12) + '」至 #' + (clampedLocal + 1), false);
  }

  function swapInPool(indexA, indexB) {
    var pool = state.board.pool;
    if (indexA < 0 || indexB < 0 || indexA >= pool.length || indexB >= pool.length) return;
    var tmp = pool[indexA];
    pool[indexA] = pool[indexB];
    pool[indexB] = tmp;
    persistCurrentBoard('冒泡 PK 调整排序', false);
  }

  function toggleTagFilter(tagName, multiSelect) {
    state.filterPolishOnly = false;
    var idx = state.selectedTags.indexOf(tagName);
    if (multiSelect) {
      if (idx !== -1) {
        state.selectedTags.splice(idx, 1);
      } else {
        state.selectedTags.push(tagName);
      }
    } else {
      if (state.selectedTags.length === 1 && idx === 0) {
        state.selectedTags = [];
      } else {
        state.selectedTags = [tagName];
      }
    }
    emitChange();
  }

  function clearAllFilters() {
    state.filterPolishOnly = false;
    state.selectedTags = [];
    emitChange();
  }

  function togglePolishFilter() {
    state.selectedTags = [];
    state.filterPolishOnly = !state.filterPolishOnly;
    emitChange();
  }

  function renameTagGlobally(oldName, newName) {
    var cleanNew = String(newName || '').replace(/^#+/, '').trim();
    if (!cleanNew || cleanNew === oldName) return;
    pushUndo('已重命名标签 #' + oldName + ' → #' + cleanNew, deepClone(state.board));

    state.board.tagOrder = state.board.tagOrder.map(function (t) {
      return t === oldName ? cleanNew : t;
    }).filter(function (t, i, arr) { return arr.indexOf(t) === i; });

    MD.SECTIONS.forEach(function (sec) {
      state.board[sec].forEach(function (it) {
        if (!it.tags) return;
        it.tags = it.tags.map(function (t) {
          return t === oldName ? cleanNew : t;
        }).filter(function (t, i, arr) { return arr.indexOf(t) === i; });
      });
    });

    state.selectedTags = state.selectedTags.map(function (t) {
      return t === oldName ? cleanNew : t;
    });

    persistCurrentBoard('重命名标签 #' + oldName + ' 为 #' + cleanNew, false);
  }

  function moveTagOrder(tagName, direction) {
    var all = collectAllTags().map(function (x) { return x.name; });
    var idx = all.indexOf(tagName);
    var swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= all.length) return;
    var tmp = all[idx];
    all[idx] = all[swapIdx];
    all[swapIdx] = tmp;
    state.board.tagOrder = all;
    persistCurrentBoard('调整标签展示顺序', false);
  }

  /* ==================== 多工作空间切换与创建 ==================== */


  function normalizeWorkspacePath(cleanName, rawPath) {
    var path = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!path) {
      return cleanName.replace(/[\\/:*?"<>|]+/g, '_').replace(/^\/+|\/+$/g, '');
    }
    if (/\.md$/i.test(path)) {
      var trimmed = path.replace(/\/+$/, '');
      if (trimmed === '.md' || /\/\.md$/i.test(trimmed)) return '';
      return trimmed;
    }
    return Sync.normalizeFolderPath(path);
  }

  async function syncWorkspacesRegistry() {
    if (!hasGitHubCredentials()) return { ok: true };
    try {
      await Sync.pushRawTextFile(
        state.ghConfig,
        'workspaces.json',
        JSON.stringify(state.workspaces, null, 2) + '\n',
        'sync: 更新多工作空间目录 workspaces.json'
      );
      return { ok: true };
    } catch (err) {
      var msg = (err && err.message) ? err.message : '更新 workspaces.json 失败';
      state.syncState = 'error';
      state.syncMessage = msg;
      emitChange();
      return { ok: false, error: msg };
    }
  }

  function activateWorkspaceLocal(target) {
    state.activeWorkspaceId = target.id;
    safeSetStorage('ideapool_v2_active_ws', target.id);
    loadWorkspaceBoard(target);
    emitChange();
  }

  function switchWorkspace(wsId) {
    var target = null;
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === wsId) target = state.workspaces[i];
    }
    if (!target || target.id === state.activeWorkspaceId) return;

    activateWorkspaceLocal(target);

    if (hasGitHubCredentials() && !state.isDirty) {
      syncNow(true);
    }
  }

  async function addWorkspace(name, rawPath) {
    var cleanName = String(name || '').trim();
    if (!cleanName) return { ok: false, error: '请输入工作空间名称' };

    var path = normalizeWorkspacePath(cleanName, rawPath);
    if (!path) return { ok: false, error: '目录或文件路径无效' };

    var existing = state.workspaces.find(function (w) { return w.path.toLowerCase() === path.toLowerCase(); });
    if (existing) {
      switchWorkspace(existing.id);
      return { ok: true, ws: existing, existed: true };
    }

    var ws = {
      id: 'ws_' + Date.now().toString(36),
      name: cleanName,
      path: path
    };
    state.workspaces.push(ws);
    saveWorkspacesList();
    activateWorkspaceLocal(ws);

    if (hasGitHubCredentials()) {
      state.syncState = 'syncing';
      state.syncMessage = '同步空间...';
      emitChange();

      var regRes = await syncWorkspacesRegistry();
      if (!regRes.ok) {
        return { ok: false, ws: ws, error: regRes.error };
      }
      await syncNow(true, { skipManifestPull: true });
    }
    return { ok: true, ws: ws };
  }

  async function renameWorkspace(wsId, newName) {
    var cleanName = String(newName || '').trim();
    if (!cleanName) return { ok: false, error: '请输入工作空间名称' };

    var target = null;
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === wsId) {
        target = state.workspaces[i];
        break;
      }
    }
    if (!target) return { ok: false, error: '工作空间不存在' };
    if (target.name === cleanName) return { ok: true, ws: target, unchanged: true };

    target.name = cleanName;
    saveWorkspacesList();
    emitChange();

    if (hasGitHubCredentials()) {
      state.syncState = 'syncing';
      state.syncMessage = '同步空间...';
      emitChange();

      var regRes = await syncWorkspacesRegistry();
      if (!regRes.ok) return { ok: false, ws: target, error: regRes.error };
      updateSyncIndicatorIdle();
      emitChange();
    }
    return { ok: true, ws: target };
  }

  async function reorderWorkspace(draggedId, targetId, insertBefore) {
    if (!draggedId || !targetId || draggedId === targetId) return { ok: true, unchanged: true };

    var fromIdx = state.workspaces.findIndex(function (w) { return w.id === draggedId; });
    var toIdx = state.workspaces.findIndex(function (w) { return w.id === targetId; });
    if (fromIdx === -1 || toIdx === -1) return { ok: true, unchanged: true };

    var next = state.workspaces.slice();
    var moved = next.splice(fromIdx, 1)[0];
    var nextToIdx = next.findIndex(function (w) { return w.id === targetId; });
    var insertAt = insertBefore ? nextToIdx : nextToIdx + 1;
    next.splice(insertAt, 0, moved);

    var sameOrder = next.every(function (w, i) { return w.id === state.workspaces[i].id; });
    if (sameOrder) return { ok: true, unchanged: true };

    state.workspaces = next;
    saveWorkspacesList();
    emitChange();

    if (hasGitHubCredentials()) {
      state.syncState = 'syncing';
      state.syncMessage = '同步空间...';
      emitChange();

      var regRes = await syncWorkspacesRegistry();
      if (!regRes.ok) return { ok: false, error: regRes.error };
      updateSyncIndicatorIdle();
      emitChange();
    }
    return { ok: true };
  }

  async function removeWorkspace(wsId) {
    if (state.workspaces.length <= 1) return { ok: false, error: '至少保留一个工作空间' };
    var wasActive = state.activeWorkspaceId === wsId;
    state.workspaces = state.workspaces.filter(function (w) { return w.id !== wsId; });
    saveWorkspacesList();

    if (wasActive) {
      activateWorkspaceLocal(state.workspaces[0]);
    } else {
      emitChange();
    }

    if (hasGitHubCredentials()) {
      var regRes = await syncWorkspacesRegistry();
      if (!regRes.ok) return regRes;
      if (wasActive && !state.isDirty) {
        await syncNow(true, { skipManifestPull: true });
      }
    }
    return { ok: true };
  }

  function updateGitHubConfig(nextCfg) {
    state.ghConfig = {
      owner: String(nextCfg.owner || '').trim(),
      repo: String(nextCfg.repo || '').trim(),
      branch: String(nextCfg.branch || 'main').trim() || 'main',
      token: String(nextCfg.token || '').trim(),
      autoSync: Boolean(nextCfg.autoSync)
    };
    safeSetStorage('gh_owner', state.ghConfig.owner);
    safeSetStorage('gh_repo', state.ghConfig.repo);
    safeSetStorage('gh_branch', state.ghConfig.branch);
    safeSetStorage('gh_token', state.ghConfig.token);
    safeSetStorage('gh_autosync', state.ghConfig.autoSync ? '1' : '0');
    updateSyncIndicatorIdle();
    emitChange();
  }

  function importMarkdownIntoCurrentWorkspace(mdText) {
    pushUndo('已导入 Markdown 覆盖当前空间', deepClone(state.board));
    state.board = MD.parseMarkdown(mdText);
    persistCurrentBoard('导入 Markdown 文档', false);
  }

  function exportCurrentMarkdown() {
    return MD.toMarkdown(state.board);
  }

  function init() {
    document.documentElement.setAttribute('data-theme', state.theme);
    state.workspaces = loadWorkspacesList();
    var savedActive = safeGetStorage('ideapool_v2_active_ws', '');
    var initialWs = state.workspaces.find(function (w) { return w.id === savedActive; }) || state.workspaces[0];
    state.activeWorkspaceId = initialWs.id;
    loadWorkspaceBoard(initialWs);

    // 页面切回前台时自动静默检查远端更新
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && hasGitHubCredentials() && !state.isDirty && state.syncState !== 'syncing') {
        syncNow(true);
      }
    });

    emitChange();
    if (hasGitHubCredentials() && !state.isDirty) {
      syncNow(true);
    }
  }

  root.IdeaPool = root.IdeaPool || {};
  root.IdeaPool.Store = {
    state: state,
    init: init,
    subscribe: subscribe,
    applyTheme: applyTheme,
    toggleTheme: toggleTheme,
    hasGitHubCredentials: hasGitHubCredentials,
    getActiveWorkspace: getActiveWorkspace,
    switchWorkspace: switchWorkspace,
    addWorkspace: addWorkspace,
    renameWorkspace: renameWorkspace,
    reorderWorkspace: reorderWorkspace,
    removeWorkspace: removeWorkspace,
    collectAllTags: collectAllTags,
    UNGROUPED_KEY: UNGROUPED_KEY,
    getPrimaryGroup: getPrimaryGroup,
    getGroupedItems: getGroupedItems,
    countDirtyInSection: countDirtyInSection,
    hasDirtyInSection: hasDirtyInSection,
    setGroupDirty: setGroupDirty,
    setRightTab: setRightTab,
    setSelectedGroup: setSelectedGroup,
    reorderGroup: reorderGroup,
    swapGroupOrder: swapGroupOrder,
    reorderItemInGroup: reorderItemInGroup,
    swapItemsById: swapItemsById,
    moveIdeaToGroup: moveIdeaToGroup,
    jumpItemRankInGroup: jumpItemRankInGroup,
    findItemById: findItemById,
    createIdea: createIdea,
    updateIdea: updateIdea,
    moveIdeaSection: moveIdeaSection,
    jumpIdeaRank: jumpIdeaRank,
    deleteIdea: deleteIdea,
    swapInPool: swapInPool,
    toggleTagFilter: toggleTagFilter,
    clearAllFilters: clearAllFilters,
    togglePolishFilter: togglePolishFilter,
    renameTagGlobally: renameTagGlobally,
    moveTagOrder: moveTagOrder,
    syncNow: syncNow,
    revertUnsyncedChanges: revertUnsyncedChanges,
    loadVersionHistory: loadVersionHistory,
    fetchHistoryEntryMarkdown: fetchHistoryEntryMarkdown,
    revertToSnapshotMarkdown: revertToSnapshotMarkdown,
    performUndo: performUndo,
    dismissUndoToast: dismissUndoToast,
    updateGitHubConfig: updateGitHubConfig,
    importMarkdownIntoCurrentWorkspace: importMarkdownIntoCurrentWorkspace,
    exportCurrentMarkdown: exportCurrentMarkdown
  };
})(window);
