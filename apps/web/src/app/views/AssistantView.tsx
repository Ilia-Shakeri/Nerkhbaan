import React, { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Bot, Check, Loader2, MessageSquarePlus, Pencil, Send, Trash2, X } from 'lucide-react';
import { Card } from '@nerkhbaan/ui/app/components/ui/card';
import { Button } from '@nerkhbaan/ui/app/components/ui/button';
import { Input } from '@nerkhbaan/ui/app/components/ui/input';
import { useAppContext } from '../context/AppContext';
import { PageTitle } from '../components/PageTitle';
import { api, type ChatMessage, type ChatSessionSummary } from '../services/api';
import { toast } from 'sonner';
import { Link } from 'react-router-dom';
import { POLICY_VERSION } from '../legal/policies';

export function AssistantView() {
  const { language, theme } = useAppContext();
  const isDark = theme === 'dark';
  const shouldReduceMotion = useReducedMotion();

  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [processingConsent, setProcessingConsent] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionsLoadError, setSessionsLoadError] = useState(false);
  const [sessionsReload, setSessionsReload] = useState(0);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [messageLoadError, setMessageLoadError] = useState(false);
  const [reloadMessages, setReloadMessages] = useState(0);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [showSessions, setShowSessions] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const t = {
    title: { fa: 'دستیار هوشمند', en: 'Smart Assistant' },
    newChat: { fa: 'گفتگوی جدید', en: 'New chat' },
    placeholder: { fa: 'سوال خود را بنویسید...', en: 'Type your question...' },
    empty: {
      fa: 'درباره بازار طلا، ارز و رمزارز بپرسید',
      en: 'Ask about gold, currency and crypto markets'
    },
    noSessions: { fa: 'گفتگویی ثبت نشده', en: 'No saved chats' },
    sendFail: { fa: 'پاسخ در دسترس نیست', en: 'Reply is unavailable' },
    saved: { fa: 'ذخیره شد', en: 'Saved' },
    deleted: { fa: 'حذف شد', en: 'Deleted' },
    ttl: { fa: 'پاک‌سازی گفتگوهای بدون فعالیت بیش از ۳۱ روز؛ نسخه پشتیبان جداست', en: 'Cleanup targets chats inactive for over 31 days; backups are separate' },
    rename: { fa: 'تغییر نام گفتگو', en: 'Rename chat' },
    cancelRename: { fa: 'لغو تغییر نام', en: 'Cancel rename' },
    delete: { fa: 'حذف گفتگو', en: 'Delete chat' },
    deleteConfirm: { fa: 'این گفتگو حذف شود؟', en: 'Delete this chat?' },
    send: { fa: 'ارسال پیام', en: 'Send message' },
  };

  const refreshSessions = async () => {
    const data = await api.insights.listSessions();
    setSessions(data);
    setSessionsLoadError(false);
    return data;
  };

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setSessionsLoadError(false);
    api.insights.listSessions()
      .then((data) => {
        if (!active) return;
        setSessions(data);
        if (data[0]) setActiveSessionId(data[0].id);
      })
      .catch(() => { if (active) setSessionsLoadError(true); })
      .finally(() => { if (active) setIsLoading(false); });
    return () => { active = false; };
  }, [sessionsReload]);

  useEffect(() => {
    let active = true;
    setMessages([]);
    setDraft('');
    setProcessingConsent(false);
    setMessageLoadError(false);
    if (!activeSessionId) {
      setIsLoadingMessages(false);
      return;
    }
    setIsLoadingMessages(true);
    api.insights
      .getSession(activeSessionId)
      .then((session) => { if (active) setMessages(session.messages); })
      .catch((error) => { if (active) { setMessageLoadError(true); toast.error(error instanceof Error ? error.message : t.sendFail[language]); } })
      .finally(() => { if (active) setIsLoadingMessages(false); });
    return () => { active = false; };
  }, [activeSessionId, reloadMessages]);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: shouldReduceMotion ? 'auto' : 'smooth',
    });
  }, [messages, isSending, shouldReduceMotion]);

  const startNewChat = () => {
    setActiveSessionId(null);
    setMessages([]);
    setDraft('');
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || isLoading || isSending || isLoadingMessages || messageLoadError || !processingConsent) return;

    const nextMessages: ChatMessage[] = [...messages, { role: 'user', content: text }];
    setMessages(nextMessages);
    setDraft('');
    setIsSending(true);
    try {
      const result = await api.insights.chat(nextMessages, language, activeSessionId, { processing_consent: processingConsent, policy_version: POLICY_VERSION });
      setActiveSessionId(result.session_id);
      setMessages((prev) => [...prev, { role: 'assistant', content: result.reply }]);
      await refreshSessions().catch(() => toast.error(language === 'fa' ? 'فهرست گفتگو نو نشد؛ پاسخ ذخیره شد.' : 'Chat list could not refresh; your reply was saved.'));
    } catch (error) {
      setMessages(messages);
      setDraft(text);
      toast.error(error instanceof Error ? error.message : t.sendFail[language]);
    } finally {
      setIsSending(false);
    }
  };

  const renameSession = async (sessionId: number) => {
    const title = renameDraft.trim();
    if (!title) return;
    try {
      await api.insights.renameSession(sessionId, title);
      setRenamingId(null);
      setRenameDraft('');
      await refreshSessions();
      toast.success(t.saved[language]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t.sendFail[language]);
    }
  };

  const deleteSession = async (sessionId: number) => {
    if (!window.confirm(t.deleteConfirm[language])) return;
    try {
      await api.insights.deleteSession(sessionId);
      const next = sessions.filter((session) => session.id !== sessionId);
      setSessions(next);
      if (activeSessionId === sessionId) {
        setActiveSessionId(next[0]?.id ?? null);
        if (!next[0]) setMessages([]);
      }
      toast.success(t.deleted[language]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t.sendFail[language]);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageTitle icon={Bot} iconClassName="text-sky-700 dark:text-sky-300">{t.title[language]}</PageTitle>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" className="lg:hidden" aria-controls="assistant-sessions" aria-expanded={showSessions} onClick={() => setShowSessions(value => !value)}>
            {language === 'fa' ? 'گفتگوها' : 'Chats'}
          </Button>
          <Button disabled={isLoading || isSending} onClick={() => { startNewChat(); setShowSessions(false); }} className="gap-2 rounded-xl bg-[#D4AF37] text-black hover:bg-[#E8C45A]">
            <MessageSquarePlus size={17} aria-hidden="true" />
            {t.newChat[language]}
          </Button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(14rem,17rem)_minmax(0,1fr)]">
        <Card id="assistant-sessions" className={`${showSessions ? '' : 'hidden'} min-w-0 overflow-hidden rounded-2xl lg:block ${isDark ? 'border-white/5 bg-[#0E0E0E]/60' : 'border-black/5 bg-white/70'}`}>
          <div className="max-h-[clamp(12rem,46dvh,28rem)] overflow-y-auto p-3">
            {isLoading ? (
              <div className="flex h-full items-center justify-center">
                <Loader2 className="animate-spin text-[#D4AF37]" size={22} />
              </div>
            ) : sessionsLoadError ? (
              <div className="space-y-3 p-4 text-center" role="alert">
                <p className={`text-sm ${isDark ? 'text-[#E2D3AA]' : 'text-[#6E5317]'}`}>
                  {language === 'fa' ? 'فهرست گفتگوها دریافت نشد؛ خالی بودن آن تأیید نشده است.' : 'Chat list could not load. Saved chats may still exist.'}
                </p>
                <Button variant="outline" onClick={() => setSessionsReload(value => value + 1)}>
                  {language === 'fa' ? 'تلاش دوبارهٔ فهرست گفتگو' : 'Retry chat list'}
                </Button>
              </div>
            ) : sessions.length === 0 ? (
              <div className={`p-4 text-center text-sm ${isDark ? 'text-[#8C7A52]' : 'text-[#8A6A25]'}`}>{t.noSessions[language]}</div>
            ) : (
              <div className="space-y-2">
                {sessions.map((session) => (
                  <div
                    key={session.id}
                    className={`flex min-h-12 items-center gap-1 rounded-xl border p-1.5 transition-[background-color,border-color] ${
                      activeSessionId === session.id
                        ? 'border-[#D4AF37]/60 bg-[#D4AF37]/10'
                        : isDark ? 'border-white/5 hover:bg-white/5' : 'border-black/5 hover:bg-[#D4AF37]/5'
                    }`}
                  >
                    {renamingId === session.id ? (
                      <form className="flex min-w-0 flex-1 gap-1" onSubmit={(event) => { event.preventDefault(); void renameSession(session.id); }}>
                        <Input value={renameDraft} onChange={(event: React.ChangeEvent<HTMLInputElement>) => setRenameDraft(event.target.value)} className="h-11 min-w-0 text-xs" aria-label={t.rename[language]} autoFocus />
                        <Button type="submit" size="icon" className="h-11 w-11 bg-[#D4AF37] text-black" aria-label={t.rename[language]}><Check size={16} /></Button>
                        <Button type="button" size="icon" variant="ghost" className="h-11 w-11" onClick={() => setRenamingId(null)} aria-label={t.cancelRename[language]}><X size={16} /></Button>
                      </form>
                    ) : (
                      <>
                        <button type="button" disabled={isSending} onClick={() => { setActiveSessionId(session.id); setShowSessions(false); }} aria-current={activeSessionId === session.id ? 'true' : undefined} className="min-h-11 min-w-0 flex-1 rounded-lg px-2 text-start">
                          <span className={`block truncate text-sm font-semibold ${isDark ? 'text-[#E2D3AA]' : 'text-[#3B2E13]'}`}>{session.title}</span>
                        </button>
                        {activeSessionId === session.id && (
                          <>
                            <button type="button" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#D4AF37] transition-colors hover:bg-[#D4AF37]/10 active:scale-95" onClick={() => { setRenamingId(session.id); setRenameDraft(session.title); }} aria-label={`${t.rename[language]}: ${session.title}`}><Pencil size={16} /></button>
                            <button type="button" disabled={isSending} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-red-400 transition-colors hover:bg-red-500/10 active:scale-95" onClick={() => void deleteSession(session.id)} aria-label={`${t.delete[language]}: ${session.title}`}><Trash2 size={16} /></button>
                          </>
                        )}
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          <p className="px-3 pb-3 text-xs leading-5 text-muted-foreground">{t.ttl[language]}</p>
        </Card>

        <Card className={`flex h-[clamp(26rem,65dvh,46rem)] min-w-0 flex-col rounded-2xl ${isDark ? 'border-white/5 bg-[#0E0E0E]/60' : 'border-black/5 bg-white/70'}`}>
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-4" role="log" aria-live="polite" aria-relevant="additions">
            {messages.length === 0 ? (
              <div className="flex h-full items-center justify-center">
                <div className="text-center">
                  <p className={`text-sm ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>{t.empty[language]}</p>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {messages.map((msg, index) => (
                  <motion.div key={`${msg.role}-${index}`} initial={{ opacity: 0, y: shouldReduceMotion ? 0 : 8 }} animate={{ opacity: 1, y: 0 }} transition={{ type: 'spring', bounce: 0, duration: 0.28 }} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                    <div className={`max-w-[88%] rounded-xl px-4 py-3 text-sm leading-7 whitespace-pre-wrap [overflow-wrap:anywhere] sm:max-w-[78%] ${msg.role === 'user' ? 'bg-[#D4AF37]/20' : isDark ? 'bg-white/5' : 'bg-black/5'}`}>
                      {msg.content}
                    </div>
                  </motion.div>
                ))}
              </div>
            )}
            {isSending && (
              <div className="mt-4 flex justify-start">
                <div className={`rounded-2xl px-4 py-3 ${isDark ? 'bg-[#1A1A1A]' : 'bg-gray-100'}`}>
                  <Loader2 size={18} className="animate-spin text-[#D4AF37]" />
                </div>
              </div>
            )}
          </div>

          <div className={`border-t p-4 ${isDark ? 'border-white/10' : 'border-black/10'}`}>
            <label className={`mb-2 flex min-h-11 items-start gap-2 text-xs leading-6 ${isDark ? 'text-[#E8D9AE]' : 'text-[#3B2E13]'}`}>
              <input type="checkbox" className="mt-1 size-4 shrink-0" checked={processingConsent} onChange={(e) => setProcessingConsent(e.target.checked)} />
              {language === 'fa' ? 'با ذخیرهٔ گفتگو و ارسال متن و تاریخچه به سرویس بیرونی برای پاسخ موافقم. دادهٔ شخصی یا محرمانه وارد نکنید.' : 'I agree to chat storage and sharing text and history with an external service for replies. Keep personal and confidential data out of chats.'}
            </label>
            {messageLoadError && <Button variant="outline" onClick={() => setReloadMessages(value => value + 1)}>{language === 'fa' ? 'بارگذاری دوباره گفتگو' : 'Reload chat'}</Button>}
            <p className="mb-3 text-sm"><Link className="underline" to="/privacy" target="_blank" rel="noopener">{language === 'fa' ? 'حریم خصوصی (برگه جدید)' : 'Privacy (new tab)'}</Link></p>
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void handleSend(); }}>
              <Input
                aria-label={language === 'fa' ? 'پرسش از دستیار' : 'Question for assistant'}
                maxLength={4000}
                value={draft}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value)}
                placeholder={t.placeholder[language]}
                className={`flex-1 ${isDark ? 'border-[#D4AF37]/20 bg-[#141414]' : 'border-[#D4AF37]/30 bg-white'}`}
              />
              <Button type="submit" disabled={isLoading || isLoadingMessages || messageLoadError || isSending || !processingConsent || !draft.trim()} className="h-11 w-11 bg-[#D4AF37] text-black disabled:opacity-50" aria-label={t.send[language]}>
                {isSending ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}
              </Button>
            </form>
          </div>
        </Card>
      </div>
    </div>
  );
}
