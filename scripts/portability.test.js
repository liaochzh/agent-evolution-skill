const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { register: registerLesson } = require('./lesson');
const { register: registerTracker } = require('./tracker');
const { register: registerLearner } = require('./learner');
const { register: registerInsight } = require('./insight');
const { register: registerPortability } = require('./portability');
const { Storage } = require('./storage');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-evolution-portability-'));
const STATE_A = path.join(TMP_DIR, 'a.json');
const STATE_B = path.join(TMP_DIR, 'b.json');
const BUNDLE = path.join(TMP_DIR, 'bundle.json');

function makeRegistry(statePath) {
  const storage = new Storage(statePath);
  const registry = {};
  registerLesson(registry, storage);
  registerTracker(registry, storage);
  registerLearner(registry, storage);
  registerInsight(registry, storage);
  registerPortability(registry, storage);
  return { storage, registry };
}

function writeBundle(overrides = {}) {
  const bundle = {
    bundle: 'agent-evolution',
    version: '9.9.9',
    exported_at: new Date().toISOString(),
    source: { project: 'other-project' },
    lessons: {},
    rules: {},
    errors: {},
    insights: {},
    ...overrides
  };
  fs.writeFileSync(BUNDLE, JSON.stringify(bundle, null, 2));
}

describe('portability', () => {
  let a;

  beforeEach(() => {
    a = makeRegistry(STATE_A);
    a.registry['lesson-add']('L-001', '修改共享代码', '先 grep 调用方', '--confidence', '0.9', '--domain', 'workflow');
    a.registry['add-rule']('r1', '禁止猜测', 'AGENTS.md');
    a.registry['error-add']('ERR-001', '联系 user@example.com', 'token=abcdef123456', '轮换 token', '定期检查');
    a.registry['insight-add']('INS-001', '发布失败', '认证模式', '多位置搜索');
  });

  afterEach(() => {
    for (const file of [STATE_A, STATE_B, BUNDLE]) {
      try { fs.unlinkSync(file); } catch (_) {}
    }
  });

  it('export writes a redacted JSON bundle', () => {
    const result = a.registry['export']('--out', BUNDLE);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.redacted, true);

    const raw = fs.readFileSync(BUNDLE, 'utf8');
    assert.ok(raw.includes('"bundle": "agent-evolution"'));
    assert.ok(!raw.includes('user@example.com'));
    assert.ok(!raw.includes('abcdef123456'));
    assert.ok(raw.includes('L-001'));
  });

  it('export --format md renders a playbook', () => {
    const result = a.registry['export']('--format', 'md', '--kind', 'lessons');
    assert.ok(result.__raw.includes('## 经验'));
    assert.ok(result.__raw.includes('L-001'));
    assert.ok(!result.__raw.includes('## 规则'));
  });

  it('import merges into a fresh store with a confidence cap', () => {
    a.registry['export']('--out', BUNDLE, '--no-redact');
    const b = makeRegistry(STATE_B);

    const result = b.registry['import'](BUNDLE);
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.added.lessons, ['L-001']);
    assert.strictEqual(result.cap, 0.6);
    assert.strictEqual(result.onConflict, 'rename');

    const saved = b.storage.load();
    assert.strictEqual(saved.lessons['L-001'].confidence, 0.6);
    assert.strictEqual(saved.lessons['L-001'].status, 'active');
    assert.ok(saved.rules['r1'].source.startsWith('imported:'));
  });

  it('import --no-cap keeps the original confidence', () => {
    a.registry['export']('--out', BUNDLE, '--no-redact');
    const b = makeRegistry(STATE_B);
    b.registry['import'](BUNDLE, '--no-cap');
    assert.strictEqual(b.storage.load().lessons['L-001'].confidence, 0.9);
  });

  it('re-importing the same bundle is idempotent (same id, same content → skipped)', () => {
    a.registry['export']('--out', BUNDLE, '--no-redact');
    const b = makeRegistry(STATE_B);

    const first = b.registry['import'](BUNDLE);
    assert.strictEqual(first.addedCount, 4);
    assert.deepStrictEqual(first.renamed, []);
    const before = b.storage.load();

    const second = b.registry['import'](BUNDLE);
    assert.strictEqual(second.addedCount, 0);
    assert.deepStrictEqual(second.skipped.lessons, ['L-001']);
    assert.deepStrictEqual(second.skipped.rules, ['r1']);
    assert.deepStrictEqual(second.skipped.errors, ['ERR-001']);
    assert.deepStrictEqual(second.skipped.insights, ['INS-001']);
    assert.deepStrictEqual(second.conflicts.lessons, []);
    assert.deepStrictEqual(second.renamed, []);
    assert.deepStrictEqual(second.overwritten, []);

    const after = b.storage.load();
    for (const kind of ['lessons', 'rules', 'errors', 'insights']) {
      assert.strictEqual(Object.keys(after[kind]).length, Object.keys(before[kind]).length);
    }
  });

  it('import renames same-id different-content lessons by default', () => {
    writeBundle({
      lessons: {
        'L-001': {
          trigger: '另一个项目的触发',
          action: '另一套动作',
          domain: 'workflow',
          confidence: 0.9,
          created_at: '2020-01-01T00:00:00.000Z'
        }
      }
    });

    const result = a.registry['import'](BUNDLE);
    assert.strictEqual(result.onConflict, 'rename');
    assert.deepStrictEqual(result.conflicts.lessons, ['L-001']);
    assert.deepStrictEqual(result.skipped.lessons, []);
    assert.strictEqual(result.renamed.length, 1);
    assert.strictEqual(result.renamed[0].kind, 'lessons');
    assert.strictEqual(result.renamed[0].from, 'L-001');

    const newId = result.renamed[0].to;
    assert.match(newId, /^L-001-[0-9a-f]{6}$/);
    assert.deepStrictEqual(result.added.lessons, [newId]);

    const saved = a.storage.load();
    assert.strictEqual(saved.lessons['L-001'].trigger, '修改共享代码');
    assert.strictEqual(saved.lessons[newId].trigger, '另一个项目的触发');
    assert.strictEqual(saved.lessons[newId].action, '另一套动作');

    // 同一 bundle 再导一次：新 id 同内容 ⇒ 幂等跳过，不再增殖
    const again = a.registry['import'](BUNDLE);
    assert.strictEqual(again.addedCount, 0);
    assert.deepStrictEqual(again.renamed, []);
    assert.deepStrictEqual(again.skipped.lessons, ['L-001']);
    assert.strictEqual(Object.keys(a.storage.load().lessons).length, 2);
  });

  it('import rename appends -2 when the hashed id is taken by different content', () => {
    const incoming = {
      trigger: '另一个项目的触发',
      action: '另一套动作',
      domain: 'workflow',
      confidence: 0.9
    };
    writeBundle({ lessons: { 'L-001': incoming } });

    const first = a.registry['import'](BUNDLE);
    const renamedId = first.renamed[0].to;

    const state = a.storage.load();
    state.lessons[renamedId].trigger = '被别人改过';
    a.storage.save(state);

    const second = a.registry['import'](BUNDLE);
    assert.strictEqual(second.renamed.length, 1);
    assert.strictEqual(second.renamed[0].to, `${renamedId}-2`);
    assert.strictEqual(a.storage.load().lessons[`${renamedId}-2`].trigger, '另一个项目的触发');
  });

  it('import --on-conflict skip keeps the existing record', () => {
    writeBundle({
      lessons: {
        'L-001': { trigger: '另一个项目的触发', action: '另一套动作', domain: 'workflow', confidence: 0.9 }
      }
    });

    const result = a.registry['import'](BUNDLE, '--on-conflict', 'skip');
    assert.strictEqual(result.onConflict, 'skip');
    assert.strictEqual(result.addedCount, 0);
    assert.deepStrictEqual(result.conflicts.lessons, ['L-001']);
    assert.deepStrictEqual(result.skipped.lessons, ['L-001']);
    assert.deepStrictEqual(result.renamed, []);
    assert.deepStrictEqual(result.overwritten, []);

    const saved = a.storage.load();
    assert.strictEqual(Object.keys(saved.lessons).length, 1);
    assert.strictEqual(saved.lessons['L-001'].trigger, '修改共享代码');
  });

  it('import --on-conflict overwrite updates the record but keeps created_at', () => {
    const original = a.storage.load().lessons['L-001'];
    writeBundle({
      lessons: {
        'L-001': {
          trigger: '另一个项目的触发',
          action: '另一套动作',
          domain: 'workflow',
          confidence: 0.9,
          created_at: '2000-01-01T00:00:00.000Z'
        }
      }
    });

    const result = a.registry['import'](BUNDLE, '--on-conflict', 'overwrite', '--no-cap');
    assert.strictEqual(result.onConflict, 'overwrite');
    assert.strictEqual(result.addedCount, 0);
    assert.deepStrictEqual(result.renamed, []);
    assert.deepStrictEqual(result.overwritten, [{ kind: 'lessons', id: 'L-001' }]);
    assert.deepStrictEqual(result.conflicts.lessons, ['L-001']);

    const saved = a.storage.load().lessons['L-001'];
    assert.strictEqual(saved.trigger, '另一个项目的触发');
    assert.strictEqual(saved.action, '另一套动作');
    assert.strictEqual(saved.confidence, 0.9);
    assert.strictEqual(saved.status, 'active');
    assert.strictEqual(saved.created_at, original.created_at);
    assert.ok(Number.isFinite(Date.parse(saved.updated_at)));
    assert.strictEqual(saved.evidence[saved.evidence.length - 1].type, 'import-overwrite');
  });

  it('import applies the same rename policy to rules, errors and insights', () => {
    writeBundle({
      rules: { r1: { description: '另一套规则' } },
      errors: {
        'ERR-001': {
          title: '另一套标题',
          root_cause: '另一套根因',
          solution: '另一套方案',
          prevention: '另一套预防'
        }
      },
      insights: {
        'INS-001': { problem: '另一个问题', pattern: '另一个模式', solution: '另一个解法' }
      }
    });

    const result = a.registry['import'](BUNDLE);
    assert.strictEqual(result.renamed.length, 3);
    for (const item of result.renamed) {
      assert.match(item.to, new RegExp(`^${item.from}-[0-9a-f]{6}$`));
    }

    const saved = a.storage.load();
    assert.strictEqual(saved.rules.r1.description, '禁止猜测');
    assert.strictEqual(saved.errors['ERR-001'].title, '联系 user@example.com');
    assert.strictEqual(saved.insights['INS-001'].problem, '发布失败');

    const ruleTarget = result.renamed.find(item => item.kind === 'rules').to;
    const errorTarget = result.renamed.find(item => item.kind === 'errors').to;
    const insightTarget = result.renamed.find(item => item.kind === 'insights').to;
    assert.strictEqual(saved.rules[ruleTarget].description, '另一套规则');
    assert.strictEqual(saved.errors[errorTarget].root_cause, '另一套根因');
    assert.strictEqual(saved.insights[insightTarget].solution, '另一个解法');
    assert.deepStrictEqual(result.added.rules, [ruleTarget]);
    assert.deepStrictEqual(result.added.errors, [errorTarget]);
    assert.deepStrictEqual(result.added.insights, [insightTarget]);
  });

  it('import --dry-run reports renames without touching the state file', () => {
    writeBundle({
      lessons: {
        'L-001': { trigger: '另一个项目的触发', action: '另一套动作', domain: 'workflow', confidence: 0.9 }
      }
    });
    const before = fs.readFileSync(STATE_A, 'utf8');

    const result = a.registry['import'](BUNDLE, '--dry-run');
    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(result.renamed.length, 1);
    assert.match(result.renamed[0].to, /^L-001-[0-9a-f]{6}$/);
    assert.deepStrictEqual(result.added.lessons, [result.renamed[0].to]);
    assert.strictEqual(fs.readFileSync(STATE_A, 'utf8'), before);
  });

  it('rejects unknown --on-conflict values', () => {
    writeBundle();
    assert.throws(() => a.registry['import'](BUNDLE, '--on-conflict', 'merge'), /Invalid --on-conflict/);
  });

  it('rejects non-bundle files', () => {
    fs.writeFileSync(BUNDLE, JSON.stringify({ hello: 'world' }));
    assert.throws(() => a.registry['import'](BUNDLE), /Not an agent-evolution bundle/);
  });

  it('prune is dry-run by default and applies on request', () => {
    a.registry['lesson-add']('L-002', 't', 'a');
    a.registry['lesson-retire']('L-002', 'old');
    const state = a.storage.load();
    state.lessons['L-002'].updated_at = new Date(Date.now() - 200 * 86400000).toISOString();
    a.storage.save(state);

    const dry = a.registry['prune']('--days', '90');
    assert.strictEqual(dry.apply, false);
    assert.deepStrictEqual(dry.lessons.map(item => item.id), ['L-002']);
    assert.ok(a.storage.load().lessons['L-002']);

    const applied = a.registry['prune']('--days', '90', '--apply');
    assert.strictEqual(applied.apply, true);
    assert.strictEqual(a.storage.load().lessons['L-002'], undefined);
  });
});
