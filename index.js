/**
 * ST Memory Lite — 轻量剧情档案
 * 滚动总结成一份结构化档案，按聊天存 metadata，生成前注入。
 * 总结走单独配置的便宜模型；未配置时绝不使用当前聊天模型。
 */

export const EXT_ID = 'st-memory-lite';
const META_KEY = 'st_memory_lite';
const HIDE_MARKER = '__st_memory_lite_hidden';
export const HEADINGS = ['【当前剧情】', '【关键事件链】', '【人物关系】', '【内心状态】', '【心理变化及原因】', '【未决事项】'];

export const DEFAULT_SETTINGS = {
    apiBase: '', apiKey: '', model: '',
    autoEnabled: true, interval: 10,
    injectEnabled: true, injectDepth: 2,
    hideEnabled: false, hideKeepRecent: 12,
};

/* ---------------- 纯逻辑（可单测） ---------------- */

/** 清洗消息正文：剥推理标签、生图等标签、HTML 噪音。 */
export function cleanText(raw) {
    let t = String(raw ?? '');
    t = t.replace(/<(think|analysis|reasoning|thinking)[\s\S]*?<\/\1>/gi, ' ');
    t = t.replace(/<(think|analysis|reasoning|thinking)>[\s\S]*$/gi, ' ');
    t = t.replace(/\[(image|voice|video)\][\s\S]*?\[\/\1\]/gi, ' ');
    t = t.replace(/\[(image|voice|video)[^\]]*\]/gi, ' ');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n');
    t = t.replace(/<[^>]+>/g, ' ');
    t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    return t.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 六个标题齐全且顺序正确才算合格档案。 */
export function validateArchive(text) {
    const t = String(text ?? '');
    let pos = -1;
    for (const h of HEADINGS) {
        const i = t.indexOf(h, pos + 1);
        if (i < 0) return { ok: false, missing: h };
        pos = i;
    }
    return { ok: true };
}

/** 去掉模型可能带的代码围栏和标题前废话。 */
export function normalizeArchive(text) {
    let t = String(text ?? '').trim();
    t = t.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
    const i = t.indexOf(HEADINGS[0]);
    if (i > 0) t = t.slice(i).trim();
    return t;
}

/** FNV-1a 指纹，用于检测已总结楼层被编辑/删除。 */
export function fingerprint(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36) + ':' + s.length;
}

const isCountable = (m) => Boolean(m) && !(m.is_system && !m.extra?.[HIDE_MARKER]);

/**
 * 选取增量楼层：summarizedUpTo 之后的可计数消息，最多 maxCount 条、maxChars 字。
 * 返回 { indices, text, lastIndex }，text 已标发言人并清洗。
 */
export function selectIncremental(chat, summarizedUpTo, { maxCount = 60, maxChars = 30000 } = {}) {
    const indices = [];
    const lines = [];
    let chars = 0;
    for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) {
        const m = chat[i];
        if (!isCountable(m)) continue;
        const body = cleanText(m.mes);
        if (!body) { indices.push(i); continue; }
        if (indices.length >= maxCount || (chars + body.length > maxChars && lines.length)) break;
        indices.push(i);
        chars += body.length;
        lines.push(`${m.is_user ? '用户' : (m.name || '角色')}：${body}`);
    }
    return { indices, text: lines.join('\n\n'), lastIndex: indices.length ? indices[indices.length - 1] : summarizedUpTo };
}

/** 距上次总结还有多少条可计数消息。 */
export function pendingCount(chat, summarizedUpTo) {
    let n = 0;
    for (let i = Math.max(0, summarizedUpTo + 1); i < (chat?.length || 0); i++) if (isCountable(chat[i])) n++;
    return n;
}

/**
 * 找第一个与已存指纹不符的已总结楼层；无变动返回 -1。
 * fingerprints[i] 是第 i 楼总结时的指纹（未总结/系统楼为 null）。
 */
export function findHistoryChange(chat, summarizedUpTo, fingerprints) {
    if (!Array.isArray(fingerprints)) return -1;
    for (let i = 0; i <= summarizedUpTo; i++) {
        const fp = fingerprints[i];
        if (!fp) continue;
        if (i >= (chat?.length || 0) || fingerprint(chat[i]?.mes) !== fp) return i;
    }
    return -1;
}

export function buildPrompt(oldArchive, newText) {
    return [
        '你是一个剧情档案维护员。下面给你一份旧档案和一段新对话，请把新对话合并进档案，输出更新后的完整档案。',
        '',
        '硬性规则：',
        '1. 只输出档案正文，不要解释、不要代码围栏。',
        '2. 必须按顺序使用这六个标题，一字不差：' + HEADINGS.join(' '),
        '3. 没变化的段落原样保留，只改动有变化的部分。',
        '4. 总长控制在约1500字以内；过时细节删掉，只留对后续剧情有用的。',
        '5. 不许脑补：内心状态只记对话中有依据的，没有依据写「未明示」。区分主观认知（某人以为）与客观事实（实际发生），不要混为一谈。',
        '6. 【内心状态】记主角的情绪、目标、以及他对其他人的看法；配角只记关系和一句话状态。',
        '7. 【心理变化及原因】记心理从什么变成什么，并写明是哪件事触发的。',
        '8. 【未决事项】记伏笔、秘密、误会、未兑现的承诺。',
        '',
        '旧档案：',
        oldArchive?.trim() ? oldArchive.trim() : '（空，这是第一次总结）',
        '',
        '新对话：',
        newText,
    ].join('\n');
}

export function normalizeApiBase(base) {
    return String(base ?? '').trim().replace(/\/+$/, '');
}

export function extractContent(json) {
    const c = json?.choices?.[0]?.message?.content;
    return typeof c === 'string' ? c : '';
}

export function parseModels(json) {
    const arr = Array.isArray(json?.data) ? json.data : [];
    return arr.map((m) => m?.id).filter((id) => typeof id === 'string' && id).sort();
}

/* ---------------- ST 宿主接触面 ---------------- */

const getContext = () => { try { return globalThis.SillyTavern?.getContext?.() || null; } catch { return null; } };
const toast = (type, msg) => {
    const t = globalThis.toastr;
    if (t?.[type]) t[type](msg, '剧情档案'); else console.log('[st-memory-lite]', msg);
};

let settings = { ...DEFAULT_SETTINGS };
let summarizing = false;
let warnedNoConfig = false;
let warnedHistory = false;

function loadSettings() {
    const ctx = getContext();
    const saved = ctx?.extensionSettings?.[EXT_ID];
    if (saved && typeof saved === 'object') settings = { ...DEFAULT_SETTINGS, ...saved };
    else {
        try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(EXT_ID) || '{}') }; } catch { /* 默认值 */ }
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

/** 当前聊天的档案状态；新聊天天然空白。 */
function getState() {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return null;
    const s = ctx.chatMetadata[META_KEY];
    if (!s || typeof s !== 'object') {
        ctx.chatMetadata[META_KEY] = { archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0 };
    }
    const st = ctx.chatMetadata[META_KEY];
    if (!Array.isArray(st.fingerprints)) st.fingerprints = [];
    return st;
}

async function saveState() {
    const ctx = getContext();
    try {
        if (typeof ctx?.saveMetadata === 'function') await ctx.saveMetadata();
        else await ctx?.saveChat?.();
    } catch (e) { console.warn('[st-memory-lite] 保存档案失败', e); }
}

function refreshInjection() {
    const ctx = getContext();
    if (typeof ctx?.setExtensionPrompt !== 'function') return;
    const st = getState();
    const archive = settings.injectEnabled ? (st?.archive || '').trim() : '';
    const text = archive
        ? '以下是本故事的剧情档案（此前剧情的总结），请据此保持人物、关系与心理状态连贯；与最近原文冲突时以原文为准。\n' + archive
        : '';
    // position 1 = IN_CHAT 按深度插入，role 0 = SYSTEM
    ctx.setExtensionPrompt(EXT_ID, text, 1, Math.max(0, Math.min(50, Number(settings.injectDepth) || 0)), false, 0);
}

/* ---------------- 总结 API ---------------- */

const apiReady = () => Boolean(normalizeApiBase(settings.apiBase) && settings.model?.trim());

async function apiFetch(path, options = {}) {
    const base = normalizeApiBase(settings.apiBase);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), options.timeout || 120000);
    try {
        const res = await fetch(base + path, {
            ...options,
            signal: ctrl.signal,
            headers: {
                'Content-Type': 'application/json',
                ...(settings.apiKey?.trim() ? { Authorization: `Bearer ${settings.apiKey.trim()}` } : {}),
                ...(options.headers || {}),
            },
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        if (!res.ok) throw new Error(`HTTP ${res.status}：${(json?.error?.message || text || '').slice(0, 200)}`);
        return json;
    } finally { clearTimeout(timer); }
}

async function callSummaryModel(prompt) {
    const json = await apiFetch('/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
            model: settings.model.trim(),
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
            max_tokens: 2500,
        }),
    });
    return normalizeArchive(extractContent(json));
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

/* ---------------- 总结主流程 ---------------- */

async function summarize({ manual = false } = {}) {
    if (summarizing) { if (manual) toast('info', '正在总结中，稍等'); return false; }
    const ctx = getContext();
    const chat = ctx?.chat;
    const st = getState();
    if (!Array.isArray(chat) || !st) return false;
    if (!apiReady()) {
        if (manual || !warnedNoConfig) toast('warning', '还没配置总结模型：打开剧情档案面板填 API 地址和模型（不会使用当前聊天模型）');
        warnedNoConfig = true;
        return false;
    }
    const changedAt = findHistoryChange(chat, st.summarizedUpTo, st.fingerprints);
    if (changedAt >= 0) {
        if (manual || !warnedHistory) toast('warning', `检测到第 ${changedAt + 1} 楼起历史有变动，请在面板里重置进度后重新总结`);
        warnedHistory = true;
        renderPanel();
        return false;
    }
    const chunk = selectIncremental(chat, st.summarizedUpTo);
    if (!chunk.text) { if (manual) toast('info', '没有新楼层需要总结'); return false; }

    summarizing = true;
    renderPanel();
    const chatRef = chat;
    const metaRef = ctx.chatMetadata;
    try {
        let result = await callSummaryModel(buildPrompt(st.archive, chunk.text));
        if (!validateArchive(result).ok) {
            result = await callSummaryModel(buildPrompt(st.archive, chunk.text)
                + '\n\n注意：上次输出缺少必需标题。这次必须完整输出六个标题段落：' + HEADINGS.join(' '));
        }
        const check = validateArchive(result);
        if (!check.ok) throw new Error(`总结结果缺少标题 ${check.missing}，已保留旧档案`);
        // 总结期间切了聊天就丢弃，避免写进别的故事
        if (getContext()?.chat !== chatRef || getContext()?.chatMetadata !== metaRef) return false;
        st.archive = result;
        st.summarizedUpTo = chunk.lastIndex;
        for (let i = 0; i <= chunk.lastIndex; i++) {
            st.fingerprints[i] = isCountable(chat[i]) ? fingerprint(chat[i]?.mes) : null;
        }
        st.updatedAt = Date.now();
        warnedHistory = false;
        await saveState();
        refreshInjection();
        applyHide();
        toast('success', `档案已更新，总结到第 ${chunk.lastIndex + 1} 楼`);
        return true;
    } catch (e) {
        toast('error', '总结失败，进度未推进，下次会自动重试：' + (e?.message || e));
        return false;
    } finally {
        summarizing = false;
        renderPanel();
        // 积压太多时一轮只吃一段，自动接着吃下一段
        if (settings.autoEnabled && pendingCount(getContext()?.chat || [], getState()?.summarizedUpTo ?? -1) >= settings.interval) {
            setTimeout(() => summarize(), 500);
        }
    }
}

function maybeAutoSummarize() {
    if (!settings.autoEnabled || summarizing) return;
    const st = getState();
    const chat = getContext()?.chat;
    if (!st || !Array.isArray(chat)) return;
    if (pendingCount(chat, st.summarizedUpTo) >= Math.max(1, Number(settings.interval) || 10)) summarize();
}

/* ---------------- 面板 ---------------- */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function panelHtml() {
    return `
    <dialog id="stml_dialog"><div id="stml_panel">
      <div class="stml_head"><b>轻量剧情档案</b><button id="stml_close" type="button">✕</button></div>
      <div id="stml_status" class="stml_status"></div>
      <div id="stml_history_warn" class="stml_warn" hidden>
        检测到已总结楼层被编辑或删除，档案可能与原文对不上。
        <button id="stml_reset_progress" type="button">从变动点前重新总结</button>
      </div>
      <textarea id="stml_archive" rows="14" placeholder="档案是空的。配置好总结模型后，聊满间隔楼层会自动总结，也可以点「立即总结」。"></textarea>
      <div class="stml_row">
        <button id="stml_summarize" type="button">立即总结</button>
        <button id="stml_save_archive" type="button">保存档案修改</button>
        <button id="stml_export" type="button">导出</button>
        <button id="stml_import_btn" type="button">导入</button>
        <input id="stml_import" type="file" accept=".txt,text/plain" hidden>
        <button id="stml_clear" type="button" class="stml_danger">清空本聊天档案</button>
      </div>
      <fieldset><legend>总结模型（单独配置，不用主模型额度）</legend>
        <label>API 地址<input id="stml_api_base" type="text" placeholder="https://example.com/v1"></label>
        <label>API Key<input id="stml_api_key" type="password" autocomplete="off"></label>
        <label>模型<input id="stml_model" type="text" list="stml_models" placeholder="便宜小模型即可"><datalist id="stml_models"></datalist></label>
        <div class="stml_row">
          <button id="stml_fetch_models" type="button">获取模型列表</button>
          <button id="stml_test" type="button">测试连接</button>
        </div>
      </fieldset>
      <fieldset><legend>设置</legend>
        <label class="stml_check"><input id="stml_auto" type="checkbox">自动总结</label>
        <label>每几楼总结一次<input id="stml_interval" type="number" min="1" max="200"></label>
        <label class="stml_check"><input id="stml_inject" type="checkbox">注入档案到上下文</label>
        <label>注入深度<input id="stml_depth" type="number" min="0" max="50"></label>
        <label class="stml_check"><input id="stml_hide" type="checkbox">隐藏已总结的旧楼层（省 token）</label>
        <label>保留最近几楼原文<input id="stml_keep" type="number" min="0" max="200"></label>
      </fieldset>
    </div></dialog>`;
}

function renderPanel() {
    const panel = $('#stml_panel');
    if (!panel) return;
    const st = getState();
    const chat = getContext()?.chat || [];
    const pending = st ? pendingCount(chat, st.summarizedUpTo) : 0;
    const changedAt = st ? findHistoryChange(chat, st.summarizedUpTo, st.fingerprints) : -1;
    $('#stml_status').textContent = summarizing
        ? '正在总结中…（不影响你继续聊天）'
        : `已总结到第 ${(st?.summarizedUpTo ?? -1) + 1} 楼 · 待总结 ${pending} 楼 · 距下次自动总结还差 ${Math.max(0, settings.interval - pending)} 楼${apiReady() ? '' : ' · 未配置总结模型'}`;
    $('#stml_history_warn').hidden = changedAt < 0;
    const ta = $('#stml_archive');
    if (document.activeElement !== ta) ta.value = st?.archive || '';
    $('#stml_summarize').disabled = summarizing;
}

function fillSettingsForm() {
    $('#stml_api_base').value = settings.apiBase;
    $('#stml_api_key').value = settings.apiKey;
    $('#stml_model').value = settings.model;
    $('#stml_auto').checked = settings.autoEnabled;
    $('#stml_interval').value = settings.interval;
    $('#stml_inject').checked = settings.injectEnabled;
    $('#stml_depth').value = settings.injectDepth;
    $('#stml_hide').checked = settings.hideEnabled;
    $('#stml_keep').value = settings.hideKeepRecent;
}

function bindPanel() {
    const dlg = $('#stml_dialog');
    $('#stml_close').onclick = () => dlg.close();
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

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
    bind('#stml_model', 'model', (v) => v.trim());
    bind('#stml_auto', 'autoEnabled', Boolean, maybeAutoSummarize);
    bind('#stml_interval', 'interval', (v) => Math.max(1, Number(v) || 10));
    bind('#stml_inject', 'injectEnabled', Boolean, refreshInjection);
    bind('#stml_depth', 'injectDepth', (v) => Math.max(0, Math.min(50, Number(v) || 0)), refreshInjection);
    bind('#stml_hide', 'hideEnabled', Boolean, async () => { applyHide(); await getContext()?.saveChat?.(); });
    bind('#stml_keep', 'hideKeepRecent', (v) => Math.max(0, Number(v) || 0), applyHide);

    $('#stml_summarize').onclick = () => summarize({ manual: true });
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
        if (!confirm('清空本聊天的档案和总结进度？聊天记录本身不受影响。')) return;
        const ctx = getContext();
        if (ctx?.chatMetadata) ctx.chatMetadata[META_KEY] = { archive: '', summarizedUpTo: -1, fingerprints: [], updatedAt: 0 };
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
        toast('info', '进度已重置到变动点前，档案保留，点「立即总结」重新合并');
    };
    $('#stml_export').onclick = () => {
        const st = getState();
        const blob = new Blob([st?.archive || ''], { type: 'text/plain;charset=utf-8' });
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
        try {
            const models = parseModels(await apiFetch('/models', { timeout: 30000 }));
            $('#stml_models').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
            toast('success', `获取到 ${models.length} 个模型，点模型框选择`);
        } catch (err) { toast('error', '获取模型列表失败：' + err.message); }
    };
    $('#stml_test').onclick = async () => {
        try {
            await apiFetch('/models', { timeout: 30000 });
            toast('success', '连接正常');
        } catch (err) { toast('error', '连接失败：' + err.message); }
    };
}

function openPanel() {
    if (!$('#stml_dialog')) {
        document.body.insertAdjacentHTML('beforeend', panelHtml());
        bindPanel();
    }
    fillSettingsForm();
    renderPanel();
    const dlg = $('#stml_dialog');
    if (!dlg.open) dlg.showModal();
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
    // 菜单可能晚于扩展加载出现，补挂一次
    setTimeout(mountLauncher, 2000);
    refreshInjection();
    onEvents(['MESSAGE_RECEIVED'], () => { refreshInjection(); maybeAutoSummarize(); });
    onEvents(['GENERATION_STARTED', 'MESSAGE_SENT'], refreshInjection);
    onEvents(['CHAT_CHANGED'], () => { warnedHistory = false; refreshInjection(); applyHide(); renderPanel(); });
    onEvents(['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED'], () => { renderPanel(); });
    console.log('[st-memory-lite] 已加载');
}

if (typeof document !== 'undefined' && globalThis.SillyTavern) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
}
