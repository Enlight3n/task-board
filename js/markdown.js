/* 灵光库 v2 · js/markdown.js
 * 增强型四区 Markdown 双向编解码器（单向无缝升级：100% 兼容读取老版 v1 IDEAS.md，保存时写入跨端标签序 meta、完成日期 YYYY-MM-DD 与改名防冲突短锚点 ^id）
 */
(function (root) {
  'use strict';

  var SECTIONS = ['todo', 'pool', 'ice', 'done'];

  function genShortId() {
    return Math.random().toString(36).slice(2, 5) + Date.now().toString(36).slice(-3);
  }

  function extractAnchor(line) {
    var m = line.match(/\s*<!--\s*\^([a-zA-Z0-9_-]+)\s*-->\s*$/);
    if (!m) return { line: line, id: null };
    return {
      line: line.slice(0, m.index).trimEnd(),
      id: m[1]
    };
  }

  function extractInlineTags(rawText) {
    var tags = [];
    var cleaned = rawText.replace(/(^|\s)#([^\s#\[\]]+)/g, function (_, lead, tag) {
      var t = tag.trim();
      if (t && tags.indexOf(t) === -1) tags.push(t);
      return lead;
    });
    return {
      text: cleaned.replace(/\s{2,}/g, ' ').trim(),
      tags: tags
    };
  }

  function normalizeItem(item, forceSection) {
    var sec = forceSection || 'pool';
    var inline = extractInlineTags(String(item.text || '').trim());
    var mergedTags = [];
    (item.tags || []).concat(inline.tags).forEach(function (t) {
      var clean = String(t || '').replace(/^#+/, '').trim();
      if (clean && mergedTags.indexOf(clean) === -1) mergedTags.push(clean);
    });

    var detail = String(item.detail || '')
      .replace(/\r\n/g, '\n')
      .replace(/\n+$/g, '');

    return {
      id: item.id || genShortId(),
      text: inline.text || '未命名条目',
      detail: detail,
      done: sec === 'done' ? true : Boolean(item.done),
      polish: sec === 'done' ? false : Boolean(item.polish),
      dirty: sec === 'done' ? false : Boolean(item.dirty),
      completedDate: sec === 'done' ? (item.completedDate || '') : '',
      tags: mergedTags
    };
  }

  function detectSectionHeader(line) {
    var h = line.replace(/^#+\s*/, '').trim();
    if (/短期待办|第一区|进行中|\bNow\b/i.test(h)) return 'todo';
    if (/灵光池|第二区|候选池|待规划|\bNext\b/i.test(h)) return 'pool';
    if (/冷宫|冰柜|墓地|第三区|已搁置|暂缓|\bLater\b/i.test(h)) return 'ice';
    if (/已完成|归档|第四区/.test(h)) return 'done';
    return null;
  }

  function parseMarkdown(mdText) {
    var state = {
      tagOrder: [],
      todo: [],
      pool: [],
      ice: [],
      done: []
    };

    if (!mdText || !String(mdText).trim()) {
      return state;
    }

    var lines = String(mdText).replace(/\r\n/g, '\n').split('\n');
    var currentSection = 'pool';
    var currentItem = null;
    var detailBuffer = [];

    function flushCurrent() {
      if (!currentItem) return;
      while (detailBuffer.length > 0 && detailBuffer[detailBuffer.length - 1].trim() === '') {
        detailBuffer.pop();
      }
      currentItem.detail = detailBuffer.join('\n');
      var targetSec = currentItem._targetSec;
      delete currentItem._targetSec;
      state[targetSec].push(normalizeItem(currentItem, targetSec));
      currentItem = null;
      detailBuffer = [];
    }

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      var trimmed = raw.trim();

      if (i < 5 && /^<!--\s*meta:\s*tags=([^>]+)-->/.test(trimmed)) {
        var metaMatch = trimmed.match(/^<!--\s*meta:\s*tags=([^>]+)-->/);
        if (metaMatch && metaMatch[1]) {
          state.tagOrder = metaMatch[1]
            .split(',')
            .map(function (s) { return s.trim(); })
            .filter(Boolean);
        }
        continue;
      }

      if (/^#{1,3}\s+/.test(trimmed)) {
        var nextSec = detectSectionHeader(trimmed);
        if (nextSec) {
          flushCurrent();
          currentSection = nextSec;
        }
        continue;
      }

      if (!currentItem && (trimmed === '' || /^>\s*/.test(trimmed) || /^<!--/.test(trimmed))) {
        continue;
      }

      if (/^-\s+/.test(raw)) {
        flushCurrent();
        var body = raw.replace(/^-\s+/, '');
        var anchored = extractAnchor(body);
        body = anchored.line;

        var isDoneBox = false;
        var isPolish = false;
        var isDirty = false;
        var completedDate = '';

        var keepParsingPrefix = true;
        while (keepParsingPrefix) {
          keepParsingPrefix = false;
          var cbMatch = body.match(/^\[([xX ])\]\s*/);
          if (cbMatch) {
            if (cbMatch[1].toLowerCase() === 'x') isDoneBox = true;
            body = body.slice(cbMatch[0].length);
            keepParsingPrefix = true;
          }
          var polMatch = body.match(/^\[(待润色|润色)\]\s*/);
          if (polMatch) {
            isPolish = true;
            body = body.slice(polMatch[0].length);
            keepParsingPrefix = true;
          }
          var dirtyMatch = body.match(/^\[(待排|脏)\]\s*/);
          if (dirtyMatch) {
            isDirty = true;
            body = body.slice(dirtyMatch[0].length);
            keepParsingPrefix = true;
          }
        }

        var dateMatch = body.match(/^(\d{4}-\d{2}-\d{2})\s+/);
        if (dateMatch && (currentSection === 'done' || isDoneBox)) {
          completedDate = dateMatch[1];
          body = body.slice(dateMatch[0].length);
        }

        var extracted = extractInlineTags(body);
        var effectiveSec = isDoneBox ? 'done' : currentSection;

        currentItem = {
          id: anchored.id || genShortId(),
          text: extracted.text,
          tags: extracted.tags,
          done: effectiveSec === 'done',
          polish: isPolish,
          dirty: isDirty,
          completedDate: completedDate,
          _targetSec: effectiveSec
        };
        continue;
      }

      if (currentItem) {
        if (/^(  |\t)/.test(raw)) {
          detailBuffer.push(raw.replace(/^(  |\t)/, ''));
        } else if (trimmed === '') {
          if (detailBuffer.length > 0) detailBuffer.push('');
        } else if (!/^>\s*/.test(trimmed)) {
          detailBuffer.push(raw);
        }
      }
    }

    flushCurrent();
    return state;
  }

  function formatItemLines(item, sec) {
    var parts = ['-'];
    if (sec === 'todo') {
      parts.push('[ ]');
    } else if (sec === 'done') {
      parts.push('[x]');
      if (item.completedDate) parts.push(item.completedDate);
    }

    if (item.polish && sec !== 'done') {
      parts.push('[待润色]');
    }

    if (item.dirty && sec !== 'done') {
      parts.push('[待排]');
    }

    (item.tags || []).forEach(function (t) {
      parts.push('#' + t);
    });

    parts.push(item.text.trim());
    if (item.id) {
      parts.push('<!-- ^' + item.id + ' -->');
    }

    var out = [parts.join(' ')];
    if (item.detail && item.detail.trim()) {
      item.detail.replace(/\r\n/g, '\n').split('\n').forEach(function (dLine) {
        out.push(dLine.trim() === '' ? '' : '  ' + dLine);
      });
    }
    return out.join('\n');
  }

  function toMarkdown(data) {
    var chunks = [];
    if (data.tagOrder && data.tagOrder.length > 0) {
      chunks.push('<!-- meta: tags=' + data.tagOrder.join(',') + ' -->');
      chunks.push('');
    }

    var headers = [
      { key: 'todo', title: '# Now' },
      { key: 'pool', title: '# Next' },
      { key: 'ice', title: '# Later' },
      { key: 'done', title: '# 【第四区：已完成（归档备查与防重复）】' }
    ];

    headers.forEach(function (h) {
      chunks.push(h.title);
      (data[h.key] || []).forEach(function (item) {
        chunks.push(formatItemLines(item, h.key));
      });
      chunks.push('');
    });

    return chunks.join('\n').trim() + '\n';
  }

  function parseChecklistStats(detail) {
    if (!detail) return null;
    var lines = detail.split('\n');
    var total = 0;
    var checked = 0;
    var items = [];
    lines.forEach(function (line, idx) {
      var m = line.match(/^\s*-\s*\[([xX ])\]\s+(.*)$/);
      if (m) {
        total++;
        var isDone = m[1].toLowerCase() === 'x';
        if (isDone) checked++;
        items.push({ lineIndex: idx, checked: isDone, label: m[2] });
      }
    });
    return total > 0 ? { total: total, checked: checked, items: items } : null;
  }

  function toggleChecklistLine(detail, lineIndex) {
    var lines = String(detail || '').split('\n');
    if (lineIndex < 0 || lineIndex >= lines.length) return detail;
    lines[lineIndex] = lines[lineIndex].replace(/^(\s*-\s*\[)([xX ])(\]\s+)/, function (_, a, state, c) {
      return a + (state.toLowerCase() === 'x' ? ' ' : 'x') + c;
    });
    return lines.join('\n');
  }

  function stripSummaryMarkdown(detail) {
    if (!detail) return '';
    return detail
      .split('\n')
      .map(function (l) {
        return l
          .replace(/^\s*-\s*\[[xX ]\]\s+/, '· ')
          .replace(/^\s*[-*]\s+/, '· ')
          .trim();
      })
      .filter(Boolean)
      .slice(0, 2)
      .join('\n');
  }

  root.IdeaPool = root.IdeaPool || {};
  root.IdeaPool.Markdown = {
    SECTIONS: SECTIONS,
    genShortId: genShortId,
    extractInlineTags: extractInlineTags,
    normalizeItem: normalizeItem,
    parseMarkdown: parseMarkdown,
    toMarkdown: toMarkdown,
    parseChecklistStats: parseChecklistStats,
    toggleChecklistLine: toggleChecklistLine,
    stripSummaryMarkdown: stripSummaryMarkdown
  };
})(window);
