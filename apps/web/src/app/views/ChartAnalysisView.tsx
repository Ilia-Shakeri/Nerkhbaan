import { AssetIcon } from '../components/AssetIcon';
import { PageTitle } from '../components/PageTitle';
import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Sparkles, Loader2, RefreshCw, AlertCircle } from 'lucide-react';
import { Card } from '@nerkhbaan/ui/app/components/ui/card';
import { Button } from '@nerkhbaan/ui/app/components/ui/button';
import { useAppContext } from '../context/AppContext';
import { api, getPrices, type AnalyzeResponse, type PriceAsset } from '../services/api';
import { currentRightsEpoch, PRICING_RIGHTS_EVENT, safeAttributions } from '../services/price-stream';
import { subscribePricesConnection } from '../services/prices-connection';

export function ChartAnalysisView() {
  const { language, theme, currencyMode } = useAppContext();
  const isDark = theme === 'dark';

  const [assets, setAssets] = useState<PriceAsset[]>([]);
  const [isLoadingAssets, setIsLoadingAssets] = useState(true);
  const [assetsLoadFailed, setAssetsLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selectedAsset, setSelectedAsset] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [analysisError, setAnalysisError] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const analysisGeneration = useRef(0);
  const analysisRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const changed = () => {
      analysisGeneration.current += 1;
      analysisRequest.current?.abort();
      setAnalysis(null);
      setAnalysisError('');
      setSelectedAsset(null);
      setIsAnalyzing(false);
      setAssets([]);
      setLoadAttempt(value => value + 1);
    };
    window.addEventListener(PRICING_RIGHTS_EVENT, changed);
    const unsubscribe = subscribePricesConnection({});
    return () => {
      unsubscribe();
      window.removeEventListener(PRICING_RIGHTS_EVENT, changed);
      analysisGeneration.current += 1;
      analysisRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    analysisGeneration.current += 1;
    analysisRequest.current?.abort();
    setAnalysis(null);
    setAnalysisError('');
    setSelectedAsset(null);
    setIsAnalyzing(false);
  }, [currencyMode]);

  const t = {
    title: { fa: 'تحلیل هوشمند', en: 'Smart Analysis' },
    subtitle: {
      fa: 'یک دارایی را برای دریافت تحلیل بازار انتخاب کنید',
      en: 'Pick an asset to get a market read'
    },
    again: { fa: 'تحلیل دوباره', en: 'Re-analyze' },
    pickAsset: { fa: 'ابتدا یک دارایی انتخاب کنید', en: 'Select an asset first' },
    thinking: { fa: 'در حال بررسی بازار...', en: 'Reading the market...' },
    loadFail: { fa: 'خطا در بارگذاری دارایی‌ها', en: 'Failed to load assets' },
    noAssets: { fa: 'دارایی فعالی پیدا نشد', en: 'No active assets were found' },
    retry: { fa: 'تلاش دوباره', en: 'Try again' },
    analyzeFail: { fa: 'تحلیل در دسترس نیست', en: 'Analysis is unavailable' }
  };

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setIsLoadingAssets(true);
    setAssetsLoadFailed(false);
    getPrices(controller.signal)
      .then((data) => {
        if (!cancelled) setAssets(data?.assets ?? []);
      })
      .catch(() => {
        if (!cancelled) {
          setAssetsLoadFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingAssets(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [loadAttempt]);

  const handleAnalyze = async (asset: string) => {
    const generation = ++analysisGeneration.current;
    const epoch = currentRightsEpoch();
    analysisRequest.current?.abort();
    const controller = new AbortController();
    analysisRequest.current = controller;
    const current = () => generation === analysisGeneration.current && epoch === currentRightsEpoch();
    setSelectedAsset(asset);
    setIsAnalyzing(true);
    setAnalysis(null);
    setAnalysisError('');
    try {
      const result = await api.insights.analyze(asset, language, controller.signal,
        currencyMode === 'usd' && (asset === 'btc' || asset === 'usdt'));
      if (current()) {
        setAnalysis(result);
      }
    } catch (error) {
      if (current()) {
        const message = error instanceof Error ? error.message : '';
        setAnalysisError(message === 'Verified market data is not available for analysis'
          ? (language === 'fa' ? 'برای این دارایی دادهٔ معتبر کافی در دسترس نیست.' : 'There is insufficient verified data for this asset.')
          : t.analyzeFail[language]);
      }
    } finally {
      if (current()) setIsAnalyzing(false);
    }
  };

  return (
    <div className="h-full flex flex-col space-y-6">
      <div>
        <PageTitle icon={Sparkles} iconClassName="text-violet-700 dark:text-violet-300">{t.title[language]}</PageTitle>
        <p className={`mt-1 text-sm ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
          {t.subtitle[language]}
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 flex-1 min-h-0">
        <Card className={`lg:col-span-1 p-4 overflow-y-auto ${isDark ? 'bg-[#0E0E0E]/60 border-white/5' : 'bg-white/60 border-black/5'}`}>
          {isLoadingAssets ? (
            <div className="flex justify-center py-8">
              <Loader2 size={24} className={`animate-spin ${isDark ? 'text-[#D4AF37]' : 'text-[#9D7A20]'}`} />
            </div>
          ) : assetsLoadFailed ? (
            <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-center" role="alert">
              <AlertCircle size={24} className="text-amber-500" />
              <p className={`text-sm ${isDark ? 'text-gray-300' : 'text-gray-700'}`}>{t.loadFail[language]}</p>
              <Button type="button" variant="outline" onClick={() => setLoadAttempt((value) => value + 1)}>{t.retry[language]}</Button>
            </div>
          ) : assets.length === 0 ? (
            <div className={`flex min-h-48 items-center justify-center text-center text-sm ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
              {t.noAssets[language]}
            </div>
          ) : (
            <div className="space-y-3">
              {assets.map((asset) => (
                <motion.button
                  key={asset.asset}
                  onClick={() => handleAnalyze(asset.asset)}
                  disabled={isAnalyzing}
                  whileTap={{ scale: 0.98 }}
                  aria-pressed={selectedAsset === asset.asset}
                  className={`w-full rounded-xl p-3 text-start transition-[background-color,border-color,box-shadow] disabled:opacity-50 ${
                    selectedAsset === asset.asset
                      ? 'bg-[#D4AF37]/20 border border-[#D4AF37]'
                      : isDark ? 'bg-[#141414] hover:bg-[#1A1A1A]' : 'bg-white hover:bg-gray-50'
                  }`}
                >
                  <div className={`flex items-center gap-3 font-semibold text-sm ${isDark ? 'text-white' : 'text-[#3B2E13]'}`}><AssetIcon id={asset.asset} className="h-9 w-9 shrink-0" />
                    {language === 'fa' ? asset.label_fa : asset.label_en}
                  </div>
                  <div
                    className={`text-xs mt-1 ${
                      asset.change_percent === null || asset.change_percent === undefined || asset.change_percent === 0
                        ? isDark ? 'text-gray-400' : 'text-gray-600'
                        : asset.change_percent > 0
                          ? 'text-emerald-500'
                          : 'text-red-500'
                    }`}
                  >
                    {asset.change_percent === null || asset.change_percent === undefined
                      ? '—'
                      : `${asset.change_percent > 0 ? '+' : ''}${asset.change_percent}%`}
                  </div>
                </motion.button>
              ))}
            </div>
          )}
        </Card>

        <Card className={`lg:col-span-2 flex min-h-[400px] flex-col p-6 ${isDark ? 'bg-[#0E0E0E]/60 border-white/5' : 'bg-white/60 border-black/5'}`}>
          {isAnalyzing ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3">
              <Loader2 size={32} className={`animate-spin ${isDark ? 'text-[#D4AF37]' : 'text-[#9D7A20]'}`} />
              <p className={`text-sm ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>{t.thinking[language]}</p>
            </div>
          ) : analysisError ? (
            <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
              <p className="text-sm">{analysisError}</p>
              {selectedAsset && <Button variant="outline" onClick={() => handleAnalyze(selectedAsset)}>{t.retry[language]}</Button>}
            </div>
          ) : analysis ? (
            <>
              <div className="flex-1 overflow-y-auto">
                {analysis.mode === 'local' && <p className="mb-3 text-xs text-muted-foreground">
                  {analysis.price_basis === 'iran_usd_reference'
                    ? (language === 'fa' ? 'تحلیل نرخ دلاری مرجع ایران' : 'Iranian USD reference analysis')
                    : (language === 'fa' ? 'خلاصهٔ محاسباتی از دادهٔ نرخ‌بان' : 'Summary calculated from Nerkhbaan data')}
                </p>}
                <p className={`whitespace-pre-wrap leading-8 text-sm ${isDark ? 'text-[#E2D3AA]' : 'text-[#4A3913]'}`}>
                  {analysis.analysis}
                </p>
                {safeAttributions(analysis.attributions).map(source => <a key={source.url} className="mt-3 inline-block text-xs underline"
                  href={source.url} target="_blank" rel="noreferrer">{source.label}</a>)}
              </div>
              {selectedAsset && (
                <div className="pt-4">
                  <Button
                    onClick={() => handleAnalyze(selectedAsset)}
                    className="gap-2 bg-[#D4AF37] text-black"
                  >
                    <RefreshCw size={16} />
                    {t.again[language]}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center">
                <Sparkles size={48} className={`mx-auto mb-4 ${isDark ? 'text-gray-600' : 'text-gray-400'}`} />
                <p className={`text-sm ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
                  {t.pickAsset[language]}
                </p>
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
