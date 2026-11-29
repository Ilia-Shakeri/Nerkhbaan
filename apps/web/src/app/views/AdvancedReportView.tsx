import { useEffect, useRef, useState } from 'react';
import { ChartCandlestick, ExternalLink, LoaderCircle } from 'lucide-react';
import { Button } from '@nerkhbaan/ui/app/components/ui/button';
import { PageTitle } from '../components/PageTitle';
import { useAppContext } from '../context/AppContext';

export function AdvancedReportView() {
  const { language, theme } = useAppContext();
  const containerRef = useRef<HTMLDivElement>(null);
  const [allowed, setAllowed] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const isDark = theme === 'dark';

  useEffect(() => {
    if (!allowed || !containerRef.current) return;
    const container = containerRef.current;
    container.replaceChildren();
    setStatus('loading');
    const widget = document.createElement('div');
    widget.className = 'tradingview-widget-container__widget h-full w-full';
    const script = document.createElement('script');
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.text = JSON.stringify({
      autosize: true,
      symbol: 'BINANCE:BTCUSDT',
      interval: '60',
      timezone: 'Asia/Tehran',
      theme: isDark ? 'dark' : 'light',
      style: '1',
      locale: language === 'fa' ? 'fa_IR' : 'en',
      allow_symbol_change: true,
      calendar: false,
      hide_side_toolbar: true,
      withdateranges: true,
      support_host: 'https://www.tradingview.com',
    });
    const timer = window.setTimeout(() => setStatus('error'), 15_000);
    const finish = (result: 'ready' | 'error') => {
      window.clearTimeout(timer);
      setStatus(result);
    };
    const onFrameLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement && event.target.src.startsWith('https://')) finish('ready');
    };
    container.addEventListener('load', onFrameLoad, true);
    script.onerror = () => finish('error');
    container.append(widget, script);
    return () => {
      window.clearTimeout(timer);
      container.removeEventListener('load', onFrameLoad, true);
      script.onerror = null;
      container.replaceChildren();
    };
  }, [allowed, isDark, language]);

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageTitle icon={ChartCandlestick} iconClassName="text-sky-700 dark:text-sky-300">
          {language === 'fa' ? 'نمودار پیشرفته' : 'Advanced chart'}
        </PageTitle>
        <Button asChild variant="ghost"><a href="https://www.tradingview.com/chart/?symbol=BINANCE%3ABTCUSDT" target="_blank" rel="noopener noreferrer"><ExternalLink size={16} />TradingView</a></Button>
      </div>

      {!allowed ? (
        <div className={`flex min-h-64 flex-col items-center justify-center gap-4 rounded-2xl border p-6 text-center ${isDark ? 'border-white/10 bg-[#0B0B0B]' : 'border-[#D4AF37]/20 bg-white/75'}`}>
          <p className={`max-w-lg text-sm leading-7 ${isDark ? 'text-[#CDBB8C]' : 'text-[#6E5317]'}`}>{language === 'fa' ? 'با بارگذاری نمودار، اطلاعات شبکه و مرورگر با TradingView به اشتراک گذاشته می‌شود.' : 'Loading the chart shares network and browser information with TradingView.'}</p>
          <Button type="button" variant="primary" onClick={() => setAllowed(true)}>{language === 'fa' ? 'بارگذاری نمودار' : 'Load chart'}</Button>
        </div>
      ) : (
        <div className={`relative h-[clamp(26rem,68dvh,48rem)] overflow-hidden rounded-2xl border ${isDark ? 'border-white/10 bg-[#0B0B0B]' : 'border-[#D4AF37]/20 bg-white'}`}>
          {status === 'loading' && <div role="status" className="absolute inset-0 z-10 flex items-center justify-center gap-2"><LoaderCircle className="motion-safe:animate-spin" /><span>{language === 'fa' ? 'در حال بارگذاری نمودار…' : 'Loading chart…'}</span></div>}
          {status === 'error' && <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 p-6 text-center"><p>{language === 'fa' ? 'نمودار بار نشد. اتصال یا محدودیت شبکه را بررسی کنید.' : 'The chart did not load. Check network access or filtering.'}</p><Button type="button" variant="outline" onClick={() => { setAllowed(false); setStatus('idle'); }}>{language === 'fa' ? 'تلاش دوباره' : 'Try again'}</Button></div>}
          <div ref={containerRef} className="h-full w-full" aria-label={language === 'fa' ? 'نمودار تعاملی TradingView' : 'Interactive TradingView chart'} />
        </div>
      )}
    </section>
  );
}
