// 앱 설치(홈 화면 추가)를 위한 최소 서비스워커.
// 일부러 아무것도 저장(캐시)하지 않아요 → 파일을 고치면 항상 바로 새 버전이 보여요.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
