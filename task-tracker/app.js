import { dueAlarm, formatRemaining, nextReset } from './schedule.js';
import {
    DEFAULT_TITLE, UNDO_MS, applyResets, canUndo, collectAlarms, createDefaultState, createList, effectiveSettings,
    moveTask, newId, parseImport, rebaseResets, remainingCount, removeTask, restoreTask, toExport
} from './data.js';
import { KEYS, listBackups, loadState, read, write, writeBackup } from './store.js';

const storage = (() => {
    try {
        return window.localStorage;
    } catch {
        // 저장소가 막힌 환경: 읽기·쓰기 모두 실패로 처리되어 안내가 뜬다
        return { getItem: () => null, setItem: () => { throw new Error('storage blocked'); } };
    }
})();

const $ = id => document.getElementById(id);
const WEEKDAYS = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];
const CYCLE_NAMES = { daily: '매일', weekly: '매주', monthly: '매월', none: '안 함' };
const SOUND_NAMES = { beep: '짧은 신호음', chime: '차임벨', none: '소리 없음' };
const ICONS = {
    up: 'M6 15l6-6 6 6',
    down: 'M6 9l6 6 6-6',
    remove: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
    edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    check: 'M5 13l4 4 10-10'
};

let state;
let canSave = true;
let savedText = null;       // 마지막으로 읽거나 쓴 저장본. 다른 창이 바꿨는지 비교한다.
let settingsListId = null;  // 설정의 '탭별 설정'에서 고른 탭
let revealDone = false;     // '완료 항목 숨김'일 때 잠시 펼쳐 보기
let draggedTaskId = null;
let pressedButton = false;  // 줄 안의 버튼을 누른 채 움직여도 끌기가 시작되지 않게 한다
let undoItems = [];         // 아직 되돌릴 수 있는 삭제. 이 창에만 있고 저장하지 않는다.
let installPrompt = null;
let liveLabels = [];        // 설정 화면을 다시 그리지 않고 갱신할 문구들
let redrawPending = false;  // 끌기나 입력이 끝나면 다시 그린다
let pointerDown = false;
let syncPanel = null;       // 동기화를 켰거나 설정을 열었을 때만 불러온다 (sync-ui.js)

// --- DOM 도우미 -----------------------------------------------------------------

/** 문자열은 항상 텍스트 노드로 들어가므로 사용자 입력을 이스케이프할 필요가 없다 */
function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (key in node && !key.includes('-')) node[key] = value;
        else node.setAttribute(key, value);
    }
    node.append(...children.filter(child => child !== null && child !== undefined));
    return node;
}

function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
}

function iconButton(name, label, props) {
    return h('button', { type: 'button', className: 'button quiet', 'aria-label': label, title: label, ...props }, icon(name));
}

function select(options, value, props = {}) {
    const node = h('select', props, ...options.map(([id, label]) => h('option', { value: id }, label)));
    node.value = value;
    return node;
}

// 펼쳐 둔 목록이 닫히지 않도록 달라졌을 때만 바꾼다
function setOptions(node, options) {
    const key = JSON.stringify(options);
    if (node.dataset.options === key) return;
    node.dataset.options = key;
    node.replaceChildren(...options.map(([id, label]) => h('option', { value: id }, label)));
}

/** 다시 그려도 키보드 위치를 잃지 않게 한다. fallback: 있던 요소가 사라졌을 때 옮겨 갈 곳 */
function keepFocus(draw, fallback) {
    const key = document.activeElement?.dataset?.focus;
    draw();
    if (!key) return;
    const target = document.querySelector(`[data-focus="${CSS.escape(key)}"]:not(:disabled)`) ?? fallback?.();
    target?.focus({ preventScroll: true });
}

function toast(text) {
    const node = $('toast');
    node.textContent = text;
    node.classList.add('show');
    clearTimeout(node.hideTimer);
    node.hideTimer = setTimeout(() => node.classList.remove('show'), 3500);
}

function showNotice(text) {
    $('notice').replaceChildren(text, h('button', { type: 'button', className: 'button', onclick: () => { $('notice').hidden = true; } }, '닫기'));
    $('notice').hidden = false;
}

// --- 상태 -----------------------------------------------------------------------

const activeList = () => state.lists.find(({ id }) => id === state.activeListId);
const settingsList = () => state.lists.find(({ id }) => id === settingsListId) ?? activeList();
const inSettings = () => location.hash === '#settings';

const NOTICES = {
    migrated: '예전 데이터를 새 형식으로 옮겼습니다. 원본은 설정의 데이터 구역에서 내려받을 수 있습니다.',
    'legacy-failed': '예전 데이터를 읽지 못해 새로 시작합니다. 원본은 지우지 않았고 설정의 데이터 구역에서 내려받을 수 있습니다.',
    broken: '저장된 데이터가 손상되어 새로 시작합니다. 손상된 원본은 설정의 데이터 구역에서 내려받을 수 있습니다.',
    recovered: '이 브라우저의 데이터를 읽지 못해 마지막으로 동기화한 내용으로 되살렸습니다.',
    'write-failed': '이 브라우저에 저장하지 못했습니다. 창을 닫으면 지금 바꾼 내용이 사라집니다.'
};

function load(now) {
    const loaded = loadState(storage, now);
    state = loaded.state;
    canSave = loaded.canSave;
    savedText = read(storage, KEYS.state);
    const lost = savedText === null || loaded.notice === 'broken';
    const recovered = lost ? syncPanel?.sync.recover(state, now) : null;
    if (recovered) {
        state = recovered;
        writeState();
    }
    if (recovered) showNotice(NOTICES.recovered);
    else if (loaded.notice) showNotice(NOTICES[loaded.notice]);
}

function writeState() {
    const text = JSON.stringify(state);
    const written = canSave && write(storage, KEYS.state, text);
    if (written) savedText = text;
    else showNotice(NOTICES['write-failed']);
    return written;
}

function save() {
    if (writeState()) syncPanel?.sync.changed(state);
}

const resetNow = now => applyResets(state, now, syncPanel?.sync.checkerAt(now));

// 잠들었다 깨어난 창이 다른 창에서 바꾼 내용을 옛 상태로 덮어쓰지 않도록 한다
function syncFromStorage(now) {
    const current = read(storage, KEYS.state);
    if (current === null || current === savedText) return false;
    const viewing = state.activeListId;
    load(now);
    // 보고 있던 탭은 창마다 따로다. 입력 중에 다른 창 때문에 탭이 바뀌면 안 된다.
    if (state.lists.some(({ id }) => id === viewing)) state.activeListId = viewing;
    return true;
}

/** 모든 변경은 여기를 지난다. mutate 는 복사본을 고친다. */
function update(mutate) {
    const now = new Date();
    syncFromStorage(now);
    const before = resetNow(now).state;
    const draft = structuredClone(before);
    mutate(draft);
    state = rebaseResets(before, draft, now);
    silenceNewAlarms(before, now);
    save();
}

// --- 밖에서 온 변경 ----------------------------------------------------------------
// 다른 창이나 다른 기기의 변경, 자동 초기화는 사용자가 무엇을 하는 중에도 들어온다.

/** 끄는 중이거나 누르는 중이거나 설정에 글을 쓰는 중이면 화면을 바꾸지 않는다 */
function isBusy() {
    const focused = document.activeElement;
    const typing = $('settings').contains(focused) && focused.matches('select, input:not([type="checkbox"])');
    return draggedTaskId !== null || pointerDown || typing;
}

function refresh() {
    redrawPending = isBusy();
    if (redrawPending) return;
    applyAppearance();
    if (inSettings()) drawSettings();
    else drawList();
}

const refreshIfPending = () => { if (redrawPending) refresh(); };

document.addEventListener('pointerdown', () => { pointerDown = true; }, true);
for (const type of ['pointerup', 'pointercancel']) {
    // 누른 버튼의 click 이 먼저 처리되게 한다
    document.addEventListener(type, () => setTimeout(() => { pointerDown = false; refreshIfPending(); }), true);
}
document.addEventListener('focusout', () => setTimeout(refreshIfPending));

/** 여러 항목이 한꺼번에 사라지는 변경이면 이 기기의 데이터를 자동 백업에 남긴 뒤 바꾼다 */
const BACKUP_WHEN_REMOVED = 5;
function applySynced(next) {
    if (JSON.stringify(next) === JSON.stringify(state)) return true;
    const kept = new Set(next.lists.flatMap(({ tasks }) => tasks.map(({ id }) => id)));
    const removed = state.lists.flatMap(({ tasks }) => tasks).filter(({ id }) => !kept.has(id)).length;
    if (removed >= BACKUP_WHEN_REMOVED && !writeBackup(storage, KEYS.backupChange, JSON.stringify(state))) return false;
    const before = state;
    state = next;
    silenceNewAlarms(before, new Date());
    const written = writeState();
    refresh();
    return written;
}

const hasSync = () => read(storage, KEYS.sync) !== null;
const storagePlace = () => (hasSync() ? '이 브라우저에 저장하고, 위에서 고른 곳에 동기화합니다.' : '모든 내용은 이 브라우저에만 저장됩니다.');

async function loadSync() {
    if (syncPanel) return;
    try {
        const { createSyncPanel } = await import('./sync-ui.js');
        syncPanel ??= createSyncPanel({
            storage,
            ui: { h, row, select, section, keepFocus, toast, openDialog },
            host: {
                getState() {
                    if (syncFromStorage(new Date())) refresh();
                    return state;
                },
                apply: applySynced,
                backup: texts => texts.every(text => writeBackup(storage, KEYS.backupChange, text)),
                onStatus() {
                    const place = document.querySelector('#settings-data > p');
                    if (place) place.textContent = storagePlace();
                }
            }
        });
    } catch (error) {
        console.warn('동기화 기능 로드 실패', error);
    }
}

// --- 목록 화면 --------------------------------------------------------------------

function renderList() {
    const list = activeList();
    const { display } = effectiveSettings(state, list);
    $('app-title').textContent = state.title;
    renderTabs();

    const total = list.tasks.length;
    const remaining = remainingCount(list);
    $('summary-count').textContent = total === 0 ? '할 일 없음' : remaining === 0 ? `${total}개 모두 완료` : `${total}개 중 ${remaining}개 남음`;
    $('progress').hidden = !display.progress;
    $('progress').firstElementChild.style.width = total ? `${((total - remaining) / total) * 100}%` : '0';
    renderCountdown();

    const hidden = display.hideDone && !revealDone;
    const groups = list.categories.map(category => ({
        category,
        remaining: list.tasks.filter(task => task.categoryId === category.id && !task.done).length,
        tasks: list.tasks.filter(task => task.categoryId === category.id && !(hidden && task.done))
    })).filter(group => group.tasks.length);
    const showHeadings = list.categories.length > 1;
    $('groups').classList.toggle('columns', groups.length > 1);
    $('groups').replaceChildren(...groups.map(group => h('section', { className: 'group' },
        showHeadings ? h('h2', {}, h('span', {}, group.category.name), h('span', {}, group.remaining ? `${group.remaining}개 남음` : '완료')) : null,
        h('ul', {}, ...group.tasks.map(renderTask)))));
    if (!groups.length) {
        $('groups').append(h('p', { className: 'empty' },
            h('strong', {}, total ? '모두 끝냈습니다' : '아직 할 일이 없습니다'),
            total ? '완료한 항목은 숨겨져 있습니다.' : '아래 칸에 적으면 이 탭에 추가됩니다.'));
    }

    $('toggle-done').hidden = !display.hideDone || remaining === total;
    $('toggle-done').textContent = revealDone ? '완료한 항목 숨기기' : `완료한 항목 ${total - remaining}개 보기`;

    $('quick-category').hidden = !showHeadings;
    setOptions($('quick-category'), list.categories.map(({ id, name }) => [id, name]));
    $('quick-category').value = list.lastCategoryId;
}

function renderTabs() {
    const tabs = $('tabs');
    const scrollLeft = tabs.scrollLeft;
    tabs.replaceChildren(...state.lists.map(list => {
        const selected = list.id === state.activeListId;
        const remaining = remainingCount(list);
        const status = remaining ? `${remaining}개 남음` : list.tasks.length ? '모두 완료' : '할 일 없음';
        return h('button', {
            type: 'button', id: `tab-${list.id}`, className: 'tab', role: 'tab', title: list.name,
            'aria-selected': String(selected), 'aria-controls': 'panel', 'aria-label': `${list.name}, ${status}`,
            tabIndex: selected ? 0 : -1, 'data-focus': `tab-${list.id}`, onclick: () => selectList(list.id)
        },
        h('span', { className: 'label' }, list.name),
        list.tasks.length ? h('span', { className: 'count' }, remaining ? String(remaining) : icon('check')) : null);
    }));
    tabs.scrollLeft = scrollLeft;
    $('panel').setAttribute('aria-labelledby', `tab-${state.activeListId}`);

    setOptions($('tab-jump'), state.lists.map(list => [list.id, `${list.name} (${remainingCount(list)})`]));
    $('tab-jump').value = state.activeListId;
    updateTabOverflow();
}

// 탭이 넘칠 때만 전체 목록에서 바로 고르는 상자를 보여 준다
function updateTabOverflow() {
    const tabs = $('tabs');
    $('tab-jump').hidden = true;
    $('tab-jump').hidden = tabs.scrollWidth <= tabs.clientWidth + 1;
}

function revealActiveTab() {
    const tabs = $('tabs');
    const tab = $(`tab-${state.activeListId}`);
    const left = tab.offsetLeft - tabs.offsetLeft;
    if (left < tabs.scrollLeft) tabs.scrollLeft = left - 24;
    else if (left + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = left + tab.offsetWidth - tabs.clientWidth + 24;
}

function renderCountdown() {
    const now = new Date();
    const list = activeList();
    const { reset, display } = effectiveSettings(state, list);
    const next = nextReset(reset, now);
    const text = !display.countdown ? '' : next ? `${formatRemaining(next - now)} 뒤 초기화` : '자동 초기화 안 함';
    if ($('summary-reset').textContent !== text) $('summary-reset').textContent = text;
}

function renderTask(task) {
    // 마우스에서는 연필, 터치에서는 ⋯ 로 보인다 (style.css)
    const edit = iconButton('edit', `‘${task.name}’ 수정`, { className: 'button quiet more', 'data-focus': `more-${task.id}`, onclick: () => openTaskDialog(task.id) });
    edit.append(icon('more'));
    const item = h('li', { className: `task${task.done ? ' done' : ''}`, 'data-id': task.id, draggable: true },
        h('label', {},
            h('input', { type: 'checkbox', checked: task.done, 'data-focus': `task-${task.id}`, onchange: event => checkTask(task.id, event.target.checked) }),
            h('span', { className: 'name' }, task.name)),
        h('div', { className: 'task-actions' }, edit,
            iconButton('remove', `‘${task.name}’ 삭제`, { className: 'button quiet danger remove', 'data-focus': `remove-${task.id}`, onkeydown: ignoreRepeat, onclick: event => { if (!isDoubleClick(event)) deleteTask(task.id); } })));
    item.addEventListener('pointerdown', event => { pressedButton = event.target.closest('button') !== null; });
    item.addEventListener('dragstart', event => {
        if (pressedButton) {
            event.preventDefault();
            return;
        }
        draggedTaskId = task.id;
        event.dataTransfer.effectAllowed = 'move';
        item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => {
        draggedTaskId = null;
        item.classList.remove('dragging');
        refreshIfPending();
    });
    const isAfter = event => event.clientY > item.getBoundingClientRect().top + item.offsetHeight / 2;
    const clearMark = () => item.classList.remove('drop-before', 'drop-after');
    item.addEventListener('dragover', event => {
        if (!draggedTaskId || draggedTaskId === task.id) return;
        event.preventDefault();
        item.classList.toggle('drop-after', isAfter(event));
        item.classList.toggle('drop-before', !isAfter(event));
    });
    item.addEventListener('dragleave', clearMark);
    item.addEventListener('drop', event => {
        event.preventDefault();
        clearMark();
        if (!draggedTaskId) return;
        const dragged = draggedTaskId;
        draggedTaskId = null; // 다시 그리면 이 줄이 사라져 dragend 가 오지 않는다
        const after = isAfter(event);
        editActiveList(list => Object.assign(list, moveTask(list, dragged, task.id, after)));
    });
    return item;
}

function editActiveList(mutate) {
    const id = state.activeListId;
    update(draft => {
        const list = draft.lists.find(item => item.id === id);
        if (list) mutate(list);
    });
    drawList();
}

// 입력 칸으로 옮기면 휴대폰 키보드가 열리므로 현재 탭으로 보낸다
const drawList = () => keepFocus(renderList, () => $(`tab-${state.activeListId}`));

function checkTask(id, done) {
    editActiveList(list => {
        const task = list.tasks.find(item => item.id === id);
        if (task) task.done = done;
    });
    if (done && remainingCount(activeList()) === 0) toast('모두 끝냈습니다');
}

// 키를 누르고 있을 때 옮겨 간 버튼까지 이어서 눌리지 않게 한다
function ignoreRepeat(event) {
    if (event.repeat && event.key === 'Enter') event.preventDefault();
}

// 지우면 다음 줄이 커서 밑으로 올라오므로, 더블클릭의 두 번째 클릭이 그 줄까지 지우지 않게 한다
const DOUBLE_CLICK_MS = 300;
const isDoubleClick = event => event.detail > 1 && Date.now() - (undoItems.at(-1)?.removed.deletedAt ?? 0) < DOUBLE_CLICK_MS;

const focusTask = (id, options) => {
    const target = document.querySelector(`[data-focus="${CSS.escape(`task-${id}`)}"]`);
    target?.focus(options);
    return Boolean(target);
};

/** 확인 없이 바로 지우고 저장한다. 되돌리기 안내로 포커스를 옮겨 키보드로도 제때 누를 수 있게 한다. */
function deleteTask(id) {
    dropExpiredUndo();
    const rows = [...$('groups').querySelectorAll('.task')];
    const index = rows.findIndex(node => node.dataset.id === id);
    const neighborId = (rows[index + 1] ?? rows[index - 1])?.dataset.id;
    let removed = null;
    update(draft => {
        const result = removeTask(draft, id, undoItems.map(item => item.removed), new Date());
        removed = result.removed;
        draft.lists = result.state.lists;
    });
    drawList();
    if (!removed) return; // 다른 창에서 이미 지웠다

    const { name } = removed.task;
    const item = { removed, neighborId };
    const button = h('button', { type: 'button', className: 'button', 'aria-label': `‘${name}’ 삭제 실행 취소`, onkeydown: ignoreRepeat, onclick: () => undoDelete(item) }, '실행 취소');
    item.node = h('div', { className: 'undo-item' }, h('span', { className: 'name' }, `‘${name}`), h('span', {}, '’ 삭제됨'), button);
    item.timer = setTimeout(() => dropUndo(item), UNDO_MS);
    undoItems.push(item);
    $('undo').prepend(item.node);
    $('undo').scrollTop = 0;
    syncUndoHeight();
    button.focus({ preventScroll: true });
}

function dropUndo(item) {
    const focused = item.node.contains(document.activeElement);
    clearTimeout(item.timer);
    undoItems = undoItems.filter(other => other !== item);
    item.node.remove();
    syncUndoHeight();
    if (!focused) return;
    if (inSettings()) $('settings-title').focus({ preventScroll: true });
    else if (!focusTask(item.neighborId, { preventScroll: true })) $(`tab-${state.activeListId}`).focus({ preventScroll: true });
}

// 기기가 잠들면 타이머가 늦으므로 깨어났을 때 시각으로도 확인한다
function dropExpiredUndo() {
    undoItems.filter(({ removed }) => !canUndo(removed, Date.now())).forEach(dropUndo);
}

// 다른 안내가 실행 취소 버튼을 덮지 않게 그만큼 올린다
function syncUndoHeight() {
    document.documentElement.style.setProperty('--undo-height', `${$('undo').offsetHeight}px`);
}

function undoDelete(item) {
    const { removed } = item;
    const undoable = canUndo(removed, Date.now());
    dropUndo(item);
    if (!undoable) return;
    let listId = null;
    update(draft => {
        const result = restoreTask(draft, removed, new Date());
        listId = result.listId;
        draft.lists = result.state.lists;
    });
    if (!inSettings()) drawList();
    const list = state.lists.find(({ id }) => id === listId);
    const visible = !inSettings() && focusTask(removed.task.id);
    if (list && (!visible || listId !== removed.listId)) toast(`‘${list.name}’ 탭으로 되돌렸습니다`);
}

function selectList(id) {
    revealDone = false;
    update(draft => {
        if (draft.lists.some(list => list.id === id)) draft.activeListId = id;
    });
    drawList();
    revealActiveTab();
}

function openDialog(dialog, content, focusTarget) {
    dialog.replaceChildren(content);
    dialog.showModal();
    focusTarget.focus();
}

// 순서를 옮기는 동안 목록을 다시 그려 연 버튼이 바뀌었으면, 새로 그려진 같은 버튼으로 돌아간다
$('task-dialog').addEventListener('close', () => {
    if (document.activeElement !== document.body && !$('task-dialog').contains(document.activeElement)) return;
    document.querySelector(`[data-focus="${CSS.escape($('task-dialog').dataset.opener)}"]`)?.focus();
});

function openTaskDialog(id) {
    const dialog = $('task-dialog');
    const list = activeList();
    const task = list.tasks.find(item => item.id === id);
    if (!task) return;
    dialog.dataset.opener = `more-${id}`;
    const name = h('input', { type: 'text', value: task.name, maxLength: Math.max(200, task.name.length), required: true });
    const category = select(list.categories.map(item => [item.id, item.name]), task.categoryId);
    const target = select(state.lists.map(item => [item.id, item.name]), list.id, {
        onchange: () => { category.disabled = target.value !== list.id; }
    });

    const step = direction => {
        editActiveList(current => {
            const task = current.tasks.find(item => item.id === id);
            const siblings = current.tasks.filter(item => item.categoryId === task?.categoryId);
            const neighbor = siblings[siblings.indexOf(task) + direction];
            if (neighbor) Object.assign(current, moveTask(current, id, neighbor.id, direction > 0));
        });
        syncStepButtons();
    };
    const up = iconButton('up', '위로 옮기기', { onclick: () => step(-1) });
    const down = iconButton('down', '아래로 옮기기', { onclick: () => step(1) });
    const syncStepButtons = () => {
        const tasks = activeList().tasks;
        const current = tasks.find(item => item.id === id);
        const siblings = tasks.filter(item => item.categoryId === current?.categoryId);
        up.disabled = siblings[0] === current;
        down.disabled = siblings.at(-1) === current;
    };
    syncStepButtons();

    const submit = event => {
        event.preventDefault();
        const text = name.value.trim();
        if (!text) return;
        dialog.close();
        let found = false;
        update(draft => {
            const from = draft.lists.find(item => item.id === list.id);
            const to = draft.lists.find(item => item.id === target.value);
            const current = from?.tasks.find(item => item.id === id);
            if (!current || !to) return;
            found = true;
            // 열어 둔 사이 다른 기기에서 바꾼 값을 되돌리지 않도록 여기서 바꾼 칸만 적는다
            if (text !== task.name) current.name = text;
            if (from === to) {
                if (category.value !== task.categoryId && to.categories.some(item => item.id === category.value)) current.categoryId = category.value;
                return;
            }
            // 옮겨 간 탭에 같은 이름의 카테고리가 있으면 그대로 따라간다
            const oldName = from.categories.find(item => item.id === current.categoryId)?.name;
            from.tasks = from.tasks.filter(item => item !== current);
            current.categoryId = (to.categories.find(item => item.name === oldName) ?? to.categories[0]).id;
            to.tasks.push(current);
        });
        drawList();
        if (!found) toast('그 사이 지워졌거나 옮겨진 항목이라 저장하지 못했습니다');
    };
    const remove = () => {
        dialog.close();
        deleteTask(id);
    };

    openDialog(dialog, h('form', { onsubmit: submit },
        h('h2', { id: 'task-dialog-title' }, '항목 수정'),
        h('label', {}, '이름', name),
        list.categories.length > 1 ? h('label', {}, '카테고리', category) : null,
        state.lists.length > 1 ? h('label', {}, '탭', target) : null,
        h('div', { className: 'actions' }, up, down, h('button', { type: 'button', className: 'button danger push', onclick: remove }, '삭제')),
        h('div', { className: 'actions' },
            h('button', { type: 'button', className: 'button push', onclick: () => dialog.close() }, '취소'),
            h('button', { type: 'submit', className: 'button primary' }, '저장'))), name);
}

function openListDialog() {
    const dialog = $('list-dialog');
    const name = h('input', { type: 'text', maxLength: 40, required: true, placeholder: '예: 운동, 집안일, 게임 숙제' });
    const cycle = select([['', `기본값 (${CYCLE_NAMES[state.settings.reset.cycle]})`], ...Object.entries(CYCLE_NAMES)], '');
    openDialog(dialog, h('form', {
        onsubmit: event => {
            event.preventDefault();
            const text = name.value.trim();
            if (!text) return;
            dialog.close();
            const list = createList(text, new Date(), cycle.value ? { reset: { cycle: cycle.value } } : {});
            update(draft => {
                draft.lists.push(list);
                draft.activeListId = list.id;
            });
            settingsListId = list.id;
            if (inSettings()) {
                drawSettings();
            } else {
                renderList();
                revealActiveTab();
                $('quick-name').focus();
            }
        }
    },
    h('h2', { id: 'list-dialog-title' }, '탭 추가'),
    h('label', {}, '이름', name),
    h('label', {}, '초기화 주기', cycle),
    h('div', { className: 'actions' },
        h('button', { type: 'button', className: 'button push', onclick: () => dialog.close() }, '취소'),
        h('button', { type: 'submit', className: 'button primary' }, '추가'))), name);
}

// --- 설정 화면 --------------------------------------------------------------------
// 글자·시각 입력은 바꿔도 화면을 다시 그리지 않는다. 입력 중인 칸이나 막 누르려던 버튼이 사라지기 때문이다.

const drawSettings = () => keepFocus(renderSettings, () => $('settings-title'));

function editSettings(mutate, redraw = true) {
    update(mutate);
    applyAppearance();
    if (redraw) drawSettings();
    else liveLabels.forEach(refresh => refresh());
}

function liveOption(value, label) {
    const option = h('option', { value }, label());
    liveLabels.push(() => { option.textContent = label(); });
    return option;
}

function row(title, control, { hint, wide } = {}) {
    const id = `row-${newId()}`;
    control.setAttribute('aria-labelledby', id);
    if (hint) control.setAttribute('aria-describedby', `${id}-hint`);
    return h('div', { className: `row${wide ? ' wide' : ''}` },
        h('div', { className: 'text' },
            h('span', { id, className: 'title' }, title),
            hint ? h('span', { id: `${id}-hint`, className: 'hint' }, hint) : null),
        h('div', { className: 'control' }, control));
}

function section(id, title, description, ...children) {
    return h('section', { id: `settings-${id}`, 'aria-labelledby': `settings-${id}-title` },
        h('h2', { id: `settings-${id}-title`, tabIndex: -1 }, title),
        description ? h('p', {}, description) : null,
        ...children);
}

function textInput(value, commit, props) {
    return h('input', {
        type: 'text', value, maxLength: 40, ...props,
        onchange: event => {
            const text = event.target.value.trim();
            if (text) {
                value = text;
                commit(text);
            }
            event.target.value = value;
        }
    });
}

const monthdayOptions = Array.from({ length: 31 }, (_, index) => [String(index + 1), `${index + 1}일`]);
const FIELDS = [
    { group: 'reset', field: 'cycle', title: '초기화 주기', options: Object.entries(CYCLE_NAMES) },
    { group: 'reset', field: 'time', title: '초기화 시각', time: true, when: ({ reset }) => reset.cycle !== 'none' },
    { group: 'reset', field: 'weekday', title: '주간 초기화 요일', options: WEEKDAYS.map((name, index) => [String(index), name]), number: true, when: ({ reset }) => reset.cycle === 'weekly' },
    { group: 'reset', field: 'monthday', title: '월간 초기화 날짜', hint: '그 달에 없는 날짜면 마지막 날에 초기화합니다.', options: monthdayOptions, number: true, when: ({ reset }) => reset.cycle === 'monthly' },
    { group: 'alarm', field: 'enabled', title: '알람', hint: '이 페이지가 열려 있는 동안에만 울립니다.' },
    { group: 'alarm', field: 'time', title: '알람 시각', time: true, when: ({ alarm }) => alarm.enabled },
    { group: 'alarm', field: 'sound', title: '알람 소리', options: Object.entries(SOUND_NAMES), when: ({ alarm }) => alarm.enabled },
    { group: 'display', field: 'countdown', title: '초기화까지 남은 시간 표시' },
    { group: 'display', field: 'progress', title: '진행률 막대 표시' },
    { group: 'display', field: 'hideDone', title: '완료한 항목 숨기기' }
];

const describe = ({ options, time }, value) => (time ? value : options ? options.find(([id]) => id === String(value))[1] : value ? '켜기' : '끄기');

function afterFieldChange({ group, field, number }, value) {
    if (group === 'alarm' && field === 'enabled' && value) askNotificationPermission();
    if (group === 'alarm' && field === 'sound') playSound(value);
    return number ? Number(value) : value;
}

function timeInput(value, commit, props) {
    // 지우는 중처럼 값이 빈 순간은 무시하고, 칸을 떠날 때 마지막 값으로 되돌린다
    return h('input', {
        type: 'time', value, required: true, ...props,
        onchange: event => {
            if (!event.target.value) return;
            value = event.target.value;
            commit(value);
        },
        onblur: event => { event.target.value = value; }
    });
}

function defaultField(spec) {
    const { group, field, title, hint, options, time } = spec;
    const value = state.settings[group][field];
    const focus = { 'data-focus': `default-${group}-${field}` };
    const commit = (next, redraw) => {
        const parsed = afterFieldChange(spec, next);
        editSettings(draft => { draft.settings[group][field] = parsed; }, redraw);
    };
    if (time) return row(title, timeInput(value, next => commit(next, false), focus), { hint });
    if (options) return row(title, select(options, String(value), { ...focus, onchange: event => commit(event.target.value) }), { hint });
    return row(title, h('input', { type: 'checkbox', checked: value, ...focus, onchange: event => commit(event.target.checked) }), { hint });
}

/** 탭별 값: '기본값'을 고르면 값을 지우고 전체 기본값을 따른다 */
function listField(spec, list) {
    const { group, field, title, hint, options, time } = spec;
    const own = list.overrides[group][field];
    const focus = `list-${group}-${field}`;
    const commit = (next, redraw) => {
        const parsed = next === undefined ? undefined : afterFieldChange(spec, next);
        editSettings(draft => {
            const overrides = draft.lists.find(({ id }) => id === list.id)?.overrides[group];
            if (!overrides) return;
            if (parsed === undefined) delete overrides[field];
            else overrides[field] = parsed;
        }, redraw);
    };
    const choices = time ? [['own', '직접 지정']] : options ?? [['on', '켜기'], ['off', '끄기']];
    const current = own === undefined ? '' : time ? 'own' : options ? String(own) : own ? 'on' : 'off';
    const control = h('select', {
        'data-focus': focus,
        onchange: ({ target: { value } }) => {
            if (value === '') commit(undefined);
            else if (time) commit(state.settings[group][field]);
            else commit(options ? value : value === 'on');
        }
    }, liveOption('', () => `기본값 (${describe(spec, state.settings[group][field])})`), ...choices.map(([id, label]) => h('option', { value: id }, label)));
    control.value = current;
    const node = row(title, control, { hint, wide: time && own !== undefined });
    if (time && own !== undefined) {
        node.querySelector('.control').append(timeInput(own, next => commit(next, false), { 'aria-label': `${title} 직접 지정`, 'data-focus': `${focus}-own` }));
    }
    return node;
}

function move(items, index, direction) {
    const [item] = items.splice(index, 1);
    items.splice(index + direction, 0, item);
}

/** 이름 변경·순서·삭제가 되는 한 줄. 탭과 카테고리가 같이 쓴다. */
function editableRow({ kind, item, index, count, rename, reorder, remove }) {
    const key = `${kind}-${item.id}`;
    const buttons = [
        iconButton('up', '', { disabled: index === 0, 'data-focus': `${key}-up`, onclick: () => reorder(-1) }),
        iconButton('down', '', { disabled: index === count - 1, 'data-focus': `${key}-down`, onclick: () => reorder(1) }),
        iconButton('remove', '', { className: 'button quiet danger', disabled: count === 1, 'data-focus': `${key}-remove`, onclick: remove })
    ];
    let name = item.name;
    const label = () => ['위로 옮기기', '아래로 옮기기', '삭제'].forEach((action, i) => {
        buttons[i].title = action;
        buttons[i].setAttribute('aria-label', `‘${name}’ ${kind === 'list' ? '탭' : '카테고리'} ${action}`);
    });
    label();
    const input = textInput(item.name, text => { name = text; label(); rename(text); }, { 'aria-label': `${kind === 'list' ? '탭' : '카테고리'} 이름`, 'data-focus': key });
    return h('li', { className: 'editable' }, input, ...buttons);
}

function renderSettings() {
    liveLabels = [];
    const list = settingsList();
    const editList = (mutate, redraw) => editSettings(draft => {
        const target = draft.lists.find(({ id }) => id === list.id);
        if (target) mutate(target);
    }, redraw);

    const general = section('general', '일반', null,
        row('앱 제목', textInput(state.title, text => editSettings(draft => { draft.title = text; }, false), { 'data-focus': 'title' }), { wide: true }),
        row('테마', select([['system', '시스템 설정'], ['light', '라이트'], ['dark', '다크']], state.theme, {
            'data-focus': 'theme', onchange: event => editSettings(draft => { draft.theme = event.target.value; })
        })),
        row('배경 무늬', select([['plain', '없음'], ['ruled', '줄'], ['grid', '모눈'], ['dots', '점']], state.background, {
            'data-focus': 'background', onchange: event => editSettings(draft => { draft.background = event.target.value; })
        })),
        row('앱으로 설치', h('button', { type: 'button', className: 'button', 'data-focus': 'install', onclick: install }, '설치'), {
            hint: installPrompt ? '홈 화면이나 바탕 화면에서 바로 엽니다.' : '버튼이 동작하지 않으면 브라우저 메뉴의 ‘앱 설치’나 ‘홈 화면에 추가’를 쓰세요.'
        }));

    const lists = section('lists', '탭', '이름을 고치거나 순서를 바꿉니다. 탭은 하나 이상 있어야 합니다.',
        h('ul', {}, ...state.lists.map((item, index) => editableRow({
            kind: 'list', item, index, count: state.lists.length,
            rename: text => editSettings(draft => {
                const target = draft.lists.find(({ id }) => id === item.id);
                if (target) target.name = text;
            }, false),
            reorder: direction => editSettings(draft => {
                const from = draft.lists.findIndex(({ id }) => id === item.id);
                if (from !== -1 && draft.lists[from + direction]) move(draft.lists, from, direction);
            }),
            remove: () => {
                const current = state.lists.find(({ id }) => id === item.id);
                if (!current || !confirm(`‘${current.name}’ 탭과 그 안의 항목 ${current.tasks.length}개를 삭제할까요?`)) return;
                editSettings(draft => {
                    if (draft.lists.length === 1) return;
                    draft.lists = draft.lists.filter(({ id }) => id !== item.id);
                    if (draft.activeListId === item.id) draft.activeListId = draft.lists[Math.min(index, draft.lists.length - 1)].id;
                });
            }
        }))),
        h('div', { className: 'actions' }, h('button', { type: 'button', className: 'button', 'data-focus': 'add-list', onclick: openListDialog }, '탭 추가')));

    const defaults = section('defaults', '전체 기본값', '따로 정하지 않은 모든 탭에 적용됩니다.', ...FIELDS.map(defaultField));

    const picker = h('select', {
        'data-focus': 'list-picker', onchange: event => { settingsListId = event.target.value; drawSettings(); }
    }, ...state.lists.map(({ id }) => liveOption(id, () => state.lists.find(item => item.id === id)?.name ?? '')));
    picker.value = list.id;
    const effective = effectiveSettings(state, list);
    const perList = section('list', '탭별 설정', '고른 탭에만 적용됩니다.',
        h('label', { className: 'scope' }, '탭', picker),
        h('h3', {}, '초기화·알람·표시'),
        ...FIELDS.filter(spec => !spec.when || spec.when(effective)).map(spec => listField(spec, list)),
        h('h3', {}, '카테고리'),
        h('ul', {}, ...list.categories.map((item, index) => editableRow({
            kind: 'category', item, index, count: list.categories.length,
            rename: text => editList(target => {
                const category = target.categories.find(({ id }) => id === item.id);
                if (category) category.name = text;
            }, false),
            reorder: direction => editList(target => {
                const from = target.categories.findIndex(({ id }) => id === item.id);
                if (from !== -1 && target.categories[from + direction]) move(target.categories, from, direction);
            }),
            remove: () => {
                const current = settingsList();
                const heir = current.categories.find(({ id }) => id !== item.id);
                const name = current.categories.find(({ id }) => id === item.id)?.name;
                const owned = current.tasks.filter(({ categoryId }) => categoryId === item.id).length;
                if (!heir || !confirm(`‘${name}’ 카테고리를 삭제할까요?${owned ? ` 항목 ${owned}개는 ‘${heir.name}’으로 옮깁니다.` : ''}`)) return;
                editList(target => {
                    const next = target.categories.find(({ id }) => id !== item.id);
                    if (!next) return;
                    target.categories = target.categories.filter(({ id }) => id !== item.id);
                    target.tasks.forEach(task => { if (task.categoryId === item.id) task.categoryId = next.id; });
                    if (target.lastCategoryId === item.id) target.lastCategoryId = next.id;
                });
            }
        }))),
        categoryForm(editList),
        h('h3', {}, '체크'),
        h('div', { className: 'actions' }, h('button', {
            type: 'button', className: 'button', 'data-focus': 'uncheck',
            onclick: () => {
                if (!confirm(`‘${settingsList().name}’ 탭의 체크를 모두 풀까요?`)) return;
                editList(target => target.tasks.forEach(task => { task.done = false; }));
                toast('체크를 모두 풀었습니다');
            }
        }, '지금 모두 풀기')));

    const backups = [
        [KEYS.backupChange, '데이터를 한꺼번에 바꾸기 전'],
        [KEYS.backupLegacy, '예전 버전 원본'],
        [KEYS.backupBroken, '손상된 원본']
    ].flatMap(([key, label]) => listBackups(storage, key).map((backup, index) => ({ ...backup, label: index ? `${label} (${index + 1}번째 최근)` : label })));
    const data = section('data', '데이터', storagePlace(),
        h('div', { className: 'actions' },
            h('button', { type: 'button', className: 'button', onclick: () => download(toExport(state, new Date()), 'task-tracker.json') }, '내보내기'),
            h('button', { type: 'button', className: 'button', 'data-focus': 'import', onclick: () => $('import-file').click() }, '가져오기'),
            h('button', { type: 'button', className: 'button danger', 'data-focus': 'reset-all', onclick: resetAll }, '전체 초기화')),
        backups.length ? h('h3', {}, '자동 백업') : null,
        ...backups.map(({ key, label, text }) => h('div', { className: 'row' },
            h('span', { className: 'title' }, label),
            h('div', { className: 'control' },
                h('button', { type: 'button', className: 'button', 'aria-label': `${label} 백업 내려받기`, onclick: () => download(text, `${key}.json`) }, '내려받기'),
                h('button', { type: 'button', className: 'button', 'aria-label': `${label} 백업으로 되돌리기`, 'data-focus': key, onclick: () => replaceState(text) }, '되돌리기')))));

    const sync = syncPanel?.render() ?? section('sync', '동기화', '불러오는 중입니다.');
    const sections = [general, lists, defaults, perList, sync, data];
    $('settings').replaceChildren(...sections);
    $('settings-nav').replaceChildren(...sections.map(node => {
        const heading = node.querySelector('h2');
        return h('button', {
            type: 'button', 'data-focus': `nav-${node.id}`,
            onclick: () => { heading.focus({ preventScroll: true }); node.scrollIntoView({ behavior: 'smooth' }); }
        }, heading.textContent);
    }));
}

function categoryForm(editList) {
    const input = h('input', { type: 'text', maxLength: 40, placeholder: '새 카테고리', 'aria-label': '새 카테고리 이름', 'data-focus': 'new-category' });
    return h('form', {
        className: 'editable', autocomplete: 'off',
        onsubmit: event => {
            event.preventDefault();
            const name = input.value.trim();
            if (!name) return;
            if (settingsList().categories.some(category => category.name === name)) {
                toast('같은 이름의 카테고리가 이미 있습니다');
                return;
            }
            editList(target => {
                const category = { id: newId(), name };
                target.categories.push(category);
                target.lastCategoryId = category.id;
            });
        }
    }, input, h('button', { type: 'submit', className: 'button', style: 'width:auto;padding:0 14px' }, '추가'));
}

// --- 데이터 ------------------------------------------------------------------------

function download(text, filename) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    h('a', { href: url, download: filename }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 되돌릴 수 있도록 지금 상태를 먼저 남긴다. 남기지 못하면 덮어쓰지 않는다. */
function replaceAll(next) {
    syncFromStorage(new Date());
    if (!writeBackup(storage, KEYS.backupChange, JSON.stringify(state))) {
        toast('현재 데이터를 백업하지 못해 중단했습니다');
        return false;
    }
    const before = state;
    const now = new Date();
    state = applyResets(next, now).state;
    settingsListId = null;
    silenceNewAlarms(before, now);
    save();
    applyAppearance();
    drawSettings();
    return true;
}

const syncWarning = () => (hasSync() ? ' 동기화한 다른 기기에도 똑같이 적용됩니다.' : '');

function replaceState(text) {
    let next;
    try {
        next = parseImport(text, state, new Date());
    } catch (error) {
        toast(`가져오지 못했습니다. ${error.message}`);
        return;
    }
    const count = next.lists.reduce((sum, list) => sum + list.tasks.length, 0);
    if (!confirm(`지금 데이터를 탭 ${next.lists.length}개, 항목 ${count}개로 바꿀까요? 지금 데이터는 자동 백업에 남습니다.${syncWarning()}`)) return;
    if (replaceAll(next)) toast('데이터를 바꿨습니다');
}

function resetAll() {
    if (!confirm(`모든 탭, 항목, 설정을 지우고 처음 상태로 되돌릴까요? 지금 데이터는 자동 백업에 남습니다.${syncWarning()}`)) return;
    if (replaceAll(createDefaultState(new Date()))) toast('처음 상태로 되돌렸습니다');
}

function applyAppearance() {
    const root = document.documentElement;
    if (state.theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = state.theme;
    root.dataset.background = state.background;
    document.title = state.title === DEFAULT_TITLE ? pageTitle : state.title;
    const colors = { light: '#e9edf2', dark: '#0f1318' };
    document.querySelectorAll('meta[name="theme-color"]').forEach(meta => {
        meta.content = colors[state.theme] ?? colors[meta.media.includes('dark') ? 'dark' : 'light'];
    });
}
const pageTitle = document.title;

function install() {
    if (!installPrompt) {
        toast('브라우저 메뉴의 ‘앱 설치’나 ‘홈 화면에 추가’를 이용하세요');
        return;
    }
    installPrompt.prompt();
    installPrompt = null;
}

// --- 알람 --------------------------------------------------------------------------

function readFired() {
    try {
        return JSON.parse(read(storage, KEYS.alarmFired)) ?? {};
    } catch {
        return {};
    }
}
let fired = readFired(); // 저장이 막혀도 이 창에서 같은 알람이 반복되지 않게 메모리에도 둔다

function markFired(times, now) {
    fired = { ...fired, ...readFired() };
    times.forEach(time => { fired[time] = now.getTime(); });
    write(storage, KEYS.alarmFired, JSON.stringify(fired));
}

// 방금 켜거나 바꾼 알람이 '몇 분 전에 놓친 알람'으로 바로 울리지 않게 한다
function silenceNewAlarms(before, now) {
    const old = new Set(collectAlarms(before).map(({ time }) => time));
    const added = collectAlarms(state).map(({ time }) => time).filter(time => !old.has(time));
    if (added.length) markFired(added, now);
}

function checkAlarms(now) {
    const stored = { ...fired, ...readFired() };
    const due = collectAlarms(state).filter(({ time }) => dueAlarm(time, stored[time], now) !== null);
    if (!due.length) return;
    markFired(due.map(({ time }) => time), now);
    due.forEach(alarm => {
        const left = alarm.lists.filter(({ remaining }) => remaining).map(({ name, remaining }) => `${name} ${remaining}개`);
        const text = left.length ? `남은 할 일: ${left.join(', ')}` : '남은 할 일이 없습니다';
        toast(`${alarm.time} 알람. ${text}`);
        notify(`${state.title} ${alarm.time}`, text, `task-tracker-${alarm.time}`);
        playSound(alarm.sound);
    });
}

function askNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}

async function notify(title, body, tag) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body, icon: 'icon-512.png', tag, renotify: true };
    try {
        // 안드로이드 크롬은 new Notification() 을 허용하지 않아 서비스 워커를 먼저 쓴다
        const registration = await navigator.serviceWorker?.getRegistration();
        if (registration?.active) await registration.showNotification(title, options);
        else new Notification(title, options);
    } catch (error) {
        console.warn('알림 표시 실패', error);
    }
}

let audio = null;
function playSound(sound) {
    if (sound === 'none') return;
    try {
        audio ??= new AudioContext();
        audio.resume();
        const notes = sound === 'chime' ? [[659, 0, 1.2], [523, 0.35, 1.6]] : [[880, 0, 0.18], [880, 0.28, 0.18], [880, 0.56, 0.18]];
        for (const [frequency, delay, length] of notes) {
            const start = audio.currentTime + delay;
            const oscillator = audio.createOscillator();
            const gain = audio.createGain();
            oscillator.frequency.value = frequency;
            gain.gain.setValueAtTime(0.15, start);
            gain.gain.exponentialRampToValueAtTime(0.001, start + length);
            oscillator.connect(gain).connect(audio.destination);
            oscillator.start(start);
            oscillator.stop(start + length);
        }
    } catch (error) {
        console.warn('알람 소리 재생 실패', error);
    }
}

// --- 시작 --------------------------------------------------------------------------

// 동기화를 켠 기기에서만 먼저 불러온다. 초기화가 다른 기기의 새 체크를 풀지 않으려면 동기화 기록이 있어야 한다.
// 기다리는 동안 이벤트가 먼저 오지 않도록 아래의 이벤트 등록보다 앞에 둔다.
if (hasSync()) await loadSync();

/** 초기화와 알람을 확인한다. 1초 타이머, 워커, 탭이 다시 보일 때 모두 여기로 온다. */
function tick() {
    const now = new Date();
    const synced = syncFromStorage(now);
    const result = resetNow(now);
    if (result.changed) {
        state = result.state;
        save();
        if (result.resetLists.length) toast(`체크를 초기화했습니다: ${result.resetLists.join(', ')}`);
    }
    checkAlarms(now);
    dropExpiredUndo();
    syncPanel?.sync.tick();
    if (synced || (result.changed && !inSettings()) || redrawPending) refresh();
    else if (!inSettings()) renderCountdown();
}

function route() {
    const settings = inSettings();
    $('view-list').hidden = settings;
    $('view-settings').hidden = !settings;
    if (settings) $('view-settings').append($('undo'));
    else $('quick-add').before($('undo'));
    window.scrollTo(0, 0);
    if (settings) {
        settingsListId = state.activeListId;
        renderSettings();
        if (!syncPanel) loadSync().then(() => { if (inSettings()) syncPanel ? refresh() : $('settings-sync').lastElementChild.replaceChildren('동기화 화면을 불러오지 못했습니다. 인터넷에 연결된 상태에서 새로고침해 주세요.'); });
    } else {
        renderList();
        revealActiveTab();
    }
}

$('tabs').addEventListener('keydown', event => {
    const index = state.lists.findIndex(({ id }) => id === state.activeListId);
    const last = state.lists.length - 1;
    const target = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    selectList(state.lists[target].id);
    $(`tab-${state.activeListId}`).focus({ preventScroll: true });
});
$('tab-jump').addEventListener('change', event => selectList(event.target.value));
$('add-list').addEventListener('click', openListDialog);
$('toggle-done').addEventListener('click', () => { revealDone = !revealDone; renderList(); });
$('quick-category').addEventListener('change', event => editActiveList(list => { list.lastCategoryId = event.target.value; }));
$('quick-add').addEventListener('submit', event => {
    event.preventDefault();
    const name = $('quick-name').value.trim();
    if (!name) return;
    $('quick-name').value = '';
    const id = newId();
    editActiveList(list => list.tasks.push({ id, name, done: false, categoryId: list.lastCategoryId }));
    $('groups').querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
});
$('import-file').addEventListener('change', async event => {
    const [file] = event.target.files;
    if (!file) return;
    const text = await file.text();
    event.target.value = '';
    replaceState(text);
});

window.addEventListener('hashchange', () => {
    route();
    $(inSettings() ? 'settings-title' : 'open-settings').focus({ preventScroll: true });
});
window.addEventListener('storage', event => {
    if (event.key === KEYS.state && syncFromStorage(new Date())) refresh();
    if (event.key === KEYS.sync) {
        if (syncPanel) syncPanel.sync.reload();
        else if (hasSync()) loadSync();
    }
});
window.addEventListener('resize', updateTabOverflow);
window.addEventListener('pageshow', tick);
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        syncPanel?.sync.flush();
    } else {
        tick();
        syncPanel?.sync.run('focus');
    }
});
window.addEventListener('focus', () => syncPanel?.sync.run('focus'));
window.addEventListener('online', () => syncPanel?.sync.run('online'));
window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
});

load(new Date());
applyAppearance();
route();
tick();
syncPanel?.sync.start();
setInterval(() => { if (!document.hidden) tick(); }, 1000);
try {
    new Worker('alarm-worker.js').onmessage = tick;
} catch (error) {
    console.warn('알람 워커 로드 실패', error);
}
navigator.serviceWorker?.register('sw.js').catch(error => console.warn('서비스 워커 등록 실패', error));
