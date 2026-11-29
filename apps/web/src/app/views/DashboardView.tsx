import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ColorType, CrosshairMode, LineSeries, createChart, type IChartApi, type ISeriesApi, type LineData, type Time, type UTCTimestamp } from 'lightweight-charts';
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellPlus, Webhook, Mail, Smartphone, AlertTriangle, Maximize2, ChevronDown, Database, RefreshCw, LayoutDashboard } from 'lucide-react';
import { AssetIcon } from '../components/AssetIcon';

import { Card, CardContent, CardHeader, CardTitle } from '@nerkhbaan/ui/app/components/ui/card';
import { Button } from '@nerkhbaan/ui/app/components/ui/button';
import { useAppContext } from '../context/AppContext';
import { Modal } from '@nerkhbaan/ui/app/components/ui/Modal';
import { Input } from '@nerkhbaan/ui/app/components/ui/input';
import { Switch } from '@nerkhbaan/ui/app/components/ui/switch';
import { PageTitle } from '../components/PageTitle';
import { subscribePricesConnection } from '../services/prices-connection';
import { toast } from 'sonner';
import { formatHistoryTimestamp, historyTimeInfoForCurrency, isDailyHistory, publicationTimeDetails, type HistoryTimeInfo } from '../services/history-time';
import { acceptRightsRevision, canonicalLegDetails, clearSnapshotPrices, currentRightsRevision, PRICING_RIGHTS_EVENT, rightsArePending, safeAttributions } from '../services/price-stream';
import {
  api,
  formatPrice,
  getPriceHistory,
  getPrices,
  getReferenceRates,
  queryKeys,
  type CurrencyMode,
  type InstrumentSourcesResponse,
  type OperationalPriceStatus,
  type PriceAsset,
  type PricesResponse,
  type PriceTimeframe,
  type PriceSourceMode,
  type ReferenceRateItem,
  type SourceAttribution,
} from '../services/api';

type AssetId = 'gold' | 'silver' | 'usdt' | 'btc';

type AssetPoint = HistoryTimeInfo & {
  timestamp: string;
  value_usd: number | null;
  value_toman: number | null;
  time_info_usd?: HistoryTimeInfo | null;
  time_info_toman?: HistoryTimeInfo | null;
};

type AssetCard = {
  id: AssetId;
  currency: CurrencyMode;
  label: { fa: string; en: string };
  priceUsd: number | null;
  priceToman: number | null;
  // Null whenever no 24h baseline exists yet — a new instrument, or a chain
  // that has not produced two comparable points.
  changePercent: number | null;
  unit: string;
  isUp: boolean;
  history: AssetPoint[];
  sourceUsd: string;
  sourceToman: string;
  usdAttributions: SourceAttribution[];
  tomanAttributions: SourceAttribution[];
  usdStatus: OperationalPriceStatus;
  tomanStatus: OperationalPriceStatus;
  staleMinutes: number | null;
  chartError: boolean;
  chartErrorMessage: { fa: string; en: string };
  observedAt: string | null;
  sourceObservedAt: string | null;
  canonicalAt: string | null;
  ageSeconds: number | null;
  sourceSummary: string | Record<string, unknown> | null;
  candidatePriceUsd: number | null;
  candidatePriceToman: number | null;
  candidateProvider: string | null;
  candidateObservedAt: string | null;
  differencePercent: number | null;
  verificationStatus: string | null;
};

const CHART_ORDER_STORAGE_KEY = 'dashboard-chart-order-v3';
const DEFAULT_ASSET_ORDER: AssetId[] = ['gold', 'silver', 'usdt', 'btc'];
const USD_REFERENCE_ASSETS = { btc: 'BTC_USD_IRAN_REFERENCE', usdt: 'USDT_USD_IRAN_REFERENCE' } as const;
const REFERENCE_ASSETS = ['btc', 'usdt'] as const;
const TIMEFRAMES: PriceTimeframe[] = ['1h', '24h', '7d', '30d', '1y'];
const DEFAULT_TIMEFRAMES: Record<AssetId, PriceTimeframe> = {
  gold: '7d',
  silver: '30d',
  usdt: '7d',
  btc: '7d',
};

const CHART_COLORS: Record<AssetId, { dark: string; light: string }> = {
  gold: { dark: '#D4AF37', light: '#B8860B' },
  silver: { dark: '#C0C8D8', light: '#7F8896' },
  usdt: { dark: '#22C55E', light: '#16A34A' },
  btc: { dark: '#F7931A', light: '#D97706' }
};

const STATUS_COLORS: Record<OperationalPriceStatus, { dark: string; light: string }> = {
  preview: { dark: 'bg-amber-500/10 text-amber-300', light: 'bg-amber-100 text-amber-800' },
  live: { dark: 'bg-emerald-500/10 text-emerald-400', light: 'bg-emerald-100 text-emerald-700' },
  fresh_cache: { dark: 'bg-sky-500/10 text-sky-300', light: 'bg-sky-100 text-sky-700' },
  cached: { dark: 'bg-sky-500/10 text-sky-300', light: 'bg-sky-100 text-sky-700' },
  verifying: { dark: 'bg-yellow-500/10 text-yellow-300', light: 'bg-yellow-100 text-yellow-800' },
  suspicious: { dark: 'bg-orange-500/10 text-orange-300', light: 'bg-orange-100 text-orange-800' },
  suspicious_unconfirmed: { dark: 'bg-orange-500/10 text-orange-300', light: 'bg-orange-100 text-orange-800' },
  derived_fallback: { dark: 'bg-purple-500/10 text-purple-300', light: 'bg-purple-100 text-purple-800' },
  stale: { dark: 'bg-amber-500/10 text-amber-300', light: 'bg-amber-100 text-amber-800' },
  expired: { dark: 'bg-red-500/10 text-red-300', light: 'bg-red-100 text-red-800' },
  unpersisted: { dark: 'bg-blue-500/10 text-blue-300', light: 'bg-blue-100 text-blue-800' },
  unavailable: { dark: 'bg-red-500/10 text-red-400', light: 'bg-red-100 text-red-700' }
};

const INSTRUMENT_IDS: Record<AssetId, Record<CurrencyMode, string>> = {
  gold: { usd: 'XAU_USD_OZ', toman: 'GOLD_18K_TOMAN_GRAM' },
  silver: { usd: 'XAG_USD_OZ', toman: 'SILVER_999_TOMAN_GRAM' },
  usdt: { usd: 'USDT_USD', toman: 'USDT_TOMAN' },
  btc: { usd: 'BTC_USD', toman: 'BTC_TOMAN' },
};

const ASSET_LABELS: Record<AssetId, { fa: string; en: string }> = {
  gold: { fa: 'طلا', en: 'Gold' },
  silver: { fa: 'نقره', en: 'Silver' },
  usdt: { fa: 'تتر', en: 'Tether' },
  btc: { fa: 'بیت کوین', en: 'Bitcoin' }
};

const getInitialAssetOrder = (): AssetId[] => {
  if (typeof window === 'undefined') {
    return DEFAULT_ASSET_ORDER;
  }
  try {
    const rawValue = window.localStorage.getItem(CHART_ORDER_STORAGE_KEY);
    if (!rawValue) {
      return DEFAULT_ASSET_ORDER;
    }
    const parsed = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) {
      return DEFAULT_ASSET_ORDER;
    }
    const validIds = new Set(DEFAULT_ASSET_ORDER);
    const savedIds = [...new Set(parsed.filter(
      (value): value is AssetId => typeof value === 'string' && validIds.has(value as AssetId)
    ))];
    const missingIds = DEFAULT_ASSET_ORDER.filter((id) => !savedIds.includes(id));
    return [...savedIds, ...missingIds];
  } catch {
    return DEFAULT_ASSET_ORDER;
  }
};

const buildPlaceholderAsset = (id: AssetId): PriceAsset => ({
  asset: id,
  label_fa: ASSET_LABELS[id].fa,
  label_en: ASSET_LABELS[id].en,
  price_usd: null,
  price_toman: null,
  change_percent: Number.NaN,
  trend: 'up',
  source_usd: 'unavailable',
  source_toman: 'unavailable',
  usd_status: 'unavailable',
  toman_status: 'unavailable',
  stale_minutes: null,
  chart_error: true,
  chart_error_message: { fa: 'امکان دریافت اطلاعات وجود ندارد', en: 'Unable to fetch data' },
  history: [],
  observed_at: null,
  canonical_at: null,
  age_seconds: null,
});

const EMPTY_ASSETS: PriceAsset[] = DEFAULT_ASSET_ORDER.map(buildPlaceholderAsset);

const normalizeStatus = (value: unknown): OperationalPriceStatus => {
  if (value === 'confirmed') return 'live';
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(STATUS_COLORS, value)
    ? value as OperationalPriceStatus
    : 'unavailable';
};

const otherCurrency = (mode: CurrencyMode): CurrencyMode => mode === 'usd' ? 'toman' : 'usd';

function hasCurrentUsd(asset: PriceAsset | undefined) {
  const price = asset?.price_usd;
  return typeof price === 'number' && Number.isFinite(price) && price > 0 &&
    ['live', 'confirmed', 'fresh_cache', 'derived_fallback', 'unpersisted'].includes(asset?.usd_status ?? '');
}

function currentReference(item: ReferenceRateItem, checkedAt: string, now: number) {
  const { current } = item;
  const check = Date.parse(checkedAt);
  const age = current.age_seconds === null ? NaN : current.age_seconds + Math.max(0, (now - check) / 1000);
  if (current.status === 'unavailable_reference' || !Number.isFinite(age) || age > current.maximum_reference_age_seconds ||
      typeof current.price !== 'number' || !Number.isFinite(current.price) || current.price <= 0) return null;
  return { current, delayed: current.status === 'delayed_reference' || age > current.freshness_limit_seconds };
}

const referencePriceFormat = (language: 'fa' | 'en') => new Intl.NumberFormat(language === 'fa' ? 'fa-IR' : 'en-US', {
  maximumSignificantDigits: 10,
});

function ReferenceQuote({ quote, language }: { quote: NonNullable<ReturnType<typeof currentReference>>; language: 'fa' | 'en' }) {
  const { current, delayed } = quote;
  const fa = language === 'fa';
  return <div className="mb-5 space-y-2" data-usd-reference-quote>
    <p className="text-xs font-semibold text-muted-foreground">{fa ? 'نرخ دلاری مرجع ایران' : 'Iranian USD reference'}</p>
    <p className="text-4xl font-bold tabular-nums" dir="ltr">
      {referencePriceFormat(language).format(current.price!)} <span className="text-sm">USD</span>
    </p>
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>{delayed ? (fa ? 'مرجع با تأخیر' : 'Delayed reference') : (fa ? 'مرجع تازه' : 'Fresh reference')}</span>
      <time dateTime={current.observed_at ?? undefined} dir="ltr">{current.source_date} {current.source_time}</time>
      <span>{fa ? 'به وقت تهران · نسبت قیمت تومانی دارایی به دلار/تومان' : 'Tehran time · asset in toman divided by USD in toman'}</span>
    </p>
    <SourceCredits items={safeAttributions([current.attribution])} language={language} />
  </div>;
}

function priceCurrency(asset: PriceAsset | undefined, preferred: CurrencyMode): CurrencyMode {
  const hasPrice = (mode: CurrencyMode) => {
    const value = mode === 'usd' ? asset?.price_usd : asset?.price_toman;
    const status = mode === 'usd' ? asset?.usd_status : asset?.toman_status;
    return status !== 'unavailable' && typeof value === 'number' && Number.isFinite(value) && value > 0;
  };
  return !hasPrice(preferred) && hasPrice(otherCurrency(preferred)) ? otherCurrency(preferred) : preferred;
}

const buildLiveCard = (asset: PriceAsset | undefined, id: AssetId, mode: CurrencyMode): AssetCard => {
  if (!asset) {
    const placeholder = buildPlaceholderAsset(id);
    return {
      id,
      currency: mode,
      label: { fa: placeholder.label_fa, en: placeholder.label_en },
      priceUsd: placeholder.price_usd,
      priceToman: placeholder.price_toman,
      changePercent: placeholder.change_percent,
      unit: '',
      isUp: placeholder.trend === 'up',
      history: placeholder.history,
      sourceUsd: placeholder.source_usd,
      sourceToman: placeholder.source_toman,
      usdAttributions: [], tomanAttributions: [],
      usdStatus: placeholder.usd_status,
      tomanStatus: placeholder.toman_status,
      staleMinutes: placeholder.stale_minutes,
      chartError: placeholder.chart_error,
      chartErrorMessage: placeholder.chart_error_message,
      observedAt: null,
      sourceObservedAt: null,
      canonicalAt: null,
      ageSeconds: null,
      sourceSummary: null,
      candidatePriceUsd: null,
      candidatePriceToman: null,
      candidateProvider: null,
      candidateObservedAt: null,
      differencePercent: null,
      verificationStatus: null,
    };
  }
  return {
    id,
    currency: mode,
    label: { fa: asset.label_fa, en: asset.label_en },
    priceUsd: asset.price_usd,
    priceToman: asset.price_toman,
    changePercent: (mode === 'usd' ? asset.change_percent_usd : asset.change_percent_toman) ?? null,
    unit: (() => {
      const unit = mode === 'usd' ? asset.unit_usd : asset.unit_toman;
      return unit ? `${unit.weight_unit}${unit.purity ? ` · ${unit.purity}` : ''}` : '';
    })(),
    isUp: ((mode === 'usd' ? asset.change_percent_usd : asset.change_percent_toman) ?? 0) >= 0,
    history: asset.history,
    sourceUsd: asset.source_usd,
    sourceToman: asset.source_toman,
    usdAttributions: safeAttributions(asset.usd_attributions),
    tomanAttributions: safeAttributions(asset.toman_attributions),
    usdStatus: normalizeStatus(asset.usd_status),
    tomanStatus: normalizeStatus(asset.toman_status),
    staleMinutes: asset.stale_minutes,
    chartError: asset.chart_error,
    chartErrorMessage: asset.chart_error_message,
    observedAt: (mode === 'usd' ? asset.usd_observed_at : asset.toman_observed_at) ?? null,
    sourceObservedAt: (mode === 'usd' ? asset.usd_observed_at : asset.toman_observed_at) ?? null,
    canonicalAt: asset.canonical_at ?? null,
    ageSeconds: asset.age_seconds ?? (asset.stale_minutes === null ? null : asset.stale_minutes * 60),
    sourceSummary: (mode === 'usd' ? asset.usd_source_summary : asset.toman_source_summary) ?? null,
    candidatePriceUsd: asset.candidate_price_usd ?? null,
    candidatePriceToman: asset.candidate_price_toman ?? null,
    candidateProvider: asset.candidate_provider ?? null,
    candidateObservedAt: asset.candidate_observed_at ?? null,
    differencePercent: asset.difference_percent ?? null,
    verificationStatus: asset.verification_status ?? null,
  };
};

const formatAge = (seconds: number | null, language: 'fa' | 'en'): string => {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return language === 'fa' ? 'نامشخص' : 'Unknown';
  const rounded = Math.floor(seconds);
  if (rounded < 60) return language === 'fa' ? `${rounded} ثانیه` : `${rounded}s`;
  if (rounded < 3600) return language === 'fa' ? `${Math.floor(rounded / 60)} دقیقه` : `${Math.floor(rounded / 60)}m`;
  if (rounded < 86400) return language === 'fa' ? `${Math.floor(rounded / 3600)} ساعت` : `${Math.floor(rounded / 3600)}h`;
  return language === 'fa' ? `${Math.floor(rounded / 86400)} روز` : `${Math.floor(rounded / 86400)}d`;
};

const parseChartTimestamp = (timestamp: string): number => {
  const value = timestamp.trim();
  const hasTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  return Date.parse(hasTimeZone ? value : `${value}Z`);
};

const chartTimeToDate = (time: Time): Date | null => {
  if (typeof time === 'number') return new Date(time * 1_000);
  if (typeof time === 'string') {
    const milliseconds = parseChartTimestamp(time);
    return Number.isFinite(milliseconds) ? new Date(milliseconds) : null;
  }
  return new Date(Date.UTC(time.year, time.month - 1, time.day));
};

const formatChartDateTime = (time: Time, language: 'fa' | 'en', info?: HistoryTimeInfo): string => {
  const date = chartTimeToDate(time);
  if (!date) return '';
  return formatHistoryTimestamp(date, language, info);
};

const formatChartTick = (time: Time, language: 'fa' | 'en', info?: HistoryTimeInfo): string => {
  const date = chartTimeToDate(time);
  if (!date) return '';
  return formatHistoryTimestamp(date, language, info, true);
};

const toChartValue = (point: AssetPoint, mode: CurrencyMode) => {
  const raw = mode === 'usd' ? point.value_usd : point.value_toman;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;

  return null;
};

const toChartData = (
  points: AssetPoint[],
  mode: CurrencyMode,
): LineData<UTCTimestamp>[] => {
  const unique = new Map<number, LineData<UTCTimestamp>>();
  for (const point of points) {
    const milliseconds = parseChartTimestamp(point.timestamp);
    const value = toChartValue(point, mode);
    if (!Number.isFinite(milliseconds) || value === null) continue;
    const time = Math.floor(milliseconds / 1_000);
    unique.set(time, { time: time as UTCTimestamp, value,
      customValues: { history_time: historyTimeInfoForCurrency(point, mode) } });
  }
  return [...unique.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, point]) => point);
};

function ChartUnavailableState({
  isDark,
  language,
  isRetrying,
  error,
  onRetry,
  className = 'h-[320px] min-h-[320px] sm:h-[400px] sm:min-h-[400px]',
}: {
  isDark: boolean;
  language: 'fa' | 'en';
  isRetrying: boolean;
  error: Error | null;
  onRetry: () => void;
  className?: string;
}) {
  const title = error
    ? language === 'fa' ? 'دریافت داده نمودار ناموفق بود' : 'Chart data could not be loaded'
    : language === 'fa' ? 'برای این بازه داده نمودار وجود ندارد' : 'No chart data exists for this range';
  const detail = error
    ? language === 'fa' ? 'ارتباط با سرور را بررسی کنید و دوباره تلاش کنید.' : 'Check the server connection and try again.'
    : language === 'fa' ? 'با رسیدن داده جدید، نمودار اینجا نمایش داده می‌شود.' : 'The chart will appear here when recorded data is available.';

  return (
    <div className={`flex w-full flex-col items-center justify-center gap-3 rounded-[1.5rem] border px-6 text-center backdrop-blur-md ${className} ${
      isDark ? 'border-red-500/20 bg-[#1A0B0B]/50' : 'border-red-200 bg-[#FFF0F0]/50'
    }`}>
      <div className={`text-sm font-semibold ${isDark ? 'text-red-400' : 'text-red-600'}`}>{title}</div>
      <div className={`max-w-sm text-xs ${isDark ? 'text-[#CDBB8C]' : 'text-[#7A5E24]'}`}>{detail}</div>
      <Button type="button" variant="outline" size="sm" disabled={isRetrying} onClick={onRetry} className="gap-2">
        <RefreshCw size={14} className={isRetrying ? 'animate-spin' : ''} />
        {language === 'fa' ? 'تلاش دوباره' : 'Retry'}
      </Button>
    </div>
  );
}

function FinancialChart({
  data,
  color,
  isDark,
  currencyMode,
  reference = false,
  language,
  className = 'h-[320px] min-h-[320px] sm:h-[400px] sm:min-h-[400px]',
}: {
  data: LineData<UTCTimestamp>[];
  color: string;
  isDark: boolean;
  currencyMode: CurrencyMode;
  reference?: boolean;
  language: 'fa' | 'en';
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const fittedRef = useRef(false);
  const timeInfoRef = useRef(new Map<number, HistoryTimeInfo>());
  const dailyOnlyRef = useRef(false);
  const [crosshairPoint, setCrosshairPoint] = useState<{ value: number; time: Time; info?: HistoryTimeInfo } | null>(null);
  const descriptionId = useId();
  const tableId = useId();
  const chartPrice = useMemo(() => {
    const formatter = referencePriceFormat(language);
    return (value: number | null) => reference && value !== null ? formatter.format(value) : formatPrice(value, currencyMode, language);
  }, [currencyMode, language, reference]);
  const values = data.map((point) => point.value).filter(Number.isFinite);
  const latestPoint = data.length ? data[data.length - 1] : undefined;
  const minimum = values.length ? Math.min(...values) : null;
  const maximum = values.length ? Math.max(...values) : null;
  const dailyOnly = data.length > 0 && data.every(point => isDailyHistory(point.customValues?.history_time as HistoryTimeInfo | undefined));
  const hasDaily = data.some(point => isDailyHistory(point.customValues?.history_time as HistoryTimeInfo | undefined));
  const timeInfoAt = (time: Time): HistoryTimeInfo | undefined => {
    const date = chartTimeToDate(time);
    return (date ? timeInfoRef.current.get(Math.floor(date.getTime() / 1_000)) : undefined)
      ?? (dailyOnlyRef.current ? { timestamp_precision: 'day' } : undefined);
  };
  const chartDescription = data.length
    ? language === 'fa'
      ? `نمودار دارای ${data.length} نقطه است. آخرین مقدار ${chartPrice(latestPoint?.value ?? null)}، کمینه ${chartPrice(minimum)} و بیشینه ${chartPrice(maximum)} است.`
      : `Chart with ${data.length} points. Latest ${chartPrice(latestPoint?.value ?? null)}, minimum ${chartPrice(minimum)}, and maximum ${chartPrice(maximum)}.`
    : language === 'fa' ? 'نمودار داده‌ای ندارد.' : 'The chart has no data.';

  useEffect(() => {
    timeInfoRef.current = new Map(data.map(point => [Number(point.time), (point.customValues?.history_time as HistoryTimeInfo | undefined) ?? {}]));
    dailyOnlyRef.current = dailyOnly;
  }, [data, dailyOnly]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: isDark ? '#AA986A' : '#7A5E24',
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: isDark ? 'rgba(212,175,55,0.06)' : 'rgba(122,94,36,0.08)' },
        horzLines: { color: isDark ? 'rgba(212,175,55,0.10)' : 'rgba(122,94,36,0.12)' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color, labelBackgroundColor: color },
        horzLine: { color, labelBackgroundColor: color },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 3,
        barSpacing: 8,
        minBarSpacing: 2,
        tickMarkFormatter: (time: Time) => formatChartTick(time, language, timeInfoAt(time)),
      },
      handleScale: true,
      handleScroll: true,
      localization: {
        locale: language === 'fa' ? 'fa-IR' : 'en-US',
        priceFormatter: chartPrice,
        timeFormatter: (time: Time) => formatChartDateTime(time, language, timeInfoAt(time)),
      },
    });
    const series = chart.addSeries(LineSeries, {
      color,
      lineWidth: 3,
      priceLineVisible: true,
      lastValueVisible: true,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 5,
      ...(reference ? { priceFormat: { type: 'custom', minMove: 0.000001, formatter: chartPrice } } : {}),
    });

    chart.subscribeCrosshairMove((event) => {
      const point = event.seriesData.get(series);
      setCrosshairPoint(
        event.time && point && 'value' in point && typeof point.value === 'number'
          ? { value: point.value, time: event.time, info: timeInfoAt(event.time) }
          : null,
      );
    });
    chartRef.current = chart;
    seriesRef.current = series;
    fittedRef.current = false;

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [chartPrice, color, isDark, language, reference]);

  useEffect(() => {
    setCrosshairPoint(null);
    chartRef.current?.applyOptions({ timeScale: { timeVisible: !dailyOnly } });
    seriesRef.current?.applyOptions({ pointMarkersVisible: data.length === 1 });
    seriesRef.current?.setData(data);
    if (data.length > 0 && !fittedRef.current) {
      chartRef.current?.timeScale().fitContent();
      fittedRef.current = true;
    }
  }, [data, dailyOnly, chartPrice, color, isDark, language, reference]);

  return (
    <div className={`relative w-full ${className}`} dir="ltr" data-chart-interactive="true">
      <p id={descriptionId} className="sr-only">{chartDescription}</p>
      {/* TradingView Lightweight Charts™ Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/ */}
      <div ref={containerRef} className="h-full w-full" role="img" tabIndex={0} aria-describedby={descriptionId} />
      {hasDaily && <span className={`pointer-events-none absolute start-3 top-3 max-w-[calc(100%-8rem)] rounded px-2 py-1 text-xs ${isDark ? 'bg-black/75 text-gray-300' : 'bg-white/85 text-gray-700'}`} style={{ visibility: crosshairPoint ? 'hidden' : 'visible' }} data-history-precision="day">
        {language === 'fa' ? 'شامل نرخ پایانی روز' : 'Includes daily closing rates'}
      </span>}
      {crosshairPoint && (
        <div className={`pointer-events-none absolute start-3 top-3 z-10 rounded-lg border px-2 py-1 text-xs font-bold backdrop-blur ${
          isDark ? 'border-white/10 bg-black/75 text-white' : 'border-black/10 bg-white/85 text-[#3B2E13]'
        }`}>
          <div>{chartPrice(crosshairPoint.value)}</div>
          <div className={`mt-0.5 text-xs font-medium ${isDark ? 'text-[#CDBB8C]' : 'text-[#7A5E24]'}`}>
            {formatChartDateTime(crosshairPoint.time, language, crosshairPoint.info)}
          </div>
        </div>
      )}
      <table id={tableId} className="sr-only">
        <caption>{language === 'fa' ? 'آخرین داده‌های نمودار قیمت' : 'Latest chart price data'}</caption>
        <thead><tr><th>{language === 'fa' ? 'زمان' : 'Time'}</th><th>{language === 'fa' ? 'قیمت' : 'Price'}</th></tr></thead>
        <tbody>
          {data.slice(-20).map((point) => (
            <tr key={String(point.time)}><td>{formatChartDateTime(point.time, language, point.customValues?.history_time as HistoryTimeInfo | undefined)}</td><td>{chartPrice(point.value)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SourceCredits({ items, language, kind = 'price' }: { items: SourceAttribution[]; language: 'fa' | 'en'; kind?: 'price' | 'history' }) {
  if (!items.length) return null;
  return <p className="my-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#6A4D16] dark:text-[#CDBB8C]" aria-label={kind === 'history' ? (language === 'fa' ? 'منابع نمودار' : 'Chart sources') : (language === 'fa' ? 'منابع قیمت' : 'Price sources')}>
    <span>{kind === 'history' ? (language === 'fa' ? 'منبع نمودار:' : 'Chart sources:') : (language === 'fa' ? 'منبع قیمت:' : 'Price sources:')}</span>
    {items.map(item => <a key={`${item.label}:${item.url}`} href={item.url} target="_blank" rel="noopener noreferrer" className="min-h-6 underline underline-offset-4 hover:text-[#D4AF37]">{item.label}</a>)}
  </p>;
}

export function DashboardView() {
  const reduceMotion = useReducedMotion();
  const { language, theme, currencyMode } = useAppContext();
  const isDark = theme === 'dark';
  const queryClient = useQueryClient();

  const [assetOrder, setAssetOrder] = useState<AssetId[]>(getInitialAssetOrder);
  const [orderAnnouncement, setOrderAnnouncement] = useState('');
  const [timeframeByAsset, setTimeframeByAsset] = useState<Record<AssetId, PriceTimeframe>>(DEFAULT_TIMEFRAMES);
  const [socketStatus, setSocketStatus] = useState<'connecting' | 'live' | 'fallback'>('connecting');
  const [draggedAssetId, setDraggedAssetId] = useState<AssetId | null>(null);
  const [dragOverAssetId, setDragOverAssetId] = useState<AssetId | null>(null);
  const [dragReadyAssetId, setDragReadyAssetId] = useState<AssetId | null>(null);
  const [isAlertModalOpen, setIsAlertModalOpen] = useState(false);
  const [selectedAssetForAlert, setSelectedAssetForAlert] = useState<AssetId>('gold');
  const [alertCurrency, setAlertCurrency] = useState<CurrencyMode>(currencyMode);
  const [alertTargetPrice, setAlertTargetPrice] = useState('');
  const [alertPriceSourceMode, setAlertPriceSourceMode] = useState<PriceSourceMode>('ordinary');
  const [alertNotifyApp, setAlertNotifyApp] = useState(true);
  const [alertNotifyEmail, setAlertNotifyEmail] = useState(false);
  const [alertNotifyWebhook, setAlertNotifyWebhook] = useState(false);
  const [alertWebhookUrl, setAlertWebhookUrl] = useState('');
  const [alertEnableDlq, setAlertEnableDlq] = useState(false);
  const [isSavingAlert, setIsSavingAlert] = useState(false);
  const [fullscreenAsset, setFullscreenAsset] = useState<AssetId | null>(null);
  const [expandedSources, setExpandedSources] = useState<Partial<Record<AssetId, boolean>>>({});
  const [sourceDetails, setSourceDetails] = useState<Partial<Record<AssetId, InstrumentSourcesResponse>>>({});
  const [sourceLoading, setSourceLoading] = useState<Partial<Record<AssetId, boolean>>>({});
  const [sourceErrors, setSourceErrors] = useState<Partial<Record<AssetId, string>>>({});
  const [{ revision: rightsRevision, pending: rightsPending }, setRights] = useState(() => ({
    revision: currentRightsRevision(),
    pending: rightsArePending(),
  }));
  const sourceGeneration = useRef(0);
  const lastWsEventsRef = useRef(new Map<string, { sequence: number | null; timestamp: number | null }>());
  const dragActivationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const previousOrderRef = useRef(JSON.stringify(assetOrder));
  useEffect(() => {
    const nextOrder = JSON.stringify(assetOrder);
    if (nextOrder === previousOrderRef.current) return;
    previousOrderRef.current = nextOrder;
    try { window.localStorage.setItem(CHART_ORDER_STORAGE_KEY, nextOrder); } catch { /* Persistence may be blocked. */ }
  }, [assetOrder]);

  useEffect(() => () => {
    if (dragActivationTimerRef.current) clearTimeout(dragActivationTimerRef.current);
  }, []);

  const pricesQuery = useQuery({
    queryKey: queryKeys.prices,
    queryFn: ({ signal }) => getPrices(signal),
    placeholderData: keepPreviousData,
    // Never stop polling entirely. The socket only pushes when a canonical
    // value changes, so a stalled pricing pipeline would otherwise leave the
    // last price on screen — with a "live" badge — indefinitely. A slow poll
    // while connected keeps freshness and status honest.
    refetchInterval: socketStatus === 'live' ? 60_000 : 15_000,
    refetchIntervalInBackground: false,
  });

  const historyQueries = useQueries({
    queries: DEFAULT_ASSET_ORDER.map((asset) => {
      const assetTimeframe = timeframeByAsset[asset];
      return {
        queryKey: queryKeys.priceHistory(asset, assetTimeframe, rightsRevision),
        queryFn: ({ signal }: { signal: AbortSignal }) => getPriceHistory(asset, assetTimeframe, signal, rightsRevision),
        enabled: !rightsPending && Boolean(rightsRevision || !pricesQuery.isPending),
        staleTime: assetTimeframe === '1h' || assetTimeframe === '24h' ? 30_000 : 5 * 60_000,
        refetchInterval: assetTimeframe === '1h' || assetTimeframe === '24h' ? 60_000 : 5 * 60_000,
        refetchIntervalInBackground: false,
      };
    }),
  });

  const referenceAssets = currencyMode === 'usd' && !rightsPending && rightsRevision && pricesQuery.data
    ? REFERENCE_ASSETS.filter(id => !hasCurrentUsd(pricesQuery.data?.assets.find(asset => asset.asset === id))) : [];
  const currentReferencesQuery = useQuery({
    queryKey: queryKeys.currentReferenceRates(rightsRevision),
    queryFn: ({ signal }) => getReferenceRates('30d', signal, false),
    enabled: referenceAssets.length > 0,
    staleTime: 15_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });
  const referencePeriods = [...new Set(referenceAssets.map(id => timeframeByAsset[id]))];
  const referenceQueries = useQueries({
    queries: referencePeriods.map(timeframe => ({
      queryKey: queryKeys.referenceRates(timeframe, rightsRevision),
      queryFn: ({ signal }: { signal: AbortSignal }) => getReferenceRates(timeframe, signal),
      staleTime: 5 * 60_000,
      refetchInterval: 5 * 60_000,
      refetchIntervalInBackground: false,
    })),
  });
  const [referenceNow, setReferenceNow] = useState(Date.now);
  useEffect(() => {
    if (!referencePeriods.length) return;
    const tick = () => setReferenceNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [referencePeriods.length]);
  const [btcReference, usdtReference] = REFERENCE_ASSETS.map(id => referenceAssets.includes(id)
    ? referenceQueries[referencePeriods.indexOf(timeframeByAsset[id])]?.data : undefined);
  const references = useMemo(() => new Map(REFERENCE_ASSETS.flatMap((id, index) => {
    const data = index === 0 ? btcReference : usdtReference;
    const item = data?.references.find(row => row.instrument_id === USD_REFERENCE_ASSETS[id]);
    return item && data?.rights_revision === rightsRevision && data.timeframe === timeframeByAsset[id]
      ? [[id as AssetId, item] as const] : [];
  })), [btcReference, usdtReference, timeframeByAsset, rightsRevision]);
  const getReferenceQuote = (asset: AssetId) => {
    const fallbackAsset = referenceAssets.find(id => id === asset);
    const data = currentReferencesQuery.data;
    if (!fallbackAsset || !data || data.rights_revision !== rightsRevision) return null;
    const item = data.references.find(row => row.instrument_id === USD_REFERENCE_ASSETS[fallbackAsset]);
    return item ? currentReference(item, data.checked_at, referenceNow) : null;
  };

  useEffect(() => {
    const mergeMessage = (message: unknown): void => {
      if (!message || typeof message !== 'object') return;
      const root = message as Record<string, unknown>;
      const nestedRevision = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>).rights_revision : undefined;
      if (!acceptRightsRevision(root.rights_revision ?? nestedRevision, 'socket')) return;
      if (root.type === 'heartbeat' || root.event_type === 'heartbeat') return;
      if (Array.isArray(root.prices)) {
        if (root.type === 'snapshot' || root.event_type === 'snapshot') {
          queryClient.setQueryData<PricesResponse>(queryKeys.prices, clearSnapshotPrices);
          lastWsEventsRef.current.clear();
          void queryClient.invalidateQueries({ queryKey: queryKeys.prices });
        }
        root.prices.forEach((price) => mergeMessage(price && typeof price === 'object' ? { rights_revision: root.rights_revision, ...price } : price));
        return;
      }
      const nested = root.data ?? root.payload ?? root;
      if (!nested || typeof nested !== 'object') return;
      const payload = nested as Record<string, unknown>;
      let incoming: unknown[] = [];
      if (Array.isArray(payload.assets)) {
        incoming = payload.assets;
      } else if (typeof payload.asset === 'string') {
        incoming = [payload];
      } else if (
        typeof payload.instrument_id === 'string' &&
        (typeof payload.compatibility_asset === 'string' || typeof payload.compatibility_asset_id === 'string')
      ) {
        const instrumentId = payload.instrument_id;
        const compatibilityAsset = String(payload.compatibility_asset ?? payload.compatibility_asset_id);
        const eventKey = instrumentId;
        const sequenceValue = Number(root.sequence ?? payload.sequence ?? payload.sequence_number);
        const sequence = Number.isFinite(sequenceValue) ? sequenceValue : null;
        const timestampText = payload.canonical_at ?? payload.observed_at;
        const timestamp = typeof timestampText === 'string' && Number.isFinite(Date.parse(timestampText))
          ? Date.parse(timestampText)
          : null;
        const previous = lastWsEventsRef.current.get(eventKey);
        if (
          previous &&
          ((sequence !== null && previous.sequence !== null && sequence <= previous.sequence) ||
            (sequence === null && timestamp !== null && previous.timestamp !== null && timestamp <= previous.timestamp))
        ) {
          return;
        }
        lastWsEventsRef.current.set(eventKey, { sequence, timestamp });

        const candidate = payload.candidate && typeof payload.candidate === 'object'
          ? payload.candidate as Record<string, unknown>
          : null;
        const price = typeof payload.price === 'number' ? payload.price : null;
        const candidatePrice = candidate && typeof candidate.price === 'number'
          ? candidate.price
          : typeof payload.candidate === 'number' ? payload.candidate
          : typeof payload.candidate_price === 'number' ? payload.candidate_price : null;
        const isToman = instrumentId.includes('_TOMAN');
        const sourceValue = payload.source_summary;
        const sourceText = typeof sourceValue === 'string'
          ? sourceValue
          : safeAttributions(payload.attribution).map(item => item.label).join(', ') || 'Stored market source';
        const status = normalizeStatus(payload.persistence_status === 'unpersisted' ? 'unpersisted' : payload.status);
        incoming = [{
          asset: compatibilityAsset,
          ...canonicalLegDetails(payload, isToman),
          ...(isToman ? { price_toman: price, toman_status: status, source_toman: sourceText } : { price_usd: price, usd_status: status, source_usd: sourceText }),
          observed_at: typeof payload.observed_at === 'string' ? payload.observed_at : null,
          canonical_at: typeof payload.canonical_at === 'string' ? payload.canonical_at : null,
          age_seconds: typeof payload.age_seconds === 'number' ? payload.age_seconds : null,
          source_summary: sourceValue ?? null,
          ...(isToman ? { candidate_price_toman: candidatePrice } : { candidate_price_usd: candidatePrice }),
          candidate_provider: candidate && typeof candidate.provider_name === 'string'
            ? candidate.provider_name
            : candidate && typeof candidate.provider_id === 'string' ? candidate.provider_id : null,
          candidate_observed_at: candidate && typeof candidate.observed_at === 'string'
            ? candidate.observed_at
            : typeof payload.candidate_observed_at === 'string' ? payload.candidate_observed_at : null,
          difference_percent: candidate && typeof candidate.difference_percent === 'number'
            ? candidate.difference_percent
            : typeof payload.difference_percent === 'number' ? payload.difference_percent : null,
          verification_status: typeof payload.verification_status === 'string' ? payload.verification_status : null,
        }];
      }
      const validAssets = incoming.filter(
        (asset): asset is Record<string, unknown> => Boolean(asset && typeof asset === 'object' && typeof (asset as Record<string, unknown>).asset === 'string'),
      );
      if (validAssets.length === 0) return;

      queryClient.setQueryData<PricesResponse>(queryKeys.prices, (current) => {
        const currentAssets = current?.assets ?? EMPTY_ASSETS;
        const byId = new Map(currentAssets.map((asset) => [asset.asset, asset]));
        for (const next of validAssets) {
          const assetId = next.asset as string;
          const fallback = DEFAULT_ASSET_ORDER.includes(assetId as AssetId)
            ? buildPlaceholderAsset(assetId as AssetId)
            : undefined;
          const base = byId.get(assetId) ?? fallback;
          if (base) byId.set(assetId, { ...base, ...next } as PriceAsset);
        }
        // Only advance refreshed_at when the event actually carried one.
        // Stamping the receive time made a cached or stale quote read as
        // "just refreshed" every time any unrelated event arrived.
        const refreshedAt = typeof payload.refreshed_at === 'string'
          ? payload.refreshed_at
          : typeof payload.canonical_at === 'string'
            ? payload.canonical_at
            : current?.refreshed_at ?? new Date().toISOString();
        return {
          refreshed_at: refreshedAt,
          rights_revision: currentRightsRevision(),
          source: payload.source && typeof payload.source === 'object'
            ? payload.source as PricesResponse['source']
            : current?.source ?? {},
          assets: [...byId.values()],
        };
      });
    };

    return subscribePricesConnection({
      message: mergeMessage,
      status: value => {
        setSocketStatus(value);
        if (value === 'live') lastWsEventsRef.current.clear();
        if (value === 'fallback') void queryClient.invalidateQueries({ queryKey: queryKeys.prices });
      },
    });
  }, [queryClient]);

  const pricesData = pricesQuery.data?.assets ?? EMPTY_ASSETS;
  const pricesUnavailable = pricesQuery.isError && !pricesQuery.data;

  const historyByAsset = useMemo(() => {
    const next: Record<AssetId, AssetPoint[]> = { gold: [], silver: [], usdt: [], btc: [] };
    DEFAULT_ASSET_ORDER.forEach((asset, index) => {
      next[asset] = historyQueries[index]?.data?.points ?? [];
    });
    return next;
  }, [historyQueries]);

  const orderedAssets = useMemo(() => {
    return assetOrder.map((id) => {
      const live = pricesData.find((a) => a.asset === id);
      const card = buildLiveCard(live, id, priceCurrency(live, currencyMode));
      return { ...card, history: historyByAsset[id] };
    });
  }, [assetOrder, historyByAsset, pricesData, currencyMode]);

  const chartByAsset = useMemo(() => Object.fromEntries(orderedAssets.map(asset => {
    const ref = references.get(asset.id);
    const referenceData = ref ? toChartData(ref.history.map(point => ({
      timestamp: point.timestamp, value_usd: point.price, value_toman: null, time_info_usd: point,
    })), 'usd') : [];
    if (referenceData.length) return [asset.id, { data: referenceData, currency: 'usd', reference: true }];
    const preferred = toChartData(asset.history, asset.currency);
    if (preferred.length) return [asset.id, { data: preferred, currency: asset.currency, reference: false }];
    const alternate = otherCurrency(asset.currency);
    const data = toChartData(asset.history, alternate);
    return [asset.id, { data, currency: data.length ? alternate : asset.currency, reference: false }];
  })) as Record<AssetId, { data: LineData<UTCTimestamp>[]; currency: CurrencyMode; reference: boolean }>, [orderedAssets, references]);
  const displayedCurrencies = DEFAULT_ASSET_ORDER.map(id => orderedAssets.find(asset => asset.id === id)?.currency).join(',');

  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ revision: string; origin: string }>).detail;
      sourceGeneration.current += 1;
      lastWsEventsRef.current.clear();
      setRights({ revision: detail.revision, pending: rightsArePending() });
      setExpandedSources({}); setSourceDetails({}); setSourceErrors({}); setSourceLoading({});
      setFullscreenAsset(null);
      const obsolete = (query: { queryKey: readonly unknown[] }) => query.queryKey.includes('history')
        || query.queryKey[1] === 'references' || query.queryKey[0] === 'insights';
      void queryClient.cancelQueries({ predicate: obsolete }, { revert: false });
      queryClient.removeQueries({ predicate: obsolete });
      queryClient.setQueryData<PricesResponse>(queryKeys.prices, current => {
        const cleared = clearSnapshotPrices(current);
        return cleared ? { ...cleared, rights_revision: detail.revision } : cleared;
      });
      if (detail.origin === 'socket') {
        void queryClient.cancelQueries({ queryKey: queryKeys.prices, exact: true }, { revert: false });
        void queryClient.invalidateQueries({ queryKey: queryKeys.prices, exact: true });
      }
    };
    window.addEventListener(PRICING_RIGHTS_EVENT, changed);
    return () => window.removeEventListener(PRICING_RIGHTS_EVENT, changed);
  }, [queryClient]);

  useEffect(() => {
    setExpandedSources({});
    setSourceDetails({});
    setSourceErrors({});
    setSourceLoading({});
    sourceGeneration.current += 1;
  }, [displayedCurrencies]);

  const loadSourcePanel = async (assetId: AssetId) => {
    const generation = sourceGeneration.current;
    setSourceLoading((current) => ({ ...current, [assetId]: true }));
    setSourceErrors((current) => ({ ...current, [assetId]: '' }));
    try {
      const mode = orderedAssets.find(asset => asset.id === assetId)?.currency ?? currencyMode;
      const details = await api.instruments.sources(INSTRUMENT_IDS[assetId][mode]);
      if (generation !== sourceGeneration.current) return;
      setSourceDetails((current) => ({ ...current, [assetId]: details }));
    } catch (error) {
      if (generation !== sourceGeneration.current) return;
      setSourceErrors((current) => ({
        ...current,
        [assetId]: error instanceof Error ? error.message : 'Source data is unavailable',
      }));
    } finally {
      if (generation === sourceGeneration.current) setSourceLoading((current) => ({ ...current, [assetId]: false }));
    }
  };

  const toggleSourcePanel = (assetId: AssetId) => {
    const willOpen = !expandedSources[assetId];
    setExpandedSources(current => ({ ...current, [assetId]: willOpen }));
    if (willOpen && !sourceLoading[assetId]) void loadSourcePanel(assetId);
  };
  useEffect(() => {
    const timer = setInterval(() => { DEFAULT_ASSET_ORDER.forEach(id => { if (expandedSources[id] && !sourceLoading[id]) void loadSourcePanel(id); }); }, 30000);
    return () => clearInterval(timer);
  }, [expandedSources, displayedCurrencies, sourceLoading]);

  const reorderAssets = (draggedId: AssetId, targetId: AssetId) => {
    setAssetOrder((prev) => {
      const newOrder = [...prev];
      const fromIndex = newOrder.indexOf(draggedId);
      const toIndex = newOrder.indexOf(targetId);
      newOrder.splice(fromIndex, 1);
      newOrder.splice(toIndex, 0, draggedId);
      return newOrder;
    });
  };

  const clearDragActivation = () => {
    if (!dragActivationTimerRef.current) return;
    clearTimeout(dragActivationTimerRef.current);
    dragActivationTimerRef.current = null;
  };

  const armCardDrag = (assetId: AssetId, target: EventTarget | null) => {
    const element = target instanceof Element ? target : null;
    if (element?.closest('button, a, input, textarea, select, [data-chart-interactive="true"]')) return;
    clearDragActivation();
    setDragReadyAssetId(null);
    dragActivationTimerRef.current = setTimeout(() => {
      setDragReadyAssetId(assetId);
      dragActivationTimerRef.current = null;
    }, 450);
  };


  const t = {
    usd: { fa: 'دلار', en: 'USD' },
    toman: { fa: 'تومان', en: 'Toman' },
    createAlert: { fa: 'ایجاد هشدار', en: 'Create Alert' },
    alertFor: { fa: 'هشدار برای', en: 'Alert for' },
    targetPrice: { fa: 'قیمت هدف', en: 'Target Price' },
    notifyVia: { fa: 'اطلاع‌رسانی از طریق', en: 'Notify via' },
    appAlert: { fa: 'اعلان برنامه', en: 'App Notification' },
    emailAlert: { fa: 'ایمیل', en: 'Email' },
    cancel: { fa: 'انصراف', en: 'Cancel' },
    save: { fa: 'ذخیره', en: 'Save Alert' },
    alertSuccess: { fa: 'هشدار با موفقیت ثبت شد', en: 'Alert created successfully' },
    retry: { fa: 'تلاش دوباره', en: 'Retry' },
  };

  const currencyLabel = (mode: CurrencyMode) => mode === 'usd' ? t.usd[language] : t.toman[language];

  const statusLabels: Record<OperationalPriceStatus, { fa: string; en: string }> = {
    preview: { fa: 'نمونهٔ محلی', en: 'Local sample' },
    live: { fa: 'زنده', en: 'Live' },
    fresh_cache: { fa: 'ذخیره تازه', en: 'Fresh cache' },
    cached: { fa: 'ذخیره تازه', en: 'Fresh cache' },
    verifying: { fa: 'در حال بررسی', en: 'Verifying' },
    suspicious: { fa: 'مشکوک', en: 'Suspicious' },
    suspicious_unconfirmed: { fa: 'تأیید نشده', en: 'Unconfirmed' },
    derived_fallback: { fa: 'قیمت محاسبه‌شده', en: 'Derived fallback' },
    stale: { fa: 'قدیمی', en: 'Stale' },
    expired: { fa: 'منقضی', en: 'Expired' },
    unpersisted: { fa: 'ذخیره‌نشده', en: 'Unpersisted' },
    unavailable: { fa: 'خارج از دسترس', en: 'Unavailable' },
  };

  const statusLabel = (status: OperationalPriceStatus) => statusLabels[status]?.[language] ?? status;

  const healthyStatuses = new Set<OperationalPriceStatus>(['live', 'fresh_cache', 'cached']);
  const hasDegradedSources = !pricesQuery.isPending && orderedAssets.some(
    (asset) => !healthyStatuses.has(asset.usdStatus) || !healthyStatuses.has(asset.tomanStatus)
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('pricing-health', {
        detail: { degraded: hasDegradedSources },
      }));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [hasDegradedSources]);

  return (
    <div className="flex flex-col gap-4">
      <PageTitle icon={LayoutDashboard}>{language === 'fa' ? 'داشبورد قیمت‌ها' : 'Price dashboard'}</PageTitle>
      <p className="sr-only" role="status" aria-live="polite">{orderAnnouncement}</p>

      {pricesUnavailable && (
        <div className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs font-medium ${isDark ? 'border-red-500/20 bg-red-500/5 text-red-400' : 'border-red-300 bg-red-50 text-red-700'}`}>
          <span>{language === 'fa' ? 'نرخ جاری فعلاً در دسترس نیست.' : 'Current prices are temporarily unavailable.'}</span>
          <button type="button" onClick={() => pricesQuery.refetch()} className="shrink-0 rounded-lg border border-current px-2 py-1 font-bold">
            {t.retry[language]}
          </button>
        </div>
      )}
      {pricesQuery.isError && !pricesUnavailable && socketStatus !== 'live' && (
        <p role="status" className="text-sm text-muted-foreground">
          {language === 'fa' ? 'بازخوانی نرخ‌ها انجام نشد. زمان آخرین داده در هر کارت آمده است.' : 'Prices could not refresh. Each card shows the last observation time.'}
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {orderedAssets.map((asset, idx) => {
        const assetTimeframe = timeframeByAsset[asset.id];
        const fallbackValue = asset.currency === 'usd'
          ? asset.priceUsd : asset.priceToman;
        const activeStatus = asset.currency === 'usd' ? asset.usdStatus : asset.tomanStatus;
        const publicationDetails = publicationTimeDetails(asset.sourceSummary, asset.sourceObservedAt, language);
        const candidatePrice = asset.currency === 'usd' ? asset.candidatePriceUsd : asset.candidatePriceToman;
        const isAnomaly = activeStatus === 'verifying' || activeStatus === 'suspicious' || activeStatus === 'suspicious_unconfirmed';
        const details = sourceDetails[asset.id];
        const sourceRows = [...(details?.instrument_id === INSTRUMENT_IDS[asset.id][asset.currency] ? details.sources : [])].sort((left, right) => {
          const roleRank: Record<string, number> = { primary: 0, verifier: 1, fallback: 2, derived: 3 };
          const leftStale = left.status === 'stale' || left.status === 'expired' || left.status === 'rejected' ? 10 : 0;
          const rightStale = right.status === 'stale' || right.status === 'expired' || right.status === 'rejected' ? 10 : 0;
          return leftStale + (roleRank[left.role ?? ''] ?? 4) - rightStale - (roleRank[right.role ?? ''] ?? 4);
        });

        const historyQuery = historyQueries[DEFAULT_ASSET_ORDER.indexOf(asset.id)];
        const historyError = historyQuery?.error instanceof Error ? historyQuery.error : null;
        const { data: chartData, currency: chartCurrency, reference: referenceChart } = chartByAsset[asset.id];
        const reference = references.get(asset.id);
        const referenceQuote = getReferenceQuote(asset.id);
        const activeCurrencyLabel = currencyLabel(asset.currency);
        const chartColor = isDark ? CHART_COLORS[asset.id].dark : CHART_COLORS[asset.id].light;
        const showChartUnavailable = !historyQuery?.isPending && chartData.length === 0;
        const retryHistory = () => void historyQuery?.refetch();

        return (
          <motion.div
            key={asset.id}
            data-market-card={asset.id}
            tabIndex={0}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            onKeyDown={event => {
              if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
              const target = assetOrder[idx + (event.key === 'ArrowUp' ? -1 : 1)];
              if (!target) return;
              event.preventDefault(); reorderAssets(asset.id, target);
              setOrderAnnouncement(language === 'fa' ? 'ترتیب کارت‌ها عوض شد' : 'Card order changed');
            }}
            className="rounded-3xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#D4AF37]"
            layoutId={asset.id}
            draggable={dragReadyAssetId === asset.id}
            title={language === 'fa' ? 'برای جابه‌جایی کارت را نگه دارید و بکشید' : 'Hold, then drag to reorder'}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0, scale: dragOverAssetId === asset.id ? 1.02 : 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{
              delay: idx * 0.05,
              duration: 0.35,
              ease: [0.22, 1, 0.36, 1],
              layout: { type: 'spring', damping: 28, stiffness: 330 }
            }}
            onPointerDown={(event) => armCardDrag(asset.id, event.target)}
            onPointerUp={() => {
              clearDragActivation();
              setDragReadyAssetId(null);
            }}
            onPointerCancel={() => {
              clearDragActivation();
              setDragReadyAssetId(null);
            }}
            onPointerLeave={() => {
              if (!draggedAssetId && dragReadyAssetId !== asset.id) {
                clearDragActivation();
                setDragReadyAssetId(null);
              }
            }}
            onDragStartCapture={(event) => {
              if (dragReadyAssetId !== asset.id) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.effectAllowed = 'move';
              setDraggedAssetId(asset.id);
            }}
            onDragOver={(event) => event.preventDefault()}
            onDragEnter={() => {
              if (draggedAssetId && draggedAssetId !== asset.id) {
                setDragOverAssetId(asset.id);
              }
            }}
            onDrop={() => {
              if (draggedAssetId) {
                reorderAssets(draggedAssetId, asset.id);
                setDraggedAssetId(null);
                setDragOverAssetId(null);
                setDragReadyAssetId(null);
              }
            }}
            onDragEndCapture={() => {
              setDraggedAssetId(null);
              setDragOverAssetId(null);
              setDragReadyAssetId(null);
            }}
          >
            <Card
              className={`relative overflow-hidden rounded-3xl transition-[border-color,box-shadow,transform] duration-200 ${
                isDark
                  ? 'border-white/5 bg-[#0E0E0E]/92 shadow-xl'
                  : 'border-black/5 bg-white/92 shadow-xl'
              } ${
                dragOverAssetId === asset.id
                  ? 'ring-2 ring-[#D4AF37]/50 shadow-[0_0_30px_rgba(212,175,55,0.3)] scale-[1.02]'
                  : dragReadyAssetId === asset.id
                    ? 'ring-1 ring-[#D4AF37]/40 cursor-grabbing'
                    : 'cursor-grab'
              } hover:shadow-[0_8px_32px_rgba(212,175,55,0.15)]`}
            >
              <CardHeader className="flex flex-row items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <div className="min-w-0">
                    <CardTitle className={`grid grid-cols-[2.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-lg font-semibold ${isDark ? 'text-[#E8D9AE]' : 'text-[#6A4D16]'}`}>
                      <div className="row-span-2 flex h-10 w-10 items-center justify-center">
                        <AssetIcon id={asset.id} className="h-10 w-10" />
                      </div>
                      <span>{asset.label[language]}</span>
                      <span className="break-all text-xs font-normal" dir="ltr">{asset.unit}</span>
                    </CardTitle>

                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className={`rounded-full px-2 py-0.5 font-semibold ${
                          isDark ? STATUS_COLORS[asset.usdStatus].dark : STATUS_COLORS[asset.usdStatus].light
                        }`}
                        title={`USD: ${asset.sourceUsd}`}
                      >
                        {referenceQuote ? (language === 'fa' ? 'بازار مستقیم دلار' : 'Direct USD market') : 'USD'} {statusLabel(asset.usdStatus)}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 font-semibold ${
                          isDark ? STATUS_COLORS[asset.tomanStatus].dark : STATUS_COLORS[asset.tomanStatus].light
                        }`}
                        title={`Toman: ${asset.sourceToman}`}
                      >
                        Toman {statusLabel(asset.tomanStatus)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <Button
                    onClick={() => {
                      setSelectedAssetForAlert(asset.id);
                      setAlertCurrency(asset.currency);
                      setAlertTargetPrice('');
                      setAlertPriceSourceMode('ordinary');
                      setIsAlertModalOpen(true);
                    }}
                    variant="outline"
                    size="icon"
                    className={`h-11 w-11 rounded-xl transition-colors ${
                      isDark 
                        ? 'border-white/10 text-[#D4AF37] hover:bg-white/5 hover:text-[#F3E2AB]' 
                        : 'border-black/10 text-[#8A6A23] hover:bg-black/5 hover:text-[#5E4714]'
                    }`}
                    aria-label={language === 'fa' ? `ساخت هشدار برای ${asset.label.fa}` : `Create an alert for ${asset.label.en}`}
                  >
                    <BellPlus size={18} />
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {referenceQuote ? <ReferenceQuote quote={referenceQuote} language={language} /> : <>
                <div className="mb-6 flex items-baseline gap-2">
                  <div className={`text-4xl font-bold tracking-tight ${isDark ? 'text-white' : 'text-[#3B2E13]'}`} dir="ltr">
                    {formatPrice(fallbackValue, asset.currency, language)}
                  </div>
                  <span className={`text-sm font-medium ${isDark ? 'text-[#CDBB8C]' : 'text-[#8A6B26]'}`}>
                    {activeCurrencyLabel}
                  </span>
                  {asset.currency !== currencyMode && (
                    <span className="text-xs text-muted-foreground">{language === 'fa' ? 'واحد در دسترس' : 'Available currency'}</span>
                  )}
                </div>

                {typeof fallbackValue === 'number' && Number.isFinite(fallbackValue) && <SourceCredits items={asset.currency === 'usd' ? asset.usdAttributions : asset.tomanAttributions} language={language} />}

                <div data-price-details={asset.id} className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                  isDark ? 'border-white/5 bg-black/20 text-[#A89668]' : 'border-black/5 bg-white/50 text-[#7A5E24]'
                }`}>
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-1 font-semibold ${
                      isDark ? STATUS_COLORS[activeStatus].dark : STATUS_COLORS[activeStatus].light
                    }`}>
                      <Database size={12} /> {statusLabel(activeStatus)}
                    </span>
                    {publicationDetails ? (
                      <>
                        <span data-publication-clock="true" dir="ltr">{publicationDetails.timestamp}</span>
                        <span>{publicationDetails.label}</span>
                      </>
                    ) : asset.observedAt && (
                      <span dir="ltr">
                        {new Date(asset.observedAt).toLocaleString(language === 'fa' ? 'fa-IR' : 'en-US')}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void toggleSourcePanel(asset.id)}
                    className={`inline-flex min-h-11 items-center gap-1 rounded-lg border px-2.5 py-1.5 font-bold transition ${
                      isAnomaly
                        ? 'border-orange-400/50 bg-orange-500/10 text-orange-400'
                        : isDark ? 'border-white/10 text-[#D4AF37] hover:bg-white/5' : 'border-black/10 text-[#8A6A23] hover:bg-black/5'
                    }`}
                    aria-expanded={Boolean(expandedSources[asset.id])}
                    aria-controls={`sources-${asset.id}`}
                  >
                    {language === 'fa' ? 'مقایسه منابع' : 'Compare sources'}
                    <ChevronDown size={13} className={`transition-transform ${expandedSources[asset.id] ? 'rotate-180' : ''}`} />
                  </button>
                </div>

                {isAnomaly && candidatePrice !== null && (
                  <div className={`mb-4 rounded-xl border px-3 py-3 text-xs ${
                    isDark ? 'border-orange-500/30 bg-orange-500/5 text-orange-200' : 'border-orange-300 bg-orange-50 text-orange-800'
                  }`}>
                    <div className="mb-1 flex items-center gap-2 font-bold">
                      <AlertTriangle size={14} />
                      {language === 'fa' ? 'قیمت مشکوک؛ قیمت پذیرفته‌شده هنوز نمایش داده می‌شود.' : 'Suspicious candidate; the last accepted price remains primary.'}
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1" dir="ltr">
                      <span>{formatPrice(candidatePrice, asset.currency, language)} {activeCurrencyLabel}</span>
                      {asset.candidateProvider && <span>{asset.candidateProvider}</span>}
                      {asset.candidateObservedAt && <span>{new Date(asset.candidateObservedAt).toLocaleString(language === 'fa' ? 'fa-IR' : 'en-US')}</span>}
                      {asset.differencePercent !== null && <span>{asset.differencePercent.toFixed(2)}%</span>}
                      {asset.verificationStatus && <span>{asset.verificationStatus}</span>}
                    </div>
                  </div>
                )}

                <AnimatePresence initial={false}>
                  {expandedSources[asset.id] && (
                    <motion.div
                      id={`sources-${asset.id}`}
                      initial={reduceMotion ? false : { opacity: 0, height: 0 }}
                      transition={reduceMotion ? { duration: 0 } : { duration: 0.18 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      className={`mb-4 overflow-hidden rounded-xl border ${isDark ? 'border-white/5 bg-black/20' : 'border-black/5 bg-white/60'}`}
                    >
                      {sourceLoading[asset.id] ? (
                        <div className={`p-4 text-center text-xs ${isDark ? 'text-[#A89668]' : 'text-[#7A5E24]'}`}>
                          {language === 'fa' ? 'در حال دریافت داده ذخیره‌شده...' : 'Loading stored source data...'}
                        </div>
                      ) : sourceErrors[asset.id] ? (
                        <div className="p-4 text-center text-xs text-red-400">{sourceErrors[asset.id]}</div>
                      ) : sourceRows.length === 0 ? (
                        <div className={`p-4 text-center text-xs ${isDark ? 'text-[#A89668]' : 'text-[#7A5E24]'}`}>
                          {language === 'fa' ? 'داده منبعی ذخیره نشده است.' : 'No stored source quotes.'}
                        </div>
                      ) : (
                        <div className="divide-y divide-white/5">
                          {sourceRows.map((source, sourceIndex) => {
                            const rowStatus = normalizeStatus(source.status);
                            const isOld = source.status === 'stale' || source.status === 'expired' || source.status === 'rejected';
                            return (
                              <div key={String(source.id ?? `${source.provider_id ?? 'source'}-${sourceIndex}`)} className={`grid grid-cols-[1fr_auto] gap-3 px-3 py-2.5 text-xs ${isOld ? 'opacity-55 grayscale' : ''}`}>
                                <div className="min-w-0">
                                  <div className={`truncate font-bold ${isDark ? 'text-[#E2D3AA]' : 'text-[#3B2E13]'}`}>
                                    {source.provider_name ?? source.provider_id ?? (language === 'fa' ? 'منبع' : 'Source')}
                                  </div>
                                  <div className={`mt-0.5 flex flex-wrap gap-2 ${isDark ? 'text-[#887850]' : 'text-[#8A6A25]'}`}>
                                    <span>{source.role ?? 'source'}</span>
                                    <span>{statusLabel(rowStatus)}</span>
                                    <span>{formatAge(source.age_seconds ?? null, language)}</span>
                                    {source.observed_at && <span dir="ltr">{new Date(source.observed_at).toLocaleString(language === 'fa' ? 'fa-IR' : 'en-US')}</span>}
                                    {source.rejection_reason && <span>{source.rejection_reason}</span>}
                                  </div>
                                </div>
                                <div className="text-end font-bold" dir="ltr">
                                  <div className={isDark ? 'text-white' : 'text-[#3B2E13]'}>{formatPrice(source.price, asset.currency, language)}</div>
                                  {source.difference_percent !== null && source.difference_percent !== undefined && (
                                    <div className="text-xs text-[#D4AF37]">{source.difference_percent.toFixed(2)}%</div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
                </>}

                <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
                  <div className={`flex rounded-xl p-1 ${isDark ? 'bg-black/40' : 'bg-[#F6EBD0]'}`} dir="ltr">
                    {TIMEFRAMES.map((value) => (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setTimeframeByAsset((current) => ({
                          ...current,
                          [asset.id]: value,
                        }))}
                        className={`min-h-11 min-w-11 rounded-lg px-2 py-1.5 text-xs font-bold transition sm:min-w-12 ${
                          assetTimeframe === value
                            ? 'bg-[#D4AF37] text-black shadow-sm'
                            : isDark ? 'text-[#A89668] hover:text-white' : 'text-[#7A5E24] hover:text-[#3B2E13]'
                        }`}
                        aria-pressed={assetTimeframe === value}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </div>

                {referenceChart ? <p data-usd-reference-chart className="mb-2 text-xs font-semibold text-muted-foreground">
                  {language === 'fa' ? 'نمودار دلاری مرجع ایران · دادهٔ روزانه' : 'Iranian USD reference chart · daily observations'}
                </p> : chartData.length > 0 && chartCurrency !== (referenceQuote ? 'usd' : asset.currency) && (
                  <p className="mb-2 text-xs text-muted-foreground">
                    {language === 'fa' ? 'واحد نمودار' : 'Chart currency'} · {currencyLabel(chartCurrency)}
                  </p>
                )}
                <SourceCredits items={safeAttributions(referenceChart ? reference?.history.map(point => point.attribution)
                  : chartCurrency === 'usd' ? historyQuery?.data?.usd_attributions : historyQuery?.data?.toman_attributions)} language={language} kind="history" />
                {showChartUnavailable ? (
                  <ChartUnavailableState
                    isDark={isDark}
                    language={language}
                    isRetrying={Boolean(historyQuery?.isFetching)}
                    error={historyError}
                    onRetry={retryHistory}
                  />
                ) : (
                  <>
                    <div
                      className="relative"
                    >
                      {chartData.length > 0 && <button
                        type="button"
                        onClick={() => setFullscreenAsset(asset.id)}
                        className={`absolute right-2 top-2 z-10 flex h-11 w-11 items-center justify-center rounded-xl transition-colors active:scale-95 ${isDark ? 'bg-[#1A1A1A]/90 text-[#D4AF37] hover:bg-[#222222]' : 'bg-white/90 text-[#8A6B20] hover:bg-white'} backdrop-blur-sm`}
                        title={language === 'fa' ? 'تمام صفحه' : 'Full Screen'}
                        aria-label={language === 'fa' ? `نمایش نمودار ${asset.label.fa} در تمام صفحه` : `Show ${asset.label.en} chart in full screen`}
                      >
                        <Maximize2 size={16} />
                      </button>}
                      {historyQuery?.isPending && !chartData.length ? (
                        <div className={`h-[320px] min-h-[320px] w-full animate-pulse rounded-[1.5rem] sm:h-[400px] sm:min-h-[400px] ${isDark ? 'bg-white/5' : 'bg-black/5'}`} />
                      ) : (
                        <FinancialChart
                          key={`${asset.id}:${chartCurrency}:${assetTimeframe}:${referenceChart}`}
                          data={chartData}
                          color={chartColor}
                          isDark={isDark}
                          currencyMode={chartCurrency}
                          reference={referenceChart}
                          language={language}
                          className={`h-[320px] min-h-[320px] rounded-[1.5rem] border p-2 backdrop-blur-md transition-colors sm:h-[400px] sm:min-h-[400px] ${
                        isDark 
                          ? 'border-white/5 bg-[#111111]/40' 
                          : 'border-black/5 bg-white/40'
                          }`}
                        />
                      )}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </motion.div>
        );
      })}</div>

      <Modal isOpen={isAlertModalOpen} onClose={() => setIsAlertModalOpen(false)} title={t.createAlert[language]} size="large" closeLabel={language === 'fa' ? 'بستن پنجره هشدار' : 'Close alert dialog'}>
        <div className="space-y-6 pt-4 max-h-[70vh] overflow-y-auto px-1">
          <div className="space-y-2">
            <label className={`text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
              {t.alertFor[language]}
            </label>
            <div className={`flex items-center gap-3 rounded-[1.5rem] border p-3 ${isDark ? 'border-[#D4AF37]/20 bg-[#111111]' : 'border-[#D4AF37]/35 bg-[#FFF0CC]'}`}>
              <AssetIcon id={selectedAssetForAlert} className="size-10 shrink-0" />
              <span className={`font-bold ${isDark ? 'text-white' : 'text-[#3B2E13]'}`}>
                {ASSET_LABELS[selectedAssetForAlert][language]}
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <label className={`text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
              {t.targetPrice[language]} ({currencyLabel(alertCurrency)})
            </label>
            <Input
              type="number"
              dir="ltr"
              placeholder="0.00"
              step="0.01"
              value={alertTargetPrice}
              onChange={(e) => setAlertTargetPrice(e.target.value)}
              className={`h-14 rounded-2xl text-lg font-bold tracking-wider ${
                isDark ? 'border-[#D4AF37]/20 bg-[#141414] text-[#F7F2E3]' : 'border-[#D4AF37]/30 bg-white text-[#3B2E13]'
              }`}
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="dashboard-alert-price-source" className={`text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
              {language === 'fa' ? 'مبنای قیمت' : 'Price used'}
            </label>
            <select
              id="dashboard-alert-price-source"
              value={alertPriceSourceMode}
              onChange={(e) => setAlertPriceSourceMode(e.target.value as PriceSourceMode)}
              aria-describedby="dashboard-alert-price-source-help"
              className={`w-full rounded-xl border px-3 py-2.5 text-sm font-medium ${isDark ? 'border-white/10 bg-[#111111] text-[#E2D3AA]' : 'border-black/10 bg-white text-[#3B2E13]'}`}
            >
              <option value="ordinary">{language === 'fa' ? 'قیمت بازار' : 'Market price'}</option>
              <option value="reference">{language === 'fa' ? 'نرخ مرجع منتشرشده' : 'Published reference'}</option>
            </select>
            <p id="dashboard-alert-price-source-help" className={`text-xs ${isDark ? 'text-[#A89668]' : 'text-[#7A5E24]'}`}>
              {alertPriceSourceMode === 'reference'
                ? language === 'fa' ? 'هشدار با نرخ مرجعِ تازه سنجیده می‌شود؛ این نرخ ممکن است با قیمت معامله فرق داشته باشد.' : 'Uses fresh published reference rates, which may differ from trading prices.'
                : language === 'fa' ? 'هشدار با قیمت تازهٔ بازار سنجیده می‌شود؛ نرخ مرجع برای این گزینه به کار نمی‌رود.' : 'Uses fresh market prices. Published reference rates do not trigger this option.'}
            </p>
          </div>

          <div className="space-y-4 pt-2">
            <label className={`text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
              {t.notifyVia[language]}
            </label>
            <div className="space-y-4">
              <div className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${isDark ? 'border-[#D4AF37]/20 bg-[#0F0F0F] hover:bg-[#141414]' : 'border-[#D4AF37]/30 bg-[#FFFBF0] hover:bg-white'}`}>
                <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${isDark ? 'bg-blue-500/10 text-blue-400' : 'bg-blue-100 text-blue-700'}`}>
                  <Smartphone size={18} />
                </div>
                <div className="flex-1">
                  <div className={`font-semibold text-sm mb-1 ${isDark ? 'text-white' : 'text-[#3B2E13]'}`}>{t.appAlert[language]}</div>
                  <p className={`text-xs ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
                    {language === 'fa' ? 'اعلان فوری در اپلیکیشن' : 'Instant in-app notification'}
                  </p>
                </div>
                <Switch checked={alertNotifyApp} onCheckedChange={setAlertNotifyApp} aria-label={language === 'fa' ? 'اعلان فوری در برنامه' : 'Instant in-app notification'} />
              </div>

              <div className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${isDark ? 'border-[#D4AF37]/20 bg-[#0F0F0F] hover:bg-[#141414]' : 'border-[#D4AF37]/30 bg-[#FFFBF0] hover:bg-white'}`}>
                <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${isDark ? 'bg-emerald-500/10 text-emerald-400' : 'bg-emerald-100 text-emerald-700'}`}>
                  <Mail size={18} />
                </div>
                <div className="flex-1 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className={`font-semibold text-sm mb-1 ${isDark ? 'text-white' : 'text-[#3B2E13]'}`}>{t.emailAlert[language]}</div>
                      <p className={`text-xs ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
                        {language === 'fa' ? 'ارسال به ایمیل ثبت‌شده' : 'Send to registered email'}
                      </p>
                    </div>
                    <Switch checked={alertNotifyEmail} onCheckedChange={setAlertNotifyEmail} aria-label={language === 'fa' ? 'اعلان ایمیلی' : 'Email notification'} />
                  </div>
                </div>
              </div>

              <div className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${isDark ? 'border-[#D4AF37]/20 bg-[#0F0F0F] hover:bg-[#141414]' : 'border-[#D4AF37]/30 bg-[#FFFBF0] hover:bg-white'}`}>
                <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${isDark ? 'bg-purple-500/10 text-purple-400' : 'bg-purple-100 text-purple-700'}`}>
                  <Webhook size={18} />
                </div>
                <div className="flex-1 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className={`font-semibold text-sm mb-1 ${isDark ? 'text-white' : 'text-[#3B2E13]'}`}>
                        {language === 'fa' ? 'وب‌هوک' : 'Webhook'}
                      </div>
                      <p className={`text-xs ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
                        {language === 'fa' ? 'ارسال به آدرس API سفارشی' : 'Send to custom API endpoint'}
                      </p>
                    </div>
                    <Switch checked={alertNotifyWebhook} onCheckedChange={setAlertNotifyWebhook} aria-label={language === 'fa' ? 'اعلان وب‌هوک' : 'Webhook notification'} />
                  </div>
                  {alertNotifyWebhook && (
                    <Input
                      type="url"
                      placeholder="https://api.example.com/webhook"
                      value={alertWebhookUrl}
                      onChange={(e) => setAlertWebhookUrl(e.target.value)}
                      className={`h-10 text-xs ${isDark ? 'bg-[#0A0A0A] border-[#D4AF37]/10' : 'bg-white border-[#D4AF37]/20'}`}
                      dir="ltr"
                    />
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-3 pt-2">
            <label className={`text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
              {language === 'fa' ? 'صف ناموفق‌ها (DLQ)' : 'Dead Letter Queue'}
            </label>
            <div className={`rounded-xl border p-4 ${isDark ? 'border-amber-500/20 bg-amber-500/5' : 'border-amber-300 bg-amber-50'}`}>
              <div className="flex items-start gap-3">
                <AlertTriangle size={18} className={isDark ? 'text-amber-400 mt-0.5' : 'text-amber-600 mt-0.5'} />
                <div className="flex-1">
                  <div className={`text-xs font-medium mb-1 ${isDark ? 'text-amber-300' : 'text-amber-800'}`}>
                    {language === 'fa' ? 'هشدارهای ارسال‌نشده' : 'Failed Delivery Alerts'}
                  </div>
                  <p className={`text-xs ${isDark ? 'text-amber-400/70' : 'text-amber-700/70'}`}>
                    {language === 'fa'
                      ? 'هشدارهایی که به دلیل خطا ارسال نشدند، در صف نگهداری می‌شوند و مجدداً تلاش می‌شود.'
                      : 'Alerts that fail to deliver will be queued and retried automatically.'}
                  </p>
                </div>
                <Switch checked={alertEnableDlq} onCheckedChange={setAlertEnableDlq} aria-label={language === 'fa' ? 'صف تلاش دوباره' : 'Retry queue'} />
              </div>
            </div>
          </div>

          <div className="flex gap-3 pt-4">
            <Button
              variant="outline"
              className="h-12 flex-1 rounded-2xl border-[#D4AF37]/20"
              onClick={() => setIsAlertModalOpen(false)}
            >
              {t.cancel[language]}
            </Button>
            <Button
              disabled={isSavingAlert || !alertTargetPrice}
              className={`h-12 flex-1 rounded-2xl border-0 text-black shadow-lg transition-shadow hover:shadow-xl disabled:opacity-50 ${
                isDark ? 'bg-gradient-to-r from-[#D4AF37] to-[#F3E2AB]' : 'bg-[#D4AF37] hover:bg-[#E8C45A]'
              }`}
              onClick={async () => {
                const price = parseFloat(alertTargetPrice);
                if (!Number.isFinite(price) || price <= 0) return;
                setIsSavingAlert(true);
                try {
                  await api.alerts.create({
                    asset: selectedAssetForAlert,
                    target_price: price,
                    currency_mode: alertCurrency,
                    price_source_mode: alertPriceSourceMode,
                    condition: 'above',
                    notify_app: alertNotifyApp,
                    notify_email: alertNotifyEmail,
                    notify_webhook: alertNotifyWebhook,
                    webhook_url: alertNotifyWebhook && alertWebhookUrl ? alertWebhookUrl : null,
                    enable_dlq: alertEnableDlq,
                  });
                  toast.success(t.alertSuccess[language]);
                  setIsAlertModalOpen(false);
                  setAlertTargetPrice('');
                } catch {
                  toast.error(language === 'fa' ? 'خطا در ثبت هشدار' : 'Failed to save alert');
                } finally {
                  setIsSavingAlert(false);
                }
              }}
            >
              {isSavingAlert ? (language === 'fa' ? 'در حال ذخیره...' : 'Saving...') : t.save[language]}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal 
        isOpen={fullscreenAsset !== null}
        onClose={() => setFullscreenAsset(null)}
        title={fullscreenAsset ? ASSET_LABELS[fullscreenAsset][language] : ''} 
        size="large"
        closeLabel={language === 'fa' ? 'بستن نمودار تمام صفحه' : 'Close full-screen chart'}
      >
        {fullscreenAsset && (() => {
          const asset = orderedAssets.find(a => a.id === fullscreenAsset);
          if (!asset) return null;
          
          const historyQuery = historyQueries[DEFAULT_ASSET_ORDER.indexOf(asset.id)];
          const historyError = historyQuery?.error instanceof Error ? historyQuery.error : null;
          const { data: chartData, currency: chartCurrency, reference: referenceChart } = chartByAsset[asset.id];
          const reference = references.get(asset.id);
          const referenceQuote = getReferenceQuote(asset.id);
          const price = asset.currency === 'usd' ? asset.priceUsd : asset.priceToman;
          
          const chartColor = CHART_COLORS[asset.id][isDark ? 'dark' : 'light'];
          
          return (
            <div className="space-y-4">
              {referenceQuote ? <ReferenceQuote quote={referenceQuote} language={language} /> : <>
              <div className={`text-center text-4xl font-bold ${isDark ? 'text-[#D4AF37]' : 'text-[#8A6B20]'}`}>
                {formatPrice(price, asset.currency, language)} {currencyLabel(asset.currency)}
              </div>
              {typeof price === 'number' && <SourceCredits items={asset.currency === 'usd' ? asset.usdAttributions : asset.tomanAttributions} language={language} />}
              </>}
              {referenceChart ? <p data-usd-reference-chart className="text-xs font-semibold text-muted-foreground">
                {language === 'fa' ? 'نمودار دلاری مرجع ایران · دادهٔ روزانه' : 'Iranian USD reference chart · daily observations'}
              </p> : chartData.length > 0 && chartCurrency !== (referenceQuote ? 'usd' : asset.currency) && (
                <p className="text-xs text-muted-foreground">{language === 'fa' ? 'واحد نمودار' : 'Chart currency'} · {currencyLabel(chartCurrency)}</p>
              )}
              <SourceCredits items={safeAttributions(referenceChart ? reference?.history.map(point => point.attribution)
                : chartCurrency === 'usd' ? historyQuery?.data?.usd_attributions : historyQuery?.data?.toman_attributions)} language={language} kind="history" />
              {historyQuery?.isPending && !chartData.length ? (
                <div className={`h-[60vh] animate-pulse rounded-2xl ${isDark ? 'bg-white/5' : 'bg-black/5'}`} />
              ) : chartData.length === 0 ? (
                <ChartUnavailableState
                  isDark={isDark}
                  language={language}
                  isRetrying={Boolean(historyQuery?.isFetching)}
                  error={historyError}
                  onRetry={() => void historyQuery?.refetch()}
                  className="h-[60vh]"
                />
              ) : (
                <FinancialChart
                  data={chartData}
                  color={chartColor}
                  isDark={isDark}
                  currencyMode={chartCurrency}
                  reference={referenceChart}
                  language={language}
                  className={`h-[60vh] rounded-2xl border p-4 ${isDark ? 'border-white/5 bg-[#111111]/40' : 'border-black/5 bg-white/40'}`}
                />
              )}
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}
