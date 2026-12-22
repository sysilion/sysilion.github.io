/*
 * localStorage 읽기·쓰기. storage 를 인자로 받아 테스트에서 가짜 저장소를 넣을 수 있다.
 */
import { createDefaultState, migrateLegacy, normalizeState } from './data.js';

export const KEYS = {
    state: 'task_tracker_v3',
    alarmFired: 'task_tracker_alarm_fired',
    backupLegacy: 'task_tracker_backup_legacy',
    backupBroken: 'task_tracker_backup_broken',
    backupChange: 'task_tracker_backup_before_change',
    // 예전 버전이 쓰던 키. 읽기만 하고 지우지 않는다.
    legacyState: 'nte_tasks_v2',
    legacyCategory: 'nte_category',
    legacyBackground: 'nte_bg'
};

/** 용량 초과나 저장소 차단이면 false */
export function write(storage, key, text) {
    try {
        storage.setItem(key, text);
        return true;
    } catch {
        return false;
    }
}

export function read(storage, key) {
    try {
        return storage.getItem(key);
    } catch {
        return null;
    }
}

/**
 * 저장된 상태를 읽는다. 예전 데이터만 있으면 백업한 뒤 새 형식으로 옮긴다.
 * notice: null | 'migrated' | 'legacy-failed' | 'broken' | 'write-failed'
 * canSave 가 false 면 원본을 백업하지 못한 것이므로 덮어쓰면 안 된다.
 */
export function loadState(storage, now) {
    const saved = read(storage, KEYS.state);
    if (saved !== null) {
        try {
            return { state: normalizeState(JSON.parse(saved), now), notice: null, canSave: true };
        } catch {
            const backedUp = write(storage, KEYS.backupBroken, saved);
            return { state: createDefaultState(now), notice: 'broken', canSave: backedUp };
        }
    }

    const legacy = read(storage, KEYS.legacyState);
    if (legacy === null) return { state: createDefaultState(now), notice: null, canSave: true };

    const backedUp = write(storage, KEYS.backupLegacy, legacy);
    let state;
    try {
        state = migrateLegacy(JSON.parse(legacy), now, {
            category: read(storage, KEYS.legacyCategory),
            background: read(storage, KEYS.legacyBackground)
        });
    } catch {
        return { state: createDefaultState(now), notice: 'legacy-failed', canSave: backedUp };
    }
    const written = backedUp && write(storage, KEYS.state, JSON.stringify(state));
    return { state, notice: written ? 'migrated' : 'write-failed', canSave: backedUp };
}
