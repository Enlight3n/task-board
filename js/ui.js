/* 灵光库 v3 · js/ui.js
 * 主从三段式看板（Now | 组内排序 | 标签组）、主标签高亮配色、冠军/组内双模式 PK、长按蓄力拖拽与长按防误触
 */
(function (root) {
  'use strict';

  var MD = root.IdeaPool.Markdown;
  var Dedup = root.IdeaPool.Dedup;
  var Store = root.IdeaPool.Store;

  var DRAG_HOLD_TOUCH_MS = 220;
  var DRAG_MOVE_THRESHOLD_PX = 5;
  var DRAG_MOVE_CANCEL_PX = 7;
  var ACTION_HOLD_MS = 350;

  var uiState = {
    drawerMode: null, // null | 'create' | 'detail' | 'archive' | 'revert'
    editingId: null,
    draftSection: 'pool',
    draftPolish: false,
    draftDirty: true,
    draftTitle: '',
    draftDetail: '',
    draftTags: [],
    draftBaseline: null,
    confirmDiscardOpen: false,
    pendingDrawerAction: null,

    archiveQuery: '',
    selectedHistoryKey: null,
    historyPreviewCache: {},
    historyPreviewLoading: false,

    openQuickAddCols: { todo: false, right: false, group: false },
    inlineRankEditId: null,
    inlineRankEditContext: null, // { section, groupKey }

    activeModal: null, // null | 'arena' | 'settings' | 'tags' | 'workspaces'
    arenaMode: 'champions', // 'champions' | 'group'
    arenaGroupKey: null,
    arenaIndex: 0,

    lastSettledSelector: null,
    suppressClickUntil: 0
  };

  var lastBoardSignature = '';

  function escHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatRelTime(isoStr) {
    if (!isoStr) return '';
    var d = new Date(isoStr);
    if (isNaN(d.getTime())) return isoStr;
    var diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + ' 分钟前';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + ' 小时前';
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    var hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    return m + '-' + day + ' ' + hm;
  }

  function getPrimaryTagColorClass(tagName) {
    if (!tagName || tagName === Store.UNGROUPED_KEY) return 'ptag-none';
    var hash = 0;
    for (var i = 0; i < tagName.length; i++) {
      hash = ((hash << 5) - hash + tagName.charCodeAt(i)) | 0;
    }
    return 'ptag-c' + (Math.abs(hash) % 8);
  }

  function renderTagBadge(tagName, isPrimary) {
    if (isPrimary) {
      var colorCls = getPrimaryTagColorClass(tagName);
      var display = tagName === Store.UNGROUPED_KEY ? '未分组' : ('#' + tagName);
      return '<span class="card-tag card-tag-primary ' + colorCls + '">' + escHtml(display) + '</span>';
    }
    return '<span class="card-tag">#' + escHtml(tagName) + '</span>';
  }

  function matchesActiveFilters(item, s) {
    if (s.filterPolishOnly && !item.polish) return false;
    if (s.selectedTags.length > 0) {
      for (var i = 0; i < s.selectedTags.length; i++) {
        if (!item.tags || item.tags.indexOf(s.selectedTags[i]) === -1) return false;
      }
    }
    if (s.searchQuery.trim()) {
      var q = s.searchQuery.trim().toLowerCase();
      var hay = (item.text + '\n' + (item.detail || '') + '\n' + (item.tags || []).join(' ')).toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  }

  /* ==================== 1. 顶栏与撤销浮条 ==================== */

  function renderLightweightChrome(s) {
    var dotEl = document.getElementById('syncStatusDot');
    var txtEl = document.getElementById('syncStatusText');
    var revBtn = document.getElementById('btnOpenRevert');
    var themeBtn = document.getElementById('btnToggleTheme');
    var doneCountEl = document.getElementById('topDoneCount');

    if (dotEl) dotEl.className = 'status-dot ' + (s.syncState === 'local' ? '' : s.syncState);
    if (txtEl) txtEl.textContent = s.syncMessage;
    if (revBtn) revBtn.classList.toggle('is-dirty-revert', Boolean(s.isDirty));
    if (themeBtn) themeBtn.textContent = s.theme === 'dark' ? '☀' : '☾';
    if (doneCountEl) doneCountEl.textContent = String((s.board.done || []).length);

    var toastEl = document.getElementById('undoToast');
    var toastMsgEl = document.getElementById('undoToastMsg');
    if (toastEl && toastMsgEl) {
      if (s.activeUndoToast) {
        toastMsgEl.textContent = s.activeUndoToast;
        toastEl.classList.add('visible');
      } else {
        toastEl.classList.remove('visible');
      }
    }
  }

  function renderWorkspacesStrip(s) {
    var container = document.getElementById('workspaceStrip');
    if (!container) return;

    var html = s.workspaces.map(function (ws) {
      var activeCls = ws.id === s.activeWorkspaceId ? ' active' : '';
      return '<button type="button" class="ws-tab' + activeCls + '" data-action="switch-ws" data-ws-id="' + escHtml(ws.id) + '" title="' + escHtml(ws.path) + '">' +
        escHtml(ws.name) +
      '</button>';
    }).join('');

    html += '<button type="button" class="ws-tab" data-action="open-ws-modal" title="工作空间">＋</button>';
    container.innerHTML = html;
  }

  function renderFilterChips(s) {
    var container = document.getElementById('filterChipStrip');
    if (!container) return;

    var totalActive = s.board.todo.length + s.board.pool.length + s.board.ice.length;
    var polishCount = 0;
    ['todo', 'pool', 'ice'].forEach(function (sec) {
      s.board[sec].forEach(function (it) { if (it.polish) polishCount++; });
    });

    var isAll = !s.filterPolishOnly && s.selectedTags.length === 0;
    var parts = [];

    parts.push(
      '<button type="button" class="filter-chip' + (isAll ? ' active' : '') + '" data-action="clear-filters">' +
        '全部 <span class="count-muted">' + totalActive + '</span>' +
      '</button>'
    );

    parts.push(
      '<button type="button" class="filter-chip' + (s.filterPolishOnly ? ' active' : '') + '" data-action="toggle-polish-filter">' +
        '<span class="dot-mini dot-polish"></span>待润色 <span class="count-muted">' + polishCount + '</span>' +
      '</button>'
    );

    if (s.selectedTags.length >= 2) {
      parts.push(
        '<button type="button" class="filter-chip active" data-action="clear-filters">' +
          '交集(' + s.selectedTags.length + ') ×' +
        '</button>'
      );
    }

    Store.collectAllTags().forEach(function (t) {
      var sel = s.selectedTags.indexOf(t.name) !== -1;
      parts.push(
        '<button type="button" class="filter-chip' + (sel ? ' active' : '') + '" data-action="filter-tag" data-tag="' + escHtml(t.name) + '">' +
          '#' + escHtml(t.name) + ' <span class="count-muted">' + t.count + '</span>' +
        '</button>'
      );
    });

    parts.push('<button type="button" class="filter-chip" data-action="open-tag-modal">标签</button>');
    container.innerHTML = parts.join('');

    var clearBtn = document.getElementById('btnClearSearch');
    if (clearBtn) clearBtn.classList.toggle('visible', Boolean(s.searchQuery));
  }

  /* ==================== 2. 主从三段式看板渲染 ==================== */

  function renderCardHtml(item, sec, displayRank, groupKey) {
    var summary = MD.stripSummaryMarkdown(item.detail);
    var chk = MD.parseChecklistStats(item.detail);
    var rankNum = displayRank;
    var isHead = sec !== 'todo' && rankNum === 1;

    var rankHtml = uiState.inlineRankEditId === item.id
      ? '<input type="number" min="1" class="rank-inline-input" data-rank-input-id="' + escHtml(item.id) + '" value="' + rankNum + '" />'
      : '<button type="button" class="card-rank' + (isHead ? ' rank-head' : '') + '" data-action="edit-rank" data-id="' + escHtml(item.id) + '" data-sec="' + sec + '" data-group="' + escHtml(groupKey || '') + '">#' + rankNum + '</button>';

    var metaParts = [];
    if (chk) {
      metaParts.push('<span class="card-check-badge">☑ ' + chk.checked + '/' + chk.total + '</span>');
    }
    (item.tags || []).forEach(function (t, idx) {
      metaParts.push(renderTagBadge(t, idx === 0));
    });

    var moveButtons = '';
    if (sec === 'todo') {
      moveButtons =
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="pool" title="长按移至 Next"><span>→Next</span></button>' +
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="ice" title="长按移至 Later"><span>→Later</span></button>';
    } else if (sec === 'pool') {
      moveButtons =
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="todo" title="长按移至 Now"><span>←Now</span></button>' +
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="ice" title="长按移至 Later"><span>→Later</span></button>';
    } else if (sec === 'ice') {
      moveButtons =
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="pool" title="长按移至 Next"><span>↑Next</span></button>' +
        '<button type="button" class="card-op-btn hold-btn hold-accent" data-hold-action="move-sec" data-id="' + escHtml(item.id) + '" data-target="todo" title="长按移至 Now"><span>←Now</span></button>';
    }

    return (
      '<article class="idea-card" data-drag-kind="item" data-card-id="' + escHtml(item.id) + '" data-card-sec="' + sec + '" data-card-group="' + escHtml(groupKey || '') + '">' +
        '<div class="card-head">' +
          '<div class="card-title-wrap">' +
            (item.dirty ? '<span class="card-dirty-dot" title="待排"></span>' : '') +
            (item.polish ? '<span class="card-polish-dot"></span>' : '') +
            '<span class="card-title">' + escHtml(item.text) + '</span>' +
          '</div>' +
          rankHtml +
        '</div>' +
        (summary ? '<div class="card-summary">' + escHtml(summary) + '</div>' : '') +
        (metaParts.length > 0 ? '<div class="card-meta">' + metaParts.join('') + '</div>' : '') +
        '<div class="card-hover-bar">' +
          '<button type="button" class="card-op-btn op-done hold-btn hold-accent" data-hold-action="mark-done" data-id="' + escHtml(item.id) + '" title="长按完成"><span>✓</span></button>' +
          '<button type="button" class="card-op-btn" data-action="copy-idea" data-id="' + escHtml(item.id) + '" title="复制给 AI">📋</button>' +
          '<button type="button" class="card-op-btn op-del hold-btn" data-hold-action="delete-idea" data-id="' + escHtml(item.id) + '" title="长按删除"><span>×</span></button>' +
        '</div>' +
      '</article>'
    );
  }

  function renderGroupCardHtml(group, index, isActive, sec) {
    var head = group.head;
    var badgeHtml = renderTagBadge(group.key, true);
    var headTitle = head ? escHtml(head.text) : '';
    var polishDot = head && head.polish ? '<span class="card-polish-dot"></span>' : '';

    var titleAttr = group.isUngrouped ? ' title="固定末尾，不可拖拽排序"' : '';

    return (
      '<article class="group-card' + (isActive ? ' active' : '') + '" data-drag-kind="group" data-group-key="' + escHtml(group.key) + '" data-group-sec="' + sec + '"' + titleAttr + '>' +
        '<div class="group-card-head">' +
          '<div class="group-card-head-left">' +
            badgeHtml +
            (group.isDirty ? '<span class="group-dirty-dot" title="组内有 ' + group.dirtyCount + ' 项待排"></span>' : '') +
            '<span class="count-muted">' + group.count + '</span>' +
          '</div>' +
          '<span class="group-rank">#' + (index + 1) + '</span>' +
        '</div>' +
        '<div class="group-head-row">' +
          polishDot +
          '<div class="group-head-title">' + headTitle + '</div>' +
        '</div>' +
      '</article>'
    );
  }

  function renderBoard(s) {
    var filterFn = function (it) { return matchesActiveFilters(it, s); };

    // 1. 左栏：进行中
    var todoCol = document.getElementById('col-todo');
    var todoListEl = document.getElementById('list-todo');
    var todoCountEl = document.getElementById('count-todo');
    var mobTodoEl = document.getElementById('mob-count-todo');
    var todoQuick = document.getElementById('quickbox-todo');

    if (todoCol) todoCol.classList.toggle('mobile-active', s.mobileActiveSection === 'todo');
    if (todoQuick) todoQuick.classList.toggle('open', Boolean(uiState.openQuickAddCols.todo));

    var todoFull = s.board.todo || [];
    var todoCards = [];
    todoFull.forEach(function (it, idx) {
      if (filterFn(it)) todoCards.push(renderCardHtml(it, 'todo', idx + 1, Store.getPrimaryGroup(it)));
    });
    if (todoCountEl) todoCountEl.textContent = todoCards.length === todoFull.length ? String(todoFull.length) : (todoCards.length + '/' + todoFull.length);
    if (mobTodoEl) mobTodoEl.textContent = String(todoFull.length);
    if (todoListEl) {
      todoListEl.innerHTML = todoCards.length === 0
        ? '<div class="empty-col-state">空</div>'
        : todoCards.join('');
    }

    // 2. 右主区：候选池 / 已搁置 双 Tab 计数与状态
    var rightShell = document.getElementById('rightWorkspace');
    var activeSec = s.rightTab === 'ice' ? 'ice' : 'pool';
    if (rightShell) rightShell.classList.toggle('mobile-active', s.mobileActiveSection !== 'todo');

    var tabPool = document.getElementById('tabBtnPool');
    var tabIce = document.getElementById('tabBtnIce');
    if (tabPool) tabPool.classList.toggle('active', activeSec === 'pool');
    if (tabIce) tabIce.classList.toggle('active', activeSec === 'ice');

    var countPoolEl = document.getElementById('count-pool');
    var countIceEl = document.getElementById('count-ice');
    var mobPoolEl = document.getElementById('mob-count-pool');
    var mobIceEl = document.getElementById('mob-count-ice');
    if (countPoolEl) countPoolEl.textContent = String((s.board.pool || []).length);
    if (countIceEl) countIceEl.textContent = String((s.board.ice || []).length);
    if (mobPoolEl) mobPoolEl.textContent = String((s.board.pool || []).length);
    if (mobIceEl) mobIceEl.textContent = String((s.board.ice || []).length);

    var poolDirtyCount = Store.countDirtyInSection('pool');
    var iceDirtyCount = Store.countDirtyInSection('ice');
    var tabDirtyPoolEl = document.getElementById('tabDirtyPool');
    var tabDirtyIceEl = document.getElementById('tabDirtyIce');
    var mobDirtyPoolEl = document.getElementById('mobDirtyPool');
    var mobDirtyIceEl = document.getElementById('mobDirtyIce');
    if (tabDirtyPoolEl) {
      tabDirtyPoolEl.hidden = poolDirtyCount === 0;
      tabDirtyPoolEl.title = '有 ' + poolDirtyCount + ' 项待排';
    }
    if (tabDirtyIceEl) {
      tabDirtyIceEl.hidden = iceDirtyCount === 0;
      tabDirtyIceEl.title = '有 ' + iceDirtyCount + ' 项待排';
    }
    if (mobDirtyPoolEl) mobDirtyPoolEl.hidden = poolDirtyCount === 0;
    if (mobDirtyIceEl) mobDirtyIceEl.hidden = iceDirtyCount === 0;

    var rightQuick = document.getElementById('quickbox-right');
    if (rightQuick) rightQuick.classList.toggle('open', Boolean(uiState.openQuickAddCols.right));

    // 3. 右列：主标签组列表
    var groups = Store.getGroupedItems(activeSec, filterFn);
    var activeGroupKey = s.selectedGroup;
    var hasActive = groups.some(function (g) { return g.key === activeGroupKey; });
    if (!hasActive) {
      activeGroupKey = groups.length > 0 ? groups[0].key : null;
      s.selectedGroup = activeGroupKey;
    }

    var champBtn = document.getElementById('btnChampionPk');
    if (champBtn) {
      var pkCount = groups.filter(function (g) { return !g.isUngrouped; }).length;
      champBtn.disabled = pkCount < 2;
      champBtn.style.opacity = pkCount < 2 ? '0.45' : '1';
    }

    var groupListEl = document.getElementById('list-groups');
    if (groupListEl) {
      if (groups.length === 0) {
        groupListEl.innerHTML = '<div class="empty-col-state">空</div>';
      } else {
        groupListEl.innerHTML = groups.map(function (g, idx) {
          return renderGroupCardHtml(g, idx, g.key === activeGroupKey, activeSec);
        }).join('');
      }
    }

    // 4. 中列：当前选中组内列表
    var mdGrid = document.getElementById('masterDetailGrid');
    if (mdGrid) mdGrid.classList.toggle('mobile-drill-in', Boolean(s.mobileDrillIn && activeGroupKey));

    var detailHeaderEl = document.getElementById('groupDetailHeader');
    var groupQuick = document.getElementById('quickbox-group');
    var detailListEl = document.getElementById('list-group-items');
    var activeGroup = groups.find(function (g) { return g.key === activeGroupKey; }) || null;

    if (groupQuick) groupQuick.classList.toggle('open', Boolean(uiState.openQuickAddCols.group && activeGroup));

    if (detailHeaderEl) {
      if (!activeGroup) {
        detailHeaderEl.innerHTML = '<span class="count-muted">未选中分组</span>';
      } else {
        var canGroupPk = activeGroup.items.length >= 2;
        var cleanBtnHtml = activeGroup.isDirty
          ? '<button type="button" class="btn-clean-group" data-action="mark-group-clean" title="将组内 ' + activeGroup.dirtyCount + ' 项待排全部标记干净"><span class="dot-mini dot-dirty"></span>标记干净</button>'
          : '<button type="button" class="btn-group-clean-state" data-action="mark-group-dirty" title="点击将整组标回待排">✓ 已干净</button>';
        detailHeaderEl.innerHTML =
          '<div class="detail-pane-title">' +
            '<button type="button" class="btn-ghost btn-compact mobile-back-btn" data-action="mobile-back-groups">← 分组</button>' +
            renderTagBadge(activeGroup.key, true) +
            (activeGroup.isDirty ? '<span class="group-dirty-dot" title="组内有 ' + activeGroup.dirtyCount + ' 项待排"></span>' : '') +
            '<span class="count-muted">' + activeGroup.count + '</span>' +
          '</div>' +
          '<div class="detail-pane-actions">' +
            cleanBtnHtml +
            '<button type="button" class="btn-ghost btn-compact" data-action="open-group-pk" ' + (canGroupPk ? '' : 'disabled style="opacity:0.45;"') + '>组内 PK</button>' +
            '<button type="button" class="col-quick-btn" data-action="toggle-col-quick" data-col="group" title="组内录入">＋</button>' +
          '</div>';
      }
    }

    if (detailListEl) {
      if (!activeGroup || activeGroup.items.length === 0) {
        detailListEl.innerHTML = '<div class="empty-col-state">空</div>';
      } else {
        detailListEl.innerHTML = activeGroup.items.map(function (it, idx) {
          return renderCardHtml(it, activeSec, idx + 1, activeGroup.key);
        }).join('');
      }
    }

    // 移动端 Tab 激活态
    document.querySelectorAll('.mobile-sec-btn').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-mob-sec') === s.mobileActiveSection);
    });

    if (uiState.inlineRankEditId) {
      var rankInp = document.querySelector('[data-rank-input-id="' + uiState.inlineRankEditId + '"]');
      if (rankInp) {
        rankInp.focus();
        rankInp.select();
      }
    }

    if (uiState.lastSettledSelector) {
      var settledEl = document.querySelector(uiState.lastSettledSelector);
      uiState.lastSettledSelector = null;
      if (settledEl) {
        settledEl.classList.add('drop-settled');
        setTimeout(function () { settledEl.classList.remove('drop-settled'); }, 260);
      }
    }
  }

  /* ==================== 3. 单一左侧抽屉（新建 / 详情 / 归档 / 回退） ==================== */

  function snapshotDraftBaseline() {
    return {
      section: uiState.draftSection,
      polish: uiState.draftPolish,
      dirty: uiState.draftDirty,
      title: uiState.draftTitle,
      detail: uiState.draftDetail,
      tags: uiState.draftTags.slice()
    };
  }

  function areTagListsEqual(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function isDrawerDraftDirty() {
    if (uiState.drawerMode !== 'create' && uiState.drawerMode !== 'detail') return false;
    var base = uiState.draftBaseline;
    if (!base) return false;

    var tagInp = document.getElementById('drawerNewTagInput');
    if (tagInp && tagInp.value.trim()) return true;

    if (uiState.draftSection !== base.section) return true;
    if (uiState.draftPolish !== base.polish) return true;
    if (uiState.draftDirty !== base.dirty) return true;
    if (!areTagListsEqual(uiState.draftTags, base.tags)) return true;

    if (uiState.drawerMode === 'create') {
      return Boolean(uiState.draftTitle.trim() || uiState.draftDetail.trim());
    }
    return uiState.draftTitle.trim() !== base.title.trim() || uiState.draftDetail !== base.detail;
  }

  function clearDiscardConfirm() {
    uiState.confirmDiscardOpen = false;
    uiState.pendingDrawerAction = null;
  }

  function openCreateDrawer(defaultSection, prefillTitle, defaultPrimaryTag) {
    uiState.drawerMode = 'create';
    uiState.editingId = null;
    uiState.draftSection = defaultSection || Store.state.rightTab || 'pool';
    uiState.draftPolish = false;
    uiState.draftDirty = true;
    var parsed = MD.extractInlineTags(prefillTitle || '');
    uiState.draftTitle = parsed.text;
    uiState.draftDetail = '';
    var tags = parsed.tags.slice();
    if (defaultPrimaryTag && defaultPrimaryTag !== Store.UNGROUPED_KEY && tags.indexOf(defaultPrimaryTag) === -1) {
      tags.unshift(defaultPrimaryTag);
    }
    uiState.draftTags = tags;
    uiState.draftBaseline = snapshotDraftBaseline();
    clearDiscardConfirm();
    renderDrawer();
    var inp = document.getElementById('drawerTitleInput');
    if (inp) inp.focus();
  }

  function openDetailDrawer(id) {
    var found = Store.findItemById(id);
    if (!found) return;
    uiState.drawerMode = 'detail';
    uiState.editingId = id;
    uiState.draftSection = found.section === 'done' ? 'pool' : found.section;
    uiState.draftPolish = Boolean(found.item.polish);
    uiState.draftDirty = Boolean(found.item.dirty);
    uiState.draftTitle = found.item.text;
    uiState.draftDetail = found.item.detail || '';
    uiState.draftTags = (found.item.tags || []).slice();
    uiState.draftBaseline = snapshotDraftBaseline();
    clearDiscardConfirm();
    renderDrawer();
  }

  function openArchiveDrawer() {
    uiState.drawerMode = 'archive';
    uiState.archiveQuery = '';
    uiState.draftBaseline = null;
    clearDiscardConfirm();
    renderDrawer();
  }

  function openRevertDrawer() {
    uiState.drawerMode = 'revert';
    uiState.selectedHistoryKey = null;
    uiState.draftBaseline = null;
    clearDiscardConfirm();
    renderDrawer();
    Store.loadVersionHistory();
  }

  function closeDrawer() {
    uiState.drawerMode = null;
    uiState.editingId = null;
    uiState.draftBaseline = null;
    clearDiscardConfirm();
    renderDrawer();
  }

  function requestCloseDrawer(onProceed) {
    if (!uiState.drawerMode) return true;
    if (isDrawerDraftDirty()) {
      uiState.confirmDiscardOpen = true;
      uiState.pendingDrawerAction = typeof onProceed === 'function' ? onProceed : null;
      renderDrawerFooter();
      return false;
    }
    if (typeof onProceed === 'function') onProceed();
    else closeDrawer();
    return true;
  }

  function renderDrawerFooter() {
    var footerEl = document.getElementById('drawerFooter');
    if (!footerEl) return;

    if (uiState.drawerMode !== 'create' && uiState.drawerMode !== 'detail') {
      footerEl.classList.remove('is-confirming');
      return;
    }

    if (uiState.confirmDiscardOpen) {
      footerEl.classList.add('is-confirming');
      footerEl.innerHTML =
        '<span class="drawer-discard-msg">有未保存修改</span>' +
        '<div style="display:flex;gap:6px;flex-shrink:0;">' +
          '<button type="button" class="btn-danger-ghost" data-action="drawer-confirm-discard">放弃</button>' +
          '<button type="button" class="btn-ghost" data-action="drawer-cancel-discard">继续编辑</button>' +
          '<button type="button" class="btn-primary" data-action="save-drawer">保存</button>' +
        '</div>';
      return;
    }

    footerEl.classList.remove('is-confirming');
    var isCreate = uiState.drawerMode === 'create';
    var existingFound = !isCreate ? Store.findItemById(uiState.editingId) : null;
    var isEditingDone = existingFound && existingFound.section === 'done';

    footerEl.innerHTML = isCreate
      ? '<div></div><div style="display:flex;gap:8px;">' +
          '<button type="button" class="btn-ghost" data-action="close-drawer">取消</button>' +
          '<button type="button" class="btn-primary" data-action="save-drawer">保存</button>' +
        '</div>'
      : '<div style="display:flex;gap:6px;">' +
          '<button type="button" class="btn-danger-ghost hold-btn" data-hold-action="drawer-delete" title="长按删除"><span>删除</span></button>' +
          '<button type="button" class="btn-outline" data-action="copy-idea" data-id="' + escHtml(uiState.editingId) + '" title="复制给 AI">📋 复制</button>' +
          (!isEditingDone
            ? '<button type="button" class="btn-outline" data-action="drawer-mark-done">✓ 完成</button>'
            : '<button type="button" class="btn-outline" data-action="drawer-reopen">恢复至 Next</button>') +
        '</div>' +
        '<button type="button" class="btn-primary" data-action="save-drawer">保存</button>';
  }

  function renderDedupHitsHtml(hits) {
    if (!hits || hits.length === 0) return '';
    return (
      '<div class="dedup-popover visible">' +
        '<div class="dedup-hint-label">相似条目</div>' +
        hits.map(function (h) {
          return '<button type="button" class="dedup-hit-item" data-action="jump-dedup" data-id="' + escHtml(h.id) + '">' +
            '<span>' + escHtml(h.text) + '</span>' +
            '<span class="dedup-sec-tag">' + escHtml(h.sectionLabel) + '</span>' +
          '</button>';
        }).join('') +
      '</div>'
    );
  }

  function renderDrawer() {
    var backdrop = document.getElementById('drawerBackdrop');
    var panel = document.getElementById('drawerPanel');
    var titleEl = document.getElementById('drawerHeaderTitle');
    var bodyEl = document.getElementById('drawerBody');
    var footerEl = document.getElementById('drawerFooter');
    if (!backdrop || !panel || !titleEl || !bodyEl || !footerEl) return;

    if (!uiState.drawerMode) {
      backdrop.classList.remove('open');
      panel.classList.remove('open');
      return;
    }

    backdrop.classList.add('open');
    panel.classList.add('open');
    var s = Store.state;

    if (uiState.drawerMode === 'create' || uiState.drawerMode === 'detail') {
      var isCreate = uiState.drawerMode === 'create';
      var existingFound = !isCreate ? Store.findItemById(uiState.editingId) : null;
      var isEditingDone = existingFound && existingFound.section === 'done';

      titleEl.textContent = isCreate ? '新建' : (isEditingDone ? '已完成' : '详情');

      var allTagNames = Store.collectAllTags().map(function (x) { return x.name; });
      uiState.draftTags.forEach(function (t) {
        if (allTagNames.indexOf(t) === -1) allTagNames.push(t);
      });

      var chkStats = MD.parseChecklistStats(uiState.draftDetail);
      var checklistHtml = '';
      if (chkStats) {
        checklistHtml =
          '<div>' +
            '<span class="field-label">子步骤 (' + chkStats.checked + '/' + chkStats.total + ')</span>' +
            '<div class="checklist-box">' +
              chkStats.items.map(function (ci) {
                return '<label class="chk-item' + (ci.checked ? ' done' : '') + '" data-action="toggle-chk-line" data-line="' + ci.lineIndex + '">' +
                  '<input type="checkbox" ' + (ci.checked ? 'checked' : '') + ' />' +
                  '<span>' + escHtml(ci.label) + '</span>' +
                '</label>';
              }).join('') +
            '</div>' +
          '</div>';
      }

      var dedupHits = Dedup.findSimilarIdeas(uiState.draftTitle, s.board, uiState.editingId, 4);

      var selectedTagsBar = uiState.draftTags.length > 0
        ? '<div class="tag-picker-wrap" style="margin-bottom:8px;">' +
            uiState.draftTags.map(function (t, idx) {
              if (idx === 0) {
                return '<button type="button" class="card-tag card-tag-primary ' + getPrimaryTagColorClass(t) + '" data-action="toggle-draft-tag" data-tag="' + escHtml(t) + '" title="主分组（点击移除）">#' + escHtml(t) + ' ×</button>';
              }
              return '<span style="display:inline-flex;align-items:center;gap:2px;">' +
                '<button type="button" class="card-tag" data-action="promote-draft-tag" data-tag="' + escHtml(t) + '" title="设为主分组">#' + escHtml(t) + '</button>' +
                '<button type="button" class="btn-ghost" style="height:20px;padding:0 4px;font-size:11px;" data-action="toggle-draft-tag" data-tag="' + escHtml(t) + '">×</button>' +
              '</span>';
            }).join('') +
          '</div>'
        : '';

      bodyEl.innerHTML =
        (!isEditingDone ? (
          '<div class="seg-row">' +
            '<div class="seg-group">' +
              '<button type="button" class="seg-btn' + (uiState.draftSection === 'todo' ? ' active' : '') + '" data-action="set-draft-sec" data-sec="todo">Now</button>' +
              '<button type="button" class="seg-btn' + (uiState.draftSection === 'pool' ? ' active' : '') + '" data-action="set-draft-sec" data-sec="pool">Next</button>' +
              '<button type="button" class="seg-btn' + (uiState.draftSection === 'ice' ? ' active' : '') + '" data-action="set-draft-sec" data-sec="ice">Later</button>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<button type="button" class="polish-toggle dirty-toggle' + (uiState.draftDirty ? ' active' : '') + '" data-action="toggle-draft-dirty">' +
                '<span class="dot-mini dot-dirty"></span>待排' +
              '</button>' +
              '<button type="button" class="polish-toggle' + (uiState.draftPolish ? ' active' : '') + '" data-action="toggle-draft-polish">' +
                '<span class="dot-mini dot-polish"></span>待润色' +
              '</button>' +
            '</div>' +
          '</div>'
        ) : '') +
        '<div>' +
          '<span class="field-label">标题</span>' +
          '<input id="drawerTitleInput" type="text" class="text-input" placeholder="标题 #标签" value="' + escHtml(uiState.draftTitle) + '" />' +
          '<div id="drawerDedupContainer">' + renderDedupHitsHtml(dedupHits) + '</div>' +
        '</div>' +
        checklistHtml +
        '<div>' +
          '<span class="field-label">详案</span>' +
          '<textarea id="drawerDetailInput" class="textarea-input" placeholder="详案...">' + escHtml(uiState.draftDetail) + '</textarea>' +
        '</div>' +
        '<div>' +
          '<span class="field-label">标签</span>' +
          selectedTagsBar +
          '<div class="tag-picker-wrap">' +
            allTagNames.map(function (t) {
              var sel = uiState.draftTags.indexOf(t) !== -1;
              return '<button type="button" class="tag-pick-pill' + (sel ? ' selected' : '') + '" data-action="toggle-draft-tag" data-tag="' + escHtml(t) + '">#' + escHtml(t) + '</button>';
            }).join('') +
            '<input id="drawerNewTagInput" type="text" class="inline-tag-input" placeholder="+ 新标签" />' +
          '</div>' +
        '</div>';

      renderDrawerFooter();
      bindDrawerEditorInputs();
      return;
    }

    footerEl.classList.remove('is-confirming');

    if (uiState.drawerMode === 'archive') {
      var doneList = s.board.done || [];
      titleEl.textContent = '已完成 (' + doneList.length + ')';

      var q = uiState.archiveQuery.trim().toLowerCase();
      var filteredDone = doneList.filter(function (it) {
        if (!q) return true;
        return (it.text + '\n' + (it.detail || '') + '\n' + (it.tags || []).join(' ')).toLowerCase().indexOf(q) !== -1;
      });

      var buckets = {};
      var bucketOrder = [];
      filteredDone.forEach(function (it) {
        var key = it.completedDate ? it.completedDate.slice(0, 7) : '早期';
        if (!buckets[key]) {
          buckets[key] = [];
          bucketOrder.push(key);
        }
        buckets[key].push(it);
      });

      var groupsHtml = bucketOrder.length === 0
        ? '<div class="empty-col-state">空</div>'
        : bucketOrder.map(function (mKey) {
            return '<div>' +
              '<div class="archive-month-header"><span>' + escHtml(mKey) + '</span><span>' + buckets[mKey].length + '</span></div>' +
              '<div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">' +
                buckets[mKey].map(function (it) {
                  return '<div class="archive-card">' +
                    '<div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline;">' +
                      '<span style="font-weight:500;font-size:13px;">' + escHtml(it.text) + '</span>' +
                      '<span class="count-muted">' + escHtml(it.completedDate || '') + '</span>' +
                    '</div>' +
                    (it.detail ? '<div class="card-summary">' + escHtml(MD.stripSummaryMarkdown(it.detail)) + '</div>' : '') +
                    '<div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;">' +
                      '<div style="display:flex;gap:4px;flex-wrap:wrap;">' +
                        (it.tags || []).map(function (t, i) { return renderTagBadge(t, i === 0); }).join('') +
                      '</div>' +
                      '<div style="display:flex;gap:4px;">' +
                        '<button type="button" class="btn-ghost" style="height:23px;font-size:11.5px;" data-action="move-sec" data-id="' + escHtml(it.id) + '" data-target="todo">Now</button>' +
                        '<button type="button" class="btn-ghost" style="height:23px;font-size:11.5px;" data-action="move-sec" data-id="' + escHtml(it.id) + '" data-target="pool">Next</button>' +
                        '<button type="button" class="btn-danger-ghost hold-btn" style="height:23px;font-size:11.5px;padding:0 6px;" data-hold-action="delete-idea" data-id="' + escHtml(it.id) + '" title="长按删除"><span>×</span></button>' +
                      '</div>' +
                    '</div>' +
                  '</div>';
                }).join('') +
              '</div>' +
            '</div>';
          }).join('');

      bodyEl.innerHTML =
        '<input id="archiveSearchInput" type="text" class="text-input" placeholder="搜索归档..." value="' + escHtml(uiState.archiveQuery) + '" />' +
        groupsHtml;

      footerEl.innerHTML =
        '<div></div>' +
        '<button type="button" class="btn-outline" data-action="export-md">导出 .md</button>';

      var archInp = document.getElementById('archiveSearchInput');
      if (archInp) {
        archInp.addEventListener('input', function () {
          uiState.archiveQuery = archInp.value;
          renderDrawer();
          var el = document.getElementById('archiveSearchInput');
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        });
      }
      return;
    }

    if (uiState.drawerMode === 'revert') {
      var ws = Store.getActiveWorkspace();
      titleEl.textContent = '版本历史 · ' + ws.path;

      var dirtyBanner = s.isDirty
        ? '<div class="dirty-revert-banner">' +
            '<div style="font-weight:600;font-size:12.5px;color:var(--amber-text);">存在未同步修改</div>' +
            '<button type="button" class="btn-outline hold-btn" style="flex-shrink:0;" data-hold-action="revert-unsynced" title="长按放弃"><span>放弃未同步</span></button>' +
          '</div>'
        : '';

      var combined = [];
      (s.remoteHistory || []).forEach(function (r) {
        combined.push({
          key: 'gh_' + r.sha,
          badge: r.shortSha,
          message: r.message,
          time: formatRelTime(r.dateIso),
          rawEntry: r
        });
      });
      (s.localHistory || []).forEach(function (loc, idx) {
        combined.push({
          key: 'loc_' + (loc.id || idx),
          badge: idx === 0 && !s.isDirty ? '基线' : '快照',
          message: loc.message,
          time: formatRelTime(loc.dateIso),
          rawEntry: loc
        });
      });

      var listHtml = s.isLoadingHistory
        ? '<div class="empty-col-state">加载中...</div>'
        : (combined.length === 0
            ? '<div class="empty-col-state">空</div>'
            : combined.map(function (h) {
                var isSel = uiState.selectedHistoryKey === h.key;
                var cachedMd = uiState.historyPreviewCache[h.key];
                var previewHtml = '';
                if (isSel) {
                  if (uiState.historyPreviewLoading && !cachedMd) {
                    previewHtml = '<div class="history-preview-box">加载中...</div>';
                  } else if (cachedMd) {
                    var parsedSnap = MD.parseMarkdown(cachedMd);
                    var sampleTitles = []
                      .concat(parsedSnap.todo.slice(0, 2), parsedSnap.pool.slice(0, 3))
                      .map(function (x) { return '· ' + escHtml(x.text); })
                      .join('<br/>');
                    previewHtml =
                      '<div class="history-preview-box">' +
                        '<div style="font-weight:500;color:var(--text-primary);margin-bottom:4px;">' +
                          'Now ' + parsedSnap.todo.length + ' · Next ' + parsedSnap.pool.length +
                          ' · Later ' + parsedSnap.ice.length + ' · 已完成 ' + parsedSnap.done.length +
                        '</div>' +
                        '<div>' + (sampleTitles || '空') + '</div>' +
                      '</div>' +
                      '<div style="display:flex;justify-content:flex-end;margin-top:6px;">' +
                        '<button type="button" class="btn-primary hold-btn hold-accent" data-hold-action="confirm-revert-version" data-hkey="' + escHtml(h.key) + '" data-hlabel="' + escHtml(h.badge + ' ' + h.time) + '" title="长按回退"><span>↺ 回退到此版本</span></button>' +
                      '</div>';
                  }
                }

                return '<div class="history-card' + (isSel ? ' selected' : '') + '">' +
                  '<div class="history-meta">' +
                    '<span style="font-family:var(--font-mono);color:var(--accent-text);">' + escHtml(h.badge) + '</span>' +
                    '<span>' + escHtml(h.time) + '</span>' +
                  '</div>' +
                  '<div style="font-size:12.5px;font-weight:500;">' + escHtml(h.message) + '</div>' +
                  '<div style="display:flex;justify-content:flex-end;">' +
                    '<button type="button" class="btn-ghost" style="height:24px;font-size:11.5px;" data-action="preview-history" data-hkey="' + escHtml(h.key) + '">' +
                      (isSel ? '收起' : '预览') +
                    '</button>' +
                  '</div>' +
                  previewHtml +
                '</div>';
              }).join(''));

      bodyEl.innerHTML = dirtyBanner + listHtml;
      footerEl.innerHTML =
        '<div></div>' +
        '<button type="button" class="btn-ghost" data-action="close-drawer">关闭</button>';

      uiState._combinedHistoryMap = {};
      combined.forEach(function (c) { uiState._combinedHistoryMap[c.key] = c.rawEntry; });
    }
  }

  function bindDrawerEditorInputs() {
    var titleInp = document.getElementById('drawerTitleInput');
    var detailInp = document.getElementById('drawerDetailInput');
    var tagInp = document.getElementById('drawerNewTagInput');

    if (titleInp) {
      titleInp.addEventListener('input', function () {
        uiState.draftTitle = titleInp.value;
        if (uiState.confirmDiscardOpen) {
          clearDiscardConfirm();
          renderDrawerFooter();
        }
        var hits = Dedup.findSimilarIdeas(uiState.draftTitle, Store.state.board, uiState.editingId, 4);
        var box = document.getElementById('drawerDedupContainer');
        if (box) box.innerHTML = renderDedupHitsHtml(hits);
      });
      titleInp.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          commitDrawerSave();
        }
      });
    }

    if (detailInp) {
      detailInp.addEventListener('input', function () {
        uiState.draftDetail = detailInp.value;
        if (uiState.confirmDiscardOpen) {
          clearDiscardConfirm();
          renderDrawerFooter();
        }
      });
      detailInp.addEventListener('keydown', function (e) {
        if (e.key === 'Tab') {
          e.preventDefault();
          var start = detailInp.selectionStart;
          var end = detailInp.selectionEnd;
          var val = detailInp.value;
          detailInp.value = val.slice(0, start) + '  ' + val.slice(end);
          detailInp.selectionStart = detailInp.selectionEnd = start + 2;
          uiState.draftDetail = detailInp.value;
          if (uiState.confirmDiscardOpen) {
            clearDiscardConfirm();
            renderDrawerFooter();
          }
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          commitDrawerSave();
        }
      });
    }

    if (tagInp) {
      tagInp.addEventListener('input', function () {
        if (uiState.confirmDiscardOpen) {
          clearDiscardConfirm();
          renderDrawerFooter();
        }
      });
      tagInp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var clean = tagInp.value.replace(/^#+/, '').trim();
          if (clean && uiState.draftTags.indexOf(clean) === -1) {
            uiState.draftTags.push(clean);
          }
          clearDiscardConfirm();
          tagInp.value = '';
          renderDrawer();
          var nextTagInp = document.getElementById('drawerNewTagInput');
          if (nextTagInp) nextTagInp.focus();
        }
      });
    }
  }

  function commitDrawerSave() {
    var nextAction = uiState.pendingDrawerAction;
    var rawTitle = uiState.draftTitle.trim();
    if (!rawTitle) {
      if (uiState.confirmDiscardOpen) {
        clearDiscardConfirm();
        renderDrawerFooter();
      }
      var inp = document.getElementById('drawerTitleInput');
      if (inp) inp.focus();
      return;
    }

    if (uiState.drawerMode === 'create') {
      Store.createIdea({
        section: uiState.draftSection,
        polish: uiState.draftPolish,
        dirty: uiState.draftDirty,
        text: rawTitle,
        detail: uiState.draftDetail,
        tags: uiState.draftTags
      });
    } else if (uiState.drawerMode === 'detail' && uiState.editingId) {
      var found = Store.findItemById(uiState.editingId);
      var targetSec = (found && found.section === 'done') ? 'done' : uiState.draftSection;
      var dirtyManuallyChanged = uiState.draftBaseline && uiState.draftDirty !== uiState.draftBaseline.dirty;
      Store.updateIdea(uiState.editingId, {
        section: targetSec,
        polish: uiState.draftPolish,
        dirty: dirtyManuallyChanged ? uiState.draftDirty : undefined,
        text: rawTitle,
        detail: uiState.draftDetail,
        tags: uiState.draftTags
      });
    }
    clearDiscardConfirm();
    if (typeof nextAction === 'function') nextAction();
    else closeDrawer();
  }

  /* ==================== 4. 居中模态框（冠军 PK / 组内 PK / 设置 / 标签 / 空间） ==================== */

  function getArenaList(s) {
    var sec = s.rightTab === 'ice' ? 'ice' : 'pool';
    var filterFn = function (it) { return matchesActiveFilters(it, s); };
    var groups = Store.getGroupedItems(sec, filterFn);

    if (uiState.arenaMode === 'champions') {
      return groups
        .filter(function (g) { return !g.isUngrouped && g.head; })
        .map(function (g) { return { groupKey: g.key, item: g.head, count: g.count }; });
    }
    var g = groups.find(function (x) { return x.key === uiState.arenaGroupKey; });
    if (!g) return [];
    return g.items.map(function (it) { return { groupKey: g.key, item: it }; });
  }

  function openArenaModal(mode, groupKey) {
    uiState.activeModal = 'arena';
    uiState.arenaMode = mode;
    uiState.arenaGroupKey = groupKey || Store.state.selectedGroup;
    var list = getArenaList(Store.state);
    uiState.arenaIndex = Math.max(0, list.length - 2);
    renderModal();
  }

  function openModal(kind) {
    uiState.activeModal = kind;
    renderModal();
  }

  function closeModal() {
    uiState.activeModal = null;
    renderModal();
  }

  function renderModal() {
    var backdrop = document.getElementById('modalBackdrop');
    var card = document.getElementById('modalCard');
    if (!backdrop || !card) return;

    if (!uiState.activeModal) {
      backdrop.classList.remove('open');
      return;
    }

    backdrop.classList.add('open');
    card.classList.toggle('arena-wide', uiState.activeModal === 'arena');
    var s = Store.state;

    if (uiState.activeModal === 'arena') {
      var list = getArenaList(s);
      var isChamp = uiState.arenaMode === 'champions';
      var titleText = isChamp
        ? '冠军 PK'
        : ('组内 PK · ' + (uiState.arenaGroupKey === Store.UNGROUPED_KEY ? '未分组' : ('#' + uiState.arenaGroupKey)));

      if (list.length < 2) {
        card.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;">' +
            '<span class="drawer-title">' + escHtml(titleText) + '</span>' +
            '<button type="button" class="btn-ghost" data-action="close-modal">✕</button>' +
          '</div>' +
          '<div class="empty-col-state">不足 2 项</div>' +
          '<div style="display:flex;justify-content:flex-end;"><button type="button" class="btn-primary" data-action="close-modal">关闭</button></div>';
        return;
      }

      if (uiState.arenaIndex < 0 || uiState.arenaIndex >= list.length - 1) {
        uiState.arenaIndex = list.length - 2;
      }
      var entryA = list[uiState.arenaIndex];
      var entryB = list[uiState.arenaIndex + 1];
      var itemA = entryA.item;
      var itemB = entryB.item;

      card.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            '<span class="drawer-title">' + escHtml(titleText) + '</span>' +
            '<span class="count-muted">#' + (uiState.arenaIndex + 1) + ' vs #' + (uiState.arenaIndex + 2) + '</span>' +
          '</div>' +
          '<button type="button" class="btn-ghost" data-action="close-modal">✕</button>' +
        '</div>' +
        '<div class="arena-grid">' +
          '<div class="arena-choice" data-action="arena-pick" data-winner="A" role="button" tabindex="0">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
              '<span class="count-muted">#' + (uiState.arenaIndex + 1) + ' ←</span>' +
              (isChamp ? '<button type="button" class="card-op-btn" data-action="arena-promote" data-id="' + escHtml(itemA.id) + '">→ Now</button>' : '') +
            '</div>' +
            '<span style="font-size:14px;font-weight:600;color:var(--text-primary);">' + escHtml(itemA.text) + '</span>' +
            (itemA.detail ? '<span class="card-summary">' + escHtml(MD.stripSummaryMarkdown(itemA.detail)) + '</span>' : '') +
            '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:auto;">' +
              (itemA.tags || []).map(function (t, i) { return renderTagBadge(t, i === 0); }).join('') +
            '</div>' +
          '</div>' +
          '<div class="arena-choice" data-action="arena-pick" data-winner="B" role="button" tabindex="0">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
              '<span class="count-muted">#' + (uiState.arenaIndex + 2) + ' →</span>' +
              (isChamp ? '<button type="button" class="card-op-btn" data-action="arena-promote" data-id="' + escHtml(itemB.id) + '">→ Now</button>' : '') +
            '</div>' +
            '<span style="font-size:14px;font-weight:600;color:var(--text-primary);">' + escHtml(itemB.text) + '</span>' +
            (itemB.detail ? '<span class="card-summary">' + escHtml(MD.stripSummaryMarkdown(itemB.detail)) + '</span>' : '') +
            '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:auto;">' +
              (itemB.tags || []).map(function (t, i) { return renderTagBadge(t, i === 0); }).join('') +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<button type="button" class="btn-ghost" data-action="arena-skip">跳过</button>' +
          '<button type="button" class="btn-primary" data-action="close-modal">完成</button>' +
        '</div>';
      return;
    }

    if (uiState.activeModal === 'settings') {
      var cfg = s.ghConfig;
      var ws = Store.getActiveWorkspace();
      card.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<span class="drawer-title">同步设置</span>' +
          '<button type="button" class="btn-ghost" data-action="close-modal">✕</button>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">' +
          '<div><span class="field-label">Owner</span><input id="cfgOwner" type="text" class="text-input" placeholder="owner" value="' + escHtml(cfg.owner) + '" /></div>' +
          '<div><span class="field-label">Repository</span><input id="cfgRepo" type="text" class="text-input" placeholder="repo-name" value="' + escHtml(cfg.repo) + '" /></div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:120px 1fr;gap:10px;">' +
          '<div><span class="field-label">Branch</span><input id="cfgBranch" type="text" class="text-input" placeholder="main" value="' + escHtml(cfg.branch) + '" /></div>' +
          '<div><span class="field-label">Token</span><input id="cfgToken" type="text" class="text-input token-masked" autocomplete="off" placeholder="github_pat_..." value="' + escHtml(cfg.token) + '" /></div>' +
        '</div>' +
        '<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;">' +
          '<input id="cfgAutoSync" type="checkbox" ' + (cfg.autoSync ? 'checked' : '') + ' />' +
          '<span>编辑后 5s 自动同步</span>' +
        '</label>' +
        '<div style="padding-top:6px;border-top:1px solid var(--border-hairline);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">' +
          '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="btn-outline" data-action="export-md">导出 ' + escHtml(ws.path) + '</button>' +
            '<label class="btn-outline" style="cursor:pointer;">导入 .md<input id="mdFileImportInput" type="file" accept=".md,.txt" style="display:none;" /></label>' +
          '</div>' +
          '<div style="display:flex;gap:8px;">' +
            '<button type="button" class="btn-ghost" data-action="close-modal">关闭</button>' +
            '<button type="button" class="btn-primary" data-action="save-gh-settings">保存并同步</button>' +
          '</div>' +
        '</div>';

      var fileInp = document.getElementById('mdFileImportInput');
      if (fileInp) {
        fileInp.addEventListener('change', function () {
          var f = fileInp.files && fileInp.files[0];
          if (!f) return;
          var reader = new FileReader();
          reader.onload = function () {
            Store.importMarkdownIntoCurrentWorkspace(String(reader.result || ''));
            closeModal();
          };
          reader.readAsText(f, 'utf-8');
        });
      }
      return;
    }

    if (uiState.activeModal === 'tags') {
      var tags = Store.collectAllTags();
      card.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<span class="drawer-title">标签</span>' +
          '<button type="button" class="btn-ghost" data-action="close-modal">✕</button>' +
        '</div>' +
        (tags.length === 0
          ? '<div class="empty-col-state">空</div>'
          : '<div style="display:flex;flex-direction:column;gap:7px;">' +
              tags.map(function (t, i) {
                return '<div style="display:flex;align-items:center;gap:8px;">' +
                  '<button type="button" class="btn-ghost" style="padding:0 6px;" data-action="move-tag-order" data-tag="' + escHtml(t.name) + '" data-dir="-1" ' + (i === 0 ? 'disabled' : '') + '>↑</button>' +
                  '<button type="button" class="btn-ghost" style="padding:0 6px;" data-action="move-tag-order" data-tag="' + escHtml(t.name) + '" data-dir="1" ' + (i === tags.length - 1 ? 'disabled' : '') + '>↓</button>' +
                  '<input type="text" class="text-input" style="height:29px;flex:1;" data-tag-rename-old="' + escHtml(t.name) + '" value="' + escHtml(t.name) + '" />' +
                  '<span class="count-muted" style="width:32px;text-align:right;">' + t.count + '</span>' +
                  '<button type="button" class="btn-outline" style="height:28px;" data-action="commit-tag-rename" data-old="' + escHtml(t.name) + '">改名</button>' +
                '</div>';
              }).join('') +
            '</div>') +
        '<div style="display:flex;justify-content:flex-end;"><button type="button" class="btn-primary" data-action="close-modal">完成</button></div>';
      return;
    }

    if (uiState.activeModal === 'workspaces') {
      card.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<span class="drawer-title">工作空间</span>' +
          '<button type="button" class="btn-ghost" data-action="close-modal">✕</button>' +
        '</div>' +
        '<div id="wsModalList" style="display:flex;flex-direction:column;gap:6px;">' +
          s.workspaces.map(function (ws) {
            var isCur = ws.id === s.activeWorkspaceId;
            return '<div class="archive-card ws-row" data-ws-row-id="' + escHtml(ws.id) + '" style="flex-direction:row;align-items:center;justify-content:space-between;gap:8px;">' +
              '<div style="display:flex;align-items:center;gap:6px;flex:1;min-width:0;">' +
                '<span class="ws-drag-handle" title="拖拽排序">⠿</span>' +
                '<input type="text" class="text-input" style="height:27px;flex:1;min-width:80px;" data-ws-rename-id="' + escHtml(ws.id) + '" value="' + escHtml(ws.name) + '" />' +
                '<span class="count-muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:130px;" title="' + escHtml(ws.path) + '">' + escHtml(ws.path) + '</span>' +
              '</div>' +
              '<div style="display:flex;gap:6px;flex-shrink:0;align-items:center;">' +
                '<button type="button" class="btn-outline" style="height:25px;" data-action="rename-ws" data-ws-id="' + escHtml(ws.id) + '">改名</button>' +
                (!isCur ? '<button type="button" class="btn-outline" style="height:25px;" data-action="switch-ws" data-ws-id="' + escHtml(ws.id) + '">切换</button>' : '<span class="count-muted">当前</span>') +
                (s.workspaces.length > 1 ? '<button type="button" class="btn-danger-ghost hold-btn" style="height:25px;padding:0 8px;" data-hold-action="remove-ws" data-ws-id="' + escHtml(ws.id) + '" title="长按移除"><span>移除</span></button>' : '') +
              '</div>' +
            '</div>';
          }).join('') +
        '</div>' +
        '<div style="padding-top:10px;border-top:1px solid var(--border-hairline);display:grid;grid-template-columns:1fr 1fr auto;gap:8px;align-items:end;">' +
          '<div><span class="field-label">名称</span><input id="newWsName" type="text" class="text-input" placeholder="如 工作区" /></div>' +
          '<div><span class="field-label">目录路径</span><input id="newWsPath" type="text" class="text-input" placeholder="如 tasks（留空同名）" /></div>' +
          '<button type="button" class="btn-primary" style="height:34px;" data-action="create-ws">＋ 新建</button>' +
        '</div>' +
        '<div id="newWsError" style="font-size:12px;color:var(--danger, #e5484d);min-height:16px;"></div>';

      bindWorkspaceListDrag();
    }
  }

  function bindWorkspaceListDrag() {
    var listEl = document.getElementById('wsModalList');
    if (!listEl) return;

    var drag = null;

    function clearIndicators() {
      listEl.querySelectorAll('.ws-row.drop-above, .ws-row.drop-below').forEach(function (el) {
        el.classList.remove('drop-above', 'drop-below');
      });
    }

    function cleanup() {
      if (!drag) return;
      if (drag.row) drag.row.classList.remove('dragging');
      clearIndicators();
      document.body.style.userSelect = '';
      drag = null;
    }

    listEl.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('input, button')) return;
      var row = e.target.closest('.ws-row');
      if (!row) return;

      e.preventDefault();
      try { listEl.setPointerCapture(e.pointerId); } catch (_) {}
      row.classList.add('dragging');
      document.body.style.userSelect = 'none';
      drag = {
        pointerId: e.pointerId,
        draggedId: row.getAttribute('data-ws-row-id'),
        row: row,
        targetId: null,
        insertBefore: true
      };
    });

    listEl.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.pointerId) return;
      e.preventDefault();
      clearIndicators();
      drag.targetId = null;

      var els = document.elementsFromPoint(e.clientX, e.clientY);
      for (var i = 0; i < els.length; i++) {
        var over = els[i].closest && els[i].closest('.ws-row');
        if (over && over.getAttribute('data-ws-row-id') !== drag.draggedId) {
          var rect = over.getBoundingClientRect();
          var above = e.clientY < rect.top + rect.height / 2;
          over.classList.add(above ? 'drop-above' : 'drop-below');
          drag.targetId = over.getAttribute('data-ws-row-id');
          drag.insertBefore = above;
          return;
        }
      }
    });

    listEl.addEventListener('pointerup', async function (e) {
      if (!drag || e.pointerId !== drag.pointerId) return;
      var dId = drag.draggedId;
      var tId = drag.targetId;
      var before = drag.insertBefore;
      cleanup();

      if (tId && tId !== dId) {
        var res = await Store.reorderWorkspace(dId, tId, before);
        if (uiState.activeModal === 'workspaces') {
          if (res && res.ok) {
            renderModal();
          } else {
            var errEl = document.getElementById('newWsError');
            if (errEl) errEl.textContent = (res && res.error) || '调整顺序失败';
          }
        }
      }
    });

    listEl.addEventListener('pointercancel', cleanup);
  }

  /* ==================== 5. 业务动作处理（点击 & 长按确认） ==================== */

  function copyIdeaForAi(id, triggerBtn) {
    var found = Store.findItemById(id);
    if (!found || !found.item) return;
    var it = found.item;
    var tagPrefix = (it.tags && it.tags.length)
      ? it.tags.map(function (t) { return '#' + t; }).join(' ') + ' '
      : '';
    var text = tagPrefix + it.text + (it.detail ? ('\n\n' + it.detail) : '');

    var done = function () {
      if (triggerBtn) {
        var orig = triggerBtn.innerHTML;
        triggerBtn.textContent = '✓ 已复制';
        setTimeout(function () {
          triggerBtn.innerHTML = orig;
        }, 1100);
      }
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {
        fallbackCopyText(text);
        done();
      });
    } else {
      fallbackCopyText(text);
      done();
    }
  }

  function fallbackCopyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
  }

  function downloadMarkdownFile() {
    var ws = Store.getActiveWorkspace();
    var md = Store.exportCurrentMarkdown();
    var blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    var dlName = ws.path || 'IDEAS.md';
    a.download = /\.md$/i.test(dlName) ? dlName : (dlName.replace(/\/+$/, '') + '.md');
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function advanceArenaAfterPick(winner) {
    var s = Store.state;
    var list = getArenaList(s);
    if (list.length < 2) {
      closeModal();
      return;
    }
    var idx = Math.max(0, Math.min(list.length - 2, uiState.arenaIndex));
    if (winner === 'B') {
      if (uiState.arenaMode === 'champions') {
        Store.swapGroupOrder(list[idx].groupKey, list[idx + 1].groupKey);
      } else {
        var sec = s.rightTab === 'ice' ? 'ice' : 'pool';
        Store.swapItemsById(sec, list[idx].item.id, list[idx + 1].item.id);
      }
    }
    uiState.arenaIndex = idx - 1;
    if (uiState.arenaIndex < 0) {
      var nextList = getArenaList(Store.state);
      uiState.arenaIndex = Math.max(0, nextList.length - 2);
    }
    renderModal();
  }

  async function executeHoldAction(action, btn) {
    if (action === 'delete-idea') {
      Store.deleteIdea(btn.getAttribute('data-id'));
      if (uiState.drawerMode === 'archive') renderDrawer();
    } else if (action === 'drawer-delete') {
      if (uiState.editingId) Store.deleteIdea(uiState.editingId);
      closeDrawer();
    } else if (action === 'remove-ws') {
      await Store.removeWorkspace(btn.getAttribute('data-ws-id'));
      renderModal();
    } else if (action === 'revert-unsynced') {
      Store.revertUnsyncedChanges();
      renderDrawer();
    } else if (action === 'move-sec') {
      Store.moveIdeaSection(btn.getAttribute('data-id'), btn.getAttribute('data-target'));
      if (uiState.drawerMode === 'archive') renderDrawer();
    } else if (action === 'copy-idea') {
      copyIdeaForAi(btn.getAttribute('data-id'), btn);
    } else if (action === 'mark-done') {
      Store.moveIdeaSection(btn.getAttribute('data-id'), 'done');
      if (uiState.drawerMode === 'archive') renderDrawer();
    } else if (action === 'confirm-revert-version') {
      var keyToRestore = btn.getAttribute('data-hkey');
      var labelToRestore = btn.getAttribute('data-hlabel') || '历史版本';
      var mdToRestore = uiState.historyPreviewCache[keyToRestore];
      if (mdToRestore) {
        await Store.revertToSnapshotMarkdown(mdToRestore, labelToRestore);
        closeDrawer();
      }
    }
  }

  async function handleActionClick(action, btn, event) {
    if (action === 'switch-ws') {
      Store.switchWorkspace(btn.getAttribute('data-ws-id'));
      if (uiState.activeModal === 'workspaces') renderModal();
    } else if (action === 'open-ws-modal') {
      openModal('workspaces');
    } else if (action === 'rename-ws') {
      var rWsId = btn.getAttribute('data-ws-id');
      var rInp = document.querySelector('[data-ws-rename-id="' + rWsId + '"]');
      var rErrEl = document.getElementById('newWsError');
      if (!rInp || !rInp.value.trim()) {
        if (rErrEl) rErrEl.textContent = '请输入工作空间名称';
        if (rInp) rInp.focus();
        return;
      }
      btn.disabled = true;
      if (rErrEl) rErrEl.textContent = '';
      var renameRes = await Store.renameWorkspace(rWsId, rInp.value.trim());
      btn.disabled = false;
      if (renameRes && renameRes.ok) {
        renderModal();
      } else if (rErrEl) {
        rErrEl.textContent = (renameRes && renameRes.error) || '改名失败';
      }
    } else if (action === 'create-ws') {
      var nameInp = document.getElementById('newWsName');
      var pathInp = document.getElementById('newWsPath');
      var errEl = document.getElementById('newWsError');
      if (!nameInp || !nameInp.value.trim()) {
        if (errEl) errEl.textContent = '请输入工作空间名称';
        if (nameInp) nameInp.focus();
        return;
      }
      btn.disabled = true;
      if (errEl) errEl.textContent = '';
      var createRes = await Store.addWorkspace(nameInp.value.trim(), pathInp ? pathInp.value.trim() : '');
      btn.disabled = false;
      if (createRes && createRes.ok) {
        closeModal();
      } else if (errEl) {
        errEl.textContent = (createRes && createRes.error) || '新建失败';
      }
    } else if (action === 'clear-filters') {
      Store.clearAllFilters();
    } else if (action === 'toggle-polish-filter') {
      Store.togglePolishFilter();
    } else if (action === 'filter-tag') {
      var tag = btn.getAttribute('data-tag');
      var multi = Boolean(event.ctrlKey || event.metaKey || event.shiftKey);
      Store.toggleTagFilter(tag, multi);
    } else if (action === 'open-tag-modal') {
      openModal('tags');
    } else if (action === 'move-tag-order') {
      Store.moveTagOrder(btn.getAttribute('data-tag'), Number(btn.getAttribute('data-dir')));
      renderModal();
    } else if (action === 'commit-tag-rename') {
      var oldName = btn.getAttribute('data-old');
      var inp = document.querySelector('[data-tag-rename-old="' + oldName + '"]');
      if (inp && inp.value.trim()) {
        Store.renameTagGlobally(oldName, inp.value.trim());
        renderModal();
      }
    } else if (action === 'switch-right-tab') {
      var tab = btn.getAttribute('data-tab');
      Store.setRightTab(tab);
    } else if (action === 'mobile-back-groups') {
      Store.setSelectedGroup(Store.state.selectedGroup, false);
    } else if (action === 'open-champion-pk') {
      openArenaModal('champions', null);
    } else if (action === 'open-group-pk') {
      openArenaModal('group', Store.state.selectedGroup);
    } else if (action === 'mark-group-clean') {
      var cleanSec = Store.state.rightTab === 'ice' ? 'ice' : 'pool';
      if (Store.state.selectedGroup) {
        Store.setGroupDirty(cleanSec, Store.state.selectedGroup, false);
      }
    } else if (action === 'mark-group-dirty') {
      var dirtySec = Store.state.rightTab === 'ice' ? 'ice' : 'pool';
      if (Store.state.selectedGroup) {
        Store.setGroupDirty(dirtySec, Store.state.selectedGroup, true);
      }
    } else if (action === 'toggle-draft-dirty') {
      uiState.draftDirty = !uiState.draftDirty;
      clearDiscardConfirm();
      renderDrawer();
    } else if (action === 'toggle-col-quick') {
      var col = btn.getAttribute('data-col');
      uiState.openQuickAddCols[col] = !uiState.openQuickAddCols[col];
      renderBoard(Store.state);
      if (uiState.openQuickAddCols[col]) {
        var qInp = document.getElementById('quickinput-' + col);
        if (qInp) qInp.focus();
      }
    } else if (action === 'copy-idea') {
      copyIdeaForAi(btn.getAttribute('data-id'), btn);
    } else if (action === 'mark-done') {
      Store.moveIdeaSection(btn.getAttribute('data-id'), 'done');
      if (uiState.drawerMode === 'archive') renderDrawer();
    } else if (action === 'move-sec') {
      Store.moveIdeaSection(btn.getAttribute('data-id'), btn.getAttribute('data-target'));
      if (uiState.drawerMode === 'archive') renderDrawer();
    } else if (action === 'edit-rank') {
      uiState.inlineRankEditId = btn.getAttribute('data-id');
      uiState.inlineRankEditContext = {
        section: btn.getAttribute('data-sec'),
        groupKey: btn.getAttribute('data-group')
      };
      renderBoard(Store.state);
    } else if (action === 'close-drawer') {
      requestCloseDrawer();
    } else if (action === 'drawer-confirm-discard') {
      var nextAfterDiscard = uiState.pendingDrawerAction;
      clearDiscardConfirm();
      if (typeof nextAfterDiscard === 'function') nextAfterDiscard();
      else closeDrawer();
    } else if (action === 'drawer-cancel-discard') {
      clearDiscardConfirm();
      renderDrawerFooter();
    } else if (action === 'save-drawer') {
      commitDrawerSave();
    } else if (action === 'set-draft-sec') {
      uiState.draftSection = btn.getAttribute('data-sec');
      clearDiscardConfirm();
      renderDrawer();
    } else if (action === 'toggle-draft-polish') {
      uiState.draftPolish = !uiState.draftPolish;
      clearDiscardConfirm();
      renderDrawer();
    } else if (action === 'toggle-draft-tag') {
      var tName = btn.getAttribute('data-tag');
      var idx = uiState.draftTags.indexOf(tName);
      if (idx === -1) uiState.draftTags.push(tName);
      else uiState.draftTags.splice(idx, 1);
      clearDiscardConfirm();
      renderDrawer();
    } else if (action === 'promote-draft-tag') {
      var pTag = btn.getAttribute('data-tag');
      var rest = uiState.draftTags.filter(function (x) { return x !== pTag; });
      uiState.draftTags = [pTag].concat(rest);
      clearDiscardConfirm();
      renderDrawer();
    } else if (action === 'toggle-chk-line') {
      event.preventDefault();
      var lineIdx = Number(btn.getAttribute('data-line'));
      uiState.draftDetail = MD.toggleChecklistLine(uiState.draftDetail, lineIdx);
      if (uiState.drawerMode === 'detail' && uiState.editingId) {
        Store.updateIdea(uiState.editingId, { detail: uiState.draftDetail });
        if (uiState.draftBaseline) uiState.draftBaseline.detail = uiState.draftDetail;
      }
      renderDrawer();
    } else if (action === 'drawer-mark-done') {
      if (uiState.editingId) Store.moveIdeaSection(uiState.editingId, 'done');
      closeDrawer();
    } else if (action === 'drawer-reopen') {
      if (uiState.editingId) Store.moveIdeaSection(uiState.editingId, 'pool');
      closeDrawer();
    } else if (action === 'jump-dedup') {
      var jumpId = btn.getAttribute('data-id');
      if (uiState.drawerMode === 'create' || uiState.drawerMode === 'detail') {
        requestCloseDrawer(function () { openDetailDrawer(jumpId); });
      } else {
        openDetailDrawer(jumpId);
      }
    } else if (action === 'preview-history') {
      var hkey = btn.getAttribute('data-hkey');
      if (uiState.selectedHistoryKey === hkey) {
        uiState.selectedHistoryKey = null;
        renderDrawer();
        return;
      }
      uiState.selectedHistoryKey = hkey;
      if (!uiState.historyPreviewCache[hkey] && uiState._combinedHistoryMap && uiState._combinedHistoryMap[hkey]) {
        uiState.historyPreviewLoading = true;
        renderDrawer();
        try {
          var mdSnap = await Store.fetchHistoryEntryMarkdown(uiState._combinedHistoryMap[hkey]);
          uiState.historyPreviewCache[hkey] = mdSnap;
        } catch (_) {
          uiState.historyPreviewCache[hkey] = '';
        }
        uiState.historyPreviewLoading = false;
      }
      renderDrawer();
    } else if (action === 'close-modal') {
      closeModal();
    } else if (action === 'arena-pick') {
      advanceArenaAfterPick(btn.getAttribute('data-winner'));
    } else if (action === 'arena-promote') {
      Store.moveIdeaSection(btn.getAttribute('data-id'), 'todo');
      renderModal();
    } else if (action === 'arena-skip') {
      advanceArenaAfterPick('A');
    } else if (action === 'save-gh-settings') {
      Store.updateGitHubConfig({
        owner: (document.getElementById('cfgOwner') || {}).value,
        repo: (document.getElementById('cfgRepo') || {}).value,
        branch: (document.getElementById('cfgBranch') || {}).value,
        token: (document.getElementById('cfgToken') || {}).value,
        autoSync: Boolean((document.getElementById('cfgAutoSync') || {}).checked)
      });
      closeModal();
      if (Store.hasGitHubCredentials()) Store.syncNow(false);
    } else if (action === 'export-md') {
      downloadMarkdownFile();
    }
  }

  /* ==================== 6. 长按蓄力确认（危险操作，零原生弹窗） ==================== */

  function bindHoldActions() {
    var activeHold = null;

    function cancelHold() {
      if (!activeHold) return;
      clearTimeout(activeHold.timer);
      var btn = activeHold.btn;
      btn.classList.remove('holding');
      activeHold = null;
    }

    document.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      var btn = e.target.closest('[data-hold-action]');
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      cancelHold();

      void btn.offsetWidth;
      btn.classList.add('holding');

      var action = btn.getAttribute('data-hold-action');
      activeHold = {
        btn: btn,
        pointerId: e.pointerId,
        fired: false,
        timer: setTimeout(function () {
          if (!activeHold) return;
          activeHold.fired = true;
          btn.classList.remove('holding');
          uiState.suppressClickUntil = Date.now() + 300;
          var targetBtn = btn;
          activeHold = null;
          executeHoldAction(action, targetBtn);
        }, ACTION_HOLD_MS)
      };
    });

    document.addEventListener('pointerup', function () {
      if (activeHold) cancelHold();
    });
    document.addEventListener('pointercancel', function () {
      if (activeHold) cancelHold();
    });
    document.addEventListener('pointerleave', function (e) {
      if (activeHold && e.target === activeHold.btn) cancelHold();
    }, true);
  }

  /* ==================== 7. 长按蓄力拖拽（420ms 进度条 + 落位线 + 落位收束） ==================== */

  function bindLongPressDrag() {
    var boardEl = document.getElementById('kanbanBoard');
    if (!boardEl) return;

    var drag = null;

    function clearDropTargets() {
      boardEl.querySelectorAll('.drop-above, .drop-below, .drag-over-col, .drop-into-group, .drop-into-tab').forEach(function (el) {
        el.classList.remove('drop-above', 'drop-below', 'drag-over-col', 'drop-into-group', 'drop-into-tab');
      });
    }

    function cleanupDrag() {
      if (!drag) return;
      if (drag.armTimer) clearTimeout(drag.armTimer);
      if (drag.el) {
        drag.el.classList.remove('drag-charging', 'dragging');
      }
      if (drag.ghost && drag.ghost.parentNode) {
        drag.ghost.parentNode.removeChild(drag.ghost);
      }
      clearDropTargets();
      document.body.style.userSelect = '';
      drag = null;
    }

    function activateDrag() {
      if (!drag || drag.active) return;
      drag.active = true;
      drag.el.classList.remove('drag-charging');
      drag.el.classList.add('dragging');
      document.body.style.userSelect = 'none';
      if (navigator.vibrate) {
        try { navigator.vibrate(25); } catch (_) {}
      }

      var rect = drag.el.getBoundingClientRect();
      var ghost = drag.el.cloneNode(true);
      ghost.classList.remove('dragging', 'drag-charging');
      ghost.classList.add('drag-ghost');
      ghost.style.width = rect.width + 'px';
      ghost.style.left = (drag.lastX - drag.offsetX) + 'px';
      ghost.style.top = (drag.lastY - drag.offsetY) + 'px';
      document.body.appendChild(ghost);
      drag.ghost = ghost;
    }

    function updateDropTarget(clientX, clientY) {
      clearDropTargets();
      drag.dropTarget = null;

      var els = document.elementsFromPoint(clientX, clientY);
      if (drag.kind === 'group') {
        for (var i = 0; i < els.length; i++) {
          var gCard = els[i].closest && els[i].closest('.group-card');
          if (gCard && !gCard.classList.contains('drag-ghost') && gCard.getAttribute('data-group-key') !== drag.groupKey) {
            var targetKey = gCard.getAttribute('data-group-key');
            if (targetKey === Store.UNGROUPED_KEY) return;
            var rect = gCard.getBoundingClientRect();
            var above = clientY < rect.top + rect.height / 2;
            gCard.classList.add(above ? 'drop-above' : 'drop-below');
            drag.dropTarget = { type: 'group-reorder', targetKey: targetKey, insertBefore: above };
            return;
          }
        }
        return;
      }

      // 卡片拖拽：支持组内排序、进行中排序、拖入其他分组、拖入进行中、拖入候选/搁置 Tab
      for (var j = 0; j < els.length; j++) {
        var node = els[j];
        if (!node || !node.closest) continue;

        var tabBtn = node.closest('[data-action="switch-right-tab"]');
        if (tabBtn) {
          var tabSec = tabBtn.getAttribute('data-tab');
          if (tabSec !== drag.fromSec) {
            tabBtn.classList.add('drop-into-tab');
            drag.dropTarget = { type: 'tab', targetSec: tabSec };
            return;
          }
        }

        var gTarget = node.closest('.group-card');
        if (gTarget && !gTarget.classList.contains('drag-ghost')) {
          var gKey = gTarget.getAttribute('data-group-key');
          var gSec = gTarget.getAttribute('data-group-sec');
          if (gSec !== drag.fromSec || gKey !== drag.fromGroup) {
            gTarget.classList.add('drop-into-group');
            drag.dropTarget = { type: 'group-move', targetSec: gSec, targetGroup: gKey };
            return;
          }
        }

        var overCard = node.closest('.idea-card');
        if (overCard && !overCard.classList.contains('drag-ghost')) {
          var oId = overCard.getAttribute('data-card-id');
          if (oId === drag.cardId) return;
          var oSec = overCard.getAttribute('data-card-sec');
          var oGroup = overCard.getAttribute('data-card-group');
          var oRect = overCard.getBoundingClientRect();
          var isAbove = clientY < oRect.top + oRect.height / 2;
          overCard.classList.add(isAbove ? 'drop-above' : 'drop-below');
          drag.dropTarget = { type: 'card', targetId: oId, targetSec: oSec, targetGroup: oGroup, insertBefore: isAbove };
          return;
        }

        var detailPane = node.closest('#groupDetailPane');
        if (detailPane) {
          var detailSec = Store.state.rightTab === 'ice' ? 'ice' : 'pool';
          var detailGroup = Store.state.selectedGroup;
          if (detailSec !== drag.fromSec || (detailGroup && detailGroup !== drag.fromGroup)) {
            detailPane.classList.add('drag-over-col');
            drag.dropTarget = detailGroup
              ? { type: 'group-move', targetSec: detailSec, targetGroup: detailGroup }
              : { type: 'col-end', targetSec: detailSec };
            return;
          }
          if (node.closest('#list-group-items')) {
            detailPane.classList.add('drag-over-col');
            drag.dropTarget = { type: 'col-end', targetSec: detailSec };
            return;
          }
        }

        var todoCol = node.closest('#col-todo');
        if (todoCol) {
          todoCol.classList.add('drag-over-col');
          drag.dropTarget = { type: 'col-end', targetSec: 'todo' };
          return;
        }
      }
    }

    function commitDrop() {
      var target = drag.dropTarget;
      if (!target) return;

      if (drag.kind === 'group' && target.type === 'group-reorder') {
        uiState.lastSettledSelector = '.group-card[data-group-key="' + drag.groupKey.replace(/"/g, '\\"') + '"]';
        Store.reorderGroup(drag.groupSec, drag.groupKey, target.targetKey, target.insertBefore);
        return;
      }

      if (drag.kind === 'item') {
        var cardSel = '.idea-card[data-card-id="' + drag.cardId + '"]';
        uiState.lastSettledSelector = cardSel;

        if (target.type === 'tab') {
          Store.moveIdeaSection(drag.cardId, target.targetSec, 0);
        } else if (target.type === 'group-move') {
          Store.moveIdeaToGroup(drag.cardId, target.targetSec, target.targetGroup);
        } else if (target.type === 'col-end') {
          var endIdx = (Store.state.board[target.targetSec] || []).length;
          Store.moveIdeaSection(drag.cardId, target.targetSec, endIdx);
        } else if (target.type === 'card') {
          if (drag.fromSec === target.targetSec) {
            Store.reorderItemInGroup(target.targetSec, drag.cardId, target.targetId, target.insertBefore);
          } else {
            var destArr = Store.state.board[target.targetSec] || [];
            var tIdx = destArr.findIndex(function (x) { return x.id === target.targetId; });
            var insertAt = tIdx === -1 ? 0 : (target.insertBefore ? tIdx : tIdx + 1);
            Store.moveIdeaSection(drag.cardId, target.targetSec, insertAt);
          }
        }
      }
    }

    boardEl.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('button, input, textarea, [data-action], [data-hold-action]')) return;

      var targetEl = e.target.closest('[data-drag-kind]');
      if (!targetEl) return;

      var kind = targetEl.getAttribute('data-drag-kind');
      if (kind === 'group' && targetEl.getAttribute('data-group-key') === Store.UNGROUPED_KEY) return;

      cleanupDrag();

      var rect = targetEl.getBoundingClientRect();
      var isMouse = e.pointerType === 'mouse';
      if (!isMouse) {
        targetEl.style.setProperty('--drag-hold-ms', DRAG_HOLD_TOUCH_MS + 'ms');
        targetEl.classList.add('drag-charging');
      }

      drag = {
        kind: kind,
        isMouse: isMouse,
        el: targetEl,
        cardId: targetEl.getAttribute('data-card-id'),
        fromSec: targetEl.getAttribute('data-card-sec'),
        fromGroup: targetEl.getAttribute('data-card-group'),
        groupKey: targetEl.getAttribute('data-group-key'),
        groupSec: targetEl.getAttribute('data-group-sec'),
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
        active: false,
        ghost: null,
        dropTarget: null,
        armTimer: isMouse ? null : setTimeout(activateDrag, DRAG_HOLD_TOUCH_MS)
      };
    });

    document.addEventListener('pointermove', function (e) {
      if (!drag) return;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;

      if (!drag.active) {
        var dx = e.clientX - drag.startX;
        var dy = e.clientY - drag.startY;
        var distSq = dx * dx + dy * dy;
        if (drag.isMouse) {
          if (distSq >= DRAG_MOVE_THRESHOLD_PX * DRAG_MOVE_THRESHOLD_PX) {
            activateDrag();
          } else {
            return;
          }
        } else {
          if (distSq > DRAG_MOVE_CANCEL_PX * DRAG_MOVE_CANCEL_PX) {
            cleanupDrag();
          }
          return;
        }
      }

      e.preventDefault();
      if (drag.ghost) {
        drag.ghost.style.left = (e.clientX - drag.offsetX) + 'px';
        drag.ghost.style.top = (e.clientY - drag.offsetY) + 'px';
      }
      updateDropTarget(e.clientX, e.clientY);
    }, { passive: false });

    document.addEventListener('pointerup', function () {
      if (!drag) return;
      if (drag.active) {
        uiState.suppressClickUntil = Date.now() + 260;
        commitDrop();
      }
      cleanupDrag();
    });

    document.addEventListener('pointercancel', cleanupDrag);
    document.addEventListener('wheel', function () {
      if (drag && !drag.active) cleanupDrag();
    }, { passive: true });
  }

  /* ==================== 8. 静态控件、快捷键与全局事件 ==================== */

  function bindQuickInput(colKey, getTargetSec, getDefaultPrimaryTag) {
    var qInp = document.getElementById('quickinput-' + colKey);
    var qDedup = document.getElementById('quickdedup-' + colKey);
    if (!qInp) return;

    qInp.addEventListener('input', function () {
      var hits = Dedup.findSimilarIdeas(qInp.value, Store.state.board, null, 3);
      if (qDedup) qDedup.innerHTML = renderDedupHitsHtml(hits);
    });

    qInp.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        qInp.value = '';
        if (qDedup) qDedup.innerHTML = '';
        uiState.openQuickAddCols[colKey] = false;
        renderBoard(Store.state);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        var val = qInp.value.trim();
        var sec = getTargetSec();
        var defTag = getDefaultPrimaryTag ? getDefaultPrimaryTag() : null;
        if (e.ctrlKey || e.metaKey) {
          qInp.value = '';
          if (qDedup) qDedup.innerHTML = '';
          openCreateDrawer(sec, val, defTag);
          return;
        }
        if (!val) return;
        var parsed = MD.extractInlineTags(val);
        var tags = parsed.tags.slice();
        if (defTag && defTag !== Store.UNGROUPED_KEY && tags.indexOf(defTag) === -1) {
          tags.unshift(defTag);
        }
        Store.createIdea({
          section: sec,
          polish: Boolean(e.shiftKey),
          text: parsed.text || val,
          detail: '',
          tags: tags
        });
        qInp.value = '';
        if (qDedup) qDedup.innerHTML = '';
        qInp.focus();
      }
    });
  }

  function commitInlineRank(rankInp) {
    var id = rankInp.getAttribute('data-rank-input-id');
    var targetRank = parseInt(rankInp.value, 10);
    var ctx = uiState.inlineRankEditContext;
    uiState.inlineRankEditId = null;
    uiState.inlineRankEditContext = null;

    if (!isNaN(targetRank) && targetRank >= 1) {
      if (ctx && ctx.section && ctx.section !== 'todo' && ctx.groupKey) {
        Store.jumpItemRankInGroup(ctx.section, ctx.groupKey, id, targetRank);
      } else {
        Store.jumpIdeaRank(id, targetRank);
      }
    } else {
      renderBoard(Store.state);
    }
  }

  function bindStaticControls() {
    document.getElementById('btnNewIdea').addEventListener('click', function () {
      openCreateDrawer(Store.state.rightTab || 'pool', '', Store.state.selectedGroup);
    });
    document.getElementById('btnOpenArchive').addEventListener('click', openArchiveDrawer);
    document.getElementById('btnSyncNow').addEventListener('click', function () {
      if (!Store.hasGitHubCredentials() && !Store.state.isDirty) openModal('settings');
      else Store.syncNow(false);
    });
    document.getElementById('btnOpenRevert').addEventListener('click', openRevertDrawer);
    document.getElementById('btnToggleTheme').addEventListener('click', function () { Store.toggleTheme(); });
    document.getElementById('btnOpenSettings').addEventListener('click', function () { openModal('settings'); });
    document.getElementById('btnMobileFabNew').addEventListener('click', function () {
      var sec = Store.state.mobileActiveSection === 'todo' ? 'todo' : (Store.state.rightTab || 'pool');
      openCreateDrawer(sec, '', sec === 'todo' ? null : Store.state.selectedGroup);
    });

    document.getElementById('drawerBackdrop').addEventListener('click', function () { requestCloseDrawer(); });
    document.getElementById('btnDrawerCloseX').addEventListener('click', function () { requestCloseDrawer(); });
    window.addEventListener('beforeunload', function (e) {
      if (isDrawerDraftDirty()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    document.getElementById('btnUndoNow').addEventListener('click', function () {
      Store.performUndo();
      if (uiState.drawerMode) renderDrawer();
    });
    document.getElementById('btnUndoDismiss').addEventListener('click', function () { Store.dismissUndoToast(); });

    var searchInp = document.getElementById('searchInput');
    searchInp.addEventListener('input', function () {
      Store.state.searchQuery = searchInp.value;
      lastBoardSignature = '';
      fullRender(Store.state);
    });
    document.getElementById('btnClearSearch').addEventListener('click', function () {
      searchInp.value = '';
      Store.state.searchQuery = '';
      lastBoardSignature = '';
      fullRender(Store.state);
    });

    document.querySelectorAll('.mobile-sec-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var sec = btn.getAttribute('data-mob-sec') || 'pool';
        Store.state.mobileActiveSection = sec;
        if (sec === 'pool' || sec === 'ice') {
          Store.state.rightTab = sec;
          Store.state.mobileDrillIn = false;
        }
        lastBoardSignature = '';
        fullRender(Store.state);
      });
    });

    bindQuickInput('todo', function () { return 'todo'; }, null);
    bindQuickInput('right', function () { return Store.state.rightTab || 'pool'; }, null);
    bindQuickInput('group', function () { return Store.state.rightTab || 'pool'; }, function () { return Store.state.selectedGroup; });

    document.addEventListener('click', function (e) {
      if (Date.now() < uiState.suppressClickUntil) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }

      if (e.target.closest('[data-hold-action]')) {
        e.stopPropagation();
        return;
      }

      var actionBtn = e.target.closest('[data-action]');
      if (actionBtn) {
        e.stopPropagation();
        handleActionClick(actionBtn.getAttribute('data-action'), actionBtn, e);
        return;
      }

      if (e.target.closest('.rank-inline-input')) {
        e.stopPropagation();
        return;
      }

      var groupCard = e.target.closest('.group-card');
      if (groupCard) {
        var gKey = groupCard.getAttribute('data-group-key');
        var isMobile = window.matchMedia('(max-width: 860px)').matches;
        Store.setSelectedGroup(gKey, isMobile);
        return;
      }

      var cardEl = e.target.closest('.idea-card');
      if (cardEl) {
        openDetailDrawer(cardEl.getAttribute('data-card-id'));
      }
    });

    document.addEventListener('keydown', function (e) {
      var rankInp = e.target.closest && e.target.closest('[data-rank-input-id]');
      if (rankInp) {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitInlineRank(rankInp);
        } else if (e.key === 'Escape') {
          uiState.inlineRankEditId = null;
          uiState.inlineRankEditContext = null;
          renderBoard(Store.state);
        }
        return;
      }

      var inEditable = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inEditable) {
        e.preventDefault();
        if (Store.performUndo() && uiState.drawerMode) renderDrawer();
        return;
      }

      if (e.key === 'Escape') {
        if (uiState.activeModal) { closeModal(); return; }
        if (uiState.drawerMode) {
          if (uiState.confirmDiscardOpen) {
            clearDiscardConfirm();
            renderDrawerFooter();
          } else {
            requestCloseDrawer();
          }
          return;
        }
        if (document.activeElement === searchInp && searchInp.value) {
          searchInp.value = '';
          Store.state.searchQuery = '';
          lastBoardSignature = '';
          fullRender(Store.state);
          searchInp.blur();
        }
        return;
      }

      if (uiState.activeModal === 'arena' && !inEditable) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); advanceArenaAfterPick('A'); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); advanceArenaAfterPick('B'); }
        return;
      }

      if (!inEditable && !uiState.activeModal && !uiState.drawerMode) {
        if (e.key.toLowerCase() === 'n') {
          e.preventDefault();
          openCreateDrawer(Store.state.rightTab || 'pool', '', Store.state.selectedGroup);
        } else if (e.key === '/') {
          e.preventDefault();
          searchInp.focus();
        }
      }
    });

    document.addEventListener('focusout', function (e) {
      var rankInp = e.target && e.target.closest && e.target.closest('[data-rank-input-id]');
      if (rankInp && uiState.inlineRankEditId) {
        commitInlineRank(rankInp);
      }
    });

    bindHoldActions();
    bindLongPressDrag();
  }

  function fullRender(s) {
    renderLightweightChrome(s);

    var sig = JSON.stringify([
      s.activeWorkspaceId,
      s.workspaces,
      s.board,
      s.searchQuery,
      s.filterPolishOnly,
      s.selectedTags,
      s.rightTab,
      s.selectedGroup,
      s.mobileActiveSection,
      s.mobileDrillIn,
      uiState.inlineRankEditId
    ]);

    if (sig !== lastBoardSignature) {
      lastBoardSignature = sig;
      renderWorkspacesStrip(s);
      renderFilterChips(s);
      renderBoard(s);
    }

    if (uiState.drawerMode === 'revert') {
      renderDrawer();
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindStaticControls();
    Store.subscribe(fullRender);
    Store.init();
  });

  root.IdeaPool = root.IdeaPool || {};
  root.IdeaPool.UI = {
    openCreateDrawer: openCreateDrawer,
    openDetailDrawer: openDetailDrawer,
    openRevertDrawer: openRevertDrawer
  };
})(window);
