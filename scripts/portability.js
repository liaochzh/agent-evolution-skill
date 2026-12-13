const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Storage } = require('./storage');
const {
  TARGET_VERSION,
  parseArgs,
  flagNumber,
  nowIso,
  redact,
  recordEvent,
  raw
} = require('./shared');

const KINDS = ['lessons', 'rules', 'errors', 'insights'];

function deepRedact(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(deepRedact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepRedact(item)]));
  }
  return value;
}

function projectName() {
  try {
    return path.basename(Storage.getProjectRoot());
  } catch {
    return 'unknown';
  }
}

function renderMarkdown(bundle) {
  const lines = [];
  lines.push(`# Agent 经验导出`);
  lines.push('');
  lines.push(`- 项目: ${bundle.source.project}`);
  lines.push(`- 时间: ${bundle.exported_at}`);
  lines.push(`- 版本: ${bundle.version}`);
  lines.push('');

  if (Object.keys(bundle.rules).length > 0) {
    lines.push('## 规则');
    for (const [id, rule] of Object.entries(bundle.rules)) {
      lines.push(`- [${id}] ${rule.description} (w=${Number(rule.weight || 0).toFixed(2)})`);
    }
    lines.push('');
  }

  if (Object.keys(bundle.lessons).length > 0) {
    lines.push('## 经验');
    for (const [id, lesson] of Object.entries(bundle.lessons)) {
      lines.push(`- [${id}] 当 ${lesson.trigger} → ${lesson.action} (c=${Number(lesson.confidence || 0).toFixed(2)}, domain=${lesson.domain || 'general'})`);
    }
    lines.push('');
  }

  if (Object.keys(bundle.errors).length > 0) {
    lines.push('## 错误档案');
    for (const [id, error] of Object.entries(bundle.errors)) {
      lines.push(`- [${id}] ${error.title}: 根因 ${error.root_cause}；方案 ${error.solution}；预防 ${error.prevention}`);
    }
    lines.push('');
  }

  if (Object.keys(bundle.insights).length > 0) {
    lines.push('## 洞察');
    for (const [id, insight] of Object.entries(bundle.insights)) {
      lines.push(`- [${id}] ${insight.problem} → ${insight.solution}（模式：${insight.pattern}）`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function register(registry, storage) {
  const ON_CONFLICT_MODES = ['skip', 'rename', 'overwrite'];

  // 指纹只取「内容」字段；created_at / updated_at / confidence / evidence / last_used / helpful / harmful 等易变字段不参与比较
  const FINGERPRINT_FIELDS = {
    lessons: ['trigger', 'action', 'domain'],
    rules: ['description'],
    errors: ['title', 'root_cause', 'solution', 'prevention'],
    insights: ['problem', 'pattern', 'solution']
  };

  function contentFingerprint(kind, record) {
    const parts = (FINGERPRINT_FIELDS[kind] || []).map(field => {
      const value = record ? record[field] : undefined;
      if ((value === undefined || value === null) && field === 'domain') return 'general';
      return value === undefined || value === null ? '' : String(value).trim();
    });
    return crypto.createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
  }

  function isImportable(kind, incoming) {
    if (!incoming || typeof incoming !== 'object') return false;
    if (kind === 'rules') return typeof incoming.description === 'string';
    return true;
  }

  /**
   * lesson 落库统一入口：普通新增、rename、overwrite 共用，避免三套逻辑漂移。
   * existing 非空表示覆盖写：保留 created_at 与使用计数，evidence 追加 import-overwrite。
   */
  function buildImportedLesson(state, incoming, { cap, sourceProject, existing = null }) {
    const cfg = state.config.lifecycle;
    const now = nowIso();
    const confidence = Math.min(Number(incoming.confidence || 0.5), cap);
    const rounded = Math.round(confidence * 100) / 100;
    const base = existing || {};
    const incomingEvidence = Array.isArray(incoming.evidence) ? incoming.evidence.slice(-5) : [];
    const evidence = existing
      ? [
        ...(Array.isArray(existing.evidence) ? existing.evidence.slice(-5) : []),
        { type: 'import-overwrite', note: `from ${sourceProject}`, at: now }
      ]
      : [
        ...incomingEvidence,
        { type: 'import', note: `from ${sourceProject}`, at: now }
      ];
    return {
      ...incoming,
      confidence: rounded,
      status: rounded >= cfg.activateConfidence ? 'active' : 'pending',
      scope: base.scope || 'project',
      helpful: Number.isFinite(base.helpful) ? base.helpful : 0,
      harmful: Number.isFinite(base.harmful) ? base.harmful : 0,
      evidence,
      last_used: base.last_used || null,
      created_at: base.created_at || incoming.created_at || now,
      updated_at: now
    };
  }

  function buildImportedRule(incoming, { sourceProject, existing = null }) {
    if (existing) {
      return {
        ...existing,
        description: incoming.description,
        source: `imported:${sourceProject}`
      };
    }
    return {
      description: incoming.description,
      source: `imported:${sourceProject}`,
      weight: 1,
      executions: 0,
      violations: 0,
      createdAt: nowIso()
    };
  }

  function buildImportedRecord(incoming, { existing = null }) {
    const now = nowIso();
    return {
      ...incoming,
      created_at: (existing && existing.created_at) || incoming.created_at || now,
      updated_at: now
    };
  }

  function applyImportedRecord(state, kind, id, incoming, context) {
    if (kind === 'lessons') {
      state.lessons[id] = buildImportedLesson(state, incoming, context);
    } else if (kind === 'rules') {
      state.rules[id] = buildImportedRule(incoming, context);
    } else {
      state[kind][id] = buildImportedRecord(incoming, context);
    }
  }

  /** rename 目标：`<原id>-<指纹前6位>`；撞车再追加 -2 / -3；若撞到的记录内容相同则视为已导入 */
  function allocateRenamedId(state, kind, originalId, fingerprint) {
    const base = `${originalId}-${fingerprint.slice(0, 6)}`;
    let candidate = base;
    let attempt = 1;
    for (;;) {
      const existing = state[kind][candidate];
      if (!existing) return { id: candidate, duplicate: false };
      if (contentFingerprint(kind, existing) === fingerprint) return { id: candidate, duplicate: true };
      attempt += 1;
      candidate = `${base}-${attempt}`;
    }
  }

  registry['export'] = (...args) => {
    const { flags } = parseArgs(args);
    const kind = flags.kind || 'all';
    if (kind !== 'all' && !KINDS.includes(kind)) {
      throw new Error(`Invalid kind: ${kind}. Use one of: all, ${KINDS.join(', ')}`);
    }
    const format = flags.format || 'json';
    if (format !== 'json' && format !== 'md') {
      throw new Error(`Invalid format: ${format}. Use json or md`);
    }
    const shouldRedact = flags.redact !== false;

    const state = storage.load();
    const selected = kind === 'all' ? KINDS : [kind];
    const bundle = {
      bundle: 'agent-evolution',
      version: TARGET_VERSION,
      exported_at: nowIso(),
      source: { project: projectName() },
      lessons: {},
      rules: {},
      errors: {},
      insights: {}
    };
    for (const key of selected) {
      Object.assign(bundle[key], state[key] || {});
    }

    const payload = shouldRedact ? deepRedact(bundle) : bundle;
    const content = format === 'md' ? renderMarkdown(payload) : JSON.stringify(payload, null, 2);

    if (flags.out) {
      const outPath = path.resolve(String(flags.out));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, content, 'utf8');
      return {
        success: true,
        path: outPath,
        format,
        redacted: shouldRedact,
        counts: Object.fromEntries(selected.map(key => [key, Object.keys(bundle[key]).length]))
      };
    }

    return raw(content);
  };

  registry['import'] = (...args) => {
    const { positional, flags } = parseArgs(args);
    const filePath = positional[0];
    if (!filePath) {
      throw new Error('Missing bundle path. Usage: import <bundle.json> [--dry-run] [--cap 0.6] [--on-conflict skip|rename|overwrite]');
    }

    let bundle;
    try {
      bundle = JSON.parse(fs.readFileSync(String(filePath), 'utf8'));
    } catch (e) {
      throw new Error(`Cannot read bundle ${filePath}: ${e.message}`);
    }
    if (!bundle || bundle.bundle !== 'agent-evolution') {
      throw new Error('Not an agent-evolution bundle (missing "bundle": "agent-evolution")');
    }

    const dryRun = flags['dry-run'] === true;
    const noCap = flags.cap === false;
    const cap = noCap
      ? 1
      : Math.min(1, Math.max(0, flagNumber(flags.cap, 0.6)));
    const rawOnConflict = flags['on-conflict'];
    const onConflict = rawOnConflict === undefined || rawOnConflict === true
      ? 'rename'
      : String(rawOnConflict);
    if (!ON_CONFLICT_MODES.includes(onConflict)) {
      throw new Error(`Invalid --on-conflict: ${onConflict}. Use one of: ${ON_CONFLICT_MODES.join(', ')}`);
    }
    const sourceProject = bundle.source?.project || 'unknown';

    const state = storage.load();
    const added = { lessons: [], rules: [], errors: [], insights: [] };
    const conflicts = { lessons: [], rules: [], errors: [], insights: [] };
    const skipped = { lessons: [], rules: [], errors: [], insights: [] };
    const renamed = [];
    const overwritten = [];
    const context = { cap, sourceProject };

    for (const kind of KINDS) {
      const incomingMap = bundle[kind];
      if (!incomingMap || typeof incomingMap !== 'object') continue;
      for (const id of Object.keys(incomingMap)) {
        const incoming = incomingMap[id];
        if (!isImportable(kind, incoming)) continue;
        const fingerprint = contentFingerprint(kind, incoming);
        const existing = state[kind][id];

        if (!existing) {
          applyImportedRecord(state, kind, id, incoming, { ...context, existing: null });
          added[kind].push(id);
          continue;
        }

        // 同 id 同内容：重复导入，幂等跳过
        if (contentFingerprint(kind, existing) === fingerprint) {
          skipped[kind].push(id);
          continue;
        }

        conflicts[kind].push(id);
        if (onConflict === 'skip') {
          skipped[kind].push(id);
          continue;
        }
        if (onConflict === 'overwrite') {
          applyImportedRecord(state, kind, id, incoming, { ...context, existing });
          overwritten.push({ kind, id });
          continue;
        }

        const target = allocateRenamedId(state, kind, id, fingerprint);
        if (target.duplicate) {
          skipped[kind].push(id);
          continue;
        }
        applyImportedRecord(state, kind, target.id, incoming, { ...context, existing: null });
        added[kind].push(target.id);
        renamed.push({ kind, from: id, to: target.id });
      }
    }

    if (!dryRun) {
      const summary = KINDS.map(key => `${key}:${added[key].length}`).join(' ');
      const skippedCount = KINDS.reduce((sum, key) => sum + skipped[key].length, 0);
      recordEvent(
        state,
        'import',
        path.basename(String(filePath)),
        `${summary} renamed:${renamed.length} overwritten:${overwritten.length} skipped:${skippedCount}`
      );
      storage.save(state);
    }

    return {
      success: true,
      dryRun,
      cap,
      sourceProject,
      onConflict,
      added,
      conflicts,
      skipped,
      renamed,
      overwritten,
      addedCount: KINDS.reduce((sum, key) => sum + added[key].length, 0)
    };
  };

  registry['prune'] = (...args) => {
    const { flags } = parseArgs(args);
    const days = flagNumber(flags.days, 90);
    const pendingDays = flagNumber(flags['pending-days'], 30);
    const apply = flags.apply === true;
    const useGlobal = flags.global === true;
    const target = useGlobal ? new Storage(Storage.getGlobalStatePath()) : storage;
    const state = target.load();
    const now = Date.now();
    const olderThan = (value, spanDays) => {
      const ts = new Date(value || 0).getTime();
      return Number.isFinite(ts) && ts > 0 && (now - ts) > spanDays * 86400000;
    };

    const candidateLessons = [];
    for (const [id, lesson] of Object.entries(state.lessons)) {
      const staleRetired = lesson.status === 'retired' && olderThan(lesson.updated_at, days);
      const stalePending = lesson.status === 'pending'
        && lesson.confidence < 0.4
        && olderThan(lesson.updated_at, pendingDays);
      if (staleRetired || stalePending) {
        candidateLessons.push({ id, status: lesson.status, confidence: lesson.confidence });
      }
    }

    const candidatePatterns = Object.entries(state.patterns)
      .filter(([, pattern]) => olderThan(pattern.last_seen, days))
      .map(([id]) => id);

    if (apply) {
      candidateLessons.forEach(({ id }) => delete state.lessons[id]);
      candidatePatterns.forEach(id => delete state.patterns[id]);
      recordEvent(state, 'prune', null, `lessons:${candidateLessons.length} patterns:${candidatePatterns.length}`);
      target.save(state);
    }

    return {
      success: true,
      scope: useGlobal ? 'global' : 'project',
      apply,
      dryRun: !apply,
      thresholds: { days, pendingDays },
      lessons: candidateLessons,
      patterns: candidatePatterns
    };
  };
}

module.exports = { register };
