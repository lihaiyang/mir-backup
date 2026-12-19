<template>
  <div class="mb-root">
    <header class="mb-bar">
      <span class="mb-title">Backup</span>
      <span class="mb-stat">{{ statusLine }}</span>
      <span class="mb-flex" />
      <button class="mb-link" type="button" @click="revealBackups">打开备份目录</button>
    </header>

    <div class="mb-body">
      <aside class="mb-side">
        <nav class="mb-tabs">
          <button
            v-for="t in TABS"
            :key="t.id"
            type="button"
            class="mb-tab"
            :class="{ on: tab === t.id }"
            @click="switchTab(t.id)"
          >
            {{ t.label }}
          </button>
        </nav>

        <ul v-if="tab !== 'settings'" class="mb-list">
          <li
            v-for="b in backups"
            :key="b.name"
            class="mb-item"
            :class="{ on: b.name === selected }"
            @click="selectBackup(b)"
          >
            <span class="mb-item-name">{{ b.name }}</span>
            <span class="mb-item-meta">
              {{ formatSize(b.size) }} · {{ shortTime(b.mtime) }} · {{ b.encrypted ? '🔒 加密' : '⚠ 明文' }}
            </span>
          </li>
          <li v-if="!backups.length" class="mb-empty">还没有备份。切到「备份」点「立即备份」。</li>
        </ul>
        <div v-else class="mb-empty">
          设置保存在插件数据目录的 settings.json。<br />口令只存在内存里，绝不落盘。
        </div>
      </aside>

      <section class="mb-detail">
        <!-- ------------------------------------------------ 备份 -->
        <template v-if="tab === 'backup'">
          <div class="mb-section">
            <h3 class="mb-h">立即备份</h3>
            <div class="mb-line">
              <span class="mb-label">加密</span>
              <label class="mb-check">
                <input v-model="form.encrypt" type="checkbox" />
                AES-256-GCM + scrypt
              </label>
            </div>
            <div class="mb-line">
              <span class="mb-label">口令</span>
              <input
                v-model="passphrase"
                class="mb-field"
                type="password"
                autocomplete="off"
                :placeholder="form.encrypt ? '备份口令（只存在内存里）' : '未加密时可不填'"
              />
            </div>
            <div class="mb-line">
              <button class="mb-link" type="button" :disabled="busy" @click="createBackup">
                {{ busy ? '备份中…' : '立即备份' }}
              </button>
              <span v-if="lastResult" class="mb-muted">
                已生成 {{ lastResult.name }}（{{ formatSize(lastResult.size) }}，{{ lastResult.files }} 个文件）
              </span>
            </div>
            <div v-if="!form.encrypt" class="mb-warn">明文备份：不建议推送到任何远端。</div>
          </div>

          <div class="mb-section">
            <h3 class="mb-h">白名单（只读）</h3>
            <ul class="mb-rules">
              <li v-for="w in status.whitelist" :key="w">{{ w }}</li>
            </ul>
          </div>

          <div class="mb-section">
            <h3 class="mb-h">黑名单（只读，硬编码，绝不备份）</h3>
            <ul class="mb-rules">
              <li v-for="b in status.blacklist" :key="b">{{ b }}</li>
            </ul>
          </div>
        </template>

        <!-- ------------------------------------------------ 恢复 -->
        <template v-else-if="tab === 'restore'">
          <div class="mb-section">
            <h3 class="mb-h">恢复</h3>
            <div v-if="!selected" class="mb-muted">先在左侧选一个备份文件。</div>
            <template v-else>
              <div class="mb-muted">
                选中：{{ selected }}<br />
                恢复前会先列出清单并要你二次确认；确认后，现有同名文件会先移到
                <code>.restore-bak/&lt;时间戳&gt;/</code> 再写入。
              </div>
              <div class="mb-line" style="margin-top: 8px">
                <span class="mb-label">口令</span>
                <input
                  v-model="passphrase"
                  class="mb-field"
                  type="password"
                  autocomplete="off"
                  placeholder="加密备份必填"
                />
              </div>
              <div class="mb-line">
                <button class="mb-link" type="button" :disabled="busy" @click="loadPlan">预览恢复清单</button>
                <span v-if="plan" class="mb-muted">
                  共 {{ plan.total }} 个文件，其中 {{ plan.overwriteCount }} 个会被覆盖
                </span>
              </div>

              <template v-if="plan">
                <ul class="mb-plan">
                  <li v-for="e in plan.entries" :key="e.logical" :class="{ overwrite: e.exists }">
                    {{ e.exists ? '覆盖' : '新增' }} · {{ e.logical }}（{{ formatSize(e.size) }}）
                  </li>
                </ul>
                <label class="mb-check">
                  <input v-model="restoreConfirmed" type="checkbox" />
                  我已确认上述清单，允许覆盖/新增这些文件
                </label>
                <div class="mb-line">
                  <button
                    class="mb-link mb-danger"
                    type="button"
                    :disabled="busy || !restoreConfirmed"
                    @click="runRestore"
                  >
                    {{ busy ? '恢复中…' : '执行恢复' }}
                  </button>
                  <span v-if="restoreResult" class="mb-muted">
                    已恢复 {{ restoreResult.count }} 个文件，覆盖 {{ restoreResult.overwritten }} 个
                    <template v-if="restoreResult.backupDir">；原文件已备份到 {{ restoreResult.backupDir }}</template>
                  </span>
                </div>
              </template>
            </template>
          </div>
        </template>

        <!-- ------------------------------------------------ 设置 -->
        <template v-else>
          <div class="mb-section">
            <h3 class="mb-h">备份设置</h3>
            <div class="mb-line">
              <span class="mb-label">默认加密</span>
              <label class="mb-check">
                <input v-model="form.encrypt" type="checkbox" />
                开启（AES-256-GCM + scrypt）
              </label>
            </div>
            <div class="mb-line">
              <span class="mb-label">保留份数</span>
              <input v-model.number="form.keep" class="mb-field mb-field-narrow" type="number" min="1" max="200" />
              <span class="mb-muted">超出自动清理最旧的</span>
            </div>
          </div>

          <div class="mb-section">
            <h3 class="mb-h">推送到私有 git 仓库（默认关闭）</h3>
            <div class="mb-warn">
              只能推私有仓库：公开仓库 = 泄露全部记忆与任务数据。插件不保存 token，认证交给系统 git 凭据管理器。
            </div>
            <div class="mb-line" style="margin-top: 8px">
              <span class="mb-label">远端地址</span>
              <input v-model="form.remoteUrl" class="mb-field" type="text" placeholder="git@github.com:you/private-backups.git" />
            </div>
            <div class="mb-line">
              <span class="mb-label">分支</span>
              <input v-model="form.branch" class="mb-field mb-field-narrow" type="text" placeholder="main" />
            </div>
            <div class="mb-line">
              <span class="mb-label">自动推送</span>
              <label class="mb-check">
                <input v-model="form.autoPush" type="checkbox" />
                每次备份后自动提交并推送（默认关）
              </label>
            </div>
            <div class="mb-line">
              <button class="mb-link" type="button" :disabled="busy" @click="saveSettings">保存设置</button>
              <button
                v-if="selected"
                class="mb-link"
                type="button"
                :disabled="busy"
                @click="pushSelected"
              >
                立即推送选中备份
              </button>
              <span v-if="pushNote" class="mb-muted">{{ pushNote }}</span>
            </div>
          </div>

          <div class="mb-section">
            <h3 class="mb-h">当前状态</h3>
            <div class="mb-muted">
              数据目录：{{ status.dataDir }}<br />
              备份目录：{{ status.backupsDir }}<br />
              共 {{ status.count }} 份，合计 {{ formatSize(status.totalBytes) }}
            </div>
          </div>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { invoke, notify } from '../api';

const TABS = [
  { id: 'backup', label: '备份' },
  { id: 'restore', label: '恢复' },
  { id: 'settings', label: '设置' }
];

const tab = ref('backup');
const busy = ref(false);
const backups = ref([]);
const selected = ref('');
const passphrase = ref(''); // memory only — never sent anywhere but the local IPC call
const plan = ref(null);
const restoreConfirmed = ref(false);
const restoreResult = ref(null);
const lastResult = ref(null);
const pushNote = ref('');

const status = reactive({
  dataDir: '',
  backupsDir: '',
  count: 0,
  totalBytes: 0,
  lastBackup: null,
  whitelist: [],
  blacklist: []
});

const form = reactive({
  encrypt: true,
  keep: 10,
  remoteUrl: '',
  branch: 'main',
  autoPush: false
});

const statusLine = computed(() => {
  const last = status.lastBackup;
  if (!last) return '还没有备份';
  return `上次备份 ${shortTime(last.mtime)} · ${formatSize(last.size)} · 共 ${status.count} 份`;
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

function shortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

async function refresh() {
  const st = await invoke('backup:status');
  Object.assign(status, {
    dataDir: st.dataDir,
    backupsDir: st.backupsDir,
    count: st.count,
    totalBytes: st.totalBytes,
    lastBackup: st.lastBackup,
    whitelist: st.whitelist,
    blacklist: st.blacklist
  });
  Object.assign(form, {
    encrypt: Boolean(st.settings.encrypt),
    keep: st.settings.keep,
    remoteUrl: st.settings.remoteUrl || '',
    branch: st.settings.branch || 'main',
    autoPush: Boolean(st.settings.autoPush)
  });
  backups.value = (await invoke('backup:list')).backups;
  if (!backups.value.some((b) => b.name === selected.value)) {
    selected.value = backups.value[0]?.name || '';
  }
}

function switchTab(id) {
  tab.value = id;
  if (id !== 'restore') {
    plan.value = null;
    restoreConfirmed.value = false;
    restoreResult.value = null;
  }
}

function selectBackup(b) {
  selected.value = b.name;
  plan.value = null;
  restoreConfirmed.value = false;
  restoreResult.value = null;
  pushNote.value = '';
}

async function createBackup() {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await invoke('backup:create', {
      passphrase: passphrase.value,
      encrypt: form.encrypt
    });
    lastResult.value = res;
    notify(`已备份 ${res.name}（${formatSize(res.size)}）`, 'success');
    if (res.pruned?.length) notify(`已清理旧备份 ${res.pruned.length} 份`, 'info');
    await refresh();
  } catch (err) {
    notify(err?.message || '备份失败', 'error');
  } finally {
    busy.value = false;
  }
}

async function loadPlan() {
  if (busy.value || !selected.value) return;
  busy.value = true;
  try {
    plan.value = await invoke('backup:plan', { file: selected.value, passphrase: passphrase.value });
    restoreConfirmed.value = false;
    restoreResult.value = null;
  } catch (err) {
    plan.value = null;
    notify(err?.message || '无法读取恢复清单', 'error');
  } finally {
    busy.value = false;
  }
}

async function runRestore() {
  if (busy.value || !selected.value || !restoreConfirmed.value) return;
  busy.value = true;
  try {
    restoreResult.value = await invoke('backup:restore', {
      file: selected.value,
      passphrase: passphrase.value,
      confirm: true
    });
    notify(`已恢复 ${restoreResult.value.count} 个文件`, 'success');
    await refresh();
  } catch (err) {
    notify(err?.message || '恢复失败', 'error');
  } finally {
    busy.value = false;
  }
}

async function saveSettings() {
  if (busy.value) return;
  busy.value = true;
  try {
    await invoke('backup:settings:set', {
      encrypt: form.encrypt,
      keep: form.keep,
      remoteUrl: form.remoteUrl,
      branch: form.branch,
      autoPush: form.autoPush
    });
    notify('设置已保存', 'success');
    await refresh();
  } catch (err) {
    notify(err?.message || '保存设置失败', 'error');
  } finally {
    busy.value = false;
  }
}

async function pushSelected() {
  if (busy.value || !selected.value) return;
  busy.value = true;
  pushNote.value = '';
  try {
    const res = await invoke('backup:push', { file: selected.value });
    pushNote.value = `已推送到 ${res.branch}（${res.remoteUrl}）`;
    notify('已推送到私有仓库', 'success');
  } catch (err) {
    pushNote.value = err?.message || '推送失败';
    notify(pushNote.value, 'error');
  } finally {
    busy.value = false;
  }
}

async function revealBackups() {
  try {
    await invoke('backup:reveal');
  } catch {
    // ignore
  }
}

onMounted(async () => {
  try {
    await refresh();
  } catch (err) {
    notify(err?.message || '加载备份状态失败', 'error');
  }
});
</script>
