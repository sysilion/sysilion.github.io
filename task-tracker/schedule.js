/*
 * 초기화 시각과 알람 시각 계산. DOM·저장소를 쓰지 않는 순수 함수만 둔다.
 * 모든 계산은 기기의 현지 시각 기준이고, now 는 항상 인자로 받는다.
 */

export const CYCLES = ['daily', 'weekly', 'monthly', 'none'];

// 절전에서 깨어났을 때 이 시간 안에 놓친 알람은 늦게라도 울린다
export const ALARM_GRACE_MS = 10 * 60 * 1000;

export function parseTime(text) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
    return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

// 31일처럼 그 달에 없는 날짜는 마지막 날로 당긴다
function monthlyBoundary(year, month, reset, { hour, minute }) {
    const lastDay = new Date(year, month + 1, 0).getDate();
    return new Date(year, month, Math.min(reset.monthday, lastDay), hour, minute);
}

/** 지금 속한 주기가 시작된 시각. 주기가 '안 함'이면 null. */
export function periodStart(reset, now) {
    const time = parseTime(reset.time);
    const [year, month, date] = [now.getFullYear(), now.getMonth(), now.getDate()];
    const at = day => new Date(year, month, day, time.hour, time.minute);

    if (reset.cycle === 'daily') {
        const today = at(date);
        return today <= now ? today : at(date - 1);
    }
    if (reset.cycle === 'weekly') {
        const day = date - ((now.getDay() - reset.weekday + 7) % 7);
        const thisWeek = at(day);
        return thisWeek <= now ? thisWeek : at(day - 7);
    }
    if (reset.cycle === 'monthly') {
        const thisMonth = monthlyBoundary(year, month, reset, time);
        return thisMonth <= now ? thisMonth : monthlyBoundary(year, month - 1, reset, time);
    }
    return null;
}

/** 다음 초기화 시각. 주기가 '안 함'이면 null. */
export function nextReset(reset, now) {
    const start = periodStart(reset, now);
    if (!start) return null;
    const time = parseTime(reset.time);
    const [year, month, date] = [start.getFullYear(), start.getMonth(), start.getDate()];
    if (reset.cycle === 'monthly') return monthlyBoundary(year, month + 1, reset, time);
    return new Date(year, month, date + (reset.cycle === 'weekly' ? 7 : 1), time.hour, time.minute);
}

/** 마지막 초기화 뒤로 경계를 한 번이라도 넘겼는지. 며칠 꺼져 있었어도 한 번만 초기화하면 된다. */
export function needsReset(reset, lastResetAt, now) {
    const start = periodStart(reset, now);
    return start !== null && lastResetAt < start.getTime();
}

/**
 * 지금 울려야 하는 알람이면 그 예정 시각(ms), 아니면 null.
 * 날짜가 아니라 예정 시각과 마지막 발동 시각을 비교하므로 자정에 잠들어 있어도 다음 날 울린다.
 */
export function dueAlarm(timeText, lastFiredAt, now) {
    const time = parseTime(timeText);
    if (!time) return null;
    const at = day => new Date(now.getFullYear(), now.getMonth(), day, time.hour, time.minute);
    const today = at(now.getDate());
    const occurrence = (today <= now ? today : at(now.getDate() - 1)).getTime();
    if (now.getTime() - occurrence > ALARM_GRACE_MS) return null;
    // 시계를 되돌린 경우 미래에 울린 기록은 무시한다
    const fired = lastFiredAt > now.getTime() ? 0 : (lastFiredAt || 0);
    return fired < occurrence ? occurrence : null;
}

export function formatRemaining(ms) {
    const minutes = Math.ceil(ms / 60000);
    if (minutes < 60) return `${Math.max(1, minutes)}분`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return minutes % 60 ? `${hours}시간 ${minutes % 60}분` : `${hours}시간`;
    const days = Math.floor(hours / 24);
    return hours % 24 ? `${days}일 ${hours % 24}시간` : `${days}일`;
}
