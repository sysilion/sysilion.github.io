/*
 * 동기화에 쓰는 외부 서비스 설정. 빌드 과정이 없으므로 값을 여기에 직접 적는다.
 *
 * firebaseConfig: Firebase 콘솔 > 프로젝트 설정 > 내 앱(웹)에 나오는 값. 공개돼도 되는 값이고 접근은 firestore.rules 가 막는다.
 * 비어 있으면 설정 화면의 Google 방식이 '준비 중'으로 꺼진다. 서비스 계정 키는 어디에도 넣지 않는다.
 */
export const firebaseConfig = {
    apiKey: 'AIzaSyDIe0ce6Bas23XouObUDU82DiKZLJs5OAI',
    authDomain: 'tasktracker-7fde1.firebaseapp.com',
    projectId: 'tasktracker-7fde1',
    appId: '1:59685202300:web:ecd8adc0098d74c1ecdcf9'
};

// 개발용 Emulator 주소. 배포본에서는 항상 null 이다. 예: { auth: 'http://127.0.0.1:9099', firestore: 'http://127.0.0.1:8080' }
export const emulator = null;
