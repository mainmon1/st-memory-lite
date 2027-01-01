/**
* ST Memory Lite — 轻量剧情档案 + 动态世界书触发（1.4.3）
* 后台流水线：AI 回复后按轮次自动运行，做三件事——总结档案、
* 从接管的世界书索引里选本轮触发条目（强/中/弱）、生成剧情指导。
* 全部走单独配置的便宜模型；未配置时绝不使用当前聊天模型。
*/

import {
    EXT_ID, META_KEY, HIDE_MARKER, GUIDANCE_KEY, FLOOR_KEYS, TRIGGER_KEYS, TAG_THRESHOLD, WEIGHTS, WEIGHT_LABEL, DEFAULT_SETTINGS, migrateSettings, validateArchive, normalizeArchive, stripFences, fingerprint, clampChunkChars, clampFloorInjectChars, effectiveChunkLimit, isTokenLimitError, nextAdaptiveChars, chunkCharsForBudget, selectIncremental, pendingCount, recentCleanText, findHistoryChange, buildPrompt, sanitizeFloorSummaries, appendFloorSummaries, formatFloorLine, buildFloorInjection, floorBookNameFor, buildFloorBookEntries, buildWorldIndex, formatCatalog, chunkBlocks, formatTagBlocks, buildTagPrompt, parseTagLines, parseSelectionOutput, parseCombinedOutput, applyConstantTriggers, enrichTriggers, resolveTriggers, buildTriggerInjection, buildGuidanceInjection, buildSelectionPrompt, buildCombinedPrompt, extractContent, parseModels, buildModelOptions, modelSelectWarning, isInCooldown, shouldRunPipeline, shouldContinueBacklog, describeApiError, formatStageText, formatSummaryStage, formatLastFailure, composePipelineReport, isCountable, VERSION, sanitizeApiProfiles, upsertApiProfile, deleteApiProfile, applyApiProfile, lastAiReplyIndex, sanitizeScrollTopPos, clampScrollTopPx, scrollTopPosToPx, scrollTopPxToPos, isScrollTopDrag, SCROLL_TOP_SIZE,
    apiReady as libApiReady, apiFetch as libApiFetch, callModelRaw as libCallModelRaw,
    callModel as libCallModel, callChecked as libCallChecked, callSummaryChecked as libCallSummaryChecked,
    buildPanelHtml,
} from './lib.js?v=1.4.3';

/* API 客户端在 lib.js，这里绑当前 settings 保持原调用方式 */
const apiReady = () => libApiReady(settings);
const apiFetch = (path, options) => libApiFetch(settings, path, options);
const callModelRaw = (prompt, maxTokens, signal) => libCallModelRaw(settings, prompt, maxTokens, signal);
const callModel = (prompt, headings, maxTokens, signal) => libCallModel(settings, prompt, headings, maxTokens, signal);
const callChecked = (prompt, headings, label, maxTokens, signal, onRetry, oldText) =>
    libCallChecked(settings, prompt, headings, label, maxTokens, signal, onRetry, oldText);
const callSummaryChecked = (prompt, signal, onRetry, oldArchive) =>
    libCallSummaryChecked(settings, prompt, signal, onRetry, oldArchive);
const panelHtml = () => buildPanelHtml(VERSION);

/* ---------------- ST 宿主接触面 ---------------- */

const getContext = () => { try { return globalThis.SillyTavern?.getContext?.() || null; } catch { return null; } };
const toast = (type, msg) => {
    const t = globalThis.toastr;
    if (t?.[type]) t[type](msg, '剧情档案'); else console.log('[st-memory-lite]', msg);
};

let settings = { ...DEFAULT_SETTINGS };
let pipelineRunning = false;
let indexBuilding = false;
let warnedNoConfig = false;
let warnedHistory = false;
let pipelineCtrl = null;
let indexCtrl = null;
const failToastAt = new Map();
/** 运行中任务 kind -> {stage, startedAt}，流水线/建索引/测试分别显示。 */
const activities = new Map();
let statusTimer = null;
let lastFailure = null; // {kind, label, message, at}
/** 世界书索引只留内存（含原文）；标签缓存和触发选择存 chatMetadata。 */
let worldIndex = [];
let indexBooksKey = '';

function ensureStatusTimer() {
    if (statusTimer || !activities.size) return;
    statusTimer = setInterval(() => {
        if (!activities.size || !$('#stml_dialog')?.open) { stopStatusTimer(); return; }
        updateStatusLine();
    }, 1000);
}
function stopStatusTimer() {
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
}
function setActivity(kind, stage) {
    const prev = activities.get(kind);
    activities.set(kind, { stage, startedAt: prev?.startedAt || Date.now() });
    ensureStatusTimer();
    renderPanel();
}
function clearActivity(kind) {
    activities.delete(kind);
    if (!activities.size) stopStatusTimer();
    renderPanel();
}
function noteFailure(kind, label, message, partial = false) {
    lastFailure = { kind, label, message, partial, at: Date.now() };
    renderPanel();
}
function clearFailure(kind) {
    if (lastFailure?.kind === kind) lastFailure = null;
}

/** 同类失败提示冷却期内只报一次，防刷屏。 */
function failToast(key, type, msg) {
    const now = Date.now();
    if (isInCooldown(failToastAt.get(key), now)) return;
    failToastAt.set(key, now);
    toast(type, msg);
}

const isAbortError = (e, ctrl) => Boolean(ctrl?.signal?.aborted) || e?.name === 'AbortError';

function loadSettings() {
    const ctx = getContext();
    const saved = ctx?.extensionSettings?.[EXT_ID];
    if (saved && typeof saved === 'object') settings = migrateSettings(saved);
    else {
        try { settings = migrateSettings(JSON.parse(localStorage.getItem(EXT_ID) || '{}')); }
        catch { settings = migrateSettings({}); }
    }
    if (ctx?.extensionSettings) ctx.extensionSettings[EXT_ID] = settings;
    return settings;
}

function saveSettings() {
    const ctx = getContext();
    if (ctx?.extensionSettings) {
        ctx.extensionSettings[EXT_ID] = settings;
        ctx.saveSettingsDebounced?.();
    } else {
        try { localStorage.setItem(EXT_ID, JSON.stringify(settings)); } catch { /* 忽略 */ }
    }
}

/** 当前聊天的状态；新聊天天然空白。旧 worldDigest/guidanceEnabled 保留不报错。 */
function getState() {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return null;
    const s = ctx.chatMetadata[META_KEY];
    if (!s || typeof s !== 'object') {
        ctx.chatMetadata[META_KEY] = { archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0 };
    }
    const st = ctx.chatMetadata[META_KEY];
    if (!Array.isArray(st.fingerprints)) st.fingerprints = [];
    if (!Array.isArray(st.worldBooks)) st.worldBooks = [];
    if (typeof st.worldDigest !== 'string') st.worldDigest = ''; // 1.1 旧提要，1.2 不再使用
    if (typeof st.guidance !== 'string') st.guidance = '';
    if (!Array.isArray(st.triggers)) st.triggers = [];
    st.floorSummaries = sanitizeFloorSummaries(st.floorSummaries); // 旧聊天没有该字段 -> 空数组，从下次总结开始积累
    if (!st.tagCache || typeof st.tagCache !== 'object') st.tagCache = {};
    if (typeof st.roundsSinceRun !== 'number') st.roundsSinceRun = 0;
    if (!st.partial || typeof st.partial !== 'object' || typeof st.partial.index !== 'number') st.partial = null;
    if (typeof st.takeoverEnabled !== 'boolean') {
        // 旧版开过剧情指导的聊天，迁移为接管开；新聊天默认关
        st.takeoverEnabled = st.guidanceEnabled === true;
    }
    return st;
}

async function saveState() {
    const ctx = getContext();
    try {
        if (typeof ctx?.saveMetadata === 'function') await ctx.saveMetadata();
        else await ctx?.saveChat?.();
    } catch (e) { console.warn('[st-memory-lite] 保存状态失败', e); }
}

const clampDepth = (v) => Math.max(0, Math.min(50, Number(v) || 0));

function refreshInjection() {
    const ctx = getContext();
    if (typeof ctx?.setExtensionPrompt !== 'function') return;
    const st = getState();
    const archive = settings.injectEnabled ? (st?.archive || '').trim() : '';
    const text = archive
        ? '以下是本故事的剧情档案（此前剧情的总结），请据此保持人物、关系与心理状态连贯；与最近原文冲突时以原文为准。\n' + archive
        : '';
    // position 1 = IN_CHAT 按深度插入，role 0 = SYSTEM
    ctx.setExtensionPrompt(EXT_ID, text, 1, clampDepth(settings.injectDepth), false, 0);
    // 接管总开关关 = 只剩档案：指导与触发都不注入
    const takeover = Boolean(st?.takeoverEnabled);
    ctx.setExtensionPrompt(GUIDANCE_KEY, takeover ? buildGuidanceInjection(st.guidance) : '',
        1, clampDepth(settings.guidanceDepth), false, 0);
    const inj = takeover ? buildTriggerInjection(worldIndex, st.triggers) : { strong: '', medium: '', weak: '' };
    // 强深度浅（贴近最新消息、影响大），中/弱依次加深
    const base = clampDepth(settings.guidanceDepth);
    ctx.setExtensionPrompt(TRIGGER_KEYS.strong, inj.strong, 1, base, false, 0);
    ctx.setExtensionPrompt(TRIGGER_KEYS.medium, inj.medium, 1, clampDepth(base + 2), false, 0);
    ctx.setExtensionPrompt(TRIGGER_KEYS.weak, inj.weak, 1, clampDepth(base + 4), false, 0);
    // 第二层记忆分层注入：最近逐楼小结 depth 4、更早的 depth 8（像世界书不同位置）
    // 世界书同步开时逐楼小结走世界书常驻条目，内部注入关掉防双份
    const floor = settings.floorSummaryEnabled && !settings.floorBookSyncEnabled
        ? buildFloorInjection(st?.floorSummaries || [], settings.floorSummaryInjectChars)
        : { recent: '', older: '' };
    ctx.setExtensionPrompt(FLOOR_KEYS.recent, floor.recent, 1, 4, false, 0);
    ctx.setExtensionPrompt(FLOOR_KEYS.older, floor.older, 1, 8, false, 0);
}

/* ---------------- 隐藏已总结楼层 ---------------- */

function syncDomHidden(index, hidden) {
    document.querySelector(`.mes[mesid="${index}"]`)?.setAttribute('is_system', String(hidden));
}

function applyHide() {
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return;
    const keepFrom = chat.length - Math.max(0, Number(settings.hideKeepRecent) || 0);
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const shouldHide = settings.hideEnabled && i <= st.summarizedUpTo && i < keepFrom && !m.is_system;
        const ours = m.extra?.[HIDE_MARKER] === true;
        if (shouldHide) {
            m.is_system = true;
            m.extra = { ...(m.extra || {}), [HIDE_MARKER]: true };
            syncDomHidden(i, true);
        } else if (ours && (!settings.hideEnabled || i > st.summarizedUpTo || i >= keepFrom)) {
            m.is_system = false;
            delete m.extra[HIDE_MARKER];
            syncDomHidden(i, false);
        }
    }
}

/* ---------------- 世界书读取 / 索引构建 ---------------- */

/**
 * 列出酒馆已有世界书名。优先 getContext().getWorldInfoNames()（ST 1.18+），
 * 其次 context 数组字段，最后读世界书下拉框 DOM；都取不到返回空数组，面板允许手动输入。
 */
async function listWorldBookNames() {
    const ctx = getContext();
    // getWorldInfoNames 读的是内存缓存，新建/导入的世界书要先刷新列表才出现（真机实测）
    try { if (typeof ctx?.updateWorldInfoList === 'function') await ctx.updateWorldInfoList(); } catch { /* 刷新失败用缓存 */ }
    try {
        if (typeof ctx?.getWorldInfoNames === 'function') {
            const names = await ctx.getWorldInfoNames();
            if (Array.isArray(names) && names.length) return names.map(String);
        }
    } catch { /* 走兜底 */ }
    for (const key of ['worldNames', 'world_names']) {
        if (Array.isArray(ctx?.[key]) && ctx[key].length) return ctx[key].map(String);
    }
    const names = new Set();
    document.querySelectorAll('#world_editor_select option, #world_info option').forEach((opt) => {
        const text = opt.textContent?.trim();
        if (text && !['None', '— None —', '无'].includes(text)) names.add(text);
    });
    return [...names];
}

/** 读一本世界书的条目。优先 getContext().loadWorldInfo(name)，兜底走 ST 后端接口。 */
async function loadWorldBookEntries(name) {
    const ctx = getContext();
    if (typeof ctx?.loadWorldInfo === 'function') {
        const data = await ctx.loadWorldInfo(name);
        if (data?.entries) return data.entries;
    }
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' };
    const res = await fetch('/api/worldinfo/get', {
        method: 'POST', headers, body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`读取世界书《${name}》失败：HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.entries) throw new Error(`世界书《${name}》不存在或没有条目`);
    return data.entries;
}

const booksKeyOf = (st) => JSON.stringify(st?.worldBooks || []);

/**
 * 确保内存索引可用：选书变了或 force 时重读世界书建本地索引；
 * 条目 > TAG_THRESHOLD 且允许打标签时，给没缓存标签（按条目指纹）的条目
 * 分块打标签，改过的条目指纹变了自然重打。打标签失败不抛错，降级用本地目录。
 * 返回 {index, tagError}；读世界书失败抛错，调用方决定降级还是报错。
 */
async function ensureIndex({ tag = false, force = false, ctrl = null, kind = 'index' } = {}) {
    const st = getState();
    if (!st) return { index: [], tagError: '' };
    const key = booksKeyOf(st);
    if (force || key !== indexBooksKey || !worldIndex.length) {
        const books = [];
        for (let i = 0; i < st.worldBooks.length; i++) {
            const name = st.worldBooks[i];
            if (ctrl?.signal?.aborted) throw new DOMException('已取消', 'AbortError');
            setActivity(kind, `建索引：读取世界书《${name}》（${i + 1}/${st.worldBooks.length}）`);
            books.push({ name, entries: await loadWorldBookEntries(name) });
        }
        worldIndex = buildWorldIndex(books);
        indexBooksKey = key;
        renderIndexList(true);
    }
    let tagError = '';
    const needTag = worldIndex.filter((e) => !st.tagCache[e.fingerprint]);
    if (tag && worldIndex.length > TAG_THRESHOLD && needTag.length && apiReady()) {
        const blocks = formatTagBlocks(needTag);
        const chunks = chunkBlocks(blocks, 10000);
        const validIds = new Set(needTag.map((e) => e.id));
        let tagged = 0;
        for (let i = 0; i < chunks.length; i++) {
            if (ctrl?.signal?.aborted) throw new DOMException('已取消', 'AbortError');
            setActivity(kind, `打标签 ${i + 1}/${chunks.length}，等待模型返回`);
            try {
                const parsed = parseTagLines(await callModelRaw(buildTagPrompt(chunks[i]), 1500, ctrl?.signal), validIds);
                for (const e of needTag) {
                    if (parsed[e.id] && !st.tagCache[e.fingerprint]) {
                        st.tagCache[e.fingerprint] = parsed[e.id];
                        tagged++;
                    }
                }
            } catch (e) {
                if (isAbortError(e, ctrl)) throw e;
                tagError = describeApiError(e); // 降级：已打的保留，没打的用本地目录，不再逐块重试
                break;
            }
        }
        if (tagged) {
            setActivity(kind, '保存索引标签中');
            await saveState();
            renderIndexList(true);
        }
    }
    return { index: worldIndex, tagError };
}

/** 选书/打开接管/手动重建时建索引；接管关时只建本地索引预览，不花模型钱打标签。 */
async function buildIndexOnly({ manual = false } = {}) {
    if (indexBuilding || pipelineRunning) { if (manual) toast('info', '正在忙，稍等'); return false; }
    const st = getState();
    if (!st) return false;
    if (!st.worldBooks.length) {
        if (manual) toast('warning', '先勾选至少一本世界书');
        worldIndex = []; indexBooksKey = booksKeyOf(st); renderIndexList(true);
        return false;
    }
    indexBuilding = true;
    indexCtrl = new AbortController();
    const ctrl = indexCtrl;
    setActivity('index', '建索引');
    try {
        const { index, tagError } = await ensureIndex({ tag: st.takeoverEnabled, force: manual, ctrl, kind: 'index' });
        refreshInjection();
        if (tagError) {
            noteFailure('index', '打标签', tagError + '（已降级用本地目录）');
            failToast('index', 'warning', '打标签失败，已降级用本地目录，不会自动重试：' + tagError);
        } else {
            clearFailure('index');
            failToastAt.delete('index');
        }
        const tagged = index.filter((e) => st.tagCache[e.fingerprint]).length;
        toast('success', `索引已建：${st.worldBooks.length} 本书共 ${index.length} 条${index.length > TAG_THRESHOLD ? `，已打标签 ${tagged} 条` : ''}`);
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            noteFailure('index', '建索引', '已取消');
            toast('info', '建索引已取消');
        } else {
            const msg = describeApiError(e);
            noteFailure('index', '建索引', msg);
            failToast('index', 'error', '建索引失败，不会自动重试：' + msg);
        }
        return false;
    } finally {
        indexBuilding = false;
        if (indexCtrl === ctrl) indexCtrl = null;
        clearActivity('index');
    }
}

/** 启动/切聊天/开面板时静默补本地索引（不打标签不花钱），让触发注入和索引列表可用。 */
async function ensureLocalIndexQuiet() {
    const st = getState();
    if (!st?.takeoverEnabled || !st.worldBooks.length || pipelineRunning || indexBuilding) return;
    if (worldIndex.length && indexBooksKey === booksKeyOf(st)) return;
    indexBuilding = true;
    try {
        await ensureIndex({ tag: false, kind: 'index' });
        refreshInjection();
        renderPanel();
    } catch (e) {
        console.warn('[st-memory-lite] 本地索引加载失败', e);
    } finally {
        indexBuilding = false;
        clearActivity('index');
    }
}

/* ---------------- 流水线 ---------------- */

/** 把解析合格的触发/指导写进状态；不合格的部分保留旧值。返回接受情况。 */
function applySelection(st, parsed, index) {
    const accepted = { triggers: false, guidance: false };
    if (parsed.triggersOk) {
        st.triggers = enrichTriggers(applyConstantTriggers(parsed.triggers, index, settings.constantWeight), index);
        accepted.triggers = true;
    }
    if (parsed.guidanceOk) {
        st.guidance = parsed.guidance;
        accepted.guidance = true;
    }
    return accepted;
}

/**
* 自适应总结调用：总输入（档案+模板+新对话）从设定上限起降级（默认 12000→6000→3000→1500→800）。
* 起始档优先用该模型上次成功档位，避免每次先撞 400；成功后把档位按模型名持久化。
* 每档按预算重选 chunk（单楼超长截断+partial 续吃）；token 超限才降级，其他错误直接抛。
*/
async function adaptiveSummaryCall({ chat, st, overheadChars, call, onChunk }) {
    let limit = effectiveChunkLimit(settings);
    for (;;) {
        const chunk = selectIncremental(chat, st.summarizedUpTo, {
            maxChars: chunkCharsForBudget(limit, overheadChars), partial: st.partial,
        });
        onChunk?.(chunk, limit);
        try {
            const value = await call(chunk);
            const modelName = settings.model?.trim();
            if (modelName && settings.learnedChunkLimits[modelName] !== limit) {
                settings.learnedChunkLimits = { ...settings.learnedChunkLimits, [modelName]: limit };
                saveSettings();
            }
            return { value, chunk };
        } catch (e) {
            // 按实际输入长度降档：实际只有 5238 字时从 12000 直接降到 3000，不在 6000 档原样重发浪费一次调用
            const actual = overheadChars + chunk.text.length;
            const next = isTokenLimitError(e) ? nextAdaptiveChars(Math.min(limit, actual), settings.summaryChunkChars) : 0;
            if (!next) throw e;
            limit = next;
            setActivity('pipeline', `输入超限，缩小到 ${limit} 字重试`);
        }
    }
}

/**
 * 后台流水线：总结档案 + 选触发条目 + 剧情指导。
 * 模式 B（默认）：先总结并落盘，再选条目+指导——第二步失败档案也已更新，触发/指导沿用旧值。
 * 模式 A：一次调用全干；档案不合格重试一次仍不合格则全保留不推进，
 * 档案合格则接受档案，触发/指导哪部分合格接受哪部分，不合格沿用旧值。
 * 接管关或没选书：只总结。无新楼层但接管开：只重选条目+指导。
 * 失败/取消不设冷却、轮次不清零、绝不自动续跑；下轮回复照常自动跑。
 */
async function runPipeline({ manual = false, continuation = false, segment = 1 } = {}) {
    if (pipelineRunning || indexBuilding) { if (manual) toast('info', '流水线正在运行，稍等'); return false; }
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return false;
    if (!apiReady()) {
        if (manual || !warnedNoConfig) toast('warning', '还没配置便宜模型：打开剧情档案面板填 API 地址和模型（不会使用当前聊天模型）');
        warnedNoConfig = true;
        return false;
    }
    const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
    if (changedAt >= 0) {
        if (manual || !warnedHistory) toast('warning', `检测到第 ${changedAt + 1} 楼起历史有变动，请在面板里重置进度后重新运行`);
        warnedHistory = true;
        renderPanel();
        return false;
    }
    let chunk = selectIncremental(chat, st.summarizedUpTo, { maxChars: chunkCharsForBudget(effectiveChunkLimit(settings), 0), partial: st.partial });
    if (!chunk.text && chunk.indices.length) {
        // 新楼层全是空内容：没什么可总结，直接推进进度，免得反复处理
        st.summarizedUpTo = chunk.lastIndex;
        for (let i = 0; i <= chunk.lastIndex; i++) {
            st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
        }
        st.partial = null;
        saveState();
    }
    const takeover = st.takeoverEnabled && st.worldBooks.length > 0;
    if (!chunk.text && !takeover) {
        if (manual) toast('info', st.takeoverEnabled ? '没有新楼层，且还没选世界书' : '没有新楼层需要总结');
        return false;
    }

    pipelineRunning = true;
    pipelineCtrl = new AbortController();
    const ctrl = pipelineCtrl;
    const chatRef = chat;
    const metaRef = ctx.chatMetadata;
    const roundsAtStart = continuation ? 0 : st.roundsSinceRun;
    const pendingBefore = pendingCount(chat, st.summarizedUpTo);
    let chunkCapped = pendingBefore > chunk.indices.length || Boolean(chunk.nextPartial);
    let success = false;
    let archiveUpdated = false;
    try {
        // 1. 索引（接管时）：读不到书/打标签失败都降级，不阻塞总结
        let index = [];
        let indexOk = false;
        if (takeover) {
            try {
                const r = await ensureIndex({ tag: true, ctrl, kind: 'pipeline' });
                index = r.index;
                indexOk = index.length > 0;
                if (!indexOk) {
                    warnings.push('所选世界书没有可用条目，本轮只总结');
                } else if (r.tagError) {
warnings.push('打标签失败，已降级用本地目录选条目：' + r.tagError);
                } else {
                    failToastAt.delete('index');
                }
            } catch (e) {
                if (isAbortError(e, ctrl)) throw e;
                const msg = describeApiError(e);
warnings.push('建索引失败，本轮只总结，触发沿用上一轮：' + msg);
            }
        }
        const doSelect = takeover && indexOk;
        const validIds = index.map((e) => e.id);
        const warnings = [];

        if (doSelect && chunk.text && settings.pipelineMode === 'A') {
            // 模式 A：一次调用全干（总输入自适应降级）
            const catalog = formatCatalog(index, st.tagCache);
            const overhead = buildCombinedPrompt({ catalog, oldArchive: st.archive, newText: '' }).length;
            const adapted = await adaptiveSummaryCall({
                chat, st, overheadChars: overhead,
                onChunk: (c) => { chunk = c; chunkCapped = pendingBefore > c.indices.length || Boolean(c.nextPartial); },
                call: async (c) => {
                    setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '（模式A含选条目+指导）');
                    const prompt = buildCombinedPrompt({ catalog, oldArchive: st.archive, newText: c.text });
                    let p = parseCombinedOutput(await callModelRaw(prompt, 3200, ctrl.signal), validIds, st.archive, st.guidance);
                    if (!p.archiveOk) {
                        setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '，档案部分不合格重新等待');
                        p = parseCombinedOutput(await callModelRaw(prompt
                            + '\n\n注意：上次输出档案部分缺少必需标题。这次必须完整输出六个档案标题、【逐楼小结】段、【触发条目】行和三栏指导。',
                            3200, ctrl.signal), validIds, st.archive, st.guidance);
                    }
                    return p;
                },
            });
            chunk = adapted.chunk;
            let parsed = adapted.value;
            if (!parsed.archiveOk) throw new Error('总结结果没有任何可识别的档案段落，已保留原有档案和进度');
            if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
            st.archive = parsed.archive;
            if (parsed.floorSummaries?.length) {
                st.floorSummaries = appendFloorSummaries(st.floorSummaries, parsed.floorSummaries);
            }
            archiveUpdated = true;
            const accepted = applySelection(st, parsed, index);
            if (!accepted.triggers || !accepted.guidance) {
                warnings.push('选条目/指导未完全合格：' + (!accepted.triggers && !accepted.guidance
                    ? '触发清单和指导都不合格，已沿用上一轮'
                    : !accepted.triggers ? '触发清单无有效编号，已沿用上一轮触发' : '指导不合格，已沿用上一轮指导'));
            }
        } else {
            // 模式 B / 只总结 / 无新楼层只重选：先总结落盘，再选条目+指导
            if (chunk.text) {
                const overhead = buildPrompt(st.archive, '').length;
                const adapted = await adaptiveSummaryCall({
                    chat, st, overheadChars: overhead,
                    onChunk: (c) => { chunk = c; chunkCapped = pendingBefore > c.indices.length || Boolean(c.nextPartial); },
                    call: (c) => {
                        setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)));
                        return callSummaryChecked(buildPrompt(st.archive, c.text), ctrl.signal,
                            () => setActivity('pipeline', formatSummaryStage(c, segment, Math.max(0, pendingBefore - c.indices.length)) + '，无可识别段落重新等待'),
                            st.archive);
                    },
                });
                chunk = adapted.chunk;
                const result = adapted.value;
                if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
                st.archive = result.archive;
                if (result.floorSummaries?.length) {
                    st.floorSummaries = appendFloorSummaries(st.floorSummaries, result.floorSummaries);
                }
                archiveUpdated = true;
                // 先推进进度落盘：后面选条目失败/取消，档案也不丢
                st.summarizedUpTo = chunk.lastIndex;
                st.partial = chunk.nextPartial;
                for (let i = 0; i <= chunk.lastIndex; i++) {
                    st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
                }
                st.updatedAt = Date.now();
                warnedHistory = false;
                setActivity('pipeline', '保存档案中');
                await saveState();
                refreshInjection();
                applyHide();
            }
            if (doSelect) try {
                setActivity('pipeline', '选条目+指导，等待模型返回');
                const prompt = buildSelectionPrompt({
                    catalog: formatCatalog(index, st.tagCache),
                    archive: st.archive,
                    recentText: recentCleanText(chat, 6),
                });
                let parsed = parseSelectionOutput(await callModelRaw(prompt, 800, ctrl.signal), validIds, st.guidance);
                if (!parsed.triggersOk && !parsed.guidanceOk) {
                    setActivity('pipeline', '触发清单和指导都不合格，重新等待模型返回');
                    parsed = parseSelectionOutput(await callModelRaw(prompt
                        + '\n\n注意：上次输出格式不合格。第一行必须是【触发条目】编号:强 编号:中 …，然后是三栏指导标题。',
                        800, ctrl.signal), validIds, st.guidance);
                }
                if (getContext()?.chatMetadata !== metaRef) return false;
                if (!parsed.triggersOk && !parsed.guidanceOk) {
                    warnings.push('选条目失败：结果无有效编号且指导不合格，已沿用上一轮触发与指导');
                } else {
                    const accepted = applySelection(st, parsed, index);
                    if (!accepted.triggers || !accepted.guidance) {
                        warnings.push(!accepted.triggers
                            ? '触发清单无有效编号，已沿用上一轮触发（指导已更新）'
                            : '指导不合格，已沿用上一轮指导（触发已更新）');
                    }
                }
            } catch (e) {
                if (isAbortError(e, ctrl)) throw e;
                // 选条目失败不拖累已成功的总结：降级沿用上一轮，分步报告
                warnings.push('选条目失败，已沿用上一轮触发与指导：' + describeApiError(e));
            }
        }

        if (archiveUpdated && settings.pipelineMode === 'A' && doSelect && chunk.text) {
            st.summarizedUpTo = chunk.lastIndex;
            st.partial = chunk.nextPartial;
            for (let i = 0; i <= chunk.lastIndex; i++) {
                st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
            }
            st.updatedAt = Date.now();
            warnedHistory = false;
        }
        st.roundsSinceRun = Math.max(0, st.roundsSinceRun - roundsAtStart);
        setActivity('pipeline', '保存中');
        await saveState();
        refreshInjection();
        applyHide();
        success = true;
        if (archiveUpdated && !(await syncFloorBook())) warnings.push('前置剧情世界书同步失败（档案已保存）');
        const parts = [];
        if (archiveUpdated) parts.push(chunk.nextPartial ? `总结成功，档案更新到第 ${chunk.nextPartial.index + 1} 楼（本楼分段中）` : `总结成功，档案更新到第 ${chunk.lastIndex + 1} 楼`);
        if (doSelect && !warnings.some((w) => w.includes('选条目') || w.includes('触发'))) parts.push(`选条目成功，本轮触发 ${resolveTriggers(index, st.triggers).length} 条`);
        const report = composePipelineReport({ done: parts, warnings });
        if (report.partial) {
            noteFailure('pipeline', '流水线', report.text.replace(/^部分成功：/, ''), true);
            failToast('pipeline-partial', 'warning', report.text);
        } else if (report.level === 'error') {
            noteFailure('pipeline', '流水线', warnings.join('；'));
            failToast('pipeline', 'error', report.text + '，下轮回复会自动再试');
            return false;
        } else {
            lastFailure = null; // 任一步全成功清掉旧失败，不常驻误导
            failToastAt.delete('pipeline');
            failToastAt.delete('pipeline-partial');
            toast('success', report.text);
        }
        return true;
    } catch (e) {
        if (isAbortError(e, ctrl)) {
            const msg = archiveUpdated ? '已取消（总结已成功，档案已更新，触发与指导沿用上一轮）' : '已取消，档案和进度未改动';
            noteFailure('pipeline', '流水线', msg, archiveUpdated);
            toast('info', '流水线' + msg);
        } else {
            const msg = describeApiError(e);
            if (archiveUpdated) {
                noteFailure('pipeline', '流水线', `总结成功，档案已更新；后续步骤失败：${msg}`, true);
                failToast('pipeline-partial', 'warning', `部分成功：总结成功，档案已更新；后续步骤失败：${msg}`);
            } else {
                noteFailure('pipeline', '流水线', msg);
                failToast('pipeline', 'error', `流水线失败，进度未推进，下轮回复会自动再试（也可手动点「立即运行流水线」）：` + msg);
            }
        }
        return false;
    } finally {
        pipelineRunning = false;
        if (pipelineCtrl === ctrl) pipelineCtrl = null;
        clearActivity('pipeline');
        renderPanel();
        // 积压续跑只在本次成功且增量被截断时触发；失败绝不续跑
        const pending = pendingCount(getContext()?.chat || [], getState()?.summarizedUpTo ?? -1);
        if (archiveUpdated && shouldContinueBacklog(success, Math.max(pending, chunk.nextPartial ? 1 : 0), chunkCapped)) {
            setTimeout(() => runPipeline({ continuation: true, segment: segment + 1 }), 500);
        }
    }
}

/** AI 回复一轮：轮次 +1，够间隔就自动跑流水线（失败无冷却）。 */
function onAiReply(mesId) {
    const st = getState();
    const chat = getContext()?.chat;
    if (!st || !Array.isArray(chat)) return;
    const m = typeof mesId === 'number' ? chat[mesId] : null;
    if (m && (m.is_user || m.is_system)) return; // 只数 AI 回复轮次
    st.roundsSinceRun += 1;
    saveState(); // 轮次计数落盘，刷新页面不清零
    refreshInjection();
    if (shouldRunPipeline({
        autoEnabled: settings.autoEnabled, running: pipelineRunning || indexBuilding,
        roundsSinceRun: st.roundsSinceRun, intervalRounds: settings.intervalRounds,
    })) runPipeline();
    renderPanel();
}


/* ---------------- 逐楼小结同步「前置剧情」世界书 ---------------- */

let floorBookSyncing = false;
let floorBookBindState = ''; // '' 未试 / bound 已绑附加书 / manual 需手动启用

/**
 * 同步逐楼小结到「前置剧情-<角色名>」世界书：自动建书、每条常驻条目，
 * 只动带自有标记的条目。尽量绑为角色附加世界书（动态 import world-info 模块），
 * 绑不上只建书并在面板提示手动启用。同步开时内部逐楼注入关闭，防双份。
 */
async function syncFloorBook({ quiet = true } = {}) {
    const ctx = getContext();
    const st = getState();
    if (!ctx || !st || floorBookSyncing) return false;
    if (!settings.floorBookSyncEnabled) { refreshInjection(); return true; } // 关同步不是失败
    if (typeof ctx.saveWorldInfo !== 'function') {
        floorBookBindState = 'manual';
        if (!quiet) toast('warning', '当前酒馆版本没有 saveWorldInfo，无法同步世界书');
        renderPanel();
        return false;
    }
    floorBookSyncing = true;
    try {
        const char = ctx.characters?.[ctx.characterId];
        if (!st.floorBookName) {
            st.floorBookName = floorBookNameFor(char?.name || ctx.name2, ctx.chatId || ctx.getCurrentChatId?.());
            await saveState();
        }
        const name = st.floorBookName;
        let data = null;
        try { data = typeof ctx.loadWorldInfo === 'function' ? await ctx.loadWorldInfo(name) : null; } catch { data = null; }
        const entries = buildFloorBookEntries(data?.entries || {}, st.floorSummaries);
        await ctx.saveWorldInfo(name, { ...(data || {}), entries }, true);
        try { await ctx.updateWorldInfoList?.(); } catch { /* 列表刷新失败不影响条目 */ }
        // 绑角色附加世界书：context 没暴露 charUpdateAddAuxWorld，动态 import 内部模块试
        if (char?.avatar && floorBookBindState !== 'bound') {
            try {
                const mod = await import('../../world-info.js');
                if (typeof mod.charUpdateAddAuxWorld === 'function') {
                    await mod.charUpdateAddAuxWorld(char.avatar, name);
                    floorBookBindState = 'bound';
                } else floorBookBindState = 'manual';
            } catch { floorBookBindState = 'manual'; }
        } else if (!char?.avatar) floorBookBindState = 'manual';
        refreshInjection();
        renderPanel();
        if (!quiet) toast('success', `逐楼小结已同步到世界书《${name}》（${st.floorSummaries.length} 条常驻）`);
        return true;
    } catch (e) {
        console.warn('[st-memory-lite] 同步前置剧情世界书失败', e);
        if (!quiet) toast('error', '同步世界书失败：' + describeApiError(e));
        return false;
    } finally { floorBookSyncing = false; }
}

/* ---------------- 面板 ---------------- */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


/** 状态行：运行中任务（阶段+秒数）优先，其次上次失败，最后常规进度。 */
function statusText() {
    const st = getState();
    const chat = getContext()?.chat || [];
    const pending = st ? pendingCount(chat, st.summarizedUpTo) : 0;
    const lines = [...activities.values()].map((a) => formatStageText(a.stage, a.startedAt));
    if (!lines.length && lastFailure) lines.push(formatLastFailure(lastFailure));
    const trig = st ? resolveTriggers(worldIndex, st.triggers).length : 0;
    lines.push(`已总结到第 ${(st?.summarizedUpTo ?? -1) + 1} 楼 · 待总结 ${pending} 楼 · `
        + `已过 ${st?.roundsSinceRun ?? 0}/${settings.intervalRounds} 轮 · 模式${settings.pipelineMode} · `
        + `接管${st?.takeoverEnabled ? `开（本轮触发 ${trig} 条）` : '关'} · 单段上限 ${effectiveChunkLimit(settings)} 字${apiReady() ? '' : ' · 未配置便宜模型'}`);
    return lines.join('\n');
}

function updateStatusLine() {
    const el = $('#stml_status');
    if (el) el.textContent = statusText();
}

function triggerSummaryText() {
    const st = getState();
    if (!st?.takeoverEnabled) return '接管未开启：只注入档案。';
    const resolved = resolveTriggers(worldIndex, st.triggers);
    if (!resolved.length) {
        return st.triggers.length
            ? '本轮触发：索引未加载，注入暂不可用（点「重建索引」或等下次流水线）。'
            : '本轮触发：无（等流水线选条目，或在下面索引里手动选）。';
    }
    return '本轮触发：' + resolved.map((t) => `${t.id}:${WEIGHT_LABEL[t.weight]}（${t.entry.title}）`).join(' ');
}

let indexListSignature = '';

/** 索引列表：编号 标题 类型/常驻 长度 本轮权重下拉。签名没变不重渲染，防丢焦点。 */
function renderIndexList(force = false) {
    const box = $('#stml_index_list');
    if (!box) return;
    const st = getState();
    const signature = JSON.stringify([
        indexBooksKey, worldIndex.map((e) => e.fingerprint),
        worldIndex.filter((e) => st?.tagCache[e.fingerprint]).length,
        Boolean(st?.takeoverEnabled),
    ]);
    const hint = $('#stml_index_hint');
    if (hint) {
        if (!st?.worldBooks.length) hint.textContent = '还没选世界书。';
        else if (!worldIndex.length) hint.textContent = st.takeoverEnabled
            ? '索引还没建：打开接管/选书后会自动建，也可以点「重建索引」。'
            : '接管未开启：打开接管后自动建索引（选书后也可点「重建索引」预览本地目录）。';
        else {
            const tagged = worldIndex.filter((e) => st.tagCache[e.fingerprint]).length;
            hint.textContent = `索引共 ${worldIndex.length} 条`
                + (worldIndex.length > TAG_THRESHOLD
                    ? (apiReady() ? `，已打标签 ${tagged} 条（按条目指纹缓存，改了才重打）` : '，未配置模型只建本地索引、不打标签')
                    : `（不超过 ${TAG_THRESHOLD} 条，只用本地目录不打标签）`);
        }
    }
    if (!force && signature === indexListSignature) { syncTriggerSelects(); return; }
    indexListSignature = signature;
    if (!worldIndex.length) { box.innerHTML = ''; return; }
    const resolved = new Map(resolveTriggers(worldIndex, st?.triggers || []).map((t) => [t.id, t.weight]));
    const disabled = st?.takeoverEnabled ? '' : 'disabled';
    box.innerHTML = worldIndex.map((e) => {
        const tag = st?.tagCache[e.fingerprint];
        const meta = [e.constant ? '常驻' : '', tag ? `类型:${tag.type}` : '', `${e.length}字`].filter(Boolean).join(' · ');
        const cur = resolved.get(e.id) || '';
        return `<div class="stml_index_row">
          <span class="stml_index_main">#${e.id} ${esc(e.title)} <span class="stml_hint">《${esc(e.book)}》 ${esc(meta)}</span></span>
          <select data-trigger-id="${e.id}" ${disabled} title="本轮权重">
            <option value="" ${cur === '' ? 'selected' : ''}>不触发</option>
            ${WEIGHTS.map((w) => `<option value="${w}" ${cur === w ? 'selected' : ''}>${WEIGHT_LABEL[w]}</option>`).join('')}
          </select>
        </div>`;
    }).join('');
    box.querySelectorAll('select[data-trigger-id]').forEach((sel) => {
        sel.addEventListener('change', async () => {
            const state = getState();
            const entry = worldIndex.find((e) => e.id === Number(sel.dataset.triggerId));
            if (!state || !entry) return;
            state.triggers = state.triggers.filter((t) => !(t.book === entry.book && String(t.uid) === String(entry.uid)));
            if (sel.value) {
                state.triggers.push({ id: entry.id, weight: sel.value, book: entry.book, uid: entry.uid, fp: entry.fingerprint });
            }
            await saveState();
            refreshInjection(); // 手动改动立即注入生效
            renderPanel();
        });
    });
}

/** 触发变化时同步下拉值（不整表重渲染）；正在操作的下拉不动。 */
function syncTriggerSelects() {
    const box = $('#stml_index_list');
    if (!box) return;
    const st = getState();
    const resolved = new Map(resolveTriggers(worldIndex, st?.triggers || []).map((t) => [t.id, t.weight]));
    box.querySelectorAll('select[data-trigger-id]').forEach((sel) => {
        if (document.activeElement === sel) return;
        sel.value = resolved.get(Number(sel.dataset.triggerId)) || '';
        sel.disabled = !st?.takeoverEnabled;
    });
}

let floorListSignature = '';
/** 逐楼小结列表：每条可单独删除；签名没变不重渲染。 */
function renderFloorList() {
    const box = $('#stml_floor_list');
    if (!box) return;
    const st = getState();
    const list = st?.floorSummaries || [];
    const inj = buildFloorInjection(list, settings.floorSummaryInjectChars);
    const hint = $('#stml_floor_hint');
    if (hint) {
        hint.textContent = !list.length
            ? '还没有逐楼小结：下次流水线总结时开始积累（已总结的旧楼层不回补）。'
            : `共 ${list.length} 条 · ${settings.floorBookSyncEnabled ? '世界书常驻注入 ' + list.length + ' 条' : '内部注入 ' + (settings.floorSummaryEnabled ? inj.injectedCount : 0) + ' 条（约 ' + inj.totalChars + ' 字）'}`
            + (inj.droppedCount ? ` · 最旧 ${inj.droppedCount} 条超上限未注入（存储保留）` : '')
            + (settings.floorSummaryEnabled ? '' : ' · 注入已关闭');
    }
    const bookHint = $('#stml_floor_book_hint');
    if (bookHint) {
        bookHint.textContent = !settings.floorBookSyncEnabled
            ? '世界书同步已关：逐楼小结走内部注入（最近深度4 / 更早深度8）。'
            : `同步到世界书《${st?.floorBookName || '前置剧情-…'}》：每条常驻条目、按楼号排序、最近深度4/更早深度8；内部逐楼注入已关防双份。`
            + (floorBookBindState === 'bound' ? '已自动绑为角色附加世界书。'
                : floorBookBindState === 'manual' ? '未能自动绑定，请在酒馆世界书里手动启用这本书（或绑到角色附加世界书）。'
                : '首次同步后自动建书并尝试绑为角色附加世界书。');
    }
    const signature = JSON.stringify([list.map((e) => e.from + '-' + e.to + ':' + e.text.length), settings.floorSummaryEnabled, settings.floorSummaryInjectChars, settings.floorBookSyncEnabled, st?.floorBookName, floorBookBindState]);
    if (signature === floorListSignature) return;
    floorListSignature = signature;
    box.innerHTML = list.length
        ? list.map((e, i) => `<div class="stml_floor_row"><span class="stml_floor_main">${esc(formatFloorLine(e))}</span><button type="button" data-floor-del="${i}" class="stml_danger">删</button></div>`).join('')
        : '<span class="stml_hint">（空）</span>';
    box.querySelectorAll('button[data-floor-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const state = getState();
            if (!state) return;
            state.floorSummaries.splice(Number(btn.dataset.floorDel), 1);
            floorListSignature = '';
            await saveState();
            await syncFloorBook();
            refreshInjection();
            renderPanel();
        });
    });
}

function renderPanel() {
    const panel = $('#stml_panel');
    if (!panel) return;
    const st = getState();
    const chat = getContext()?.chat || [];
    const changedAt = st ? findHistoryChange(chat, st.summarizedUpTo, st.fingerprints) : -1;
    updateStatusLine();
    $('#stml_history_warn').hidden = changedAt < 0;
    const ta = $('#stml_archive');
    if (document.activeElement !== ta) ta.value = st?.archive || '';
    const runBtn = $('#stml_run_pipeline');
    if (runBtn) runBtn.textContent = pipelineRunning ? '停止流水线' : '立即运行流水线';
    const idxBtn = $('#stml_rebuild_index');
    if (idxBtn) idxBtn.textContent = indexBuilding ? '停止建索引' : '重建索引';
    const guidanceTa = $('#stml_guidance');
    if (guidanceTa && document.activeElement !== guidanceTa) guidanceTa.value = st?.guidance || '';
    const takeover = $('#stml_takeover');
    if (takeover && document.activeElement !== takeover) takeover.checked = Boolean(st?.takeoverEnabled);
    const legacy = $('#stml_legacy_digest');
    if (legacy) legacy.hidden = !st?.worldDigest?.trim();
    const summary = $('#stml_trigger_summary');
    if (summary) summary.textContent = triggerSummaryText();
    renderFloorList();
    renderIndexList();
}

/** 渲染世界书多选列表；已选但不在酒馆列表里的（手动添加）也显示。 */
async function renderWorldList() {
    const box = $('#stml_world_list');
    if (!box) return;
    const st = getState();
    const selected = new Set(st?.worldBooks || []);
    const names = await listWorldBookNames().catch(() => []);
    const all = [...new Set([...names, ...selected])];
    if (!all.length) {
        box.innerHTML = '<span class="stml_hint">没读到酒馆的世界书列表（版本较旧？），请在下面手动输入世界书名添加。</span>';
        return;
    }
    box.innerHTML = all.map((name) => `
        <label class="stml_check stml_world_item">
          <input type="checkbox" data-world="${esc(name)}" ${selected.has(name) ? 'checked' : ''}>${esc(name)}
        </label>`).join('');
    box.querySelectorAll('input[data-world]').forEach((input) => {
        input.addEventListener('change', async () => {
            const state = getState();
            if (!state) return;
            const name = input.dataset.world;
            state.worldBooks = input.checked
                ? [...new Set([...state.worldBooks, name])]
                : state.worldBooks.filter((n) => n !== name);
            if (!input.checked) state.triggers = state.triggers.filter((t) => t.book !== name);
            await saveState();
            worldIndex = []; indexBooksKey = '';
            refreshInjection();
            renderPanel();
            // 选书且接管开着：自动建索引（含打标签）；接管关只存选择不花钱
            if (state.takeoverEnabled && state.worldBooks.length) buildIndexOnly();
        });
    });
}

let fetchedModels = [];
function renderModelSelect() {
    const sel = $('#stml_model_select');
    if (!sel) return;
    sel.innerHTML = buildModelOptions(fetchedModels, settings.model)
        .map((o) => `<option value="${esc(o.value)}" ${o.selected ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
}

function updateChunkHint() {
    const el = $('#stml_chunk_hint');
    if (!el) return;
    const learned = settings.learnedChunkLimits?.[settings.model?.trim()];
    el.textContent = '模型吃得下就一次多吃、少调用省用量；输入超限会自动降档重试（设定→6000→3000→1500→800），'
        + '并记住这个模型能吃下的档位，下次直接用那一档。小上限免费模型会自动降到能用的档，不用手动改。'
        + (learned ? `当前模型已记住成功档位 ${learned} 字。` : '');
}

function renderProfileSelect() {
    const sel = $('#stml_profile_select');
    if (!sel) return;
    const profiles = sanitizeApiProfiles(settings.apiProfiles);
    sel.innerHTML = profiles.length
        ? profiles.map((p) => `<option value="${esc(p.name)}" ${p.name === settings.activeProfileName ? 'selected' : ''}>${esc(p.name)}</option>`).join('')
        : '<option value="">（暂无方案）</option>';
    const nameInput = $('#stml_profile_name');
    if (nameInput && document.activeElement !== nameInput) nameInput.value = settings.activeProfileName || '';
}

function fillSettingsForm() {
    renderProfileSelect();
    $('#stml_api_base').value = settings.apiBase;
    $('#stml_api_key').value = settings.apiKey;
    $('#stml_model').value = settings.model;
    renderModelSelect();
    $('#stml_auto').checked = settings.autoEnabled;
    document.querySelectorAll('input[name="stml_interval_choice"]').forEach((r) => {
        r.checked = r.value === settings.intervalChoice;
    });
    $('#stml_interval_custom').value = settings.intervalRounds;
    $('#stml_interval_custom').disabled = settings.intervalChoice !== 'custom';
    document.querySelectorAll('input[name="stml_pipeline_mode"]').forEach((r) => {
        r.checked = r.value === settings.pipelineMode;
    });
    $('#stml_constant_weight').value = settings.constantWeight;
    $('#stml_inject').checked = settings.injectEnabled;
    $('#stml_depth').value = settings.injectDepth;
    $('#stml_hide').checked = settings.hideEnabled;
    $('#stml_keep').value = settings.hideKeepRecent;
    $('#stml_guidance_depth').value = settings.guidanceDepth;
    $('#stml_chunk_chars').value = settings.summaryChunkChars;
    $('#stml_floor_inject').checked = settings.floorSummaryEnabled;
    $('#stml_floor_book_sync').checked = settings.floorBookSyncEnabled;
    $('#stml_floor_chars').value = settings.floorSummaryInjectChars;
    $('#stml_scroll_top_toggle').checked = settings.scrollTopEnabled !== false;
    updateChunkHint();
}

function bindPanel() {
    const dlg = $('#stml_dialog');
    $('#stml_close').onclick = () => dlg.close();
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', stopStatusTimer);

    const bind = (id, key, parse = (v) => v, after) => {
        $(id).addEventListener('change', (e) => {
            settings[key] = parse(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
            saveSettings();
            warnedNoConfig = false;
            after?.();
            renderPanel();
        });
    };
    bind('#stml_api_base', 'apiBase', (v) => v.trim());
    bind('#stml_api_key', 'apiKey', (v) => v.trim());
    bind('#stml_model', 'model', (v) => v.trim(), () => { renderModelSelect(); updateChunkHint(); });
    $('#stml_model_select').addEventListener('change', (e) => {
        if (!e.target.value) return;
        settings.model = e.target.value;
        $('#stml_model').value = settings.model;
        saveSettings();
        warnedNoConfig = false;
        updateChunkHint();
        renderPanel();
        toast('success', `已选择模型「${settings.model}」`);
    });
    $('#stml_profile_select').addEventListener('change', (e) => {
        if (!e.target.value) return;
        if (!applyApiProfile(settings, e.target.value)) return;
        fetchedModels = [];
        saveSettings();
        warnedNoConfig = false;
        fillSettingsForm();
        renderPanel();
        toast('success', `已切换到方案「${settings.activeProfileName}」`);
    });
    $('#stml_profile_save').onclick = () => {
        const name = $('#stml_profile_name').value.trim() || settings.activeProfileName || '默认方案';
        // 以面板当前填写为准（可能还没失焦触发 change）
        settings.apiBase = $('#stml_api_base').value.trim();
        settings.apiKey = $('#stml_api_key').value.trim();
        settings.model = $('#stml_model').value.trim();
        settings.apiProfiles = upsertApiProfile(settings.apiProfiles, {
            name, apiBase: settings.apiBase, apiKey: settings.apiKey, model: settings.model,
        });
        settings.activeProfileName = name;
        saveSettings();
        warnedNoConfig = false;
        renderProfileSelect();
        renderPanel();
        toast('success', `方案「${name}」已保存`);
    };
    $('#stml_profile_delete').onclick = () => {
        const name = $('#stml_profile_select').value || settings.activeProfileName;
        if (!name) { toast('info', '没有可删除的方案'); return; }
        if (!confirm(`删除方案「${name}」？当前填写的地址/Key/模型保留，只删方案记录。`)) return;
        settings.apiProfiles = deleteApiProfile(settings.apiProfiles, name);
        if (settings.activeProfileName === name) settings.activeProfileName = '';
        saveSettings();
        renderProfileSelect();
        renderPanel();
        toast('success', `方案「${name}」已删除`);
    };
    bind('#stml_auto', 'autoEnabled', Boolean);
    bind('#stml_scroll_top_toggle', 'scrollTopEnabled', Boolean, mountScrollTopButton);
    $('#stml_scroll_top_reset').onclick = () => {
        settings.scrollTopPos = null;
        saveSettings();
        mountScrollTopButton();
        toast('success', '回顶按钮位置已重置');
    };
    bind('#stml_inject', 'injectEnabled', Boolean, refreshInjection);
    bind('#stml_depth', 'injectDepth', clampDepth, refreshInjection);
    bind('#stml_hide', 'hideEnabled', Boolean, async () => { applyHide(); await getContext()?.saveChat?.(); });
    bind('#stml_keep', 'hideKeepRecent', (v) => Math.max(0, Number(v) || 0), applyHide);
    bind('#stml_guidance_depth', 'guidanceDepth', clampDepth, refreshInjection);
    bind('#stml_floor_inject', 'floorSummaryEnabled', Boolean, refreshInjection);
    bind('#stml_floor_book_sync', 'floorBookSyncEnabled', Boolean, () => { refreshInjection(); syncFloorBook({ quiet: false }); });
    bind('#stml_floor_chars', 'floorSummaryInjectChars', clampFloorInjectChars, refreshInjection);
    $('#stml_floor_clear').onclick = async () => {
        const st = getState();
        if (!st?.floorSummaries?.length) { toast('info', '逐楼小结已经是空的'); return; }
        if (!confirm(`清空本聊天全部 ${st.floorSummaries.length} 条逐楼小结？主线档案保留。`)) return;
        st.floorSummaries = [];
        floorListSignature = '';
        await saveState();
        await syncFloorBook();
        refreshInjection();
        renderPanel();
        toast('success', '逐楼小结已清空');
    };
    bind('#stml_constant_weight', 'constantWeight');
    $('#stml_chunk_chars').addEventListener('change', (e) => {
        settings.summaryChunkChars = clampChunkChars(e.target.value);
        e.target.value = settings.summaryChunkChars;
        // 改了设定就让当前模型重新从设定值试起，否则旧的低档位会一直压着新设定
        const modelName = settings.model?.trim();
        if (modelName && settings.learnedChunkLimits[modelName] != null) {
            settings.learnedChunkLimits = { ...settings.learnedChunkLimits };
            delete settings.learnedChunkLimits[modelName];
        }
        saveSettings();
        updateChunkHint();
        renderPanel();
    });

    document.querySelectorAll('input[name="stml_interval_choice"]').forEach((r) => {
        r.addEventListener('change', () => {
            settings.intervalChoice = r.value;
            if (r.value !== 'custom') settings.intervalRounds = Number(r.value);
            else settings.intervalRounds = Math.max(1, Number($('#stml_interval_custom').value) || settings.intervalRounds);
            $('#stml_interval_custom').disabled = r.value !== 'custom';
            saveSettings();
            renderPanel();
        });
    });
    $('#stml_interval_custom').addEventListener('change', (e) => {
        settings.intervalChoice = 'custom';
        settings.intervalRounds = Math.max(1, Math.min(100, Number(e.target.value) || 2));
        e.target.value = settings.intervalRounds;
        saveSettings();
        renderPanel();
    });
    document.querySelectorAll('input[name="stml_pipeline_mode"]').forEach((r) => {
        r.addEventListener('change', () => {
            settings.pipelineMode = r.value;
            saveSettings();
            renderPanel();
        });
    });

    $('#stml_takeover').addEventListener('change', async (e) => {
        const st = getState();
        if (!st) return;
        st.takeoverEnabled = e.target.checked;
        await saveState();
        refreshInjection(); // 关 = 立刻撤下触发与指导注入，只剩档案
        renderPanel();
        if (st.takeoverEnabled) {
            if (st.worldBooks.length) buildIndexOnly();
            else toast('info', '接管已开启：再勾选要接管的世界书，就会自动建索引');
        }
    });
    $('#stml_world_refresh').onclick = () => renderWorldList();
    $('#stml_world_add').onclick = async () => {
        const name = $('#stml_world_manual').value.trim();
        const st = getState();
        if (!name || !st) return;
        st.worldBooks = [...new Set([...st.worldBooks, name])];
        $('#stml_world_manual').value = '';
        await saveState();
        worldIndex = []; indexBooksKey = '';
        renderWorldList();
        renderPanel();
        if (st.takeoverEnabled) buildIndexOnly();
    };
    $('#stml_rebuild_index').onclick = () => {
        if (indexBuilding) indexCtrl?.abort();
        else buildIndexOnly({ manual: true });
    };
    $('#stml_save_guidance').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.guidance = $('#stml_guidance').value.trim();
        await saveState();
        refreshInjection();
        toast('success', '指导已保存');
    };
    $('#stml_delete_guidance').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.guidance = '';
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', '指导已删除，本轮不再注入（下次流水线会重新生成）');
    };

    $('#stml_run_pipeline').onclick = () => {
        if (pipelineRunning) pipelineCtrl?.abort();
        else runPipeline({ manual: true });
    };
    $('#stml_save_archive').onclick = async () => {
        const st = getState();
        if (!st) return;
        st.archive = $('#stml_archive').value.trim();
        st.updatedAt = Date.now();
        await saveState();
        refreshInjection();
        toast('success', '档案已保存');
    };
    $('#stml_clear').onclick = async () => {
        if (!confirm('清空本聊天的档案、逐楼小结、总结进度和指导？选书、接管开关、索引标签和本轮触发保留，聊天记录本身不受影响。')) return;
        const ctx = getContext();
        if (ctx?.chatMetadata) {
            const old = getState();
            ctx.chatMetadata[META_KEY] = {
                archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0,
                worldBooks: old?.worldBooks || [], worldDigest: old?.worldDigest || '',
                guidance: '', guidanceEnabled: old?.guidanceEnabled || false,
                takeoverEnabled: old?.takeoverEnabled || false,
                triggers: old?.triggers || [], tagCache: old?.tagCache || {}, roundsSinceRun: 0, floorSummaries: [],
            };
        }
        applyHide();
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', '本聊天档案已清空');
    };
    $('#stml_reset_progress').onclick = async () => {
        const st = getState();
        const chat = getContext()?.chat || [];
        if (!st) return;
        const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
        if (changedAt >= 0) {
            st.summarizedUpTo = changedAt - 1;
            st.fingerprints.length = changedAt;
            await saveState();
            applyHide();
        }
        warnedHistory = false;
        renderPanel();
        toast('info', '进度已重置到变动点前，档案保留，点「立即运行流水线」重新合并');
    };
    $('#stml_export').onclick = () => {
        const st = getState();
        const floors = (st?.floorSummaries || []).map(formatFloorLine).join('\n');
        const blob = new Blob([(st?.archive || '') + (floors ? '\n\n【逐楼小结】\n' + floors : '')], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = '剧情档案.txt';
        a.click();
        URL.revokeObjectURL(a.href);
    };
    $('#stml_import_btn').onclick = () => $('#stml_import').click();
    $('#stml_import').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = normalizeArchive(await file.text());
        const st = getState();
        if (!st) return;
        st.archive = text;
        st.updatedAt = Date.now();
        await saveState();
        refreshInjection();
        renderPanel();
        toast('success', validateArchive(text).ok ? '档案已导入' : '档案已导入（标题不完整，建议检查）');
        e.target.value = '';
    };
    $('#stml_fetch_models').onclick = async () => {
        const t0 = Date.now();
        setActivity('test', '获取模型列表，等待 API 返回');
        try {
            const models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            fetchedModels = models;
            renderModelSelect();
            if (!models.length) {
                noteFailure('test', '获取模型列表', '接口返回了空列表，请检查 API 地址是否填对（应以 /v1 结尾）');
                toast('warning', '获取到 0 个模型：请检查 API 地址是否填对（应以 /v1 结尾）');
                return;
            }
            const warn = modelSelectWarning(models.length, $('#stml_model_select')?.options.length ?? 0);
            if (warn) {
                noteFailure('test', '获取模型列表', warn);
                toast('warning', warn);
                return;
            }
            clearFailure('test');
            toast('success', `已获取 ${models.length} 个模型（耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒），点「模型（下拉选择）」选择`);
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '获取模型列表', msg);
            toast('error', '获取模型列表失败：' + msg);
        } finally { clearActivity('test'); }
    };
    $('#stml_test').onclick = async () => {
        const t0 = Date.now();
        setActivity('test', '测试连接，等待 API 返回');
        let models;
        try {
            models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            fetchedModels = models; renderModelSelect();
        } catch (err) {
            const msg = describeApiError(err, 30000);
            noteFailure('test', '测试连接', msg);
            toast('error', '连接失败（地址都不通）：' + msg);
            clearActivity('test');
            return;
        }
        const cur = settings.model?.trim();
        const warn = cur && models.length && !models.includes(cur) ? `；注意：当前填的模型「${cur}」不在列表里` : '';
        if (!cur) {
            noteFailure('test', '测试连接', '地址通，但还没填模型名，没法验证模型是否干活');
            toast('warning', `地址通：获取到 ${models.length} 个模型，但还没填模型名，填上再测模型是否真的回复`);
            clearActivity('test');
            return;
        }
        // 地址通不等于模型干活：再发一条极短真实调用验证
        setActivity('test', `地址通（${models.length} 个模型），正在验证模型「${cur}」是否真的回复`);
        const t1 = Date.now();
        try {
            const json = await apiFetch('/chat/completions', {
                method: 'POST', timeout: 20000,
                body: JSON.stringify({
                    model: cur,
                    messages: [{ role: 'user', content: '只回复两个字：正常' }],
                    temperature: 0, max_tokens: 10,
                }),
            });
            const reply = stripFences(extractContent(json)).trim();
            if (!reply) throw new Error('模型返回了空内容');
            clearFailure('test');
            toast('success', `连接正常：${models.length} 个模型，模型「${cur}」真的回复了「${reply.slice(0, 20)}」，调用耗时 ${((Date.now() - t1) / 1000).toFixed(1)} 秒（总耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）${warn}`);
        } catch (err) {
            const msg = describeApiError(err, 20000);
            noteFailure('test', '测试连接', `地址通但模型调用失败：${msg}`);
            toast('error', `地址通（${models.length} 个模型），但模型「${cur}」调用失败：${msg}${warn}`);
        } finally { clearActivity('test'); }
    };
}

function openPanel() {
    if (!$('#stml_dialog')) {
        document.body.insertAdjacentHTML('beforeend', panelHtml());
        bindPanel();
    }
    mountScrollTopButton();
    fillSettingsForm();
    renderPanel();
    renderWorldList();
    ensureLocalIndexQuiet();
    const dlg = $('#stml_dialog');
    if (!dlg.open) dlg.showModal();
    ensureStatusTimer();
}


/* ---------------- 回本轮回复顶部悬浮钮 ---------------- */

function scrollToLastAiReply() {
    const chat = getContext()?.chat || [];
    const idx = lastAiReplyIndex(chat);
    // 优先按 mesid 精确找最后一条 AI 回复；DOM 与 chat 对不上时退到选择器找最后一条非用户消息
    let el = null;
    if (idx >= 0) {
        const matches = document.querySelectorAll(`#chat .mes[mesid="${idx}"]`);
        el = matches[matches.length - 1] || null;
    }
    if (!el) {
        const els = document.querySelectorAll('#chat .mes[is_user="false"]:not([is_system="true"])');
        el = els[els.length - 1] || null;
    }
    const box = document.querySelector('#chat');
    if (el && box?.contains(el)) {
        // 直接算聊天容器滚动量，比 scrollIntoView 在嵌套布局里更稳
        const top = box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        return;
    }
    if (el) { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
    if (box) box.scrollTop = 0; // 兜底：滚到聊天容器顶部
}

function applyScrollTopStyle(btn) {
    // 内联 !important：主题或缓存的旧 style.css 都盖不掉，真机看不见多半栽在这
    const s = btn.style;
    const set = (k, v) => s.setProperty(k, v, 'important');
    set('position', 'fixed');
    // 不能用 bottom：酒馆主题给 html 加了 transform 且高度为 0，fixed 的包含块变成 html，
    // bottom:170px 会把按钮算到视口上方（真机看不见的真凶）。改用 top 按视口高定位。
    set('bottom', 'auto');
    const pos = sanitizeScrollTopPos(settings.scrollTopPos);
    if (pos) {
        // 拖动过：按比例还原像素并钳制在视口内（窗口变化也不出屏）
        const px = scrollTopPosToPx(pos, innerWidth, innerHeight, SCROLL_TOP_SIZE);
        set('left', px.x + 'px'); set('right', 'auto'); set('top', px.y + 'px');
    } else {
        set('left', 'auto'); set('right', '12px');
        set('top', CSS.supports?.('top', 'calc(100dvh - 216px)') ? 'calc(100dvh - 216px)' : 'calc(100vh - 216px)');
    }
    set('touch-action', 'none'); set('user-select', 'none'); set('-webkit-user-select', 'none');
    set('z-index', '99998'); set('width', '46px'); set('height', '46px');
    set('border-radius', '50%'); set('border', '2px solid rgba(255,255,255,.85)');
    set('background', 'rgba(20,20,32,.92)'); set('color', '#fff');
    set('font-size', '22px'); set('line-height', '1'); set('cursor', 'pointer');
    set('opacity', '1'); set('visibility', 'visible'); set('pointer-events', 'auto');
    set('align-items', 'center'); set('justify-content', 'center');
    set('box-shadow', '0 2px 10px rgba(0,0,0,.45)'); set('padding', '0'); set('margin', '0');
}

function bindScrollTopDrag(btn) {
    let drag = null; // {id,startX,startY,left,top,moved}
    let suppressClick = false;
    btn.addEventListener('click', () => {
        if (suppressClick) { suppressClick = false; return; } // 拖动松手不触发回顶
        scrollToLastAiReply();
    });
    btn.addEventListener('pointerdown', (e) => {
        if (e.isPrimary === false || (e.pointerType === 'mouse' && e.button !== 0)) return;
        const r = btn.getBoundingClientRect();
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, left: r.left, top: r.top, moved: false };
        try { btn.setPointerCapture(e.pointerId); } catch { /* 老浏览器无捕获也能拖 */ }
    });
    btn.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX; const dy = e.clientY - drag.startY;
        if (!drag.moved && !isScrollTopDrag(dx, dy)) return; // 8px 内算点击抖动
        drag.moved = true;
        e.preventDefault();
        const px = clampScrollTopPx(drag.left + dx, drag.top + dy, innerWidth, innerHeight, SCROLL_TOP_SIZE);
        btn.style.setProperty('left', px.x + 'px', 'important');
        btn.style.setProperty('right', 'auto', 'important');
        btn.style.setProperty('top', px.y + 'px', 'important');
    });
    const finish = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const moved = drag.moved; drag = null;
        if (!moved) return;
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 350);
        const r = btn.getBoundingClientRect();
        settings.scrollTopPos = scrollTopPxToPos(r.left, r.top, innerWidth, innerHeight, SCROLL_TOP_SIZE);
        saveSettings();
    };
    btn.addEventListener('pointerup', finish);
    btn.addEventListener('pointercancel', finish);
}

function mountScrollTopButton() {
    if (!document.body) return;
    let btn = $('#stml_scroll_top');
    if (!btn) {
        btn = document.createElement('button');
        btn.id = 'stml_scroll_top';
        btn.type = 'button';
        btn.textContent = '↑';
        btn.title = '回到本轮回复顶部';
        btn.setAttribute('aria-label', '回到本轮回复顶部');
        btn.title = '回到本轮回复顶部（可拖动）';
        bindScrollTopDrag(btn);
        document.body.append(btn);
    } else if (btn.parentElement !== document.body) {
        document.body.append(btn); // 被主题/布局挪走过就搬回 body 末尾
    }
    const on = settings.scrollTopEnabled !== false; // 旧设置没这个字段 = 开
    btn.hidden = !on;
    applyScrollTopStyle(btn);
    btn.style.setProperty('display', on ? 'flex' : 'none', 'important');
    if (on) {
        // 自检可见性：不在视口内或被盖成透明就重刷样式并搬到 body 末尾
        requestAnimationFrame(() => {
            if (settings.scrollTopEnabled === false || !btn.isConnected) return;
            const r = btn.getBoundingClientRect();
            const cs = getComputedStyle(btn);
            const visible = r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0
                && r.left < innerWidth && r.top < innerHeight
                && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
            if (!visible) {
                console.warn('[st-memory-lite] 回顶按钮自检不可见，已重刷样式', { rect: r.toJSON?.(), display: cs.display, visibility: cs.visibility, opacity: cs.opacity });
                document.body.append(btn);
                btn.hidden = false;
                applyScrollTopStyle(btn);
                btn.style.setProperty('display', 'flex', 'important');
                // 还不在视口内就按当前视口高写死 top（地址栏伸缩后下次重挂会再校正）
                const r2 = btn.getBoundingClientRect();
                if (!sanitizeScrollTopPos(settings.scrollTopPos) && (r2.top < 0 || r2.bottom > innerHeight)) {
                    btn.style.setProperty('top', Math.max(8, innerHeight - 216) + 'px', 'important');
                }
            }
        });
    }
}

function mountLauncher() {
    if ($('#stml_wand_button')) return;
    const menu = $('#extensionsMenu');
    if (menu) {
        const btn = document.createElement('div');
        btn.id = 'stml_wand_button';
        btn.className = 'list-group-item flex-container flexGap5';
        btn.innerHTML = '<div class="fa-solid fa-book-open extensionsMenuExtensionButton"></div><span>剧情档案</span>';
        btn.addEventListener('click', openPanel);
        menu.append(btn);
    } else {
        const btn = document.createElement('button');
        btn.id = 'stml_wand_button';
        btn.className = 'stml_floating';
        btn.textContent = '档案';
        btn.title = '轻量剧情档案';
        btn.addEventListener('click', openPanel);
        document.body.append(btn);
    }
}

/* ---------------- 初始化 ---------------- */

function onEvents(names, handler) {
    const ctx = getContext();
    const source = ctx?.eventSource || globalThis.eventSource;
    const types = ctx?.event_types || globalThis.event_types || {};
    if (typeof source?.on !== 'function') return;
    for (const name of names) if (types[name]) source.on(types[name], handler);
}

function init() {
    loadSettings();
    mountLauncher();
    mountScrollTopButton();
    setTimeout(mountLauncher, 2000); // 菜单可能晚于扩展加载出现，补挂一次
    // 按钮只在 init 挂一次的话，body 被重建/主题晚加载就没了；延迟补挂几次
    for (const ms of [500, 2000, 5000]) setTimeout(mountScrollTopButton, ms);
    addEventListener('resize', mountScrollTopButton); // 窗口变化把按钮钳回视口内
    refreshInjection();
    ensureLocalIndexQuiet();
    if (getState()?.floorSummaries?.length) syncFloorBook();
    onEvents(['MESSAGE_RECEIVED'], () => { mountScrollTopButton(); onAiReply(); });
    onEvents(['GENERATION_STARTED', 'MESSAGE_SENT'], refreshInjection);
    onEvents(['CHAT_CHANGED'], () => {
        mountScrollTopButton();
        warnedHistory = false;
        worldIndex = []; indexBooksKey = ''; indexListSignature = ''; floorListSignature = '';
        refreshInjection();
        applyHide();
        renderPanel();
        renderWorldList();
        ensureLocalIndexQuiet();
    });
    onEvents(['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED'], () => { renderPanel(); });
    console.log('[st-memory-lite] 已加载');
}

if (typeof document !== 'undefined' && globalThis.SillyTavern) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}
