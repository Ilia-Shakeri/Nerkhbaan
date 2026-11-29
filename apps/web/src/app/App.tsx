import { BrowserRouter, HashRouter, useLocation, useNavigate } from "react-router-dom";
import { AppRouter, PUBLIC_ROUTE_PATHS } from "@/app/router/AppRouter";
import { AppProvider, useAppContext } from "@/app/context/AppContext";
import { Toaster } from "sonner";
import { useCallback, useEffect, useState, useRef } from "react";
import { SplashScreen } from "@/app/components/SplashScreen";
import { DesktopNotificationsBridge } from './components/DesktopNotificationsBridge';
import { applyPendingUpdate } from "@/pwa/registerServiceWorker";
import { logoutAuthPath } from './services/logout-state';
import { motion, AnimatePresence, MotionConfig } from "motion/react";

function AuthEventsBridge() {
  const { logout } = useAppContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  useEffect(() => {
    const onUnauthorized = () => {
      void logout();
      if (!PUBLIC_ROUTE_PATHS.includes(pathname)) navigate(logoutAuthPath(), { replace: true });
};

    window.addEventListener("auth-expired", onUnauthorized);
    return () => window.removeEventListener("auth-expired", onUnauthorized);
  }, [logout, navigate, pathname]);

  return null;
}

function AppContent() {
  const [showSplash, setShowSplash] = useState(() => {
    const prefersLessMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersLessMotion) return false;
    try { return !sessionStorage.getItem('splash-shown'); }
    catch { return true; }
  });
  const { language, theme } = useAppContext();
  const { pathname } = useLocation();
  useEffect(() => {
    const titles: Record<string, [string, string]> = {
      '/': ['داشبورد قیمت‌ها', 'Price dashboard'], '/auth': ['ورود', 'Sign in'],
      '/reference-rates': ['نرخ‌های مرجع', 'Reference rates'],
      '/forgot-password': ['بازیابی رمز', 'Password recovery'], '/alerts': ['هشدارها', 'Alerts'],
      '/settings': ['تنظیمات', 'Settings'], '/support': ['پشتیبانی', 'Support'],
      '/contact': ['تماس', 'Contact'], '/advanced-report': ['نمودار پیشرفته', 'Advanced chart'],
      '/analysis': ['تحلیل هوشمند', 'Smart Analysis'], '/assistant': ['دستیار هوشمند', 'Smart Assistant'],
      '/privacy': ['حریم خصوصی', 'Privacy'], '/terms': ['شرایط استفاده', 'Terms'],
      '/cookies': ['کوکی‌ها', 'Cookies'], '/refunds': ['لغو و بازپرداخت', 'Refunds'],
      '/business': ['اطلاعات کسب‌وکار', 'Business details'], '/change-password': ['تغییر رمز', 'Change password'],
    };
    document.title = `${titles[pathname]?.[language === 'fa' ? 0 : 1] ?? 'Nerkhbaan'} · ${language === 'fa' ? 'نرخ‌بان' : 'Nerkhbaan'}`;
  }, [pathname, language]);

  const [showOfflineBanner, setShowOfflineBanner] = useState(() => !navigator.onLine);
  const [updateReady, setUpdateReady] = useState(false);
  const stabilityTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleSplashComplete = useCallback(() => {
    try { sessionStorage.setItem('splash-shown', 'true'); }
    catch { /* Session storage may be disabled by the browser. */ }
    setShowSplash(false);
  }, []);

  useEffect(() => {
    const onUpdate = () => setUpdateReady(true);
    window.addEventListener('app-update-available', onUpdate);
    return () => window.removeEventListener('app-update-available', onUpdate);
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      if (stabilityTimer.current) clearTimeout(stabilityTimer.current);
      stabilityTimer.current = setTimeout(() => {
        setShowOfflineBanner(false);
      }, 1500);
    };
    const handleOffline = () => {
      if (stabilityTimer.current) clearTimeout(stabilityTimer.current);
      setShowOfflineBanner(true);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (stabilityTimer.current) clearTimeout(stabilityTimer.current);
    };
  }, []);

  return showSplash ? (
    <SplashScreen onComplete={handleSplashComplete} language={language} theme={theme} />
  ) : (
    <>
      <AnimatePresence>
        {showOfflineBanner && (
          <motion.div
            initial={{ y: -100, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: -100, opacity: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.3 }}
            className="fixed left-1/2 z-50 -translate-x-1/2 rounded-full bg-red-500 px-6 py-3 text-sm font-semibold text-white shadow-lg"
            style={{ top: 'max(1rem, env(safe-area-inset-top))' }}
            role="status"
            aria-live="polite"
          >
            {language === 'fa' ? 'شما آفلاین هستید' : 'You are offline'}
          </motion.div>
        )}
        {updateReady && (
          <motion.button
            type="button"
            initial={{ y: 100, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 100, opacity: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.3 }}
            onClick={() => { void applyPendingUpdate(); }}
            className="fixed left-1/2 z-50 min-h-11 -translate-x-1/2 rounded-full bg-emerald-600 px-6 py-3 text-sm font-semibold text-white shadow-lg active:scale-[0.98]"
            style={{ bottom: 'max(1rem, env(safe-area-inset-bottom))' }}
          >
            {language === 'fa' ? 'نسخه جدید آماده است — بازخوانی' : 'New version ready — reload'}
          </motion.button>
        )}
      </AnimatePresence>
      <AppRouter />
    </>
  );
}

export function App() {
  const Router = window.electronAPI ? HashRouter : BrowserRouter;
  return (
    <AppProvider>
      <MotionConfig reducedMotion="user">
        <Router>
          <AuthEventsBridge />
          <DesktopNotificationsBridge />
          <AppContent />
          <Toaster position="top-center" richColors />
        </Router>
      </MotionConfig>
    </AppProvider>
  );
}
