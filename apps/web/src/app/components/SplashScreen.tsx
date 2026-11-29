import { useEffect } from 'react';
import logo from '../../logo/logo.png';

interface SplashScreenProps {
  onComplete: () => void;
  language: 'fa' | 'en';
  theme: 'dark' | 'light';
}

const APP_VERSION = 'v2.8.19';

export function SplashScreen({ onComplete, language, theme }: SplashScreenProps) {
  useEffect(() => {
    const timer = window.setTimeout(onComplete, 420);
    return () => window.clearTimeout(timer);
  }, [onComplete]);

  return (
    <div
      className={`fixed inset-0 z-50 grid place-items-center overflow-hidden ${theme === 'dark' ? 'bg-[#0A0A0A] text-[#F4E5BF]' : 'bg-[#FFF8E8] text-[#5F4616]'}`}
    >
      <div className="splash-content flex flex-col items-center gap-4 px-6 text-center">
        <img src={logo} width={112} height={112} alt="" className="brand-logo size-28 object-contain" fetchPriority="high" />
        <span className="text-3xl font-bold">{language === 'fa' ? 'نرخ‌بان' : 'Nerkhbaan'}</span>
        <div className="h-0.5 w-24 overflow-hidden rounded-full bg-[#D4AF37]/20" aria-hidden="true">
          <span className="splash-trace block h-full w-full rounded-full bg-[#D4AF37]" />
        </div>
        <span role="status" className="text-xs">{language === 'fa' ? 'در حال آماده‌سازی' : 'Getting ready'}</span>
      </div>
      <small className="absolute bottom-5 font-mono text-xs opacity-60">{APP_VERSION}</small>
    </div>
  );
}
