import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

if ('serviceWorker' in navigator) {
  if (import.meta.env.DEV) {
    navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => {
        registrations.forEach((registration) => {
          registration.unregister().catch(() => {});
        });
      })
      .catch(() => {});
  } else {
    try {
      registerSW({
        immediate: true,
        onOfflineReady() {
          // App shell ready for offline launch
        },
      });
    } catch {
      // Ignore service worker registration failures in restricted iframes
    }
  }
}

createRoot(document.getElementById('root')!).render(<App />);
