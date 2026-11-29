import axios from 'axios';

import type { HistoryTimeInfo } from './history-time';
import { beginLogout, finishLogout, logoutGeneration, logoutIsPending } from './logout-state';
import { acceptRightsRevision, currentRightsEpoch, currentRightsRevision, rightsArePending } from './price-stream';

const envApiUrl = import.meta.env.VITE_API_URL;
const isDesktop = Boolean(window.electronAPI?.auth);
let baseURL: string;
if (envApiUrl || isDesktop) {
  const configured = isDesktop && !/^https?:\/\//.test(envApiUrl || '') ? 'https://nerkhbaan.ir' : envApiUrl;
  const clean = (configured || 'https://nerkhbaan.ir').replace(/\/api\/?$/, '');
  if (isDesktop) {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) throw new Error('Desktop API requires HTTPS');
  }
  baseURL = `${clean}/api/`;
} else {
  baseURL = '/api/';
}

type SessionCredentials = { access_token: string; refresh_token: string | null };
let desktopCredentials: SessionCredentials | null | undefined;
let desktopCredentialRead: Promise<SessionCredentials | null> | null = null;
let desktopCredentialGeneration = 0;

async function getDesktopCredentials(): Promise<SessionCredentials | null> {
  if (!isDesktop) return null;
  if (desktopCredentials === undefined) {
    if (!desktopCredentialRead) {
      const generation = desktopCredentialGeneration;
      desktopCredentialRead = (async () => {
        const stored = await window.electronAPI?.auth?.getCredentials().catch(() => null) ?? null;
        if (generation === desktopCredentialGeneration && desktopCredentials === undefined) desktopCredentials = stored;
        return desktopCredentials ?? null;
      })().finally(() => { desktopCredentialRead = null; });
    }
    return desktopCredentialRead;
  }
  return desktopCredentials ?? null;
}

async function storeDesktopCredentials(value: SessionCredentials): Promise<void> {
  if (!isDesktop || !window.electronAPI?.auth) return;
  const generation = ++desktopCredentialGeneration;
  await window.electronAPI.auth.setCredentials(value);
  if (generation === desktopCredentialGeneration) desktopCredentials = value;
}

async function clearDesktopCredentials(): Promise<void> {
  desktopCredentialGeneration++;
  desktopCredentials = null;
  await window.electronAPI?.auth?.clearCredentials().catch(() => undefined);
}

export const apiInstance = axios.create({
  baseURL,
  timeout: 15000,
  withCredentials: !isDesktop,
  headers: {
    'Content-Type': 'application/json',
  },
});

apiInstance.interceptors.request.use(async (config) => {
  if (isDesktop && logoutIsPending() && String(config.url) !== 'auth/signout') requireCompletedLogout();
  const token = (await getDesktopCredentials())?.access_token;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

let refreshRequest: Promise<boolean> | null = null;
let signoutRequest: Promise<void> | null = null;
const authenticationRequests = new Set<Promise<AuthResponse>>();

const withSessionLock = async <T>(operation: () => Promise<T>): Promise<T> => navigator.locks
  ? await navigator.locks.request('nerkhbaan-session-refresh', operation)
  : operation();

function requireCompletedLogout(): void {
  if (logoutIsPending()) throw new Error(document.documentElement.lang === 'fa' ? 'خروج قبلی کامل نشده. ابتدا دوباره برای خروج تلاش کنید.' : 'Previous sign-out is incomplete. Retry sign-out first.');
}

async function authenticate(path: 'signin' | 'signup', payload: unknown): Promise<AuthResponse> {
  await signoutRequest?.catch(() => undefined);
  requireCompletedLogout();
  const generation = logoutGeneration();
  const request = withSessionLock(async () => {
    requireCompletedLogout();
    if (generation !== logoutGeneration()) throw new Error(document.documentElement.lang === 'fa' ? 'ورود با خروج لغو شد. دوباره تلاش کنید.' : 'Sign-in was cancelled by sign-out. Try again.');
    const { data } = await apiInstance.post<AuthResponse>(`auth/${path}`, payload, { headers: isDesktop ? { 'X-Client-Type': 'desktop' } : {} });
    if (isDesktop && data.access_token) await storeDesktopCredentials({ access_token: data.access_token, refresh_token: data.refresh_token ?? null });
    // Without cross-tab locks a late response can set a new cookie after the
    // previous logout finished. Keep that new session locked until retried.
    if (generation !== logoutGeneration() && !logoutIsPending()) {
      beginLogout();
      finishLogout(false);
    }
    requireCompletedLogout();
    return data;
  });
  authenticationRequests.add(request);
  try { return await request; }
  finally { authenticationRequests.delete(request); }
}

async function refreshSession(): Promise<boolean> {
  if (signoutRequest || logoutIsPending()) return false;
  if (refreshRequest) return refreshRequest;
  const rotate = async (): Promise<boolean> => {
    if (signoutRequest || logoutIsPending()) return false;
    if (isDesktop) desktopCredentials = undefined;
    const credentials = await getDesktopCredentials();
    if (isDesktop && !credentials?.refresh_token) return false;
    const options = { withCredentials: !isDesktop, timeout: 10000, headers: isDesktop ? { 'X-Client-Type': 'desktop', Authorization: `Bearer ${credentials?.access_token}` } : {} };
    const currentSession = async () => {
      try { await axios.get(`${baseURL}auth/me`, options); return true; } catch { return false; }
    };
    if (await currentSession()) return true;
    try {
      const { data } = await axios.post(
      `${baseURL}auth/refresh`,
      isDesktop ? { refresh_token: credentials?.refresh_token } : {},
      options,
      );
      if (isDesktop && data.access_token) {
        await storeDesktopCredentials({
          access_token: data.access_token,
          refresh_token: data.refresh_token ?? credentials?.refresh_token ?? null,
        });
      }
      return true;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 409) {
        for (const delay of [100, 200, 400]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          if (isDesktop) desktopCredentials = undefined;
          const latest = await getDesktopCredentials();
          if (latest) options.headers = { 'X-Client-Type': 'desktop', Authorization: `Bearer ${latest.access_token}` };
          if (await currentSession()) return true;
        }
      }
      return false;
    }
  };
  // Claim the promise before any credential I/O; tabs share a lock, never tokens.
  refreshRequest = withSessionLock(rotate)
    .finally(() => {
      refreshRequest = null;
    });
  return refreshRequest;
}

apiInstance.interceptors.response.use(
  (response) => response,
  async (error) => {
    if (axios.isCancel(error)) throw error;
    const requestConfig = error.config as (typeof error.config & { _sessionRetry?: boolean }) | undefined;
    const requestUrl = String(requestConfig?.url || '');
    const publicAuthRequest = /auth\/(signin|signup|refresh|forgot-password|reset-password|signout)/.test(requestUrl);
    if (error.response?.status === 401 && requestConfig && !requestConfig._sessionRetry && !publicAuthRequest) {
      requestConfig._sessionRetry = true;
      if (await refreshSession()) return apiInstance.request(requestConfig);
    }
    let message = error.message || 'An unexpected error occurred.';
    if (error.response) {
      if (error.response.status === 401 && !publicAuthRequest && !logoutIsPending()) {
        window.dispatchEvent(new Event('auth-expired'));
      }
      try {
        const body = error.response.data;
        if (body?.detail) {
          if (typeof body.detail === 'string') {
            message = body.detail;
          } else if (Array.isArray(body.detail)) {
            message = body.detail.map((err: any) => `${err.loc[err.loc.length - 1]}: ${err.msg}`).join(', ');
          }
        }
      } catch {
        // Keep default message if parsing fails
      }
    }
    throw new Error(message);
  }
);

export type UserProfile = {
  id: number;
  username: string;
  full_name: string;
  email: string;
  is_active: boolean;
  must_change_password: boolean;
  created_at: string;
};

export type AuthResponse = {
  access_token?: string;
  refresh_token?: string | null;
  token_type: 'bearer';
  user: UserProfile;
};

export const api = {
  auth: {
    async signin(credentials: { username_or_email: string; password: string }): Promise<AuthResponse> {
      return authenticate('signin', credentials);
    },
    async signup(userData: { username: string; full_name?: string; email: string; password: string; accepted_terms: boolean; account_data_consent: boolean; policy_version: string }): Promise<AuthResponse> {
      return authenticate('signup', userData);
    },
    async forgotPassword(email: string): Promise<void> {
      await apiInstance.post('auth/forgot-password', { email });
    },
    async resetPassword(payload: { email: string; code: string; new_password: string }): Promise<void> {
      await apiInstance.post('auth/reset-password', payload);
    },
    async me(signal?: AbortSignal): Promise<UserProfile> {
      const { data } = await apiInstance.get<UserProfile>('auth/me', { signal });
      return data;
    },
    async changePassword(payload: { current_password: string; new_password: string }): Promise<void> {
      await apiInstance.post('auth/change-password', payload);
    },
    async sessions(): Promise<UserSession[]> {
      const { data } = await apiInstance.get<UserSession[]>('auth/sessions');
      return data;
    },
    async revokeSession(id: string): Promise<void> {
      await apiInstance.delete(`auth/sessions/${encodeURIComponent(id)}`);
    },
    signout(beforeSignout?: () => Promise<void>): Promise<void> {
      if (signoutRequest) return signoutRequest;
      signoutRequest = (async () => {
        // A sign-in already on the wire can set cookies after the user leaves.
        // Let it settle before revoking the session it may create.
        await Promise.allSettled([...authenticationRequests]);
        await refreshRequest?.catch(() => false);
        await withSessionLock(async () => {
          try { await beforeSignout?.(); } catch { /* Session revocation must still run if push teardown fails. */ }
          const credentials = await getDesktopCredentials();
          await apiInstance.post('auth/signout', isDesktop ? { refresh_token: credentials?.refresh_token } : {});
          // A failed native signout keeps only the existing encrypted record
          // for retry. The pending logout guard blocks normal credential use.
          await clearDesktopCredentials();
        });
      })().finally(() => { signoutRequest = null; });
      return signoutRequest;
    },
  },
  support: {
    async listTickets(): Promise<SupportTicket[]> {
      const { data } = await apiInstance.get<SupportTicket[]>('support/tickets');
      return data;
    },
    async createTicket(payload: { subject: string; message: string; support_data_consent: boolean; policy_version: string }): Promise<SupportTicket> {
      const { data } = await apiInstance.post<SupportTicket>('support/ticket', payload);
      return data;
    },
    async listMessages(ticketId: number): Promise<SupportMessage[]> {
      const { data } = await apiInstance.get<SupportMessage[]>(`support/ticket/${ticketId}/messages`);
      return data;
    },
    async sendMessage(ticketId: number, content: string, consent: { support_data_consent: boolean; policy_version: string }): Promise<SupportMessage> {
      const { data } = await apiInstance.post<SupportMessage>(`support/ticket/${ticketId}/message`, { content, ...consent });
      return data;
    },
  },
  alerts: {
    async create(payload: AlertCreate): Promise<AlertResponse> {
      const { data } = await apiInstance.post<AlertResponse>('alerts', payload);
      return data;
    },
    async list(signal?: AbortSignal): Promise<AlertResponse[]> {
      const { data } = await apiInstance.get<AlertResponse[]>('alerts', { signal });
      return data;
    },
    async update(alertId: number, payload: AlertUpdate): Promise<AlertResponse> {
      const { data } = await apiInstance.patch<AlertResponse>(`alerts/${alertId}`, payload);
      return data;
    },
    async remove(alertId: number): Promise<void> {
      await apiInstance.delete(`alerts/${alertId}`);
    },
  },
  insights: {
    async analyze(asset: string, language: 'fa' | 'en', signal?: AbortSignal, preferUsd = false): Promise<AnalyzeResponse> {
      if (rightsArePending()) throw new Error('Source permission is being checked; retry shortly');
      const epoch = currentRightsEpoch();
      const { data } = await apiInstance.post<AnalyzeResponse>('insights/analyze', {
        asset, language, ...(preferUsd ? { prefer_usd: true } : {}),
      }, { signal, timeout: 55_000 });
      if (epoch !== currentRightsEpoch()) throw new Error('Source permission changed; request fresh analysis');
      return data;
    },
    async chat(messages: ChatMessage[], language: 'fa' | 'en', session_id: number | null | undefined, consent: { processing_consent: boolean; policy_version: string }): Promise<ChatResponse> {
      const { data } = await apiInstance.post<ChatResponse>('insights/chat', { messages, language, session_id, ...consent }, { timeout: 40_000 });
      return data;
    },
    async listSessions(): Promise<ChatSessionSummary[]> {
      const { data } = await apiInstance.get<ChatSessionSummary[]>('insights/chat/sessions');
      return data;
    },
    async getSession(sessionId: number): Promise<ChatSessionDetail> {
      const { data } = await apiInstance.get<ChatSessionDetail>(`insights/chat/sessions/${sessionId}`);
      return data;
    },
    async renameSession(sessionId: number, title: string): Promise<ChatSessionSummary> {
      const { data } = await apiInstance.patch<ChatSessionSummary>(`insights/chat/sessions/${sessionId}`, { title });
      return data;
    },
    async deleteSession(sessionId: number): Promise<void> {
      await apiInstance.delete(`insights/chat/sessions/${sessionId}`);
    },
  },
  notifications: {
    async list(signal?: AbortSignal): Promise<NotificationItem[]> {
      const epoch = currentRightsEpoch();
      const generation = logoutGeneration();
      if (logoutIsPending()) throw new Error('Sign-out is in progress');
      if (rightsArePending()) throw new Error('Source permission is being checked; retry shortly');
      const { data } = await apiInstance.get<NotificationItem[] | { items?: NotificationItem[]; notifications?: NotificationItem[] }>('notifications', { signal });
      if (signal?.aborted || logoutIsPending() || generation !== logoutGeneration() || rightsArePending() || epoch !== currentRightsEpoch()) throw new Error('Notice request is no longer current');
      if (Array.isArray(data)) return data;
      return data.notifications ?? data.items ?? [];
    },
    async markRead(id: number | string): Promise<NotificationItem> {
      const epoch = currentRightsEpoch();
      const { data } = await apiInstance.patch<NotificationItem>(`notifications/${encodeURIComponent(String(id))}/read`);
      if (epoch !== currentRightsEpoch()) throw new Error('Source permission changed; request fresh notices');
      return data;
    },
    async readAll(): Promise<void> {
      await apiInstance.post('notifications/read-all');
    },
    async preferences(signal?: AbortSignal): Promise<NotificationPreferences> {
      const generation = logoutGeneration();
      if (logoutIsPending()) throw new Error('Sign-out is in progress');
      const { data } = await apiInstance.get<NotificationPreferences>('notifications/preferences', { signal });
      if (signal?.aborted || logoutIsPending() || generation !== logoutGeneration()) throw new Error('Preference request is no longer current');
      return data;
    },
    async setBasic(key: 'push_app' | 'silent_mode' | 'aggressive_alerts', enabled: boolean): Promise<NotificationPreferences> {
      const { data } = await apiInstance.patch<NotificationPreferences>(`notifications/preferences/${key}`, { enabled });
      return data;
    },
    async startOtp(channel: 'sms' | 'email', destination: string): Promise<{ message: string; destination: string; ttl_minutes: number }> {
      const { data } = await apiInstance.post('notifications/otp/start', { channel, destination });
      return data;
    },
    async confirmOtp(channel: 'sms' | 'email', destination: string, code: string): Promise<NotificationPreferences> {
      const { data } = await apiInstance.post<NotificationPreferences>('notifications/otp/confirm', { channel, destination, code });
      return data;
    },
    async setTelegram(telegram_id: string): Promise<NotificationPreferences> {
      const { data } = await apiInstance.post<NotificationPreferences>('notifications/telegram', { telegram_id });
      return data;
    },
    async disable(channel: 'sms' | 'email' | 'telegram'): Promise<NotificationPreferences> {
      const { data } = await apiInstance.delete<NotificationPreferences>(`notifications/${channel}`);
      return data;
    },
    async confirmTelegram(code: string): Promise<NotificationPreferences> {
      const { data } = await apiInstance.post<NotificationPreferences>('notifications/telegram/confirm', { code });
      return data;
    },
    async createTelegramDeepLink(): Promise<TelegramDeepLink> {
      const { data } = await apiInstance.post<TelegramDeepLink>('notifications/telegram/deep-link');
      return data;
    },
  },
  instruments: {
    async list(): Promise<InstrumentSummary[]> {
      const { data } = await apiInstance.get<InstrumentSummary[] | { instruments?: InstrumentSummary[]; items?: InstrumentSummary[] }>('instruments');
      if (Array.isArray(data)) return data;
      return data.instruments ?? data.items ?? [];
    },
    async get(instrumentId: string): Promise<InstrumentSummary> {
      const { data } = await apiInstance.get<InstrumentSummary>(`instruments/${encodeURIComponent(instrumentId)}`);
      return data;
    },
    async sources(instrumentId: string): Promise<InstrumentSourcesResponse> {
      if (rightsArePending()) throw new Error('Source permission is being checked; retry shortly');
      const epoch = currentRightsEpoch();
      const { data } = await apiInstance.get<InstrumentSourcesResponse | InstrumentSourceQuote[] | { data?: InstrumentSourcesResponse }>(`instruments/${encodeURIComponent(instrumentId)}/sources`);
      if (epoch !== currentRightsEpoch()) throw new Error('Source permission changed; request fresh source data');
      if (Array.isArray(data)) return { instrument_id: instrumentId, sources: data };
      const payload = 'data' in data && data.data ? data.data : data as InstrumentSourcesResponse;
      return { ...payload, instrument_id: payload.instrument_id ?? instrumentId, sources: Array.isArray(payload.sources) ? payload.sources : [] };
    },
    async history(instrumentId: string, timeframe: PriceTimeframe = '24h'): Promise<InstrumentHistoryResponse> {
      const { data } = await apiInstance.get<InstrumentHistoryResponse>(`instruments/${encodeURIComponent(instrumentId)}/history`, {
        params: { timeframe },
      });
      return data;
    },
    async sourceHistory(instrumentId: string, timeframe: PriceTimeframe = '24h'): Promise<InstrumentSourceHistoryResponse> {
      const { data } = await apiInstance.get<InstrumentSourceHistoryResponse>(`instruments/${encodeURIComponent(instrumentId)}/sources/history`, {
        params: { timeframe },
      });
      return data;
    },
    async verification(instrumentId: string): Promise<InstrumentVerification> {
      const { data } = await apiInstance.get<InstrumentVerification>(`instruments/${encodeURIComponent(instrumentId)}/verification`);
      return data;
    },
    async health(instrumentId: string): Promise<Record<string, unknown>> {
      const { data } = await apiInstance.get<Record<string, unknown>>(`instruments/${encodeURIComponent(instrumentId)}/health`);
      return data;
    },
  },
};

export type AnalyzeResponse = {
  asset: string;
  analysis: string;
  mode?: 'local' | 'provider';
  price_basis?: 'iran_usd_reference';
  attributions?: SourceAttribution[];
};

export type ChatMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type ChatResponse = {
  session_id: number;
  reply: string;
};

export type ChatSessionSummary = {
  id: number;
  title: string;
  created_at: string;
  updated_at: string;
};

export type ChatSessionDetail = ChatSessionSummary & {
  messages: ChatMessage[];
};

export type NotificationPreferences = {
  push_app: boolean;
  sms_enabled: boolean;
  sms_phone: string | null;
  sms_verified: boolean;
  email_enabled: boolean;
  email_address: string | null;
  email_verified: boolean;
  telegram_enabled: boolean;
  telegram_id: string | null;
  telegram_verified: boolean;
  silent_mode: boolean;
  aggressive_alerts: boolean;
  push_available: boolean;
  email_available: boolean;
  sms_available: boolean;
  voip_available?: boolean;
  voip_critical_only?: boolean;
  telegram_available: boolean;
  telegram_deeplink_available: boolean;
};

export type TelegramDeepLink = {
  url: string;
  expires_at: string;
  expires_in_seconds: number;
};

export type NotificationItem = {
  resource_type?: string | null;
  resource_id?: string | null;
  id: number | string;
  title: string;
  message: string;
  created_at: string;
  read_at?: string | null;
  severity?: 'info' | 'success' | 'warning' | 'error';
};

export type OperationalPriceStatus =
  | 'preview'
  | 'live'
  | 'fresh_cache'
  | 'cached'
  | 'verifying'
  | 'suspicious'
  | 'suspicious_unconfirmed'
  | 'derived_fallback'
  | 'stale'
  | 'expired'
  | 'unpersisted'
  | 'unavailable';

export type InstrumentSummary = {
  instrument_id: string;
  base_asset: string;
  quote_currency: string;
  market?: string;
  region?: string;
  weight_unit?: string | null;
  purity?: string | number | null;
  display_decimals?: number;
  price?: number | null;
  canonical_price?: number | null;
  candidate_price?: number | null;
  status?: OperationalPriceStatus;
  source_summary?: string | Record<string, unknown> | null;
  observed_at?: string | null;
  canonical_at?: string | null;
  age_seconds?: number | null;
  stale_at?: string | null;
  expires_at?: string | null;
  is_persisted?: boolean;
  verification_status?: string | null;
};

export type InstrumentSourceQuote = {
  id?: number | string;
  provider_id?: string;
  provider_name?: string;
  role?: 'primary' | 'verifier' | 'fallback' | 'derived' | string;
  price: number | null;
  status?: OperationalPriceStatus | 'rejected';
  observed_at?: string | null;
  received_at?: string | null;
  age_seconds?: number | null;
  difference_percent?: number | null;
  is_direct?: boolean;
  is_derived?: boolean;
  is_suspicious?: boolean;
  rejection_reason?: string | null;
  currency?: string;
  weight_unit?: string | null;
  purity?: string | number | null;
};

export type InstrumentSourcesResponse = {
  instrument_id: string;
  status?: OperationalPriceStatus;
  canonical_price?: number | null;
  candidate_price?: number | null;
  candidate_provider?: string | null;
  candidate_observed_at?: string | null;
  difference_percent?: number | null;
  verification_status?: string | null;
  sources: InstrumentSourceQuote[];
};

export type InstrumentSourceHistoryResponse = {
  instrument_id: string;
  timeframe?: string;
  status?: 'complete' | 'partial' | string;
  sources: Array<{ provider_id: string; provider_name?: string; points: Array<HistoryTimeInfo & { timestamp: string; value: number }> }>;
};

export type InstrumentHistoryResponse = {
  instrument_id: string;
  timeframe?: string;
  status?: 'complete' | 'partial' | string;
  points: Array<HistoryTimeInfo & { timestamp: string; value: number; status?: OperationalPriceStatus }>;
};

export type InstrumentVerification = {
  instrument_id: string;
  status: string;
  candidate_price?: number | null;
  canonical_price?: number | null;
  candidate_provider?: string | null;
  difference_percent?: number | null;
  decision_reason?: string | null;
  updated_at?: string | null;
};

export type PriceSourceMode = 'ordinary' | 'reference' | 'derived';

export type AlertCreate = {
  asset: string;
  target_price: number | null;
  alert_type?: 'price' | 'formula';
  formula?: string | null;
  currency_mode: CurrencyMode;
  price_source_mode?: PriceSourceMode;
  condition: 'above' | 'below';
  notify_app: boolean;
  notify_email: boolean;
  notify_webhook: boolean;
  webhook_url: string | null;
  enable_dlq: boolean;
  mode?: 'one_time' | 'recurring';
  cooldown_seconds?: number;
  max_notifications_per_day?: number;
  notify_telegram?: boolean;
  notify_sms?: boolean;
  notify_voip?: boolean;
  priority?: 'normal' | 'critical';
};

export type AlertUpdate = Partial<Omit<AlertCreate, 'alert_type'>> & { instrument_id?: string | null };

export type UserSession = { id: string; created_at: string; last_used_at: string; expires_at: string; current: boolean };

export type AlertResponse = {
  id: number;
  asset: string;
  target_price: number | null;
  alert_type: 'price' | 'formula';
  formula: string | null;
  currency_mode: CurrencyMode;
  price_source_mode: PriceSourceMode;
  condition: 'above' | 'below';
  notify_app: boolean;
  notify_email: boolean;
  notify_webhook: boolean;
  webhook_url: string | null;
  enable_dlq: boolean;
  instrument_id: string | null;
  mode: 'one_time' | 'recurring';
  cooldown_seconds: number;
  max_notifications_per_day: number;
  notify_sms: boolean;
  notify_voip: boolean;
  priority: 'normal' | 'critical';
  notify_telegram: boolean;
  next_eligible_trigger_at: string | null;
  is_active: boolean;
  created_at: string;
};

export type SupportTicket = {
  id: number;
  subject: string;
  status: 'open' | 'in_progress' | 'waiting_for_user' | 'answered' | 'resolved' | 'closed';
  date: string;
  last_message: string;
};

export type SupportMessage = {
  id: number;
  ticket_id: number;
  from_user: 'user' | 'admin';
  content: string;
  timestamp: string;
};

export type CurrencyMode = 'usd' | 'toman';

export type InstrumentUnit = {
  instrument_id: string;
  quote_currency: string;
  weight_unit: string;
  purity: number | null;
  market: string;
  display_decimals: number;
};

export type PriceAsset = {
  asset: string;
  label_fa: string;
  label_en: string;
  price_usd: number | null;
  price_toman: number | null;
  // The USD and Toman legs are separate instruments — for gold, a troy ounce
  // of 0.9999 versus a gram of 0.750 — so the UI must not present them as one
  // asset in two currencies.
  instrument_id_usd?: string | null;
  instrument_id_toman?: string | null;
  unit_usd?: InstrumentUnit | null;
  unit_toman?: InstrumentUnit | null;
  change_percent_usd?: number | null;
  change_percent_toman?: number | null;
  change_percent: number | null;
  trend: 'up' | 'down' | 'neutral';
  history: PricePoint[];
  source_usd: string;
  source_toman: string;
  usd_attributions?: SourceAttribution[];
  toman_attributions?: SourceAttribution[];
  usd_source_summary?: Record<string, unknown> | null;
  toman_source_summary?: Record<string, unknown> | null;
  usd_observed_at?: string | null;
  toman_observed_at?: string | null;
  usd_status: OperationalPriceStatus;
  toman_status: OperationalPriceStatus;
  stale_minutes: number | null;
  chart_error: boolean;
  chart_error_message: { fa: string; en: string };
  observed_at?: string | null;
  canonical_at?: string | null;
  age_seconds?: number | null;
  source_summary?: string | Record<string, unknown> | null;
  candidate_price_usd?: number | null;
  candidate_price_toman?: number | null;
  candidate_provider?: string | null;
  candidate_observed_at?: string | null;
  difference_percent?: number | null;
  verification_status?: string | null;
};

export type PricePoint = HistoryTimeInfo & {
  timestamp: string;
  value_usd: number | null;
  value_toman: number | null;
  time_info_usd?: HistoryTimeInfo | null;
  time_info_toman?: HistoryTimeInfo | null;
  open?: number | null;
  close?: number | null;
  high?: number | null;
  low?: number | null;
  volume?: number | null;
};

export type PriceHistoryResponse = {
  asset: string;
  points: PricePoint[];
  rights_revision?: string;
  usd_attributions?: SourceAttribution[];
  toman_attributions?: SourceAttribution[];
};

export type SourceAttribution = { label: string; url: string };

export type PricesResponse = {
  refreshed_at: string;
  rights_revision?: string;
  source: { usd?: string; toman?: string };
  assets: PriceAsset[];
};

export type PriceTimeframe = '1h' | '24h' | '7d' | '30d' | '1y';

export type ReferenceTimeframe = PriceTimeframe;
export type ReferenceStatus = 'fresh_reference' | 'delayed_reference' | 'unavailable_reference';
export type ReferenceIdentity = {
  instrument_id: 'GOLD_24K_REFERENCE_TOMAN_GRAM' | 'BTC_USD_IRAN_REFERENCE' | 'USDT_USD_IRAN_REFERENCE';
  label_fa: string; label_en: string; currency: 'TOMAN' | 'USD'; market: 'reference'; region: 'iran';
  method: 'published_reference' | 'iran_fx_ratio'; physical_purity_confirmed: false; purity: null;
  weight_unit: 'gram' | 'unit'; nominal_karat?: 24 | null; is_derived: boolean;
  source_provider_id: 'nerkhsanj_reference_snapshot' | 'nerkhsanj_reference_history';
  source_keys: string[]; attribution: SourceAttribution; disclaimer_fa: string;
};
export type ReferenceInput = {
  source_key: string; instrument_id: string; price?: number | null; price_decimal?: string | null;
  currency: 'TOMAN'; as_of?: string | null; source_date: string; source_timezone: 'Asia/Tehran';
  source_calendar: 'jalali'; timestamp_precision: 'minute' | 'day';
  timestamp_role: 'source_rates_last_change' | 'day_bucket_start'; source_observation_time_known: false;
};
export type ReferenceCurrent = ReferenceIdentity & {
  status: ReferenceStatus; price: number | null; price_decimal?: string | null;
  observed_at?: string | null; received_at?: string | null; source_date?: string | null; source_time?: string | null;
  source_timestamp_scope?: 'source_rates_last_change' | null; source_timestamp_precision?: 'minute' | null;
  source_timezone: 'Asia/Tehran'; source_calendar: 'jalali'; source_observation_time_known: false;
  source_trade_time_known: false; age_seconds: number | null; freshness_limit_seconds: number;
  maximum_reference_age_seconds: number; inputs: ReferenceInput[]; unavailable_reason?: string | null;
  persistence_status: 'persisted' | 'unpersisted' | 'unavailable'; storage_fallback: boolean;
};
export type ReferenceHistoryPoint = ReferenceIdentity & HistoryTimeInfo & {
  timestamp: string; price: number; price_decimal: string; source_date: string; source_time: null;
  source_timestamp_scope: 'source_reported_daily_close'; timestamp_precision: 'day'; timestamp_role: 'day_bucket_start';
  source_timezone: 'Asia/Tehran'; source_calendar: 'jalali'; source_observation_time_known: false;
  history_point_kind: 'published_reference_daily_close' | 'same_day_iran_fx_ratio'; inputs: ReferenceInput[];
};
export type ReferenceRateItem = ReferenceIdentity & {
  status: ReferenceStatus; current: ReferenceCurrent; history: ReferenceHistoryPoint[];
  history_status: 'complete' | 'partial'; history_time_info: HistoryTimeInfo;
};
export type ReferenceRatesResponse = {
  rights_revision: string; checked_at: string; timeframe: ReferenceTimeframe; references: ReferenceRateItem[];
  attributions: SourceAttribution[]; errors: Array<Record<string, string>>;
};

export const queryKeys = {
  prices: ['prices'] as const,
  priceHistory: (asset: string, timeframe: PriceTimeframe, revision = currentRightsRevision()) => ['prices', asset, 'history', timeframe, revision] as const,
  referenceRates: (timeframe: ReferenceTimeframe, revision = currentRightsRevision()) => ['prices', 'references', timeframe, revision] as const,
  currentReferenceRates: (revision = currentRightsRevision()) => ['prices', 'references', 'current', revision] as const,
  alerts: ['alerts'] as const,
  profile: ['profile'] as const,
  analysis: (asset: string, language: 'fa' | 'en') => ['insights', 'analysis', asset, language] as const,
  chatSessions: ['insights', 'chat', 'sessions'] as const,
  chatSession: (sessionId: number) => ['insights', 'chat', 'sessions', sessionId] as const,
};

export const getPrices = async (signal?: AbortSignal): Promise<PricesResponse> => {
  const epoch = currentRightsEpoch();
  const { data } = await apiInstance.get<PricesResponse>('prices', { signal });
  if (!acceptRightsRevision(data.rights_revision, 'http', epoch)) throw new Error('Source permission changed; request fresh prices');
  return data;
};

export const getReferenceRates = async (
  timeframe: ReferenceTimeframe = '30d', signal?: AbortSignal, includeHistory = true,
): Promise<ReferenceRatesResponse> => {
  const epoch = currentRightsEpoch();
  const generation = logoutGeneration();
  if (logoutIsPending()) throw new Error('Sign-out is in progress');
  const params = includeHistory ? { timeframe } : { timeframe, include_history: false };
  const { data } = await apiInstance.get<ReferenceRatesResponse>('prices/references', { params, signal });
  if (signal?.aborted || logoutIsPending() || generation !== logoutGeneration()) throw new Error('Reference request is no longer current');
  if (!data || !Array.isArray(data.references) || data.references.length !== 3
      || typeof data.rights_revision !== 'string' || !data.rights_revision.trim()
      || !acceptRightsRevision(data.rights_revision, 'http', epoch)) throw new Error('Source permission changed; request fresh reference rates');
  if (signal?.aborted || logoutIsPending() || generation !== logoutGeneration()
      || rightsArePending() || data.rights_revision !== currentRightsRevision()) throw new Error('Reference request is no longer current');
  return data;
};

export const getPriceHistory = async (
  asset: string,
  timeframe: PriceTimeframe = '24h',
  signal?: AbortSignal,
  revision = currentRightsRevision(),
): Promise<PriceHistoryResponse> => {
  const epoch = currentRightsEpoch();
  if (rightsArePending() || revision !== currentRightsRevision()) throw new Error('Source permission changed; request fresh history');
  const { data } = await apiInstance.get<PriceHistoryResponse>(`prices/${asset}/history`, {
    params: { timeframe, ...(revision ? { rights_revision: revision } : {}) },
    signal,
  });
  if (!data || !Array.isArray(data.points)) throw new Error('Price history response is incomplete');
  if (epoch !== currentRightsEpoch()) throw new Error('Source permission changed; request fresh history');
  if (data.rights_revision && data.rights_revision !== revision) {
    acceptRightsRevision(data.rights_revision, 'http', epoch);
    throw new Error('Source permission changed; request fresh history');
  }
  return { ...data, rights_revision: data.rights_revision ?? revision };
};

export const getPricesWebSocketUrl = (): string => {
  const url = new URL(baseURL, window.location.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/api\/?$/, '').replace(/\/$/, '')}/api/ws/prices`;
  url.search = '';
  url.hash = '';
  return url.toString();
};

export const formatPrice = (value: number | null | undefined, mode: CurrencyMode, language: 'en' | 'fa'): string => {
  if (value === null || value === undefined) return '--';
  
  const locale = language === 'fa' ? 'fa-IR' : 'en-US';
  
  if (mode === 'usd') {
    // Return raw formatted number without currency symbol. The UI will render the correct symbol.
    return new Intl.NumberFormat(locale, {
      style: 'decimal',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(value);
  } else {
    // Return raw formatted number without Toman string. The UI will render the correct symbol.
    return new Intl.NumberFormat(locale, {
      style: 'decimal',
      maximumFractionDigits: 0
    }).format(value);
  }
};
