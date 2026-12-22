/*
 * 숨은 탭에서는 페이지 타이머가 느려지므로 워커가 대신 박자를 보낸다.
 * 초기화와 알람 판단은 페이지가 schedule.js 로 한다.
 */
setInterval(() => postMessage('tick'), 10 * 1000);
